/*
 * world.js — the chunks that exist right now, and the rules that change them.
 *
 * Two jobs live here and they pull in opposite directions.
 *
 * The first is streaming. Everything the player can see is a Chunk in a Map,
 * and chunks arrive through a pipeline rather than all at once, because each
 * stage needs its neighbours to be at least one stage ahead of it:
 *
 *   generated   terrain exists, from the seed alone; no neighbour was consulted
 *   lit         sky and block light flooded, seeded from whatever neighbours
 *               are already lit, so a new chunk is not a black wall
 *   ready       decorated — trees, plants, ponds — which write across chunk
 *               borders and therefore need all eight neighbours generated,
 *               followed by a relight, because a tree that arrives after the
 *               light casts no shadow in it
 *
 * The whole pipeline runs on a millisecond budget per frame. A player
 * sprinting into fresh terrain is asking for perhaps forty chunks at once;
 * doing them in one frame is a two second freeze and doing them over twenty
 * frames is a view distance that briefly breathes. Nobody notices the second.
 * Within the budget, chunks already in flight are finished before new ones are
 * started, so the frontier turns into visible terrain instead of a growing
 * backlog of half-built chunks.
 *
 * The second job is simulation: fluids, falling sand, and Minecraft's random
 * block ticks. These run at 20 Hz from `tick`, off queues with their own hard
 * budgets, for the same reason — a bucket of water emptied into a mineshaft
 * must not be able to stall a frame, however long it takes to find the floor.
 *
 * This module never imports the renderer or the mesher. It reports which
 * sections need rebuilding through `dirtySections`, and main.js decides how
 * much of that it can afford this frame.
 */

import { Chunk, CHUNK_SIZE, WORLD_HEIGHT, SECTIONS, SECTION_H } from './chunk.js';
import { BLOCK, blockDef, isOpaque, isLiquid, isReplaceable } from './blocks.js';
import { biomeAt, biomeDef } from './biomes.js';
import { generateChunk, decorate, terrainHeight } from './generator.js';
import { initSkyLight, onBlockChanged } from './lighting.js';
import { rngFrom, hash2 } from '../core/rng.js';

/* ------------------------------------------------------------------ *
 * Constants
 * ------------------------------------------------------------------ */

const NEIGHBOURS = [
  [-1, -1], [0, -1], [1, -1],
  [-1, 0], [1, 0],
  [-1, 1], [0, 1], [1, 1],
];

/* Horizontal only: fluids spread sideways and fall, never climb. */
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]];

const STAGE = { empty: 0, generated: 1, lit: 2, ready: 3 };

/* How far a fluid travels from its source before it dies out. Water reaches
 * seven blocks, lava three, which is the difference between a lake and a
 * puddle and the reason lava is survivable. */
const WATER_RANGE = 7;
const LAVA_RANGE = 3;

/* Lava moves once every fourth tick — five times a second against water's
 * twenty. It is the single cheapest thing that makes lava feel heavy. */
const LAVA_PERIOD = 4;

/* Hard ceilings per tick. A flood that cannot be finished this tick is not
 * dropped, only postponed: the queue keeps it and the next tick continues. */
const FLUID_BUDGET = 192;

/* A cliff of sand undermined at the bottom is a lot of entities at once. Past
 * this many, the blocks simply stay where they are until the ones already
 * moving have landed. */
const MAX_FALLING = 96;

/* Falling blocks accelerate a little harder than a player does, and cap, so a
 * column of sand collapsing from the ceiling of a ravine does not take a
 * visible age to land. */
const FALL_GRAVITY = 26;
const FALL_TERMINAL = 45;

/* Minecraft's own rate: three cells per section per tick, in the chunks near
 * the player. It is why grass creeps over a dirt path in a couple of minutes
 * rather than instantly or never. */
const RANDOM_TICKS = 3;
const RANDOM_TICK_RADIUS = 3;

/* Light at which grass lives and snow and ice give up. */
const GRASS_MIN_LIGHT = 4;
const MELT_LIGHT = 11;
const WARM_BIOME = 0.5;

/* ------------------------------------------------------------------ *
 * Coordinate packing
 *
 * Both the chunk map and the fluid level map are keyed by a single number
 * rather than a string. A string key means one allocation per lookup, and
 * `getBlock` is the most-called function in the program — physics, the
 * mesher, lighting and every ray walk through it millions of times a second.
 * ------------------------------------------------------------------ */

/* 18 bits per horizontal axis: valid to +-131072 blocks, well past where
 * floating point stops describing a player's position accurately anyway. */
const XZ_MASK = 0x3ffff;
const XZ_SPAN = 0x40000;
const XZ_HALF = 0x20000;

/* Chunk coordinates, same trick at chunk scale. */
function chunkKey(cx, cz) {
  return ((cx & XZ_MASK) * XZ_SPAN) + (cz & XZ_MASK);
}

/* Block coordinates. Fits in 43 bits, so it stays an exact integer. */
function cellKey(x, y, z) {
  return ((((x & XZ_MASK) * XZ_SPAN) + (z & XZ_MASK)) * WORLD_HEIGHT) + y;
}

function cellY(k) { return k % WORLD_HEIGHT; }

function cellX(k) {
  const v = Math.floor(k / (WORLD_HEIGHT * XZ_SPAN)) & XZ_MASK;
  return v >= XZ_HALF ? v - XZ_SPAN : v;
}

function cellZ(k) {
  const v = Math.floor(k / WORLD_HEIGHT) % XZ_SPAN;
  return v >= XZ_HALF ? v - XZ_SPAN : v;
}

