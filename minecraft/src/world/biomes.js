/*
 * biomes.js — twenty-one climates and the noise that decides between them.
 *
 * Two jobs, and they pull in opposite directions.
 *
 * The first is a table: what a biome is made of, what colour its grass is, how
 * tall it wants to be, how many trees it grows. That is data, and it is
 * written as data — one row per biome, defaults filled in from `DEFAULTS`, so
 * adding a biome is adding a line.
 *
 * The second is `biomeAt`, which has to answer "which biome is this block in"
 * for every column of every chunk, and answer it identically no matter which
 * chunk asked or when. There is no biome map in memory and no seed growth
 * pass: the answer is a pure function of (x, z, seed), computed from a handful
 * of low-frequency noise fields — continent, temperature, humidity, weirdness,
 * a variant roll and a river ridge. That is what makes a chunk generated an hour
 * later agree with its neighbour generated an hour ago.
 *
 * The rule that keeps it from looking like static: every field that takes part
 * in the decision has a smallest feature of about two hundred blocks. Thresholds
 * on a field that smooth produce regions with smooth borders — never a single
 * block of desert stranded in a forest, never a border that flickers as you
 * cross it. Nothing here thresholds on high-frequency noise, and nothing here
 * looks at a neighbouring block to decide.
 *
 * The colours are Minecraft's own, not invented ones. Plains grass really is
 * (145, 189, 89) and swamp water really is that sickly (97, 123, 100), and
 * getting those two numbers right does more for "this reads as Minecraft" than
 * any amount of shader work. They are stored twice: as arrays on the row for
 * anything reading the table, and as flat `Uint8Array` triples indexed by
 * `id * 3` for the mesher, which asks for the tint of a 3x3 biome
 * neighbourhood around every tinted face and must not pay for a property
 * chain or an allocation to get it.
 */

import { fbmG, gnoise2, hash1 } from '../core/rng.js';

/* ------------------------------------------------------------------ *
 * Row defaults
 *
 * A temperate, grassy, unremarkable place. Every row below says only how it
 * differs from this, which is how twenty-one biomes fit on one screen each.
 * ------------------------------------------------------------------ */

const DEFAULTS = {
  temp: 0.5,                       /* 0 frozen .. 1 scorching               */
  rain: 0.5,                       /* 0 arid .. 1 soaking                   */
  grass: [145, 189, 89],
  foliage: [119, 171, 47],
  water: [63, 118, 228],           /* Minecraft's default water tint        */
  surface: 'grass_block',          /* top block when the column is dry      */
  filler: 'dirt',                  /* the three blocks under the surface    */
  underwater: 'dirt',              /* replaces `surface` below sea level    */
  treeKind: 'none',                /* oak|birch|spruce|jungle|acacia|dark_oak|cactus|none */
  treeDensity: 0,                  /* trees per chunk is roughly this * 12  */
  grassDensity: 0,
  flowerDensity: 0,
  heightBase: 68,                  /* target surface y                      */
  heightVar: 4,                    /* how far the height noise pushes it    */
  skyTint: [132, 180, 255],
  fogTint: [185, 213, 255],
};

/* ------------------------------------------------------------------ *
 * The table
 *
 * Order is the contract's order and is load-bearing: ids are written into
 * `chunk.biome` as bytes and into save files, so a row may be appended but
 * never moved.
 * ------------------------------------------------------------------ */

