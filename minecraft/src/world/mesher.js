/*
 * mesher.js — one 16x16x16 section of blocks becomes three vertex buffers.
 *
 * This is the hottest code in the project. It runs for every section of every
 * chunk that changes, and a player walking into fresh terrain changes hundreds
 * of them a second, so the shape of the file is dictated by what makes that
 * cheap rather than by what reads prettiest:
 *
 *   Neighbours are read from an 18x18x18 padded copy taken once at the top of
 *   `meshSection`. The naive version calls `world.getBlock` inside the face
 *   loop, which means a chunk-map lookup and three bounds checks per face per
 *   corner — about forty thousand of them per section. Copying 5832 cells once
 *   and then reading a flat typed array is an order of magnitude faster and it
 *   is the single most important decision here.
 *
 *   Every buffer is module-level and reused. A section that produces 3000
 *   vertices should not allocate 3000 vertices' worth of garbage; the scratch
 *   grows to the largest section ever meshed and then stops.
 *
 *   Faces are merged greedily per plane. Flat terrain — which is most terrain —
 *   collapses from 256 quads a slice to a handful, and that is what keeps the
 *   draw call count and the vertex bandwidth survivable at a 16-chunk view
 *   distance.
 *
 * Three buckets come out, because the frame draws them at three different
 * times (CONTRACTS.md section 15): `opaque` in the depth-writing pass,
 * `cutout` with an alpha test after the entities, and `water` blended after
 * the refraction copy. Splitting here rather than at draw time means the
 * renderer never sorts anything.
 *
 * The vertex layout is CONTRACTS.md section 8 byte for byte. `core/gl.js` and
 * the chunk shaders both spell out the same table; if the three ever disagree
 * the world renders as confetti, so none of them derives it from the others.
 *
 * Two conventions this file fixes, that the shaders inherit:
 *
 *   aUV is measured in sixteenths of a block, with u running along the face's
 *   tangent and v running *downward* — v is 0 at the top edge of a side face —
 *   so that row 0 of a texture layer lands at the top of the block.
 *
 *   A merged run is at most 15 blocks long. aUV is a single unsigned byte and
 *   a 16-block run would need the value 256. One extra quad every sixteen is a
 *   cheaper price than a stretched texture or a wider attribute.
 */

import { CHUNK_SIZE, SECTION_H, WORLD_HEIGHT } from './chunk.js';
import { BLOCKS, BLOCK_COUNT, faceTexture, allTextureNames } from './blocks.js';
import { grassColor, foliageColor, waterColor } from './biomes.js';
import { hash3 } from '../core/rng.js';

/* ------------------------------------------------------------------ *
 * The vertex layout
 * ------------------------------------------------------------------ */

export const VERTEX_BYTES = 20;

/*
 * Attribute locations are fixed by CONTRACTS.md section 15. Everything except
 * aTint is unnormalized, because 1/256 block units and a 0..15 light level do
 * not survive a normalize into 0..1 with their meaning intact.
 */
export const ATTRIBS = [
  { name: 'aPos',   loc: 0, size: 3, type: 'UNSIGNED_SHORT', norm: false, offset: 0 },
  { name: 'aLayer', loc: 1, size: 1, type: 'UNSIGNED_SHORT', norm: false, offset: 6 },
  { name: 'aUV',    loc: 2, size: 2, type: 'UNSIGNED_BYTE',  norm: false, offset: 8 },
  { name: 'aLight', loc: 3, size: 2, type: 'UNSIGNED_BYTE',  norm: false, offset: 10 },
  { name: 'aFlags', loc: 4, size: 2, type: 'UNSIGNED_BYTE',  norm: false, offset: 12 },
  { name: 'aTint',  loc: 5, size: 4, type: 'UNSIGNED_BYTE',  norm: true,  offset: 14 },
];

/* The six face normals, in the order every module assumes: +X -X +Y -Y +Z -Z. */
export const FACE_DIRS = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
];

/*
 * A tangent frame per face, chosen so that U x V = N. That single property is
 * what makes the fixed corner order (0,0) (1,0) (1,1) (0,1) wind
 * counter-clockwise seen from outside the block, for all six faces, with no
 * per-face special cases in the emitter.
 *
 * V is +Y on all four sides, so side textures are upright.
 */
