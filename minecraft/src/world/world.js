/*
 * world.js — the chunks that exist right now, and the rules that change them.
 *
 * Everything the player can see is a Chunk in a Map, keyed by its coordinates.
 * Chunks arrive through a pipeline rather than all at once, because each stage
 * depends on its neighbours being at least one stage behind it:
 *
 *   generated   terrain exists; nothing has looked at a neighbour yet
 *   decorated   trees and plants, which write across chunk borders, so this
 *               needs all eight neighbours generated first
 *   lit         sky and block light, which needs all eight neighbours
 *               decorated, or a tree planted next door would arrive after the
 *               light and cast no shadow in it
 *
 * Doing those in the wrong order is how you get trees sliced down the chunk
 * seam, or a forest that is lit as if it were a field.
 *
 * The whole pipeline runs on a millisecond budget per frame. A player sprinting
 * into fresh terrain is asking for perhaps forty chunks at once; generating
 * them in one frame is a two-second freeze, and generating them over twenty
 * frames is a view distance that briefly breathes. The second is invisible and
 * the first is not.
 */

import { Chunk, CHUNK_SIZE, WORLD_HEIGHT, SECTIONS, SECTION_H, SEA_LEVEL, blockIndex } from './chunk.js';
import { BLOCK, blockDef, isOpaque, isSolid, isLiquid, isReplaceable } from './blocks.js';
import { biomeAt, BIOME } from './biomes.js';
import { generateChunk, decorate, terrainHeight } from './generator.js';
import { initSkyLight, onBlockChanged } from './lighting.js';

const NEIGHBOURS = [
  [-1, -1], [0, -1], [1, -1],
  [-1, 0], [1, 0],
  [-1, 1], [0, 1], [1, 1],
];

const STAGE = { empty: 0, generated: 1, decorated: 2, lit: 3, ready: 3 };

export class World {
  constructor(seed, opts = {}) {
    this.seed = seed | 0;
    this.chunks = new Map();
    this.entities = [];
    this.viewDistance = opts.viewDistance || 8;
    this.genBudget = 5;

    /* Chunk coordinates waiting to be generated, nearest first. */
    this.queue = [];
    this.queued = new Set();

    /* Player edits for chunks that have been unloaded, so a house survives
     * walking away from it. */
    this.orphanEdits = new Map();

    /* Mesh handles for chunks that went away; the renderer drains this. */
    this.retired = [];

    this.pendingMesh = [];
    this.fluidQueue = [];
    this.fluidSet = new Set();
    this.fallQueue = [];
    this.tickAccum = 0;
    this.time = 0;
  }

  /* ---------------------------------------------------------------- *
   * Access
   * ---------------------------------------------------------------- */

  key(cx, cz) { return cx + ',' + cz; }

  getChunk(cx, cz, create = false) {
    const k = this.key(cx, cz);
    let c = this.chunks.get(k);
    if (!c && create) {
      c = new Chunk(cx, cz);
      const saved = this.orphanEdits.get(k);
      if (saved) c.edits = new Map(saved);
      this.chunks.set(k, c);
    }
    return c || null;
  }

  getBlock(x, y, z) {
    if (y < 0 || y >= WORLD_HEIGHT) return 0;
    const c = this.chunks.get(this.key(x >> 4, z >> 4));
    if (!c) return 0;
    return c.blocks[(y << 8) | ((z & 15) << 4) | (x & 15)];
  }

  getLight(x, y, z) {
    if (y < 0 || y >= WORLD_HEIGHT) return { sky: y >= WORLD_HEIGHT ? 15 : 0, block: 0 };
    const c = this.chunks.get(this.key(x >> 4, z >> 4));
    if (!c) return { sky: 15, block: 0 };
    const v = c.light[(y << 8) | ((z & 15) << 4) | (x & 15)];
    return { sky: v >> 4, block: v & 15 };
  }

  getBiome(x, z) {
    const c = this.chunks.get(this.key(x >> 4, z >> 4));
    if (c && c.state !== 'empty') return c.biome[((z & 15) << 4) | (x & 15)];
    return biomeAt(x, z, this.seed);
  }

