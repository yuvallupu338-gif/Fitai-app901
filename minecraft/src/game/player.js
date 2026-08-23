/*
 * player.js — the body the camera is attached to.
 *
 * Almost everything in this file is a constant, and that is the point. "Feels
 * like Minecraft" is not a vibe you can tune your way into from arbitrary
 * numbers; it is 4.317 m/s of walking, a jump that clears exactly one and a
 * quarter blocks, and a horizontal velocity that keeps 54.6% of itself every
 * tick so that letting go of W coasts for about a third of a second. Change
 * any one of those and the game reads as a different game, so they are named,
 * sourced and left alone.
 *
 * The tick and the frame are deliberately separate. `update` is the whole
 * simulation — movement, collision, water, hunger, damage — and main.js runs
 * it at a fixed 20 tps because every one of those constants is expressed per
 * tick and a variable timestep would make hunger drain faster on a fast
 * machine. `updateCamera` is mouse look, view bob and the sprint FOV kick, and
 * runs once per rendered frame, because a camera quantised to 50 ms feels
 * broken in a way no amount of correct physics can hide.
 *
 * Vertical motion follows Minecraft's tick order exactly — move, then gravity,
 * then drag — because that ordering is what turns 8.4 m/s and 32 m/s² into a
 * 1.25-block jump and a 78.4 m/s terminal velocity. Integrating "properly"
 * gives 1.10 blocks and a player who cannot jump onto a block.
 */

import { clamp, damp, DEG } from '../core/math.js';
import { BLOCK, blockDef } from '../world/blocks.js';
import { blockShapes, isInLiquid, liquidDepth, moveAABB, stepUp } from './physics.js';
import { Inventory } from './inventory.js';
import { itemDef } from './items.js';

/* ------------------------------------------------------------------ *
 * The numbers
 * ------------------------------------------------------------------ */

const WIDTH = 0.6;
const HEIGHT = 1.8;
const SNEAK_HEIGHT = 1.5;
const HALF = WIDTH / 2;
const EYE_STAND = 1.62;
const EYE_SNEAK = 1.27;

const SPEED_WALK = 4.317;
const SPEED_SPRINT = 5.612;
const SPEED_SNEAK = 1.295;
const SPEED_SWIM = 2.2;
const SPEED_FLY = 10.89;
const SPEED_FLY_SPRINT = 21.78;

const GRAVITY = 32;                  /* m/s², 0.08 blocks per tick per tick   */
const TERMINAL = 78.4;               /* what 0.98 drag settles gravity into   */
const JUMP_VELOCITY = 8.4;           /* 0.42 blocks/tick -> 1.25 blocks high   */
const SPRINT_JUMP_BOOST = 4.0;       /* Minecraft's 0.2 blocks/tick forward    */

/* Per-tick multipliers. `frictionFor` raises them to the power of the tick
 * count in dt so a half-speed tick does not double the friction. */
const FRICTION_GROUND = 0.546;       /* 0.6 slipperiness x 0.91 air           */
const FRICTION_AIR = 0.91;
const FRICTION_FLY = 0.91;
const DRAG_VERTICAL = 0.98;
const DRAG_WATER = 0.8;
const DRAG_LAVA = 0.5;

/* Minecraft's raw input constants are 0.1 on the ground and 0.02 in the air.
 * The ratio is the whole story: airborne you may steer, and just barely
 * out-accelerate a walk, but you cannot turn a fall into a sprint. */
const AIR_CONTROL = 0.02 / 0.1;

const WATER_GRAVITY = 8;             /* gravity minus buoyancy, m/s²          */
const SWIM_UP = 16;                  /* upward accel while jump is held       */

const MAX_HEALTH = 20;
const MAX_HUNGER = 20;
const MAX_AIR = 300;                 /* ticks: 15 seconds of breath           */
const INVULN = 0.5;

const EXHAUSTION_PER_UNIT = 4.0;     /* one saturation, then one haunch       */
const EXH_WALK = 0.01;               /* per metre                             */
const EXH_SPRINT = 0.1;
const EXH_JUMP = 0.05;
const EXH_MINE = 0.005;
const EXH_DAMAGE = 0.1;
const EXH_REGEN = 6.0;

const FALL_SAFE = 3;                 /* blocks fallen for free                */
const REGEN_PERIOD = 4;              /* seconds per heart of natural regen    */
const STARVE_PERIOD = 4;
const DROWN_PERIOD = 0.5;            /* 2 damage a second at zero air         */
const LAVA_PERIOD = 0.5;             /* 2 damage twice a second: 4 a second   */
const BURN_PERIOD = 1;
const BURN_SECONDS = 15;

const PITCH_LIMIT = 89.9 * DEG;
const BASE_SENSITIVITY = 0.0022;     /* radians per pixel at sensitivity 1    */
const DOUBLE_TAP = 0.3;

const BOB_RATE = 1.1;                /* bob cycles per metre walked           */
const STEP_DISTANCE = 2.1;           /* metres between footsteps              */

const REACH_SURVIVAL = 4.5;
const REACH_CREATIVE = 5.0;