const TABLE = [
  /* --- water ------------------------------------------------------- */
  {
    name: 'ocean', he: 'אוקיינוס', temp: 0.5, rain: 0.5,
    grass: [142, 185, 113], foliage: [113, 167, 77], water: [63, 118, 228],
    surface: 'sand', filler: 'dirt', underwater: 'sand',
    heightBase: 46, heightVar: 7,
    skyTint: [108, 163, 255], fogTint: [170, 203, 255],
  },
  {
    name: 'deep_ocean', he: 'אוקיינוס עמוק', temp: 0.5, rain: 0.5,
    grass: [142, 185, 113], foliage: [113, 167, 77], water: [56, 101, 210],
    surface: 'gravel', filler: 'dirt', underwater: 'gravel',
    heightBase: 32, heightVar: 8,
    skyTint: [96, 150, 250], fogTint: [156, 192, 252],
  },

  /* --- shore ------------------------------------------------------- */
  {
    name: 'beach', he: 'חוף', temp: 0.7, rain: 0.4,
    grass: [142, 185, 113], foliage: [113, 167, 77], water: [66, 130, 232],
    surface: 'sand', filler: 'sand', underwater: 'sand',
    heightBase: 63, heightVar: 2,
    skyTint: [135, 182, 255], fogTint: [196, 218, 252],
  },

  /* --- temperate grass --------------------------------------------- */
  {
    name: 'plains', he: 'מישורים', temp: 0.6, rain: 0.4,
    grass: [145, 189, 89], foliage: [119, 171, 47],
    treeKind: 'oak', treeDensity: 0.03, grassDensity: 0.55, flowerDensity: 0.12,
    heightBase: 68, heightVar: 4,
  },
  {
    name: 'sunflower_plains', he: 'מישורי חמניות', temp: 0.6, rain: 0.4,
    grass: [145, 189, 89], foliage: [119, 171, 47],
    treeKind: 'oak', treeDensity: 0.02, grassDensity: 0.6, flowerDensity: 0.38,
    heightBase: 68, heightVar: 4,
    skyTint: [138, 184, 255], fogTint: [196, 218, 250],
  },

  /* --- forests ----------------------------------------------------- */
  {
    name: 'forest', he: 'יער', temp: 0.55, rain: 0.7,
    grass: [121, 192, 90], foliage: [89, 174, 48],
    treeKind: 'oak', treeDensity: 0.72, grassDensity: 0.4, flowerDensity: 0.1,
    heightBase: 70, heightVar: 6,
    skyTint: [126, 174, 250], fogTint: [176, 205, 248],
  },
  {
    name: 'birch_forest', he: 'יער ליבנה', temp: 0.5, rain: 0.65,
    grass: [128, 196, 94], foliage: [107, 169, 65],
    treeKind: 'birch', treeDensity: 0.68, grassDensity: 0.4, flowerDensity: 0.1,
    heightBase: 70, heightVar: 5,
    skyTint: [130, 178, 250], fogTint: [186, 211, 248],
  },
  {
    /* The dark forest's grass is Minecraft's forest green run through the
     * roof-shade darkening, which is why it reads as gloom in daylight. */
    name: 'dark_forest', he: 'יער אפל', temp: 0.5, rain: 0.85,
    grass: [80, 122, 50], foliage: [72, 132, 42],
    treeKind: 'dark_oak', treeDensity: 0.85, grassDensity: 0.25, flowerDensity: 0.06,
    heightBase: 71, heightVar: 6,
    skyTint: [110, 150, 215], fogTint: [150, 175, 205],
  },

  /* --- cold -------------------------------------------------------- */
  {
    name: 'taiga', he: 'טייגה', temp: 0.25, rain: 0.8,
    grass: [134, 177, 121], foliage: [104, 165, 95],
    treeKind: 'spruce', treeDensity: 0.6, grassDensity: 0.3, flowerDensity: 0.02,
    heightBase: 71, heightVar: 7,
    skyTint: [124, 170, 240], fogTint: [176, 200, 232],
  },
  {
    name: 'snowy_taiga', he: 'טייגה מושלגת', temp: 0.05, rain: 0.6,
    grass: [128, 180, 151], foliage: [96, 161, 123], water: [57, 56, 201],
    treeKind: 'spruce', treeDensity: 0.5, grassDensity: 0.12, flowerDensity: 0.01,
    heightBase: 71, heightVar: 7,
    skyTint: [150, 190, 245], fogTint: [208, 224, 240],
  },
  {
    name: 'snowy_plains', he: 'מישורי שלג', temp: 0.0, rain: 0.5,
    grass: [128, 180, 151], foliage: [96, 161, 123], water: [57, 56, 201],
    treeKind: 'spruce', treeDensity: 0.02, grassDensity: 0.06, flowerDensity: 0.01,
    heightBase: 68, heightVar: 4,
    skyTint: [150, 190, 245], fogTint: [210, 226, 242],
  },

  /* --- high ground ------------------------------------------------- */
  {
    name: 'mountains', he: 'הרים', temp: 0.3, rain: 0.4,
    grass: [138, 182, 137], foliage: [109, 163, 107],
    surface: 'grass_block', filler: 'stone', underwater: 'gravel',
    treeKind: 'spruce', treeDensity: 0.08, grassDensity: 0.15, flowerDensity: 0.02,
    heightBase: 92, heightVar: 24,
    skyTint: [118, 170, 255], fogTint: [176, 206, 250],
  },
  {
    name: 'snowy_mountains', he: 'הרי שלג', temp: 0.0, rain: 0.4,
    grass: [128, 180, 151], foliage: [96, 161, 123], water: [57, 56, 201],
    surface: 'snow_block', filler: 'stone', underwater: 'gravel',
    treeKind: 'spruce', treeDensity: 0.05, grassDensity: 0.03, flowerDensity: 0,
    heightBase: 94, heightVar: 22,
    skyTint: [156, 194, 248], fogTint: [216, 230, 244],
  },

  /* --- dry --------------------------------------------------------- */
  {
    name: 'desert', he: 'מדבר', temp: 1.0, rain: 0.0,
    grass: [191, 183, 85], foliage: [174, 164, 42], water: [58, 164, 190],
    surface: 'sand', filler: 'sandstone', underwater: 'sand',
    treeKind: 'cactus', treeDensity: 0.08, grassDensity: 0.01, flowerDensity: 0,
    heightBase: 67, heightVar: 5,
    skyTint: [145, 185, 250], fogTint: [222, 208, 170],
  },
  {
    name: 'savanna', he: 'סוואנה', temp: 0.9, rain: 0.15,
    grass: [191, 183, 85], foliage: [174, 164, 42], water: [57, 150, 190],
    surface: 'grass_block', filler: 'dirt', underwater: 'sand',
    treeKind: 'acacia', treeDensity: 0.12, grassDensity: 0.7, flowerDensity: 0.03,
    heightBase: 70, heightVar: 8,
    skyTint: [150, 188, 245], fogTint: [208, 203, 168],
  },

  /* --- wet --------------------------------------------------------- */
  {
    name: 'jungle', he: 'ג׳ונגל', temp: 0.95, rain: 0.9,
    grass: [89, 201, 60], foliage: [48, 187, 11], water: [60, 169, 206],
    treeKind: 'jungle', treeDensity: 0.9, grassDensity: 0.8, flowerDensity: 0.08,
    heightBase: 72, heightVar: 9,
    skyTint: [120, 182, 235], fogTint: [168, 206, 180],
  },
  {
    /* Sea level, permanently damp, and the one biome whose water is not blue.
     * Clay under the shallows is what makes a swamp bed read as a swamp. */
    name: 'swamp', he: 'ביצה', temp: 0.8, rain: 0.9,
    grass: [106, 112, 57], foliage: [106, 112, 57], water: [97, 123, 100],
    surface: 'grass_block', filler: 'dirt', underwater: 'clay',
    treeKind: 'oak', treeDensity: 0.2, grassDensity: 0.35, flowerDensity: 0.03,
    heightBase: 62, heightVar: 2,
    skyTint: [110, 138, 140], fogTint: [140, 152, 128],
  },

  /* --- strange ----------------------------------------------------- */
  {
    name: 'badlands', he: 'ארץ עקרה', temp: 1.0, rain: 0.0,
    grass: [144, 129, 77], foliage: [158, 129, 77], water: [78, 127, 129],
    surface: 'red_sand', filler: 'terracotta', underwater: 'red_sand',
    treeKind: 'cactus', treeDensity: 0.03, grassDensity: 0.02, flowerDensity: 0,
    heightBase: 76, heightVar: 14,
    skyTint: [160, 180, 225], fogTint: [216, 180, 140],
  },
  {
    name: 'stony_shore', he: 'חוף סלעי', temp: 0.4, rain: 0.4,
    grass: [138, 182, 137], foliage: [109, 163, 107],
    surface: 'stone', filler: 'stone', underwater: 'gravel',
    heightBase: 66, heightVar: 5,
    skyTint: [124, 172, 248], fogTint: [180, 198, 215],
  },
  {
    /* The bed sits a couple of blocks under sea level so the water fill has
     * something to fill. `heightVar` is tiny on purpose: a river with hills in
     * it is a lake. */
    name: 'river', he: 'נהר', temp: 0.5, rain: 0.5,
    grass: [142, 185, 113], foliage: [113, 167, 77], water: [63, 118, 228],
    surface: 'sand', filler: 'dirt', underwater: 'sand',
    heightBase: 58, heightVar: 2,
    skyTint: [128, 178, 255], fogTint: [184, 212, 252],
  },
  {
    name: 'mushroom_fields', he: 'שדות פטריות', temp: 0.9, rain: 1.0,
    grass: [85, 201, 63], foliage: [43, 187, 15], water: [138, 137, 151],
    surface: 'mycelium', filler: 'dirt', underwater: 'sand',
    treeKind: 'none', treeDensity: 0, grassDensity: 0.05, flowerDensity: 0,
    heightBase: 70, heightVar: 6,
    skyTint: [130, 160, 225], fogTint: [180, 178, 196],
  },
];