/* `performance` is not the DOM, but it is also not guaranteed, and this file
 * has to import cleanly under a bare Node. */
const now = (typeof performance === 'object' && performance && typeof performance.now === 'function')
  ? () => performance.now()
  : () => Date.now();

/* ------------------------------------------------------------------ *
 * World
 * ------------------------------------------------------------------ */

export class World {
  constructor(seed, opts = {}) {
    this.seed = seed | 0;
    this.chunks = new Map();
    this.entities = [];

    this.viewDistance = opts.viewDistance || 8;
    this.genBudget = opts.genBudget || 5;

    /* The pipeline, one list per stage. Scanning every loaded chunk for work
     * every frame would be a thousand iterations to find the three that moved;
     * a chunk instead announces itself when it becomes eligible. */
    this.queue = [];            /* [cx, cz, cx, cz, ...] in spiral order */
    this.queueAt = 0;           /* read cursor: shifting an array is O(n)   */
    this.queued = new Set();
    this.toLight = [];
    this.toDecorate = [];
    this.toRelight = [];

    /* Where the spiral was last built from, so a stationary player does not
     * rebuild a five hundred entry queue sixty times a second. */
    this.centreCx = NaN;
    this.centreCz = NaN;
    this.centreR = -1;

    /* Player edits belonging to chunks that are not loaded: everything the
     * player built out there, kept so that walking away and back does not
     * demolish it. Keyed by chunk, carrying its coordinates so `save` does not
     * have to decode the key. */
    this.orphans = new Map();

    /* Generation-time writes aimed at a chunk that does not exist yet — a
     * jungle tree at a corner can reach further than its neighbours. Replayed
     * the moment that chunk is generated. */
    this.spill = new Map();

    /* Mesh handles belonging to chunks that went away. The renderer owns GL
     * objects, so it drains this and deletes them; the world only lets go. */
    this.retired = [];

    /* Sections a mesher pass could not get to. */
    this.pendingMesh = [];

    /* Fluid and gravity work. `scheduled` dedupes both queues at once. */
    this.updateQueue = [];
    this.lavaQueue = [];
    this.scheduled = new Set();
    this.falling = 0;

    /*
     * Fluid depth, keyed by cell: 0 (absent) is a source, 1..range is flowing
     * and one step further from wherever it came from. A side table rather
     * than a data field on every block, because an ocean is millions of source
     * cells that all say the same thing and a waterfall is thirty that do not.
     */
    this.fluidLevels = new Map();

    this.time = 0;
    this.ticks = 0;

    /* One-entry chunk cache. Consecutive block reads almost always land in the
     * same chunk — a mesher pass is 4096 of them in a row. */
    this._ck = NaN;
    this._cc = null;
  }

  /* ---------------------------------------------------------------- *
   * Access
   * ---------------------------------------------------------------- */

  key(cx, cz) { return chunkKey(cx, cz); }

  /* Not through the cache: this is the cold path and callers use it to test
   * for existence, which must not evict a live chunk. */
  getChunk(cx, cz, create = false) {
    const k = chunkKey(cx, cz);
    let c = this.chunks.get(k);
    if (!c && create) {
      c = new Chunk(cx, cz);
      const orphan = this.orphans.get(k);
      if (orphan) {
        c.edits = new Map(orphan.edits);
        this.orphans.delete(k);
      }
      this.chunks.set(k, c);
      this._ck = NaN;
    }
    return c || null;
  }

  chunkFor(x, z) {
    const k = chunkKey(x >> 4, z >> 4);
    if (k === this._ck) return this._cc;
    const c = this.chunks.get(k) || null;
    this._ck = k;
    this._cc = c;
    return c;
  }

  getBlock(x, y, z) {
    if (y < 0 || y >= WORLD_HEIGHT) return 0;
    const c = this.chunkFor(x, z);
    if (!c) return 0;
    return c.blocks[(y << 8) | ((z & 15) << 4) | (x & 15)];
  }

  /*
   * Sky and block light as a pair. Outside a loaded chunk the answer is full
   * daylight rather than darkness: an unloaded neighbour is the edge of the
   * world, and reporting it as unlit would draw a black band along the far
   * edge of the view distance on every frame.
   */
  getLight(x, y, z) {
    if (y >= WORLD_HEIGHT) return { sky: 15, block: 0 };
    if (y < 0) return { sky: 0, block: 0 };
    const c = this.chunkFor(x, z);
    if (!c) return { sky: 15, block: 0 };
    const v = c.light[(y << 8) | ((z & 15) << 4) | (x & 15)];
    return { sky: v >> 4, block: v & 15 };
  }

  /* The brighter of the two channels, without the object. */
  lightLevel(x, y, z) {
    if (y >= WORLD_HEIGHT) return 15;
    if (y < 0) return 0;
    const c = this.chunkFor(x, z);
    if (!c) return 15;
    const v = c.light[(y << 8) | ((z & 15) << 4) | (x & 15)];
    const sky = v >> 4;
    const block = v & 15;
    return sky > block ? sky : block;
  }

  blockLight(x, y, z) {
    if (y < 0 || y >= WORLD_HEIGHT) return 0;
    const c = this.chunkFor(x, z);
    if (!c) return 0;
    return c.light[(y << 8) | ((z & 15) << 4) | (x & 15)] & 15;
  }

