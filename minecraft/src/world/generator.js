/*
 * generator.js — the shape of the world.
 *
 * Everything here is a pure function of (seed, x, y, z). Nothing is stored,
 * nothing is random, and walking two thousand blocks east and back gives the
 * same mountain. That constraint is the whole design: a chunk is cheap enough
 * to throw away because it is cheap enough to rebuild.
 *
 * The thing that separates terrain that reads as Minecraft from terrain that
 * reads as noise is not the noise. It is the order of operations:
 *
 *   biome -> smoothed height -> stone -> caves -> surface -> ores -> plants
 *
 * Two of those steps are the ones people notice when they are missing.
 *
 *   Smoothing. A desert's `heightBase` and a mountain's are twenty-five
 *   blocks apart, so a per-column lookup puts a twenty-five-block cliff
 *   exactly on the biome border. Instead every column blends the base and variance of a 5x5
 *   window of biome samples on a shared 4-block lattice, weighted by distance
 *   with a kernel that reaches zero at the window edge. The kernel going to
 *   zero is the part that matters: a window whose membership changes as you
 *   walk, with a non-zero weight on the member that drops out, is a seam every
 *   four blocks. This one is continuous.
 *
 *   Caves before surface. Carve the tunnels first and the surface pass runs
 *   afterwards on whatever is now the top of the column, so a cave that breaks
 *   daylight has grass curling over its lip instead of a stone hole punched
 *   through a grass field.
 *
 * Performance is a design constraint, not an afterthought: one chunk is about
 * eighteen thousand solid cells and the budget is single-digit milliseconds,
 * which is roughly two 3D noise samples per cell and nothing else. So every 2D
 * quantity — biome, height, ravine, surface material — is computed once per
 * column and read from a scratch array in the y loop, the second cave field is
 * only sampled when the first one already said "maybe", the stone-variant
 * field is sampled every other y and reused, and nothing in this file
 * allocates inside a loop over y.
 */

import { BLOCK, isReplaceable } from './blocks.js';
import { BIOMES, biomeAt, biomeDef, isOcean, isRiver, isSnowy, hasTrees } from './biomes.js';
import { CHUNK_SIZE, WORLD_HEIGHT, SEA_LEVEL } from './chunk.js';
import { gnoise2, gnoise3, fbmG, ridged2, rngFrom, hash2, rand3 } from '../core/rng.js';

/* ------------------------------------------------------------------ *
 * Tuning
 *
 * Salts, not sums: every field gets the world seed XORed with its own
 * constant so that two fields sampled at the same point are unrelated. Adding
 * small offsets instead leaves neighbouring fields visibly correlated, which
 * shows up as caves that follow the ridges.
 * ------------------------------------------------------------------ */

const S_HEIGHT  = 0x5f3a91;
const S_RIDGE   = 0x1c77e3;
const S_WORM_A  = 0x2ab415;
const S_WORM_B  = 0x71d0c9;
const S_CHEESE  = 0x0e8fb7;
const S_RAV     = 0x39c2a5;
const S_RAVMASK = 0x64b18d;
const S_VARIANT = 0x4d905b;
const S_VARPICK = 0x7e2143;
const S_BEDROCK = 0x11cc6f;
const S_ORE     = 0x2f6b40;
const S_ORECELL = 0x58a3d2;
const S_DECOR   = 0x6c19e8;

/* Horizontal wavelengths. The main height field is deliberately long — 180
 * blocks per octave — so that the first octave is a continent-scale swell and
 * the detail comes from the octaves above it, not from one busy field. */
const INV_HEIGHT = 1 / 180;
const INV_RIDGE  = 1 / 320;
const RIDGE_GAIN = 2.0;

/* Above SOFT_TOP the height field is compressed asymptotically towards
 * HARD_TOP instead of clipped. Clipping gives every tall mountain the same
 * flat table top at exactly the clip height, which is the single most obvious
 * generated-terrain tell there is. */
const SOFT_TOP = 104;
const HARD_TOP = 122;

/* Worm caves: horizontal scale is coarser than vertical, so a tunnel is about
 * twice as wide as it is tall — which is what makes it read as a passage you
 * could walk down rather than a crack. */
const WORM_H = 1 / 48;
const WORM_V = 1 / 28;
const WORM_T = 0.082;
/* Where the worm threshold starts closing and how far it takes to reach zero.
 * Caves stop entirely at WORM_FADE_Y + WORM_FADE_H, which is below every
 * mountain peak on purpose. */
const WORM_FADE_Y = 58;
const WORM_FADE_H = 40;

const CHEESE_TOP = 52;
const LAVA_LEVEL = 10;   /* carved space at or below this fills with lava */
const CAVE_FLOOR = 4;    /* nothing carves here or lower                  */

/* ------------------------------------------------------------------ *
 * Biome-derived tables
 *
 * `biomeDef` returns an object with string block names in it; resolving those
 * names in the inner loop would be a map lookup per column. Everything the
 * generator asks of a biome is therefore flattened into typed arrays once, at
 * module load, indexed by biome id.
 * ------------------------------------------------------------------ */

const NB = BIOMES.length;

const B_SURFACE   = new Uint8Array(NB);
const B_FILLER    = new Uint8Array(NB);
const B_UNDER     = new Uint8Array(NB);   /* what the sea floor is made of   */
const B_BEACH     = new Uint8Array(NB);   /* sand at the waterline, or not   */
const B_BEACHMAT  = new Uint8Array(NB);
const B_SNOWLINE  = new Int16Array(NB);
const B_MOUNTAIN  = new Float32Array(NB); /* ridged-field amplitude          */
const B_ISMTN     = new Uint8Array(NB);   /* emerald lives here and nowhere  */
const B_SNOWY     = new Uint8Array(NB);
const B_OCEANIC   = new Uint8Array(NB);   /* ocean or river: no dry-land features */

/*
 * How hard the ridged field bites, per biome. This is the difference between
 * a landscape with mountains in it and a landscape that is uniformly lumpy.
 *
 * These are deliberately much smaller than the biome's own `heightVar`: the
 * variance is already carrying the bulk of the relief, and the ridged term is
 * only here to give the relief a grain — creases running for hundreds of
 * blocks instead of independent lumps. Turn these up and every mountain range
 * saturates against the height ceiling and comes out as a plateau.
 */
const MOUNTAIN_AMPLITUDE = {
  mountains: 12, snowy_mountains: 12,
  badlands: 8, savanna: 5, stony_shore: 4,
  taiga: 4, snowy_taiga: 4, jungle: 3, desert: 3,
  forest: 2.5, birch_forest: 2.5, dark_forest: 2.5,
  plains: 1.5, sunflower_plains: 1.5, snowy_plains: 1.5, mushroom_fields: 1.5,
  swamp: 0, beach: 0, river: 0, ocean: 0, deep_ocean: 0,
};

/* Biomes whose shoreline is sand. A stony shore or a snowy coast that grows a
 * beach stops being a stony shore or a snowy coast. */
const NO_BEACH = new Set([
  'stony_shore', 'mountains', 'snowy_mountains', 'snowy_plains', 'snowy_taiga',
  'swamp', 'mushroom_fields', 'ocean', 'deep_ocean', 'river',
]);

/* Accepts either a numeric block id or a block name, because the contract
 * names these fields without pinning which one biomes.js writes. */
function toBlock(v, fallback) {
  if (typeof v === 'number') return v | 0;
  if (typeof v === 'string') {
    const id = BLOCK[v.toUpperCase()];
    if (id !== undefined) return id;
  }
  return fallback;
}

