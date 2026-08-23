/*
 * lighting.js — the two light channels, done the way Minecraft does them.
 *
 * Sky light is the sun with no direction: 15 pouring straight down a column
 * for free until it meets something that costs anything to pass, and ordinary
 * flood fill from there. Block light is every torch, every lava pool, every
 * jack-o'-lantern seeding a flood at its own brightness. Both live in the two
 * nibbles of `chunk.light` and both are computed with the same breadth-first
 * increase pass.
 *
 * The part that is easy to get wrong, and the reason this file is careful, is
 * removal. When a torch is broken you cannot simply flood from the neighbours:
 * the cells the torch lit are still holding its light and will happily light
 * each other forever. So removal is two passes — one that erases everything
 * that was lit BY the dead source while collecting the still-lit cells at the
 * boundary, then one that floods back in from that boundary. Skip the first
 * pass and you get glowing ghosts where the torch was; skip the second and you
 * punch a black hole through a lit room.
 *
 * Two rules the rest of the file depends on:
 *
 *   1. A queue entry is a position, not a value. The number pushed alongside
 *      it is a hint; the flood always re-reads the cell. A cell collected as a
 *      "still lit" boundary can be erased later in the same removal pass, and
 *      trusting the number instead of the cell is exactly how a ghost survives.
 *      Callers therefore write the light into the cell first and enqueue after.
 *
 *   2. Neighbours are reached through the world, and a neighbour in a chunk
 *      that is not loaded is skipped, never generated. Light must never be the
 *      thing that drags terrain into memory — one torch at a chunk border
 *      would cascade into generating the whole world.
 *
 * Nothing here allocates per visited cell. The queues are Int32Array ring
 * buffers of four-int records, because a hundred thousand little objects is
 * a hundred thousand chances for the collector to stall a frame.
 */

import { WORLD_HEIGHT, MAX_LIGHT, blockIndex, recomputeHeight } from './chunk.js';
import { lightOf, opacityOf } from './blocks.js';

/* Face order: +X, -X, +Y, -Y, +Z, -Z. */
const DX = [1, -1, 0, 0, 0, 0];
const DY = [0, 0, 1, -1, 0, 0];
const DZ = [0, 0, 0, 0, 1, -1];

/* ------------------------------------------------------------------ *
 * Queue
 * ------------------------------------------------------------------ */

/*
 * A ring buffer of (x, y, z, level) records. Four ints per record is not an
 * accident: it keeps a record aligned to the power-of-two wrap mask, so the
 * buffer can wrap without ever splitting one in half.
 *
 * `sky` rides on the queue rather than on every record — a flood is entirely
 * one channel or entirely the other, and asking each cell which channel it is
 * would be four bytes and a branch per cell for an answer that never changes.
 */
class LightQueue {
  constructor(sky, capacity = 1024) {
    this.sky = !!sky;
    let cap = 16;
    while (cap < capacity) cap <<= 1;
    this.cap = cap;
    this.mask = cap - 1;
    this.buf = new Int32Array(cap * 4);
    this.head = 0;
    this.size = 0;
    /* The last popped record, read as fields so popping allocates nothing. */
    this.x = 0; this.y = 0; this.z = 0; this.w = 0;
  }

  push(x, y, z, w) {
    if (this.size === this.cap) this.grow();
    const i = ((this.head + this.size) & this.mask) * 4;
    const b = this.buf;
    b[i] = x; b[i + 1] = y; b[i + 2] = z; b[i + 3] = w;
    this.size++;
  }

  pop() {
    if (this.size === 0) return false;
    const i = this.head * 4;
    const b = this.buf;
    this.x = b[i]; this.y = b[i + 1]; this.z = b[i + 2]; this.w = b[i + 3];
    this.head = (this.head + 1) & this.mask;
    this.size--;
    return true;
  }

  grow() {
    const next = new Int32Array(this.buf.length * 2);
    for (let n = 0; n < this.size; n++) {
      const s = ((this.head + n) & this.mask) * 4;
      const d = n * 4;
      next[d] = this.buf[s];
      next[d + 1] = this.buf[s + 1];
      next[d + 2] = this.buf[s + 2];
      next[d + 3] = this.buf[s + 3];
    }
    this.buf = next;
    this.cap <<= 1;
    this.mask = this.cap - 1;
    this.head = 0;
  }
}

/* `propagate` is exported, so it accepts the plain form too: a flat array of
 * [x, y, z, level, ...] quadruples, with `arr.sky = true` for the sky channel. */
