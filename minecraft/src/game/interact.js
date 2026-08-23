/*
 * interact.js — the mine/place/use loop, and the things it drops on the floor.
 *
 * This is the file the whole game is actually about. Everything else exists so
 * that holding the left button on a block for the right number of seconds can
 * turn it into an item, and tapping the right button can turn that item back
 * into a block somewhere else. Getting the feel of that loop right is mostly a
 * matter of respecting four rules Minecraft established and never bent:
 *
 *   - Break progress belongs to a *cell*, not to the button. Look away for one
 *     frame and the crack resets to nothing. Anything softer lets a player
 *     sweep a wall down while barely aiming.
 *   - A block may never be placed inside something that moves. Suffocating
 *     yourself with your own scaffolding is not a mechanic, it is a bug people
 *     report.
 *   - Placing has a cooldown. Without one, an autofire mouse buries the world.
 *   - What you break becomes an object with physics that you have to walk over
 *     to collect. That two-second delay between destroying and owning is what
 *     makes mining feel like work instead of like deleting.
 *
 * The break-progress number is shared with the renderer as `stage`, 0..9, which
 * is the crack overlay's frame index; -1 means nothing is being broken. That is
 * the only piece of state anything outside this file reads directly.
 */

import { BLOCK, blockDef, isReplaceable, byName } from '../world/blocks.js';
import { ITEMS, itemDef, isBlockItem, blockOf, breakTime, canHarvest } from './items.js';
import { moveAABB } from './physics.js';
import { clamp } from '../core/math.js';

/* ------------------------------------------------------------------ *
 * Tuning
 * ------------------------------------------------------------------ */

const PLACE_COOLDOWN = 0.25;      /* seconds between blocks while held        */
const CREATIVE_REPEAT = 0.15;     /* creative mining is instant, not infinite  */
const EAT_TIME = 1.6;             /* Minecraft's own eating duration           */
const USE_COOLDOWN = 0.3;         /* buckets, lighters, opening a window       */

const TNT_FUSE = 2.5;
const TNT_POWER = 4;

const ITEM_SIZE = 0.25;           /* the dropped cube, in blocks               */
const ITEM_GRAVITY = 16;          /* 0.04 blocks per tick per tick, in seconds */
const ITEM_DRAG = 0.54;           /* per second, applied as a power of dt      */
const ITEM_WATER_LIFT = 11;
const ITEM_DESPAWN = 300;         /* five minutes, exactly like the original   */
/* Vanilla's mining XP ranges, for the ores that smelt nothing. */
const ORE_XP = {
  coal_ore: [0, 2],
  redstone_ore: [1, 5],
  lapis_ore: [2, 5],
  diamond_ore: [3, 7],
  emerald_ore: [3, 7],
};

const PICKUP_DELAY = 0.5;         /* so a drop is not re-collected instantly   */
const ATTRACT_RANGE = 1.5;
const PICKUP_RANGE = 0.7;
const MERGE_RANGE = 0.6;
const MAX_STACK = 64;

/* ------------------------------------------------------------------ *
 * Item names
 *
 * blocks.js says what a block drops as a *name* — 'cobblestone', 'coal' — and
 * items.js owns the numeric ids. Rather than assume the two id spaces line up,
 * the mapping is built once from the item table itself.
 * ------------------------------------------------------------------ */

const ITEM_BY_NAME = new Map();
for (let i = 0; i < ITEMS.length; i++) {
  const it = ITEMS[i];
  if (!it || !it.name) continue;
  const id = typeof it.id === 'number' ? it.id : i;
  if (!ITEM_BY_NAME.has(it.name)) ITEM_BY_NAME.set(it.name, id);
}

function itemByName(name) {
  if (!name) return 0;
  return ITEM_BY_NAME.get(name) || 0;
}

function displayName(id) {
  const d = itemDef(id);
  if (d && d.he) return d.he;
  if (isBlockItem(id)) return blockDef(blockOf(id)).he;
  return d && d.name ? d.name : '';
}

/* How many of an item fit in one stack; tools and buckets say 1. */
function stackLimit(id) {
  const d = itemDef(id);
  const n = d && d.stack;
  return typeof n === 'number' && n > 0 ? n : MAX_STACK;
}

