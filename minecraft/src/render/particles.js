/*
 * particles.js — the small things that sell the big ones.
 *
 * Break a block in Minecraft and a dozen chips of exactly that block spray out
 * of the hole. That single effect does more for the feel of mining than any
 * amount of shader work, because it is the only confirmation that the swing
 * connected. The rule that makes it work is that a chip is a random 4x4 texel
 * crop of the block's own texture — never a generic brown puff — so the
 * particles always match, including for blocks nobody thought about.
 *
 * Storage is one flat Float32Array with a free list. Thousands of particles as
 * thousands of little objects is thousands of chances for the collector to
 * stall a frame, and a rainstorm is exactly the moment that must not happen.
 */

import { blockDef, isSolid } from '../world/blocks.js';
import { hash3 } from '../core/rng.js';

/* Per particle: x y z  vx vy vz  size life maxLife  layer u v  r g b  gravity drag */
const STRIDE = 17;
const P_X = 0, P_Y = 1, P_Z = 2, P_VX = 3, P_VY = 4, P_VZ = 5,
  P_SIZE = 6, P_LIFE = 7, P_MAX = 8, P_LAYER = 9, P_U = 10, P_V = 11,
  P_R = 12, P_G = 13, P_B = 14, P_GRAV = 15, P_DRAG = 16;

/* Per instance, as the PARTICLE shader wants it:
 * vec3 position, vec2 size+layer, vec4 colour+alpha, float uvRect packed. */
const INST = 10;

export class ParticleSystem {
  constructor(max = 4000) {
    this.max = max;
    this.data = new Float32Array(max * STRIDE);
    this.alive = new Uint8Array(max);
    this.free = new Int32Array(max);
    for (let i = 0; i < max; i++) this.free[i] = max - 1 - i;
    this.freeN = max;
    this.count = 0;
    this.instances = new Float32Array(max * INST);
    this.order = new Int32Array(max);
    this.dist = new Float32Array(max);
  }

  clear() {
    this.alive.fill(0);
    this.freeN = this.max;
    for (let i = 0; i < this.max; i++) this.free[i] = this.max - 1 - i;
    this.count = 0;
  }

  spawn(x, y, z, vx, vy, vz, size, life, layer, u, v, r, g, b, grav = 1, drag = 0.86) {
    if (!this.freeN) return -1;
    const i = this.free[--this.freeN];
    this.alive[i] = 1;
    this.count++;
    const d = this.data, o = i * STRIDE;
    d[o + P_X] = x; d[o + P_Y] = y; d[o + P_Z] = z;
    d[o + P_VX] = vx; d[o + P_VY] = vy; d[o + P_VZ] = vz;
    d[o + P_SIZE] = size; d[o + P_LIFE] = life; d[o + P_MAX] = life;
    d[o + P_LAYER] = layer; d[o + P_U] = u; d[o + P_V] = v;
    d[o + P_R] = r; d[o + P_G] = g; d[o + P_B] = b;
    d[o + P_GRAV] = grav; d[o + P_DRAG] = drag;
    return i;
  }

  kill(i) {
    if (!this.alive[i]) return;
    this.alive[i] = 0;
    this.count--;
    this.free[this.freeN++] = i;
  }

  /* ---------------------------------------------------------------- *
   * Emitters
   * ---------------------------------------------------------------- */

  /*
   * The crop is the whole trick. A 4/16 window into the block's own texture,
   * placed randomly, means a chip of grass is green on one side and brown on
   * the other, and a chip of an ore has ore in it. No per-block particle
   * colours to maintain and nothing that can be wrong.
   */
  emitBreak(x, y, z, blockId, layer, n = 14) {
    for (let i = 0; i < n; i++) {
      const u = Math.floor(Math.random() * 13) / 16;
      const v = Math.floor(Math.random() * 13) / 16;
      this.spawn(
        x + 0.15 + Math.random() * 0.7, y + 0.15 + Math.random() * 0.7, z + 0.15 + Math.random() * 0.7,
        (Math.random() - 0.5) * 3.2, Math.random() * 3.4 + 0.6, (Math.random() - 0.5) * 3.2,
        0.09 + Math.random() * 0.05, 0.6 + Math.random() * 0.7,
        layer, u, v, 1, 1, 1, 1, 0.82);
    }
    void blockId;
  }

  /* A short spray from the face being hit, while mining. */
  emitHit(x, y, z, face, layer) {
    for (let i = 0; i < 2; i++) {
      const u = Math.floor(Math.random() * 13) / 16;
      const v = Math.floor(Math.random() * 13) / 16;
      this.spawn(
        x + 0.5 + face[0] * 0.55 + (Math.random() - 0.5) * 0.5,
        y + 0.5 + face[1] * 0.55 + (Math.random() - 0.5) * 0.5,
        z + 0.5 + face[2] * 0.55 + (Math.random() - 0.5) * 0.5,
        face[0] * 1.4 + (Math.random() - 0.5), face[1] * 1.4 + Math.random() * 1.2,
        face[2] * 1.4 + (Math.random() - 0.5),
        0.07, 0.35 + Math.random() * 0.3, layer, u, v, 1, 1, 1, 1, 0.8);
    }
  }