function asQueue(queue) {
  if (queue instanceof LightQueue) return queue;
  const q = new LightQueue(queue && queue.sky === true, 64);
  if (Array.isArray(queue)) {
    for (let i = 0; i + 3 < queue.length; i += 4) {
      q.push(queue[i], queue[i + 1], queue[i + 2], queue[i + 3]);
    }
  }
  return q;
}

/* ------------------------------------------------------------------ *
 * Chunk access
 * ------------------------------------------------------------------ */

/*
 * A flood crosses a chunk border on roughly one step in eight and stays inside
 * the same chunk for the other seven, so a one-entry cache turns most of the
 * lookups into two integer compares. `world.getChunk` builds a string key, and
 * a string per visited cell is not affordable at this call count.
 *
 * The cache is dropped at the top of every public entry point: chunks can be
 * unloaded between calls, and a stale reference would write light into a chunk
 * nobody is holding any more.
 */
let cacheWorld = null;
let cacheCx = 0;
let cacheCz = 0;
let cacheChunk = null;

function resetCache() {
  cacheWorld = null;
  cacheChunk = null;
}

function chunkAt(world, cx, cz) {
  if (world === cacheWorld && cx === cacheCx && cz === cacheCz) return cacheChunk;
  const c = world.getChunk(cx, cz) || null;
  cacheWorld = world;
  cacheCx = cx;
  cacheCz = cz;
  cacheChunk = c;
  return c;
}

function readLight(chunk, i, sky) {
  return sky ? chunk.light[i] >> 4 : chunk.light[i] & 15;
}

function writeLight(chunk, i, sky, v) {
  chunk.light[i] = sky
    ? ((chunk.light[i] & 0x0f) | (v << 4))
    : ((chunk.light[i] & 0xf0) | v);
}

/*
 * Light that changes at (x, y, z) invalidates more than the section holding
 * it. `chunk.markDirty` already covers the section across a vertical seam; the
 * neighbouring CHUNK has to be told as well when the cell sits on a border,
 * because smooth lighting averages across the border and the neighbour's
 * vertices were built from this cell's value.
 */
function markDirtyAt(world, chunk, x, y, z) {
  chunk.markDirty(y);
  const lx = x & 15;
  const lz = z & 15;
  if (lx > 0 && lx < 15 && lz > 0 && lz < 15) return;
  const cx = x >> 4;
  const cz = z >> 4;
  const dz0 = lz === 0 ? -1 : 0;
  const dz1 = lz === 15 ? 1 : 0;
  const dx0 = lx === 0 ? -1 : 0;
  const dx1 = lx === 15 ? 1 : 0;
  for (let dz = dz0; dz <= dz1; dz++) {
    for (let dx = dx0; dx <= dx1; dx++) {
      if (dx === 0 && dz === 0) continue;
      /* Deliberately not through `chunkAt`: this is the cold path and it must
       * not evict the neighbour the flood is about to read again. */
      const n = world.getChunk(cx + dx, cz + dz);
      if (n) n.markDirty(y);
    }
  }
}

/* 1 and 'sky' both mean the sky channel; anything else is block light. */
function isSky(channel) {
  return channel === 1 || channel === 'sky';
}

/* ------------------------------------------------------------------ *
 * Increase
 * ------------------------------------------------------------------ */

/*
 * The generic flood. A neighbour is worth visiting when the light arriving at
 * it — this cell's level minus what the neighbour costs to enter — beats what
 * the neighbour already holds. The cost is charged by the block being entered,
 * with a floor of 1 so that light always dies out; a cell's stored value has
 * therefore already paid for its own opacity, which is what lets water fade at
 * two levels a block and air at one.
 */
export function propagate(world, queue) {
  const q = asQueue(queue);
  const sky = q.sky;
  resetCache();

  while (q.pop()) {
    const x = q.x;
    const y = q.y;
    const z = q.z;

    const own = chunkAt(world, x >> 4, z >> 4);
    if (!own) continue;

    /* The cell, not the queued number — see the note at the top of the file. */
    const level = readLight(own, blockIndex(x & 15, y, z & 15), sky);
    if (level <= 1) continue;

    for (let d = 0; d < 6; d++) {
      const ny = y + DY[d];
      if (ny < 0 || ny >= WORLD_HEIGHT) continue;
      const nx = x + DX[d];
      const nz = z + DZ[d];

      const c = chunkAt(world, nx >> 4, nz >> 4);
      if (!c) continue;

      const i = blockIndex(nx & 15, ny, nz & 15);
      const cost = opacityOf(c.blocks[i]);
      const nl = level - (cost > 1 ? cost : 1);
      if (nl <= 0) continue;
      if (readLight(c, i, sky) >= nl) continue;

      writeLight(c, i, sky, nl);
      markDirtyAt(world, c, nx, ny, nz);
      q.push(nx, ny, nz, nl);
    }
  }
}