/* ------------------------------------------------------------------ *
 * Reading the inventory
 *
 * inventory.js is another module and CONTRACTS.md pins only its outline, so
 * these four functions are the only place that has to know whether `hotbar`
 * holds stacks or indices into `slots`, and whether taking an item is a method
 * or a decrement. Everything below talks in stacks.
 * ------------------------------------------------------------------ */

function heldRef(inv) {
  if (!inv) return null;
  const sel = Math.max(0, (inv.selected | 0));
  const bar = Array.isArray(inv.hotbar) && inv.hotbar.length ? inv.hotbar : null;
  if (bar) {
    const e = bar[sel];
    if (typeof e === 'number' && Array.isArray(inv.slots)) {
      return { arr: inv.slots, i: e, stack: inv.slots[e] || null };
    }
    return { arr: bar, i: sel, stack: e && typeof e === 'object' ? e : null };
  }
  if (Array.isArray(inv.slots)) return { arr: inv.slots, i: sel, stack: inv.slots[sel] || null };
  return null;
}

function heldStack(inv) {
  const r = heldRef(inv);
  const s = r && r.stack;
  return s && s.id ? s : null;
}

function heldId(inv) {
  const s = heldStack(inv);
  return s ? s.id : 0;
}

/* Spend `n` of whatever is in hand; empties the slot when it runs out. */
function takeHeld(inv, n) {
  if (typeof inv.consumeHeld === 'function') return inv.consumeHeld(n);
  const r = heldRef(inv);
  if (!r || !r.stack) return false;
  r.stack.count = (r.stack.count || 1) - n;
  if (r.stack.count <= 0) {
    if (typeof inv.setSlot === 'function') inv.setSlot(r.i, null);
    else r.arr[r.i] = null;
  }
  return true;
}

/* Replace what is in hand with a different item, one for one — the bucket. */
function swapHeld(inv, id, count) {
  const r = heldRef(inv);
  if (!r) return false;
  if ((r.stack ? r.stack.count || 1 : 0) > 1) {
    takeHeld(inv, 1);
    return give(inv, id, count || 1) === 0;
  }
  const next = { id, count: count || 1 };
  if (typeof inv.setSlot === 'function') inv.setSlot(r.i, next);
  else r.arr[r.i] = next;
  return true;
}

/* Returns how many did not fit. */
function give(inv, id, count) {
  if (!inv || !id || count <= 0) return count;
  const left = typeof inv.add === 'function' ? inv.add(id, count) : count;
  return typeof left === 'number' ? Math.max(0, left) : 0;
}

/*
 * Tools wear out. A definition with no `durability` is a block or a lump of
 * coal and simply never does.
 */
function damageHeld(inv, n) {
  const r = heldRef(inv);
  if (!r || !r.stack) return false;
  const def = itemDef(r.stack.id);
  const max = def && def.durability;
  if (!max || max <= 0) return false;
  r.stack.damage = (r.stack.damage || 0) + n;
  if (r.stack.damage < max) return false;
  takeHeld(inv, 1);
  return true;                       /* broke */
}

/* ------------------------------------------------------------------ *
 * Orientation
 *
 * Logs take the axis of the face they were placed against; furnaces, chests
 * and carved pumpkins face the player. The registry carries one id per block
 * and no state nibble, so a rotated variant only exists when someone adds the
 * row for it — until then these resolve back to the plain block, and this is
 * the single place that has to change when the rows arrive.
 * ------------------------------------------------------------------ */

function axisOfFace(face) {
  if (!face) return 'y';
  if (face[0]) return 'x';
  if (face[2]) return 'z';
  return 'y';
}

/* Which way the player faces, as the direction they are looking *along*. */
function facingOfYaw(yaw) {
  /* Yaw 0 looks toward +Z (south) and grows turning left, toward +X (east). */
  const q = Math.round(yaw / (Math.PI / 2)) & 3;
  return ['south', 'east', 'north', 'west'][q];
}

function orientedId(id, face, yaw) {
  const name = blockDef(id).name;
  if (name.endsWith('_log')) {
    const v = byName(name + '_' + axisOfFace(face));
    return v || id;
  }
  if (name === 'furnace' || name === 'chest' || name === 'carved_pumpkin' || name === 'jack_o_lantern') {
    /* The front points back at whoever placed it, so it is the side they can
     * see without walking round. */
    const opposite = { south: 'north', north: 'south', east: 'west', west: 'east' };
    const v = byName(name + '_' + opposite[facingOfYaw(yaw)]);
    return v || id;
  }
  return id;
}