for (let i = 0; i < NB; i++) {
  const d = BIOMES[i] || {};
  const name = d.name || '';
  const surface = toBlock(d.surface, BLOCK.GRASS_BLOCK);
  const filler = toBlock(d.filler, BLOCK.DIRT);
  const sandy = surface === BLOCK.SAND || surface === BLOCK.RED_SAND;
  const red = surface === BLOCK.RED_SAND || name === 'badlands';

  B_SURFACE[i] = surface;
  B_FILLER[i] = filler;

  /* Sea floor. biomes.js names one per biome; the fallback chain behind it is
   * sand under a sandy biome, gravel out in the deep where nothing can see it
   * anyway, sand otherwise. The clay and gravel that break up a shallow bed
   * are decoration's job, not the fill's. */
  B_UNDER[i] = toBlock(d.underwater,
    sandy ? surface
      : (name === 'ocean' || name === 'deep_ocean' || name === 'stony_shore') ? BLOCK.GRAVEL
        : BLOCK.SAND);

  B_BEACH[i] = NO_BEACH.has(name) ? 0 : 1;
  B_BEACHMAT[i] = red ? BLOCK.RED_SAND : BLOCK.SAND;

  const snowy = isSnowy(i) ? 1 : 0;
  B_SNOWY[i] = snowy;

  /* Snow line. In a snowy biome everything above the water is dusted and only
   * the genuinely high ground turns into solid snow; elsewhere it is altitude
   * alone, pushed up by temperature so a desert peak stays bare and a cold
   * mountain goes white about two-thirds of the way up. */
  const temp = typeof d.temp === 'number' ? d.temp : 0.5;
  B_SNOWLINE[i] = snowy ? 78 : Math.round(100 + Math.min(1.5, Math.max(0, temp)) * 16);

  B_MOUNTAIN[i] = MOUNTAIN_AMPLITUDE[name] !== undefined ? MOUNTAIN_AMPLITUDE[name] : 3;
  B_ISMTN[i] = (name === 'mountains' || name === 'snowy_mountains') ? 1 : 0;
  B_OCEANIC[i] = (isOcean(i) || isRiver(i)) ? 1 : 0;
}

/* ------------------------------------------------------------------ *
 * The smoothing kernel
 *
 * Biome samples are taken on a global lattice of multiples of four, so two
 * adjacent columns share almost all of their samples and the whole 5x5 window
 * for a chunk is 81 `biomeAt` calls instead of 6400.
 *
 * The window a column uses is the five nearest lattice lines on each axis,
 * which means membership flips as the column crosses the midpoint between two
 * lines. A weight that is still meaningful at the moment of the flip is a
 * discontinuity — a four-block-periodic terrace across every biome border. So
 * the weight is a quartic falloff that hits exactly zero at 10.5 blocks, just
 * past the 10-block distance at which a sample can drop out.
 *
 * `rx`/`rz` index which of the four sub-positions within a lattice cell the
 * column sits at, so all 25 kernels are precomputed and the y loop does no
 * arithmetic beyond a table read.
 * ------------------------------------------------------------------ */

const KERNEL_R2 = 10.5 * 10.5;
const KERNEL = new Float32Array(25 * 25);

for (let rz = 0; rz < 5; rz++) {
  for (let rx = 0; rx < 5; rx++) {
    const o = (rz * 5 + rx) * 25;
    let sum = 0;
    for (let j = 0; j < 5; j++) {
      for (let i = 0; i < 5; i++) {
        const dx = 4 * (i - 2) - (rx - 2);
        const dz = 4 * (j - 2) - (rz - 2);
        const d2 = dx * dx + dz * dz;
        let w = 0;
        if (d2 < KERNEL_R2) { const f = 1 - d2 / KERNEL_R2; w = f * f; }
        KERNEL[o + j * 5 + i] = w;
        sum += w;
      }
    }
    if (sum > 0) for (let k = 0; k < 25; k++) KERNEL[o + k] /= sum;
  }
}

/* Which lattice line a local column snaps to, and which sub-position it is. */
const SNAP_NODE = new Int32Array(CHUNK_SIZE);
const SNAP_SUB = new Int32Array(CHUNK_SIZE);
for (let i = 0; i < CHUNK_SIZE; i++) {
  SNAP_NODE[i] = Math.round(i / 4);
  SNAP_SUB[i] = i - 4 * SNAP_NODE[i] + 2;
}

/* ------------------------------------------------------------------ *
 * Height
 * ------------------------------------------------------------------ */

/* The padded lattice for one chunk: nine lines each way, from eight blocks
 * before the chunk to eight past it. Module scope, reused, never reallocated. */
const NODE_N = 9;
const nodeBase = new Float32Array(NODE_N * NODE_N);
const nodeVar = new Float32Array(NODE_N * NODE_N);
const nodeMtn = new Float32Array(NODE_N * NODE_N);

/* The single-column path keeps its own 5x5 so that `terrainHeight` can be
 * called at any time without disturbing a chunk that is mid-generation. */
const cellBase = new Float32Array(25);
const cellVar = new Float32Array(25);
const cellMtn = new Float32Array(25);

/* Results of the last blend. Three numbers returned without an object. */
let sBase = 0, sVar = 0, sMtn = 0;

/* One lattice sample, written into three parallel arrays at index `k`. */
function sampleNode(x, z, seed, bases, vars, mtns, k) {
  const b = biomeAt(x, z, seed);
  const d = biomeDef(b);
  bases[k] = typeof d.heightBase === 'number' ? d.heightBase : SEA_LEVEL + 2;
  vars[k] = typeof d.heightVar === 'number' ? d.heightVar : 6;
  mtns[k] = B_MOUNTAIN[b] || 0;
}

function fillChunkNodes(ox, oz, seed) {
  for (let j = 0; j < NODE_N; j++) {
    const z = oz + j * 4;
    for (let i = 0; i < NODE_N; i++) {
      sampleNode(ox + i * 4, z, seed, nodeBase, nodeVar, nodeMtn, j * NODE_N + i);
    }
  }
}

/* Blend the chunk lattice for one local column. */
function blendChunk(lx, lz) {
  const i0 = SNAP_NODE[lx], j0 = SNAP_NODE[lz];
  const o = (SNAP_SUB[lz] * 5 + SNAP_SUB[lx]) * 25;
  let b = 0, v = 0, m = 0;
  for (let j = 0; j < 5; j++) {
    const row = (j0 + j) * NODE_N + i0;
    const ko = o + j * 5;
    for (let i = 0; i < 5; i++) {
      const w = KERNEL[ko + i];
      const k = row + i;
      b += nodeBase[k] * w;
      v += nodeVar[k] * w;
      m += nodeMtn[k] * w;
    }
  }
  sBase = b; sVar = v; sMtn = m;
}

/* The same blend for a column with no chunk behind it. Snapping uses the same
 * global lattice, so this agrees with `blendChunk` to the last bit — spawn
 * finding must not disagree with the terrain it is finding a spawn in. */
function blendColumn(x, z, seed) {
  const cx = 4 * Math.round(x / 4);
  const cz = 4 * Math.round(z / 4);
  for (let j = 0; j < 5; j++) {
    const nz = cz + 4 * (j - 2);
    for (let i = 0; i < 5; i++) {
      sampleNode(cx + 4 * (i - 2), nz, seed, cellBase, cellVar, cellMtn, j * 5 + i);
    }
  }
  const o = ((z - cz + 2) * 5 + (x - cx + 2)) * 25;
  let b = 0, v = 0, m = 0;
  for (let k = 0; k < 25; k++) {
    const w = KERNEL[o + k];
    b += cellBase[k] * w;
    v += cellVar[k] * w;
    m += cellMtn[k] * w;
  }
  sBase = b; sVar = v; sMtn = m;
}

/*
 * Compress rather than clip. The exponential approaches HARD_TOP without ever
 * touching it and its slope is exactly 1 where it takes over, so a peak that
 * would have been at y=140 comes out tall and pointed instead of sawn off.
 */
function softCap(h) {
  if (h < 3) return 3;
  if (h <= SOFT_TOP) return h;
  const span = HARD_TOP - SOFT_TOP;
  return SOFT_TOP + span * (1 - Math.exp((SOFT_TOP - h) / span));
}

/*
 * The height field itself, from an already-blended (sBase, sVar, sMtn).
 *
 * The fbm is centred before it is scaled, because biomes.js documents
 * `heightBase` as the *target* surface y rather than a floor. One-sided noise
 * would put every swamp and every beach permanently above sea level, and a
 * swamp with no standing water in it is not a swamp.
 */
function heightFrom(x, z, seed) {
  const n = fbmG(x * INV_HEIGHT, z * INV_HEIGHT, seed ^ S_HEIGHT, 5) * 2 - 1;
  let h = sBase + n * sVar;
  if (sMtn > 0.05) {
    /* A separate ridged field, cubed. Ridged noise on its own is a field of
     * creases with broad shoulders; cubing it flattens the shoulders and
     * leaves the creases, which is the difference between peaks and bumps. */
    const r = ridged2(x * INV_RIDGE, z * INV_RIDGE, seed ^ S_RIDGE, 4);
    h += r * r * r * sMtn * RIDGE_GAIN;
  }
  return softCap(h);
}

/*
 * Surface y for one column, as an integer, identical to what `generateChunk`
 * would fill. Spawn finding and anything else outside the chunk pipeline goes
 * through here.
 */
