/*
 * inventory.js — thirty-six slots and the rules for moving things between them.
 *
 * The layout is Minecraft's, and the numbering matters because every other
 * module indexes into it: 0..8 is the hotbar, 9..35 the main grid, 36..39 the
 * armour, and the crafting grid lives outside the slot array because it is
 * transient and is emptied back into the inventory when the window closes.
 *
 * A stack is `{ id, count, damage }` and nothing else. `damage` is only ever
 * set on tools; the absence of the field means undamaged, which keeps a saved
 * inventory small and makes an empty slot a plain `null` rather than a
 * sentinel object nobody remembers to check for.
 */

import { itemDef, maxStack } from './items.js';

export const HOTBAR_SIZE = 9;
export const MAIN_START = 9;
export const MAIN_SIZE = 27;
export const ARMOUR_START = 36;
export const SLOT_COUNT = 40;

export class Inventory {
  constructor(size = SLOT_COUNT) {
    this.size = size;
    this.slots = new Array(size).fill(null);
    /* The hotbar is nine indices into `slots`, not nine separate stacks —
     * shift-clicking a stack from the grid to the bar has to move it, not
     * copy it, and one array makes that impossible to get wrong. */
    this.hotbar = [0, 1, 2, 3, 4, 5, 6, 7, 8];
    this.selected = 0;
    this.craft = new Array(9).fill(null);
    this.craftSize = 2;
    this.cursor = null;
  }

  /* ---------------------------------------------------------------- *
   * Reading
   * ---------------------------------------------------------------- */

  get(i) { return this.slots[i] || null; }
  setSlot(i, stack) { this.slots[i] = stack && stack.count > 0 ? stack : null; }
  held() { return this.slots[this.hotbar[this.selected]] || null; }
  heldId() { const s = this.held(); return s ? s.id : 0; }

  select(i) { this.selected = ((i % HOTBAR_SIZE) + HOTBAR_SIZE) % HOTBAR_SIZE; }
  cycle(delta) { this.select(this.selected + Math.sign(delta)); }

  count(id) {
    let n = 0;
    for (const s of this.slots) if (s && s.id === id) n += s.count;
    return n;
  }

  findItem(id) {
    for (let i = 0; i < this.size; i++) if (this.slots[i] && this.slots[i].id === id) return i;
    return -1;
  }

  firstEmpty(from = 0, to = this.size) {
    for (let i = from; i < to; i++) if (!this.slots[i]) return i;
    return -1;
  }

  /* ---------------------------------------------------------------- *
   * Adding and removing
   * ---------------------------------------------------------------- */

  /*
   * Fills partial stacks before opening a new slot, and the hotbar before the
   * main grid — which is the behaviour that makes picking up a stack of
   * cobblestone land it where your hand already is. Returns what did not fit.
   */
  add(id, count = 1) {
    if (!id || count <= 0) return 0;
    const cap = maxStack(id);
    if (cap <= 1) {
      /* Tools do not stack; each one needs its own slot. */
      let left = count;
      while (left > 0) {
        const i = this.firstEmpty(0, ARMOUR_START);
        if (i < 0) break;
        const def = itemDef(id);
        this.slots[i] = def.durability ? { id, count: 1, damage: 0 } : { id, count: 1 };
        left--;
      }
      return left;
    }

    let left = count;
    for (const pass of [0, 1]) {
      for (let i = 0; i < ARMOUR_START && left > 0; i++) {
        const s = this.slots[i];
        if (pass === 0) {
          if (!s || s.id !== id || s.count >= cap) continue;
          const room = cap - s.count;
          const take = Math.min(room, left);
          s.count += take;
          left -= take;
        } else {
          if (s) continue;
          const take = Math.min(cap, left);
          this.slots[i] = { id, count: take };
          left -= take;
        }
      }
    }
    return left;
  }

  take(slot, n = 1) {
    const s = this.slots[slot];
    if (!s) return null;
    const took = Math.min(n, s.count);
    s.count -= took;
    const out = { id: s.id, count: took };
    if (s.damage) out.damage = s.damage;
    if (s.count <= 0) this.slots[slot] = null;
    return out;
  }

  removeOne(slot) { return this.take(slot, 1); }

  /* Spend one of whatever is selected. */
  consumeHeld(n = 1) {
    const i = this.hotbar[this.selected];
    const s = this.slots[i];
    if (!s) return false;
    s.count -= n;
    if (s.count <= 0) this.slots[i] = null;
    return true;
  }

