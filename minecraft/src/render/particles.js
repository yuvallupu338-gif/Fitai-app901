/*
 * particles.js — every loose speck in the world, in one flat array.
 *
 * A thunderstorm puts a couple of thousand raindrops in the air at once and
 * every one of them moves, ages and gets sorted every frame. That budget rules
 * out an array of objects: a thousand small objects allocated and dropped per
 * second is a garbage collector pause you can see, and chasing a pointer per
 * particle per field defeats the cache exactly where it matters. So the whole
 * system is one `Float32Array` of `max * FIELDS` numbers with a free list on
 * top of it. Nothing is allocated after the constructor, including the
 * instance buffer handed to the GPU.
 *
 * The one detail worth stating outright, because it is why break particles
 * look right: a block particle is not a generic brown square. It is a random
 * 4x4-texel crop of the block's own texture, carried on the particle as a UV
 * sub-rect. Mine a diamond ore and blue-flecked grey chips come off it; mine
 * grass and green ones do. Minecraft does exactly this, and it is most of the
 * reason its particles read as pieces of the thing you hit.
 *
 * Lighting is sampled from the world, not computed. A particle has no useful
 * normal, so it takes the sky/block light of the cell it is in and hands that
 * to the PARTICLE shader, which applies the same ambient model the terrain
 * uses. Re-sampling four thousand of those every frame would cost more than
 * the simulation, so it is done once at birth and then refreshed for a rolling
 * slice of the pool each frame — a drifting spark is allowed to be a frame or
 * two late to a light change.
 */

import { isSolid, blockDef, faceTexture } from '../world/blocks.js';
import { texLayer, TEX_SIZE } from './textures.js';

/* ------------------------------------------------------------------ *
 * Pool layout
 * ------------------------------------------------------------------ */

const F_X = 0, F_Y = 1, F_Z = 2;
const F_VX = 3, F_VY = 4, F_VZ = 5;
const F_SIZE = 6, F_SIZEV = 7;
const F_LIFE = 8, F_MAXLIFE = 9;
const F_R = 10, F_G = 11, F_B = 12, F_A = 13;
const F_LAYER = 14;
const F_U0 = 15, F_V0 = 16, F_DU = 17, F_DV = 18;
const F_GRAV = 19, F_DRAG = 20;
const F_ROT = 21, F_ROTV = 22;
const F_FLAGS = 23, F_BOUNCE = 24;
const F_SKY = 25, F_BLOCK = 26;
const FIELDS = 27;

/* Behaviour bits, packed into one float because a parallel Uint8Array would be
 * a second allocation and a second cache line for one byte of information. */
const COLLIDE = 1;        /* stops at solid blocks instead of passing through */
const KILL_ON_HIT = 2;    /* dies on contact rather than bouncing            */
const SPLASH_ON_HIT = 4;  /* leaves a splash where it lands — rain           */
const FULLBRIGHT = 8;     /* carries its own light, never re-sampled         */

/* Particle gravity, in blocks per second squared. Deliberately heavier than
 * 9.81: Minecraft's particles fall fast and settle quickly, and real gravity
 * at this scale makes every chip look like it is on the moon. */
const GRAVITY = 17.0;

/* A block particle's crop, in texels of the 64x64 layer. Four is Minecraft's
 * number scaled to this atlas: big enough to carry the texture's colour, small
 * enough that two chips off the same block do not look identical. */
const CROP_TEXELS = 4;
const CROP = CROP_TEXELS / TEX_SIZE;

/* How many pool slots get their world light refreshed per update. */
const LIGHT_REFRESH = 48;

/* Instance layout, matching PARTICLE_VERT's attribute declarations:
 * aOffset vec3, aParams vec4 (size, rotation, age, layer), aColor vec4,
 * aUVRect vec4, aLight vec2. */
export const INSTANCE_FLOATS = 17;
export const INSTANCE_BYTES = INSTANCE_FLOATS * 4;

/* ------------------------------------------------------------------ *
 * World queries
 * ------------------------------------------------------------------ */

function solidAt(world, x, y, z) {
  if (!world) return false;
  return isSolid(world.getBlock(Math.floor(x), Math.floor(y), Math.floor(z)));
}

/*
 * Is this point under open sky?
 *
 * The whole reason rain does not fall inside a cave. Rather than tracing a ray
 * upward per drop, this reads the chunk's height map — the highest non-air y
 * in the column, which the generator already maintains — so the test is one
 * array lookup for a question that would otherwise be a hundred block reads.
 * A drop is spawned only where its column is open, which means a torch-lit
 * cavern under a downpour stays dry and a one-block hole in a roof rains
 * through, both for free.
 */