  emitPlace(x, y, z, layer) { this.emitBreak(x, y, z, 0, layer, 6); }

  emitLandingDust(x, y, z, layer, force) {
    const n = Math.min(14, 2 + Math.floor(force * 4));
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const s = 0.7 + Math.random() * 1.6;
      this.spawn(x + (Math.random() - 0.5) * 0.6, y + 0.06, z + (Math.random() - 0.5) * 0.6,
        Math.cos(a) * s, Math.random() * 0.8, Math.sin(a) * s,
        0.08, 0.4 + Math.random() * 0.4, layer,
        Math.floor(Math.random() * 13) / 16, Math.floor(Math.random() * 13) / 16,
        1, 1, 1, 0.7, 0.8);
    }
  }

  emitSplash(x, y, z, n = 12) {
    for (let i = 0; i < n; i++) {
      this.spawn(x + (Math.random() - 0.5) * 0.6, y + 0.1, z + (Math.random() - 0.5) * 0.6,
        (Math.random() - 0.5) * 2.4, 1.4 + Math.random() * 2.6, (Math.random() - 0.5) * 2.4,
        0.06, 0.4 + Math.random() * 0.4, this.waterLayer, 0.4, 0.4,
        0.62, 0.78, 1, 1, 0.9);
    }
  }

  emitBubble(x, y, z) {
    this.spawn(x + (Math.random() - 0.5) * 0.4, y, z + (Math.random() - 0.5) * 0.4,
      0, 0.9 + Math.random() * 0.5, 0, 0.05, 1.2, this.waterLayer, 0.4, 0.4,
      0.85, 0.95, 1, -0.2, 0.98);
  }

  emitSmoke(x, y, z, n = 3) {
    for (let i = 0; i < n; i++) {
      this.spawn(x + (Math.random() - 0.5) * 0.3, y, z + (Math.random() - 0.5) * 0.3,
        (Math.random() - 0.5) * 0.3, 0.5 + Math.random() * 0.4, (Math.random() - 0.5) * 0.3,
        0.12 + Math.random() * 0.1, 1.4 + Math.random(), this.particleLayer, 0.4, 0.4,
        0.24, 0.23, 0.22, -0.06, 0.94);
    }
  }

  emitFlame(x, y, z, n = 2) {
    for (let i = 0; i < n; i++) {
      this.spawn(x + (Math.random() - 0.5) * 0.24, y, z + (Math.random() - 0.5) * 0.24,
        0, 0.35 + Math.random() * 0.35, 0,
        0.09, 0.5 + Math.random() * 0.4, this.particleLayer, 0.4, 0.4,
        1, 0.62 + Math.random() * 0.25, 0.18, -0.05, 0.92);
    }
  }

  emitExplosion(x, y, z, power = 3) {
    for (let i = 0; i < 40; i++) {
      const a = Math.random() * Math.PI * 2;
      const b = Math.acos(2 * Math.random() - 1);
      const s = (2 + Math.random() * 6) * power * 0.4;
      this.spawn(x, y, z,
        Math.sin(b) * Math.cos(a) * s, Math.cos(b) * s, Math.sin(b) * Math.sin(a) * s,
        0.2 + Math.random() * 0.35, 0.7 + Math.random() * 0.8,
        this.particleLayer, 0.4, 0.4,
        1, 0.7 - Math.random() * 0.4, 0.25, 0.3, 0.88);
    }
  }

  emitCrit(x, y, z) {
    for (let i = 0; i < 8; i++) {
      this.spawn(x, y, z, (Math.random() - 0.5) * 2, Math.random() * 2, (Math.random() - 0.5) * 2,
        0.06, 0.4, this.particleLayer, 0.4, 0.4, 1, 0.9, 0.35, 1, 0.85);
    }
  }

  /*
   * Rain. Emitted in a cylinder around the player and culled per column
   * against the world height, because rain falling through a ceiling is the
   * quickest way to make weather look bolted on.
   */
  emitWeather(env, playerPos, world, dt) {
    if (!env || env.rain < 0.05 || !world || !playerPos) return;
    const wanted = Math.floor(env.rain * 260 * Math.min(dt, 0.05) * 20);
    for (let i = 0; i < wanted; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(Math.random()) * 14;
      const x = playerPos.x + Math.cos(a) * r;
      const z = playerPos.z + Math.sin(a) * r;
      const top = world.highestBlock(Math.floor(x), Math.floor(z));
      const y = Math.max(playerPos.y + 9, top + 3);
      if (top > playerPos.y + 3) continue;              /* there is a roof */
      const snow = this.snowing;
      this.spawn(x, y, z, 0, snow ? -1.6 : -14, 0,
        snow ? 0.06 : 0.035, snow ? 2.4 : 1.0, this.particleLayer, 0.4, 0.4,
        snow ? 1 : 0.62, snow ? 1 : 0.72, snow ? 1 : 0.95, 0, 1);
    }
  }

  /* ---------------------------------------------------------------- *
   * Simulation
   * ---------------------------------------------------------------- */

  update(dt, world) {
    if (dt <= 0) return;
    const d = this.data;
    const step = Math.min(dt, 0.05);
    for (let i = 0; i < this.max; i++) {
      if (!this.alive[i]) continue;
      const o = i * STRIDE;
      d[o + P_LIFE] -= dt;
      if (d[o + P_LIFE] <= 0) { this.kill(i); continue; }

      d[o + P_VY] -= 20 * d[o + P_GRAV] * step;
      const drag = Math.pow(d[o + P_DRAG], step * 60);
      d[o + P_VX] *= drag; d[o + P_VZ] *= drag;
      if (d[o + P_GRAV] > 0) d[o + P_VY] *= drag;

      const nx = d[o + P_X] + d[o + P_VX] * step;
      const ny = d[o + P_Y] + d[o + P_VY] * step;
      const nz = d[o + P_Z] + d[o + P_VZ] * step;

      /* Cheap collision: sample the destination cell, and if it is solid stop
       * the axis that got us there. Precise per-axis sweeping for a chip of
       * dirt that lives for half a second is not a good trade. */
      if (world) {
        if (isSolidAt(world, nx, d[o + P_Y], d[o + P_Z])) { d[o + P_VX] = 0; }
        else d[o + P_X] = nx;
        if (isSolidAt(world, d[o + P_X], ny, d[o + P_Z])) {
          if (d[o + P_VY] < 0) { d[o + P_VY] = 0; d[o + P_VX] *= 0.6; d[o + P_VZ] *= 0.6; }
          else d[o + P_VY] = 0;
        } else d[o + P_Y] = ny;
        if (isSolidAt(world, d[o + P_X], d[o + P_Y], nz)) { d[o + P_VZ] = 0; }
        else d[o + P_Z] = nz;
      } else {
        d[o + P_X] = nx; d[o + P_Y] = ny; d[o + P_Z] = nz;
      }
    }
  }

  /*
   * The instance buffer, back-to-front. Sorting matters: these are alpha
   * blended, and an unsorted rain shower has visible square holes in it where
   * a near drop wrote depth before a far one.
   */
  buildInstances(camPos) {
    const d = this.data;
    let n = 0;
    for (let i = 0; i < this.max; i++) {
      if (!this.alive[i]) continue;
      const o = i * STRIDE;
      const dx = d[o + P_X] - camPos.x, dy = d[o + P_Y] - camPos.y, dz = d[o + P_Z] - camPos.z;
      this.order[n] = i;
      this.dist[n] = dx * dx + dy * dy + dz * dz;
      n++;
    }
    const ord = Array.prototype.slice.call(this.order, 0, n);
    const dist = this.dist;
    ord.sort((a, b) => dist[b] - dist[a]);

    const out = this.instances;
    for (let k = 0; k < n; k++) {
      const i = ord[k];
      const o = i * STRIDE, q = k * INST;
      const t = d[o + P_LIFE] / d[o + P_MAX];
      out[q] = d[o + P_X]; out[q + 1] = d[o + P_Y]; out[q + 2] = d[o + P_Z];
      out[q + 3] = d[o + P_SIZE];
      out[q + 4] = d[o + P_LAYER];
      out[q + 5] = d[o + P_R]; out[q + 6] = d[o + P_G]; out[q + 7] = d[o + P_B];
      /* Fade the last quarter of the life rather than popping out. */
      out[q + 8] = Math.min(1, t * 4);
      out[q + 9] = d[o + P_U] + d[o + P_V] * 16;      /* the uv crop, packed */
    }
    return { array: out, count: n };
  }
}

function isSolidAt(world, x, y, z) {
  const id = world.getBlock(Math.floor(x), Math.floor(y), Math.floor(z));
  return id !== 0 && isSolid(id) && blockDef(id).render === 'cube';
}

/* The texture layers the generic emitters use. main.js fills these in once the
 * atlas exists, because this module must not import the renderer. */
ParticleSystem.prototype.particleLayer = 0;
ParticleSystem.prototype.waterLayer = 0;
ParticleSystem.prototype.snowing = false;

export function bindLayers(system, texLayerFn) {
  system.particleLayer = texLayerFn('particle');
  system.waterLayer = texLayerFn('water');
}

export { hash3 };