const FACE_U = [[0, 0, -1], [0, 0, 1], [1, 0, 0], [1, 0, 0], [1, 0, 0], [-1, 0, 0]];
const FACE_V = [[0, 1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [0, 1, 0], [0, 1, 0]];

/* Corner k of a quad, as signs along (U, V). Order matches the winding above. */
const CORNER_SU = [-1, 1, 1, -1];
const CORNER_SV = [-1, -1, 1, 1];

/* Positions are in 1/256 of a block, so one block is UNIT and a section spans
 * 4096 — comfortably inside an unsigned short. */
const UNIT = 256;
const MAX_RUN = 15;

/* ------------------------------------------------------------------ *
 * Per-id tables
 *
 * The face loop asks the same six questions about a block id millions of
 * times a second. Flat typed arrays answer them in one indexed read instead of
 * a property lookup on a registry object.
 * ------------------------------------------------------------------ */

const K_NONE = 0, K_CUBE = 1, K_CROSS = 2, K_LIQUID = 3, K_TORCH = 4,
      K_LAYER = 5, K_CACTUS = 6;

const B_OPAQUE = 0, B_CUTOUT = 1, B_WATER = 2;

const KIND = new Uint8Array(BLOCK_COUNT);
const OPAQUE = new Uint8Array(BLOCK_COUNT);
const BUCKET = new Uint8Array(BLOCK_COUNT);
const WAVE = new Uint8Array(BLOCK_COUNT);
const TINT = new Uint8Array(BLOCK_COUNT);   /* 0 none, 1 grass, 2 foliage, 3 water */

for (const b of BLOCKS) {
  const r = b.render;
  KIND[b.id] = r === 'none' ? K_NONE
    : r === 'cross' ? K_CROSS
    : r === 'liquid' ? K_LIQUID
    : r === 'torch' ? K_TORCH
    : r === 'layer' ? K_LAYER
    : r === 'cactus' ? K_CACTUS
    : K_CUBE;                       /* 'cube' and 'pane' both draw as a box */
  OPAQUE[b.id] = b.opaque ? 1 : 0;
  BUCKET[b.id] = r === 'liquid' ? B_WATER : (b.opaque ? B_OPAQUE : B_CUTOUT);
  WAVE[b.id] = b.wave & 3;
  TINT[b.id] = b.tint === 'grass' ? 1 : b.tint === 'foliage' ? 2 : b.tint === 'water' ? 3 : 0;
}

/* Everything except a plant and a torch is a box, and boxes go through the
 * greedy sweep. Plants and torches are emitted one block at a time. */
const MERGEABLE = new Uint8Array(7);
MERGEABLE[K_CUBE] = 1; MERGEABLE[K_LIQUID] = 1; MERGEABLE[K_LAYER] = 1; MERGEABLE[K_CACTUS] = 1;

/* ------------------------------------------------------------------ *
 * Texture layers
 *
 * `texLayerFn` is passed in rather than imported: the mesher lives in the
 * world layer and importing `render/textures.js` would drag the whole renderer
 * in behind it. The resolved id-and-face table is cached against the function
 * identity, so the 6 * BLOCK_COUNT resolutions happen once per session.
 * ------------------------------------------------------------------ */

let layerFnCached = null;
let LAYERS = null;

/*
 * Used when a caller omits the resolver — CONTRACTS.md's three-argument form,
 * and any test that meshes a world without a GL context. The order is the
 * registry's own rather than the atlas's, so the geometry is right and the
 * textures are arbitrary but stable. The renderer always passes `texLayer`.
 */
let fallbackNames = null;
function fallbackLayer(name) {
  if (!fallbackNames) {
    fallbackNames = new Map(allTextureNames().map((n, i) => [n, i]));
  }
  return fallbackNames.get(name) ?? 0;
}

function resolveLayers(fn) {
  const f = typeof fn === 'function' ? fn : fallbackLayer;
  if (f === layerFnCached && LAYERS) return LAYERS;
  const table = new Uint16Array(BLOCK_COUNT * 6);
  for (let id = 1; id < BLOCK_COUNT; id++) {
    for (let face = 0; face < 6; face++) {
      table[id * 6 + face] = f(faceTexture(id, face)) | 0;
    }
  }
  layerFnCached = f;
  LAYERS = table;
  return table;
}

/* ------------------------------------------------------------------ *
 * The padded neighbourhood
 *
 * 18^3 cells: the section plus one block of margin on every side, which is
 * exactly what ambient occlusion reaches for (a corner samples the outside
 * cell diagonally offset in both tangents, never further).
 * ------------------------------------------------------------------ */

const PAD = 18;
const PAD_VOL = PAD * PAD * PAD;

const padId = new Uint8Array(PAD_VOL);
const padOpq = new Uint8Array(PAD_VOL);
const padSky = new Uint8Array(PAD_VOL);
const padBlk = new Uint8Array(PAD_VOL);

/* x, y, z each in [-1, 16]. */
function pidx(x, y, z) { return ((y + 1) * PAD + (z + 1)) * PAD + (x + 1); }

/*
 * Copy the section and its margin out of the chunk store. Returns the number
 * of non-air cells in the interior, so an empty section can bail before it
 * builds a single mask.
 *
 * Columns are resolved to a chunk once and then walked vertically, because the
 * only expensive part of a cell read is finding which chunk owns it. A margin
 * column whose chunk is not loaded reads as air: the faces it exposes are
 * re-culled when the neighbour arrives and marks this section dirty.
 */
function gather(world, chunk, wx0, wy0, wz0) {
  const fastChunk = typeof world.getChunk === 'function';
  let filled = 0;

  for (let lz = -1; lz <= CHUNK_SIZE; lz++) {
    for (let lx = -1; lx <= CHUNK_SIZE; lx++) {
      const wx = wx0 + lx, wz = wz0 + lz;
      const inside = lx >= 0 && lx < CHUNK_SIZE && lz >= 0 && lz < CHUNK_SIZE;

      let c = chunk;
      if (!inside) c = fastChunk ? world.getChunk(wx >> 4, wz >> 4) : null;
      const colBase = ((wz & 15) << 4) | (wx & 15);

      for (let ly = -1; ly <= SECTION_H; ly++) {
        const wy = wy0 + ly;
        const p = pidx(lx, ly, lz);
        let id = 0, sky = 0, blk = 0;

        if (wy >= WORLD_HEIGHT) {
          sky = 15;                       /* open air above the build limit */
        } else if (wy >= 0) {
          if (c) {
            const i = (wy << 8) | colBase;
            id = c.blocks[i];
            const lt = c.light[i];
            sky = lt >> 4;
            blk = lt & 15;
          } else if (!fastChunk && !inside) {
            /* No chunk accessor: fall back to the world's own readers. Slower
             * by far, but it keeps the mesher usable against any object that
             * satisfies the World interface. */
            id = world.getBlock(wx, wy, wz);
            const l = world.getLight(wx, wy, wz);
            sky = l.sky; blk = l.block;
          }
        }

        padId[p] = id;
        padOpq[p] = OPAQUE[id];
        padSky[p] = sky;
        padBlk[p] = blk;
        if (id !== 0 && inside && ly >= 0 && ly < SECTION_H) filled++;
      }
    }
  }
  return filled;
}

/* ------------------------------------------------------------------ *
 * Biome tint
 *
 * A tinted face takes the average of the 3x3 biome neighbourhood around its
 * column, which is what turns a biome border from a hard seam into a gradient.
 * Nine `getBiome` calls per face would be absurd, so the blend is computed
 * once per column per section and all three channels are filled at the same
 * time — the nine lookups are the cost, not the arithmetic.
 * ------------------------------------------------------------------ */

const tintReady = new Uint8Array(CHUNK_SIZE * CHUNK_SIZE);
const tintRGB = new Uint8Array(CHUNK_SIZE * CHUNK_SIZE * 9);   /* col * 9 + ch * 3 + c */

function biomeOf(world, chunk, wx, wz) {
  if (world && typeof world.getBiome === 'function') return world.getBiome(wx, wz);
  return chunk.biome[((wz & 15) << 4) | (wx & 15)];
}

function columnTint(world, chunk, wx, wz, col) {
  if (tintReady[col]) return;
  let gr = 0, gg = 0, gb = 0, fr = 0, fg = 0, fb = 0, wr = 0, wg = 0, wb = 0;
  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      const b = biomeOf(world, chunk, wx + dx, wz + dz);
      const g = grassColor(b), f = foliageColor(b), w = waterColor(b);
      gr += g[0]; gg += g[1]; gb += g[2];
      fr += f[0]; fg += f[1]; fb += f[2];
      wr += w[0]; wg += w[1]; wb += w[2];
    }
  }
  const o = col * 9;
  tintRGB[o] = (gr / 9) | 0; tintRGB[o + 1] = (gg / 9) | 0; tintRGB[o + 2] = (gb / 9) | 0;
  tintRGB[o + 3] = (fr / 9) | 0; tintRGB[o + 4] = (fg / 9) | 0; tintRGB[o + 5] = (fb / 9) | 0;
  tintRGB[o + 6] = (wr / 9) | 0; tintRGB[o + 7] = (wg / 9) | 0; tintRGB[o + 8] = (wb / 9) | 0;
  tintReady[col] = 1;
}

