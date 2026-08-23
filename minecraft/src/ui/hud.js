/*
 * hud.js — the layer between the player and the numbers.
 *
 * All DOM, sitting over the canvas rather than drawn into it, so text stays
 * crisp at any render scale and the browser does the layout. The cost of that
 * choice is that this file has to be disciplined: it runs every frame, and
 * rebuilding nine hotbar slots of DOM sixty times a second is a measurable
 * amount of the frame budget spent on something that changed twice a minute.
 *
 * So everything here diffs first. A slot is rebuilt when its signature —
 * item, count, damage — actually differs; a heart row is rebuilt when the
 * number of hearts changes, not when the health does. What is left per frame
 * is a handful of property writes.
 */

import { itemDef } from '../game/items.js';
import { blockDef } from '../world/blocks.js';
import { biomeDef } from '../world/biomes.js';
import { clockString } from '../game/time.js';

const DIRECTIONS = [
  ['דרום', 'south', '+Z'], ['דרום־מערב', 'south-west', ''], ['מערב', 'west', '-X'],
  ['צפון־מערב', 'north-west', ''], ['צפון', 'north', '-Z'], ['צפון־מזרח', 'north-east', ''],
  ['מזרח', 'east', '+X'], ['דרום־מזרח', 'south-east', ''],
];

export class HUD {
  constructor(root, icons) {
    this.root = root;
    this.icons = icons;

    this.el = {
      hud: root.querySelector('#hud'),
      hotbar: root.querySelector('#hotbar'),
      label: root.querySelector('#hotbar-label'),
      hearts: root.querySelector('#hearts'),
      hunger: root.querySelector('#hunger'),
      armour: root.querySelector('#armour'),
      bubbles: root.querySelector('#bubbles'),
      xpFill: root.querySelector('#xp-fill'),
      xpLevel: root.querySelector('#xp-level'),
      debug: root.querySelector('#debug'),
      toast: root.querySelector('#toast'),
      vignette: root.querySelector('#vignette'),
      water: root.querySelector('#underwater-tint'),
    };

    this.slots = [];
    this.sig = new Array(9).fill('');
    this.buildHotbar();
    this.rows = { hearts: 0, hunger: 0, armour: 0, bubbles: 0 };
    this.showDebug = false;
    this.labelUntil = 0;
    this.lastSelected = -1;
    this.toastUntil = 0;
    this.debugAccum = 0;
    this.lastHealth = 20;
    this.hurtFlash = 0;
  }

  setIcons(icons) { this.icons = icons; this.sig.fill(''); }

  buildHotbar() {
    const bar = this.el.hotbar;
    if (!bar) return;
    bar.textContent = '';
    for (let i = 0; i < 9; i++) {
      const s = document.createElement('div');
      s.className = 'slot';
      bar.appendChild(s);
      this.slots.push(s);
    }
  }

  toggleDebug() {
    this.showDebug = !this.showDebug;
    if (this.el.debug) this.el.debug.hidden = !this.showDebug;
  }

  toast(text, ms = 1800) {
    const t = this.el.toast;
    if (!t) return;
    t.textContent = text;
    t.hidden = false;
    this.toastUntil = performance.now() + ms;
  }

  /* ---------------------------------------------------------------- *
   * The per-frame update
   * ---------------------------------------------------------------- */

  update(player, env, world, hit, stats) {
    const now = performance.now();
    const inv = player.inventory;

    /* --- hotbar --------------------------------------------------- */
    for (let i = 0; i < 9; i++) {
      const stack = inv.slots[inv.hotbar[i]];
      const sig = stack ? `${stack.id}:${stack.count}:${stack.damage || 0}` : '';
      if (sig !== this.sig[i]) {
        this.sig[i] = sig;
        this.paintSlot(this.slots[i], stack);
      }
      this.slots[i].classList.toggle('on', i === inv.selected);
    }

    /* The item name, shown for a moment after the selection changes. */
    if (inv.selected !== this.lastSelected) {
      this.lastSelected = inv.selected;
      const stack = inv.slots[inv.hotbar[inv.selected]];
      if (this.el.label) {
        this.el.label.textContent = stack ? itemDef(stack.id).he || itemDef(stack.id).name : '';
        this.el.label.classList.toggle('on', !!stack);
        this.labelUntil = now + 2000;
      }
    } else if (this.labelUntil && now > this.labelUntil) {
      this.labelUntil = 0;
      if (this.el.label) this.el.label.classList.remove('on');
    }

    if (this.toastUntil && now > this.toastUntil) {
      this.toastUntil = 0;
      if (this.el.toast) this.el.toast.hidden = true;
    }

    /* --- bars ----------------------------------------------------- */
    const creative = player.mode === 'creative';
    if (this.el.hearts) this.el.hearts.hidden = creative;
    if (this.el.hunger) this.el.hunger.hidden = creative;
    if (!creative) {
      this.paintUnits(this.el.hearts, 'hearts', player.health, 20);
      this.paintUnits(this.el.hunger, 'hunger', player.hunger, 20);
    }

    const air = player.air !== undefined ? player.air : 300;
    const showBubbles = air < 300;
    if (this.el.bubbles) {
      this.el.bubbles.hidden = !showBubbles || creative;
      if (showBubbles) this.paintUnits(this.el.bubbles, 'bubbles', Math.ceil(air / 15), 20);
    }

    const armour = player.armour || 0;
    if (this.el.armour) {
      this.el.armour.hidden = armour <= 0 || creative;
      if (armour > 0) this.paintUnits(this.el.armour, 'armour', armour, 20);
    }

    if (this.el.xpFill) this.el.xpFill.style.width = ((player.xpProgress || 0) * 100).toFixed(1) + '%';
    if (this.el.xpLevel) {
      const lv = player.level || 0;
      const s = lv > 0 ? String(lv) : '';
      if (this.el.xpLevel.textContent !== s) this.el.xpLevel.textContent = s;
    }

    /* --- tints ---------------------------------------------------- */
    if (player.health < this.lastHealth) this.hurtFlash = 1;
    this.lastHealth = player.health;
    this.hurtFlash = Math.max(0, this.hurtFlash - 0.04);
    if (this.el.vignette) {
      const low = creative ? 0 : Math.max(0, 1 - player.health / 7) * 0.55;
      this.el.vignette.style.opacity = Math.min(1, this.hurtFlash * 0.75 + low).toFixed(3);
    }
    if (this.el.water) this.el.water.hidden = !player.submerged;

    /* --- F3 -------------------------------------------------------- */
    if (this.showDebug) {
      this.debugAccum += 1;
      if (this.debugAccum >= 6) {        /* six frames is plenty for numbers */
        this.debugAccum = 0;
        this.paintDebug(player, env, world, hit, stats);
      }
    }
  }