  /* Loaded chunks answer from their stored biome map; anything else answers
   * from the noise, which gives the same id the chunk would have stored. */
  getBiome(x, z) {
    const c = this.chunkFor(x, z);
    if (c && c.state !== 'empty') return c.biome[((z & 15) << 4) | (x & 15)];
    return biomeAt(x, z, this.seed);
  }

  highestBlock(x, z) {
    const c = this.chunkFor(x, z);
    if (!c || c.state === 'empty') return terrainHeight(x, z, this.seed);
    return c.height[((z & 15) << 4) | (x & 15)];
  }

  /* ---------------------------------------------------------------- *
   * Writing
   * ---------------------------------------------------------------- */

  /*
   * Generation-time write: no relight, no edit record, no tick scheduling.
   * Decoration does this by the thousand per chunk and could afford none of
   * them. A write aimed at a chunk that has not been generated yet is held in
   * `spill` rather than dropped, so a tree at a corner keeps its far leaves.
   */
  setBlockGen(x, y, z, id) {
    if (y < 0 || y >= WORLD_HEIGHT) return;
    const cx = x >> 4;
    const cz = z >> 4;
    const k = chunkKey(cx, cz);
    const c = this.chunks.get(k);
    const i = (y << 8) | ((z & 15) << 4) | (x & 15);

    if (!c || c.state === 'empty') {
      let list = this.spill.get(k);
      if (!list) { list = []; this.spill.set(k, list); }
      list.push(i, id);
      return;
    }

    c.blocks[i] = id;

    const col = i & 255;
    if (id !== 0) {
      if (y > c.height[col]) c.height[col] = y;
    } else if (y === c.height[col]) {
      let yy = y;
      while (yy > 0 && c.blocks[(yy << 8) | col] === 0) yy--;
      c.height[col] = yy;
    }

    c.markDirty(y);

    /* Writing into a chunk whose light is already final invalidates it. The
     * relight is deferred rather than done here: decoration is thousands of
     * these calls and a flood per call would cost more than the terrain. */
    if (c.state === 'ready' && !c.relightPending) {
      c.relightPending = true;
      this.toRelight.push(c);
    }
  }

  /*
   * The one write that does everything: light, heightmap, meshes, and the
   * ticks that follow from a block appearing or disappearing. `record` is what
   * separates a pickaxe from the generator — recorded writes are the only
   * thing a save file contains.
   */
  setBlock(x, y, z, id, record = true) {
    if (y < 0 || y >= WORLD_HEIGHT) return false;
    const c = this.getChunk(x >> 4, z >> 4, false);
    if (!c) return false;

    const lx = x & 15;
    const lz = z & 15;
    const i = (y << 8) | (lz << 4) | lx;
    const old = c.blocks[i];
    if (old === id) return false;

    c.blocks[i] = id;
    if (record) c.edits.set(i, id);

    /* A cell that stops being a fluid stops having a depth. */
    if (id !== BLOCK.WATER && id !== BLOCK.LAVA) this.fluidLevels.delete(cellKey(x, y, z));

    const col = (lz << 4) | lx;
    if (id !== 0) {
      if (y > c.height[col]) c.height[col] = y;
    } else if (y === c.height[col]) {
      let yy = y;
      while (yy > 0 && c.blocks[(yy << 8) | col] === 0) yy--;
      c.height[col] = yy;
    }

    /* Relight before marking dirty: the lighting pass marks sections of its
     * own as it floods, and the mesher wants the final light either way. */
    onBlockChanged(this, x, y, z, old, id);
    this.markAround(x, y, z);

    /* Something may now be able to move: sand loses its support, water finds
     * a hole, lava reaches what was behind the wall. */
    this.scheduleUpdate(x, y, z);
    this.scheduleUpdate(x + 1, y, z);
    this.scheduleUpdate(x - 1, y, z);
    this.scheduleUpdate(x, y + 1, z);
    this.scheduleUpdate(x, y - 1, z);
    this.scheduleUpdate(x, y, z + 1);
    this.scheduleUpdate(x, y, z - 1);
    return true;
  }

  /*
   * Mark the meshes a change at (x, y, z) invalidates. `Chunk.markDirty`
   * handles the section above or below across a vertical seam; the horizontal
   * seam is this function's problem, because smooth lighting and face culling
   * both read one block into the neighbouring chunk.
   */
  markAround(x, y, z) {
    const cx = x >> 4;
    const cz = z >> 4;
    const c = this.chunks.get(chunkKey(cx, cz));
    if (c) c.markDirty(y);
    const lx = x & 15;
    const lz = z & 15;
    if (lx === 0) this.markSection(cx - 1, cz, y);
    else if (lx === 15) this.markSection(cx + 1, cz, y);
    if (lz === 0) this.markSection(cx, cz - 1, y);
    else if (lz === 15) this.markSection(cx, cz + 1, y);
  }

  markSection(cx, cz, y) {
    const c = this.chunks.get(chunkKey(cx, cz));
    if (c) c.markDirty(y);
  }

  /* ---------------------------------------------------------------- *
   * Streaming
   * ---------------------------------------------------------------- */

  setGenerationBudget(ms) { this.genBudget = Math.max(0, ms || 0); }

  /*
   * How much of the pipeline is still owed. Chunks waiting on a neighbour that
   * will never exist — the outermost queued ring, whose own neighbours were
   * never asked for — are not counted, or the loading screen would wait for
   * them forever.
   */
  pendingCount() {
    let n = (this.queue.length - this.queueAt) >> 1;
    n += this.toLight.length;
    n += this.toRelight.length;
    for (let i = 0; i < this.toDecorate.length; i++) {
      if (this.decorable(this.toDecorate[i])) n++;
    }
    return n;
  }

