/*
 * mobs.js — the things that move on their own.
 *
 * Eight of them, in Minecraft's proportions and with Minecraft's rules: pigs
 * and cows and sheep and chickens wander the grass in daylight, and zombies,
 * skeletons, creepers and spiders appear where the light does not reach and
 * come looking. The spawn rules are the original's, and they are the reason
 * the game has a rhythm at all — a cave is frightening because block light
 * below eight is the whole condition, and morning is a relief because
 * daylight burns what is left.
 *
 * A model here is a list of boxes in Minecraft's 1/16-block "pixel" units,
 * each attached to a named bone. The renderer poses the bones and the shader
 * transforms the vertices, so a walking zombie is one draw call rather than
 * six. Getting the proportions right matters more than the shading: a creeper
 * is recognisable from its silhouette alone, and a creeper with the wrong leg
 * length is recognisable as wrong.
 */

import { blockDef, isSolid, BLOCK } from '../world/blocks.js';
import { moveAABB } from './physics.js';
import { ITEM } from './items.js';

/* ------------------------------------------------------------------ *
 * The models
 *
 * Boxes are [x, y, z, w, h, d] in pixels, with the origin at the bone's pivot
 * and y up. `uv` is the top-left of the box's cross on the skin.
 * ------------------------------------------------------------------ */

const BONES = ['root', 'head', 'body', 'arm_l', 'arm_r', 'leg_l', 'leg_r',
  'leg_a', 'leg_b', 'leg_c', 'leg_d', 'wing_l', 'wing_r'];

