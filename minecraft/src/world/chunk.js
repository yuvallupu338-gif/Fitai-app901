/*
 * chunk.js — where the blocks actually live.
 *
 * A chunk is one 16×16 column of the world, 128 blocks tall, stored as flat
 * typed arrays: one byte of block id and one byte of light per cell. That is
 * 32 KB of blocks and 32 KB of light per chunk, uncompressed, with no palette
 * and no section-level "all air" shortcut. The tradeoff is deliberate — the
 * mesher and the lighting BFS between them touch millions of cells a second,
 * and both want the answer to "what is at (x, y, z)" to be a single array read
 * with no branches. Memory is the cheap resource here; per-cell indirection is
 * not.
 *
 * The index packing `(y << 8) | (z << 4) | x` is assumed by every module that
 * reads a chunk, so it is spelled out once in `blockIndex` and never derived
 * anywhere else.
 *
 * Nothing in a chunk is authoritative except `edits`. Blocks, light, biome and
 * heights are all a pure function of the world seed and can be thrown away and
 * regenerated at any time; only the blocks a player changed have to survive,
 * which is why `serialize` writes those and nothing else. A saved world is a
 * few kilobytes of diffs, not a few megabytes of terrain.
 */

/* ------------------------------------------------------------------ *
 * Constants
 * ------------------------------------------------------------------ */

export const CHUNK_SIZE   = 16;    /* x and z extent of a chunk column        */
export const WORLD_HEIGHT = 128;   /* y in [0, 127]                           */
export const SECTION_H    = 16;    /* vertical extent of one mesh section     */
export const SECTIONS     = 8;     /* WORLD_HEIGHT / SECTION_H                */
export const SEA_LEVEL    = 62;
export const MAX_LIGHT    = 15;

const AREA = CHUNK_SIZE * CHUNK_SIZE;              /* 256 columns             */
const VOLUME = AREA * WORLD_HEIGHT;                /* 32768 cells             */

/* Local index inside a chunk. x and z are 0..15, y is 0..127. */
export function blockIndex(x, y, z) {
  return (y << 8) | (z << 4) | x;
}

/* ------------------------------------------------------------------ *
 * Chunk
 * ------------------------------------------------------------------ */

export class Chunk {
  constructor(cx, cz) {
    this.cx = cx | 0;
    this.cz = cz | 0;

    this.blocks = new Uint8Array(VOLUME);
    /* One byte per cell holding both channels: low nibble block light, high
     * nibble sky light. Two nibbles rather than two arrays because the mesher
     * reads both for every vertex and one cache line beats two. */
    this.light = new Uint8Array(VOLUME);

    this.biome = new Uint8Array(AREA);
    this.height = new Uint8Array(AREA);

    this.state = 'empty';
    this.dirty = new Uint8Array(SECTIONS);
    this.meshes = new Array(SECTIONS).fill(null);

    /* idx -> id, player changes only. The single thing worth saving. */
    this.edits = new Map();
  }

  /* --- blocks ----------------------------------------------------- */

  get(x, y, z) {
    if (y < 0 || y >= WORLD_HEIGHT) return 0;
    return this.blocks[(y << 8) | (z << 4) | x];
  }

  /*
   * `record` is what separates a player's pickaxe from the terrain generator:
   * generation writes with record=false and stays reproducible from the seed,
   * a player writes with record=true and the change is persisted forever.
   */
  set(x, y, z, id, record) {
    if (y < 0 || y >= WORLD_HEIGHT) return;
    const i = (y << 8) | (z << 4) | x;
    const prev = this.blocks[i];
    this.blocks[i] = id;
    if (record) this.edits.set(i, id);

    /* Keep the heightmap honest. Raising it is one comparison; lowering it is
     * the only case that has to rescan, and only when the block removed was
     * the one holding the height up. */
    const col = (z << 4) | x;
    if (id !== 0) {
      if (y > this.height[col]) this.height[col] = y;
    } else if (prev !== 0 && y === this.height[col]) {
      recomputeHeight(this, x, z);
    }

    this.markDirty(y);
  }

  /* --- light ------------------------------------------------------ */