/* Packed 0xRRGGBB for the mask key, white when the block takes no tint. */
function tintOf(world, chunk, id, wx, wz, lx, lz) {
  const ch = TINT[id];
  if (ch === 0) return 0xffffff;
  const col = (lz << 4) | lx;
  columnTint(world, chunk, wx, wz, col);
  const o = col * 9 + (ch - 1) * 3;
  return tintRGB[o] | (tintRGB[o + 1] << 8) | (tintRGB[o + 2] << 16);
}

/* ------------------------------------------------------------------ *
 * Block shapes
 *
 * Every mergeable block is a box, and a face of a box is described by five
 * numbers in 1/256 units: how far along the face axis the plane sits, and the
 * span of the quad in the two tangents. Writing all four shapes this way means
 * the emitter, the greedy sweep and the UV mapping have one code path.
 *
 * The plane offset doubles as the culling rule: a face that does not sit on
 * the cell boundary — a cactus's inset side, an ocean's sunken surface — is
 * visible whatever the neighbour is, and is never culled.
 * ------------------------------------------------------------------ */

const BOX = new Int32Array(5);   /* [plane, u0, u1, v0, v1] */

const LIQUID_TOP = 224;          /* 14/16: Minecraft's water surface           */
const LAYER_TOP = 32;            /* 2/16: a snow layer                          */
const CACTUS_INSET = 16;         /* 1/16 off the four sides, top and bottom full */