  /*
   * Queue every chunk within `radius` of (cx, cz), nearest first, and drop
   * what has fallen behind. The order is a square spiral out from the centre:
   * the chunk under the player's feet is worth more than the one at the edge
   * of the fog, and a player walking north wants the ring in front of them
   * before the ring behind.
   *
   * The queue is rebuilt only when the centre or the radius changes, which is
   * once per chunk crossed rather than once per frame.
   */
  ensureAround(cx, cz, radius) {
    if (cx === this.centreCx && cz === this.centreCz && radius === this.centreR) {
      return this.pendingCount();
    }
    this.centreCx = cx;
    this.centreCz = cz;
    this.centreR = radius;

    /* One ring past the visible edge, so the last visible ring has the eight
     * generated neighbours that decoration and lighting both need. */
    const r = radius + 1;
    const keep = r * r + r;

    this.queue.length = 0;
    this.queueAt = 0;
    this.queued.clear();

    for (let ring = 0; ring <= r; ring++) {
      for (let dz = -ring; dz <= ring; dz++) {
        for (let dx = -ring; dx <= ring; dx++) {
          /* Perimeter of this ring only; the interior was emitted already. */
          const cheb = Math.abs(dx) > Math.abs(dz) ? Math.abs(dx) : Math.abs(dz);
          if (cheb !== ring) continue;
          if (dx * dx + dz * dz > keep) continue;
          const x = cx + dx;
          const z = cz + dz;
          const k = chunkKey(x, z);
          if (this.chunks.has(k) || this.queued.has(k)) continue;
          this.queued.add(k);
          this.queue.push(x, z);
        }
      }
    }

    this.unloadFar(cx, cz, radius + 2);
    return this.pendingCount();
  }

  /*
   * Everything past `maxR` goes. The blocks are a pure function of the seed
   * and can be regenerated for free; the player's edits cannot, so those move
   * to `orphans` and come back the moment the chunk is loaded again. The mesh
   * handles are GL objects this module must not touch, so they go on `retired`
   * for the renderer to delete.
   */
  unloadFar(cx, cz, maxR) {
    const far = maxR * maxR;
    for (const [k, c] of this.chunks) {
      const dx = c.cx - cx;
      const dz = c.cz - cz;
      if (dx * dx + dz * dz <= far) continue;

      if (c.edits.size) this.orphans.set(k, { cx: c.cx, cz: c.cz, edits: new Map(c.edits) });
      for (let s = 0; s < SECTIONS; s++) {
        if (c.meshes[s]) { this.retired.push(c.meshes[s]); c.meshes[s] = null; }
      }
      this.chunks.delete(k);
    }
    this._ck = NaN;
    this._cc = null;

    /* Pipeline lists may still name chunks that just left. */
    this.toLight = this.toLight.filter((c) => this.chunks.get(chunkKey(c.cx, c.cz)) === c);
    this.toDecorate = this.toDecorate.filter((c) => this.chunks.get(chunkKey(c.cx, c.cz)) === c);
    this.toRelight = this.toRelight.filter((c) => this.chunks.get(chunkKey(c.cx, c.cz)) === c);
  }

  stageOf(cx, cz) {
    const c = this.chunks.get(chunkKey(cx, cz));
    return c ? (STAGE[c.state] ?? 0) : -1;
  }

  /* Decoration writes across borders, so it needs all eight neighbours to
   * hold real terrain before it starts planting into them. */
  decorable(c) {
    if (!c || c.state !== 'lit') return false;
    for (let i = 0; i < NEIGHBOURS.length; i++) {
      if (this.stageOf(c.cx + NEIGHBOURS[i][0], c.cz + NEIGHBOURS[i][1]) < STAGE.generated) return false;
    }
    return true;
  }

  /*
   * One unit of pipeline work, or false when there is none. Finishing beats
   * starting: a relight completes a chunk that is already on screen, and
   * generating another chunk only makes the backlog longer.
   */
  step() {
    if (this.toRelight.length) {
      const c = this.toRelight.pop();
      c.relightPending = false;
      if (this.chunks.get(chunkKey(c.cx, c.cz)) === c && c.state !== 'empty') {
        initSkyLight(c, this);
        c.dirtyAll();
      }
      return true;
    }

    for (let i = this.toDecorate.length - 1; i >= 0; i--) {
      const c = this.toDecorate[i];
      if (!this.decorable(c)) continue;
      this.toDecorate.splice(i, 1);
      decorate(c, this.seed, this);
      c.state = 'ready';
      /* Its own light was flooded before the trees existed. */
      if (!c.relightPending) { c.relightPending = true; this.toRelight.push(c); }
      c.dirtyAll();
      return true;
    }

    if (this.toLight.length) {
      const c = this.toLight.pop();
      if (this.chunks.get(chunkKey(c.cx, c.cz)) === c && c.state === 'generated') {
        initSkyLight(c, this);
        c.state = 'lit';
        this.toDecorate.push(c);
      }
      return true;
    }

    while (this.queueAt < this.queue.length) {
      const cx = this.queue[this.queueAt++];
      const cz = this.queue[this.queueAt++];
      const k = chunkKey(cx, cz);
      this.queued.delete(k);
      if (this.chunks.has(k)) continue;

      const c = this.getChunk(cx, cz, true);
      generateChunk(c, this.seed, this);
      if (c.state === 'empty') c.state = 'generated';

      /* Order matters: a neighbour's tree first, then the player's changes,
       * because a player who chopped that tree down expects it to stay down. */
      const held = this.spill.get(k);
      if (held) {
        for (let i = 0; i + 1 < held.length; i += 2) c.blocks[held[i]] = held[i + 1];
        this.spill.delete(k);
        for (let lz = 0; lz < CHUNK_SIZE; lz++) {
          for (let lx = 0; lx < CHUNK_SIZE; lx++) recomputeColumn(c, lx, lz);
        }
      }
      c.applyEdits();

      this.toLight.push(c);
      return true;
    }

    if (this.queueAt > 0 && this.queueAt >= this.queue.length) {
      this.queue.length = 0;
      this.queueAt = 0;
    }
    return false;
  }