export function skyOpen(world, x, y, z) {
  if (!world) return true;
  return y > world.highestBlock(Math.floor(x), Math.floor(z));
}

/* ------------------------------------------------------------------ *
 * The system
 * ------------------------------------------------------------------ */

export class ParticleSystem {
  constructor(max = 4000) {
    this.max = Math.max(64, max | 0);
    this.data = new Float32Array(this.max * FIELDS);

    /* `free` is a stack of unused slots; `list` is the dense set of live ones,
     * so `update` walks live particles only and never scans the gaps. */
    this.free = new Int32Array(this.max);
    this.list = new Int32Array(this.max);
    this.count = 0;
    this.freeCount = this.max;
    for (let i = 0; i < this.max; i++) this.free[i] = this.max - 1 - i;

    /* Round-robin victim when the pool is full, so a burst of break particles
     * eats its own oldest members rather than always the same slot. */
    this.rr = 0;
    this.lightCursor = 0;
    this.lastDt = 1 / 60;

    /* Precipitation is emitted at a rate, and a rate below one particle per
     * frame has to be carried between frames or it never fires at all. */
    this.precipAccum = 0;

    /* Sorting scratch: one key per particle, `dist * KEY_SCALE + slot`, sorted
     * as plain numbers. Packing the index into the key is what lets a typed
     * array's own sort do the work with no comparator and no allocation. */
    let m = 1;
    while (m < this.max) m <<= 1;
    this.keyMul = m;
    this.keys = new Float64Array(this.max);
    this.instances = new Float32Array(this.max * INSTANCE_FLOATS);

    /* Resolved once; the atlas key order is fixed at load. */
    this.plainLayer = texLayer('particle');
    this.waterLayer = texLayer('water');
    this.snowLayer = texLayer('snow');
  }

  clear() {
    this.count = 0;
    this.freeCount = this.max;
    for (let i = 0; i < this.max; i++) this.free[i] = this.max - 1 - i;
    this.precipAccum = 0;
  }

  /* ---------------------------------------------------------------- *
   * Spawning
   * ---------------------------------------------------------------- */

  /*
   * Claims a slot and returns its base offset, or -1 if the caller should give
   * up. Running out is not an error worth reporting: the pool is a budget, and
   * the honest response to exceeding it is to drop the newest sparks from an
   * explosion nobody is going to count.
   */
  _alloc() {
    let slot;
    if (this.freeCount > 0) {
      slot = this.free[--this.freeCount];
      this.list[this.count++] = slot;
    } else {
      /* Full: recycle a live one in place, keeping `list` and `count` as they
       * are. The victim simply stops being what it was. */
      if (this.count === 0) return -1;
      slot = this.list[this.rr++ % this.count];
    }
    return slot * FIELDS;
  }

  _kill(i) {
    const slot = this.list[i];
    this.list[i] = this.list[--this.count];
    this.free[this.freeCount++] = slot;
  }

  /*
   * The one place a particle's defaults live. Every emitter below sets a
   * handful of fields on top of what this writes, which is why adding a new
   * kind of particle is six lines and not sixty.
   */
  _spawn(x, y, z, vx, vy, vz, opts) {
    const o = this._alloc();
    if (o < 0) return -1;
    const d = this.data;
    const life = opts.life;

    d[o + F_X] = x; d[o + F_Y] = y; d[o + F_Z] = z;
    d[o + F_VX] = vx; d[o + F_VY] = vy; d[o + F_VZ] = vz;
    d[o + F_SIZE] = opts.size;
    d[o + F_SIZEV] = opts.sizeVel || 0;
    d[o + F_LIFE] = life;
    d[o + F_MAXLIFE] = life;
    d[o + F_R] = opts.r; d[o + F_G] = opts.g; d[o + F_B] = opts.b;
    d[o + F_A] = opts.a === undefined ? 1 : opts.a;
    d[o + F_LAYER] = opts.layer;
    d[o + F_U0] = opts.u0; d[o + F_V0] = opts.v0;
    d[o + F_DU] = opts.du; d[o + F_DV] = opts.dv;
    d[o + F_GRAV] = opts.grav === undefined ? 1 : opts.grav;
    d[o + F_DRAG] = opts.drag === undefined ? 1.2 : opts.drag;
    d[o + F_ROT] = opts.rot === undefined ? Math.random() * Math.PI * 2 : opts.rot;
    d[o + F_ROTV] = opts.rotVel || 0;
    d[o + F_FLAGS] = opts.flags || 0;
    d[o + F_BOUNCE] = opts.bounce === undefined ? 0.3 : opts.bounce;
    d[o + F_SKY] = opts.sky === undefined ? 15 : opts.sky;
    d[o + F_BLOCK] = opts.block === undefined ? 0 : opts.block;
    return o;
  }