  getSky(x, y, z) {
    if (y < 0 || y >= WORLD_HEIGHT) return y >= WORLD_HEIGHT ? MAX_LIGHT : 0;
    return this.light[(y << 8) | (z << 4) | x] >> 4;
  }

  setSky(x, y, z, v) {
    if (y < 0 || y >= WORLD_HEIGHT) return;
    const i = (y << 8) | (z << 4) | x;
    this.light[i] = (this.light[i] & 0x0f) | ((v & 15) << 4);
  }

  getBlockLight(x, y, z) {
    if (y < 0 || y >= WORLD_HEIGHT) return 0;
    return this.light[(y << 8) | (z << 4) | x] & 15;
  }

  setBlockLight(x, y, z, v) {
    if (y < 0 || y >= WORLD_HEIGHT) return;
    const i = (y << 8) | (z << 4) | x;
    this.light[i] = (this.light[i] & 0xf0) | (v & 15);
  }

  /* --- meshes ----------------------------------------------------- */

  /*
   * A face on the seam between two sections belongs to the mesh of the section
   * on the other side of it — the block at y=15 draws the top face that the
   * section above never sees, but the block at y=16 draws the bottom face that
   * touches it, and its light comes from y=15. So a change at a boundary y
   * invalidates two meshes, not one. Forgetting this leaves a bright stripe
   * frozen along every sixteenth row after a torch is placed.
   */
  markDirty(y) {
    if (y < 0 || y >= WORLD_HEIGHT) return;
    const s = y >> 4;
    this.dirty[s] = 1;
    const r = y & 15;
    if (r === 0) { if (s > 0) this.dirty[s - 1] = 1; }
    else if (r === 15) { if (s < SECTIONS - 1) this.dirty[s + 1] = 1; }
  }

  dirtyAll() { this.dirty.fill(1); }

  /* --- persistence ------------------------------------------------ */

  /*
   * Flat [idx, id, idx, id, ...] rather than a map or an array of pairs: it is
   * JSON, it is half the characters of any alternative, and it parses back in
   * one loop.
   */
  serialize() {
    const edits = new Array(this.edits.size * 2);
    let n = 0;
    for (const [idx, id] of this.edits) {
      edits[n++] = idx;
      edits[n++] = id;
    }
    return { cx: this.cx, cz: this.cz, edits };
  }

  static deserialize(cx, cz, obj) {
    const c = new Chunk(
      cx !== undefined && cx !== null ? cx : (obj ? obj.cx : 0),
      cz !== undefined && cz !== null ? cz : (obj ? obj.cz : 0),
    );
    const e = obj && obj.edits;
    if (Array.isArray(e)) {
      for (let i = 0; i + 1 < e.length; i += 2) {
        const idx = e[i] | 0;
        if (idx >= 0 && idx < VOLUME) c.edits.set(idx, e[i + 1] & 255);
      }
    }
    return c;
  }

  /*
   * Replay the saved diffs over freshly generated terrain. Called by the world
   * after `generateChunk` and before lighting, so the lighting pass sees the
   * blocks the player left behind rather than the ones the seed asked for.
   */
  applyEdits() {
    if (this.edits.size === 0) return;
    const columns = new Set();
    for (const [i, id] of this.edits) {
      this.blocks[i] = id;
      columns.add(i & 255);
      this.markDirty(i >> 8);
    }
    for (const col of columns) recomputeHeight(this, col & 15, col >> 4);
  }
}

/* ------------------------------------------------------------------ *
 * Heightmap
 * ------------------------------------------------------------------ */

/*
 * Rescan one column for the highest non-air block. A column of nothing but air
 * reports 0, which is also the answer for a column whose only block is bedrock
 * at y=0 — the two are indistinguishable and nothing cares, because a column
 * with no bedrock does not occur.
 */
export function recomputeHeight(chunk, x, z) {
  const col = (z << 4) | x;
  let y = WORLD_HEIGHT - 1;
  for (; y > 0; y--) {
    if (chunk.blocks[(y << 8) | col] !== 0) break;
  }
  chunk.height[col] = y;
  return y;
}