/* Damage that the world does rather than something else in it. These ignore
 * the post-hit invulnerability window; standing in lava is not a hit you can
 * out-tick, which is also how Minecraft rules it. */
const ENVIRONMENTAL = new Set(['lava', 'fire', 'drown', 'starve', 'void', 'cactus']);

/* ------------------------------------------------------------------ *
 * Reading the input object
 *
 * input.js is another module and this one must not care which shape it
 * settled on: `keys` may be a Set or a plain object, edge-triggered presses
 * may live in `pressed` or behind `hit()`, and mouse deltas may arrive raw in
 * pixels or pre-scaled into radians. These four functions are the only place
 * that has to know.
 * ------------------------------------------------------------------ */

function held(input, code) {
  if (!input) return false;
  if (typeof input.down === 'function') return input.down(code);
  const k = input.keys;
  if (!k) return false;
  return typeof k.has === 'function' ? k.has(code) : !!k[code];
}

function tapped(input, code) {
  if (!input) return false;
  if (typeof input.hit === 'function') return input.hit(code);
  const p = input.pressed;
  if (!p) return false;
  return typeof p.has === 'function' ? p.has(code) : !!p[code];
}

const look = [0, 0];

/*
 * Mouse and touch look, consumed. Accumulators have to be drained by whoever
 * reads them or the camera keeps spinning after the hand stops; input.js may
 * also clear them itself at the end of a frame, and clearing twice is free.
 */
function takeLook(input, sensitivity, invertY) {
  look[0] = 0;
  look[1] = 0;
  if (!input) return look;

  const m = input.mouse;
  if (m && (typeof m.dx === 'number' || typeof m.dy === 'number')) {
    look[0] = (m.dx || 0) * BASE_SENSITIVITY * sensitivity;
    look[1] = (m.dy || 0) * BASE_SENSITIVITY * sensitivity;
    m.dx = 0;
    m.dy = 0;
  } else if (typeof input.lookX === 'number' || typeof input.lookY === 'number') {
    /* Already radians — input.js applied its own sensitivity. */
    look[0] = input.lookX || 0;
    look[1] = input.lookY || 0;
    input.lookX = 0;
    input.lookY = 0;
  }
  if (invertY) look[1] = -look[1];
  return look;
}

/*
 * Movement intent as two axes in [-1, 1]: forward and strafe-right. Keys are
 * asked first and the analogue pair second, because the on-screen stick in
 * index.html has no key behind it while every other touch control does, and
 * reading both at once would let a stray stick value fight the keyboard.
 */