/* ------------------------------------------------------------------ *
 * Boxes
 * ------------------------------------------------------------------ */

function boxesOverlap(a, b) {
  return a.minX < b.maxX && a.maxX > b.minX
    && a.minY < b.maxY && a.maxY > b.minY
    && a.minZ < b.maxZ && a.maxZ > b.minZ;
}

function entityBox(e, out) {
  if (!e) return null;
  if (typeof e.aabb === 'function') return e.aabb(out);
  const p = e.pos;
  if (!p) return null;
  const hw = (e.width || 0.6) * 0.5;
  const h = e.height || 1.8;
  const b = out || {};
  b.minX = p.x - hw; b.maxX = p.x + hw;
  b.minY = p.y; b.maxY = p.y + h;
  b.minZ = p.z - hw; b.maxZ = p.z + hw;
  return b;
}

const cellBox = { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 };
const scratchBox = {};

function cellAABB(x, y, z) {
  cellBox.minX = x; cellBox.maxX = x + 1;
  cellBox.minY = y; cellBox.maxY = y + 1;
  cellBox.minZ = z; cellBox.maxZ = z + 1;
  return cellBox;
}

/* ------------------------------------------------------------------ *
 * ItemEntity
 *
 * A quarter-block cube that falls, bobs, spins, floats and eventually gives
 * up. It is a real physics body rather than a marker, because the moment a
 * drop can roll off a ledge or wash down a stream the world starts behaving
 * like a place rather than a grid.
 * ------------------------------------------------------------------ */

export class ItemEntity {
  constructor(x, y, z, item, count = 1, delay = PICKUP_DELAY) {
    this.pos = { x, y, z };          /* feet-centre of the little cube */
    this.vel = { x: 0, y: 0, z: 0 };
    this.item = item;
    this.count = count;
    this.age = 0;
    this.pickupDelay = delay;
    this.dead = false;
    this.onGround = false;
    this.inWater = false;

    /* Read by the renderer; kept here so it does not have to invent a clock. */
    this.bob = 0;
    this.spin = 0;
  }

  aabb(out) {
    const b = out || {};
    const h = ITEM_SIZE * 0.5;
    b.minX = this.pos.x - h; b.maxX = this.pos.x + h;
    b.minY = this.pos.y; b.maxY = this.pos.y + ITEM_SIZE;
    b.minZ = this.pos.z - h; b.maxZ = this.pos.z + h;
    return b;
  }

  /* Where the sprite's centre is drawn, bob included. */
  centreY() { return this.pos.y + ITEM_SIZE * 0.5 + this.bob; }

  toss(dx, dy, dz) {
    this.vel.x = dx;
    this.vel.y = dy;
    this.vel.z = dz;
    return this;
  }

  update(dt, world, player) {
    if (this.dead) return;
    this.age += dt;
    if (this.pickupDelay > 0) this.pickupDelay -= dt;
    if (this.age > ITEM_DESPAWN) { this.dead = true; return; }

    this.spin += dt * 1.4;
    this.bob = Math.sin(this.age * 3) * 0.05;

    const cy = this.pos.y + ITEM_SIZE * 0.5;
    const inside = world.getBlock(Math.floor(this.pos.x), Math.floor(cy), Math.floor(this.pos.z));
    this.inWater = inside === BLOCK.WATER;

    if (this.inWater) {
      /* Buoyancy plus heavy drag: an item in a river drifts and surfaces
       * rather than sinking out of reach at the bottom of it. */
      this.vel.y += (ITEM_WATER_LIFT - ITEM_GRAVITY) * dt;
      const k = Math.pow(0.12, dt);
      this.vel.x *= k;
      this.vel.z *= k;
      this.vel.y *= Math.pow(0.4, dt);
    } else {
      this.vel.y -= ITEM_GRAVITY * dt;
    }

    /* Drawn to a player who is close enough to collect it. The pull is on the
     * velocity rather than the position so it still arcs over a fence. */
    if (player && this.pickupDelay <= 0) {
      const dx = player.pos.x - this.pos.x;
      const dy = (player.pos.y + 0.6) - cy;
      const dz = player.pos.z - this.pos.z;
      const d = Math.hypot(dx, dy, dz);
      if (d < ATTRACT_RANGE && d > 1e-4) {
        const pull = (1 - d / ATTRACT_RANGE) * 14 * dt;
        this.vel.x += (dx / d) * pull;
        this.vel.y += (dy / d) * pull;
        this.vel.z += (dz / d) * pull;
      }
    }

    const r = moveAABB(world, this.aabb(scratchBox), this.vel, dt);
    this.pos.x = r.x;
    this.pos.y = r.y;
    this.pos.z = r.z;
    this.onGround = r.onGround;

    if (r.collidedX) this.vel.x = 0;
    if (r.collidedZ) this.vel.z = 0;
    if (r.collidedY) this.vel.y = 0;
    if (this.onGround) {
      const k = Math.pow(ITEM_DRAG, dt);
      this.vel.x *= k;
      this.vel.z *= k;
      if (this.vel.y < 0) this.vel.y = 0;
    }
    if (this.pos.y < -8) this.dead = true;
  }

