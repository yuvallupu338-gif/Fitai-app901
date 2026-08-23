/*
 * crafting.js — the recipe book, and the matcher that reads it.
 *
 * Two kinds of recipe, both written the way a person would say them. A shaped
 * one is a little picture plus a key:
 *
 *   { pattern: ['XXX', ' S ', ' S '], key: { X: 'cobblestone', S: 'stick' },
 *     result: 'stone_pickaxe' }
 *
 * and a shapeless one is just a list. The matcher's whole job is that the
 * picture may sit anywhere in the grid and may be mirrored, because nobody
 * lays a pickaxe out in the top-left corner on purpose and a recipe that only
 * works there feels broken.
 *
 * Recipes name items by string. Resolving those to ids happens once, at load,
 * so the hot path — which runs on every single change to the crafting grid —
 * compares numbers.
 */

import { itemByName, itemDef, maxStack } from './items.js';

/* ------------------------------------------------------------------ *
 * The book
 * ------------------------------------------------------------------ */

const WOODS = ['oak', 'birch', 'spruce', 'jungle', 'acacia', 'dark_oak'];
const TIERS = [
  ['wood', 'oak_planks'], ['stone', 'cobblestone'], ['iron', 'iron_ingot'],
  ['gold', 'gold_ingot'], ['diamond', 'diamond'],
];

const RAW = [];
const shaped = (pattern, key, result, count = 1) => RAW.push({ pattern, key, result, count });
const shapeless = (items, result, count = 1) => RAW.push({ shapeless: items, result, count });

/* --- wood ---------------------------------------------------------- */
for (const w of WOODS) {
  shapeless([`${w}_log`], `${w}_planks`, 4);
}
shapeless(['oak_planks', 'oak_planks'], 'stick', 4);
for (const w of WOODS.slice(1)) shapeless([`${w}_planks`, `${w}_planks`], 'stick', 4);

/* --- the first three things anyone makes ---------------------------- */
shaped(['XX', 'XX'], { X: 'oak_planks' }, 'crafting_table');
shaped(['XXX', 'X X', 'XXX'], { X: 'cobblestone' }, 'furnace');
shaped(['XXX', 'X X', 'XXX'], { X: 'oak_planks' }, 'chest');
shaped(['C', 'S'], { C: 'coal', S: 'stick' }, 'torch', 4);
shaped(['C', 'S'], { C: 'charcoal', S: 'stick' }, 'torch', 4);

/* --- tools ---------------------------------------------------------- */
for (const [tier, mat] of TIERS) {
  shaped(['XXX', ' S ', ' S '], { X: mat, S: 'stick' }, `${tier}_pickaxe`);
  shaped(['XX', 'XS', ' S'], { X: mat, S: 'stick' }, `${tier}_axe`);
  shaped(['X', 'S', 'S'], { X: mat, S: 'stick' }, `${tier}_shovel`);
  shaped(['XX', ' S', ' S'], { X: mat, S: 'stick' }, `${tier}_hoe`);
  shaped(['X', 'X', 'S'], { X: mat, S: 'stick' }, `${tier}_sword`);
}
shaped(['X ', ' X'], { X: 'iron_ingot' }, 'shears');
shaped(['X ', ' F'], { X: 'iron_ingot', F: 'flint' }, 'flint_and_steel');
shaped(['XXX', 'X X'], { X: 'iron_ingot' }, 'bucket');
shaped(['X X', 'X X', ' X '], { X: 'oak_planks' }, 'bowl', 4);
shaped([' SX', 'S X', ' SX'], { S: 'stick', X: 'string' }, 'bow');
shaped(['F', 'S', 'E'], { F: 'flint', S: 'stick', E: 'feather' }, 'arrow', 4);