  /* A random 4x4-texel window into a layer, written straight onto a particle
   * that has already been spawned. */
  _crop(o, layer) {
    const d = this.data;
    const n = TEX_SIZE - CROP_TEXELS;
    d[o + F_LAYER] = layer;
    d[o + F_U0] = (Math.random() * n | 0) / TEX_SIZE;
    d[o + F_V0] = (Math.random() * n | 0) / TEX_SIZE;
    d[o + F_DU] = CROP;
    d[o + F_DV] = CROP;
  }

  /* Light for a freshly spawned particle. One lookup, at birth. */
  _lightAt(world, o) {
    if (!world) return;
    const d = this.data;
    const l = world.getLight(
      Math.floor(d[o + F_X]), Math.floor(d[o + F_Y]), Math.floor(d[o + F_Z]),
    );
    d[o + F_SKY] = l.sky;
    d[o + F_BLOCK] = l.block;
  }

  /* ---------------------------------------------------------------- *
   * Block particles
   *
   * `layer` is optional. Passing it saves a registry lookup on the hot path
   * (the mesher already knows the layer for a block it just drew); leaving it
   * out lets a caller that only has a block id still get the right texture.
   * ---------------------------------------------------------------- */

  _blockLayer(blockId, layer) {
    if (layer !== undefined && layer !== null) return layer;
    const def = blockDef(blockId);
    if (!def || def.render === 'none') return this.plainLayer;
    return texLayer(faceTexture(blockId, 2));
  }

  /*
   * The burst when a block is destroyed. Spawned through the block's volume
   * rather than at its centre so the cloud has the block's shape for the first
   * few frames, which is what sells it as the block having come apart.
   */
  emitBreak(x, y, z, blockId, layer, world, tint) {
    const lay = this._blockLayer(blockId, layer);
    const r = tint ? tint[0] : 1, g = tint ? tint[1] : 1, b = tint ? tint[2] : 1;
    for (let i = 0; i < 12; i++) {
      const o = this._spawn(
        x + 0.16 + Math.random() * 0.68,
        y + 0.16 + Math.random() * 0.68,
        z + 0.16 + Math.random() * 0.68,
        (Math.random() - 0.5) * 2.6,
        Math.random() * 2.4 + 0.6,
        (Math.random() - 0.5) * 2.6,
        {
          life: 0.55 + Math.random() * 0.75,
          size: 0.09 + Math.random() * 0.06,
          r, g, b, a: 1,
          layer: lay, u0: 0, v0: 0, du: CROP, dv: CROP,
          grav: 1, drag: 1.4, bounce: 0.26,
          rotVel: (Math.random() - 0.5) * 3,
          flags: COLLIDE,
        },
      );
      if (o < 0) return;
      this._crop(o, lay);
      this._lightAt(world, o);
    }
  }

  /* The small puff under a block that has just been set down. Half the count
   * of a break and no upward throw — it settles, it does not explode. */
  emitPlace(x, y, z, blockId, layer, world, tint) {
    const lay = this._blockLayer(blockId, layer);
    const r = tint ? tint[0] : 1, g = tint ? tint[1] : 1, b = tint ? tint[2] : 1;
    for (let i = 0; i < 6; i++) {
      const o = this._spawn(
        x + 0.1 + Math.random() * 0.8,
        y + 0.02 + Math.random() * 0.1,
        z + 0.1 + Math.random() * 0.8,
        (Math.random() - 0.5) * 1.1,
        Math.random() * 0.7,
        (Math.random() - 0.5) * 1.1,
        {
          life: 0.35 + Math.random() * 0.3,
          size: 0.08 + Math.random() * 0.04,
          r, g, b, a: 0.9,
          layer: lay, u0: 0, v0: 0, du: CROP, dv: CROP,
          grav: 0.7, drag: 2.6, bounce: 0.1,
          flags: COLLIDE,
        },
      );
      if (o < 0) return;
      this._crop(o, lay);
      this._lightAt(world, o);
    }
  }