export function terrainHeight(x, z, seed) {
  const ix = Math.floor(x), iz = Math.floor(z);
  blendColumn(ix, iz, seed);
  return Math.floor(heightFrom(ix, iz, seed));
}

/* ------------------------------------------------------------------ *
 * Per-column scratch
 *
 * 2D quantities, computed once for all 256 columns and then read — never
 * recomputed — by the y loop.
 * ------------------------------------------------------------------ */

const AREA = CHUNK_SIZE * CHUNK_SIZE;
const colHeight = new Int32Array(AREA);
const colBiome = new Uint8Array(AREA);
const colRavTop = new Int32Array(AREA);
const colRavBot = new Int32Array(AREA);

/* ------------------------------------------------------------------ *
 * generateChunk
 * ------------------------------------------------------------------ */

/*
 * Fill one chunk. `world` is accepted for symmetry with the rest of the
 * pipeline and because a future generator may want to ask about a neighbour,
 * but nothing here reads it: generation of a chunk must never depend on
 * whether its neighbours happen to exist, or two players walking in from
 * opposite directions get two different worlds.
 */
export function generateChunk(chunk, seed, world) {
  void world;

  const blocks = chunk.blocks;
  const cx = chunk.cx, cz = chunk.cz;
  const ox = cx * CHUNK_SIZE, oz = cz * CHUNK_SIZE;

  /* --- 1 & 2: biome, smoothed height, ravines -------------------- */

  fillChunkNodes(ox - 8, oz - 8, seed);

  for (let lz = 0; lz < CHUNK_SIZE; lz++) {
    const gz = oz + lz;
    for (let lx = 0; lx < CHUNK_SIZE; lx++) {
      const gx = ox + lx;
      const col = (lz << 4) | lx;

      const b = biomeAt(gx, gz, seed);
      colBiome[col] = b;
      chunk.biome[col] = b;

      blendChunk(lx, lz);
      const h = Math.floor(heightFrom(gx, gz, seed));
      colHeight[col] = h;

      /* Ravines are decided per column and then cost nothing in the y loop:
       * a region mask keeps them rare, and the crest of a long-wavelength
       * ridge gives a slot a few blocks wide that runs for hundreds. */
      colRavTop[col] = -1;
      if (h > SEA_LEVEL + 2 && gnoise2(gx * 0.0035, gz * 0.0035, seed ^ S_RAVMASK) > 0.64) {
        const rv = ridged2(gx * 0.0045, gz * 0.0045, seed ^ S_RAV, 2);
        if (rv > 0.974) {
          const t = (rv - 0.974) / 0.026;          /* 0 at the wall, 1 at the axis */
          const depth = 20 + Math.floor(t * 20);   /* 20..40 deep                  */
          const top = Math.min(h - 2, SEA_LEVEL + 8);
          const bot = Math.max(CAVE_FLOOR + 5, top - depth);
          if (top > bot) { colRavTop[col] = top; colRavBot[col] = bot; }
        }
      }
    }
  }

  /* --- 3, 4, 5: fill, stone variants, caves ---------------------- */

  for (let lz = 0; lz < CHUNK_SIZE; lz++) {
    const gz = oz + lz;
    for (let lx = 0; lx < CHUNK_SIZE; lx++) {
      const gx = ox + lx;
      const col = (lz << 4) | lx;
      const h = colHeight[col];
      const b = colBiome[col];
      const submerged = h < SEA_LEVEL;
      const ravTop = colRavTop[col];
      const ravBot = colRavBot[col];

      /* Bedrock: solid floor, then three courses that thin out upward so the
       * boundary is a rough crust rather than a machined plate. */
      blocks[col] = BLOCK.BEDROCK;
      for (let y = 1; y <= 3; y++) {
        const solid = rand3(gx, y, gz, seed ^ S_BEDROCK) < (4 - y) / 4;
        blocks[(y << 8) | col] = solid ? BLOCK.BEDROCK : BLOCK.STONE;
      }

      const top = h < WORLD_HEIGHT - 1 ? h : WORLD_HEIGHT - 2;
      let variant = BLOCK.STONE;

      for (let y = 4; y <= top; y++) {
        /* Caves first. A carved cell never needs to know what kind of rock it
         * would have been, and the variant field is the second most expensive
         * thing in this loop. */
        let carve = false;
        if (y > CAVE_FLOOR && !(submerged && y > h - 3)) {
          if (y <= ravTop && y >= ravBot) {
            carve = true;
          } else {
            /* Worm caves. Two ridged fields; the intersection of two thin
             * shells is a line, and a line thickened by the threshold is a
             * tunnel. One field alone would be sheets of empty space, which is
             * what a single-field cave generator always looks like.
             *
             * The second field is only sampled when the first one already
             * said "maybe", which it does about one time in five — so the
             * two-field trick costs 1.2 noise lookups per cell, not 2.
             *
             * The threshold tapers to nothing towards the surface. That keeps
             * hilltops from being perforated, and it also means the twenty
             * blocks of rock between the fade-out and a mountain peak cost no
             * noise lookups at all. */
            let t = WORM_T;
            if (y > WORM_FADE_Y) t *= 1 - (y - WORM_FADE_Y) / WORM_FADE_H;
            if (t > 0.004) {
              const n1 = gnoise3(gx * WORM_H, y * WORM_V, gz * WORM_H, seed ^ S_WORM_A) * 2 - 1;
              if (n1 > -t && n1 < t) {
                const n2 = gnoise3(gx * WORM_H, y * WORM_V, gz * WORM_H, seed ^ S_WORM_B) * 2 - 1;
                if (n2 > -t && n2 < t) carve = true;
              }
            }

            /* Cheese caverns: one low-frequency blob field whose threshold
             * relaxes with depth, so the deep world is open and the shallow
             * world is not. */
            if (!carve && y <= CHEESE_TOP) {
              const thr = 0.78 - (CHEESE_TOP - y) * 0.0020;
              if (gnoise3(gx * 0.021, y * 0.036, gz * 0.021, seed ^ S_CHEESE) > thr) carve = true;
            }
          }
        }

        if (carve) {
          /* Down at the bottom of the world the carved space is flooded, so
           * the same tunnels that are walkable at y=40 are the shoreline of a
           * lava lake at y=8. */
          blocks[(y << 8) | col] = y <= LAVA_LEVEL ? BLOCK.LAVA : BLOCK.AIR;
          continue;
        }

        /* Stone variants. One field decides "is this a blob at all", a hash of
         * the eight-block cell decides which of the three it is — so a blob is
         * one rock type throughout instead of a granite shell around diorite.
         * Sampled every other y and reused: the blobs are twelve blocks
         * across, and nobody has ever seen the difference. */
        if ((y & 1) === 0) {
          if (gnoise3(gx * 0.085, y * 0.11, gz * 0.085, seed ^ S_VARIANT) > 0.70) {
            const k = hash2((gx >> 3) + (y >> 3) * 5449, gz >> 3, seed ^ S_VARPICK) % 3;
            variant = k === 0 ? BLOCK.GRANITE : k === 1 ? BLOCK.DIORITE : BLOCK.ANDESITE;
          } else {
            variant = BLOCK.STONE;
          }
        }

        blocks[(y << 8) | col] = variant;
      }

      /* Water to sea level, and a lid of ice where it is cold enough. */
      if (submerged) {
        for (let y = h + 1; y <= SEA_LEVEL; y++) blocks[(y << 8) | col] = BLOCK.WATER;
        if (B_SNOWY[b]) blocks[(SEA_LEVEL << 8) | col] = BLOCK.ICE;
      }

      /* --- 6: surface ------------------------------------------- */
      applySurface(blocks, col, h, b, submerged);
    }
  }

  /* --- 7: ores --------------------------------------------------- */
  placeOres(chunk, seed);

  /* --- 8: heightmap and state ------------------------------------ */
  for (let col = 0; col < AREA; col++) {
    let y = Math.max(colHeight[col] + 1, SEA_LEVEL);
    if (y > WORLD_HEIGHT - 1) y = WORLD_HEIGHT - 1;
    for (; y > 0; y--) if (blocks[(y << 8) | col] !== BLOCK.AIR) break;
    chunk.height[col] = y;
  }

  chunk.state = 'generated';
  return chunk;
}

/* ------------------------------------------------------------------ *
 * Surface
 *
 * Runs on the column as it is *after* carving, which is why it scans for the
 * top rather than trusting the height field: a cave that broke through has
 * moved the top down, and the biome's grass should follow it down.
 * ------------------------------------------------------------------ */