/* --- blocks --------------------------------------------------------- */
shaped(['XX', 'XX'], { X: 'stone' }, 'stone_bricks', 4);
shaped(['XX', 'XX'], { X: 'sand' }, 'sandstone');
shaped(['XX', 'XX'], { X: 'red_sand' }, 'red_sandstone');
shaped(['XX', 'XX'], { X: 'brick' }, 'bricks');
shaped(['XXX', 'XXX', 'XXX'], { X: 'wheat' }, 'hay_block');
shaped(['XXX', 'XXX', 'XXX'], { X: 'snowball' }, 'snow_block');
shaped(['PPP', 'BBB', 'PPP'], { P: 'oak_planks', B: 'book' }, 'bookshelf');
shaped(['GSG', 'SGS', 'GSG'], { G: 'gunpowder', S: 'sand' }, 'tnt');
shaped(['XXX', 'XXX', 'XXX'], { X: 'ice' }, 'packed_ice');
shaped(['P', 'T'], { P: 'carved_pumpkin', T: 'torch' }, 'jack_o_lantern');

/* Nine of a thing into a block, and back again. The pair is what makes
 * storage worth anything. */
const COMPACT = [
  ['coal', 'coal_block'], ['iron_ingot', 'iron_block'], ['gold_ingot', 'gold_block'],
  ['diamond', 'diamond_block'], ['emerald', 'emerald_block'],
  ['lapis_lazuli', 'lapis_block'], ['redstone', 'redstone_block'],
];
for (const [unit, block] of COMPACT) {
  shaped(['XXX', 'XXX', 'XXX'], { X: unit }, block);
  shapeless([block], unit, 9);
}

/* --- food and sundries ---------------------------------------------- */
shaped(['XXX'], { X: 'wheat' }, 'bread');
shaped(['XXX'], { X: 'sugar_cane' }, 'paper', 3);
shapeless(['sugar_cane'], 'sugar');
shapeless(['paper', 'paper', 'paper', 'leather'], 'book');
shapeless(['bone'], 'bone_meal', 3);
shaped(['MMM', 'MMM', 'MMM'], { M: 'melon_slice' }, 'melon');
shapeless(['melon'], 'melon_slice', 9);

/* ------------------------------------------------------------------ *
 * Resolve
 * ------------------------------------------------------------------ */

function trim(rows) {
  let top = 0, bottom = rows.length - 1;
  while (top <= bottom && rows[top].trim() === '') top++;
  while (bottom >= top && rows[bottom].trim() === '') bottom--;
  const body = rows.slice(top, bottom + 1);
  if (!body.length) return { rows: [], w: 0, h: 0 };
  let left = Infinity, right = -1;
  for (const r of body) {
    for (let i = 0; i < r.length; i++) {
      if (r[i] !== ' ') { if (i < left) left = i; if (i > right) right = i; }
    }
  }
  if (right < 0) return { rows: [], w: 0, h: 0 };
  return {
    rows: body.map((r) => r.slice(left, right + 1).padEnd(right - left + 1, ' ')),
    w: right - left + 1,
    h: body.length,
  };
}

export const RECIPES = RAW.map((r) => {
  const result = itemByName(r.result);
  if (r.shapeless) {
    const ids = r.shapeless.map(itemByName).filter(Boolean).sort((a, b) => a - b);
    return { shapeless: ids, result, count: r.count, valid: !!result && ids.length === r.shapeless.length };
  }
  const t = trim(r.pattern);
  const grid = [];
  for (let y = 0; y < t.h; y++) {
    for (let x = 0; x < t.w; x++) {
      const c = t.rows[y][x];
      grid.push(c === ' ' ? 0 : itemByName(r.key[c]));
    }
  }
  return { grid, w: t.w, h: t.h, result, count: r.count, valid: !!result && !grid.some((g, i) => g === 0 && t.rows[Math.floor(i / t.w)][i % t.w] !== ' ') };
}).filter((r) => r.valid);

/* ------------------------------------------------------------------ *
 * Matching
 * ------------------------------------------------------------------ */

/* The grid, cropped to whatever the player actually put in it. */
function cropGrid(grid, size) {
  let minX = size, minY = size, maxX = -1, maxY = -1;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const s = grid[y * size + x];
      if (!s || !s.id) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return null;
  const w = maxX - minX + 1, h = maxY - minY + 1;
  const out = new Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const s = grid[(y + minY) * size + (x + minX)];
      out[y * w + x] = s && s.id ? s.id : 0;
    }
  }
  return { ids: out, w, h };
}