export const MODELS = {
  zombie: {
    height: 1.95, width: 0.6, skin: 'zombie',
    parts: [
      { bone: 'head', pivot: [0, 24, 0], box: [-4, 0, -4, 8, 8, 8], uv: [0, 0] },
      { bone: 'body', pivot: [0, 12, 0], box: [-4, 0, -2, 8, 12, 4], uv: [16, 16] },
      { bone: 'arm_r', pivot: [-5, 22, 0], box: [-2, -10, -2, 4, 12, 4], uv: [40, 16] },
      { bone: 'arm_l', pivot: [5, 22, 0], box: [-2, -10, -2, 4, 12, 4], uv: [40, 16] },
      { bone: 'leg_r', pivot: [-2, 12, 0], box: [-2, -12, -2, 4, 12, 4], uv: [0, 16] },
      { bone: 'leg_l', pivot: [2, 12, 0], box: [-2, -12, -2, 4, 12, 4], uv: [0, 16] },
    ],
  },
  skeleton: {
    height: 1.95, width: 0.6, skin: 'skeleton',
    parts: [
      { bone: 'head', pivot: [0, 24, 0], box: [-4, 0, -4, 8, 8, 8], uv: [0, 0] },
      { bone: 'body', pivot: [0, 12, 0], box: [-4, 0, -2, 8, 12, 4], uv: [16, 16] },
      { bone: 'arm_r', pivot: [-5, 22, 0], box: [-1, -10, -1, 2, 12, 2], uv: [40, 16] },
      { bone: 'arm_l', pivot: [5, 22, 0], box: [-1, -10, -1, 2, 12, 2], uv: [40, 16] },
      { bone: 'leg_r', pivot: [-2, 12, 0], box: [-1, -12, -1, 2, 12, 2], uv: [0, 16] },
      { bone: 'leg_l', pivot: [2, 12, 0], box: [-1, -12, -1, 2, 12, 2], uv: [0, 16] },
    ],
  },
  creeper: {
    height: 1.7, width: 0.6, skin: 'creeper',
    parts: [
      { bone: 'head', pivot: [0, 18, 0], box: [-4, 0, -4, 8, 8, 8], uv: [0, 0] },
      { bone: 'body', pivot: [0, 6, 0], box: [-4, 0, -2, 8, 12, 4], uv: [16, 16] },
      /* Four stubby legs at the corners — the creeper has no arms, which is
       * exactly why the silhouette is unmistakable. */
      { bone: 'leg_a', pivot: [-2, 6, 4], box: [-2, -6, -2, 4, 6, 4], uv: [0, 16] },
      { bone: 'leg_b', pivot: [2, 6, 4], box: [-2, -6, -2, 4, 6, 4], uv: [0, 16] },
      { bone: 'leg_c', pivot: [-2, 6, -4], box: [-2, -6, -2, 4, 6, 4], uv: [0, 16] },
      { bone: 'leg_d', pivot: [2, 6, -4], box: [-2, -6, -2, 4, 6, 4], uv: [0, 16] },
    ],
  },
  spider: {
    height: 0.9, width: 1.4, skin: 'spider',
    parts: [
      { bone: 'head', pivot: [0, 9, -3], box: [-4, -4, -8, 8, 8, 8], uv: [32, 4] },
      { bone: 'body', pivot: [0, 9, 0], box: [-3, -3, -3, 6, 6, 6], uv: [0, 0] },
      { bone: 'body', pivot: [0, 9, 6], box: [-5, -4, 0, 10, 8, 12], uv: [0, 12] },
      { bone: 'leg_a', pivot: [-3, 9, -1], box: [-14, -1, -1, 14, 2, 2], uv: [18, 0] },
      { bone: 'leg_b', pivot: [3, 9, -1], box: [0, -1, -1, 14, 2, 2], uv: [18, 0] },
      { bone: 'leg_c', pivot: [-3, 9, 1], box: [-14, -1, -1, 14, 2, 2], uv: [18, 0] },
      { bone: 'leg_d', pivot: [3, 9, 1], box: [0, -1, -1, 14, 2, 2], uv: [18, 0] },
    ],
  },
  pig: {
    height: 0.9, width: 0.9, skin: 'pig',
    parts: [
      { bone: 'head', pivot: [0, 12, -6], box: [-4, -4, -8, 8, 8, 8], uv: [0, 0] },
      { bone: 'body', pivot: [0, 12, 0], box: [-5, -4, -8, 10, 8, 16], uv: [28, 8] },
      { bone: 'leg_a', pivot: [-3, 6, -5], box: [-2, -6, -2, 4, 6, 4], uv: [0, 16] },
      { bone: 'leg_b', pivot: [3, 6, -5], box: [-2, -6, -2, 4, 6, 4], uv: [0, 16] },
      { bone: 'leg_c', pivot: [-3, 6, 5], box: [-2, -6, -2, 4, 6, 4], uv: [0, 16] },
      { bone: 'leg_d', pivot: [3, 6, 5], box: [-2, -6, -2, 4, 6, 4], uv: [0, 16] },
    ],
  },
  cow: {
    height: 1.4, width: 0.9, skin: 'cow',
    parts: [
      { bone: 'head', pivot: [0, 18, -8], box: [-4, -4, -6, 8, 8, 6], uv: [0, 0] },
      { bone: 'body', pivot: [0, 17, 0], box: [-6, -5, -9, 12, 10, 18], uv: [18, 4] },
      { bone: 'leg_a', pivot: [-4, 12, -6], box: [-2, -12, -2, 4, 12, 4], uv: [0, 16] },
      { bone: 'leg_b', pivot: [4, 12, -6], box: [-2, -12, -2, 4, 12, 4], uv: [0, 16] },
      { bone: 'leg_c', pivot: [-4, 12, 6], box: [-2, -12, -2, 4, 12, 4], uv: [0, 16] },
      { bone: 'leg_d', pivot: [4, 12, 6], box: [-2, -12, -2, 4, 12, 4], uv: [0, 16] },
    ],
  },
  sheep: {
    height: 1.3, width: 0.9, skin: 'sheep',
    parts: [
      { bone: 'head', pivot: [0, 16, -8], box: [-3, -3, -6, 6, 6, 6], uv: [0, 0] },
      { bone: 'body', pivot: [0, 15, 0], box: [-5, -5, -8, 10, 10, 16], uv: [18, 4] },
      { bone: 'leg_a', pivot: [-3, 10, -5], box: [-2, -10, -2, 4, 10, 4], uv: [0, 16] },
      { bone: 'leg_b', pivot: [3, 10, -5], box: [-2, -10, -2, 4, 10, 4], uv: [0, 16] },
      { bone: 'leg_c', pivot: [-3, 10, 5], box: [-2, -10, -2, 4, 10, 4], uv: [0, 16] },
      { bone: 'leg_d', pivot: [3, 10, 5], box: [-2, -10, -2, 4, 10, 4], uv: [0, 16] },
    ],
  },
  chicken: {
    height: 0.7, width: 0.4, skin: 'chicken',
    parts: [
      { bone: 'head', pivot: [0, 9, -4], box: [-2, -3, -5, 4, 6, 3], uv: [0, 0] },
      { bone: 'body', pivot: [0, 8, 0], box: [-3, -4, -3, 6, 8, 6], uv: [0, 9] },
      { bone: 'wing_l', pivot: [3, 10, 0], box: [0, -4, -3, 1, 5, 6], uv: [24, 13] },
      { bone: 'wing_r', pivot: [-3, 10, 0], box: [-1, -4, -3, 1, 5, 6], uv: [24, 13] },
      { bone: 'leg_a', pivot: [-2, 4, 0], box: [-1, -4, -3, 3, 4, 3], uv: [26, 0] },
      { bone: 'leg_b', pivot: [2, 4, 0], box: [-1, -4, -3, 3, 4, 3], uv: [26, 0] },
    ],
  },
};