function isFillable(id) {
  return id === BLOCK.STONE || id === BLOCK.GRANITE || id === BLOCK.DIORITE
      || id === BLOCK.ANDESITE || id === BLOCK.DIRT;
}

function applySurface(blocks, col, h, b, submerged) {
  /* Find the topmost solid block, starting from where the height field said
   * it would be. Anything above that is air or water. */
  let top = -1;
  for (let y = Math.min(h, WORLD_HEIGHT - 2); y > CAVE_FLOOR; y--) {
    const id = blocks[(y << 8) | col];
    if (id !== BLOCK.AIR && id !== BLOCK.WATER && id !== BLOCK.LAVA && id !== BLOCK.ICE) {
      top = y;
      break;
    }
  }
  if (top < 0) return;
  if (!isFillable(blocks[(top << 8) | col])) return;

  let surface;
  let filler = B_FILLER[b];
  let snowCap = false;

  if (submerged && top < SEA_LEVEL) {
    /* Under water the surface material is the sea floor, and the filler is
     * kept shallow — two courses, because nobody digs a beach on the sea
     * bed and the extra course is pure work. */
    surface = B_UNDER[b];
    filler = surface === BLOCK.GRAVEL ? BLOCK.GRAVEL : B_FILLER[b];
  } else if (top >= B_SNOWLINE[b]) {
    surface = BLOCK.SNOW_BLOCK;
    snowCap = true;
  } else if (B_BEACH[b] && top >= SEA_LEVEL - 2 && top <= SEA_LEVEL + 1) {
    /* The waterline. Sand all the way down to two below sea level so the
     * beach does not turn into a one-block sand veneer on a dirt cliff. */
    surface = B_BEACHMAT[b];
    filler = surface;
    for (let y = top - 1; y >= SEA_LEVEL - 2; y--) {
      const i = (y << 8) | col;
      if (!isFillable(blocks[i])) break;
      blocks[i] = surface;
    }
  } else {
    surface = B_SURFACE[b];
    if (B_SNOWY[b]) snowCap = true;
  }

  blocks[(top << 8) | col] = surface;

  const depth = submerged && top < SEA_LEVEL ? 2 : 3;
  for (let k = 1; k <= depth; k++) {
    const y = top - k;
    if (y <= CAVE_FLOOR) break;
    const i = (y << 8) | col;
    if (!isFillable(blocks[i])) break;
    blocks[i] = filler;
  }

  if (snowCap && top + 1 < WORLD_HEIGHT && blocks[((top + 1) << 8) | col] === BLOCK.AIR) {
    blocks[((top + 1) << 8) | col] = BLOCK.SNOW_LAYER;
  }
}

/* ------------------------------------------------------------------ *
 * Ores
 *
 * Every chunk runs the ore stream of itself and of its eight neighbours, and
 * writes only the cells that land inside itself. The alternative — clipping
 * veins to the chunk that spawned them — leaves a vein sliced flat along every
 * chunk border, which is visible the moment you mine one. Because each stream
 * draws exactly the same numbers regardless of who is asking, both sides of a
 * border agree on where the other half of the vein goes.
 * ------------------------------------------------------------------ */

/*
 * `tries` is veins per chunk and `min`/`max` is blocks per vein, so the
 * expected yield of a row is tries * mid(min,max) * chance. Those products are
 * roughly Minecraft's per-chunk numbers scaled to a 128-block world: about a
 * hundred coal, sixty iron, thirty redstone, three or four diamond.
 */
const ORES = [
  { id: BLOCK.COAL_ORE,     tries: 13, yMin: 5,  yMax: 120, min: 8, max: 17, chance: 1,    mtn: 0 },
  { id: BLOCK.COPPER_ORE,   tries: 8,  yMin: 20, yMax: 70,  min: 5, max: 12, chance: 1,    mtn: 0 },
  { id: BLOCK.IRON_ORE,     tries: 10, yMin: 5,  yMax: 60,  min: 4, max: 9,  chance: 1,    mtn: 0 },
  { id: BLOCK.GOLD_ORE,     tries: 2,  yMin: 5,  yMax: 30,  min: 4, max: 8,  chance: 0.7,  mtn: 0 },
  { id: BLOCK.REDSTONE_ORE, tries: 5,  yMin: 5,  yMax: 16,  min: 4, max: 8,  chance: 1,    mtn: 0 },
  { id: BLOCK.LAPIS_ORE,    tries: 2,  yMin: 10, yMax: 30,  min: 4, max: 7,  chance: 0.85, mtn: 0 },
  { id: BLOCK.DIAMOND_ORE,  tries: 2,  yMin: 5,  yMax: 15,  min: 3, max: 8,  chance: 0.3,  mtn: 0 },
  { id: BLOCK.EMERALD_ORE,  tries: 9,  yMin: 5,  yMax: 30,  min: 1, max: 1,  chance: 1,    mtn: 1 },
];

function oreReplaceable(id) {
  return id === BLOCK.STONE || id === BLOCK.GRANITE
      || id === BLOCK.DIORITE || id === BLOCK.ANDESITE;
}

function placeOres(chunk, seed) {
  const blocks = chunk.blocks;
  const cx = chunk.cx, cz = chunk.cz;

  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      const ncx = cx + dx, ncz = cz + dz;
      const baseX = (ncx - cx) * CHUNK_SIZE;   /* neighbour origin, our coords */
      const baseZ = (ncz - cz) * CHUNK_SIZE;
      const rng = rngFrom(hash2(ncx, ncz, seed ^ S_ORE));

      for (let o = 0; o < ORES.length; o++) {
        const ore = ORES[o];
        const ySpan = ore.yMax - ore.yMin + 1;

        for (let t = 0; t < ore.tries; t++) {
          /* Draw everything first, decide afterwards. A vein that is rejected
           * must consume exactly as many numbers as one that is kept, or the
           * stream desynchronises and the neighbour disagrees about where the
           * rest of the veins are. */
          const nx = rng.int(CHUNK_SIZE);
          const nz = rng.int(CHUNK_SIZE);
          const wy = ore.yMin + rng.int(ySpan);
          const size = ore.min + rng.int(ore.max - ore.min + 1);
          const jx = rng.range(0.8, 1.35);
          const jy = rng.range(0.65, 1.1);
          const jz = rng.range(0.8, 1.35);
          const roll = rng();

          if (roll > ore.chance) continue;
          if (wy <= CAVE_FLOOR || wy >= WORLD_HEIGHT - 2) continue;
          if (ore.mtn
            && !B_ISMTN[biomeAt(ncx * CHUNK_SIZE + nx, ncz * CHUNK_SIZE + nz, seed)]) continue;

          const lx = baseX + nx, lz = baseZ + nz;

          if (size <= 1) {
            /* Emerald is single blocks scattered through the rock, not a
             * vein — which is exactly what makes finding one feel like luck. */
            if (lx < 0 || lx > 15 || lz < 0 || lz > 15) continue;
            const i = (wy << 8) | (lz << 4) | lx;
            if (oreReplaceable(blocks[i])) blocks[i] = ore.id;
            continue;
          }

          /* Radius for a vein of `size` blocks. It has to be proportional to
           * cbrt(n) and nothing else: an additive term looks harmless and in
           * fact swamps the cube root at these radii, so every vein comes out
           * the same size whatever the table asked for. The coefficient pays
           * for the jitter and the ragged edge below, and is calibrated so a
           * vein of n really does hold about n blocks — which is what makes
           * the `tries` column mean anything. */
          const r = Math.cbrt(size) * 0.735;
          const rx = r * jx, ry = r * jy, rz = r * jz;
          const ix = Math.ceil(rx), iy = Math.ceil(ry), iz = Math.ceil(rz);
          if (lx + ix < 0 || lx - ix > 15 || lz + iz < 0 || lz - iz > 15) continue;

          const invX = 1 / (rx * rx), invY = 1 / (ry * ry), invZ = 1 / (rz * rz);
          const y0 = Math.max(CAVE_FLOOR + 1, wy - iy);
          const y1 = Math.min(WORLD_HEIGHT - 2, wy + iy);
          const x0 = Math.max(0, lx - ix), x1 = Math.min(15, lx + ix);
          const z0 = Math.max(0, lz - iz), z1 = Math.min(15, lz + iz);

          for (let z = z0; z <= z1; z++) {
            const ez = (z - lz) * (z - lz) * invZ;
            for (let x = x0; x <= x1; x++) {
              const ex = (x - lx) * (x - lx) * invX;
              const col = (z << 4) | x;
              for (let y = y0; y <= y1; y++) {
                const ey = (y - wy) * (y - wy) * invY;
                /* A ragged edge from a per-cell hash. A clean ellipsoid reads
                 * as a machine part the moment you expose one. */
                if (ex + ey + ez > 1.05 - rand3(x, y, z, seed ^ S_ORECELL) * 0.45) continue;
                const i = (y << 8) | col;
                if (oreReplaceable(blocks[i])) blocks[i] = ore.id;
              }
            }
          }
        }
      }
    }
  }
}