function faceBox(kind, face, variant) {
  BOX[0] = (face & 1) ? 0 : UNIT;
  BOX[1] = 0; BOX[2] = UNIT; BOX[3] = 0; BOX[4] = UNIT;

  if (kind === K_CACTUS) {
    if (face === 0 || face === 4) BOX[0] = UNIT - CACTUS_INSET;
    else if (face === 1 || face === 5) BOX[0] = CACTUS_INSET;
    return;
  }
  if (kind === K_LAYER) {
    if (face === 2) BOX[0] = LAYER_TOP;
    else if (face !== 3) BOX[4] = LAYER_TOP;      /* sides are 2/16 tall */
    return;
  }
  if (kind === K_LIQUID) {
    /* variant 1 is a surface cell: the block above is not liquid, so the top
     * drops to 14/16 and the sides follow it down. */
    const top = variant ? LIQUID_TOP : UNIT;
    if (face === 2) BOX[0] = top;
    else if (face !== 3) BOX[4] = top;
  }
}

/* ------------------------------------------------------------------ *
 * Output buckets
 * ------------------------------------------------------------------ */

function newBucket(verts) {
  const buf = new ArrayBuffer(verts * VERTEX_BYTES);
  return {
    buf,
    u8: new Uint8Array(buf),
    u16: new Uint16Array(buf),
    cap: verts,
    v: 0,
    idx: new Uint32Array((verts >> 1) * 3),
    ic: 0,
  };
}

function growBucket(b, needVerts, needIdx) {
  if (b.v + needVerts > b.cap) {
    let cap = b.cap * 2;
    while (b.v + needVerts > cap) cap *= 2;
    const buf = new ArrayBuffer(cap * VERTEX_BYTES);
    new Uint8Array(buf).set(b.u8.subarray(0, b.v * VERTEX_BYTES));
    b.buf = buf;
    b.u8 = new Uint8Array(buf);
    b.u16 = new Uint16Array(buf);
    b.cap = cap;
  }
  if (b.ic + needIdx > b.idx.length) {
    let n = b.idx.length * 2;
    while (b.ic + needIdx > n) n *= 2;
    const idx = new Uint32Array(n);
    idx.set(b.idx.subarray(0, b.ic));
    b.idx = idx;
  }
}

const buckets = [newBucket(4096), newBucket(2048), newBucket(1024)];

/* ------------------------------------------------------------------ *
 * Quad emission
 *
 * The four vertices live in module scratch so that emitting a quad allocates
 * nothing at all. Callers fill SX/SY/SZ, SU/SV, SSKY/SBLK and SAO in the
 * fixed corner order and then hand over.
 * ------------------------------------------------------------------ */

const SX = new Int32Array(4), SY = new Int32Array(4), SZ = new Int32Array(4);
const SU = new Int32Array(4), SV = new Int32Array(4);
const SSKY = new Int32Array(4), SBLK = new Int32Array(4), SAO = new Int32Array(4);

function pushQuad(b, layer, normalIndex, wave, tint) {
  growBucket(b, 4, 6);
  const base = b.v;
  const u8 = b.u8, u16 = b.u16;
  const tr = tint & 255, tg = (tint >> 8) & 255, tb = (tint >> 16) & 255;

  for (let k = 0; k < 4; k++) {
    const o = (base + k) * VERTEX_BYTES;
    const h = o >> 1;
    u16[h] = SX[k]; u16[h + 1] = SY[k]; u16[h + 2] = SZ[k]; u16[h + 3] = layer;
    u8[o + 8] = SU[k]; u8[o + 9] = SV[k];
    u8[o + 10] = SSKY[k]; u8[o + 11] = SBLK[k];
    u8[o + 12] = normalIndex; u8[o + 13] = SAO[k] | (wave << 2);
    u8[o + 14] = tr; u8[o + 15] = tg; u8[o + 16] = tb; u8[o + 17] = 255;
    u8[o + 18] = 0; u8[o + 19] = 0;
  }

  /*
   * A quad is two triangles and there are two ways to split it. Splitting
   * along the darker diagonal makes the interpolation follow the shorter
   * gradient; splitting the other way produces the well-known bright seam
   * across the corner of every staircase.
   */
  const idx = b.idx;
  let n = b.ic;
  if (SAO[0] + SAO[2] > SAO[1] + SAO[3]) {
    idx[n] = base + 1; idx[n + 1] = base + 2; idx[n + 2] = base + 3;
    idx[n + 3] = base + 1; idx[n + 4] = base + 3; idx[n + 5] = base;
  } else {
    idx[n] = base; idx[n + 1] = base + 1; idx[n + 2] = base + 2;
    idx[n + 3] = base; idx[n + 4] = base + 2; idx[n + 5] = base + 3;
  }
  b.ic = n + 6;
  b.v = base + 4;
}