  /*
   * Spend the budget on the pipeline. The do/while guarantees one unit of
   * progress even at a budget of zero, so a pathologically slow frame cannot
   * stop the world from ever loading.
   */
  update(dt, playerPos) {
    void playerPos;
    const t0 = now();
    do {
      if (!this.step()) break;
    } while (now() - t0 < this.genBudget);
    this.time += dt || 0;
  }

  /*
   * Sections whose mesh is out of date, as {chunk, sy}. The caller meshes as
   * many as it can afford, clears their dirty flag, and hands the rest back
   * through `requeueSections`; anything still flagged shows up again next
   * frame. Only finished chunks are offered — meshing a chunk between its
   * lighting and its trees would show the trees popping in a frame later.
   */
  dirtySections() {
    const out = this.pendingMesh;
    this.pendingMesh = [];

    const seen = new Set();
    for (let i = out.length - 1; i >= 0; i--) {
      const job = out[i];
      const c = job.chunk;
      /* Drop jobs for chunks that were unloaded while they waited. */
      if (!c || this.chunks.get(chunkKey(c.cx, c.cz)) !== c || !c.dirty[job.sy]) {
        out.splice(i, 1);
        continue;
      }
      seen.add(chunkKey(c.cx, c.cz) * SECTIONS + job.sy);
    }

    for (const c of this.chunks.values()) {
      if (c.state !== 'ready') continue;
      const base = chunkKey(c.cx, c.cz) * SECTIONS;
      for (let s = 0; s < SECTIONS; s++) {
        if (!c.dirty[s]) continue;
        if (seen.has(base + s)) continue;
        out.push({ chunk: c, sy: s });
      }
    }
    return out;
  }

  requeueSections(rest) { this.pendingMesh = rest || []; }

  /* ---------------------------------------------------------------- *
   * Raycast
   *
   * Amanatides and Woo: step from voxel to voxel, always crossing whichever of
   * the three cell boundaries is nearest. The alternative — marching a fixed
   * step and testing where you land — is simpler and wrong: it steps over
   * blocks thinner than the step, and at a grazing angle it reports the face
   * you did not enter, which players feel instantly as a block placed on the
   * wrong side of the one they aimed at.
   * ---------------------------------------------------------------- */

  raycast(origin, dir, maxDist = 5) {
    const ox = origin.x !== undefined ? origin.x : origin[0];
    const oy = origin.y !== undefined ? origin.y : origin[1];
    const oz = origin.z !== undefined ? origin.z : origin[2];
    let dx = dir.x !== undefined ? dir.x : dir[0];
    let dy = dir.y !== undefined ? dir.y : dir[1];
    let dz = dir.z !== undefined ? dir.z : dir[2];

    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (!(len > 0)) return null;
    dx /= len; dy /= len; dz /= len;

    let x = Math.floor(ox);
    let y = Math.floor(oy);
    let z = Math.floor(oz);

    const stepX = dx > 0 ? 1 : -1;
    const stepY = dy > 0 ? 1 : -1;
    const stepZ = dz > 0 ? 1 : -1;

    /* Distance along the ray between successive crossings of each axis. A
     * component of exactly zero never crosses, and Infinity says so without a
     * branch in the loop. */
    const tdx = dx === 0 ? Infinity : Math.abs(1 / dx);
    const tdy = dy === 0 ? Infinity : Math.abs(1 / dy);
    const tdz = dz === 0 ? Infinity : Math.abs(1 / dz);

    let tmx = tdx === Infinity ? Infinity : tdx * (dx > 0 ? (x + 1 - ox) : (ox - x));
    let tmy = tdy === Infinity ? Infinity : tdy * (dy > 0 ? (y + 1 - oy) : (oy - y));
    let tmz = tdz === Infinity ? Infinity : tdz * (dz > 0 ? (z + 1 - oz) : (oz - z));

    let nx = 0;
    let ny = 0;
    let nz = 0;
    let t = 0;

    /* Guard: at maxDist 5 the true bound is about 15 steps. The loop cannot
     * run away, but a NaN in the direction would make it try. */
    const guard = Math.ceil(maxDist * 3) + 8;
    for (let i = 0; i < guard; i++) {
      if (y >= 0 && y < WORLD_HEIGHT) {
        const id = this.getBlock(x, y, z);
        if (id !== 0) {
          const kind = blockDef(id).render;
          /* Air is not a target, water is swum through, and 'none' is a block
           * with no body at all. Everything else, including plants and glass,
           * is aimable — you can break tall grass. */
          if (kind !== 'liquid' && kind !== 'none') {
            return { x, y, z, id, face: [nx, ny, nz], dist: t };
          }
        }
      }

      if (tmx < tmy) {
        if (tmx < tmz) { x += stepX; t = tmx; tmx += tdx; nx = -stepX; ny = 0; nz = 0; }
        else { z += stepZ; t = tmz; tmz += tdz; nx = 0; ny = 0; nz = -stepZ; }
      } else if (tmy < tmz) {
        y += stepY; t = tmy; tmy += tdy; nx = 0; ny = -stepY; nz = 0;
      } else {
        z += stepZ; t = tmz; tmz += tdz; nx = 0; ny = 0; nz = -stepZ;
      }

      if (t > maxDist) return null;
      if (y < -1 || y > WORLD_HEIGHT) return null;
    }
    return null;
  }

