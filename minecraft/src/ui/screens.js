/*
 * screens.js — every window that is not the world.
 *
 * The title screen, the world list, settings, pause, death, and the one that
 * matters: the inventory. That last is the bulk of this file, and deliberately
 * so — a Minecraft player's hands already know that left-click takes a stack,
 * right-click takes half, right-click on a slot puts one down and shift-click
 * throws the stack to the other grid. Getting those four wrong makes the whole
 * game feel like an imitation, and they are cheap to get right.
 *
 * One window serves the inventory, the crafting table and the furnace, because
 * three near-identical windows would be three places for the same
 * drag-and-drop bug to hide.
 *
 * Every listener is registered once, in the constructor, and delegated from a
 * container. Re-adding them on each open is how a slot ends up handling a
 * click four times.
 */

import { loadSettings, saveSettings, listWorlds, deleteWorld } from '../core/store.js';
import { Inventory, MAIN_START, ARMOUR_START } from '../game/inventory.js';
import { itemDef, ITEMS } from '../game/items.js';
import { matchRecipe, consumeGrid, craftableTimes, smeltResult, fuelValue } from '../game/crafting.js';

const SCREENS = ['menu', 'worlds', 'new', 'settings', 'pause', 'inventory', 'dead', 'loading'];

export class Screens {
  constructor(root, hooks = {}) {
    this.root = root;
    this.hooks = hooks;
    this.icons = null;
    this.current = 'menu';
    this.settings = loadSettings();
    this.player = null;
    this.kind = 'inventory';
    this.furnace = null;

    this.el = {};
    for (const s of SCREENS) this.el[s] = root.querySelector('#screen-' + s);
    this.q = (id) => root.querySelector('#' + id);

    this.craftSlots = [];
    this.mainSlots = [];
    this.hotSlots = [];
    this.craftSize = 2;

    this.wire();
    this.bindSettings();
  }

  setIcons(icons) { this.icons = icons; }

  /* ---------------------------------------------------------------- *
   * Navigation
   * ---------------------------------------------------------------- */

  show(name) {
    for (const s of SCREENS) if (this.el[s]) this.el[s].hidden = s !== name;
    this.current = name;
    if (name === 'worlds') this.paintWorlds();
  }

  hide() {
    for (const s of SCREENS) if (this.el[s]) this.el[s].hidden = true;
    this.current = null;
  }

  showDeath(cause) {
    const note = this.q('dead-note');
    if (note) note.textContent = CAUSES[cause] || CAUSES.generic;
    this.show('dead');
  }

  setContinue(world) {
    const btn = this.q('btn-continue');
    if (!btn) return;
    btn.hidden = !world;
    if (world) btn.onclick = () => this.hooks.onLoad && this.hooks.onLoad(world.id);
  }

  /* ---------------------------------------------------------------- *
   * Wiring
   * ---------------------------------------------------------------- */

  wire() {
    const on = (id, fn) => { const e = this.q(id); if (e) e.addEventListener('click', fn); };

    on('btn-new', () => { this.show('new'); this.suggestSeed(); });
    on('btn-worlds', () => this.show('worlds'));
    on('btn-settings', () => { this.returnTo = 'menu'; this.show('settings'); });
    on('btn-worlds-back', () => this.show('menu'));
    on('btn-worlds-new', () => { this.show('new'); this.suggestSeed(); });
    on('btn-new-back', () => this.show('menu'));
    on('btn-settings-back', () => this.show(this.returnTo || 'menu'));
    on('btn-resume', () => this.hooks.onResume && this.hooks.onResume());
    on('btn-pause-settings', () => { this.returnTo = 'pause'; this.show('settings'); });
    on('btn-save', () => { if (this.hooks.onSave) this.hooks.onSave(); });
    on('btn-quit', () => this.hooks.onQuit && this.hooks.onQuit());
    on('btn-respawn', () => this.hooks.onRespawn && this.hooks.onRespawn());
    on('btn-dead-menu', () => this.hooks.onQuit && this.hooks.onQuit());
    on('btn-inv-close', () => this.hooks.onCloseInventory && this.hooks.onCloseInventory());
    on('btn-create', () => this.create());

    const mode = this.q('new-mode');
    if (mode) {
      mode.addEventListener('click', (e) => {
        const b = e.target.closest('.seg');
        if (!b) return;
        for (const s of mode.querySelectorAll('.seg')) s.classList.toggle('on', s === b);
        const note = this.q('new-mode-note');
        if (note) {
          note.textContent = b.dataset.mode === 'creative'
            ? 'ביצירה יש טיסה, כרייה מיידית ומלאי אינסופי של כל בלוק במשחק.'
            : 'בהישרדות יש חיים, רעב ומפלצות בלילה, וכרייה לוקחת זמן לפי הכלי שביד.';
        }
      });
    }

    on('btn-preset-low', () => this.applyPreset({
      renderScale: 0.6, viewDistance: 5, shadows: 0, ssao: false, bloom: false,
      ssr: false, godrays: false, clouds: false,
    }));
    on('btn-preset-high', () => this.applyPreset({
      renderScale: 1, viewDistance: 12, shadows: 3, ssao: true, bloom: true,
      ssr: true, godrays: true, clouds: true,
    }));

    /* The inventory's four gestures, delegated from the window itself. */
    const inv = this.el.inventory;
    if (inv) {
      inv.addEventListener('mousedown', (e) => this.onSlotDown(e));
      inv.addEventListener('contextmenu', (e) => e.preventDefault());
      inv.addEventListener('mousemove', (e) => this.onCursorMove(e));
      inv.addEventListener('mouseover', (e) => this.onSlotHover(e));
      inv.addEventListener('mouseout', () => this.hideTip());
    }
    const search = this.q('creative-search');
    if (search) search.addEventListener('input', () => this.paintCreative());
  }