/* ------------------------------------------------------------------ *
 * Spawn
 * ------------------------------------------------------------------ */

/*
 * Walk outward on a sunflower spiral — even coverage with no ring bookkeeping —
 * and take the first dry, gently sloped, non-oceanic column. The biome test
 * comes first because it is one noise sample and the height test is twenty-six.
 */
export function findSpawn(seed) {
  const GOLDEN = 2.39996323;
  let fallback = null;

  for (let i = 1; i < 700; i++) {
    const r = 11 * Math.sqrt(i);
    const a = i * GOLDEN;
    const x = Math.round(Math.cos(a) * r);
    const z = Math.round(Math.sin(a) * r);

    const b = biomeAt(x, z, seed);
    if (B_OCEANIC[b]) continue;

    const h = terrainHeight(x, z, seed);
    if (h <= SEA_LEVEL || h > 100) continue;
    if (!fallback) fallback = { x: x + 0.5, y: h + 1, z: z + 0.5 };

    /* Reject a slope. Standing on a cliff edge at first light is a bad first
     * second of a world, and it costs four more samples to avoid. */
    const a1 = terrainHeight(x + 3, z, seed);
    const a2 = terrainHeight(x - 3, z, seed);
    const a3 = terrainHeight(x, z + 3, seed);
    const a4 = terrainHeight(x, z - 3, seed);
    const lo = Math.min(a1, a2, a3, a4), hi = Math.max(a1, a2, a3, a4);
    if (hi - lo > 3 || Math.abs(hi - h) > 3) continue;

    return { x: x + 0.5, y: h + 1, z: z + 0.5 };
  }

  return fallback || { x: 0.5, y: SEA_LEVEL + 2, z: 0.5 };
}

/* ------------------------------------------------------------------ *
 * Decoration
 *
 * Runs once per chunk, after that chunk and all eight of its neighbours are
 * filled, and writes through `world.setBlockGen` so that a tree rooted one
 * block from the border grows its far side into the chunk next door instead of
 * being sliced down the middle. That is the entire reason decoration is a
 * separate pass from generation.
 * ------------------------------------------------------------------ */

const GROUND_GRASS = new Set([BLOCK.GRASS_BLOCK, BLOCK.PODZOL, BLOCK.MYCELIUM]);
const GROUND_SAND = new Set([BLOCK.SAND, BLOCK.RED_SAND]);

/* Set by the last surface scan, so it can report three things without
 * allocating a result object for every one of a hundred-odd attempts. */
let scanWater = false;
let scanCanopy = false;

/*
 * Walk down to the first real ground block.
 *
 * `scanWater` says there was water above it, so nothing plants itself on a
 * lake bed. `scanCanopy` says there were leaves above it, which is a reason to
 * refuse a tree and emphatically not a reason to refuse grass — the floor of a
 * forest is the one place tall grass and mushrooms most belong, and treating a
 * canopy as an obstruction leaves every forest with a bare dirt floor. A trunk
 * in the column is different: that is occupied, and the scan gives up.
 */
function groundAt(world, x, z) {
  scanWater = false;
  scanCanopy = false;
  let y = world.highestBlock(x, z);
  if (y <= 0 || y >= WORLD_HEIGHT) return -1;
  for (; y > 0; y--) {
    const id = world.getBlock(x, y, z);
    if (id === BLOCK.AIR) continue;
    if (id === BLOCK.WATER || id === BLOCK.ICE) { scanWater = true; continue; }
    if (id === BLOCK.LAVA) return -1;
    if (isReplaceable(id)) continue;      /* snow layer, grass, flowers */
    if (isLeaves(id)) { scanCanopy = true; continue; }
    if (isLog(id)) return -1;
    return y;
  }
  return -1;
}

function isLog(id) {
  return id === BLOCK.OAK_LOG || id === BLOCK.BIRCH_LOG || id === BLOCK.SPRUCE_LOG
      || id === BLOCK.JUNGLE_LOG || id === BLOCK.ACACIA_LOG || id === BLOCK.DARK_OAK_LOG;
}

function isLeaves(id) {
  return id === BLOCK.OAK_LEAVES || id === BLOCK.BIRCH_LEAVES || id === BLOCK.SPRUCE_LEAVES
      || id === BLOCK.JUNGLE_LEAVES || id === BLOCK.ACACIA_LEAVES || id === BLOCK.DARK_OAK_LEAVES;
}

/* Leaves never overwrite anything: a canopy that eats the trunk of the tree
 * next to it, or a hillside, looks like a bug because it is one. */
function leaf(world, x, y, z, id) {
  if (y < 1 || y >= WORLD_HEIGHT) return;
  if (world.getBlock(x, y, z) !== BLOCK.AIR) return;
  world.setBlockGen(x, y, z, id);
}

function trunk(world, x, y, z, id) {
  if (y < 1 || y >= WORLD_HEIGHT) return;
  const cur = world.getBlock(x, y, z);
  if (cur !== BLOCK.AIR && !isReplaceable(cur) && !isLeaves(cur)) return;
  world.setBlockGen(x, y, z, id);
}

/* A filled disc of leaves around a possibly half-block centre, so the 2x2
 * trunks (dark oak, thick jungle) get a canopy centred on the trunk rather
 * than one block off it. */
function disc(world, fx, y, fz, r, id, rng, ragged) {
  const r2 = r * r;
  const inner = (r - 1) * (r - 1);
  const x0 = Math.ceil(fx - r), x1 = Math.floor(fx + r);
  const z0 = Math.ceil(fz - r), z1 = Math.floor(fz + r);
  for (let z = z0; z <= z1; z++) {
    const dz = z - fz;
    for (let x = x0; x <= x1; x++) {
      const dx = x - fx;
      const d = dx * dx + dz * dz;
      if (d > r2) continue;
      if (ragged && d > inner && rng.chance(0.42)) continue;
      leaf(world, x, y, z, id);
    }
  }
}

/* ------------------------------------------------------------------ *
 * Tree shapes
 *
 * Six species with six silhouettes. Sharing one blob between them and
 * recolouring it is the cheapest possible version of this and it is also the
 * reason a lot of voxel games have forests that all look the same; the
 * silhouette is what the eye reads from a hundred blocks away, so each of
 * these is written out on its own terms.
 * ------------------------------------------------------------------ */

function treeOak(world, x, y, z, rng, log, leaves) {
  const h = rng.irange(4, 6);
  const topY = y + h;
  for (let k = 1; k <= h; k++) trunk(world, x, y + k, z, log);

  /* Two 5x5 slabs with the corners knocked off, a 3x3 cap, and a cross on
   * top. This is Minecraft's oak almost exactly, and it is the shape every
   * other broadleaf here is measured against. */
  for (let k = 2; k >= 1; k--) {
    const yy = topY - k;
    for (let dz = -2; dz <= 2; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        if (dx === 0 && dz === 0) continue;
        const ax = dx < 0 ? -dx : dx, az = dz < 0 ? -dz : dz;
        if (ax === 2 && az === 2) continue;
        if (ax === 2 && az === 1 && rng.chance(0.35)) continue;
        leaf(world, x + dx, yy, z + dz, leaves);
      }
    }
  }
  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) leaf(world, x + dx, topY, z + dz, leaves);
  }
  leaf(world, x, topY + 1, z, leaves);
  leaf(world, x + 1, topY + 1, z, leaves);
  leaf(world, x - 1, topY + 1, z, leaves);
  leaf(world, x, topY + 1, z + 1, leaves);
  leaf(world, x, topY + 1, z - 1, leaves);
}

function treeBirch(world, x, y, z, rng, log, leaves) {
  const h = rng.irange(5, 7);
  const topY = y + h;
  for (let k = 1; k <= h; k++) trunk(world, x, y + k, z, log);

  /* Taller and thinner than oak: the wide layers are a plus of radius two
   * rather than a full square, which keeps the crown reading as a column. */
  for (let k = 2; k >= 1; k--) {
    const yy = topY - k;
    for (let dz = -2; dz <= 2; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        if (dx === 0 && dz === 0) continue;
        if (dx * dx + dz * dz > 4) continue;
        leaf(world, x + dx, yy, z + dz, leaves);
      }
    }
  }
  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      if (dx !== 0 && dz !== 0 && rng.chance(0.5)) continue;
      leaf(world, x + dx, topY, z + dz, leaves);
    }
  }
  leaf(world, x, topY + 1, z, leaves);
}