  /* ---------------------------------------------------------------- *
   * The game tick
   * ---------------------------------------------------------------- */

  /*
   * One 20 Hz tick. `dt` is used only by things that move continuously —
   * falling blocks — because everything else here is counted in ticks, not
   * seconds, and has to stay that way to be reproducible.
   */
  tick(dt, playerPos) {
    this.ticks++;
    this.tickFluids();
    this.tickFalling(dt || 0.05);
    this.tickRandom(playerPos);
  }

  /* Ask for a cell to be re-examined. Deduped, because a single block break
   * schedules seven cells and each of those schedules seven more. */
  scheduleUpdate(x, y, z) {
    if (y < 0 || y >= WORLD_HEIGHT) return;
    const k = cellKey(x, y, z);
    if (this.scheduled.has(k)) return;
    this.scheduled.add(k);
    this.updateQueue.push(k);
  }

  /* --- fluids ----------------------------------------------------- */

  /*
   * Water first, every tick; lava only on every fourth. Both draw from the
   * same budget, so a lava tick is not four times the work of a water tick.
   */
  tickFluids() {
    let budget = FLUID_BUDGET;
    const lavaTick = (this.ticks % LAVA_PERIOD) === 0;

    let read = 0;
    const q = this.updateQueue;
    while (read < q.length && budget > 0) {
      const k = q[read++];
      const x = cellX(k);
      const y = cellY(k);
      const z = cellZ(k);
      const id = this.getBlock(x, y, z);

      if (id === BLOCK.LAVA && !lavaTick) {
        /* Stays claimed in `scheduled`, so it is not queued twice. */
        this.lavaQueue.push(k);
        continue;
      }
      this.scheduled.delete(k);
      budget--;

      if (id === BLOCK.WATER || id === BLOCK.LAVA) this.fluidStep(x, y, z, id);
      else this.checkFalling(x, y, z, id);
    }
    if (read >= q.length) q.length = 0;
    else if (read > 0) q.splice(0, read);

    if (!lavaTick) return;

    const lq = this.lavaQueue;
    let lread = 0;
    while (lread < lq.length && budget > 0) {
      const k = lq[lread++];
      this.scheduled.delete(k);
      budget--;
      const x = cellX(k);
      const y = cellY(k);
      const z = cellZ(k);
      if (this.getBlock(x, y, z) === BLOCK.LAVA) this.fluidStep(x, y, z, BLOCK.LAVA);
    }
    if (lread >= lq.length) lq.length = 0;
    else if (lread > 0) lq.splice(0, lread);
  }

  fluidLevelAt(x, y, z) {
    return this.fluidLevels.get(cellKey(x, y, z)) || 0;
  }

  /* Anything a fluid can move into: air, and the plants and snow layers it
   * washes away. Never another fluid — that is a meeting, handled separately. */
  floodable(id) {
    return id === BLOCK.AIR || (isReplaceable(id) && !isLiquid(id));
  }

  /*
   * One step of one fluid cell.
   *
   * A source (level 0) is never consumed, which is the whole reason a single
   * bucket can flood a mineshaft. A flowing cell is only as alive as its
   * supply: it must be able to see the fluid above it or a shallower cell of
   * the same fluid beside it, or it evaporates. Without that check, breaking a
   * source leaves its flow hanging in the air forever.
   */
  fluidStep(x, y, z, id) {
    const water = id === BLOCK.WATER;
    const range = water ? WATER_RANGE : LAVA_RANGE;
    const level = this.fluidLevelAt(x, y, z);

    if (level > 0 && !this.supplied(x, y, z, id, level)) {
      this.setBlock(x, y, z, BLOCK.AIR, false);
      return;
    }

    /* Down first, and at full strength: a waterfall does not get weaker on the
     * way down, it spreads its full seven blocks from where it lands. */
    if (y > 0) {
      const below = this.getBlock(x, y - 1, z);
      if (this.floodable(below)) {
        this.placeFluid(x, y - 1, z, id, 1);
        return;
      }
      if (this.meet(x, y, z, id, level, x, y - 1, z, below)) return;
      /* A fluid that is falling does not also spread sideways. */
      if (below === id && this.fluidLevelAt(x, y - 1, z) > 0) return;
    }

    if (level >= range) return;

    for (let s = 0; s < SIDES.length; s++) {
      const nx = x + SIDES[s][0];
      const nz = z + SIDES[s][1];
      const n = this.getBlock(nx, y, nz);

      if (this.floodable(n)) {
        this.placeFluid(nx, y, nz, id, level + 1);
      } else if (n === id) {
        /* A neighbour further from the source than it needs to be is a leftover
         * of an older path; pulling it up keeps a lake at one depth. */
        const nl = this.fluidLevelAt(nx, y, nz);
        if (nl > level + 1) {
          this.fluidLevels.set(cellKey(nx, y, nz), level + 1);
          this.scheduleUpdate(nx, y, nz);
        }
      } else if (this.meet(x, y, z, id, level, nx, y, nz, n)) {
        /* This cell just turned to stone; there is nothing left to spread. */
        return;
      }
    }
  }