/* Re-emit the quad currently in scratch facing the other way. Swapping corners
 * 1 and 3 reverses the winding without touching the other two attributes. */
function pushBackface(b, layer, normalIndex, wave, tint) {
  swap(SX); swap(SY); swap(SZ); swap(SU); swap(SV);
  swap(SSKY); swap(SBLK); swap(SAO);
  pushQuad(b, layer, normalIndex, wave, tint);
}

function swap(a) { const t = a[1]; a[1] = a[3]; a[3] = t; }

/* ------------------------------------------------------------------ *
 * Smooth lighting and ambient occlusion
 *
 * Minecraft's rule, unchanged, because any deviation from it is instantly
 * recognisable: for each corner look at the three cells touching it on the
 * outside of the face, and let two solid sides bury the corner completely.
 * ------------------------------------------------------------------ */

function corners(ox, oy, oz, ux, uy, uz, vx, vy, vz) {
  const po = pidx(ox, oy, oz);
  const oSky = padSky[po], oBlk = padBlk[po];

  for (let k = 0; k < 4; k++) {
    const su = CORNER_SU[k], sv = CORNER_SV[k];
    const p1 = pidx(ox + ux * su, oy + uy * su, oz + uz * su);
    const p2 = pidx(ox + vx * sv, oy + vy * sv, oz + vz * sv);
    const pc = pidx(ox + ux * su + vx * sv, oy + uy * su + vy * sv, oz + uz * su + vz * sv);

    const s1 = padOpq[p1], s2 = padOpq[p2], cc = padOpq[pc];
    SAO[k] = (s1 && s2) ? 0 : 3 - (s1 + s2 + cc);

    /* Light is averaged over the same four cells, skipping the ones that are
     * opaque — their stored light is meaningless and averaging it in is what
     * makes the underside of an overhang look mouldy. */
    let n = 0, sky = 0, blk = 0;
    if (!padOpq[po]) { sky += oSky; blk += oBlk; n++; }
    if (!s1) { sky += padSky[p1]; blk += padBlk[p1]; n++; }
    if (!s2) { sky += padSky[p2]; blk += padBlk[p2]; n++; }
    if (!cc) { sky += padSky[pc]; blk += padBlk[pc]; n++; }
    if (n === 0) { SSKY[k] = oSky; SBLK[k] = oBlk; }
    else { SSKY[k] = (sky / n + 0.5) | 0; SBLK[k] = (blk / n + 0.5) | 0; }
  }
}

/* ------------------------------------------------------------------ *
 * The greedy mask
 *
 * One 16x16 mask per slice per face direction. A cell records everything a
 * merge has to agree on; two cells join a run only when all of it matches, so
 * a run can never blur two different lightings together.
 * ------------------------------------------------------------------ */

const mId = new Uint16Array(256);
const mVar = new Uint8Array(256);
const mLayer = new Uint16Array(256);
const mAO = new Uint8Array(256);      /* four 2-bit values */
const mSky = new Uint16Array(256);    /* four nibbles      */
const mBlk = new Uint16Array(256);
const mTint = new Int32Array(256);

function sameCell(a, b) {
  return mId[a] === mId[b] && mVar[a] === mVar[b] && mLayer[a] === mLayer[b]
    && mAO[a] === mAO[b] && mSky[a] === mSky[b] && mBlk[a] === mBlk[b]
    && mTint[a] === mTint[b];
}

/* ------------------------------------------------------------------ *
 * meshSection
 * ------------------------------------------------------------------ */

/*
 * Build the geometry for section `sy` of `chunk`. Positions come out relative
 * to the section origin (chunk.cx * 16, sy * 16, chunk.cz * 16), which the
 * renderer supplies to the shader as uSectionOrigin.
 *
 * Returns null when the section produces nothing at all, which is true of the
 * overwhelming majority of sections in a world that is mostly air and mostly
 * stone.
 */