function treeSpruce(world, x, y, z, rng, log, leaves) {
  const h = rng.irange(7, 12);
  const topY = y + h;
  for (let k = 1; k <= h; k++) trunk(world, x, y + k, z, log);

  /*
   * A cone that widens downward in steps, with a one-layer notch every third
   * layer. The notch is what makes it a conifer: a smooth cone reads as an
   * ice-cream scoop, and the little step in the silhouette is the whole
   * difference. The bare lower trunk matters as much — a spruce whose leaves
   * reach the ground is a bush.
   */
  const crownH = Math.max(4, h - rng.irange(2, 4));
  const maxR = h > 10 ? 3 : 2;
  for (let d = 0; d <= crownH; d++) {
    const yy = topY + 1 - d;
    if (yy <= y + 1) break;
    let r = Math.min(maxR, (d / 2) | 0);
    if (d > 2 && d % 3 === 0) r = r > 0 ? r - 1 : 0;
    if (r === 0) {
      leaf(world, x, yy, z, leaves);
    } else {
      disc(world, x, yy, z, r + 0.4, leaves, rng, r >= 2);
    }
  }
}

function treeJungle(world, x, y, z, rng, log, leaves) {
  const h = rng.irange(9, 16);
  const thick = rng.chance(0.3);
  const topY = y + h;

  for (let k = 1; k <= h; k++) {
    trunk(world, x, y + k, z, log);
    if (thick) {
      trunk(world, x + 1, y + k, z, log);
      trunk(world, x, y + k, z + 1, log);
      trunk(world, x + 1, y + k, z + 1, log);
    }
  }

  /* Everything happens at the top. A jungle canopy is a ceiling, so the broad
   * layers go above the trunk and the trunk itself stays bare — that is what
   * makes a jungle a space you walk through rather than a thicket. */
  const c = thick ? 0.5 : 0;
  disc(world, x + c, topY - 1, z + c, 3.6, leaves, rng, true);
  disc(world, x + c, topY, z + c, 3.2, leaves, rng, true);
  disc(world, x + c, topY + 1, z + c, 2.2, leaves, rng, true);
  leaf(world, x, topY + 2, z, leaves);

  /* One or two small clusters partway down, hung off a short branch. */
  const clusters = rng.irange(1, 2);
  for (let i = 0; i < clusters; i++) {
    const by = y + rng.irange(Math.max(3, h - 7), h - 3);
    const dir = rng.int(4);
    const dx = dir === 0 ? 1 : dir === 1 ? -1 : 0;
    const dz = dir === 2 ? 1 : dir === 3 ? -1 : 0;
    trunk(world, x + dx, by, z + dz, log);
    disc(world, x + dx * 2, by, z + dz * 2, 1.8, leaves, rng, true);
  }
}

function treeAcacia(world, x, y, z, rng, log, leaves) {
  /*
   * Straight up, then a lean, then a flat plate of leaves. The lean is the
   * point: acacia is the only tree here whose canopy is not over its roots,
   * and a savanna full of vertical trees looks like a savanna full of oaks.
   */
  const straight = rng.irange(3, 5);
  for (let k = 1; k <= straight; k++) trunk(world, x, y + k, z, log);

  const dir = rng.int(4);
  const dx = dir === 0 ? 1 : dir === 1 ? -1 : 0;
  const dz = dir === 2 ? 1 : dir === 3 ? -1 : 0;
  const lean = rng.irange(2, 4);

  let tx = x, tz = z, ty = y + straight;
  for (let k = 0; k < lean; k++) {
    tx += dx; tz += dz; ty += 1;
    /* The extra log at the previous height keeps the lean a staircase rather
     * than a dotted diagonal line with daylight through it. */
    trunk(world, tx, ty - 1, tz, log);
    trunk(world, tx, ty, tz, log);
  }

  disc(world, tx, ty + 1, tz, 3.6, leaves, rng, true);
  disc(world, tx, ty + 2, tz, 2.2, leaves, rng, true);

  /* A second, smaller plate off the other side of the bend gives the
   * two-tiered umbrella that reads as acacia at any distance. */
  if (rng.chance(0.6)) {
    const bx = x - dx, bz = z - dz;
    const by = y + straight + rng.irange(1, 2);
    trunk(world, bx, by - 1, bz, log);
    trunk(world, bx, by, bz, log);
    disc(world, bx, by + 1, bz, 2.4, leaves, rng, true);
  }
}

function treeDarkOak(world, x, y, z, rng, log, leaves) {
  const h = rng.irange(6, 8);
  const topY = y + h;
  for (let k = 1; k <= h; k++) {
    trunk(world, x, y + k, z, log);
    trunk(world, x + 1, y + k, z, log);
    trunk(world, x, y + k, z + 1, log);
    trunk(world, x + 1, y + k, z + 1, log);
  }

  /* Heavy and low. Dark forest is dark because these crowns overlap and close
   * the sky, so the widest layer sits below the top and reaches out four. */
  disc(world, x + 0.5, topY - 2, z + 0.5, 2.6, leaves, rng, true);
  disc(world, x + 0.5, topY - 1, z + 0.5, 3.7, leaves, rng, true);
  disc(world, x + 0.5, topY, z + 0.5, 3.7, leaves, rng, true);
  disc(world, x + 0.5, topY + 1, z + 0.5, 2.4, leaves, rng, false);

  /* A few blocks hanging one lower than the rest, so the underside is not a
   * perfectly flat ceiling. */
  for (let i = 0; i < 4; i++) {
    const ax = x + rng.irange(-3, 4);
    const az = z + rng.irange(-3, 4);
    leaf(world, ax, topY - 3, az, leaves);
  }
}

function treeCactus(world, x, y, z, rng) {
  const h = rng.irange(1, 3);
  for (let k = 1; k <= h; k++) {
    const yy = y + k;
    /* A cactus touching anything is a cactus that would break in Minecraft,
     * so it is never generated in the first place. */
    if (world.getBlock(x + 1, yy, z) !== BLOCK.AIR) return;
    if (world.getBlock(x - 1, yy, z) !== BLOCK.AIR) return;
    if (world.getBlock(x, yy, z + 1) !== BLOCK.AIR) return;
    if (world.getBlock(x, yy, z - 1) !== BLOCK.AIR) return;
    if (world.getBlock(x, yy, z) !== BLOCK.AIR) return;
    world.setBlockGen(x, yy, z, BLOCK.CACTUS);
  }
}

/*
 * `soil` is 0 for the six trees that want grass, podzol or mycelium and 1 for
 * the cactus, which wants sand and nothing else. `gap` is how far apart two
 * trunks of this kind have to stand: a dark oak is four blocks of trunk wide
 * before its crown starts, so it needs more room than an oak.
 */
const TREES = {
  oak:      { log: BLOCK.OAK_LOG,      leaves: BLOCK.OAK_LEAVES,      build: treeOak,     soil: 0, gap: 4 },
  birch:    { log: BLOCK.BIRCH_LOG,    leaves: BLOCK.BIRCH_LEAVES,    build: treeBirch,   soil: 0, gap: 4 },
  spruce:   { log: BLOCK.SPRUCE_LOG,   leaves: BLOCK.SPRUCE_LEAVES,   build: treeSpruce,  soil: 0, gap: 4 },
  jungle:   { log: BLOCK.JUNGLE_LOG,   leaves: BLOCK.JUNGLE_LEAVES,   build: treeJungle,  soil: 0, gap: 5 },
  acacia:   { log: BLOCK.ACACIA_LOG,   leaves: BLOCK.ACACIA_LEAVES,   build: treeAcacia,  soil: 0, gap: 6 },
  dark_oak: { log: BLOCK.DARK_OAK_LOG, leaves: BLOCK.DARK_OAK_LEAVES, build: treeDarkOak, soil: 0, gap: 5 },
  cactus:   { log: BLOCK.CACTUS,       leaves: 0,                     build: treeCactus,  soil: 1, gap: 3 },
};

const B_TREE = new Array(NB).fill(null);
for (let i = 0; i < NB; i++) {
  const kind = BIOMES[i] && BIOMES[i].treeKind;
  B_TREE[i] = kind && TREES[kind] ? TREES[kind] : null;
}