  /* Is this flowing cell still fed by something? */
  supplied(x, y, z, id, level) {
    if (y + 1 < WORLD_HEIGHT && this.getBlock(x, y + 1, z) === id) return true;
    for (let s = 0; s < SIDES.length; s++) {
      const nx = x + SIDES[s][0];
      const nz = z + SIDES[s][1];
      if (this.getBlock(nx, y, nz) !== id) continue;
      if (this.fluidLevelAt(nx, y, nz) < level) return true;
    }
    return false;
  }

  placeFluid(x, y, z, id, level) {
    if (this.setBlock(x, y, z, id, false)) {
      this.fluidLevels.set(cellKey(x, y, z), level);
      this.scheduleUpdate(x, y, z);
    }
  }

  /*
   * Water and lava in contact. The lava is always the one that changes state,
   * whichever of the two arrived: a lava source is quenched into obsidian, and
   * lava that is merely flowing is thin enough to freeze into cobblestone.
   * Returns true when the calling cell itself was consumed.
   */
  meet(sx, sy, sz, id, level, tx, ty, tz, other) {
    if (id === BLOCK.WATER && other === BLOCK.LAVA) {
      const ll = this.fluidLevelAt(tx, ty, tz);
      this.setBlock(tx, ty, tz, ll === 0 ? BLOCK.OBSIDIAN : BLOCK.COBBLESTONE, false);
      return false;
    }
    if (id === BLOCK.LAVA && other === BLOCK.WATER) {
      this.setBlock(sx, sy, sz, level === 0 ? BLOCK.OBSIDIAN : BLOCK.COBBLESTONE, false);
      return true;
    }
    return false;
  }

  /* --- gravity ---------------------------------------------------- */

  /*
   * Sand and gravel with nothing under them stop being blocks and become
   * entities, so they are seen to fall rather than teleporting downwards a
   * block at a time. The entity carries the id it will turn back into.
   */
  checkFalling(x, y, z, id) {
    if (y <= 0 || id === BLOCK.AIR) return;
    if (!blockDef(id).gravity) return;
    const below = this.getBlock(x, y - 1, z);
    if (!this.floodable(below) && !isLiquid(below)) return;
    if (this.falling >= MAX_FALLING) return;

    this.setBlock(x, y, z, BLOCK.AIR, false);
    this.falling++;
    this.entities.push({
      kind: 'falling',
      id,
      pos: { x: x + 0.5, y, z: z + 0.5 },
      vel: { x: 0, y: 0, z: 0 },
    });
  }

