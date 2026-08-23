/*
 * blocks.js — the block registry.
 *
 * The centre of the program. Terrain generation writes ids from here, the
 * mesher asks it which faces to emit and which texture goes on them, lighting
 * asks it what a block costs to pass through, physics asks it what collides,
 * and the inventory asks it what a broken block leaves behind.
 *
 * It is a table, not a class hierarchy. Every block is one row of plain data
 * with the same shape, filled in from `DEFAULTS` for anything a row does not
 * say, which means adding a block is adding a line and nothing else.
 *
 * Texture names here are strings. This module never imports the renderer —
 * `render/textures.js` owns what a `grass_top` actually looks like, and the
 * mesher resolves the name to an array-texture layer once, at load.
 */

/* ------------------------------------------------------------------ *
 * Row defaults
 * ------------------------------------------------------------------ */

const DEFAULTS = {
  render: 'cube',
  solid: true,
  opaque: true,
  opacity: 15,
  light: 0,
  hardness: 1,
  tool: 'none',
  tier: 0,
  tint: 'none',
  drop: null,          /* null: drops itself. '': drops nothing. */
  dropCount: [1, 1],
  gravity: false,
  flammable: false,
  wave: 0,
  sound: 'stone',
  fuel: 0,
};

/*
 * A row's `tex` may be
 *   'name'                       — the same texture on all six faces
 *   [top, side, bottom]          — the common three-way split
 *   { top, bottom, side, ... }   — anything finer
 */
function faces(tex) {
  if (typeof tex === 'string') return { top: tex, bottom: tex, side: tex };
  if (Array.isArray(tex)) return { top: tex[0], bottom: tex[2] ?? tex[0], side: tex[1] };
  return { top: tex.top, bottom: tex.bottom ?? tex.top, side: tex.side ?? tex.top, ...tex };
}

/* The six directions, in the order the mesher and the shaders both assume. */
export const FACE_NAMES = ['east', 'west', 'top', 'bottom', 'south', 'north'];
export const FACE_KEYS = ['side', 'side', 'top', 'bottom', 'side', 'side'];

/* ------------------------------------------------------------------ *
 * The table
 * ------------------------------------------------------------------ */

/* Shorthands, because these five words would otherwise be most of the file. */
const T = { opaque: false, opacity: 1 };                       /* see-through */
const CROSS = { render: 'cross', solid: false, opaque: false, opacity: 1, hardness: 0, sound: 'grass', flammable: true, wave: 2 };
const P = (h, t, tier) => ({ hardness: h, tool: t, tier: tier || 0 });