export function meshSection(world, chunk, sy, texLayerFn) {
  const layers = resolveLayers(texLayerFn);
  const wx0 = chunk.cx * CHUNK_SIZE;
  const wz0 = chunk.cz * CHUNK_SIZE;
  const wy0 = sy * SECTION_H;

  if (gather(world, chunk, wx0, wy0, wz0) === 0) return null;

  tintReady.fill(0);
  for (const b of buckets) { b.v = 0; b.ic = 0; }

  /* --- boxes: six face planes, greedily merged -------------------- */

  for (let face = 0; face < 6; face++) {
    const nx = FACE_DIRS[face][0], ny = FACE_DIRS[face][1], nz = FACE_DIRS[face][2];
    const ux = FACE_U[face][0], uy = FACE_U[face][1], uz = FACE_U[face][2];
    const vx = FACE_V[face][0], vy = FACE_V[face][1], vz = FACE_V[face][2];
    const axis = face >> 1;

    /* Where cell (i = 0, j = 0) of the mask sits. A tangent that points down
     * an axis starts at the far end of the slice. */
    const b0x = axis === 0 ? 0 : (ux < 0 || vx < 0 ? CHUNK_SIZE - 1 : 0);
    const b0y = axis === 1 ? 0 : (uy < 0 || vy < 0 ? SECTION_H - 1 : 0);
    const b0z = axis === 2 ? 0 : (uz < 0 || vz < 0 ? CHUNK_SIZE - 1 : 0);

    for (let s = 0; s < SECTION_H; s++) {
      let any = 0;

      for (let j = 0; j < 16; j++) {
        for (let i = 0; i < 16; i++) {
          const m = (j << 4) | i;
          mId[m] = 0;

          const x = (axis === 0 ? s : b0x) + i * ux + j * vx;
          const y = (axis === 1 ? s : b0y) + i * uy + j * vy;
          const z = (axis === 2 ? s : b0z) + i * uz + j * vz;

          const id = padId[pidx(x, y, z)];
          if (id === 0 || !MERGEABLE[KIND[id]]) continue;

          const kind = KIND[id];
          let variant = 0;
          if (kind === K_LIQUID && KIND[padId[pidx(x, y + 1, z)]] !== K_LIQUID) variant = 1;

          faceBox(kind, face, variant);
          const ox = x + nx, oy = y + ny, oz = z + nz;
          const onBoundary = (face & 1) ? BOX[0] === 0 : BOX[0] === UNIT;

          if (onBoundary) {
            const nb = padId[pidx(ox, oy, oz)];
            if (OPAQUE[nb]) continue;
            /* A translucent block never draws against itself: without this a
             * glass wall is full of internal panes and an ocean is a grid of
             * quads seen from inside. */
            if (!OPAQUE[id] && nb === id) continue;
            if (kind === K_LIQUID && KIND[nb] === K_LIQUID) continue;
          }

          corners(ox, oy, oz, ux, uy, uz, vx, vy, vz);

          mId[m] = id;
          mVar[m] = variant;
          mLayer[m] = layers[id * 6 + face];
          mAO[m] = SAO[0] | (SAO[1] << 2) | (SAO[2] << 4) | (SAO[3] << 6);
          mSky[m] = SSKY[0] | (SSKY[1] << 4) | (SSKY[2] << 8) | (SSKY[3] << 12);
          mBlk[m] = SBLK[0] | (SBLK[1] << 4) | (SBLK[2] << 8) | (SBLK[3] << 12);
          mTint[m] = tintOf(world, chunk, id, wx0 + x, wz0 + z, x, z);
          any = 1;
        }
      }
      if (!any) continue;

      /* The standard 2D sweep: grow a run along i, then try to grow the whole
       * run along j, then blank what was consumed. */
      for (let j = 0; j < 16; j++) {
        for (let i = 0; i < 16;) {
          const m = (j << 4) | i;
          if (mId[m] === 0) { i++; continue; }

          const id = mId[m];
          const kind = KIND[id];
          faceBox(kind, face, mVar[m]);
          const uFull = BOX[1] === 0 && BOX[2] === UNIT;
          const vFull = BOX[3] === 0 && BOX[4] === UNIT;

          let w = 1;
          if (uFull) while (w < MAX_RUN && i + w < 16 && sameCell(m, m + w)) w++;

          let h = 1;
          if (vFull) {
            grow:
            while (h < MAX_RUN && j + h < 16) {
              const row = m + (h << 4);
              for (let k = 0; k < w; k++) if (!sameCell(m, row + k)) break grow;
              h++;
            }
          }

          emitBox(buckets[BUCKET[id]], face, axis,
            (axis === 0 ? s : b0x) + i * ux + j * vx,
            (axis === 1 ? s : b0y) + i * uy + j * vy,
            (axis === 2 ? s : b0z) + i * uz + j * vz,
            ux, uy, uz, vx, vy, vz, w, h,
            mLayer[m], mAO[m], mSky[m], mBlk[m], mTint[m], WAVE[id]);

          for (let jj = 0; jj < h; jj++) {
            const row = m + (jj << 4);
            for (let ii = 0; ii < w; ii++) mId[row + ii] = 0;
          }
          i += w;
        }
      }
    }
  }

  /* --- plants and torches, one block at a time -------------------- */

  for (let y = 0; y < SECTION_H; y++) {
    for (let z = 0; z < CHUNK_SIZE; z++) {
      for (let x = 0; x < CHUNK_SIZE; x++) {
        const id = padId[pidx(x, y, z)];
        if (id === 0) continue;
        const kind = KIND[id];
        if (kind === K_CROSS) {
          emitCross(world, chunk, id, x, y, z, wx0 + x, wy0 + y, wz0 + z, layers);
        } else if (kind === K_TORCH) {
          emitTorch(id, x, y, z, layers);
        }
      }
    }
  }

  const opaque = finishBucket(buckets[B_OPAQUE]);
  const cutout = finishBucket(buckets[B_CUTOUT]);
  const water = finishBucket(buckets[B_WATER]);
  if (!opaque && !cutout && !water) return null;
  return { opaque, cutout, water };
}