  /* Same item, and room in the stack. Age is checked by the caller. */
  canMerge(other) {
    return !this.dead && !other.dead
      && other.item === this.item
      && this.count + other.count <= stackLimit(this.item);
  }
}

/* ------------------------------------------------------------------ *
 * Interaction
 * ------------------------------------------------------------------ */

export class Interaction {
  constructor(world, player, audio, particles) {
    this.world = world;
    this.player = player;
    this.audio = audio || null;
    this.particles = particles || null;

    /* Drops on the floor. The renderer walks this list every frame. */
    this.items = [];

    /* Mining. `target` is the cell the progress belongs to. */
    this.progress = 0;
    this.stage = -1;
    this.target = null;
    this.mineCooldown = 0;

    this.placeCooldown = 0;
    this.useCooldown = 0;

    /* Eating, and anything else with a wind-up. */
    this.using = 0;
    this.useItem = 0;

    /* Lit TNT, which keeps its block until it goes off. */
    this.fuses = [];

    /* Optional: main.js keeps its mob list outside the world, and a block may
     * not be placed inside one of those either. Left null when nobody sets it,
     * in which case world.entities is the whole population. */
    this.mobs = null;

    /* The event surface. Assign the properties for one listener, or call
     * on() for several; the HUD uses the first and never has to poll. */
    this.onBreak = null;
    this.onPlace = null;
    this.onPickup = null;
    this.onUse = null;
    this.onOpen = null;
    this._listeners = new Map();
  }

  /* Returns an unsubscribe function, so a screen that comes and goes can let
   * go of its handler without knowing who else is listening. */
  on(type, fn) {
    if (typeof fn !== 'function') return () => {};
    let list = this._listeners.get(type);
    if (!list) { list = []; this._listeners.set(type, list); }
    list.push(fn);
    return () => {
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    };
  }

  _emit(type, a, b, c) {
    const direct = this['on' + type[0].toUpperCase() + type.slice(1)];
    if (typeof direct === 'function') direct(a, b, c);
    const list = this._listeners.get(type);
    if (list) for (const fn of list) fn(a, b, c);
  }

  /* ---------------------------------------------------------------- *
   * The tick
   * ---------------------------------------------------------------- */

  /*
   * `hit` is the block under the crosshair, raycast by the caller once per
   * frame and shared with the renderer so the outline, the cracks and the
   * mining all agree about which cell is being looked at. `env` completes the
   * signature every ticker in the game takes; nothing here reads it yet.
   */
  update(dt, hit, input, env) {
    if (!(dt > 0)) return;
    const player = this.player;
    if (!player || player.dead) { this._reset(); this._updateItems(dt); return; }

    this.placeCooldown = Math.max(0, this.placeCooldown - dt);
    this.useCooldown = Math.max(0, this.useCooldown - dt);
    this.mineCooldown = Math.max(0, this.mineCooldown - dt);

    const mining = !!input && input.mineHeld();
    /* Spent rather than peeked at: simulation runs at 20 Hz and a slow frame
     * steps it several times, so an edge that stayed true would place a block
     * on each of those catch-up ticks and bypass the cooldown entirely. */
    const placeEdge = !!input && input.consumePlace();
    /* A touch tap reports the edge and nothing else — there is no frame in
     * which the button was held — so the edge has to count as a press. */
    const placing = placeEdge || (!!input && input.placeHeld());

    this._mine(dt, hit, mining);
    this._use(dt, hit, placing, placeEdge);
    this._tickFuses(dt);
    this._updateItems(dt);

    player.swinging = mining || this.using > 0;
  }