function axesOf(input, out) {
  out.f = 0;
  out.s = 0;
  if (!input) return out;

  if (held(input, 'KeyW') || held(input, 'ArrowUp')) out.f += 1;
  if (held(input, 'KeyS') || held(input, 'ArrowDown')) out.f -= 1;
  if (held(input, 'KeyD') || held(input, 'ArrowRight')) out.s += 1;
  if (held(input, 'KeyA') || held(input, 'ArrowLeft')) out.s -= 1;

  if (out.f === 0 && out.s === 0) {
    out.f = clamp(input.moveZ || 0, -1, 1);
    out.s = clamp(input.moveX || 0, -1, 1);
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

function frictionFor(base, dt) { return Math.pow(base, dt * 20); }

/* Experience needed to leave this level, Minecraft's three-piece curve. */
function xpToNext(level) {
  if (level <= 15) return 2 * level + 7;
  if (level <= 30) return 5 * level - 38;
  return 9 * level - 158;
}

/* ------------------------------------------------------------------ *
 * Player
 * ------------------------------------------------------------------ */

export class Player {
  constructor(spawn = { x: 0.5, y: 80, z: 0.5 }, mode = 'survival') {
    this.pos = { x: spawn.x, y: spawn.y, z: spawn.z };
    this.vel = { x: 0, y: 0, z: 0 };
    this.spawn = { x: spawn.x, y: spawn.y, z: spawn.z };
    this.yaw = 0;
    this.pitch = 0;

    this.mode = mode;
    this.onGround = false;
    this.sneaking = false;
    this.sprinting = false;
    this.flying = false;
    this.inWater = false;
    this.inLava = false;
    this.submerged = false;
    this.waterDepth = 0;

    this.health = MAX_HEALTH;
    this.hunger = MAX_HUNGER;
    this.saturation = 5;
    this.exhaustion = 0;
    this.air = MAX_AIR;
    this.burning = 0;
    this.invulnTime = 0;
    this.hurtTime = 0;           /* counts down the red flash for the HUD     */
    this.fallDistance = 0;
    this.dead = false;
    this.deathCause = null;

    this.xp = 0;                 /* progress inside the current level         */
    this.level = 0;
    this.xpBar = 0;

    this.inventory = new Inventory();
    this.reach = mode === 'creative' ? REACH_CREATIVE : REACH_SURVIVAL;

    /* Camera state. `eyeHeight` is smoothed rather than switched so crouching
     * is a duck, not a teleport. */
    this.eyeHeight = EYE_STAND;
    this.bob = { x: 0, y: 0, z: 0 };
    this.roll = 0;
    this.bobPhase = 0;
    this.bobStrength = 0;
    this.fovMul = 1;
    this.sensitivity = 1;
    this.invertY = false;

    /* Things main.js, audio.js and the HUD read after a tick. Cleared at the
     * top of every `update`, so a listener that misses one has missed it. */
    this.events = [];

    this.age = 0;
    this.walked = 0;
    this.stepAccum = 0;

    this._axes = { f: 0, s: 0 };
    this._box = { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 };
    this._probe = { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 };
    this._shapes = [];
    this._res = {};
    this._wish = { x: 0, z: 0 };
    this.jumping = false;
    this._jumpHeld = false;
    this._lastJumpTap = -10;
    this._lastForwardTap = -10;
    this._regenTimer = 0;
    this._starveTimer = 0;
    this._drownTimer = 0;
    this._lavaTimer = 0;
    this._fireTimer = 0;
  }

  /* ---------------------------------------------------------------- *
   * Geometry
   * ---------------------------------------------------------------- */

  get height() { return this.sneaking ? SNEAK_HEIGHT : HEIGHT; }

  /* The collision box, in world coordinates. `out` is filled when given. */
  aabb(out) {
    const b = out || {};
    b.minX = this.pos.x - HALF;
    b.maxX = this.pos.x + HALF;
    b.minY = this.pos.y;
    b.maxY = this.pos.y + this.height;
    b.minZ = this.pos.z - HALF;
    b.maxZ = this.pos.z + HALF;
    return b;
  }

  /* Where the player looks from, without the bob: a ray cast from a bobbing
   * eye would make the block under the crosshair flicker. */
  eyePos() {
    return [this.pos.x, this.pos.y + this.eyeHeight, this.pos.z];
  }

  /* Where the camera is, bob included. The renderer wants this one. */
  cameraPos() {
    return [
      this.pos.x + this.bob.x,
      this.pos.y + this.eyeHeight + this.bob.y,
      this.pos.z + this.bob.z,
    ];
  }

  /* Is there anything to stand on if the box shifts by (dx, dz)? Sampled at
   * the four corners of the shifted footprint, half a block down. */
  _groundAhead(world, box, dx, dz) {
    const y = Math.floor(box.minY - 0.45);
    const xs = [box.minX + dx, box.maxX + dx];
    const zs = [box.minZ + dz, box.maxZ + dz];
    for (const x of xs) {
      for (const z of zs) {
        const id = world.getBlock(Math.floor(x), y, Math.floor(z));
        if (id && blockDef(id).solid) return true;
      }
    }
    return false;
  }

  /* Unit forward, the same convention as core/math.js. */
  forward(out) {
    const cp = Math.cos(this.pitch);
    const v = out || [0, 0, 0];
    v[0] = Math.sin(this.yaw) * cp;
    v[1] = Math.sin(this.pitch);
    v[2] = Math.cos(this.yaw) * cp;
    return v;
  }

  /* ---------------------------------------------------------------- *
   * The tick
   * ---------------------------------------------------------------- */

  update(dt, world, input, env) {
    this.events.length = 0;
    if (!(dt > 0)) return;
    dt = Math.min(dt, 0.1);
    this.age += dt;

    if (this.invulnTime > 0) this.invulnTime -= dt;
    if (this.hurtTime > 0) this.hurtTime -= dt;

    this._sense(world);
    this._intent(input, world);

    if (!this.dead) {
      this._move(dt, world);
      this._breath(dt);
      this._burn(dt, world, env);
      if (this.mode === 'survival') this._metabolism(dt);
    } else {
      /* A corpse still falls, so the death screen is not looking at a body
       * floating where it was hit. */
      this.vel.x = 0;
      this.vel.z = 0;
      this._move(dt, world);
    }

    this.reach = this.mode === 'creative' ? REACH_CREATIVE : REACH_SURVIVAL;
    this.xpBar = clamp(this.xp / xpToNext(this.level), 0, 1);
  }

  /* What the world is doing to the body, before the body does anything. */
  _sense(world) {
    if (!world) return;
    const b = this.aabb(this._box);
    this.inWater = isInLiquid(world, b, BLOCK.WATER);
    this.inLava = isInLiquid(world, b, BLOCK.LAVA);
    this.waterDepth = this.inWater ? liquidDepth(world, b, BLOCK.WATER) : 0;

    const ey = this.pos.y + this.eyeHeight;
    const head = world.getBlock(Math.floor(this.pos.x), Math.floor(ey), Math.floor(this.pos.z));
    this.submerged = head === BLOCK.WATER;
  }

  /* Keys and taps to booleans. Nothing here touches position. */
  _intent(input, world) {
    const creative = this.mode === 'creative';
    const a = axesOf(input, this._axes);
    if (this.dead) { a.f = 0; a.s = 0; }

    /* Crouching under a slab is allowed; standing up into one is not, so the
     * sneak is held until there is somewhere for the head to go. */
    const wantSneak = held(input, 'ShiftLeft') || held(input, 'ShiftRight');
    const stuck = this.sneaking && world && !this._headroom(world);
    this.sneaking = (wantSneak || stuck) && !this.flying && !this.dead;

    const jump = held(input, 'Space');
    const jumpTap = tapped(input, 'Space') || (jump && !this._jumpHeld);
    this._jumpHeld = jump;

    /* Double-tapping space is how creative mode takes off; KeyF is the same
     * toggle for a keyboard that would rather say so, and for the touch pad,
     * whose fly button sends KeyF. */
    if (creative && jumpTap) {
      if (this.age - this._lastJumpTap < DOUBLE_TAP) {
        this.flying = !this.flying;
        this.vel.y = 0;
        this._lastJumpTap = -10;
        this._emit('fly', { on: this.flying });
      } else {
        this._lastJumpTap = this.age;
      }
    }
    if (creative && tapped(input, 'KeyF')) {
      this.flying = !this.flying;
      this.vel.y = 0;
      this._emit('fly', { on: this.flying });
    }
    if (!creative) this.flying = false;

    /* Sprint: Ctrl, or a double-tapped W, and it survives only while there is
     * forward intent and enough food to run on. */
    if (a.f > 0.1) {
      if (tapped(input, 'KeyW')) {
        if (this.age - this._lastForwardTap < DOUBLE_TAP) this.sprinting = true;
        this._lastForwardTap = this.age;
      }
      if (held(input, 'ControlLeft') || held(input, 'ControlRight')) this.sprinting = true;
    } else {
      this.sprinting = false;
    }
    if (this.sneaking || (this.mode === 'survival' && this.hunger <= 6)) this.sprinting = false;

    this.jumping = jump;
  }

  /* ---------------------------------------------------------------- *
   * Movement
   *
   * Order, and it matters: accelerate, jump, move, gravity, drag. The drag at
   * the end is what the next tick's acceleration is added on top of, which is
   * what makes the steady-state speed `accel / (1 - friction)` and lets the
   * constants above be stated as the speeds they produce.
   * ---------------------------------------------------------------- */

  _move(dt, world) {
    const a = this._axes;
    const wasOnGround = this.onGround;

    /* Intent, rotated into the world. Forward at yaw 0 is +Z and right is
     * (-cos, 0, sin) — core/math.js is the authority on both. */
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
    let wx = sy * a.f - cy * a.s;
    let wz = cy * a.f + sy * a.s;
    const wl = Math.hypot(wx, wz);
    if (wl > 1) { wx /= wl; wz /= wl; }

    /* Which medium the body is in decides both how fast it may go and how
     * much of its speed survives a tick. */
    let speed;
    let friction;
    let control = 1;
    if (this.flying) {
      speed = this.sprinting ? SPEED_FLY_SPRINT : SPEED_FLY;
      friction = FRICTION_FLY;
    } else if (this.inLava) {
      speed = SPEED_SWIM * 0.55;
      friction = DRAG_LAVA;
    } else if (this.inWater) {
      speed = SPEED_SWIM;
      friction = DRAG_WATER;
    } else if (this.onGround) {
      speed = this.sneaking ? SPEED_SNEAK : this.sprinting ? SPEED_SPRINT : SPEED_WALK;
      friction = FRICTION_GROUND;
    } else {
      speed = this.sneaking ? SPEED_SNEAK : this.sprinting ? SPEED_SPRINT : SPEED_WALK;
      friction = FRICTION_AIR;
      control = AIR_CONTROL;
    }

    const f = frictionFor(friction, dt);
    /* The acceleration that settles at `speed` under this friction. In the
     * air it is derived from the ground's instead, then cut to a fifth, or
     * the thinner air friction would let a jump accelerate into a sprint. */
    const base = control === 1 ? f : frictionFor(FRICTION_GROUND, dt);
    const accel = speed * (1 - base) / dt * control;

    this.vel.x += wx * accel * dt;
    this.vel.z += wz * accel * dt;

    /* Jumping, swimming up, and flying up or down. */
    if (this.jumping && !this.dead) {
      if (this.flying) {
        this.vel.y = speed * 0.6;
      } else if (this.inWater || this.inLava) {
        this.vel.y += SWIM_UP * dt;
      } else if (this.onGround) {
        this.vel.y = JUMP_VELOCITY;
        if (this.sprinting) {
          this.vel.x += sy * SPRINT_JUMP_BOOST;
          this.vel.z += cy * SPRINT_JUMP_BOOST;
        }
        this.onGround = false;
        this.addExhaustion(this.sprinting ? EXH_JUMP * 4 : EXH_JUMP);
        this._emit('jump');
      }
    }
    if (this.flying && this.sneaking) this.vel.y = -speed * 0.6;
    if (this.flying && !this.jumping && !this.sneaking) this.vel.y *= frictionFor(0.6, dt);

    /* --- the move itself --- */
    const box = this.aabb(this._box);
    const startX = this.pos.x, startY = this.pos.y, startZ = this.pos.z;
    const dx = this.vel.x * dt, dz = this.vel.z * dt;

    /*
     * The sneak edge guard. Holding sneak at a cliff edge must not let you
     * walk off it — that promise is why scaffolding over a drop is a routine
     * job in Minecraft rather than a nerve test, and its absence is one of the
     * first things a player's feet notice. Each horizontal axis is tried on
     * its own: if the move would leave the box with no ground anywhere under
     * it, that axis is cancelled and the other still stands, which is what
     * lets you slide along the rim of a hole instead of stopping dead.
     */
    if (this.sneaking && wasOnGround && !this.flying) {
      if (this.vel.x !== 0 && !this._groundAhead(world, box, this.vel.x * dt, 0)) this.vel.x = 0;
      if (this.vel.z !== 0 && !this._groundAhead(world, box, 0, this.vel.z * dt)) this.vel.z = 0;
    }

    const r = moveAABB(world, box, this.vel, dt, this._res);
    let px = r.x, py = r.y, pz = r.z;
    let blockedX = r.collidedX, blockedZ = r.collidedZ;

    /* The automatic step. Only from the ground, only when something actually
     * refused the move, and never while sneaking — crouching up a stair on
     * purpose is a thing players do. */
    if ((r.collidedX || r.collidedZ) && !this.flying && wasOnGround && !this.sneaking) {
      this._wish.x = dx;
      this._wish.z = dz;
      const s = stepUp(world, box, this._wish);
      if (s) {
        const gained = s.dx * s.dx + s.dz * s.dz;
        const plain = (r.x - startX) * (r.x - startX) + (r.z - startZ) * (r.z - startZ);
        if (gained > plain + 1e-6) {
          px = s.x; py = s.y; pz = s.z;
          blockedX = false;
          blockedZ = false;
          r.onGround = true;
        }
      }
    }

    /* Sneaking does not walk off a ledge. Tested per axis so that shuffling
     * along the edge of a roof still works, which is the whole point of it. */
    if (this.sneaking && wasOnGround && !this.flying) {
      if (px !== startX && !this._supported(world, px, py, startZ)) px = startX;
      if (pz !== startZ && !this._supported(world, px, py, pz)) pz = startZ;
    }

    this.pos.x = px;
    this.pos.y = py;
    this.pos.z = pz;

    if (blockedX) this.vel.x = 0;
    if (blockedZ) this.vel.z = 0;
    if (r.collidedY) this.vel.y = 0;

    /* A wall takes the sprint with it; otherwise you grind along it at full
     * speed with no way to tell you have stopped. */
    if (blockedX && blockedZ) this.sprinting = false;

    const landed = r.onGround && !wasOnGround;
    this.onGround = r.onGround;

    /* --- gravity and drag, after the move --- */
    if (!this.flying) {
      if (this.inWater) {
        this.vel.y -= WATER_GRAVITY * dt;
        this.vel.y *= frictionFor(DRAG_WATER, dt);
      } else if (this.inLava) {
        this.vel.y -= WATER_GRAVITY * dt;
        this.vel.y *= frictionFor(DRAG_LAVA, dt);
      } else {
        this.vel.y -= GRAVITY * dt;
        this.vel.y *= frictionFor(DRAG_VERTICAL, dt);
        if (this.vel.y < -TERMINAL) this.vel.y = -TERMINAL;
      }
    }
    this.vel.x *= f;
    this.vel.z *= f;

    /* --- falling --- */
    if (this.inWater || this.inLava || this.flying || this.mode === 'creative') {
      this.fallDistance = 0;
    } else if (!this.onGround && this.pos.y < startY) {
      this.fallDistance += startY - this.pos.y;
    }
    if (landed) {
      if (this.fallDistance > FALL_SAFE) {
        this.damage(Math.ceil(this.fallDistance - FALL_SAFE), 'fall');
        this._emit('land', { hard: true, distance: this.fallDistance });
      } else {
        this._emit('land', { hard: false, distance: this.fallDistance });
      }
      this.fallDistance = 0;
    }
    if (this.onGround) this.fallDistance = 0;

    /* --- distance, exhaustion, footsteps --- */
    const moved = Math.hypot(this.pos.x - startX, this.pos.z - startZ);
    this.walked += moved;
    if (this.onGround && moved > 0) {
      this.addExhaustion(moved * (this.sprinting ? EXH_SPRINT : EXH_WALK));
      this.stepAccum += moved;
      if (this.stepAccum >= STEP_DISTANCE) {
        this.stepAccum = 0;
        this._emit('step', { material: this._groundSound(world), wet: this.waterDepth > 0.1 });
      }
    }

    if (this.pos.y < -8 && !this.dead) this.damage(4, 'void');
  }

  /* Is there anything under a box placed here? Used only by the sneak test,
   * so it looks a couple of centimetres down and no further. */
  _supported(world, x, y, z) {
    const b = this._probe;
    b.minX = x - HALF + 0.001;
    b.maxX = x + HALF - 0.001;
    b.minZ = z - HALF + 0.001;
    b.maxZ = z + HALF - 0.001;
    b.minY = y - 0.02;
    b.maxY = y - 0.001;
    return blockShapes(world, b.minX, b.minY, b.minZ, b.maxX, b.maxY, b.maxZ, this._shapes).length > 0;
  }

  /* Room to stand up in, tested only over the part of the body that would be
   * new: the crouched box is known to fit already. */
  _headroom(world) {
    const b = this._probe;
    b.minX = this.pos.x - HALF + 0.001;
    b.maxX = this.pos.x + HALF - 0.001;
    b.minZ = this.pos.z - HALF + 0.001;
    b.maxZ = this.pos.z + HALF - 0.001;
    b.minY = this.pos.y + SNEAK_HEIGHT + 0.001;
    b.maxY = this.pos.y + HEIGHT;
    return blockShapes(world, b.minX, b.minY, b.minZ, b.maxX, b.maxY, b.maxZ, this._shapes).length === 0;
  }

  /* Whether rain can reach the player, which is the only thing that puts a
   * fire out from above. */
  _underSky(world) {
    if (!world || typeof world.highestBlock !== 'function') return false;
    const h = world.highestBlock(Math.floor(this.pos.x), Math.floor(this.pos.z));
    return !Number.isFinite(h) || h <= Math.floor(this.pos.y);
  }

  _groundSound(world) {
    if (!world) return 'stone';
    const id = world.getBlock(
      Math.floor(this.pos.x),
      Math.floor(this.pos.y - 0.1),
      Math.floor(this.pos.z),
    );
    return id ? blockDef(id).sound : 'stone';
  }

  /* ---------------------------------------------------------------- *
   * Breathing, burning, eating
   * ---------------------------------------------------------------- */

  _breath(dt) {
    if (this.mode === 'creative') { this.air = MAX_AIR; return; }

    if (this.submerged) {
      this.air -= dt * 20;
      if (this.air <= 0) {
        this.air = 0;
        this._drownTimer += dt;
        while (this._drownTimer >= DROWN_PERIOD) {
          this._drownTimer -= DROWN_PERIOD;
          this.damage(1, 'drown');
        }
      }
    } else {
      if (this.air < MAX_AIR) this.air = Math.min(MAX_AIR, this.air + dt * 80);
      this._drownTimer = 0;
    }
  }

  _burn(dt, world, env) {
    if (this.mode === 'creative') { this.burning = 0; return; }

    if (this.inLava) {
      this.burning = BURN_SECONDS;
      this._lavaTimer += dt;
      while (this._lavaTimer >= LAVA_PERIOD) {
        this._lavaTimer -= LAVA_PERIOD;
        this.damage(2, 'lava');
      }
    } else {
      this._lavaTimer = 0;
    }

    if (this.burning > 0) {
      /* Rain and water put a player out, but only rain that can reach them. */
      const wet = this.inWater || (env && env.rain > 0.4 && this._underSky(world));
      this.burning = wet ? 0 : this.burning - dt;
      if (this.burning > 0 && !this.inLava) {
        this._fireTimer += dt;
        while (this._fireTimer >= BURN_PERIOD) {
          this._fireTimer -= BURN_PERIOD;
          this.damage(1, 'fire');
        }
      }
      if (this.burning <= 0) this.burning = 0;
    }
  }

  /*
   * Hunger, which is really an exhaustion counter with two dials on the front:
   * every 4.0 exhaustion spends one point of saturation, and only when
   * saturation is gone does a haunch go. That indirection is why a steak keeps
   * you running for a long time and a piece of bread does not.
   */
  _metabolism(dt) {
    while (this.exhaustion >= EXHAUSTION_PER_UNIT) {
      this.exhaustion -= EXHAUSTION_PER_UNIT;
      if (this.saturation > 0) this.saturation = Math.max(0, this.saturation - 1);
      else if (this.hunger > 0) this.hunger -= 1;
    }

    if (this.hunger >= 18 && this.health < MAX_HEALTH) {
      this._regenTimer += dt;
      if (this._regenTimer >= REGEN_PERIOD) {
        this._regenTimer -= REGEN_PERIOD;
        this.heal(1);
        this.addExhaustion(EXH_REGEN);
      }
    } else {
      this._regenTimer = 0;
    }

    if (this.hunger <= 0) {
      this._starveTimer += dt;
      if (this._starveTimer >= STARVE_PERIOD) {
        this._starveTimer -= STARVE_PERIOD;
        /* Easy difficulty: starvation takes you to the last heart and stops. */
        if (this.health > 1) this.damage(1, 'starve');
      }
    } else {
      this._starveTimer = 0;
    }
  }

  /* Mining, being hit and walking all feed the same counter. */
  addExhaustion(n) {
    if (this.mode !== 'survival') return;
    this.exhaustion += n;
  }

  /* interact.js calls this once per block broken. */
  onMined() { this.addExhaustion(EXH_MINE); }

  /*
   * Eat one item. items.js owns what food is worth, and this reads it
   * defensively: a definition without a `food` value is simply not food.
   */
  eat(itemId) {
    const def = itemDef(itemId);
    if (!def) return false;
    const food = def.food || 0;
    if (food <= 0) return false;
    if (this.hunger >= MAX_HUNGER && !def.alwaysEdible) return false;

    this.hunger = Math.min(MAX_HUNGER, this.hunger + food);
    const sat = typeof def.saturation === 'number' ? def.saturation : food * 0.6;
    this.saturation = Math.min(this.hunger, this.saturation + sat);
    this._emit('eat', { item: itemId });
    return true;
  }

  /* ---------------------------------------------------------------- *
   * Damage
   * ---------------------------------------------------------------- */

  /*
   * `source` is optional: pass a position and the knockback comes from it,
   * leave it out and the player is shoved backwards from where they are
   * looking, which is what a fall or a mob you never saw should feel like.
   */
  damage(amount, cause = 'generic', source = null) {
    if (this.mode === 'creative' || this.dead || amount <= 0) return false;
    if (this.invulnTime > 0 && !ENVIRONMENTAL.has(cause)) return false;

    this.health = Math.max(0, this.health - amount);
    this.invulnTime = INVULN;
    this.hurtTime = INVULN;
    this.addExhaustion(EXH_DAMAGE);

    if (source) this.knockback(this.pos.x - source.x, this.pos.z - source.z, 1);
    else if (!ENVIRONMENTAL.has(cause)) this.knockback(-Math.sin(this.yaw), -Math.cos(this.yaw), 0.6);

    this._emit('hurt', { amount, cause });
    if (this.health <= 0) {
      this.dead = true;
      this.deathCause = cause;
      this.sprinting = false;
      this.flying = false;
      this._emit('death', { cause });
    }
    return true;
  }

  /* An impulse away from (dx, dz), normalised, plus the small hop that makes
   * a hit read as a hit rather than as a number changing. */
  knockback(dx, dz, power = 1) {
    const l = Math.hypot(dx, dz);
    if (l > 1e-4) {
      this.vel.x += (dx / l) * 7 * power;
      this.vel.z += (dz / l) * 7 * power;
    }
    this.vel.y = Math.max(this.vel.y, 4 * power);
    this.onGround = false;
  }

  heal(n) {
    if (this.dead || n <= 0) return;
    this.health = Math.min(MAX_HEALTH, this.health + n);
  }

  addXP(n) {
    if (n <= 0) return;
    this.xp += n;
    while (this.xp >= xpToNext(this.level)) {
      this.xp -= xpToNext(this.level);
      this.level += 1;
      this._emit('levelup', { level: this.level });
    }
    this.xpBar = clamp(this.xp / xpToNext(this.level), 0, 1);
  }

  /*
   * Back on your feet at the spawn point, on top of whatever is there now —
   * the world may have been rebuilt since. The inventory survives: dropping it
   * would need item entities to catch it, and a browser toy that eats your
   * diamonds on a mistimed jump is a browser toy nobody opens twice.
   */
  respawn(world) {
    let x = Math.floor(this.spawn.x) + 0.5;
    let z = Math.floor(this.spawn.z) + 0.5;
    let y = this.spawn.y;
    if (world && typeof world.highestBlock === 'function') {
      const h = world.highestBlock(Math.floor(x), Math.floor(z));
      if (Number.isFinite(h)) y = h + 1;
    }

    this.pos.x = x; this.pos.y = y; this.pos.z = z;
    this.vel.x = 0; this.vel.y = 0; this.vel.z = 0;
    this.health = MAX_HEALTH;
    this.hunger = MAX_HUNGER;
    this.saturation = 5;
    this.exhaustion = 0;
    this.air = MAX_AIR;
    this.burning = 0;
    this.fallDistance = 0;
    this.invulnTime = INVULN;
    this.dead = false;
    this.deathCause = null;
    this.onGround = false;
    this.sprinting = false;
    this.flying = false;
    this._regenTimer = 0;
    this._starveTimer = 0;
    this._drownTimer = 0;
    this._emit('respawn');
  }

  setMode(mode) {
    this.mode = mode === 'creative' ? 'creative' : 'survival';
    if (this.mode === 'survival') this.flying = false;
    this.reach = this.mode === 'creative' ? REACH_CREATIVE : REACH_SURVIVAL;
  }

  /* Creative breaks a block on the first frame of the swing. */
  get instantMine() { return this.mode === 'creative'; }

  /* ---------------------------------------------------------------- *
   * The camera
   *
   * Called once per rendered frame, not per tick. Mouse look has to be here
   * or turning is quantised to 50 ms and the whole game feels like it is
   * running at 20 fps; the bob and the FOV kick are here because they are
   * smoothing, and smoothing at 20 Hz is a staircase.
   * ---------------------------------------------------------------- */

  updateCamera(dt, input) {
    if (!(dt > 0)) dt = 0;
    dt = Math.min(dt, 0.1);

    const l = takeLook(input, this.sensitivity, this.invertY);
    /* Yaw grows turning left and the mouse moving right turns right, so the
     * delta is subtracted; pitch is clamped just short of straight up and
     * straight down, where the view matrix loses its up vector. */
    this.yaw -= l[0];
    this.pitch = clamp(this.pitch - l[1], -PITCH_LIMIT, PITCH_LIMIT);
    if (this.yaw > Math.PI) this.yaw -= Math.PI * 2;
    else if (this.yaw < -Math.PI) this.yaw += Math.PI * 2;

    /* Duck and stand. */
    this.eyeHeight = damp(this.eyeHeight, this.sneaking ? EYE_SNEAK : EYE_STAND, 16, dt);

    /* View bob: a figure of eight traced by the head, driven by ground speed
     * and switched off in the air and in flight, where there are no footfalls
     * to justify it. Small — 5 cm and a degree and a half — because this is
     * the difference between "walking" and "seasick". */
    const planar = Math.hypot(this.vel.x, this.vel.z);
    const walkable = this.onGround && !this.flying;
    const target = walkable ? clamp(planar / SPEED_WALK, 0, 1.3) : 0;
    this.bobStrength = damp(this.bobStrength, target, 9, dt);
    this.bobPhase += planar * dt * BOB_RATE * Math.PI * (walkable ? 1 : 0);
    if (this.bobPhase > Math.PI * 2) this.bobPhase -= Math.PI * 2;

    const amp = this.bobStrength * 0.055;
    const s = Math.sin(this.bobPhase);
    this.bob.x = -Math.cos(this.yaw) * s * amp * 0.9;
    this.bob.z = Math.sin(this.yaw) * s * amp * 0.9;
    this.bob.y = -Math.abs(Math.cos(this.bobPhase)) * amp;
    this.roll = s * this.bobStrength * 1.6 * DEG;

    /* The sprint FOV kick. Everything about speed in a first-person game is
     * sold by the lens, not by the number. */
    let fov = 1;
    if (this.sprinting && planar > 1) fov += 0.14;
    if (this.flying && this.sprinting) fov += 0.10;
    if (this.submerged) fov -= 0.06;
    this.fovMul = damp(this.fovMul, fov, 7, dt);
  }

  /* ---------------------------------------------------------------- *
   * Saving
   * ---------------------------------------------------------------- */

  toJSON() {
    return {
      pos: [this.pos.x, this.pos.y, this.pos.z],
      vel: [this.vel.x, this.vel.y, this.vel.z],
      spawn: [this.spawn.x, this.spawn.y, this.spawn.z],
      yaw: this.yaw,
      pitch: this.pitch,
      mode: this.mode,
      health: this.health,
      hunger: this.hunger,
      saturation: this.saturation,
      exhaustion: this.exhaustion,
      air: this.air,
      xp: this.xp,
      level: this.level,
      flying: this.flying,
      inventory: this.inventory && typeof this.inventory.toJSON === 'function'
        ? this.inventory.toJSON()
        : null,
    };
  }

  /*
   * Restores in place and tolerates a save from an older shape: anything
   * missing keeps the value the constructor gave it, because a world that
   * loads with full health is a far better failure than one that does not
   * load at all.
   */
  fromJSON(data) {
    if (!data || typeof data !== 'object') return this;
    const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

    if (Array.isArray(data.pos)) {
      this.pos.x = num(data.pos[0], this.pos.x);
      this.pos.y = num(data.pos[1], this.pos.y);
      this.pos.z = num(data.pos[2], this.pos.z);
    }
    if (Array.isArray(data.vel)) {
      this.vel.x = num(data.vel[0], 0);
      this.vel.y = num(data.vel[1], 0);
      this.vel.z = num(data.vel[2], 0);
    }
    if (Array.isArray(data.spawn)) {
      this.spawn.x = num(data.spawn[0], this.spawn.x);
      this.spawn.y = num(data.spawn[1], this.spawn.y);
      this.spawn.z = num(data.spawn[2], this.spawn.z);
    }
    this.yaw = num(data.yaw, this.yaw);
    this.pitch = clamp(num(data.pitch, this.pitch), -PITCH_LIMIT, PITCH_LIMIT);
    this.setMode(data.mode);
    this.health = clamp(num(data.health, MAX_HEALTH), 0, MAX_HEALTH);
    this.hunger = clamp(num(data.hunger, MAX_HUNGER), 0, MAX_HUNGER);
    this.saturation = clamp(num(data.saturation, 5), 0, MAX_HUNGER);
    this.exhaustion = Math.max(0, num(data.exhaustion, 0));
    this.air = clamp(num(data.air, MAX_AIR), 0, MAX_AIR);
    this.xp = Math.max(0, num(data.xp, 0));
    this.level = Math.max(0, num(data.level, 0));
    this.flying = this.mode === 'creative' && data.flying === true;
    this.dead = this.health <= 0;

    if (data.inventory && this.inventory && typeof this.inventory.fromJSON === 'function') {
      this.inventory.fromJSON(data.inventory);
    }
    return this;
  }

  static fromJSON(data) {
    return new Player().fromJSON(data);
  }

  /* ---------------------------------------------------------------- *
   * Internals
   * ---------------------------------------------------------------- */

  _emit(type, extra) {
    const e = { type };
    if (extra) Object.assign(e, extra);
    this.events.push(e);
  }
}