function finishBucket(b) {
  if (b.ic === 0) return null;
  const indices = b.v < 65536
    ? new Uint16Array(b.idx.subarray(0, b.ic))
    : new Uint32Array(b.idx.subarray(0, b.ic));
  return { vertices: b.buf.slice(0, b.v * VERTEX_BYTES), indices, count: b.ic };
}

/* ------------------------------------------------------------------ *
 * Emitters
 * ------------------------------------------------------------------ */

/*
 * One face of a box, possibly merged across w by h cells. The tangent offsets
 * are turned into a position per axis: the face axis takes the plane, and each
 * remaining axis takes whichever tangent runs along it, counted backwards when
 * that tangent points the wrong way.
 */
function emitBox(b, face, axis, cx, cy, cz, ux, uy, uz, vx, vy, vz,
                 w, h, layer, aoPack, skyPack, blkPack, tint, wave) {
  const plane = BOX[0], u0 = BOX[1], u1 = BOX[2], v0 = BOX[3], v1 = BOX[4];
  const uMax = (w - 1) * UNIT + u1;
  const vMax = (h - 1) * UNIT + v1;
  const vTop = h * UNIT;
  const px = cx * UNIT, py = cy * UNIT, pz = cz * UNIT;

  for (let k = 0; k < 4; k++) {
    const du = (k === 1 || k === 2) ? 1 : 0;
    const dv = (k === 2 || k === 3) ? 1 : 0;
    const ou = du ? uMax : u0;
    const ov = dv ? vMax : v0;

    SX[k] = px + (axis === 0 ? plane
      : ux !== 0 ? (ux > 0 ? ou : UNIT - ou)
      : (vx > 0 ? ov : UNIT - ov));
    SY[k] = py + (axis === 1 ? plane
      : uy !== 0 ? (uy > 0 ? ou : UNIT - ou)
      : (vy > 0 ? ov : UNIT - ov));
    SZ[k] = pz + (axis === 2 ? plane
      : uz !== 0 ? (uz > 0 ? ou : UNIT - ou)
      : (vz > 0 ? ov : UNIT - ov));

    /* aUV in sixteenths, v measured down from the top of the run so a merged
     * quad tiles the texture instead of stretching it. */
    SU[k] = ou >> 4;
    SV[k] = (vTop - ov) >> 4;

    SAO[k] = (aoPack >> (k * 2)) & 3;
    SSKY[k] = (skyPack >> (k * 4)) & 15;
    SBLK[k] = (blkPack >> (k * 4)) & 15;
  }
  pushQuad(b, layer, face, wave, tint);
}

/*
 * A plant: two vertical quads on the block's diagonals, each drawn from both
 * sides so it does not vanish when walked around. The per-position offset is
 * hashed from world coordinates, never from Math.random, so a field of grass
 * looks scattered and still looks the same after a reload.
 */
/*
 * 0.30 blocks either side of centre, jittered by up to 0.20: the two add to
 * exactly half a block, so a plant always lands inside its own cell. That is
 * not cosmetic — aPos is an unsigned short, and a plant leaning one unit past
 * the section origin would wrap to the far side of the world.
 */
const CROSS_HALF = 77;
const CROSS_JITTER = 51;