/* ------------------------------------------------------------------ *
 * Materialise
 * ------------------------------------------------------------------ */

export const BIOMES = TABLE.map((row, id) => ({ ...DEFAULTS, ...row, id }));

export const BIOME_COUNT = BIOMES.length;

/* NAME -> id, so callers say BIOME.DARK_FOREST and never a magic number. */
export const BIOME = Object.freeze(Object.fromEntries(
  BIOMES.map((b) => [b.name.toUpperCase(), b.id]),
));

const BY_NAME = new Map(BIOMES.map((b) => [b.name, b.id]));

/* Local alias; the decision code below reads better as B.JUNGLE than as a
 * fifteen-character property chain repeated forty times. */
const B = BIOME;

/* ------------------------------------------------------------------ *
 * Flat lookup tables
 *
 * The mesher tints a face by averaging the colour of a 3x3 biome
 * neighbourhood, which is nine lookups per tinted face and millions per view
 * distance. Objects and arrays-of-arrays both cost a pointer chase per
 * component; a Uint8Array indexed by `id * 3` costs one.
 *
 * `grassColor` and friends still hand back the [r,g,b] the contract promises,
 * but they hand back the *same* array every time for a given id rather than a
 * fresh one. Callers must not mutate what they get.
 * ------------------------------------------------------------------ */