export const MOB = {
  ZOMBIE: 'zombie', SKELETON: 'skeleton', CREEPER: 'creeper', SPIDER: 'spider',
  PIG: 'pig', COW: 'cow', SHEEP: 'sheep', CHICKEN: 'chicken',
};

const HOSTILE = new Set(['zombie', 'skeleton', 'creeper', 'spider']);
const PASSIVE = ['pig', 'cow', 'sheep', 'chicken'];

const STATS = {
  zombie: { hp: 20, damage: 3, speed: 2.4, sight: 20, burns: true },
  skeleton: { hp: 20, damage: 2, speed: 2.6, sight: 20, burns: true, ranged: 8 },
  creeper: { hp: 20, damage: 0, speed: 2.4, sight: 18, burns: false, fuse: 1.5 },
  spider: { hp: 16, damage: 2, speed: 3.2, sight: 16, burns: false, climbs: true },
  pig: { hp: 10, damage: 0, speed: 1.6, sight: 0 },
  cow: { hp: 10, damage: 0, speed: 1.6, sight: 0 },
  sheep: { hp: 8, damage: 0, speed: 1.7, sight: 0 },
  chicken: { hp: 4, damage: 0, speed: 1.5, sight: 0 },
};

const DROPS = {
  zombie: [[ITEM.ROTTEN_FLESH, 0, 2]],
  skeleton: [[ITEM.BONE, 0, 2], [ITEM.ARROW, 0, 2]],
  creeper: [[ITEM.GUNPOWDER, 0, 2]],
  spider: [[ITEM.STRING, 0, 2]],
  pig: [[ITEM.RAW_PORKCHOP, 1, 3]],
  cow: [[ITEM.RAW_BEEF, 1, 3], [ITEM.LEATHER, 0, 2]],
  sheep: [[ITEM.RAW_MUTTON, 1, 2], [ITEM.WHITE_WOOL, 1, 1]],
  chicken: [[ITEM.RAW_CHICKEN, 1, 1], [ITEM.FEATHER, 0, 2]],
};

/* ------------------------------------------------------------------ *
 * A mob
 * ------------------------------------------------------------------ */

export class Mob {
  constructor(kind, x, y, z) {
    const s = STATS[kind] || STATS.pig;
    const m = MODELS[kind] || MODELS.pig;
    this.kind = kind;
    this.pos = { x, y, z };
    this.vel = { x: 0, y: 0, z: 0 };
    this.yaw = Math.random() * Math.PI * 2;
    this.headYaw = this.yaw;
    this.headPitch = 0;
    this.health = s.hp;
    this.maxHealth = s.hp;
    this.width = m.width;
    this.height = m.height;
    this.onGround = false;
    this.hostile = HOSTILE.has(kind);
    this.state = 'idle';
    this.target = null;
    this.wander = { x, z, timer: 0 };
    this.attackCd = 0;
    this.fuse = 0;
    this.hurtTime = 0;
    this.burning = 0;
    this.walkPhase = 0;
    this.walkSpeed = 0;
    this.dead = false;
    this.age = 0;
    this.path = null;
    this.pathAt = 0;
    this.mesh = null;
  }