/* ------------------------------------------------------------------ *
 * Removal
 * ------------------------------------------------------------------ */

/*
 * Pass one of the removal. Every neighbour dimmer than the level flowing out
 * of this cell was lit by the source being deleted, so it is erased and its
 * own old level carried on; every neighbour at least as bright has a different
 * source keeping it alive, so it is left alone and handed to the add queue to
 * flood back into the hole afterwards.
 *
 * The strict `<` is the whole trick. A cell exactly as bright as the level
 * being removed cannot have been lit by it (one step always costs at least
 * one), so it is a boundary, not a casualty.
 */
function runRemoval(world, rq, aq) {
  const sky = rq.sky;

  while (rq.pop()) {
    const x = rq.x;
    const y = rq.y;
    const z = rq.z;
    const level = rq.w;

    for (let d = 0; d < 6; d++) {
      const ny = y + DY[d];
      if (ny < 0 || ny >= WORLD_HEIGHT) continue;
      const nx = x + DX[d];
      const nz = z + DZ[d];

      const c = chunkAt(world, nx >> 4, nz >> 4);
      if (!c) continue;

      const i = blockIndex(nx & 15, ny, nz & 15);
      const nl = readLight(c, i, sky);
      if (nl === 0) continue;

      if (nl < level) {
        writeLight(c, i, sky, 0);
        markDirtyAt(world, c, nx, ny, nz);
        rq.push(nx, ny, nz, nl);
        /* A torch caught in the blast relights itself immediately. It still
         * goes on the removal queue above, because cells further out may have
         * been lit by the dead source rather than by it. */
        if (!sky) {
          const emit = lightOf(c.blocks[i]);
          if (emit > 0) {
            writeLight(c, i, sky, emit);
            aq.push(nx, ny, nz, emit);
          }
        }
      } else {
        aq.push(nx, ny, nz, nl);
      }
    }
  }
}

/*
 * Delete the light stored at one cell and everything downstream of it, then
 * heal the hole from whatever is still lit around it. `channel` is 'sky' / 1
 * for sky light, 'block' / 0 for block light.
 */
export function removeLight(world, x, y, z, channel) {
  const sky = isSky(channel);
  resetCache();

  const c = chunkAt(world, x >> 4, z >> 4);
  if (!c) return;
  const i = blockIndex(x & 15, y, z & 15);
  const level = readLight(c, i, sky);
  if (level === 0) return;

  writeLight(c, i, sky, 0);
  markDirtyAt(world, c, x, y, z);

  const rq = new LightQueue(sky, 512);
  const aq = new LightQueue(sky, 512);
  rq.push(x, y, z, level);
  runRemoval(world, rq, aq);
  propagate(world, aq);
}

/* ------------------------------------------------------------------ *
 * Sky columns
 * ------------------------------------------------------------------ */

/*
 * The direct daylight profile of one column: 15 all the way down while the
 * blocks cost nothing to pass, then one attenuated cell where the sun first
 * meets something, then nothing. Everything below that first obstruction is
 * left at zero on purpose — from there sky light is ordinary flood fill, which
 * is what makes light fade under water and under a glass roof instead of
 * running to bedrock at full strength.
 *
 * Reused across calls; `relightColumn` runs to completion before anyone else
 * can touch it.
 */
const columnScratch = new Uint8Array(WORLD_HEIGHT);

function directColumn(chunk, col) {
  columnScratch.fill(0);
  let y = WORLD_HEIGHT - 1;
  for (; y >= 0; y--) {
    if (opacityOf(chunk.blocks[(y << 8) | col]) !== 0) break;
    columnScratch[y] = MAX_LIGHT;
  }
  if (y >= 0) {
    const op = opacityOf(chunk.blocks[(y << 8) | col]);
    const v = MAX_LIGHT - op;
    columnScratch[y] = v > 0 ? v : 0;
  }
  return y;   /* the first obstructed y, or -1 for a column open to bedrock */
}

/*
 * Recompute one column of sky light after its opacity changed, both directions
 * at once: cells that must get darker are erased and removed properly, cells
 * that must get brighter are written and flooded.
 *
 * The order matters. The removal runs first and only then are the new direct
 * values written, because a removal flood passing through the column would
 * erase values written before it — they are brighter than nothing but dimmer
 * than what used to be there, which is exactly the shape of a casualty.
 */