  /* ---------------------------------------------------------------- *
   * Mining
   * ---------------------------------------------------------------- */

  _mine(dt, hit, mining) {
    const player = this.player;
    const inv = player.inventory;

    if (!mining || !hit || this.using > 0) { this._reset(); return; }

    /* Progress belongs to the cell. Glancing off it, even for one frame,
     * throws the work away — which is what stops a player from clearing a
     * wall by waving the crosshair across it. */
    if (!this.target || this.target.x !== hit.x || this.target.y !== hit.y || this.target.z !== hit.z) {
      this.target = { x: hit.x, y: hit.y, z: hit.z };
      this.progress = 0;
    }

    const def = blockDef(hit.id);
    if (def.hardness < 0 && player.mode !== 'creative') { this.stage = -1; return; }

    if (player.mode === 'creative') {
      if (this.mineCooldown > 0) return;
      this.mineCooldown = CREATIVE_REPEAT;
      this.breakBlock(hit.x, hit.y, hit.z);
      return;
    }

    const item = heldId(inv);
    const seconds = breakTime(item, hit.id);
    if (seconds === 0) {
      this.breakBlock(hit.x, hit.y, hit.z);
      return;
    }
    if (!Number.isFinite(seconds) || seconds < 0) { this.stage = -1; return; }

    this.progress += dt / seconds;
    if (this.progress >= 1) {
      this.breakBlock(hit.x, hit.y, hit.z);
      return;
    }
    this.stage = clamp(Math.floor(this.progress * 10), 0, 9);
  }

  _reset() {
    this.progress = 0;
    this.stage = -1;
    this.target = null;
  }

  /*
   * Remove a block and settle everything that follows from it: the sound, the
   * puff, the wear on the tool, the hunger it cost and the item it leaves.
   * Public because a mob explosion breaks blocks by exactly these rules.
   */
  breakBlock(x, y, z, drop = true) {
    const world = this.world;
    const player = this.player;
    const id = world.getBlock(x, y, z);
    if (!id) { this._reset(); return false; }

    const def = blockDef(id);
    if (def.hardness < 0 && player.mode !== 'creative') { this._reset(); return false; }

    world.setBlock(x, y, z, BLOCK.AIR);
    this._puff(x, y, z, id);
    this._sound('dig', def.sound);

    if (player.mode !== 'creative') {
      player.onMined();
      const inv = player.inventory;
      const item = heldId(inv);
      if (item && itemDef(item) && itemDef(item).durability) {
        if (damageHeld(inv, 1)) this._sound('dig', 'wood');
      }
      if (drop && canHarvest(item, id)) {
        for (const d of dropsOf(def)) this.spawnDrop(x + 0.5, y + 0.25, z + 0.5, d.item, d.count);
        /* Ores pay experience on the spot — but only the ones that drop their
         * mineral rather than themselves, which is Minecraft's own rule: coal
         * pays, iron does not, because iron is paid at the furnace. */
        const xp = ORE_XP[def.name];
        if (xp && player.addXP) player.addXP(xp[0] + ((Math.random() * (xp[1] - xp[0] + 1)) | 0));
      }
    }

    this._emit('break', { x, y, z, id, def });
    this._reset();
    return true;
  }

  /* ---------------------------------------------------------------- *
   * Placing and using
   *
   * One button does both, and which one it does depends entirely on what is
   * in hand and what is under the crosshair — food eats, a bucket pours, a
   * lighter lights, a workbench opens, and only a block that is none of those
   * things gets placed.
   * ---------------------------------------------------------------- */

  _use(dt, hit, placing, placeEdge) {
    const player = this.player;
    const inv = player.inventory;
    const item = heldId(inv);
    const def = item ? itemDef(item) : null;

    /* Eating, once started, runs to completion or is abandoned. */
    if (this.using > 0) {
      if (!placing || heldId(inv) !== this.useItem) { this._stopUsing(); return; }
      this.using += dt;
      player.eating = true;
      player.useProgress = clamp(this.using / EAT_TIME, 0, 1);
      if (this.using % 0.25 < dt) this._puff(player.pos.x, player.pos.y + 1.3, player.pos.z, 0);
      if (this.using >= EAT_TIME) {
        if (player.eat(this.useItem)) {
          takeHeld(inv, 1);
          this._sound('place', 'grass');
          this._emit('use', { item: this.useItem, kind: 'eat' });
        }
        this._stopUsing();
        this.useCooldown = USE_COOLDOWN;
      }
      return;
    }
    player.eating = false;

    if (!placing) return;
    if (!placeEdge && this.placeCooldown > 0) return;
    if (this.useCooldown > 0) return;

    /* A window under the crosshair beats everything in hand. */
    if (hit && this._openWindow(hit)) return;

    if (!def) return;
    const name = def.name || '';

    if ((def.food || 0) > 0 && this._startEating(item)) return;
    if (name === 'bucket' || name === 'water_bucket' || name === 'lava_bucket') {
      if (this._useBucket(item, name, hit)) return;
    }
    if (name === 'flint_and_steel' && hit) {
      if (this._light(hit)) return;
    }
    if (isBlockItem(item)) this._place(hit, item);
  }