  aabb(out) {
    const h = this.width / 2;
    const o = out || {};
    o.minX = this.pos.x - h; o.maxX = this.pos.x + h;
    o.minY = this.pos.y; o.maxY = this.pos.y + this.height;
    o.minZ = this.pos.z - h; o.maxZ = this.pos.z + h;
    return o;
  }

  damage(n, audio) {
    if (this.dead) return;
    this.health -= n;
    this.hurtTime = 0.4;
    if (audio) audio.mob(this.kind, this.pos);
    if (this.health <= 0) { this.health = 0; this.dead = true; }
  }

  drops() {
    const out = [];
    for (const [id, lo, hi] of DROPS[this.kind] || []) {
      const n = lo + Math.floor(Math.random() * (hi - lo + 1));
      if (n > 0) out.push({ id, count: n });
    }
    return out;
  }
}

/* ------------------------------------------------------------------ *
 * Steering
 * ------------------------------------------------------------------ */

const box = {};

function stepMob(mob, dt, world, audio) {
  const s = STATS[mob.kind];

  mob.vel.y -= 26 * dt;
  if (mob.vel.y < -60) mob.vel.y = -60;

  mob.aabb(box);
  const r = moveAABB(world, box, mob.vel, dt);
  const moved = Math.hypot(r.x - mob.pos.x, r.z - mob.pos.z);
  mob.pos.x = r.x; mob.pos.y = r.y; mob.pos.z = r.z;
  mob.onGround = r.onGround;
  if (r.onGround && mob.vel.y < 0) mob.vel.y = 0;

  /* Bumping a wall while trying to walk means jump, which is the whole of
   * Minecraft's obstacle avoidance and is usually enough. */
  if ((r.collidedX || r.collidedZ) && mob.onGround && moved < 0.01) {
    if (s.climbs) mob.vel.y = 6;
    else mob.vel.y = 8.2;
  }

  const speed = Math.hypot(mob.vel.x, mob.vel.z);
  mob.walkSpeed = speed;
  mob.walkPhase += speed * dt * 2.2;

  /* Drowning and burning, both of which the daylight rules depend on. */
  const head = world.getBlock(Math.floor(mob.pos.x), Math.floor(mob.pos.y + mob.height * 0.9), Math.floor(mob.pos.z));
  if (head === BLOCK.LAVA) mob.damage(4 * dt, audio);
  if (mob.burning > 0) {
    mob.burning -= dt;
    mob.damage(dt * 2, audio);
    if (head === BLOCK.WATER) mob.burning = 0;
  }
}

function faceToward(mob, x, z, dt) {
  const want = Math.atan2(x - mob.pos.x, z - mob.pos.z);
  let d = want - mob.yaw;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  mob.yaw += d * Math.min(1, dt * 7);
  mob.headYaw = mob.yaw;
}

function walkToward(mob, x, z, speed) {
  const dx = x - mob.pos.x, dz = z - mob.pos.z;
  const d = Math.hypot(dx, dz);
  if (d < 0.001) return;
  mob.vel.x = (dx / d) * speed;
  mob.vel.z = (dz / d) * speed;
}

function canSee(world, mob, p) {
  const ox = mob.pos.x, oy = mob.pos.y + mob.height * 0.9, oz = mob.pos.z;
  const dx = p.x - ox, dy = (p.y + 1.5) - oy, dz = p.z - oz;
  const len = Math.hypot(dx, dy, dz);
  if (len < 0.001) return true;
  const hit = world.raycast({ x: ox, y: oy, z: oz },
    { x: dx / len, y: dy / len, z: dz / len }, Math.min(len, 24));
  return !hit || hit.dist >= len - 0.6;
}

/* ------------------------------------------------------------------ *
 * The update
 * ------------------------------------------------------------------ */