  suggestSeed() {
    const n = this.q('new-name');
    if (n && !n.value) n.value = 'עולם ' + (listWorlds().length + 1);
  }

  create() {
    const name = (this.q('new-name') || {}).value || 'עולם חדש';
    const seed = (this.q('new-seed') || {}).value || '';
    const seg = this.el.new && this.el.new.querySelector('.seg.on');
    const mode = seg ? seg.dataset.mode : 'survival';
    if (this.hooks.onStart) this.hooks.onStart({ name, seed, mode });
  }

  paintWorlds() {
    const list = this.q('world-list');
    if (!list) return;
    list.textContent = '';
    const worlds = listWorlds();
    if (!worlds.length) {
      const e = document.createElement('div');
      e.className = 'world-empty';
      e.textContent = 'עדיין אין עולמות. צור אחד.';
      list.appendChild(e);
      return;
    }
    for (const w of worlds) {
      const row = document.createElement('div');
      row.className = 'world-row';
      const left = document.createElement('div');
      const b = document.createElement('b');
      b.textContent = w.name || 'עולם';
      const s = document.createElement('small');
      const when = w.savedAt ? new Date(w.savedAt).toLocaleString('he-IL') : '';
      s.textContent = `seed ${w.seed} · ${w.mode === 'creative' ? 'יצירה' : 'הישרדות'} · ${when}`;
      left.appendChild(b);
      left.appendChild(s);
      row.appendChild(left);

      const del = document.createElement('button');
      del.className = 'btn small danger';
      del.textContent = 'מחק';
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        if (del.dataset.sure) { deleteWorld(w.id); this.paintWorlds(); }
        else { del.dataset.sure = '1'; del.textContent = 'בטוח?'; }
      });
      row.appendChild(del);
      row.addEventListener('click', () => this.hooks.onLoad && this.hooks.onLoad(w.id));
      list.appendChild(row);
    }
  }

  /* ---------------------------------------------------------------- *
   * Settings — two-way bound, applied live
   * ---------------------------------------------------------------- */

  bindSettings() {
    const s = this.settings;
    const num = (id, key, out, fmt) => {
      const e = this.q(id);
      if (!e) return;
      e.value = s[key];
      const o = out ? this.q(out) : null;
      const paint = () => { if (o) o.value = fmt ? fmt(e.value) : e.value; };
      paint();
      e.addEventListener('input', () => {
        s[key] = parseFloat(e.value);
        paint();
        this.pushSettings();
      });
    };
    const check = (id, key) => {
      const e = this.q(id);
      if (!e) return;
      e.checked = !!s[key];
      e.addEventListener('change', () => { s[key] = e.checked; this.pushSettings(); });
    };
    const sel = (id, key) => {
      const e = this.q(id);
      if (!e) return;
      e.value = String(s[key]);
      e.addEventListener('change', () => { s[key] = parseInt(e.value, 10); this.pushSettings(); });
    };

    num('set-dist', 'viewDistance', 'out-dist', (v) => v + ' צ׳אנקים');
    num('set-scale', 'renderScale', 'out-scale', (v) => Math.round(v * 100) + '%');
    num('set-fov', 'fov', 'out-fov', (v) => v + '°');
    num('set-sens', 'sensitivity', 'out-sens', (v) => (+v).toFixed(2));
    sel('set-shadows', 'shadows');
    check('set-ssao', 'ssao');
    check('set-bloom', 'bloom');
    check('set-ssr', 'ssr');
    check('set-godrays', 'godrays');
    check('set-clouds', 'clouds');
    check('set-smooth', 'smoothLighting');
    check('set-fps', 'showFps');
    check('set-invert', 'invertY');
    check('set-mute', 'mute');
  }

  applyPreset(p) {
    Object.assign(this.settings, p);
    this.refreshSettingsControls();
    this.pushSettings();
  }

  refreshSettingsControls() {
    const s = this.settings;
    const set = (id, v, prop = 'value') => { const e = this.q(id); if (e) e[prop] = v; };
    set('set-dist', s.viewDistance);
    set('set-scale', s.renderScale);
    set('set-fov', s.fov);
    set('set-shadows', String(s.shadows));
    set('set-ssao', s.ssao, 'checked');
    set('set-bloom', s.bloom, 'checked');
    set('set-ssr', s.ssr, 'checked');
    set('set-godrays', s.godrays, 'checked');
    set('set-clouds', s.clouds, 'checked');
    const o = (id, v) => { const e = this.q(id); if (e) e.value = v; };
    o('out-dist', s.viewDistance + ' צ׳אנקים');
    o('out-scale', Math.round(s.renderScale * 100) + '%');
    o('out-fov', s.fov + '°');
  }

  pushSettings() {
    saveSettings(this.settings);
    if (this.hooks.onSettings) this.hooks.onSettings(this.settings);
  }

  /* ---------------------------------------------------------------- *
   * The inventory window
   * ---------------------------------------------------------------- */

  openInventory(kind, player, extra) {
    this.kind = kind;
    this.player = player;
    this.furnace = kind === 'furnace' ? (extra || makeFurnace()) : null;
    this.craftSize = kind === 'table' ? 3 : 2;

    const title = this.q('inv-title');
    if (title) {
      title.textContent = kind === 'table' ? 'שולחן יצירה' : kind === 'furnace' ? 'כבשן' : 'התיק';
    }
    const creative = player.mode === 'creative';
    const show = (id, on) => { const e = this.q(id); if (e) e.hidden = !on; };
    show('inv-craft', kind !== 'furnace');
    show('inv-furnace', kind === 'furnace');
    show('inv-creative', creative && kind === 'inventory');
    show('inv-main', !(creative && kind === 'inventory'));
    show('inv-figure', kind === 'inventory');

    this.buildGrids();
    this.paintAll();
    if (creative && kind === 'inventory') this.paintCreative();
    this.show('inventory');
  }

  buildGrids() {
    const inv = this.player.inventory;

    const craft = this.q('craft-grid');
    if (craft) {
      craft.className = 'craft-grid g' + this.craftSize;
      craft.textContent = '';
      this.craftSlots = [];
      for (let i = 0; i < this.craftSize * this.craftSize; i++) {
        const e = slotEl('craft', i);
        craft.appendChild(e);
        this.craftSlots.push(e);
      }
    }
    const out = this.q('craft-out');
    if (out) { out.textContent = ''; out.appendChild(slotEl('out', 0)); }

    const main = this.q('inv-main');
    if (main) {
      main.textContent = '';
      this.mainSlots = [];
      for (let i = MAIN_START; i < ARMOUR_START; i++) {
        const e = slotEl('inv', i);
        main.appendChild(e);
        this.mainSlots.push(e);
      }
    }
    const hot = this.q('inv-hotbar');
    if (hot) {
      hot.textContent = '';
      this.hotSlots = [];
      for (let i = 0; i < 9; i++) {
        const e = slotEl('inv', inv.hotbar[i]);
        hot.appendChild(e);
        this.hotSlots.push(e);
      }
    }

    if (this.kind === 'furnace') {
      for (const [id, idx] of [['furnace-in', 0], ['furnace-fuel', 1], ['furnace-out', 2]]) {
        const e = this.q(id);
        if (e) { e.textContent = ''; e.appendChild(slotEl('furnace', idx)); }
      }
    }
  }

  /* --- painting ------------------------------------------------------ */

  paintAll() {
    const inv = this.player.inventory;
    for (const e of this.mainSlots) this.paint(e, inv.slots[+e.dataset.index]);
    for (const e of this.hotSlots) this.paint(e, inv.slots[+e.dataset.index]);
    for (let i = 0; i < this.craftSlots.length; i++) this.paint(this.craftSlots[i], inv.craft[i]);
    this.paintResult();
    this.paintCursor();
    if (this.kind === 'furnace') this.paintFurnace();
  }

  paint(el, stack) {
    if (!el) return;
    el.textContent = '';
    if (!stack || !stack.id) return;
    if (this.icons) el.appendChild(this.icons.iconFor(stack.id, 44));
    if (stack.count > 1) {
      const n = document.createElement('span');
      n.className = 'count';
      n.textContent = String(stack.count);
      el.appendChild(n);
    }
    const max = itemDef(stack.id).durability;
    if (max && stack.damage) {
      const bar = document.createElement('div');
      bar.className = 'dura';
      const fill = document.createElement('i');
      fill.style.width = ((1 - stack.damage / max) * 100).toFixed(1) + '%';
      bar.appendChild(fill);
      el.appendChild(bar);
    }
  }

  paintResult() {
    const out = this.q('craft-out');
    if (!out || !out.firstChild) return;
    const inv = this.player.inventory;
    const grid = padGrid(inv.craft, this.craftSize);
    const r = matchRecipe(grid, this.craftSize);
    this.result = r;
    this.paint(out.firstChild, r ? { id: r.item, count: r.count } : null);
  }

  paintCursor() {
    const c = this.q('cursor-stack');
    if (!c) return;
    const cur = this.player.inventory.cursor;
    c.hidden = !cur;
    c.textContent = '';
    if (!cur) return;
    if (this.icons) c.appendChild(this.icons.iconFor(cur.id, 44));
    const n = document.createElement('span');
    n.className = 'count';
    n.textContent = cur.count > 1 ? String(cur.count) : '';
    c.appendChild(n);
  }

  paintFurnace() {
    const f = this.furnace;
    if (!f) return;
    for (const [id, idx] of [['furnace-in', 0], ['furnace-fuel', 1], ['furnace-out', 2]]) {
      const e = this.q(id);
      if (e && e.firstChild) this.paint(e.firstChild, f.slots[idx]);
    }
    const flame = this.q('furnace-flame-fill');
    if (flame) flame.style.height = (f.burn > 0 ? (f.burn / Math.max(1, f.burnMax)) * 100 : 0).toFixed(0) + '%';
    const prog = this.q('furnace-progress');
    if (prog) prog.style.width = ((f.cook / 10) * 100).toFixed(0) + '%';
  }

  paintCreative() {
    const grid = this.q('creative-grid');
    if (!grid || !this.icons) return;
    const term = ((this.q('creative-search') || {}).value || '').trim().toLowerCase();
    grid.textContent = '';
    let n = 0;
    for (const id of this.icons.catalogue()) {
      const d = itemDef(id);
      if (term && !d.name.includes(term) && !(d.he || '').includes(term)) continue;
      const e = slotEl('creative', id);
      this.paint(e, { id, count: 1 });
      grid.appendChild(e);
      if (++n > 400) break;
    }
  }

  /* --- the four gestures --------------------------------------------- */

  onSlotDown(e) {
    const el = e.target.closest('.inv-slot');
    if (!el) return;
    e.preventDefault();
    const inv = this.player.inventory;
    const zone = el.dataset.zone;
    const idx = +el.dataset.index;
    const right = e.button === 2;
    const shift = e.shiftKey;

    if (zone === 'creative') {
      inv.cursor = { id: idx, count: right ? 1 : itemDef(idx).stack || 64 };
      this.paintAll();
      return;
    }

    if (zone === 'out') {
      this.takeResult(shift);
      this.paintAll();
      return;
    }

    const arr = zone === 'craft' ? inv.craft : zone === 'furnace' ? this.furnace.slots : inv.slots;

    if (shift && zone === 'inv') {
      inv.quickMove(idx);
    } else if (arr === inv.slots) {
      if (right) inv.pickUpHalf(idx); else inv.pickUp(idx);
    } else {
      /* The crafting and furnace grids are plain arrays rather than inventory
       * slots, so the same four gestures are spelled out once here. */
      const cur = inv.cursor;
      const s = arr[idx] || null;
      if (right && cur) {
        if (!s) arr[idx] = { id: cur.id, count: 1 };
        else if (s.id === cur.id) s.count++;
        cur.count--;
        if (cur.count <= 0) inv.cursor = null;
      } else if (right && s) {
        const half = Math.ceil(s.count / 2);
        inv.cursor = { id: s.id, count: half };
        s.count -= half;
        if (s.count <= 0) arr[idx] = null;
      } else if (cur) {
        if (s && s.id === cur.id) { s.count += cur.count; inv.cursor = null; }
        else { arr[idx] = cur; inv.cursor = s; }
      } else if (s) {
        inv.cursor = s;
        arr[idx] = null;
      }
    }
    this.paintAll();
  }

  takeResult(all) {
    const inv = this.player.inventory;
    if (!this.result) return;
    const grid = padGrid(inv.craft, this.craftSize);
    let times = 1;
    if (all) times = Math.max(1, craftableTimes(grid, this.craftSize));
    for (let n = 0; n < times; n++) {
      const g = padGrid(inv.craft, this.craftSize);
      const r = matchRecipe(g, this.craftSize);
      if (!r) break;
      if (inv.cursor && (inv.cursor.id !== r.item)) break;
      const left = inv.add(r.item, r.count);
      if (left > 0) break;
      consumeGrid(inv.craft, this.craftSize);
    }
  }

  onCursorMove(e) {
    const c = this.q('cursor-stack');
    if (!c || c.hidden) return;
    c.style.left = e.clientX + 'px';
    c.style.top = e.clientY + 'px';
  }

  onSlotHover(e) {
    const el = e.target.closest('.inv-slot');
    const tip = this.q('inv-tip');
    if (!el || !tip) return;
    const zone = el.dataset.zone;
    const idx = +el.dataset.index;
    const inv = this.player.inventory;
    const stack = zone === 'creative' ? { id: idx }
      : zone === 'craft' ? inv.craft[idx]
        : zone === 'furnace' ? this.furnace.slots[idx]
          : inv.slots[idx];
    if (!stack || !stack.id) { this.hideTip(); return; }
    const d = itemDef(stack.id);
    tip.textContent = '';
    tip.appendChild(document.createTextNode(d.he || d.name));
    const s = document.createElement('small');
    s.textContent = d.name;
    tip.appendChild(s);
    tip.hidden = false;
    const r = el.getBoundingClientRect();
    tip.style.left = (r.right + 8) + 'px';
    tip.style.top = (r.top - 4) + 'px';
  }

  hideTip() { const t = this.q('inv-tip'); if (t) t.hidden = true; }

  /* Called by the game loop while a furnace window is open. */
  tickFurnace(dt) {
    if (this.kind !== 'furnace' || !this.furnace) return;
    if (stepFurnace(this.furnace, dt)) this.paintFurnace();
  }
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