  _startEating(item) {
    const player = this.player;
    if (player.mode === 'creative') return false;
    const def = itemDef(item);
    if (player.hunger >= 20 && !(def && def.alwaysEdible)) return false;
    this.using = 1e-6;
    this.useItem = item;
    player.eating = true;
    player.useProgress = 0;
    return true;
  }

  _stopUsing() {
    this.using = 0;
    this.useItem = 0;
    this.player.eating = false;
    this.player.useProgress = 0;
  }

  /* ---------------------------------------------------------------- *
   * Placing a block
   * ---------------------------------------------------------------- */

  _place(hit, item) {
    if (!hit) return false;
    const world = this.world;
    const player = this.player;
    const blockId = blockOf(item);
    if (!blockId) return false;

    const tx = hit.x + (hit.face ? hit.face[0] : 0);
    const ty = hit.y + (hit.face ? hit.face[1] : 0);
    const tz = hit.z + (hit.face ? hit.face[2] : 0);

    if (!isReplaceable(world.getBlock(tx, ty, tz))) return false;
    if (this._occupied(tx, ty, tz)) return false;

    const placed = orientedId(blockId, hit.face, player.yaw);
    world.setBlock(tx, ty, tz, placed);
    const def = blockDef(placed);
    this._sound('place', def.sound);
    if (player.mode !== 'creative') takeHeld(player.inventory, 1);

    this.placeCooldown = PLACE_COOLDOWN;
    this._emit('place', { x: tx, y: ty, z: tz, id: placed, def });
    return true;
  }