export function updateMobs(mobs, dt, world, player, env, audio, effects) {
  for (let i = mobs.length - 1; i >= 0; i--) {
    const mob = mobs[i];
    if (mob.dead) {
      if (effects && effects.onMobDeath) effects.onMobDeath(mob);
      mobs.splice(i, 1);
      continue;
    }

    mob.age += dt;
    if (mob.hurtTime > 0) mob.hurtTime -= dt;
    if (mob.attackCd > 0) mob.attackCd -= dt;

    const s = STATS[mob.kind];
    const dx = player.pos.x - mob.pos.x;
    const dz = player.pos.z - mob.pos.z;
    const dy = player.pos.y - mob.pos.y;
    const dist = Math.hypot(dx, dy, dz);

    /* --- daylight ------------------------------------------------- */
    if (s.burns && env.skyLight >= 12 && mob.burning <= 0) {
      const l = world.getLight(Math.floor(mob.pos.x), Math.floor(mob.pos.y + 1), Math.floor(mob.pos.z));
      const head = world.getBlock(Math.floor(mob.pos.x), Math.floor(mob.pos.y + 1), Math.floor(mob.pos.z));
      if (l.sky >= 14 && head !== BLOCK.WATER) mob.burning = 6;
    }

    /* --- despawn -------------------------------------------------- */
    if (mob.hostile && dist > 46) { mobs.splice(i, 1); continue; }
    if (!mob.hostile && dist > 90) { mobs.splice(i, 1); continue; }

    if (mob.hostile && dist < s.sight && player.mode !== 'creative' && canSee(world, mob, player.pos)) {
      mob.state = 'chase';
      mob.target = player;
    } else if (mob.state === 'chase' && dist > s.sight * 1.4) {
      mob.state = 'idle';
      mob.target = null;
    }

    if (mob.state === 'chase') {
      faceToward(mob, player.pos.x, player.pos.z, dt);
      mob.headPitch = Math.atan2(dy, Math.hypot(dx, dz));

      if (mob.kind === 'creeper') {
        /* Walk up, stop at three blocks, hiss, swell, go off. */
        if (dist > 3.2) { walkToward(mob, player.pos.x, player.pos.z, s.speed); mob.fuse = 0; }
        else {
          mob.vel.x = mob.vel.z = 0;
          if (mob.fuse === 0 && audio) audio.mob('creeper', mob.pos);
          mob.fuse += dt;
          if (mob.fuse >= s.fuse) {
            explode(world, mob, player, audio, effects);
            mobs.splice(i, 1);
            continue;
          }
        }
      } else if (s.ranged) {
        /* Skeletons keep their distance and shoot. */
        if (dist > s.ranged + 2) walkToward(mob, player.pos.x, player.pos.z, s.speed);
        else if (dist < s.ranged - 2) walkToward(mob, mob.pos.x - dx, mob.pos.z - dz, s.speed * 0.7);
        else { mob.vel.x = mob.vel.z = 0; }
        if (mob.attackCd <= 0 && dist < s.ranged + 4) {
          mob.attackCd = 2;
          player.damage(s.damage, 'mob', mob);
          if (audio) audio.mob('skeleton', mob.pos);
        }
      } else {
        walkToward(mob, player.pos.x, player.pos.z, s.speed);
        if (dist < 1.6 && mob.attackCd <= 0) {
          mob.attackCd = 1;
          player.damage(s.damage, 'mob', mob);
          player.knockback(dx / (dist || 1), dz / (dist || 1), 0.8);
          if (audio) audio.mob(mob.kind, mob.pos);
        }
      }
    } else {
      /* Wandering. A new destination every few seconds, and a pause between
       * them, which is what stops a field of cows looking like a shoal. */
      mob.wander.timer -= dt;
      if (mob.wander.timer <= 0) {
        mob.wander.timer = 3 + Math.random() * 6;
        if (Math.random() < 0.6) {
          const a = Math.random() * Math.PI * 2;
          const r = 3 + Math.random() * 7;
          mob.wander.x = mob.pos.x + Math.cos(a) * r;
          mob.wander.z = mob.pos.z + Math.sin(a) * r;
        } else {
          mob.wander.x = mob.pos.x;
          mob.wander.z = mob.pos.z;
        }
        if (!mob.hostile && Math.random() < 0.25 && audio) audio.mob(mob.kind, mob.pos);
      }
      const wd = Math.hypot(mob.wander.x - mob.pos.x, mob.wander.z - mob.pos.z);
      if (wd > 0.6) {
        faceToward(mob, mob.wander.x, mob.wander.z, dt);
        /* Do not walk off a cliff taller than three blocks. */
        const ax = mob.pos.x + Math.sin(mob.yaw) * 0.8;
        const az = mob.pos.z + Math.cos(mob.yaw) * 0.8;
        const drop = mob.pos.y - world.highestBlock(Math.floor(ax), Math.floor(az));
        if (drop < 3.5) walkToward(mob, mob.wander.x, mob.wander.z, s.speed * 0.5);
        else { mob.vel.x = mob.vel.z = 0; mob.wander.timer = 0; }
      } else {
        mob.vel.x *= 0.6; mob.vel.z *= 0.6;
      }
      mob.headPitch *= 0.9;
    }

    stepMob(mob, dt, world, audio);
  }
}