const TABLE = [
  { name: 'air', he: 'אוויר', render: 'none', solid: false, opaque: false, opacity: 0, hardness: 0, tex: 'air' },

  /* --- stone family ------------------------------------------------ */
  { name: 'stone', he: 'אבן', tex: 'stone', drop: 'cobblestone', ...P(1.5, 'pickaxe', 1) },
  { name: 'granite', he: 'גרניט', tex: 'granite', ...P(1.5, 'pickaxe', 1) },
  { name: 'diorite', he: 'דיוריט', tex: 'diorite', ...P(1.5, 'pickaxe', 1) },
  { name: 'andesite', he: 'אנדזיט', tex: 'andesite', ...P(1.5, 'pickaxe', 1) },
  { name: 'cobblestone', he: 'אבן מרוצפת', tex: 'cobblestone', ...P(2, 'pickaxe', 1) },
  { name: 'mossy_cobblestone', he: 'אבן מרוצפת טחובה', tex: 'mossy_cobblestone', ...P(2, 'pickaxe', 1) },
  { name: 'stone_bricks', he: 'לבני אבן', tex: 'stone_bricks', ...P(1.5, 'pickaxe', 1) },
  { name: 'cracked_stone_bricks', he: 'לבני אבן סדוקות', tex: 'cracked_stone_bricks', ...P(1.5, 'pickaxe', 1) },
  { name: 'mossy_stone_bricks', he: 'לבני אבן טחובות', tex: 'mossy_stone_bricks', ...P(1.5, 'pickaxe', 1) },
  { name: 'chiseled_stone_bricks', he: 'לבני אבן מגולפות', tex: 'chiseled_stone_bricks', ...P(1.5, 'pickaxe', 1) },

  /* --- ground ------------------------------------------------------ */
  { name: 'dirt', he: 'עפר', tex: 'dirt', sound: 'gravel', ...P(0.5, 'shovel') },
  { name: 'coarse_dirt', he: 'עפר גס', tex: 'coarse_dirt', sound: 'gravel', ...P(0.5, 'shovel') },
  { name: 'grass_block', he: 'בלוק דשא', tex: ['grass_top', 'grass_side', 'dirt'], tint: 'grass', drop: 'dirt', sound: 'grass', ...P(0.6, 'shovel') },
  { name: 'podzol', he: 'פודזול', tex: ['podzol_top', 'podzol_side', 'dirt'], drop: 'dirt', sound: 'grass', ...P(0.5, 'shovel') },
  { name: 'mycelium', he: 'מיצליום', tex: ['mycelium_top', 'mycelium_side', 'dirt'], drop: 'dirt', sound: 'grass', ...P(0.6, 'shovel') },
  { name: 'farmland', he: 'אדמה חרושה', tex: ['farmland', 'dirt', 'dirt'], drop: 'dirt', sound: 'gravel', ...P(0.6, 'shovel') },
  { name: 'sand', he: 'חול', tex: 'sand', gravity: true, sound: 'sand', ...P(0.5, 'shovel') },
  { name: 'red_sand', he: 'חול אדום', tex: 'red_sand', gravity: true, sound: 'sand', ...P(0.5, 'shovel') },
  { name: 'sandstone', he: 'אבן חול', tex: ['sandstone_top', 'sandstone_side', 'sandstone_bottom'], ...P(0.8, 'pickaxe', 1) },
  { name: 'red_sandstone', he: 'אבן חול אדומה', tex: ['red_sandstone_top', 'red_sandstone_side', 'red_sandstone_bottom'], ...P(0.8, 'pickaxe', 1) },
  { name: 'gravel', he: 'חצץ', tex: 'gravel', gravity: true, sound: 'gravel', ...P(0.6, 'shovel') },
  { name: 'clay', he: 'חימר', tex: 'clay', sound: 'gravel', ...P(0.6, 'shovel') },
  { name: 'terracotta', he: 'טרקוטה', tex: 'terracotta', ...P(1.25, 'pickaxe', 1) },
  { name: 'bedrock', he: 'סלע יסוד', tex: 'bedrock', hardness: -1, drop: '' },

  /* --- fluids ------------------------------------------------------ */
  { name: 'water', he: 'מים', tex: 'water', render: 'liquid', solid: false, opaque: false, opacity: 2, hardness: -1, tint: 'water', drop: '', sound: 'liquid' },
  { name: 'lava', he: 'לבה', tex: 'lava', render: 'liquid', solid: false, opaque: false, opacity: 1, light: 15, hardness: -1, drop: '', sound: 'liquid' },

  /* --- wood -------------------------------------------------------- */
  { name: 'oak_log', he: 'גזע אלון', tex: ['oak_log_top', 'oak_log', 'oak_log_top'], sound: 'wood', flammable: true, fuel: 15, ...P(2, 'axe') },
  { name: 'birch_log', he: 'גזע ליבנה', tex: ['birch_log_top', 'birch_log', 'birch_log_top'], sound: 'wood', flammable: true, fuel: 15, ...P(2, 'axe') },
  { name: 'spruce_log', he: 'גזע אשוח', tex: ['spruce_log_top', 'spruce_log', 'spruce_log_top'], sound: 'wood', flammable: true, fuel: 15, ...P(2, 'axe') },
  { name: 'jungle_log', he: 'גזע ג׳ונגל', tex: ['jungle_log_top', 'jungle_log', 'jungle_log_top'], sound: 'wood', flammable: true, fuel: 15, ...P(2, 'axe') },
  { name: 'acacia_log', he: 'גזע שיטה', tex: ['acacia_log_top', 'acacia_log', 'acacia_log_top'], sound: 'wood', flammable: true, fuel: 15, ...P(2, 'axe') },
  { name: 'dark_oak_log', he: 'גזע אלון כהה', tex: ['dark_oak_log_top', 'dark_oak_log', 'dark_oak_log_top'], sound: 'wood', flammable: true, fuel: 15, ...P(2, 'axe') },

  { name: 'oak_leaves', he: 'עלוות אלון', tex: 'oak_leaves', ...T, tint: 'foliage', drop: '', sound: 'grass', flammable: true, wave: 1, ...P(0.2, 'shears') },
  { name: 'birch_leaves', he: 'עלוות ליבנה', tex: 'birch_leaves', ...T, tint: 'foliage', drop: '', sound: 'grass', flammable: true, wave: 1, ...P(0.2, 'shears') },
  { name: 'spruce_leaves', he: 'עלוות אשוח', tex: 'spruce_leaves', ...T, tint: 'foliage', drop: '', sound: 'grass', flammable: true, wave: 1, ...P(0.2, 'shears') },
  { name: 'jungle_leaves', he: 'עלוות ג׳ונגל', tex: 'jungle_leaves', ...T, tint: 'foliage', drop: '', sound: 'grass', flammable: true, wave: 1, ...P(0.2, 'shears') },
  { name: 'acacia_leaves', he: 'עלוות שיטה', tex: 'acacia_leaves', ...T, tint: 'foliage', drop: '', sound: 'grass', flammable: true, wave: 1, ...P(0.2, 'shears') },
  { name: 'dark_oak_leaves', he: 'עלוות אלון כהה', tex: 'dark_oak_leaves', ...T, tint: 'foliage', drop: '', sound: 'grass', flammable: true, wave: 1, ...P(0.2, 'shears') },

  { name: 'oak_planks', he: 'קרשי אלון', tex: 'oak_planks', sound: 'wood', flammable: true, fuel: 15, ...P(2, 'axe') },
  { name: 'birch_planks', he: 'קרשי ליבנה', tex: 'birch_planks', sound: 'wood', flammable: true, fuel: 15, ...P(2, 'axe') },
  { name: 'spruce_planks', he: 'קרשי אשוח', tex: 'spruce_planks', sound: 'wood', flammable: true, fuel: 15, ...P(2, 'axe') },
  { name: 'jungle_planks', he: 'קרשי ג׳ונגל', tex: 'jungle_planks', sound: 'wood', flammable: true, fuel: 15, ...P(2, 'axe') },
  { name: 'acacia_planks', he: 'קרשי שיטה', tex: 'acacia_planks', sound: 'wood', flammable: true, fuel: 15, ...P(2, 'axe') },
  { name: 'dark_oak_planks', he: 'קרשי אלון כהה', tex: 'dark_oak_planks', sound: 'wood', flammable: true, fuel: 15, ...P(2, 'axe') },

  /* --- built ------------------------------------------------------- */
  { name: 'glass', he: 'זכוכית', tex: 'glass', ...T, drop: '', sound: 'glass', ...P(0.3, 'none') },
  { name: 'glowstone', he: 'אבן זוהרת', tex: 'glowstone', light: 15, sound: 'glass', ...P(0.3, 'none') },
  { name: 'sea_lantern', he: 'פנס ים', tex: 'sea_lantern', light: 15, sound: 'glass', ...P(0.3, 'none') },
  { name: 'torch', he: 'לפיד', tex: 'torch', render: 'torch', solid: false, opaque: false, opacity: 0, light: 14, hardness: 0, sound: 'wood', flammable: true },
  { name: 'crafting_table', he: 'שולחן יצירה', tex: { top: 'crafting_table_top', bottom: 'oak_planks', side: 'crafting_table_side', north: 'crafting_table_front', south: 'crafting_table_front' }, sound: 'wood', flammable: true, fuel: 15, ...P(2.5, 'axe') },
  { name: 'furnace', he: 'כבשן', tex: { top: 'furnace_top', bottom: 'furnace_top', side: 'furnace_side', north: 'furnace_front' }, ...P(3.5, 'pickaxe', 1) },
  { name: 'chest', he: 'תיבה', tex: { top: 'chest_top', bottom: 'chest_top', side: 'chest_side', north: 'chest_front' }, sound: 'wood', flammable: true, fuel: 15, ...P(2.5, 'axe') },
  { name: 'bookshelf', he: 'כוננית ספרים', tex: ['oak_planks', 'bookshelf', 'oak_planks'], sound: 'wood', flammable: true, fuel: 15, ...P(1.5, 'axe') },

  /* --- ores -------------------------------------------------------- */
  { name: 'coal_ore', he: 'עפרת פחם', tex: 'coal_ore', drop: 'coal', ...P(3, 'pickaxe', 1) },
  { name: 'iron_ore', he: 'עפרת ברזל', tex: 'iron_ore', ...P(3, 'pickaxe', 2) },
  { name: 'copper_ore', he: 'עפרת נחושת', tex: 'copper_ore', ...P(3, 'pickaxe', 2) },
  { name: 'gold_ore', he: 'עפרת זהב', tex: 'gold_ore', ...P(3, 'pickaxe', 3) },
  { name: 'redstone_ore', he: 'עפרת רדסטון', tex: 'redstone_ore', light: 7, drop: 'redstone', dropCount: [4, 5], ...P(3, 'pickaxe', 3) },
  { name: 'lapis_ore', he: 'עפרת לג׳ורד', tex: 'lapis_ore', drop: 'lapis_lazuli', dropCount: [4, 8], ...P(3, 'pickaxe', 2) },
  { name: 'diamond_ore', he: 'עפרת יהלום', tex: 'diamond_ore', drop: 'diamond', ...P(3, 'pickaxe', 3) },
  { name: 'emerald_ore', he: 'עפרת אזמרגד', tex: 'emerald_ore', drop: 'emerald', ...P(3, 'pickaxe', 3) },

  { name: 'coal_block', he: 'בלוק פחם', tex: 'coal_block', fuel: 800, ...P(5, 'pickaxe', 1) },
  { name: 'iron_block', he: 'בלוק ברזל', tex: 'iron_block', ...P(5, 'pickaxe', 2) },
  { name: 'gold_block', he: 'בלוק זהב', tex: 'gold_block', ...P(3, 'pickaxe', 3) },
  { name: 'diamond_block', he: 'בלוק יהלום', tex: 'diamond_block', ...P(5, 'pickaxe', 3) },
  { name: 'emerald_block', he: 'בלוק אזמרגד', tex: 'emerald_block', ...P(5, 'pickaxe', 3) },
  { name: 'lapis_block', he: 'בלוק לג׳ורד', tex: 'lapis_block', ...P(3, 'pickaxe', 2) },
  { name: 'redstone_block', he: 'בלוק רדסטון', tex: 'redstone_block', ...P(5, 'pickaxe', 2) },
  { name: 'obsidian', he: 'אובסידיאן', tex: 'obsidian', ...P(50, 'pickaxe', 4) },

  /* --- cold -------------------------------------------------------- */
  { name: 'snow_block', he: 'בלוק שלג', tex: 'snow', sound: 'snow', ...P(0.2, 'shovel') },
  { name: 'snow_layer', he: 'שכבת שלג', tex: 'snow', render: 'layer', solid: false, opaque: false, opacity: 1, sound: 'snow', drop: '', ...P(0.1, 'shovel') },
  { name: 'ice', he: 'קרח', tex: 'ice', ...T, drop: '', sound: 'glass', ...P(0.5, 'pickaxe') },
  { name: 'packed_ice', he: 'קרח דחוס', tex: 'packed_ice', drop: '', sound: 'glass', ...P(0.5, 'pickaxe') },

  /* --- growing ----------------------------------------------------- */
  { name: 'cactus', he: 'קקטוס', tex: ['cactus_top', 'cactus_side', 'cactus_bottom'], render: 'cactus', opaque: false, opacity: 1, sound: 'cloth', ...P(0.4, 'none') },
  { name: 'pumpkin', he: 'דלעת', tex: ['pumpkin_top', 'pumpkin_side', 'pumpkin_top'], sound: 'wood', ...P(1, 'axe') },
  { name: 'carved_pumpkin', he: 'דלעת מגולפת', tex: { top: 'pumpkin_top', bottom: 'pumpkin_top', side: 'pumpkin_side', north: 'pumpkin_face' }, sound: 'wood', ...P(1, 'axe') },
  { name: 'jack_o_lantern', he: 'פנס דלעת', tex: { top: 'pumpkin_top', bottom: 'pumpkin_top', side: 'pumpkin_side', north: 'pumpkin_face_lit' }, light: 15, sound: 'wood', ...P(1, 'axe') },
  { name: 'melon', he: 'אבטיח', tex: ['melon_top', 'melon_side', 'melon_top'], drop: 'melon_slice', dropCount: [3, 7], sound: 'wood', ...P(1, 'axe') },
  { name: 'hay_block', he: 'חבילת חציר', tex: ['hay_top', 'hay_side', 'hay_top'], sound: 'grass', flammable: true, ...P(0.5, 'hoe') },
  { name: 'bricks', he: 'לבנים', tex: 'bricks', ...P(2, 'pickaxe', 1) },
  { name: 'tnt', he: 'חומר נפץ', tex: ['tnt_top', 'tnt_side', 'tnt_bottom'], hardness: 0, sound: 'grass' },
  { name: 'sponge', he: 'ספוג', tex: 'sponge', sound: 'grass', ...P(0.6, 'hoe') },

  /* --- wool, in the dye order ------------------------------------- */
  { name: 'white_wool', he: 'צמר לבן', tex: 'white_wool', sound: 'cloth', flammable: true, ...P(0.8, 'shears') },
  { name: 'orange_wool', he: 'צמר כתום', tex: 'orange_wool', sound: 'cloth', flammable: true, ...P(0.8, 'shears') },
  { name: 'magenta_wool', he: 'צמר מג׳נטה', tex: 'magenta_wool', sound: 'cloth', flammable: true, ...P(0.8, 'shears') },
  { name: 'light_blue_wool', he: 'צמר תכלת', tex: 'light_blue_wool', sound: 'cloth', flammable: true, ...P(0.8, 'shears') },
  { name: 'yellow_wool', he: 'צמר צהוב', tex: 'yellow_wool', sound: 'cloth', flammable: true, ...P(0.8, 'shears') },
  { name: 'lime_wool', he: 'צמר ליים', tex: 'lime_wool', sound: 'cloth', flammable: true, ...P(0.8, 'shears') },
  { name: 'pink_wool', he: 'צמר ורוד', tex: 'pink_wool', sound: 'cloth', flammable: true, ...P(0.8, 'shears') },
  { name: 'gray_wool', he: 'צמר אפור', tex: 'gray_wool', sound: 'cloth', flammable: true, ...P(0.8, 'shears') },
  { name: 'light_gray_wool', he: 'צמר אפור בהיר', tex: 'light_gray_wool', sound: 'cloth', flammable: true, ...P(0.8, 'shears') },
  { name: 'cyan_wool', he: 'צמר טורקיז', tex: 'cyan_wool', sound: 'cloth', flammable: true, ...P(0.8, 'shears') },
  { name: 'purple_wool', he: 'צמר סגול', tex: 'purple_wool', sound: 'cloth', flammable: true, ...P(0.8, 'shears') },
  { name: 'blue_wool', he: 'צמר כחול', tex: 'blue_wool', sound: 'cloth', flammable: true, ...P(0.8, 'shears') },
  { name: 'brown_wool', he: 'צמר חום', tex: 'brown_wool', sound: 'cloth', flammable: true, ...P(0.8, 'shears') },
  { name: 'green_wool', he: 'צמר ירוק', tex: 'green_wool', sound: 'cloth', flammable: true, ...P(0.8, 'shears') },
  { name: 'red_wool', he: 'צמר אדום', tex: 'red_wool', sound: 'cloth', flammable: true, ...P(0.8, 'shears') },
  { name: 'black_wool', he: 'צמר שחור', tex: 'black_wool', sound: 'cloth', flammable: true, ...P(0.8, 'shears') },

  /* --- plants ------------------------------------------------------ */
  { name: 'grass', he: 'עשב', tex: 'grass_plant', ...CROSS, tint: 'grass', drop: '' },
  { name: 'tall_fern', he: 'שרך', tex: 'fern', ...CROSS, tint: 'foliage', drop: '' },
  { name: 'dead_bush', he: 'שיח יבש', tex: 'dead_bush', ...CROSS, drop: '' },
  { name: 'dandelion', he: 'שן הארי', tex: 'dandelion', ...CROSS },
  { name: 'poppy', he: 'פרג', tex: 'poppy', ...CROSS },
  { name: 'blue_orchid', he: 'סחלב כחול', tex: 'blue_orchid', ...CROSS },
  { name: 'allium', he: 'שום פורח', tex: 'allium', ...CROSS },
  { name: 'azure_bluet', he: 'תכלת קטן', tex: 'azure_bluet', ...CROSS },
  { name: 'red_tulip', he: 'צבעוני אדום', tex: 'red_tulip', ...CROSS },
  { name: 'oxeye_daisy', he: 'חרצית', tex: 'oxeye_daisy', ...CROSS },
  { name: 'cornflower', he: 'דרדר כחול', tex: 'cornflower', ...CROSS },
  { name: 'lily_of_the_valley', he: 'שושנת העמקים', tex: 'lily_of_the_valley', ...CROSS },
  { name: 'sugar_cane', he: 'קנה סוכר', tex: 'sugar_cane', ...CROSS, tint: 'foliage', drop: null, wave: 1 },
  { name: 'red_mushroom', he: 'פטריה אדומה', tex: 'red_mushroom', ...CROSS, wave: 0, flammable: false },
  { name: 'brown_mushroom', he: 'פטריה חומה', tex: 'brown_mushroom', ...CROSS, wave: 0, flammable: false, light: 1 },
];