/*
 * `treeDensity` and friends are unitless in the contract, and biomes.js reads
 * them as "roughly this many per chunk, times twelve". Both readings are
 * plausible on the contract alone, so this accepts either: at or below one is
 * a fraction of `scale` attempts, above one is a count of attempts outright.
 *
 * `scale` is larger than twelve on purpose. These are attempts, not results —
 * an attempt lands on water, on stone, on a snow layer or inside another tree
 * often enough that the two numbers are not the same number.
 */
function attemptsFrom(density, scale, cap, rng) {
  const d = typeof density === 'number' && density > 0 ? density : 0;
  const n = d <= 1 ? d * scale : d;
  /* The fractional part is spent as a probability rather than rounded away.
   * Sunflower plains ask for 0.02 trees per chunk; rounding that to zero means
   * a biome the contract says has trees never grows one. */
  let k = Math.floor(n);
  if (rng.chance(n - k)) k += 1;
  return k > cap ? cap : k;
}

/* Flowers. Poppies and dandelions are the background everywhere; the rest are
 * regional, which is what makes walking into a flower meadow feel like an
 * event rather than a colour change. */
const RICH_FLOWERS = [
  BLOCK.ALLIUM, BLOCK.AZURE_BLUET, BLOCK.CORNFLOWER,
  BLOCK.OXEYE_DAISY, BLOCK.LILY_OF_THE_VALLEY, BLOCK.RED_TULIP,
];
const FLOWER_RICH = new Set([
  'plains', 'sunflower_plains', 'forest', 'birch_forest', 'dark_forest',
]);

function pickFlower(name, rng) {
  if (name === 'swamp') return rng.chance(0.55) ? BLOCK.BLUE_ORCHID : BLOCK.POPPY;
  if (FLOWER_RICH.has(name) && rng.chance(0.55)) return rng.pick(RICH_FLOWERS);
  return rng.chance(0.5) ? BLOCK.POPPY : BLOCK.DANDELION;
}

const FERN_BIOMES = new Set(['taiga', 'snowy_taiga', 'jungle', 'dark_forest', 'swamp']);

/* Trunks placed so far this chunk, so nothing grows inside anything else. */
const trunkX = new Int32Array(64);
const trunkZ = new Int32Array(64);
let trunkN = 0;