function flatten(key) {
  const out = new Uint8Array(BIOME_COUNT * 3);
  for (const b of BIOMES) {
    const c = b[key];
    out[b.id * 3] = c[0];
    out[b.id * 3 + 1] = c[1];
    out[b.id * 3 + 2] = c[2];
  }
  return out;
}

export const GRASS_RGB = flatten('grass');
export const FOLIAGE_RGB = flatten('foliage');
export const WATER_RGB = flatten('water');
export const SKY_RGB = flatten('skyTint');
export const FOG_RGB = flatten('fogTint');

const GRASS_ARR = BIOMES.map((b) => b.grass);
const FOLIAGE_ARR = BIOMES.map((b) => b.foliage);
const WATER_ARR = BIOMES.map((b) => b.water);
const HEIGHT_ARR = BIOMES.map((b) => ({ base: b.heightBase, var: b.heightVar }));

const IS_OCEAN = new Uint8Array(BIOME_COUNT);
const IS_RIVER = new Uint8Array(BIOME_COUNT);
const IS_SNOWY = new Uint8Array(BIOME_COUNT);
const HAS_TREES = new Uint8Array(BIOME_COUNT);

for (const b of BIOMES) {
  IS_OCEAN[b.id] = (b.name === 'ocean' || b.name === 'deep_ocean') ? 1 : 0;
  IS_RIVER[b.id] = b.name === 'river' ? 1 : 0;
  /* "Snowy" is the generator's cue to lay a snow layer and freeze the top of
   * still water, so it is a property of the climate, not of the surface block:
   * snowy_plains is grass under snow, exactly as in Minecraft. */
  IS_SNOWY[b.id] = b.temp <= 0.1 ? 1 : 0;
  HAS_TREES[b.id] = (b.treeKind !== 'none' && b.treeDensity > 0) ? 1 : 0;
}