  /*
   * Is anything standing where the block would go? The player is checked
   * first because they are the one who will be angry about it, then every
   * mob, because burying a cow is not a build technique either.
   */
  _occupied(x, y, z) {
    const box = cellAABB(x, y, z);
    if (boxesOverlap(this.player.aabb(scratchBox), box)) return true;

    const lists = [this.world.entities, this.mobs];
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const e of list) {
        if (!e || e.dead || e instanceof ItemEntity) continue;
        const eb = entityBox(e, scratchBox);
        if (eb && boxesOverlap(eb, box)) return true;
      }
    }
    return false;
  }

  /* ---------------------------------------------------------------- *
   * Buckets, lighters and windows
   * ---------------------------------------------------------------- */

  _useBucket(item, name, hit) {
    const world = this.world;
    const inv = this.player.inventory;

    if (name === 'bucket') {
      /* world.raycast walks straight through fluids — a bucket is the one
       * thing that wants to stop at them, so it gets its own short march. */
      const f = this._fluidUnderCrosshair();
      if (!f) return false;
      world.setBlock(f.x, f.y, f.z, BLOCK.AIR);
      const filled = itemByName(f.id === BLOCK.LAVA ? 'lava_bucket' : 'water_bucket');
      if (filled) swapHeld(inv, filled, 1);
      this._sound('place', 'liquid');
      this.useCooldown = USE_COOLDOWN;
      this._emit('use', { item, kind: 'fill' });
      return true;
    }

    if (!hit) return false;
    const tx = hit.x + (hit.face ? hit.face[0] : 0);
    const ty = hit.y + (hit.face ? hit.face[1] : 0);
    const tz = hit.z + (hit.face ? hit.face[2] : 0);
    if (!isReplaceable(world.getBlock(tx, ty, tz))) return false;

    world.setBlock(tx, ty, tz, name === 'lava_bucket' ? BLOCK.LAVA : BLOCK.WATER);
    const empty = itemByName('bucket');
    if (this.player.mode !== 'creative' && empty) swapHeld(inv, empty, 1);
    this._sound('place', 'liquid');
    this.useCooldown = USE_COOLDOWN;
    this._emit('use', { item, kind: 'pour', x: tx, y: ty, z: tz });
    return true;
  }

  _fluidUnderCrosshair() {
    const world = this.world;
    const eye = this.player.eyePos();
    const dir = this.player.forward();
    const reach = this.player.reach || 4.5;
    let lx = NaN, ly = NaN, lz = NaN;
    for (let t = 0; t <= reach; t += 0.08) {
      const x = Math.floor(eye[0] + dir[0] * t);
      const y = Math.floor(eye[1] + dir[1] * t);
      const z = Math.floor(eye[2] + dir[2] * t);
      if (x === lx && y === ly && z === lz) continue;
      lx = x; ly = y; lz = z;
      const id = world.getBlock(x, y, z);
      if (id === BLOCK.WATER || id === BLOCK.LAVA) return { x, y, z, id };
      if (id !== BLOCK.AIR && blockDef(id).solid) return null;
    }
    return null;
  }

  /* Flint and steel on TNT. The block stays put and starts ticking, which
   * saves the renderer an entity it would otherwise have to know about. */
  _light(hit) {
    if (hit.id !== BLOCK.TNT) return false;
    for (const f of this.fuses) {
      if (f.x === hit.x && f.y === hit.y && f.z === hit.z) return false;
    }
    this.fuses.push({ x: hit.x, y: hit.y, z: hit.z, t: TNT_FUSE, puff: 0 });
    this._sound('place', 'wood');
    const item = heldId(this.player.inventory);
    if (this.player.mode !== 'creative') damageHeld(this.player.inventory, 1);
    this.useCooldown = USE_COOLDOWN;
    this._emit('use', { item, kind: 'ignite', x: hit.x, y: hit.y, z: hit.z });
    return true;
  }

  _tickFuses(dt) {
    for (let i = this.fuses.length - 1; i >= 0; i--) {
      const f = this.fuses[i];
      f.t -= dt;
      f.puff -= dt;
      if (f.puff <= 0) { f.puff = 0.15; this._puff(f.x + 0.5, f.y + 1.1, f.z + 0.5, BLOCK.TNT); }
      if (this.world.getBlock(f.x, f.y, f.z) !== BLOCK.TNT) { this.fuses.splice(i, 1); continue; }
      if (f.t > 0) continue;
      this.fuses.splice(i, 1);
      this.explode(f.x + 0.5, f.y + 0.5, f.z + 0.5, TNT_POWER);
    }
  }

  /*
   * A spherical bite out of the world. Blocks resist by hardness, which is a
   * cheap stand-in for Minecraft's blast resistance and puts obsidian and
   * bedrock on the right side of the line; a quarter of what breaks drops,
   * because an explosion that returned everything would be a free quarry.
   */
  explode(x, y, z, power = TNT_POWER) {
    const world = this.world;
    const r = Math.ceil(power);
    for (let dy = -r; dy <= r; dy++) {
      for (let dz = -r; dz <= r; dz++) {
        for (let dx = -r; dx <= r; dx++) {
          const d = Math.hypot(dx, dy, dz);
          if (d > power) continue;
          const bx = Math.floor(x) + dx, by = Math.floor(y) + dy, bz = Math.floor(z) + dz;
          const id = world.getBlock(bx, by, bz);
          if (!id) continue;
          const def = blockDef(id);
          if (def.hardness < 0 || def.hardness > 20) continue;
          const strength = power - d - def.hardness * 0.25;
          if (strength <= 0) continue;
          world.setBlock(bx, by, bz, BLOCK.AIR);
          if (Math.random() < 0.25) {
            for (const drop of dropsOf(def)) this.spawnDrop(bx + 0.5, by + 0.3, bz + 0.5, drop.item, drop.count);
          }
        }
      }
    }

    const p = this.player;
    const pd = Math.hypot(p.pos.x - x, p.pos.y + 0.9 - y, p.pos.z - z);
    if (pd < power * 2) {
      const hurt = (1 - pd / (power * 2)) * power * 3.5;
      if (hurt > 0) p.damage(hurt, 'explosion', { x, y, z });
      if (typeof p.knockback === 'function') p.knockback(p.pos.x - x, p.pos.z - z, 1 - pd / (power * 2));
    }
    this._puff(x, y, z, BLOCK.TNT);
    this._sound('dig', 'stone');
    this._emit('use', { kind: 'explode', x, y, z, power });
  }

  /* Crafting tables, furnaces and chests open instead of being built on. */
  _openWindow(hit) {
    const name = blockDef(hit.id).name;
    if (name !== 'crafting_table' && name !== 'furnace' && name !== 'chest') return false;
    if (this.player.sneaking) return false;   /* sneak-place onto a workbench */
    this.useCooldown = USE_COOLDOWN;
    this._sound('place', 'wood');
    this._emit('open', name, { x: hit.x, y: hit.y, z: hit.z });
    return true;
  }

  /* ---------------------------------------------------------------- *
   * Drops
   * ---------------------------------------------------------------- */

  spawnDrop(x, y, z, item, count = 1) {
    if (!item || count <= 0) return null;
    if (this.player.mode === 'creative') {
      /* Creative never drops from mining, but a command or an explosion can
       * still hand something over; it goes straight to the bag. */
      give(this.player.inventory, item, count);
      return null;
    }
    const e = new ItemEntity(x, y, z, item, count);
    e.toss((Math.random() - 0.5) * 1.6, 1.6 + Math.random() * 0.6, (Math.random() - 0.5) * 1.6);
    this.items.push(e);
    return e;
  }

  _updateItems(dt) {
    const world = this.world;
    const player = this.player;
    const list = this.items;

    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      e.update(dt, world, player);
      if (e.dead) { list.splice(i, 1); continue; }

      /* Merge before pickup, so a pile that has settled arrives as one stack
       * rather than as forty separate toasts. */
      if (e.age > 0.5) {
        for (let j = i - 1; j >= 0; j--) {
          const o = list[j];
          if (o.age <= 0.5 || !o.canMerge(e)) continue;
          if (Math.hypot(o.pos.x - e.pos.x, o.pos.y - e.pos.y, o.pos.z - e.pos.z) > MERGE_RANGE) continue;
          o.count += e.count;
          o.pickupDelay = Math.max(o.pickupDelay, e.pickupDelay);
          e.dead = true;
          break;
        }
        if (e.dead) { list.splice(i, 1); continue; }
      }

      if (e.pickupDelay > 0 || player.dead) continue;
      const d = Math.hypot(
        player.pos.x - e.pos.x,
        (player.pos.y + 0.6) - (e.pos.y + ITEM_SIZE * 0.5),
        player.pos.z - e.pos.z,
      );
      if (d > PICKUP_RANGE) continue;

      const left = give(player.inventory, e.item, e.count);
      const taken = e.count - left;
      if (taken <= 0) { e.pickupDelay = 0.5; continue; }
      e.count = left;
      this._sound('pop', null);
      this._emit('pickup', displayName(e.item), taken, e.item);
      if (e.count <= 0) { e.dead = true; list.splice(i, 1); }
    }
  }

  /* ---------------------------------------------------------------- *
   * Output
   *
   * Audio and particles are optional collaborators: the game has to be
   * playable in a smoke test that constructs neither.
   * ---------------------------------------------------------------- */

  _sound(kind, mat) {
    const a = this.audio;
    if (!a) return;
    if (kind === 'pop') {
      if (typeof a.pickup === 'function') a.pickup();
      else if (typeof a.place === 'function') a.place('cloth');
      return;
    }
    if (typeof a[kind] === 'function') a[kind](mat || 'stone');
  }

  _puff(x, y, z, id) {
    const p = this.particles;
    if (!p) return;
    if (typeof p.blockBreak === 'function') p.blockBreak(x, y, z, id);
    else if (typeof p.burst === 'function') p.burst(x, y, z, id);
    else if (typeof p.emit === 'function') p.emit(x, y, z, id);
  }
}

/* ------------------------------------------------------------------ *
 * What a block leaves behind
 *
 * `drop: null` means the block itself, `''` means nothing at all, and any
 * other string names a different item — the three cases blocks.js encodes and
 * the only place they are unpacked.
 * ------------------------------------------------------------------ */

function dropsOf(def) {
  if (def.drop === '') return [];
  const name = def.drop == null ? def.name : def.drop;
  const item = itemByName(name);
  if (!item) return [];
  const range = def.dropCount || [1, 1];
  const lo = range[0] | 0;
  const hi = Math.max(lo, range[1] | 0);
  const count = lo + Math.floor(Math.random() * (hi - lo + 1));
  return count > 0 ? [{ item, count }] : [];
}