  remove(id, count = 1) {
    let left = count;
    for (let i = 0; i < this.size && left > 0; i++) {
      const s = this.slots[i];
      if (!s || s.id !== id) continue;
      const take = Math.min(s.count, left);
      s.count -= take;
      left -= take;
      if (s.count <= 0) this.slots[i] = null;
    }
    return count - left;
  }

  /*
   * Wear on the selected tool. Returns true when it broke, which the caller
   * turns into the snapping sound — the one piece of feedback that stops a
   * player mining with a tool that vanished three blocks ago.
   */
  damageSelected(n = 1) {
    const i = this.hotbar[this.selected];
    const s = this.slots[i];
    if (!s) return false;
    const max = itemDef(s.id).durability;
    if (!max) return false;
    s.damage = (s.damage || 0) + n;
    if (s.damage < max) return false;
    this.slots[i] = null;
    return true;
  }

  /* ---------------------------------------------------------------- *
   * The cursor
   *
   * Everything the inventory window does is one of these four. Keeping them
   * here rather than in the UI means the same rules apply however the slot was
   * clicked — including from a touch screen, which has no right button.
   * ---------------------------------------------------------------- */

  pickUp(slot) {
    const s = this.slots[slot];
    if (!s) return;
    if (this.cursor) {
      if (this.cursor.id === s.id) { this.placeInto(slot); return; }
      const tmp = this.cursor; this.cursor = s; this.slots[slot] = tmp;
      return;
    }
    this.cursor = s;
    this.slots[slot] = null;
  }

  pickUpHalf(slot) {
    const s = this.slots[slot];
    if (!s || this.cursor) { if (this.cursor) this.dropOne(slot); return; }
    const half = Math.ceil(s.count / 2);
    this.cursor = { id: s.id, count: half };
    if (s.damage) this.cursor.damage = s.damage;
    s.count -= half;
    if (s.count <= 0) this.slots[slot] = null;
  }

  placeInto(slot) {
    const c = this.cursor;
    if (!c) { this.pickUp(slot); return; }
    const s = this.slots[slot];
    if (!s) {
      this.slots[slot] = c;
      this.cursor = null;
      return;
    }
    if (s.id !== c.id) {
      this.slots[slot] = c;
      this.cursor = s;
      return;
    }
    const cap = maxStack(s.id);
    const room = cap - s.count;
    const take = Math.min(room, c.count);
    s.count += take;
    c.count -= take;
    if (c.count <= 0) this.cursor = null;
  }

  dropOne(slot) {
    const c = this.cursor;
    if (!c) return;
    const s = this.slots[slot];
    if (!s) { this.slots[slot] = { id: c.id, count: 1 }; }
    else if (s.id === c.id && s.count < maxStack(s.id)) { s.count++; }
    else return;
    c.count--;
    if (c.count <= 0) this.cursor = null;
  }

  /* Shift-click: hotbar and main grid swap places, which is the only
   * bulk-move players ever actually use. */
  quickMove(slot) {
    const s = this.slots[slot];
    if (!s) return;
    const toMain = slot < MAIN_START;
    const from = toMain ? MAIN_START : 0;
    const to = toMain ? ARMOUR_START : MAIN_START;
    const cap = maxStack(s.id);

    for (let i = from; i < to && s.count > 0; i++) {
      const d = this.slots[i];
      if (!d || d.id !== s.id || d.count >= cap) continue;
      const take = Math.min(cap - d.count, s.count);
      d.count += take; s.count -= take;
    }
    if (s.count > 0) {
      const e = this.firstEmpty(from, to);
      if (e >= 0) { this.slots[e] = { ...s }; s.count = 0; }
    }
    if (s.count <= 0) this.slots[slot] = null;
  }

  /* ---------------------------------------------------------------- *
   * Persistence
   * ---------------------------------------------------------------- */

  toJSON() {
    return {
      selected: this.selected,
      slots: this.slots.map((s) => (s ? (s.damage ? [s.id, s.count, s.damage] : [s.id, s.count]) : 0)),
    };
  }

  fromJSON(data) {
    if (!data) return;
    this.selected = Math.max(0, Math.min(8, data.selected | 0));
    if (!Array.isArray(data.slots)) return;
    for (let i = 0; i < this.size; i++) {
      const v = data.slots[i];
      if (!v || !Array.isArray(v)) { this.slots[i] = null; continue; }
      this.slots[i] = v[2] ? { id: v[0], count: v[1], damage: v[2] } : { id: v[0], count: v[1] };
    }
  }

  /* Creative hands you an unlimited supply, so the slot is filled rather than
   * consumed; this is the one place the two modes actually differ. */
  giveCreative(id) {
    const i = this.hotbar[this.selected];
    this.slots[i] = { id, count: maxStack(id) };
  }
}