  highestBlock(x, z) {
    const c = this.chunks.get(this.key(x >> 4, z >> 4));
    if (!c) return terrainHeight(x, z, this.seed);
    return c.height[((z & 15) << 4) | (x & 15)];
  }

  /* Generation-time write: no relight, no edit record, no tick scheduling.
   * Decoration uses this by the thousand and cannot afford any of them. */
  setBlockGen(x, y, z, id) {
    if (y < 0 || y >= WORLD_HEIGHT) return;
    const c = this.getChunk(x >> 4, z >> 4, true);
    const i = (y << 8) | ((z & 15) << 4) | (x & 15);
    c.blocks[i] = id;
    const col = ((z & 15) << 4) | (x & 15);
    if (id !== 0 && y > c.height[col]) c.height[col] = y;
    if (id === 0 && y === c.height[col]) {
      let yy = y;
      while (yy > 0 && c.blocks[(yy << 8) | col] === 0) yy--;
      c.height[col] = yy;
    }
  }

  setBlock(x, y, z, id, record = true) {
    if (y < 0 || y >= WORLD_HEIGHT) return false;
    const c = this.getChunk(x >> 4, z >> 4, false);
    if (!c) return false;
    const lx = x & 15, lz = z & 15;
    const i = (y << 8) | (lz << 4) | lx;
    const old = c.blocks[i];
    if (old === id) return false;

    c.blocks[i] = id;
    if (record) c.edits.set(i, id);

    const col = (lz << 4) | lx;
    if (id !== 0 && y > c.height[col]) c.height[col] = y;
    else if (id === 0 && y >= c.height[col]) {
      let yy = Math.min(WORLD_HEIGHT - 1, c.height[col]);
      while (yy > 0 && c.blocks[(yy << 8) | col] === 0) yy--;
      c.height[col] = yy;
    }

    onBlockChanged(this, x, y, z, old, id);
    this.markAround(x, y, z);

    /* A change can start something moving: sand falls, water flows into the
     * hole, a torch's support disappears. */
    for (let d = 0; d < 7; d++) {
      const nx = x + (d === 0 ? 1 : d === 1 ? -1 : 0);
      const ny = y + (d === 2 ? 1 : d === 3 ? -1 : 0);
      const nz = z + (d === 4 ? 1 : d === 5 ? -1 : 0);
      this.scheduleUpdate(nx, ny, nz);
    }
    return true;
  }

  markAround(x, y, z) {
    const cx = x >> 4, cz = z >> 4;
    const lx = x & 15, lz = z & 15;
    const c = this.chunks.get(this.key(cx, cz));
    if (c) c.markDirty(y);
    if (lx === 0) this.markSection(cx - 1, cz, y);
    if (lx === 15) this.markSection(cx + 1, cz, y);
    if (lz === 0) this.markSection(cx, cz - 1, y);
    if (lz === 15) this.markSection(cx, cz + 1, y);
  }

  markSection(cx, cz, y) {
    const c = this.chunks.get(this.key(cx, cz));
    if (c) c.markDirty(y);
  }

  /* ---------------------------------------------------------------- *
   * Streaming
   * ---------------------------------------------------------------- */

  setGenerationBudget(ms) { this.genBudget = ms; }
  pendingCount() { return this.queue.length; }