  paintSlot(el, stack) {
    el.textContent = '';
    if (!stack) return;
    if (this.icons) {
      const c = this.icons.iconFor(stack.id, 48);
      el.appendChild(c);
    }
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
      const frac = 1 - stack.damage / max;
      fill.style.width = (frac * 100).toFixed(1) + '%';
      fill.style.background = frac > 0.5 ? '#6fd14b' : frac > 0.2 ? '#f2c14e' : '#d94b3c';
      bar.appendChild(fill);
      el.appendChild(bar);
    }
  }

  /*
   * Half-unit icon rows: ten hearts for twenty health. The row of <i> elements
   * is built once at the right length and afterwards only its class names
   * change, which is one attribute write per changed icon instead of ten
   * elements created and thrown away every frame.
   */
  paintUnits(el, kind, value, max) {
    if (!el) return;
    const units = Math.ceil(max / 2);
    if (this.rows[kind] !== units) {
      this.rows[kind] = units;
      el.textContent = '';
      for (let i = 0; i < units; i++) el.appendChild(document.createElement('i'));
    }
    const kids = el.children;
    for (let i = 0; i < units; i++) {
      const full = value >= (i + 1) * 2;
      const half = !full && value >= i * 2 + 1;
      const cls = full ? '' : half ? 'half' : 'empty';
      if (kids[i].className !== cls) kids[i].className = cls;
    }
  }

  paintDebug(player, env, world, hit, stats) {
    const p = player.pos;
    const bx = Math.floor(p.x), by = Math.floor(p.y), bz = Math.floor(p.z);
    const yawDeg = ((player.yaw * 180 / Math.PI) % 360 + 360) % 360;
    const dirIdx = Math.round(yawDeg / 45) % 8;
    const dir = DIRECTIONS[dirIdx];
    const light = world.getLight(bx, by + 1, bz);
    const biome = biomeDef(world.getBiome(bx, bz));
    const look = hit ? blockDef(hit.id) : null;

    const rows = [
      `Cubecraft   ${(stats.fps || 0).toFixed(0)} fps   ${(stats.frameMs || 0).toFixed(1)} ms`,
      `XYZ    ${p.x.toFixed(3)} / ${p.y.toFixed(3)} / ${p.z.toFixed(3)}`,
      `Block  ${bx} ${by} ${bz}`,
      `Chunk  ${bx >> 4} ${bz >> 4}   (${bx & 15} ${by & 15} ${bz & 15})`,
      `Facing ${dir[1]} ${dir[2]}   yaw ${yawDeg.toFixed(1)}  pitch ${(player.pitch * 180 / Math.PI).toFixed(1)}`,
      `Biome  ${biome.name}`,
      `Light  sky ${light.sky}  block ${light.block}`,
      `Time   day ${env.day}  ${clockString(env)}  (${Math.floor(env.time)})`,
      `Sky    ${env.skyLight}   rain ${env.rain.toFixed(2)}   exposure ${env.exposure.toFixed(2)}`,
      `World  ${world.chunks.size} chunks  ${stats.pending || 0} queued  ${stats.sections || 0} drawn`,
      `Draw   ${(stats.tris || 0).toLocaleString()} tris  ${stats.draws || 0} calls`,
      `Ents   ${stats.mobs || 0} mobs  ${stats.items || 0} items`,
      look ? `Looking at  ${look.name}  (${hit.x} ${hit.y} ${hit.z})` : 'Looking at  —',
    ];
    if (performance.memory) {
      const mb = performance.memory.usedJSHeapSize / 1048576;
      rows.push(`Heap   ${mb.toFixed(0)} MB`);
    }
    const text = rows.join('\n');
    if (this.el.debug && this.el.debug.textContent !== text) this.el.debug.textContent = text;
  }
}