function matchShaped(r, c) {
  if (r.w !== c.w || r.h !== c.h) return false;
  for (let i = 0; i < r.grid.length; i++) if (r.grid[i] !== c.ids[i]) return false;
  return true;
}

function matchMirrored(r, c) {
  if (r.w !== c.w || r.h !== c.h) return false;
  for (let y = 0; y < c.h; y++) {
    for (let x = 0; x < c.w; x++) {
      if (r.grid[y * r.w + (r.w - 1 - x)] !== c.ids[y * c.w + x]) return false;
    }
  }
  return true;
}

export function matchRecipe(grid, size) {
  const c = cropGrid(grid, size);
  if (!c) return null;

  for (const r of RECIPES) {
    if (r.shapeless) continue;
    if (matchShaped(r, c) || matchMirrored(r, c)) return { item: r.result, count: r.count };
  }

  /* Shapeless: the multiset of what is in the grid, order irrelevant. */
  const ids = [];
  for (let i = 0; i < size * size; i++) {
    const s = grid[i];
    if (s && s.id) ids.push(s.id);
  }
  ids.sort((a, b) => a - b);
  for (const r of RECIPES) {
    if (!r.shapeless || r.shapeless.length !== ids.length) continue;
    let same = true;
    for (let i = 0; i < ids.length; i++) if (r.shapeless[i] !== ids[i]) { same = false; break; }
    if (same) return { item: r.result, count: r.count };
  }
  return null;
}

/* Take one of each input out of the grid — what a click on the result does. */
export function consumeGrid(grid, size) {
  for (let i = 0; i < size * size; i++) {
    const s = grid[i];
    if (!s || !s.id) continue;
    s.count--;
    if (s.count <= 0) grid[i] = null;
  }
}

/* How many times the current grid could be crafted, for shift-clicking. */
export function craftableTimes(grid, size) {
  let n = Infinity;
  for (let i = 0; i < size * size; i++) {
    const s = grid[i];
    if (s && s.id) n = Math.min(n, s.count);
  }
  return Number.isFinite(n) ? n : 0;
}

/* ------------------------------------------------------------------ *
 * The furnace
 * ------------------------------------------------------------------ */

const SMELT_RAW = [
  ['raw_iron', 'iron_ingot'], ['raw_gold', 'gold_ingot'], ['raw_copper', 'copper_ingot'],
  ['iron_ore', 'iron_ingot'], ['gold_ore', 'gold_ingot'], ['copper_ore', 'copper_ingot'],
  ['sand', 'glass'], ['red_sand', 'glass'], ['cobblestone', 'stone'],
  ['clay_ball', 'brick'], ['clay', 'terracotta'],
  ['raw_porkchop', 'cooked_porkchop'], ['raw_beef', 'cooked_beef'],
  ['raw_chicken', 'cooked_chicken'], ['raw_mutton', 'cooked_mutton'],
  ['stone', 'stone'],
];
for (const w of WOODS) SMELT_RAW.push([`${w}_log`, 'charcoal']);

export const SMELTING = new Map();
for (const [inName, outName] of SMELT_RAW) {
  const a = itemByName(inName), b = itemByName(outName);
  if (a && b && a !== b) SMELTING.set(a, { result: b, count: 1, time: 10 });
}

/* Fuel comes off the item definitions, which come off the block table, so a
 * new wooden thing is burnable the day it is added and nobody has to remember
 * to list it here. */
export const FUELS = new Map();
for (let id = 1; id < 4096; id++) {
  const d = itemDef(id);
  if (!d || d.id !== id) break;
  if (d.fuel > 0) FUELS.set(id, d.fuel);
}

export function fuelValue(id) { return FUELS.get(id) || 0; }
export function smeltResult(id) { return SMELTING.get(id) || null; }

/* Whether an inventory holds the inputs for one craft — used to grey out a
 * recipe in the book rather than to gate the crafting itself. */
export function canCraft(inventory, recipe) {
  if (!recipe) return false;
  const need = new Map();
  const list = recipe.shapeless || recipe.grid.filter(Boolean);
  for (const id of list) need.set(id, (need.get(id) || 0) + 1);
  for (const [id, n] of need) if (inventory.count(id) < n) return false;
  return true;
}

export { maxStack };