function explode(world, mob, player, audio, effects) {
  const R = 3;
  if (audio) audio.mob('explode', mob.pos);
  if (effects && effects.particles) effects.particles.emitExplosion(mob.pos.x, mob.pos.y + 0.5, mob.pos.z, R);
  const cx = Math.floor(mob.pos.x), cy = Math.floor(mob.pos.y), cz = Math.floor(mob.pos.z);
  for (let y = -R; y <= R; y++) {
    for (let z = -R; z <= R; z++) {
      for (let x = -R; x <= R; x++) {
        const d = Math.hypot(x, y, z);
        if (d > R) continue;
        const id = world.getBlock(cx + x, cy + y, cz + z);
        if (!id) continue;
        const def = blockDef(id);
        if (def.hardness < 0 || def.hardness > 12) continue;   /* not bedrock, not obsidian */
        if (Math.random() > 1 - d / (R + 1)) continue;
        world.setBlock(cx + x, cy + y, cz + z, 0);
      }
    }
  }
  const dx = player.pos.x - mob.pos.x, dy = player.pos.y - mob.pos.y, dz = player.pos.z - mob.pos.z;
  const dist = Math.hypot(dx, dy, dz);
  if (dist < R * 2.2 && player.mode !== 'creative') {
    player.damage(Math.max(1, Math.round(22 * (1 - dist / (R * 2.2)))), 'mob', mob);
    player.knockback(dx / (dist || 1), dz / (dist || 1), 2.2);
  }
}

/* ------------------------------------------------------------------ *
 * Spawning
 *
 * Minecraft's rules, because they are what give the world its rhythm:
 * hostiles need an opaque floor, block light under eight and sky light under
 * eight, and a ring between 24 and 44 blocks from the player. Passives need
 * grass and daylight. Both are capped, or a night's worth of zombies
 * accumulates into a wall.
 * ------------------------------------------------------------------ */

const HOSTILE_CAP = 34;
const PASSIVE_CAP = 12;
let spawnAccum = 0;

export function spawnCycle(world, player, env, dt, mobs) {
  spawnAccum += dt;
  if (spawnAccum < 1.2) return;
  spawnAccum = 0;

  let hostiles = 0, passives = 0;
  for (const m of mobs) (m.hostile ? hostiles++ : passives++);

  if (hostiles < HOSTILE_CAP) trySpawnHostile(world, player, env, mobs);
  if (passives < PASSIVE_CAP && env.skyLight >= 9) trySpawnPassive(world, player, mobs);
}

function pickSpot(player, min, max) {
  const a = Math.random() * Math.PI * 2;
  const r = min + Math.random() * (max - min);
  return {
    x: Math.floor(player.pos.x + Math.cos(a) * r),
    z: Math.floor(player.pos.z + Math.sin(a) * r),
  };
}

function trySpawnHostile(world, player, env, mobs) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const { x, z } = pickSpot(player, 24, 44);
    /* Search a vertical band around the player rather than only the surface,
     * so caves fill up too — which is where hostiles are supposed to be. */
    const yTop = Math.min(120, Math.floor(player.pos.y) + 22);
    const yBot = Math.max(6, Math.floor(player.pos.y) - 26);
    const y = yBot + Math.floor(Math.random() * (yTop - yBot));

    const floor = world.getBlock(x, y - 1, z);
    if (!floor || !isSolid(floor) || blockDef(floor).render !== 'cube') continue;
    if (world.getBlock(x, y, z) !== 0 || world.getBlock(x, y + 1, z) !== 0) continue;

    const l = world.getLight(x, y, z);
    if (l.block >= 8) continue;
    if (l.sky > 7 && env.skyLight >= 12) continue;

    const kinds = ['zombie', 'zombie', 'skeleton', 'creeper', 'spider'];
    const kind = kinds[Math.floor(Math.random() * kinds.length)];
    const pack = 1 + Math.floor(Math.random() * 3);
    for (let i = 0; i < pack; i++) {
      const ox = x + (i ? Math.floor(Math.random() * 3) - 1 : 0);
      const oz = z + (i ? Math.floor(Math.random() * 3) - 1 : 0);
      if (world.getBlock(ox, y, oz) !== 0) continue;
      mobs.push(new Mob(kind, ox + 0.5, y, oz + 0.5));
    }
    return;
  }
}