export function biomeDef(id) { return BIOMES[id] || BIOMES[0]; }
export function biomeByName(name) { return BY_NAME.get(name) ?? 0; }
export function grassColor(id) { return GRASS_ARR[id] || GRASS_ARR[0]; }
export function foliageColor(id) { return FOLIAGE_ARR[id] || FOLIAGE_ARR[0]; }
export function waterColor(id) { return WATER_ARR[id] || WATER_ARR[0]; }
export function biomeHeight(id) { return HEIGHT_ARR[id] || HEIGHT_ARR[0]; }
export function isOcean(id) { return IS_OCEAN[id] === 1; }
export function isRiver(id) { return IS_RIVER[id] === 1; }
export function isSnowy(id) { return IS_SNOWY[id] === 1; }
export function hasTrees(id) { return HAS_TREES[id] === 1; }

/* ------------------------------------------------------------------ *
 * The climate fields
 *
 * All fbm over gradient noise, all at wavelengths measured in hundreds of
 * blocks. The frequencies are the whole art direction: at 1/900 a continent is
 * a couple of thousand blocks across, which is far enough that the coast is a
 * landmark rather than a fence, and the 1/190 variant field is the finest
 * thing that gets a vote — nothing here can produce a feature small enough to
 * read as noise.
 * ------------------------------------------------------------------ */

const CONT_SCALE  = 1 / 900;
const TEMP_SCALE  = 1 / 500;
const HUM_SCALE   = 1 / 400;
const WEIRD_SCALE = 1 / 320;
const VAR_SCALE   = 1 / 190;
const RIVER_SCALE = 1 / 600;
const WARP_SCALE  = 1 / 260;
const MUSH_SCALE  = 1 / 240;

/* Warp amplitudes, in blocks. Temperature warped by ninety blocks stops the
 * climate bands from being straight-ish stripes across the map; the river
 * field warped much harder is what makes a river meander instead of running
 * as one long smooth arc. */
const TEMP_WARP  = 90;
const HUM_WARP   = 70;
const RIVER_WARP = 90;

/* Continent thresholds, in the signed field's own units. Everything below
 * OCEAN is water; SHORE is the band of low land the sea licks at. */
const DEEP_LEVEL  = -0.30;
const OCEAN_LEVEL = -0.06;
const SHORE_LEVEL = -0.045;

const RIVER_HALF = 0.03;    /* |river| under this is water                 */
/* The river field is amplified before it is compared against RIVER_HALF. Left
 * at its natural spread, a band that narrow still swallowed seven percent of
 * the world in water twenty blocks across; steepening the field instead of
 * shrinking the threshold narrows the channel and thins the network at once,
 * and leaves the meanders exactly where they were. */
const RIVER_GAIN = 2.6;
const MOUNT_LEVEL = 0.70;   /* weirdness above this lifts a biome into rock */
const MUSH_LEVEL = 0.74;    /* the rare island poking out of the deep       */

/* Distinct, well-separated seeds per field. Deriving them by hashing rather
 * than by adding a small constant matters: fbmG offsets its own octaves by
 * 7919, so `seed + 1` and `seed + 2` would share octaves outright and the
 * temperature map would be a faint copy of the humidity map. */
function salt(seed, k) {
  return hash1((seed | 0) ^ Math.imul(k | 0, 0x9e3779b1)) | 0;
}

/*
 * Summed octaves of gradient fbm pile up in a hump around 0.5 and rarely reach
 * the ends of [0, 1], so a threshold at 0.8 would almost never fire — which is
 * why an untuned world comes out all temperate forest with no desert in it. `spread`
 * pushes the distribution outward about the midpoint and clamps. The clamping
 * is wanted, not tolerated: the flat regions at 0 and 1 are the ice caps and
 * the deep deserts, large single-climate expanses that make the map feel like
 * it has places rather than a fine mist of biomes.
 */