export function relightColumn(world, x, z) {
  resetCache();
  const c = chunkAt(world, x >> 4, z >> 4);
  if (!c) return;

  const col = ((z & 15) << 4) | (x & 15);
  directColumn(c, col);

  const rq = new LightQueue(true, 256);
  const aq = new LightQueue(true, 256);

  for (let y = 0; y < WORLD_HEIGHT; y++) {
    const i = (y << 8) | col;
    const old = c.light[i] >> 4;
    if (old > columnScratch[y]) {
      c.light[i] &= 0x0f;
      markDirtyAt(world, c, x, y, z);
      rq.push(x, y, z, old);
    }
  }
  runRemoval(world, rq, aq);

  for (let y = 0; y < WORLD_HEIGHT; y++) {
    const v = columnScratch[y];
    if (v === 0) continue;
    const i = (y << 8) | col;
    if ((c.light[i] >> 4) < v) {
      c.light[i] = (c.light[i] & 0x0f) | (v << 4);
      markDirtyAt(world, c, x, y, z);
    }
    /* Seeded even when the value did not change: the removal above may have
     * swept through a cell of this column on its way past, and a sunlit cell
     * that nothing brighter sits next to has nobody else to bring it back. */
    aq.push(x, y, z, v);
  }
  propagate(world, aq);
}

/* ------------------------------------------------------------------ *
 * First light
 * ------------------------------------------------------------------ */

/*
 * Light a chunk that has just been generated. One pass down every column does
 * three things at once — writes the direct daylight, notes where the sun was
 * first stopped, and picks up every emitting block on the way past — because
 * the pass is 32768 array reads and doing it three times would be three times
 * as slow for no gain in clarity.
 *
 * `world` is needed for more than neighbour access: a chunk arriving next to
 * chunks that are already lit has to receive their light, and they finished
 * their floods long ago. So their border cells are seeded into this chunk's
 * queues and the flood carries them in. Without that, every newly loaded chunk
 * would be a black wall until something happened to relight it.
 */
export function initSkyLight(chunk, world) {
  resetCache();
  chunk.light.fill(0);

  const bx = chunk.cx << 4;
  const bz = chunk.cz << 4;
  const stop = new Int16Array(256);
  const skyq = new LightQueue(true, 4096);
  const blockq = new LightQueue(false, 256);

  for (let lz = 0; lz < 16; lz++) {
    for (let lx = 0; lx < 16; lx++) {
      const col = (lz << 4) | lx;
      const wx = bx + lx;
      const wz = bz + lz;
      let direct = true;
      let first = -1;

      for (let y = WORLD_HEIGHT - 1; y >= 0; y--) {
        const i = (y << 8) | col;
        const id = chunk.blocks[i];

        if (direct) {
          const op = opacityOf(id);
          if (op === 0) {
            chunk.light[i] |= 0xf0;
          } else {
            direct = false;
            first = y;
            const v = MAX_LIGHT - op;
            if (v > 0) {
              chunk.light[i] = (chunk.light[i] & 0x0f) | (v << 4);
              skyq.push(wx, y, wz, v);
            }
          }
        }

        const emit = lightOf(id);
        if (emit > 0) {
          chunk.light[i] = (chunk.light[i] & 0xf0) | emit;
          blockq.push(wx, y, wz, emit);
        }
      }

      stop[col] = first;
    }
  }

  /*
   * Seeding the whole full-strength part of every column would be 32768
   * entries, almost all of them surrounded by cells that already hold 15. A
   * cell only has somewhere to spread if one of its four horizontal
   * neighbours was obstructed at or above its own height, so each run is
   * clipped to the highest obstruction next door.
   */
  for (let lz = 0; lz < 16; lz++) {
    for (let lx = 0; lx < 16; lx++) {
      const col = (lz << 4) | lx;
      let top = neighbourStop(world, chunk, stop, lx - 1, lz);
      let v = neighbourStop(world, chunk, stop, lx + 1, lz);
      if (v > top) top = v;
      v = neighbourStop(world, chunk, stop, lx, lz - 1);
      if (v > top) top = v;
      v = neighbourStop(world, chunk, stop, lx, lz + 1);
      if (v > top) top = v;

      const from = stop[col] + 1;
      const to = top < WORLD_HEIGHT ? top : WORLD_HEIGHT - 1;
      const wx = bx + lx;
      const wz = bz + lz;
      for (let y = from; y <= to; y++) skyq.push(wx, y, wz, MAX_LIGHT);
    }
  }

  seedFromNeighbours(world, chunk, skyq, blockq);

  chunk.dirtyAll();
  propagate(world, skyq);
  propagate(world, blockq);

  if (chunk.state === 'generated') chunk.state = 'lit';
}