function slotEl(zone, index) {
  const e = document.createElement('div');
  e.className = 'inv-slot' + (zone === 'out' ? ' out' : '');
  e.dataset.zone = zone;
  e.dataset.index = String(index);
  return e;
}

/* The crafting array is always nine long; a 2x2 grid uses the first four, so
 * it has to be repacked before the matcher sees it. */
function padGrid(craft, size) {
  const out = new Array(size * size).fill(null);
  for (let i = 0; i < size * size; i++) out[i] = craft[i] || null;
  return out;
}

export function makeFurnace() {
  return { slots: [null, null, null], burn: 0, burnMax: 0, cook: 0 };
}

export function stepFurnace(f, dt) {
  let changed = false;
  const input = f.slots[0];
  const recipe = input ? smeltResult(input.id) : null;

  if (f.burn > 0) { f.burn -= dt; changed = true; }

  if (recipe && f.burn <= 0 && f.slots[1]) {
    const v = fuelValue(f.slots[1].id);
    if (v > 0) {
      f.burn = v;
      f.burnMax = v;
      f.slots[1].count--;
      if (f.slots[1].count <= 0) f.slots[1] = null;
      changed = true;
    }
  }

  if (recipe && f.burn > 0) {
    f.cook += dt;
    changed = true;
    if (f.cook >= recipe.time) {
      f.cook = 0;
      const out = f.slots[2];
      if (!out) f.slots[2] = { id: recipe.result, count: recipe.count };
      else if (out.id === recipe.result) out.count += recipe.count;
      input.count--;
      if (input.count <= 0) f.slots[0] = null;
    }
  } else if (f.cook > 0) {
    f.cook = Math.max(0, f.cook - dt * 2);
    changed = true;
  }
  return changed;
}

const CAUSES = {
  generic: 'לא שרדת.',
  fall: 'הנפילה הייתה גבוהה מדי.',
  drown: 'נגמר לך האוויר.',
  lava: 'לבה לא סולחת.',
  fire: 'נשרפת.',
  mob: 'משהו מצא אותך בחושך.',
  starve: 'הרעב ניצח.',
  void: 'נפלת מהעולם.',
};

export { Inventory, ITEMS };