function trunkClear(x, z, spacing) {
  for (let i = 0; i < trunkN; i++) {
    const dx = trunkX[i] - x, dz = trunkZ[i] - z;
    if (dx * dx + dz * dz < spacing * spacing) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ *
 * decorate
 * ------------------------------------------------------------------ */

export function decorate(chunk, seed, world) {
  if (chunk.decorated) return chunk;
  chunk.decorated = true;

  const ox = chunk.cx * CHUNK_SIZE, oz = chunk.cz * CHUNK_SIZE;
  const rng = rngFrom(hash2(chunk.cx, chunk.cz, seed ^ S_DECOR));
  trunkN = 0;

  /* The chunk's middle column decides how many attempts each feature gets;
   * each attempt's own column decides what that attempt places. A chunk half
   * plains and half forest therefore works to one budget, but every tree it
   * does put down is the right tree for the ground under it. */
  const mid = biomeDef(chunk.biome[(8 << 4) | 8]);
  const midName = mid.name || '';

  plantTrees(chunk, world, rng, ox, oz);
  plantGround(chunk, world, rng, ox, oz, midName);
  plantSugarCane(world, rng, ox, oz);
  plantSpecials(world, rng, ox, oz, midName);
  plantMushrooms(chunk, world, rng, ox, oz, midName);
  waterFeatures(chunk, world, rng, ox, oz);
  sedimentPatches(world, rng, ox, oz);

  /* The heightmap is left to `world.setBlockGen`, which keeps it current on
   * every write including the ones that land in a neighbouring chunk. Doing it
   * again here would only fix this chunk, which is the half of the problem
   * that was never broken. */
  return chunk;
}

/* Kept for the name used in CONTRACTS.md section 5; the argument order there
 * differs, so this is a shim rather than an alias. */
export function populate(chunk, world, seed) {
  return decorate(chunk, seed, world);
}

/* --- trees ---------------------------------------------------------- */

function plantTrees(chunk, world, rng, ox, oz) {
  const midB = chunk.biome[(8 << 4) | 8];
  const tries = attemptsFrom(biomeDef(midB).treeDensity, 17, 32, rng);

  for (let t = 0; t < tries; t++) {
    const lx = rng.int(CHUNK_SIZE), lz = rng.int(CHUNK_SIZE);
    const b = chunk.biome[(lz << 4) | lx];
    const kind = B_TREE[b];
    /* `hasTrees` is about wood. A desert has no trees and still has cacti, so
     * the cactus kind answers to its own biome entry and nothing else. */
    if (!kind || (kind.soil === 0 && !hasTrees(b))) continue;

    const x = ox + lx, z = oz + lz;
    if (!trunkClear(x, z, kind.gap)) continue;

    const y = groundAt(world, x, z);
    if (y < 0 || scanWater || scanCanopy) continue;
    if (y + 20 >= WORLD_HEIGHT) continue;

    const soil = world.getBlock(x, y, z);
    if (kind.soil === 1) {
      if (!GROUND_SAND.has(soil)) continue;
    } else if (!GROUND_GRASS.has(soil)) {
      continue;
    }
    if (world.getBlock(x, y + 1, z) !== BLOCK.AIR) continue;

    kind.build(world, x, y, z, rng, kind.log, kind.leaves);
    if (trunkN < trunkX.length) {
      trunkX[trunkN] = x; trunkZ[trunkN] = z; trunkN++;
    }
  }
}

/* --- grass, ferns, flowers ------------------------------------------ */

function plantGround(chunk, world, rng, ox, oz, midName) {
  const midB = chunk.biome[(8 << 4) | 8];
  const def = biomeDef(midB);
  const grassTries = attemptsFrom(def.grassDensity, 64, 80, rng);
  const flowerTries = attemptsFrom(def.flowerDensity, 36, 40, rng);

  for (let t = 0; t < grassTries; t++) {
    const lx = rng.int(CHUNK_SIZE), lz = rng.int(CHUNK_SIZE);
    const x = ox + lx, z = oz + lz;
    const y = groundAt(world, x, z);
    if (y < 0 || scanWater) continue;
    if (!GROUND_GRASS.has(world.getBlock(x, y, z))) continue;
    if (world.getBlock(x, y + 1, z) !== BLOCK.AIR) continue;

    const fern = FERN_BIOMES.has(midName) && rng.chance(0.4);
    world.setBlockGen(x, y + 1, z, fern ? BLOCK.TALL_FERN : BLOCK.GRASS);
  }

  for (let t = 0; t < flowerTries; t++) {
    const lx = rng.int(CHUNK_SIZE), lz = rng.int(CHUNK_SIZE);
    const x = ox + lx, z = oz + lz;
    const b = chunk.biome[(lz << 4) | lx];
    const y = groundAt(world, x, z);
    if (y < 0 || scanWater) continue;
    if (!GROUND_GRASS.has(world.getBlock(x, y, z))) continue;
    if (world.getBlock(x, y + 1, z) !== BLOCK.AIR) continue;

    world.setBlockGen(x, y + 1, z, pickFlower(biomeDef(b).name || midName, rng));
  }
}

/* --- sugar cane ------------------------------------------------------ */

function plantSugarCane(world, rng, ox, oz) {
  for (let t = 0; t < 10; t++) {
    const x = ox + rng.int(CHUNK_SIZE), z = oz + rng.int(CHUNK_SIZE);
    const y = groundAt(world, x, z);
    if (y < 0 || scanWater) continue;

    const soil = world.getBlock(x, y, z);
    if (soil !== BLOCK.SAND && soil !== BLOCK.RED_SAND && soil !== BLOCK.GRASS_BLOCK) continue;
    if (world.getBlock(x, y + 1, z) !== BLOCK.AIR) continue;

    /* Cane needs water at its own level, on one of the four sides — the same
     * rule the block itself would enforce if it were ticked. */
    const wet = world.getBlock(x + 1, y, z) === BLOCK.WATER
      || world.getBlock(x - 1, y, z) === BLOCK.WATER
      || world.getBlock(x, y, z + 1) === BLOCK.WATER
      || world.getBlock(x, y, z - 1) === BLOCK.WATER;
    if (!wet) continue;

    const h = rng.irange(1, 3);
    for (let k = 1; k <= h; k++) {
      if (world.getBlock(x, y + k, z) !== BLOCK.AIR) break;
      world.setBlockGen(x, y + k, z, BLOCK.SUGAR_CANE);
    }
  }
}

/* --- dead bushes, pumpkins, melons ----------------------------------- */

function plantSpecials(world, rng, ox, oz, midName) {
  const dry = midName === 'desert' || midName === 'badlands';

  if (dry) {
    for (let t = 0; t < 7; t++) {
      const x = ox + rng.int(CHUNK_SIZE), z = oz + rng.int(CHUNK_SIZE);
      const y = groundAt(world, x, z);
      if (y < 0 || scanWater) continue;
      const soil = world.getBlock(x, y, z);
      if (!GROUND_SAND.has(soil) && soil !== BLOCK.TERRACOTTA) continue;
      if (world.getBlock(x, y + 1, z) !== BLOCK.AIR) continue;
      world.setBlockGen(x, y + 1, z, BLOCK.DEAD_BUSH);
    }
  }

  /* Pumpkins are rare on purpose. Finding one should be an event; a field of
   * them is a bug report. */
  if (!dry && rng.chance(0.045)) {
    const x = ox + rng.int(CHUNK_SIZE), z = oz + rng.int(CHUNK_SIZE);
    const y = groundAt(world, x, z);
    if (y >= 0 && !scanWater
      && world.getBlock(x, y, z) === BLOCK.GRASS_BLOCK
      && world.getBlock(x, y + 1, z) === BLOCK.AIR) {
      world.setBlockGen(x, y + 1, z, BLOCK.PUMPKIN);
    }
  }

  if (midName === 'jungle') {
    const n = rng.irange(0, 3);
    for (let t = 0; t < n; t++) {
      const x = ox + rng.int(CHUNK_SIZE), z = oz + rng.int(CHUNK_SIZE);
      const y = groundAt(world, x, z);
      if (y < 0 || scanWater) continue;
      if (world.getBlock(x, y, z) !== BLOCK.GRASS_BLOCK) continue;
      if (world.getBlock(x, y + 1, z) !== BLOCK.AIR) continue;
      world.setBlockGen(x, y + 1, z, BLOCK.MELON);
    }
  }
}

/* --- mushrooms -------------------------------------------------------- */

function plantMushrooms(chunk, world, rng, ox, oz, midName) {
  const onSurface = midName === 'dark_forest' || midName === 'mushroom_fields' || midName === 'swamp';

  if (onSurface) {
    const n = midName === 'mushroom_fields' ? 14 : 5;
    for (let t = 0; t < n; t++) {
      const x = ox + rng.int(CHUNK_SIZE), z = oz + rng.int(CHUNK_SIZE);
      const y = groundAt(world, x, z);
      if (y < 0 || scanWater) continue;
      if (!GROUND_GRASS.has(world.getBlock(x, y, z))) continue;
      if (world.getBlock(x, y + 1, z) !== BLOCK.AIR) continue;
      world.setBlockGen(x, y + 1, z, rng.chance(0.5) ? BLOCK.RED_MUSHROOM : BLOCK.BROWN_MUSHROOM);
    }
  }

  /*
   * Underground. Lighting has not run yet, so "dark" is approximated
   * structurally: a floor below sea level with air above it and several metres
   * of rock over the top of the column. That is a cave, and a cave is dark.
   */
  for (let t = 0; t < 6; t++) {
    const lx = rng.int(CHUNK_SIZE), lz = rng.int(CHUNK_SIZE);
    const x = ox + lx, z = oz + lz;
    const roof = chunk.height[(lz << 4) | lx];
    let y = Math.min(SEA_LEVEL - 1, roof - 5);
    if (y < 14) continue;
    const floorLimit = 12;
    for (; y > floorLimit; y--) {
      if (world.getBlock(x, y, z) !== BLOCK.AIR) continue;
      if (world.getBlock(x, y + 1, z) !== BLOCK.AIR) continue;
      const below = world.getBlock(x, y - 1, z);
      if (below === BLOCK.AIR || below === BLOCK.WATER || below === BLOCK.LAVA) continue;
      world.setBlockGen(x, y, z, rng.chance(0.5) ? BLOCK.RED_MUSHROOM : BLOCK.BROWN_MUSHROOM);
      break;
    }
  }
}

/* --- ponds and lava pools --------------------------------------------- */

/*
 * A pool is dug, not placed: the disc becomes fluid down to `depth`, the ring
 * one block outside it is sealed so the fluid has somewhere to sit, and the
 * three blocks above are cleared so the surface is actually visible. Flat
 * ground is a precondition, checked before anything is written — a pool poured
 * onto a slope is a waterfall, and this generator has nothing that would ever
 * make it stop.
 */
function pool(world, x, y, z, rng, fluid, seal) {
  const r = rng.irange(2, 3);
  const depth = rng.irange(2, 3);
  const r2 = r * r, ring2 = (r + 1) * (r + 1);

  for (let dz = -r - 1; dz <= r + 1; dz++) {
    for (let dx = -r - 1; dx <= r + 1; dx++) {
      const d = dx * dx + dz * dz;
      if (d > ring2) continue;
      const px = x + dx, pz = z + dz;
      if (d <= r2) {
        for (let k = 0; k < depth; k++) world.setBlockGen(px, y - k, pz, fluid);
        for (let k = 1; k <= 3; k++) {
          if (world.getBlock(px, y + k, pz) !== BLOCK.AIR) world.setBlockGen(px, y + k, pz, BLOCK.AIR);
        }
      } else {
        for (let k = 0; k < depth; k++) {
          if (world.getBlock(px, y - k, pz) === BLOCK.AIR) world.setBlockGen(px, y - k, pz, seal);
        }
      }
    }
  }
}

function flatAround(world, x, z, y, span) {
  for (let dz = -span; dz <= span; dz += span) {
    for (let dx = -span; dx <= span; dx += span) {
      const g = groundAt(world, x + dx, z + dz);
      if (g < 0 || scanWater) return false;
      if (g < y - 1 || g > y + 1) return false;
      if (scanCanopy) return false;
    }
  }
  return true;
}

function waterFeatures(chunk, world, rng, ox, oz) {
  const midB = chunk.biome[(8 << 4) | 8];
  if (B_OCEANIC[midB]) return;

  if (rng.chance(0.3)) {
    const x = ox + rng.irange(4, 11), z = oz + rng.irange(4, 11);
    const y = groundAt(world, x, z);
    if (y > SEA_LEVEL && !scanWater && flatAround(world, x, z, y, 3)) {
      pool(world, x, y, z, rng, BLOCK.WATER, B_FILLER[midB]);
    }
  }

  /* Lava at the surface is much rarer than water and sits one block lower, so
   * it reads as something that welled up rather than something spilled. */
  if (rng.chance(0.03)) {
    const x = ox + rng.irange(4, 11), z = oz + rng.irange(4, 11);
    const y = groundAt(world, x, z);
    if (y > SEA_LEVEL + 2 && !scanWater && flatAround(world, x, z, y, 3)) {
      pool(world, x, y - 1, z, rng, BLOCK.LAVA, BLOCK.STONE);
    }
  }
}

/* --- clay and gravel -------------------------------------------------- */

function sedimentPatches(world, rng, ox, oz) {
  for (let t = 0; t < 5; t++) {
    const lx = rng.int(CHUNK_SIZE), lz = rng.int(CHUNK_SIZE);
    const x = ox + lx, z = oz + lz;
    const y = groundAt(world, x, z);
    /* Shallow water only: clay in a river bed and gravel in a shoal, not a
     * band of clay running up the beach. */
    if (y < 0 || !scanWater) continue;
    if (y >= SEA_LEVEL || SEA_LEVEL - y > 5) continue;

    const clay = rng.chance(0.45);
    const id = clay ? BLOCK.CLAY : BLOCK.GRAVEL;
    const r = clay ? rng.irange(1, 2) : rng.irange(2, 3);
    const r2 = r * r;
    const layers = clay ? 1 : 2;

    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        if (dx * dx + dz * dz > r2) continue;
        for (let k = 0; k < layers; k++) {
          const px = x + dx, py = y - k, pz = z + dz;
          const cur = world.getBlock(px, py, pz);
          if (cur === BLOCK.SAND || cur === BLOCK.RED_SAND || cur === BLOCK.DIRT
            || cur === BLOCK.GRAVEL || cur === BLOCK.STONE) {
            world.setBlockGen(px, py, pz, id);
          }
        }
      }
    }
  }
}
