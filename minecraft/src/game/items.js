/*
 * items.js — what a block becomes once it is in your hand.
 *
 * Blocks and items are two different things that happen to share names. A
 * block is a cell in the world with a hardness and six faces; an item is a
 * stack in a slot with a count and possibly some damage on it. Most blocks
 * have an item, a few (water, lava, fire) do not, and plenty of items
 * (ingots, tools, food) are not blocks at all. Keeping the two id spaces
 * separate and crossing between them through two lookup tables is the whole
 * design — the alternative, one shared numbering, goes wrong the first time
 * something is an item but not a block.
 *
 * The mining maths at the bottom is Minecraft's, constant for constant. It is
 * the difference between a pickaxe that feels right and one that does not, and
 * there is no way to arrive at those numbers except by copying them.
 */

import { BLOCKS, BLOCK, blockDef } from '../world/blocks.js';

export const TOOL_TIERS = ['none', 'wood', 'stone', 'iron', 'gold', 'diamond'];

/* Minecraft's tier speeds. Gold is the fast, fragile one, which is the joke. */
const TIER_SPEED = { none: 1, wood: 2, stone: 4, iron: 6, gold: 12, diamond: 8 };
const TIER_LEVEL = { none: 0, wood: 1, stone: 2, iron: 3, gold: 1, diamond: 4 };
const TIER_DURA = { wood: 59, stone: 131, iron: 250, gold: 32, diamond: 1561 };
const TIER_DAMAGE = { wood: 1, stone: 2, iron: 3, gold: 1, diamond: 4 };
const TIER_MAT = {
  wood: 'oak_planks', stone: 'cobblestone', iron: 'iron_ingot',
  gold: 'gold_ingot', diamond: 'diamond',
};

const TOOLS = ['pickaxe', 'axe', 'shovel', 'hoe', 'sword'];
const TOOL_HE = {
  pickaxe: 'מכוש', axe: 'גרזן', shovel: 'את', hoe: 'מעדר', sword: 'חרב',
};
const TIER_HE = {
  wood: 'עץ', stone: 'אבן', iron: 'ברזל', gold: 'זהב', diamond: 'יהלום',
};

const DEFAULTS = {
  stack: 64,
  block: 0,
  tool: null,
  tier: 0,
  durability: 0,
  damage: 1,
  food: null,
  fuel: 0,
  icon: null,
};

const rows = [];
const add = (row) => { rows.push(row); return rows.length - 1; };

/* Slot 0 is "nothing", so a falsy id and an empty slot are the same test. */
add({ name: 'air', he: '', stack: 0, icon: { kind: 'none' } });

/* ------------------------------------------------------------------ *
 * One item per placeable block
 * ------------------------------------------------------------------ */

const ITEM_OF_BLOCK = new Uint16Array(BLOCKS.length);

for (const b of BLOCKS) {
  if (b.id === 0) continue;
  if (b.render === 'liquid') continue;          /* buckets carry these instead */
  const id = add({
    name: b.name,
    he: b.he,
    block: b.id,
    fuel: b.fuel,
    icon: { kind: 'block', block: b.id },
  });
  ITEM_OF_BLOCK[b.id] = id;
}

/* ------------------------------------------------------------------ *
 * Materials, food and the rest
 * ------------------------------------------------------------------ */