function emitCross(world, chunk, id, x, y, z, wx, wy, wz, layers) {
  const b = buckets[BUCKET[id]];
  const layer = layers[id * 6 + 2];
  const wave = WAVE[id];
  const tint = tintOf(world, chunk, id, wx, wz, x, z);

  const p = pidx(x, y, z);
  const sky = padSky[p], blk = padBlk[p];
  for (let k = 0; k < 4; k++) { SSKY[k] = sky; SBLK[k] = blk; SAO[k] = 3; }

  const span = CROSS_JITTER * 2 + 1;
  const jx = (hash3(wx, wy, wz, 0x9e3779b1) % span) - CROSS_JITTER;
  const jz = (hash3(wx, wy, wz, 0x85ebca6b) % span) - CROSS_JITTER;

  const px = x * UNIT + 128 + jx, pz = z * UNIT + 128 + jz;
  const y0 = y * UNIT, y1 = y0 + UNIT;
  const x0 = px - CROSS_HALF, x1 = px + CROSS_HALF;
  const z0 = pz - CROSS_HALF, z1 = pz + CROSS_HALF;

  SU[0] = 0; SV[0] = 16; SU[1] = 16; SV[1] = 16;
  SU[2] = 16; SV[2] = 0; SU[3] = 0; SV[3] = 0;

  /* Plane along +X+Z. Its true normal is (-1, 0, 1) normalised; the nearest
   * axis is what the shader gets, and the back copy gets the opposite one so
   * neither side is ever lit as if it were the other. */
  SX[0] = x0; SY[0] = y0; SZ[0] = z0;
  SX[1] = x1; SY[1] = y0; SZ[1] = z1;
  SX[2] = x1; SY[2] = y1; SZ[2] = z1;
  SX[3] = x0; SY[3] = y1; SZ[3] = z0;
  pushQuad(b, layer, 1, wave, tint);
  pushBackface(b, layer, 0, wave, tint);

  SU[0] = 0; SV[0] = 16; SU[1] = 16; SV[1] = 16;
  SU[2] = 16; SV[2] = 0; SU[3] = 0; SV[3] = 0;

  /* Plane along +X-Z. */
  SX[0] = x0; SY[0] = y0; SZ[0] = z1;
  SX[1] = x1; SY[1] = y0; SZ[1] = z0;
  SX[2] = x1; SY[2] = y1; SZ[2] = z0;
  SX[3] = x0; SY[3] = y1; SZ[3] = z1;
  pushQuad(b, layer, 4, wave, tint);
  pushBackface(b, layer, 5, wave, tint);
}

/*
 * A floor torch: a 2/16 post ten sixteenths tall, capped with the flame end of
 * its own texture. The UVs pick the matching slice out of the 16x16 tile
 * rather than stretching the whole thing over a two-pixel post.
 */
const TORCH_LO = 112, TORCH_HI = 144, TORCH_TOP = 160;

function emitTorch(id, x, y, z, layers) {
  const b = buckets[BUCKET[id]];
  const layer = layers[id * 6 + 2];

  const p = pidx(x, y, z);
  const sky = padSky[p], blk = padBlk[p];
  for (let k = 0; k < 4; k++) { SSKY[k] = sky; SBLK[k] = blk; SAO[k] = 3; }

  const bx = x * UNIT, by = y * UNIT, bz = z * UNIT;
  const x0 = bx + TORCH_LO, x1 = bx + TORCH_HI;
  const z0 = bz + TORCH_LO, z1 = bz + TORCH_HI;
  const y0 = by, y1 = by + TORCH_TOP;

  /* Sides: u across the two-pixel post, v down the lower ten pixels. */
  SU[0] = 7; SV[0] = 16; SU[1] = 9; SV[1] = 16;
  SU[2] = 9; SV[2] = 6; SU[3] = 7; SV[3] = 6;

  SX[0] = x1; SY[0] = y0; SZ[0] = z1; SX[1] = x1; SY[1] = y0; SZ[1] = z0;
  SX[2] = x1; SY[2] = y1; SZ[2] = z0; SX[3] = x1; SY[3] = y1; SZ[3] = z1;
  pushQuad(b, layer, 0, 0, 0xffffff);

  SX[0] = x0; SY[0] = y0; SZ[0] = z0; SX[1] = x0; SY[1] = y0; SZ[1] = z1;
  SX[2] = x0; SY[2] = y1; SZ[2] = z1; SX[3] = x0; SY[3] = y1; SZ[3] = z0;
  pushQuad(b, layer, 1, 0, 0xffffff);

  SX[0] = x0; SY[0] = y0; SZ[0] = z1; SX[1] = x1; SY[1] = y0; SZ[1] = z1;
  SX[2] = x1; SY[2] = y1; SZ[2] = z1; SX[3] = x0; SY[3] = y1; SZ[3] = z1;
  pushQuad(b, layer, 4, 0, 0xffffff);

  SX[0] = x1; SY[0] = y0; SZ[0] = z0; SX[1] = x0; SY[1] = y0; SZ[1] = z0;
  SX[2] = x0; SY[2] = y1; SZ[2] = z0; SX[3] = x1; SY[3] = y1; SZ[3] = z0;
  pushQuad(b, layer, 5, 0, 0xffffff);

  /* Top: the flame square, at 10/16 rather than at the block top. */
  SU[0] = 7; SV[0] = 8; SU[1] = 9; SV[1] = 8;
  SU[2] = 9; SV[2] = 6; SU[3] = 7; SV[3] = 6;
  SX[0] = x0; SY[0] = y1; SZ[0] = z1; SX[1] = x1; SY[1] = y1; SZ[1] = z1;
  SX[2] = x1; SY[2] = y1; SZ[2] = z0; SX[3] = x0; SY[3] = y1; SZ[3] = z0;
  pushQuad(b, layer, 2, 0, 0xffffff);
}