  /*
   * Dust kicked out sideways when the player lands. `strength` is roughly the
   * fall in blocks; it only ever raises the count and the spread, because a
   * heavier landing throws more dust further, not different dust.
   */
  emitLandingDust(x, y, z, blockId, strength = 1, layer, world) {
    const lay = this._blockLayer(blockId, layer);
    const n = Math.min(20, 3 + Math.round(strength * 2.5));
    const spread = 1.0 + strength * 0.35;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const s = Math.random() * spread;
      const o = this._spawn(
        x + Math.cos(a) * 0.32,
        y + 0.04,
        z + Math.sin(a) * 0.32,
        Math.cos(a) * s,
        Math.random() * 0.5 + 0.1,
        Math.sin(a) * s,
        {
          life: 0.3 + Math.random() * 0.45,
          size: 0.07 + Math.random() * 0.05,
          r: 1, g: 1, b: 1, a: 0.85,
          layer: lay, u0: 0, v0: 0, du: CROP, dv: CROP,
          grav: 0.8, drag: 3.0, bounce: 0.05,
          flags: COLLIDE,
        },
      );
      if (o < 0) return;
      this._crop(o, lay);
      this._lightAt(world, o);
    }
  }

  /* ---------------------------------------------------------------- *
   * Water
   * ---------------------------------------------------------------- */

  emitSplash(x, y, z, count = 8, world) {
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const s = 0.6 + Math.random() * 1.9;
      const o = this._spawn(
        x + (Math.random() - 0.5) * 0.5,
        y + 0.05,
        z + (Math.random() - 0.5) * 0.5,
        Math.cos(a) * s, 2.0 + Math.random() * 2.4, Math.sin(a) * s,
        {
          life: 0.45 + Math.random() * 0.4,
          size: 0.055 + Math.random() * 0.04,
          r: 0.72, g: 0.82, b: 1.0, a: 0.85,
          layer: this.waterLayer, u0: 0, v0: 0, du: CROP, dv: CROP,
          grav: 1, drag: 0.8, bounce: 0,
          flags: COLLIDE | KILL_ON_HIT,
        },
      );
      if (o < 0) return;
      this._crop(o, this.waterLayer);
      this._lightAt(world, o);
    }
  }

  /* Bubbles rise, so their gravity is negative. Nothing else about them is
   * special, which is the point of having a gravity scale at all. */
  emitBubble(x, y, z, count = 4, world) {
    for (let i = 0; i < count; i++) {
      const o = this._spawn(
        x + (Math.random() - 0.5) * 0.6,
        y + (Math.random() - 0.5) * 0.4,
        z + (Math.random() - 0.5) * 0.6,
        (Math.random() - 0.5) * 0.25,
        0.5 + Math.random() * 0.4,
        (Math.random() - 0.5) * 0.25,
        {
          life: 0.9 + Math.random() * 0.9,
          size: 0.035 + Math.random() * 0.03,
          r: 0.85, g: 0.94, b: 1.0, a: 0.7,
          layer: this.plainLayer, u0: 0, v0: 0, du: 1, dv: 1,
          grav: -0.12, drag: 1.6,
          flags: 0,
        },
      );
      if (o < 0) return;
      this._lightAt(world, o);
    }
  }

  /* ---------------------------------------------------------------- *
   * Fire, sparks and hits
   * ---------------------------------------------------------------- */

  /* Smoke grows as it rises, which is what `sizeVel` exists for: a puff that
   * keeps its birth size reads as a pellet, not as smoke. */
  emitSmoke(x, y, z, scale = 1, world) {
    const n = Math.max(1, Math.round(2 * scale));
    for (let i = 0; i < n; i++) {
      const g = 0.16 + Math.random() * 0.12;
      const o = this._spawn(
        x + (Math.random() - 0.5) * 0.3 * scale,
        y + (Math.random() - 0.5) * 0.2 * scale,
        z + (Math.random() - 0.5) * 0.3 * scale,
        (Math.random() - 0.5) * 0.35,
        0.55 + Math.random() * 0.5,
        (Math.random() - 0.5) * 0.35,
        {
          life: 1.1 + Math.random() * 1.1,
          size: 0.13 * scale,
          sizeVel: 0.13 * scale,
          r: g, g: g, b: g * 1.06, a: 0.62,
          layer: this.plainLayer, u0: 0, v0: 0, du: 1, dv: 1,
          grav: -0.16, drag: 0.9,
          rotVel: (Math.random() - 0.5) * 0.6,
          flags: 0,
        },
      );
      if (o < 0) return;
      this._lightAt(world, o);
    }
  }

  /* Flames light themselves. Sampling the world for a particle that is on fire
   * would make a torch's own flame dim when the torch is in a dark room. */
  emitFlame(x, y, z, scale = 1) {
    const n = Math.max(1, Math.round(2 * scale));
    for (let i = 0; i < n; i++) {
      const t = Math.random();
      this._spawn(
        x + (Math.random() - 0.5) * 0.22 * scale,
        y + Math.random() * 0.12,
        z + (Math.random() - 0.5) * 0.22 * scale,
        (Math.random() - 0.5) * 0.2,
        0.35 + Math.random() * 0.35,
        (Math.random() - 0.5) * 0.2,
        {
          life: 0.35 + Math.random() * 0.45,
          size: 0.09 * scale,
          sizeVel: -0.05 * scale,
          r: 1.0, g: 0.55 + t * 0.35, b: 0.16 + t * 0.2, a: 0.95,
          layer: this.plainLayer, u0: 0, v0: 0, du: 1, dv: 1,
          grav: -0.22, drag: 1.4,
          flags: FULLBRIGHT,
          sky: 0, block: 15,
        },
      );
    }
  }

  /* The sparks off a critical hit: a tight cone, short-lived, gold. */
  emitCrit(x, y, z, count = 8) {
    for (let i = 0; i < count; i++) {
      this._spawn(
        x + (Math.random() - 0.5) * 0.5,
        y + (Math.random() - 0.5) * 0.5,
        z + (Math.random() - 0.5) * 0.5,
        (Math.random() - 0.5) * 2.8,
        (Math.random() - 0.2) * 2.4,
        (Math.random() - 0.5) * 2.8,
        {
          life: 0.3 + Math.random() * 0.3,
          size: 0.05 + Math.random() * 0.03,
          r: 1.0, g: 0.92, b: 0.55, a: 1,
          layer: this.plainLayer, u0: 0, v0: 0, du: 1, dv: 1,
          grav: 0.35, drag: 2.2,
          flags: FULLBRIGHT,
          sky: 0, block: 15,
        },
      );
    }
  }

  /*
   * An explosion is two populations, not one: a fast bright core that is gone
   * in a third of a second, and slow grey smoke that outlives it by two
   * seconds. Emitting one cloud and fading it gives a puff; emitting both
   * gives a blast.
   */
  emitExplosion(x, y, z, power = 1, world) {
    const core = Math.round(10 * power);
    for (let i = 0; i < core; i++) {
      const a = Math.random() * Math.PI * 2;
      const e = Math.acos(1 - 2 * Math.random());
      const s = (2.5 + Math.random() * 5) * power;
      this._spawn(x, y, z,
        Math.sin(e) * Math.cos(a) * s, Math.cos(e) * s, Math.sin(e) * Math.sin(a) * s,
        {
          life: 0.22 + Math.random() * 0.25,
          size: 0.22 * power,
          sizeVel: 0.5 * power,
          r: 1.0, g: 0.86, b: 0.6, a: 1,
          layer: this.plainLayer, u0: 0, v0: 0, du: 1, dv: 1,
          grav: 0, drag: 3.2,
          flags: FULLBRIGHT,
          sky: 0, block: 15,
        },
      );
    }
    const puffs = Math.round(14 * power);
    for (let i = 0; i < puffs; i++) {
      const a = Math.random() * Math.PI * 2;
      const s = (0.8 + Math.random() * 2.4) * power;
      const g = 0.22 + Math.random() * 0.22;
      const o = this._spawn(
        x + (Math.random() - 0.5) * power,
        y + (Math.random() - 0.5) * power,
        z + (Math.random() - 0.5) * power,
        Math.cos(a) * s, (Math.random() - 0.15) * s, Math.sin(a) * s,
        {
          life: 1.4 + Math.random() * 1.4,
          size: 0.3 * power,
          sizeVel: 0.34 * power,
          r: g, g: g, b: g, a: 0.7,
          layer: this.plainLayer, u0: 0, v0: 0, du: 1, dv: 1,
          grav: -0.08, drag: 1.5,
          rotVel: (Math.random() - 0.5) * 1.2,
          flags: COLLIDE, bounce: 0.1,
        },
      );
      if (o < 0) return;
      this._lightAt(world, o);
    }
  }

  /* The red marks that rise off something that has just been hit. The count
   * scales with the damage, so a glancing blow and a killing one do not look
   * the same. */
  emitDamageIndicator(x, y, z, amount = 1) {
    const n = Math.min(12, 2 + Math.round(amount));
    for (let i = 0; i < n; i++) {
      this._spawn(
        x + (Math.random() - 0.5) * 0.55,
        y + Math.random() * 0.7,
        z + (Math.random() - 0.5) * 0.55,
        (Math.random() - 0.5) * 0.9,
        1.2 + Math.random() * 0.9,
        (Math.random() - 0.5) * 0.9,
        {
          life: 0.5 + Math.random() * 0.3,
          size: 0.075,
          sizeVel: -0.05,
          r: 0.86, g: 0.09, b: 0.08, a: 1,
          layer: this.plainLayer, u0: 0, v0: 0, du: 1, dv: 1,
          grav: 0.55, drag: 1.4,
          flags: FULLBRIGHT,
          sky: 0, block: 12,
        },
      );
    }
  }

  /* ---------------------------------------------------------------- *
   * Precipitation
   *
   * Rain and snow are the same emitter with different constants, and both are
   * spawned in a cylinder that follows the player: there is no point in
   * simulating weather over terrain nobody can see, and a cylinder rather than
   * a box keeps the density even as the camera turns.
   * ---------------------------------------------------------------- */

  _precip(env, playerPos, world, dt, snowy) {
    const strength = env ? env.rain : 0;
    if (strength <= 0.02) { this.precipAccum = 0; return; }
    const step = dt === undefined ? this.lastDt : dt;

    const cx = playerPos ? (playerPos.x !== undefined ? playerPos.x : playerPos[0]) : 0;
    const cy = playerPos ? (playerPos.y !== undefined ? playerPos.y : playerPos[1]) : 64;
    const cz = playerPos ? (playerPos.z !== undefined ? playerPos.z : playerPos[2]) : 0;

    const perSecond = (snowy ? 240 : 620) * strength;
    this.precipAccum += perSecond * step;
    let n = this.precipAccum | 0;
    this.precipAccum -= n;
    /* One frame may not eat more than a fifth of the pool, or a long stall
     * turns into a wall of rain that then all expires at once. */
    n = Math.min(n, this.max >> 2);

    const radius = 15;
    const top = cy + 9;

    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      /* sqrt keeps the disc evenly covered; without it every drop crowds the
       * axis the player is standing on. */
      const r = Math.sqrt(Math.random()) * radius;
      const x = cx + Math.cos(a) * r;
      const z = cz + Math.sin(a) * r;
      const y = top - Math.random() * 3;
      if (!skyOpen(world, x, y, z)) continue;

      if (snowy) {
        const o = this._spawn(x, y, z,
          (Math.random() - 0.5) * 0.6, -1.3 - Math.random() * 0.7, (Math.random() - 0.5) * 0.6,
          {
            life: 7,
            size: 0.055 + Math.random() * 0.035,
            r: 1, g: 1, b: 1, a: 0.9,
            layer: this.snowLayer, u0: 0, v0: 0, du: CROP, dv: CROP,
            grav: 0.02, drag: 0.5,
            rotVel: (Math.random() - 0.5) * 1.4,
            flags: COLLIDE | KILL_ON_HIT,
          },
        );
        if (o < 0) return;
        this._crop(o, this.snowLayer);
        this._lightAt(world, o);
      } else {
        /* A raindrop is one long thin streak, so it gets a tall UV sub-rect
         * and a size to match rather than a square crop. */
        const o = this._spawn(x, y, z,
          0, -21 - Math.random() * 5, 0,
          {
            life: 3,
            size: 0.34 + Math.random() * 0.18,
            r: 0.66, g: 0.74, b: 0.92, a: 0.55,
            layer: this.waterLayer,
            u0: (Math.random() * (TEX_SIZE - 2) | 0) / TEX_SIZE, v0: 0,
            du: 2 / TEX_SIZE, dv: 1,
            grav: 0.15, drag: 0, rot: 0,
            flags: COLLIDE | KILL_ON_HIT | SPLASH_ON_HIT,
          },
        );
        if (o < 0) return;
        this._lightAt(world, o);
      }
    }
  }

  emitRain(env, playerPos, world, dt) { this._precip(env, playerPos, world, dt, false); }
  emitSnow(env, playerPos, world, dt) { this._precip(env, playerPos, world, dt, true); }

  /*
   * The one call `main` needs to make: `env.snow` is the fraction of the
   * player's biome that is cold enough for snow, and picking on it here keeps
   * the decision in one place instead of in every caller.
   */
  emitWeather(env, playerPos, world, dt) {
    if (!env || env.rain <= 0.02) return;
    this._precip(env, playerPos, world, dt, env.snow > 0.5);
  }

  /* ---------------------------------------------------------------- *
   * Simulation
   * ---------------------------------------------------------------- */

  /*
   * Gravity, drag, block collision, ageing. Collision is resolved one axis at
   * a time against whole blocks — a particle is a point, so there is no shape
   * to sweep and no penetration depth to resolve, and stepping the axes
   * separately is what lets a chip slide along a floor it has landed on
   * instead of sticking to the first wall it touches.
   */
  update(dt, world) {
    if (dt <= 0) return;
    this.lastDt = dt;
    const d = this.data;

    for (let i = 0; i < this.count;) {
      const slot = this.list[i];
      const o = slot * FIELDS;

      d[o + F_LIFE] -= dt;
      if (d[o + F_LIFE] <= 0) { this._kill(i); continue; }

      const flags = d[o + F_FLAGS];

      /* Drag as an exponential decay rather than a subtraction, so it is
       * frame-rate independent and can never push a velocity past zero. */
      const drag = d[o + F_DRAG];
      if (drag > 0) {
        const k = Math.exp(-drag * dt);
        d[o + F_VX] *= k; d[o + F_VZ] *= k;
        d[o + F_VY] = (d[o + F_VY] + GRAVITY / drag * d[o + F_GRAV]) * k
                    - GRAVITY / drag * d[o + F_GRAV];
      } else {
        d[o + F_VY] -= GRAVITY * d[o + F_GRAV] * dt;
      }

      d[o + F_ROT] += d[o + F_ROTV] * dt;
      d[o + F_SIZE] = Math.max(0.002, d[o + F_SIZE] + d[o + F_SIZEV] * dt);

      const collide = (flags & COLLIDE) !== 0 && world;
      const kill = (flags & KILL_ON_HIT) !== 0;
      let dead = false;

      const nx = d[o + F_X] + d[o + F_VX] * dt;
      if (collide && solidAt(world, nx, d[o + F_Y], d[o + F_Z])) {
        if (kill) dead = true; else d[o + F_VX] = -d[o + F_VX] * d[o + F_BOUNCE];
      } else d[o + F_X] = nx;

      if (!dead) {
        const nz = d[o + F_Z] + d[o + F_VZ] * dt;
        if (collide && solidAt(world, d[o + F_X], d[o + F_Y], nz)) {
          if (kill) dead = true; else d[o + F_VZ] = -d[o + F_VZ] * d[o + F_BOUNCE];
        } else d[o + F_Z] = nz;
      }

      if (!dead) {
        const ny = d[o + F_Y] + d[o + F_VY] * dt;
        if (collide && solidAt(world, d[o + F_X], ny, d[o + F_Z])) {
          if (kill) {
            dead = true;
            if ((flags & SPLASH_ON_HIT) !== 0) {
              this._rainSplash(d[o + F_X], Math.ceil(ny), d[o + F_Z], d[o + F_SKY]);
            }
          } else {
            const landing = d[o + F_VY] < 0;
            d[o + F_VY] = -d[o + F_VY] * d[o + F_BOUNCE];
            /* Resting on the ground: kill the slide, or a floor full of chips
             * drifts sideways for the rest of their lives. */
            if (landing && Math.abs(d[o + F_VY]) < 0.6) {
              d[o + F_VY] = 0;
              d[o + F_VX] *= 0.55;
              d[o + F_VZ] *= 0.55;
            }
          }
        } else d[o + F_Y] = ny;
      }

      if (dead) { this._kill(i); continue; }
      i++;
    }

    this._refreshLight(world);
  }

  /* The two-particle tick a raindrop leaves where it lands. Cheap enough to do
   * for every drop, and without it rain visibly ends in mid-air. */
  _rainSplash(x, y, z, sky) {
    for (let i = 0; i < 2; i++) {
      this._spawn(x, y + 0.02, z,
        (Math.random() - 0.5) * 1.1, 0.8 + Math.random() * 0.9, (Math.random() - 0.5) * 1.1,
        {
          life: 0.22 + Math.random() * 0.16,
          size: 0.035,
          r: 0.7, g: 0.8, b: 0.95, a: 0.6,
          layer: this.plainLayer, u0: 0, v0: 0, du: 1, dv: 1,
          grav: 1, drag: 1.0,
          flags: 0,
          sky, block: 0,
        },
      );
    }
  }

  /* A rolling slice of the pool, re-lit each frame. See the file header for
   * why this is not done for everything every frame. */
  _refreshLight(world) {
    if (!world || this.count === 0) return;
    const d = this.data;
    const n = Math.min(LIGHT_REFRESH, this.count);
    for (let k = 0; k < n; k++) {
      const i = (this.lightCursor + k) % this.count;
      const o = this.list[i] * FIELDS;
      if ((d[o + F_FLAGS] & FULLBRIGHT) !== 0) continue;
      const l = world.getLight(
        Math.floor(d[o + F_X]), Math.floor(d[o + F_Y]), Math.floor(d[o + F_Z]),
      );
      d[o + F_SKY] = l.sky;
      d[o + F_BLOCK] = l.block;
    }
    this.lightCursor = (this.lightCursor + n) % this.count;
  }

  /* The renderer asks for this by name; `buildInstanceData` below is the same
   * work as a free function, for anything that wants to target its own buffer. */
  buildInstances(camPos) {
    return buildInstanceData(this, camPos, this.instances);
  }
}