/* ------------------------------------------------------------------ *
 * Materialise
 * ------------------------------------------------------------------ */

export const BLOCKS = TABLE.map((row, id) => {
  const def = { ...DEFAULTS, ...row, id, tex: faces(row.tex) };
  /* A block that is not opaque cannot also claim full light absorption; the
   * two are the same property said twice and disagreeing lets light leak. */
  if (!def.opaque && def.opacity >= 15) def.opacity = 1;
  return def;
});

export const BLOCK_COUNT = BLOCKS.length;

/* NAME -> id, so callers say BLOCK.GRASS_BLOCK and never a magic number. */
export const BLOCK = Object.freeze(Object.fromEntries(
  BLOCKS.map((b) => [b.name.toUpperCase(), b.id]),
));

const BY_NAME = new Map(BLOCKS.map((b) => [b.name, b.id]));

/* ------------------------------------------------------------------ *
 * Lookups
 *
 * These are called millions of times a second by the mesher, so they are flat
 * array reads into typed arrays rather than property lookups on objects.
 * ------------------------------------------------------------------ */

const SOLID = new Uint8Array(BLOCK_COUNT);
const OPAQUE = new Uint8Array(BLOCK_COUNT);
const LIQUID = new Uint8Array(BLOCK_COUNT);
const REPLACE = new Uint8Array(BLOCK_COUNT);
const LIGHT = new Uint8Array(BLOCK_COUNT);
const OPACITY = new Uint8Array(BLOCK_COUNT);