/*
 * How high daylight is blocked in one horizontal neighbour of a column, used
 * only to decide how much of a column is worth seeding. Inside the chunk that
 * is the profile just measured. Across the border it is the neighbour's
 * heightmap, which is never lower than its true obstruction — a heightmap
 * counts glass and leaves that daylight walks through — so the estimate errs
 * towards seeding too much, never too little. An unloaded or ungenerated
 * neighbour tells us nothing, so the whole column is seeded.
 */
function neighbourStop(world, chunk, stop, lx, lz) {
  if (lx >= 0 && lx < 16 && lz >= 0 && lz < 16) return stop[(lz << 4) | lx];
  const n = world.getChunk(chunk.cx + (lx >> 4), chunk.cz + (lz >> 4));
  if (!n || n.state === 'empty') return WORLD_HEIGHT - 1;
  return n.height[((lz & 15) << 4) | (lx & 15)];
}

/* Every lit cell along the four walls of the neighbouring chunks, so their
 * light flows into the new one. Cheap: four faces of 16 by 128 cells, read
 * only, and skipped entirely for chunks that are not loaded. */
function seedFromNeighbours(world, chunk, skyq, blockq) {
  const bx = chunk.cx << 4;
  const bz = chunk.cz << 4;

  for (let d = 0; d < 4; d++) {
    const ox = d === 0 ? -1 : d === 1 ? 16 : 0;
    const oz = d === 2 ? -1 : d === 3 ? 16 : 0;
    const n = world.getChunk(chunk.cx + (d === 0 ? -1 : d === 1 ? 1 : 0),
                             chunk.cz + (d === 2 ? -1 : d === 3 ? 1 : 0));
    if (!n) continue;

    for (let t = 0; t < 16; t++) {
      const lx = ox === 0 ? t : (ox < 0 ? 15 : 0);
      const lz = oz === 0 ? t : (oz < 0 ? 15 : 0);
      const wx = bx + (ox === 0 ? t : ox);
      const wz = bz + (oz === 0 ? t : oz);
      const col = (lz << 4) | lx;
      for (let y = 0; y < WORLD_HEIGHT; y++) {
        const v = n.light[(y << 8) | col];
        if (v === 0) continue;
        if (v >> 4) skyq.push(wx, y, wz, v >> 4);
        if (v & 15) blockq.push(wx, y, wz, v & 15);
      }
    }
  }
}

/* ------------------------------------------------------------------ *
 * Incremental
 * ------------------------------------------------------------------ */

/*
 * One block changed. Four things can follow from that and all four are handled
 * here, in an order chosen so no pass undoes another's work:
 *
 *   the old block was a light source        -> remove its light
 *   the cell became harder to pass through  -> remove what was stored in it
 *   the new block is a light source         -> seed it
 *   the cell became easier to pass through  -> let the neighbours flow in
 *
 * and then the sky column, if the opacity of the cell changed at all.
 */
export function onBlockChanged(world, x, y, z, oldId, newId) {
  if (oldId === newId) return;
  resetCache();

  const c = chunkAt(world, x >> 4, z >> 4);
  if (!c) return;
  const lx = x & 15;
  const lz = z & 15;
  const i = blockIndex(lx, y, lz);

  /* The column's heightmap is stale the moment the block changed, and both the
   * mesher and spawn placement read it. */
  recomputeHeight(c, lx, lz);

  const oldOp = opacityOf(oldId);
  const newOp = opacityOf(newId);
  const oldEmit = lightOf(oldId);
  const newEmit = lightOf(newId);

  if (oldEmit > 0 || newOp > oldOp) {
    removeLight(world, x, y, z, 0);
  }

  if (newEmit > 0) {
    if ((c.light[i] & 15) < newEmit) {
      c.light[i] = (c.light[i] & 0xf0) | newEmit;
      markDirtyAt(world, c, x, y, z);
    }
    const q = new LightQueue(false, 256);
    q.push(x, y, z, newEmit);
    propagate(world, q);
  } else if (newOp < oldOp) {
    /* The cell is cheaper to enter than it was, so light that was stopped at
     * its faces can come in. Seeding the neighbours rather than the cell
     * itself: the flood reads live values, and the neighbours are the ones
     * holding light this cell has not seen yet. */
    const q = new LightQueue(false, 64);
    for (let d = 0; d < 6; d++) {
      const ny = y + DY[d];
      if (ny < 0 || ny >= WORLD_HEIGHT) continue;
      q.push(x + DX[d], ny, z + DZ[d], 0);
    }
    propagate(world, q);
  }

  if (newOp !== oldOp) relightColumn(world, x, z);

  /* The face set at this cell changed even in the cases where no light did. */
  markDirtyAt(world, c, x, y, z);
}