const MATERIALS = [
  ['coal', 'פחם', { fuel: 80 }],
  ['charcoal', 'פחם עץ', { fuel: 80 }],
  ['raw_iron', 'ברזל גולמי', {}],
  ['iron_ingot', 'מטיל ברזל', {}],
  ['raw_copper', 'נחושת גולמית', {}],
  ['copper_ingot', 'מטיל נחושת', {}],
  ['raw_gold', 'זהב גולמי', {}],
  ['gold_ingot', 'מטיל זהב', {}],
  ['diamond', 'יהלום', {}],
  ['emerald', 'אזמרגד', {}],
  ['lapis_lazuli', 'לג׳ורד', {}],
  ['redstone', 'רדסטון', {}],
  ['stick', 'מקל', { fuel: 5 }],
  ['bowl', 'קערה', { fuel: 5 }],
  ['wheat', 'חיטה', {}],
  ['wheat_seeds', 'זרעי חיטה', {}],
  ['pumpkin_seeds', 'זרעי דלעת', {}],
  ['sugar', 'סוכר', {}],
  ['paper', 'נייר', {}],
  ['book', 'ספר', {}],
  ['flint', 'צור', {}],
  ['clay_ball', 'כדור חימר', {}],
  ['brick', 'לבנה', {}],
  ['string', 'חוט', {}],
  ['feather', 'נוצה', {}],
  ['gunpowder', 'אבק שריפה', {}],
  ['bone', 'עצם', {}],
  ['bone_meal', 'קמח עצמות', {}],
  ['leather', 'עור', {}],
  ['arrow', 'חץ', {}],
  ['egg', 'ביצה', { stack: 16 }],
];
for (const [name, he, extra] of MATERIALS) add({ name, he, icon: { kind: 'sprite', sprite: name }, ...extra });

const FOODS = [
  ['apple', 'תפוח', 4, 2.4],
  ['golden_apple', 'תפוח זהב', 4, 9.6],
  ['bread', 'לחם', 5, 6],
  ['melon_slice', 'פלח אבטיח', 2, 1.2],
  ['raw_porkchop', 'בשר חזיר נא', 3, 1.8],
  ['cooked_porkchop', 'בשר חזיר צלוי', 8, 12.8],
  ['raw_beef', 'בשר בקר נא', 3, 1.8],
  ['cooked_beef', 'סטייק', 8, 12.8],
  ['raw_chicken', 'עוף נא', 2, 1.2],
  ['cooked_chicken', 'עוף צלוי', 6, 7.2],
  ['raw_mutton', 'כבש נא', 2, 1.2],
  ['cooked_mutton', 'כבש צלוי', 6, 9.6],
  ['rotten_flesh', 'בשר רקוב', 4, 0.8],
];
for (const [name, he, hunger, sat] of FOODS) {
  add({
    name, he, stack: 64, food: { hunger, saturation: sat },
    saturation: sat,
    alwaysEdible: name === 'golden_apple',
    icon: { kind: 'sprite', sprite: name },
  });
}

const BUCKETS = [
  ['bucket', 'דלי', 16],
  ['water_bucket', 'דלי מים', 1],
  ['lava_bucket', 'דלי לבה', 1],
  ['milk_bucket', 'דלי חלב', 1],
];
for (const [name, he, stack] of BUCKETS) {
  add({ name, he, stack, fuel: name === 'lava_bucket' ? 1000 : 0, icon: { kind: 'sprite', sprite: name } });
}

/* Tools: five materials times five shapes, plus the odd ones out. */
for (const tier of ['wood', 'stone', 'iron', 'gold', 'diamond']) {
  for (const tool of TOOLS) {
    add({
      name: `${tier}_${tool}`,
      he: `${TOOL_HE[tool]} ${TIER_HE[tier]}`,
      stack: 1,
      tool,
      tier: TIER_LEVEL[tier],
      tierName: tier,
      durability: TIER_DURA[tier],
      damage: tool === 'sword' ? TIER_DAMAGE[tier] + 3 : tool === 'axe' ? TIER_DAMAGE[tier] + 2 : TIER_DAMAGE[tier],
      fuel: tier === 'wood' ? 10 : 0,
      icon: { kind: 'sprite', sprite: `${tier}_${tool}` },
    });
  }
}
add({ name: 'shears', he: 'מספריים', stack: 1, tool: 'shears', tier: 1, durability: 238, icon: { kind: 'sprite', sprite: 'shears' } });
add({ name: 'flint_and_steel', he: 'צור ופלדה', stack: 1, durability: 64, icon: { kind: 'sprite', sprite: 'flint_and_steel' } });
add({ name: 'bow', he: 'קשת', stack: 1, durability: 384, damage: 2, icon: { kind: 'sprite', sprite: 'bow' } });