  ensureAround(cx, cz, radius) {
    const r = radius + 1;          /* one extra ring, so the visible edge is decorated and lit */
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        if (dx * dx + dz * dz > r * r + r) continue;
        const k = this.key(cx + dx, cz + dz);
        if (this.chunks.has(k) || this.queued.has(k)) continue;
        this.queued.add(k);
        this.queue.push([cx + dx, cz + dz, dx * dx + dz * dz]);
      }
    }
    if (this.queue.length > 1) this.queue.sort((a, b) => a[2] - b[2]);
    this.unloadFar(cx, cz, radius + 3);
  }

  unloadFar(cx, cz, maxR) {
    if (this.chunks.size < (maxR * 2 + 1) * (maxR * 2 + 1) * 1.4) return;
    for (const [k, c] of this.chunks) {
      const dx = c.cx - cx, dz = c.cz - cz;
      if (dx * dx + dz * dz <= maxR * maxR) continue;
      if (c.edits.size) this.orphanEdits.set(k, new Map(c.edits));
      for (let s = 0; s < SECTIONS; s++) {
        if (c.meshes[s]) { this.retired.push(c.meshes[s]); c.meshes[s] = null; }
      }
      this.chunks.delete(k);
    }
  }

  stageOf(cx, cz) {
    const c = this.chunks.get(this.key(cx, cz));
    return c ? STAGE[c.state] : -1;
  }

  update(dt, playerPos) {
    const t0 = performance.now();

    /* 1. Generate from the queue. */
    while (this.queue.length && performance.now() - t0 < this.genBudget) {
      const [cx, cz] = this.queue.shift();
      const k = this.key(cx, cz);
      this.queued.delete(k);
      let c = this.chunks.get(k);
      if (c && c.state !== 'empty') continue;
      c = this.getChunk(cx, cz, true);
      generateChunk(c, this.seed);
      c.applyEdits();
    }

    /* 2. Decorate anything whose neighbours have caught up. */
    if (performance.now() - t0 < this.genBudget + 3) {
      for (const c of this.chunks.values()) {
        if (c.state !== 'generated') continue;
        let ready = true;
        for (const [dx, dz] of NEIGHBOURS) {
          if (this.stageOf(c.cx + dx, c.cz + dz) < STAGE.generated) { ready = false; break; }
        }
        if (!ready) continue;
        decorate(c, this.seed, this);
        c.state = 'decorated';
        if (performance.now() - t0 > this.genBudget + 3) break;
      }
    }

    /* 3. Light anything whose neighbours are decorated. */
    if (performance.now() - t0 < this.genBudget + 8) {
      for (const c of this.chunks.values()) {
        if (c.state !== 'decorated') continue;
        let ready = true;
        for (const [dx, dz] of NEIGHBOURS) {
          if (this.stageOf(c.cx + dx, c.cz + dz) < STAGE.decorated) { ready = false; break; }
        }
        if (!ready) continue;
        initSkyLight(c, this);
        c.state = 'lit';
        c.dirtyAll();
        if (performance.now() - t0 > this.genBudget + 8) break;
      }
    }

    this.time += dt;
  }

  /* Sections whose mesh is out of date. The caller consumes as many as it can
   * afford and hands the rest back. */
  dirtySections() {
    const out = this.pendingMesh;
    this.pendingMesh = [];
    for (const c of this.chunks.values()) {
      if (c.state !== 'lit' && c.state !== 'ready') continue;
      for (let s = 0; s < SECTIONS; s++) {
        if (c.dirty[s]) out.push({ chunk: c, sy: s });
      }
    }
    return out;
  }

  requeueSections(rest) { this.pendingMesh = rest; }

  /* ---------------------------------------------------------------- *
   * Raycast
   *
   * Amanatides and Woo: step from voxel to voxel along the ray, always
   * crossing the nearest of the three cell boundaries. A fixed-step march is
   * simpler and wrong — it misses thin blocks and reports the wrong face at
   * grazing angles, which players feel immediately as "it placed it on the
   * wrong side".
   * ---------------------------------------------------------------- */

  raycast(origin, dir, maxDist = 5) {
    let x = Math.floor(origin.x), y = Math.floor(origin.y), z = Math.floor(origin.z);
    const dx = dir.x, dy = dir.y, dz = dir.z;
    const stepX = dx > 0 ? 1 : -1, stepY = dy > 0 ? 1 : -1, stepZ = dz > 0 ? 1 : -1;
    const tDeltaX = Math.abs(1 / dx), tDeltaY = Math.abs(1 / dy), tDeltaZ = Math.abs(1 / dz);

    const bx = dx > 0 ? (x + 1 - origin.x) : (origin.x - x);
    const by = dy > 0 ? (y + 1 - origin.y) : (origin.y - y);
    const bz = dz > 0 ? (z + 1 - origin.z) : (origin.z - z);
    let tMaxX = tDeltaX === Infinity ? Infinity : tDeltaX * bx;
    let tMaxY = tDeltaY === Infinity ? Infinity : tDeltaY * by;
    let tMaxZ = tDeltaZ === Infinity ? Infinity : tDeltaZ * bz;

    let face = [0, 0, 0];
    let t = 0;

    for (let guard = 0; guard < 512; guard++) {
      const id = this.getBlock(x, y, z);
      if (id !== 0) {
        const def = blockDef(id);
        if (def.render !== 'liquid' && def.render !== 'none') {
          return { x, y, z, id, face, dist: t };
        }
      }
      if (tMaxX < tMaxY) {
        if (tMaxX < tMaxZ) { x += stepX; t = tMaxX; tMaxX += tDeltaX; face = [-stepX, 0, 0]; }
        else { z += stepZ; t = tMaxZ; tMaxZ += tDeltaZ; face = [0, 0, -stepZ]; }
      } else if (tMaxY < tMaxZ) {
        y += stepY; t = tMaxY; tMaxY += tDeltaY; face = [0, -stepY, 0];
      } else {
        z += stepZ; t = tMaxZ; tMaxZ += tDeltaZ; face = [0, 0, -stepZ];
      }
      if (t > maxDist) return null;
      if (y < 0 || y >= WORLD_HEIGHT) return null;
    }
    return null;
  }

  /* ---------------------------------------------------------------- *
   * Ticks
   * ---------------------------------------------------------------- */

  scheduleUpdate(x, y, z) {
    if (y < 0 || y >= WORLD_HEIGHT) return;
    const k = (((x & 0x3ffff) * 0x40000 + (z & 0x3ffff)) * 128) + y;
    if (this.fluidSet.has(k)) return;
    this.fluidSet.add(k);
    this.fluidQueue.push(x, y, z);
  }

  tick(dt, playerPos) {
    this.tickFluids();
    this.tickGravity();
    this.tickRandom(playerPos);
  }

  /*
   * Fluids, the cheap-but-convincing version. A water block looks for air below
   * it first and falls; failing that it spreads sideways, losing one level per
   * step, and stops at level 7. Sources never drain — which is why one bucket
   * can flood a mineshaft, exactly as it should.
   */
  tickFluids() {
    let budget = 240;
    const q = this.fluidQueue;
    while (q.length && budget-- > 0) {
      const x = q.shift(), y = q.shift(), z = q.shift();
      const k = (((x & 0x3ffff) * 0x40000 + (z & 0x3ffff)) * 128) + y;
      this.fluidSet.delete(k);

      const id = this.getBlock(x, y, z);
      if (id !== BLOCK.WATER && id !== BLOCK.LAVA) {
        /* Something that was holding a fluid up went away. */
        if (id === 0) {
          for (const [ax, ay, az] of [[x, y + 1, z], [x + 1, y, z], [x - 1, y, z], [x, y, z + 1], [x, y, z - 1]]) {
            const n = this.getBlock(ax, ay, az);
            if (n === BLOCK.WATER || n === BLOCK.LAVA) this.scheduleUpdate(ax, ay, az);
          }
        }
        continue;
      }

      const below = this.getBlock(x, y - 1, z);
      if (below === 0) {
        this.setBlock(x, y - 1, z, id, false);
        continue;
      }
      if (id === BLOCK.LAVA && below === BLOCK.WATER) {
        this.setBlock(x, y - 1, z, BLOCK.STONE, false);
        continue;
      }

      for (const [ax, az] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + ax, nz = z + az;
        const n = this.getBlock(nx, y, nz);
        if (n === 0) {
          /* Only spread sideways when there is something to spread over —
           * otherwise a waterfall would also build a lake in mid-air. */
          if (this.getBlock(nx, y - 1, nz) !== 0 || this.getBlock(x, y - 1, z) !== 0) {
            this.setBlock(nx, y, nz, id, false);
          }
        } else if (id === BLOCK.LAVA && n === BLOCK.WATER) {
          this.setBlock(nx, y, nz, BLOCK.COBBLESTONE, false);
        } else if (id === BLOCK.WATER && n === BLOCK.LAVA) {
          this.setBlock(nx, y, nz, BLOCK.COBBLESTONE, false);
        }
      }
    }
  }

  tickGravity() {
    let budget = 64;
    while (this.fallQueue.length && budget-- > 0) {
      const [x, y, z] = this.fallQueue.shift();
      const id = this.getBlock(x, y, z);
      if (!id || !blockDef(id).gravity) continue;
      if (this.getBlock(x, y - 1, z) !== 0) continue;
      this.setBlock(x, y, z, 0, false);
      let ny = y - 1;
      while (ny > 1 && this.getBlock(x, ny - 1, z) === 0) ny--;
      this.setBlock(x, ny, z, id, false);
    }
  }

  /* Three cells per loaded section per tick, which is Minecraft's own rate and
   * is why grass creeps across a dirt path over a few minutes rather than
   * instantly. */
  tickRandom(playerPos) {
    if (!playerPos) return;
    const pcx = Math.floor(playerPos.x) >> 4;
    const pcz = Math.floor(playerPos.z) >> 4;
    for (const c of this.chunks.values()) {
      if (c.state !== 'lit' && c.state !== 'ready') continue;
      if (Math.abs(c.cx - pcx) > 4 || Math.abs(c.cz - pcz) > 4) continue;
      for (let n = 0; n < 3; n++) {
        const lx = (Math.random() * 16) | 0;
        const lz = (Math.random() * 16) | 0;
        const y = 1 + ((Math.random() * (WORLD_HEIGHT - 2)) | 0);
        const i = (y << 8) | (lz << 4) | lx;
        const id = c.blocks[i];
        const x = (c.cx << 4) + lx, z = (c.cz << 4) + lz;

        if (id === BLOCK.GRASS_BLOCK) {
          const above = c.blocks[((y + 1) << 8) | (lz << 4) | lx];
          if (above !== 0 && isOpaque(above)) { this.setBlock(x, y, z, BLOCK.DIRT, false); }
        } else if (id === BLOCK.DIRT) {
          const above = this.getBlock(x, y + 1, z);
          if (above === 0 && this.getLight(x, y + 1, z).sky > 8) {
            for (const [dx, dz] of NEIGHBOURS) {
              if (this.getBlock(x + dx, y, z + dz) === BLOCK.GRASS_BLOCK) {
                this.setBlock(x, y, z, BLOCK.GRASS_BLOCK, false);
                break;
              }
            }
          }
        } else if (id === BLOCK.SNOW_LAYER || id === BLOCK.ICE) {
          if (this.getLight(x, y, z).block > 11) {
            this.setBlock(x, y, z, id === BLOCK.ICE ? BLOCK.WATER : 0, false);
          }
        }
      }
    }
  }

  addEntity(e) { this.entities.push(e); }
  removeEntity(e) {
    const i = this.entities.indexOf(e);
    if (i >= 0) this.entities.splice(i, 1);
  }

  /* ---------------------------------------------------------------- *
   * Persistence — the diff, and nothing else
   * ---------------------------------------------------------------- */

  save() {
    const out = {};
    for (const [k, c] of this.chunks) {
      if (c.edits.size) out[k] = c.serialize().edits;
    }
    for (const [k, m] of this.orphanEdits) {
      if (!out[k] && m.size) {
        const flat = [];
        for (const [i, id] of m) flat.push(i, id);
        out[k] = flat;
      }
    }
    return { seed: this.seed, edits: out };
  }

  load(data) {
    if (!data || !data.edits) return;
    for (const k of Object.keys(data.edits)) {
      const flat = data.edits[k];
      const m = new Map();
      for (let i = 0; i < flat.length; i += 2) m.set(flat[i], flat[i + 1]);
      this.orphanEdits.set(k, m);
    }
  }
}

export { SEA_LEVEL, WORLD_HEIGHT, CHUNK_SIZE, SECTIONS, SECTION_H, blockIndex };