for (const b of BLOCKS) {
  SOLID[b.id] = b.solid ? 1 : 0;
  OPAQUE[b.id] = b.opaque ? 1 : 0;
  LIQUID[b.id] = b.render === 'liquid' ? 1 : 0;
  LIGHT[b.id] = b.light;
  OPACITY[b.id] = Math.max(1, b.opacity);
  REPLACE[b.id] = (b.id === 0 || b.render === 'liquid' || b.render === 'cross' || b.render === 'layer') ? 1 : 0;
}
OPACITY[0] = 0;

export function blockDef(id) { return BLOCKS[id] || BLOCKS[0]; }
export function isSolid(id) { return SOLID[id] === 1; }
export function isOpaque(id) { return OPAQUE[id] === 1; }
export function isLiquid(id) { return LIQUID[id] === 1; }
export function isReplaceable(id) { return REPLACE[id] === 1; }
export function lightOf(id) { return LIGHT[id]; }
export function opacityOf(id) { return OPACITY[id]; }
export function byName(name) { return BY_NAME.get(name) ?? 0; }

/* Which texture goes on face `f` of block `id`, by the FACE_NAMES order. */
export function faceTexture(id, f) {
  const t = BLOCKS[id].tex;
  return t[FACE_NAMES[f]] || t[FACE_KEYS[f]] || t.side;
}

/* Every texture name any block mentions — what the atlas has to contain. */
export function allTextureNames() {
  const set = new Set();
  for (const b of BLOCKS) for (const k of Object.keys(b.tex)) set.add(b.tex[k]);
  set.delete('air');
  return [...set];
}