/* ------------------------------------------------------------------ *
 * Materialise
 * ------------------------------------------------------------------ */

export const ITEMS = rows.map((row, id) => {
  const def = { ...DEFAULTS, ...row, id };
  if (!def.icon) def.icon = { kind: 'sprite', sprite: def.name };
  if (def.block && !def.he) def.he = blockDef(def.block).he;
  return def;
});

export const ITEM_COUNT = ITEMS.length;
export const ITEM = Object.freeze(Object.fromEntries(ITEMS.map((i) => [i.name.toUpperCase(), i.id])));
const BY_NAME = new Map(ITEMS.map((i) => [i.name, i.id]));

const BLOCK_OF_ITEM = new Uint8Array(ITEM_COUNT);
for (const i of ITEMS) BLOCK_OF_ITEM[i.id] = i.block;

export function itemDef(id) { return ITEMS[id] || ITEMS[0]; }
export function itemByName(name) { return BY_NAME.get(name) ?? 0; }
export function isBlockItem(id) { return BLOCK_OF_ITEM[id] !== 0; }
export function blockOf(id) { return BLOCK_OF_ITEM[id] || 0; }
export function itemOfBlock(blockId) { return ITEM_OF_BLOCK[blockId] || 0; }
export function maxStack(id) { return itemDef(id).stack || 64; }

/* ------------------------------------------------------------------ *
 * Mining
 *
 * Minecraft's formula, and it is worth stating because it is not obvious:
 * the speed multiplier applies only when the tool is the RIGHT KIND for the
 * block, the divisor is 1.5 when the block will actually drop and 5 when it
 * will not, and a block whose tool is 'none' is equally fast with everything.
 * That last rule is why punching dirt with a diamond pickaxe is no quicker.
 * ------------------------------------------------------------------ */

export function toolPower(itemId, blockId) {
  const b = blockDef(blockId);
  if (!b.tool || b.tool === 'none') return 1;
  const it = itemDef(itemId);
  if (!it.tool) return 1;
  if (it.tool !== b.tool) {
    /* Shears are the exception the leaf blocks exist for. */
    if (b.tool === 'shears' && it.tool === 'shears') return 15;
    return 1;
  }
  return TIER_SPEED[it.tierName || 'none'] || 1;
}

export function canHarvest(itemId, blockId) {
  const b = blockDef(blockId);
  if (b.hardness < 0) return false;
  if (!b.tier) return true;
  const it = itemDef(itemId);
  if (!it.tool || (it.tool !== b.tool && b.tool !== 'none')) return false;
  return (it.tier || 0) >= b.tier;
}

export function breakTime(itemId, blockId) {
  const b = blockDef(blockId);
  if (b.hardness < 0) return Infinity;
  if (b.hardness === 0) return 0;
  const power = toolPower(itemId, blockId);
  const factor = canHarvest(itemId, blockId) ? 1.5 : 5;
  return (b.hardness * factor) / power;
}

/* What one broken block leaves on the ground, as item ids. */
export function dropsFor(blockId, itemId) {
  const b = blockDef(blockId);
  if (b.drop === '') return [];
  if (!canHarvest(itemId, blockId) && b.tier > 0) return [];
  const name = b.drop === null ? b.name : b.drop;
  const id = BY_NAME.get(name) ?? itemOfBlock(blockId);
  if (!id) return [];
  const [lo, hi] = b.dropCount || [1, 1];
  const n = lo + Math.floor(Math.random() * (hi - lo + 1));
  return n > 0 ? [{ id, count: n }] : [];
}

export { TIER_SPEED, TIER_MAT };