function spread(n, gain) {
  const v = 0.5 + (n - 0.5) * gain;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/*
 * Signed continent height, roughly -1 (abyss) to 1 (interior). The same 2.6
 * widening `spread` applies to the climate fields, written out here because
 * this one is signed and centred on zero rather than on a half.
 */
function continentAt(x, z, seed) {
  const n = fbmG(x * CONT_SCALE, z * CONT_SCALE, salt(seed, 1), 4);
  const v = (n - 0.5) * 2.6;
  return v < -1 ? -1 : v > 1 ? 1 : v;
}

/*
 * The warp vector, shared by temperature, humidity and the rivers. One pair of
 * noise samples serves all three at different amplitudes, which is both
 * cheaper and better looking than three independent warps: the climate bands
 * and the rivers bend around the same unseen structure, so a river tends to
 * run along a valley in the climate rather than across it at random.
 */
function warpX(x, z, seed) { return (gnoise2(x * WARP_SCALE, z * WARP_SCALE, salt(seed, 2)) - 0.5) * 2; }
function warpZ(x, z, seed) { return (gnoise2(x * WARP_SCALE + 71.3, z * WARP_SCALE - 12.7, salt(seed, 2)) - 0.5) * 2; }

/*
 * The river field is signed and its zero crossing is the river. A zero
 * crossing of a continuous field is a continuous curve, which is exactly the
 * property wanted: rivers cannot come out as puddles or as dashed lines, only
 * as unbroken meanders that run until they meet the sea.
 */
function riverAt(x, z, seed, wx, wz) {
  const n = fbmG((x + wx * RIVER_WARP) * RIVER_SCALE,
                 (z + wz * RIVER_WARP) * RIVER_SCALE, salt(seed, 5), 3);
  return (n - 0.5) * 2 * RIVER_GAIN;
}

/*
 * The whole climate at a point, as one object. Useful to the generator and to
 * the debug overlay; `biomeAt` does not call it, because it is on the hot path
 * and this allocates.
 */
export function climateAt(x, z, seed) {
  const wx = warpX(x, z, seed), wz = warpZ(x, z, seed);
  return {
    continent: continentAt(x, z, seed),
    temperature: spread(fbmG((x + wx * TEMP_WARP) * TEMP_SCALE,
                             (z + wz * TEMP_WARP) * TEMP_SCALE, salt(seed, 3), 3), 2.6),
    humidity: spread(fbmG((x + wz * HUM_WARP) * HUM_SCALE,
                          (z - wx * HUM_WARP) * HUM_SCALE, salt(seed, 4), 3), 2.4),
    weirdness: spread(fbmG(x * WEIRD_SCALE, z * WEIRD_SCALE, salt(seed, 6), 3), 1.9),
    variant: fbmG(x * VAR_SCALE, z * VAR_SCALE, salt(seed, 7), 2),
    river: riverAt(x, z, seed, wx, wz),
  };
}

/* ------------------------------------------------------------------ *
 * The climate table
 *
 * Temperature down, humidity across. This is where the map gets its character,
 * and it is written as plain nested ifs rather than a lookup grid because the
 * interesting cases — badlands only in the driest heat, swamp only where the
 * land is low, the two rare variants — are conditions, not cells.
 * ------------------------------------------------------------------ */

function climateBiome(t, h, v, weird) {
  if (t < 0.18) {
    /* Frozen. Trees only where there is moisture to grow them. */
    return h > 0.52 ? B.SNOWY_TAIGA : B.SNOWY_PLAINS;
  }
  if (t < 0.36) {
    if (h < 0.24) return B.SNOWY_PLAINS;
    if (h > 0.74) return B.SNOWY_TAIGA;
    return B.TAIGA;
  }
  if (t < 0.62) {
    if (h < 0.26) return v > 0.62 ? B.SUNFLOWER_PLAINS : B.PLAINS;
    if (h < 0.44) return B.PLAINS;
    if (h < 0.64) return v > 0.56 ? B.BIRCH_FOREST : B.FOREST;
    if (h < 0.80) return B.FOREST;
    return B.DARK_FOREST;
  }
  if (t < 0.82) {
    if (h < 0.20) return B.DESERT;
    if (h < 0.40) return B.SAVANNA;
    if (h < 0.60) return v > 0.62 ? B.SUNFLOWER_PLAINS : B.PLAINS;
    if (h < 0.78) return B.FOREST;
    return B.JUNGLE;
  }
  /* Hot. Badlands are the rare case, so they need two conditions to agree —
   * bone-dry heat and a weirdness peak — or the map fills with red sand. */
  if (h < 0.22) return (weird > 0.50 && v > 0.50) ? B.BADLANDS : B.DESERT;
  if (h < 0.40) return v > 0.64 ? B.BADLANDS : B.DESERT;
  if (h < 0.58) return B.SAVANNA;
  return B.JUNGLE;
}

/* ------------------------------------------------------------------ *
 * biomeAt
 * ------------------------------------------------------------------ */

/*
 * The decision, in the order that matters:
 *
 *   1. Water first. Below the ocean threshold nothing else can be true, except
 *      the rare mushroom island out in the deep.
 *   2. Shore. Land the sea reaches: sand where it is gentle, stone where the
 *      ground behind it is steep.
 *   3. Rivers. They cut everything inland, mountains included — a river
 *      through high ground is a gorge, and that is a feature.
 *   4. Mountains, from the weirdness field, replacing whatever flat biome the
 *      climate would otherwise have put there.
 *   5. Everything else, from temperature and humidity.
 *
 * Every branch is a comparison against a smooth field, so the result is stable
 * across chunk borders and its regions are contiguous by construction.
 */
export function biomeAt(x, z, seed) {
  const s = seed | 0;
  const c = continentAt(x, z, s);

  if (c < OCEAN_LEVEL) {
    if (c < DEEP_LEVEL) {
      /* Mushroom fields exist only here, ringed by water too deep to wade:
       * an island noise peak sitting in the middle of the abyss. */
      const m = fbmG(x * MUSH_SCALE, z * MUSH_SCALE, salt(s, 8), 3);
      if (m > MUSH_LEVEL) return B.MUSHROOM_FIELDS;
      return B.DEEP_OCEAN;
    }
    return B.OCEAN;
  }

  const wx = warpX(x, z, s), wz = warpZ(x, z, s);
  const t = spread(fbmG((x + wx * TEMP_WARP) * TEMP_SCALE,
                        (z + wz * TEMP_WARP) * TEMP_SCALE, salt(s, 3), 3), 2.6);
  const weird = spread(fbmG(x * WEIRD_SCALE, z * WEIRD_SCALE, salt(s, 6), 3), 1.9);

  if (c < SHORE_LEVEL) {
    /* A cold or a cliff-backed coast is shingle, not holiday sand. */
    return (weird > 0.60 || t < 0.22) ? B.STONY_SHORE : B.BEACH;
  }

  if (Math.abs(riverAt(x, z, s, wx, wz)) < RIVER_HALF) return B.RIVER;

  const h = spread(fbmG((x + wz * HUM_WARP) * HUM_SCALE,
                        (z - wx * HUM_WARP) * HUM_SCALE, salt(s, 4), 3), 2.4);

  if (weird > MOUNT_LEVEL) return t < 0.30 ? B.SNOWY_MOUNTAINS : B.MOUNTAINS;

  /* Swamps want three things at once: warmth, standing wet, and ground barely
   * above the waterline. That last condition is what keeps them on the coastal
   * flats instead of appearing halfway up a hill. */
  if (t > 0.42 && t < 0.86 && h > 0.74 && c < 0.16 && weird < 0.44) return B.SWAMP;

  const v = fbmG(x * VAR_SCALE, z * VAR_SCALE, salt(s, 7), 2);
  return climateBiome(t, h, v, weird);
}