function trySpawnPassive(world, player, mobs) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const { x, z } = pickSpot(player, 22, 50);
    const y = world.highestBlock(x, z) + 1;
    if (y < 2 || y > 120) continue;
    if (world.getBlock(x, y - 1, z) !== BLOCK.GRASS_BLOCK) continue;
    if (world.getBlock(x, y, z) !== 0) continue;
    const l = world.getLight(x, y, z);
    if (l.sky < 9) continue;

    const kind = PASSIVE[Math.floor(Math.random() * PASSIVE.length)];
    const pack = 2 + Math.floor(Math.random() * 3);
    for (let i = 0; i < pack; i++) {
      const ox = x + Math.floor(Math.random() * 5) - 2;
      const oz = z + Math.floor(Math.random() * 5) - 2;
      const oy = world.highestBlock(ox, oz) + 1;
      if (world.getBlock(ox, oy, oz) !== 0) continue;
      mobs.push(new Mob(kind, ox + 0.5, oy, oz + 0.5));
    }
    return;
  }
}

/* ------------------------------------------------------------------ *
 * Posing
 *
 * Arms and legs swing in opposite phase off one walk counter; the spider's
 * eight legs run as two alternating groups of four; a chicken's wings flap
 * when it is falling. Everything is a rotation about the bone's pivot, which
 * the renderer turns into the matrix palette.
 * ------------------------------------------------------------------ */

export function poseMob(mob, out) {
  const p = out || {};
  const swing = Math.sin(mob.walkPhase) * Math.min(1, mob.walkSpeed / 3) * 0.9;
  const counter = Math.cos(mob.walkPhase) * Math.min(1, mob.walkSpeed / 3) * 0.9;

  p.root = { ry: mob.yaw };
  p.head = { rx: mob.headPitch, ry: mob.headYaw - mob.yaw };
  p.body = {};

  if (mob.kind === 'zombie' || mob.kind === 'skeleton') {
    /* Arms forward, always — the pose everyone can draw from memory. */
    p.arm_r = { rx: -1.5 + swing * 0.25 };
    p.arm_l = { rx: -1.5 - swing * 0.25 };
    p.leg_r = { rx: swing };
    p.leg_l = { rx: -swing };
  } else if (mob.kind === 'spider') {
    const a = swing * 0.7, b = counter * 0.7;
    p.leg_a = { rz: 0.5 + a, ry: 0.6 };
    p.leg_b = { rz: -0.5 - b, ry: -0.6 };
    p.leg_c = { rz: 0.5 + b, ry: -0.6 };
    p.leg_d = { rz: -0.5 - a, ry: 0.6 };
  } else if (mob.kind === 'creeper') {
    p.leg_a = { rx: swing }; p.leg_b = { rx: -swing };
    p.leg_c = { rx: -swing }; p.leg_d = { rx: swing };
    if (mob.fuse > 0) {
      const s = 1 + Math.sin(mob.fuse * 22) * 0.14 * (mob.fuse / 1.5);
      p.body = { scale: s };
      p.head = { ...p.head, scale: s };
    }
  } else if (mob.kind === 'chicken') {
    p.leg_a = { rx: swing }; p.leg_b = { rx: -swing };
    const flap = mob.onGround ? 0 : Math.sin(mob.age * 26) * 1.1;
    p.wing_l = { rz: flap };
    p.wing_r = { rz: -flap };
  } else {
    p.leg_a = { rx: swing }; p.leg_b = { rx: -swing };
    p.leg_c = { rx: -swing }; p.leg_d = { rx: swing };
  }
  return p;
}

export { BONES, HOSTILE, PASSIVE, STATS };