  /*
   * Move every falling block. `pos.y` is the bottom of the cube, so the cell
   * it lands on top of is the first non-passable cell at or below it, and the
   * block reappears in the cell above that one.
   */
  tickFalling(dt) {
    const list = this.entities;
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      if (!e || e.kind !== 'falling') continue;

      e.vel.y -= FALL_GRAVITY * dt;
      if (e.vel.y < -FALL_TERMINAL) e.vel.y = -FALL_TERMINAL;

      const x = Math.floor(e.pos.x);
      const z = Math.floor(e.pos.z);
      const nextY = e.pos.y + e.vel.y * dt;

      let land = -1;
      const from = Math.min(WORLD_HEIGHT - 1, Math.floor(e.pos.y));
      const to = Math.max(0, Math.floor(nextY));
      for (let yy = from; yy >= to; yy--) {
        const b = this.getBlock(x, yy, z);
        if (b !== BLOCK.AIR && !isReplaceable(b)) { land = yy + 1; break; }
      }
      if (nextY <= 0 && land < 0) land = 0;

      if (land < 0) {
        e.pos.y = nextY;
        continue;
      }

      list.splice(i, 1);
      this.falling--;
      if (land >= WORLD_HEIGHT) continue;
      /* Landing on top of something that is itself replaceable — a torch, a
       * flower — destroys it, exactly as in Minecraft. */
      this.setBlock(x, land, z, e.id, false);
    }
  }

  /* --- random ticks ----------------------------------------------- */

  /*
   * Three cells per section per tick in the chunks near the player. The stream
   * is seeded from the tick number and the world seed rather than
   * `Math.random`, so a recorded session replays identically and a bug in
   * grass spread can be reproduced from two integers.
   */
  tickRandom(playerPos) {
    if (!playerPos) return;
    const px = playerPos.x !== undefined ? playerPos.x : playerPos[0];
    const pz = playerPos.z !== undefined ? playerPos.z : playerPos[2];
    const pcx = Math.floor(px) >> 4;
    const pcz = Math.floor(pz) >> 4;
    const rng = rngFrom(hash2(this.ticks, this.seed, 0x51ed270b));

    for (const c of this.chunks.values()) {
      if (c.state !== 'ready') continue;
      if (Math.abs(c.cx - pcx) > RANDOM_TICK_RADIUS) continue;
      if (Math.abs(c.cz - pcz) > RANDOM_TICK_RADIUS) continue;

      const ox = c.cx << 4;
      const oz = c.cz << 4;
      for (let sy = 0; sy < SECTIONS; sy++) {
        for (let n = 0; n < RANDOM_TICKS; n++) {
          const lx = rng.int(CHUNK_SIZE);
          const lz = rng.int(CHUNK_SIZE);
          const y = sy * SECTION_H + rng.int(SECTION_H);
          const id = c.blocks[(y << 8) | (lz << 4) | lx];
          if (id === BLOCK.AIR) continue;
          this.randomTick(ox + lx, y, oz + lz, id, rng);
        }
      }
    }
  }

  randomTick(x, y, z, id, rng) {
    switch (id) {
      case BLOCK.GRASS_BLOCK: {
        const above = this.getBlock(x, y + 1, z);
        /* Buried grass suffocates back into dirt. */
        if (above !== BLOCK.AIR && isOpaque(above)) {
          this.setBlock(x, y, z, BLOCK.DIRT, false);
          return;
        }
        if (this.lightLevel(x, y + 1, z) < GRASS_MIN_LIGHT + 5) return;
        /* One neighbour per tick, in the 3x3x3 around this block: grass creeps
         * up and down a one-block step, which is what makes a path re-grow. */
        const tx = x + rng.int(3) - 1;
        const ty = y + rng.int(3) - 1;
        const tz = z + rng.int(3) - 1;
        if (this.getBlock(tx, ty, tz) !== BLOCK.DIRT) return;
        const over = this.getBlock(tx, ty + 1, tz);
        if (over !== BLOCK.AIR && isOpaque(over)) return;
        if (this.lightLevel(tx, ty + 1, tz) < GRASS_MIN_LIGHT) return;
        this.setBlock(tx, ty, tz, BLOCK.GRASS_BLOCK, false);
        return;
      }

      case BLOCK.SNOW_LAYER:
      case BLOCK.SNOW_BLOCK: {
        /* Torchlight melts snow; daylight does not, or a snowy plain would
         * disappear the first morning. */
        if (this.blockLight(x, y, z) > MELT_LIGHT) this.setBlock(x, y, z, BLOCK.AIR, false);
        return;
      }

      case BLOCK.ICE: {
        const warm = biomeDef(this.getBiome(x, z)).temp > WARM_BIOME;
        if (!warm && this.blockLight(x, y, z) <= MELT_LIGHT) return;
        this.setBlock(x, y, z, BLOCK.WATER, false);
        return;
      }

      case BLOCK.SUGAR_CANE: {
        if (this.getBlock(x, y + 1, z) !== BLOCK.AIR) return;
        let h = 1;
        while (h < 3 && this.getBlock(x, y - h, z) === BLOCK.SUGAR_CANE) h++;
        if (h >= 3) return;
        if (!rng.chance(0.5)) return;
        this.setBlock(x, y + 1, z, BLOCK.SUGAR_CANE, false);
        return;
      }

      default:
    }
  }

  /* ---------------------------------------------------------------- *
   * Entities
   *
   * The world owns the list because falling blocks are world state, but it
   * only simulates the kinds it created. Mobs and dropped items live here too
   * and are stepped by their own modules.
   * ---------------------------------------------------------------- */

  addEntity(e) {
    if (e) this.entities.push(e);
    return e;
  }

  removeEntity(e) {
    const i = this.entities.indexOf(e);
    if (i < 0) return false;
    if (e.kind === 'falling') this.falling--;
    this.entities.splice(i, 1);
    return true;
  }

  /* ---------------------------------------------------------------- *
   * Persistence — the diff, and nothing else
   *
   * A saved world is the seed plus the blocks the player changed. Terrain is
   * reproducible, so storing it would be storing a function's output next to
   * its input; a house is not, so it is all that is written. That keeps a save
   * at a few kilobytes and makes it JSON, which `localStorage` can hold.
   *
   * Fluid depth is deliberately not saved. A reloaded world re-floods from its
   * sources within a second or two, and the alternative is persisting a map
   * that can be larger than every edit combined.
   * ---------------------------------------------------------------- */

  save() {
    const chunks = [];
    for (const c of this.chunks.values()) {
      if (!c.edits.size) continue;
      chunks.push(c.serialize());
    }
    for (const o of this.orphans.values()) {
      if (!o.edits.size) continue;
      const flat = new Array(o.edits.size * 2);
      let n = 0;
      for (const [i, id] of o.edits) { flat[n++] = i; flat[n++] = id; }
      chunks.push({ cx: o.cx, cz: o.cz, edits: flat });
    }
    return { seed: this.seed, chunks };
  }

  load(data) {
    if (!data) return this;
    if (typeof data.seed === 'number') this.seed = data.seed | 0;
    const list = Array.isArray(data.chunks) ? data.chunks : [];

    for (const entry of list) {
      if (!entry || !Array.isArray(entry.edits) || entry.edits.length === 0) continue;
      const cx = entry.cx | 0;
      const cz = entry.cz | 0;
      const edits = new Map();
      for (let i = 0; i + 1 < entry.edits.length; i += 2) {
        edits.set(entry.edits[i] | 0, entry.edits[i + 1] & 255);
      }

      /* Chunks are almost never loaded when a save is read back, but a world
       * that is reloaded in place must not end up with two copies of an edit. */
      const live = this.chunks.get(chunkKey(cx, cz));
      if (live) {
        for (const [i, id] of edits) live.edits.set(i, id);
        live.applyEdits();
        live.dirtyAll();
      } else {
        this.orphans.set(chunkKey(cx, cz), { cx, cz, edits });
      }
    }
    return this;
  }
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/* Rescan one column's height. Used after a spill replay, which writes straight
 * into the block array and so leaves the heightmap behind. */
function recomputeColumn(chunk, x, z) {
  const col = (z << 4) | x;
  let y = WORLD_HEIGHT - 1;
  for (; y > 0; y--) {
    if (chunk.blocks[(y << 8) | col] !== 0) break;
  }
  chunk.height[col] = y;
}