/* ------------------------------------------------------------------ *
 * Instance buffer
 * ------------------------------------------------------------------ */

/*
 * Packs the live particles into the interleaved instance array the PARTICLE
 * program consumes, farthest first.
 *
 * The sort is not optional. These are alpha-blended quads drawn with depth
 * writes off, so two overlapping particles composite in submission order; get
 * it backwards and a near smoke puff is erased by the far one behind it. It is
 * done without a comparator: the key is `distance * keyMul + slot`, packed
 * into a Float64 and sorted by the typed array's own numeric sort, which is
 * both faster than a JS comparator and allocation-free.
 */
export function buildInstanceData(system, camPos, out) {
  const n = system.count;
  const need = n * INSTANCE_FLOATS;
  let array = out;
  if (!array || array.length < need) array = new Float32Array(need);
  if (n === 0) return { array, count: 0, floats: INSTANCE_FLOATS, stride: INSTANCE_BYTES };

  const d = system.data;
  const keys = system.keys;
  const mul = system.keyMul;

  const cx = camPos ? (camPos.x !== undefined ? camPos.x : camPos[0]) : 0;
  const cy = camPos ? (camPos.y !== undefined ? camPos.y : camPos[1]) : 0;
  const cz = camPos ? (camPos.z !== undefined ? camPos.z : camPos[2]) : 0;

  for (let i = 0; i < n; i++) {
    const slot = system.list[i];
    const o = slot * FIELDS;
    const dx = d[o + F_X] - cx, dy = d[o + F_Y] - cy, dz = d[o + F_Z] - cz;
    /* Squared distance, quantised. The exact distance is never needed — only
     * the order — and quantising keeps the packed index exact. */
    const q = Math.min(0x3fffff, Math.round(dx * dx + dy * dy + dz * dz));
    keys[i] = q * mul + slot;
  }

  const view = keys.subarray(0, n);
  view.sort();

  let w = 0;
  /* Descending: farthest particle written first. */
  for (let i = n - 1; i >= 0; i--) {
    const slot = view[i] % mul;
    const o = slot * FIELDS;

    array[w] = d[o + F_X];
    array[w + 1] = d[o + F_Y];
    array[w + 2] = d[o + F_Z];

    array[w + 3] = d[o + F_SIZE];
    array[w + 4] = d[o + F_ROT];
    /* The shader's `vLife` is age, not remaining life: it fades in near 0 and
     * out near 1. */
    array[w + 5] = 1 - d[o + F_LIFE] / d[o + F_MAXLIFE];
    array[w + 6] = d[o + F_LAYER];

    array[w + 7] = d[o + F_R];
    array[w + 8] = d[o + F_G];
    array[w + 9] = d[o + F_B];
    array[w + 10] = d[o + F_A];

    array[w + 11] = d[o + F_U0];
    array[w + 12] = d[o + F_V0];
    array[w + 13] = d[o + F_DU];
    array[w + 14] = d[o + F_DV];

    array[w + 15] = d[o + F_SKY];
    array[w + 16] = d[o + F_BLOCK];
    w += INSTANCE_FLOATS;
  }

  return { array, count: n, floats: INSTANCE_FLOATS, stride: INSTANCE_BYTES };
}
