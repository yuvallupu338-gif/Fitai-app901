/*
 * physics.js — the block world as something a body can bump into.
 *
 * Two ideas carry the file. The first is that a block's collision shape is not
 * always the block: a snow layer is ankle deep, a cactus is inset a pixel so
 * it catches you before its texture does, and a torch, a flower or a body of
 * water is not there at all as far as a body is concerned. The registry's
 * `solid` flag answers "is this a full cube of collision"; the render kind
 * answers everything else, so this module is the one place that translates
 * between the two.
 *
 * The second is that collision is resolved one axis at a time, in the order
 * Y, X, Z. That order is not decoration. Settling Y first means a body already
 * standing on the floor is at rest before the horizontal test runs, so walking
 * into a wall slides along it instead of catching on the seam between two
 * blocks, and a fall lands exactly on the block top rather than a float below
 * it. Reverse the order and both of those break in ways that read as "the
 * controls are sticky" rather than as a physics bug.
 *
 * The hot path does not allocate. Shapes come back as a flat array of six
 * numbers per box that the caller owns and reuses, and the sweep works in
 * module-owned scratch: at 20 ticks a second with a dozen entities the garbage
 * is what you would notice, not the arithmetic. Only `stepUp`, which runs
 * solely on the tick a body actually bumps into something, returns a fresh
 * object.
 *
 * AABB convention, shared with player.js and mobs.js:
 *   { minX, minY, minZ, maxX, maxY, maxZ }   world coordinates, Y up.
 * `moveAABB` reports the moved body as (centre x, min y, centre z) — the point
 * an entity keeps in `pos`, standing on its own feet.
 */

import { blockDef, isLiquid } from '../world/blocks.js';
import { WORLD_HEIGHT } from '../world/chunk.js';

/* ------------------------------------------------------------------ *
 * Constants
 * ------------------------------------------------------------------ */

export const STEP_HEIGHT = 0.6;      /* a slab, or one block, taken in stride */

const SNOW_HEIGHT = 2 / 16;
const CACTUS_INSET = 1 / 16;
const LIQUID_SURFACE = 8 / 9;        /* a fluid's top face sits below the top */

/* No axis may travel further than this in one sub-step. A block is one unit
 * wide, so anything approaching that per step can pass clean through a wall
 * between two tests; 0.4 leaves room for the fastest thing in the game
 * (sprint-flying at 21.78 m/s, which is 1.09 per tick) to be sub-stepped. */
const MAX_SUBSTEP = 0.4;

/* Slack for "touching" versus "overlapping". Block boxes land on integers and
 * bodies land exactly on them, so the comparisons want a margin that is small
 * enough never to open a gap a body can slip into. */
const EPS = 1e-7;

/* ------------------------------------------------------------------ *
 * Shapes
 * ------------------------------------------------------------------ */

/*
 * Every colliding box overlapping the region, appended to `out` as runs of
 * six numbers (minX, minY, minZ, maxX, maxY, maxZ). `out` is cleared first and
 * returned, so a caller keeps one array alive for the life of the process.
 */
export function blockShapes(world, minX, minY, minZ, maxX, maxY, maxZ, out) {
  const boxes = out || [];
  boxes.length = 0;

  const x0 = Math.floor(minX), x1 = Math.floor(maxX);
  const z0 = Math.floor(minZ), z1 = Math.floor(maxZ);
  const y0 = Math.max(0, Math.floor(minY));
  const y1 = Math.min(WORLD_HEIGHT - 1, Math.floor(maxY));

  for (let y = y0; y <= y1; y++) {
    for (let z = z0; z <= z1; z++) {
      for (let x = x0; x <= x1; x++) {
        const id = world.getBlock(x, y, z);
        if (id === 0) continue;
        const def = blockDef(id);
        switch (def.render) {
          case 'layer':
            /* Collidable despite `solid: false` — the flag means "full cube",
             * and a snow layer is a step, not a wall. */
            boxes.push(x, y, z, x + 1, y + SNOW_HEIGHT, z + 1);
            break;
          case 'cactus':
            boxes.push(
              x + CACTUS_INSET, y, z + CACTUS_INSET,
              x + 1 - CACTUS_INSET, y + 1 - CACTUS_INSET, z + 1 - CACTUS_INSET,
            );
            break;
          case 'cross':
          case 'torch':
          case 'liquid':
          case 'none':
            break;
          default:
            if (def.solid) boxes.push(x, y, z, x + 1, y + 1, z + 1);
        }
      }
    }
  }
  return boxes;
}

/* The name CONTRACTS.md section 12 uses for the same thing. One
 * implementation, two spellings, because callers were written against both. */
export const blockAABBs = blockShapes;

/* ------------------------------------------------------------------ *
 * Sweeping
 *
 * The three clip functions each answer one question: given a body and the
 * boxes near it, how far along this axis may it actually go? They only ever
 * shrink the movement, never reverse it, so a body that starts overlapping
 * something (a block placed inside it) is pushed by nothing and can walk out.
 * ------------------------------------------------------------------ */

function clipY(b, s, dy) {
  for (let i = 0; i < s.length; i += 6) {
    if (b.maxX <= s[i] + EPS || b.minX >= s[i + 3] - EPS) continue;
    if (b.maxZ <= s[i + 2] + EPS || b.minZ >= s[i + 5] - EPS) continue;
    if (dy > 0 && b.maxY <= s[i + 1] + EPS) {
      const d = s[i + 1] - b.maxY;
      if (d < dy) dy = d;
    } else if (dy < 0 && b.minY >= s[i + 4] - EPS) {
      const d = s[i + 4] - b.minY;
      if (d > dy) dy = d;
    }
  }
  return dy;
}

function clipX(b, s, dx) {
  for (let i = 0; i < s.length; i += 6) {
    if (b.maxY <= s[i + 1] + EPS || b.minY >= s[i + 4] - EPS) continue;
    if (b.maxZ <= s[i + 2] + EPS || b.minZ >= s[i + 5] - EPS) continue;
    if (dx > 0 && b.maxX <= s[i] + EPS) {
      const d = s[i] - b.maxX;
      if (d < dx) dx = d;
    } else if (dx < 0 && b.minX >= s[i + 3] - EPS) {
      const d = s[i + 3] - b.minX;
      if (d > dx) dx = d;
    }
  }
  return dx;
}

function clipZ(b, s, dz) {
  for (let i = 0; i < s.length; i += 6) {
    if (b.maxY <= s[i + 1] + EPS || b.minY >= s[i + 4] - EPS) continue;
    if (b.maxX <= s[i] + EPS || b.minX >= s[i + 3] - EPS) continue;
    if (dz > 0 && b.maxZ <= s[i + 2] + EPS) {
      const d = s[i + 2] - b.maxZ;
      if (d < dz) dz = d;
    } else if (dz < 0 && b.minZ >= s[i + 5] - EPS) {
      const d = s[i + 5] - b.minZ;
      if (d > dz) dz = d;
    }
  }
  return dz;
}

/* Module-owned scratch. Nothing here is re-entrant and nothing here is async,
 * so one set of buffers serves every caller. */
const shapes = [];
const workBox = { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 };
const stepBox = { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 };
const flags = { x: false, y: false, z: false, ground: false };

function copyBox(dst, src) {
  dst.minX = src.minX; dst.minY = src.minY; dst.minZ = src.minZ;
  dst.maxX = src.maxX; dst.maxY = src.maxY; dst.maxZ = src.maxZ;
  return dst;
}

function shift(b, dx, dy, dz) {
  b.minX += dx; b.maxX += dx;
  b.minY += dy; b.maxY += dy;
  b.minZ += dz; b.maxZ += dz;
}

/* Everything the body could possibly touch on its way along one axis. */
function gather(world, b, dx, dy, dz) {
  blockShapes(
    world,
    Math.min(b.minX, b.minX + dx) - EPS,
    Math.min(b.minY, b.minY + dy) - EPS,
    Math.min(b.minZ, b.minZ + dz) - EPS,
    Math.max(b.maxX, b.maxX + dx) + EPS,
    Math.max(b.maxY, b.maxY + dy) + EPS,
    Math.max(b.maxZ, b.maxZ + dz) + EPS,
    shapes,
  );
}

/*
 * One Y, X, Z pass over a whole displacement, sub-stepped so that nothing
 * tunnels. `b` is moved in place; `flags` records what it hit.
 */
function sweep(world, b, dx, dy, dz) {
  flags.x = false; flags.y = false; flags.z = false; flags.ground = false;

  const far = Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz));
  const steps = Math.max(1, Math.ceil(far / MAX_SUBSTEP));
  const sx = dx / steps, sy = dy / steps, sz = dz / steps;

  for (let i = 0; i < steps; i++) {
    if (sy !== 0) {
      gather(world, b, 0, sy, 0);
      const m = clipY(b, shapes, sy);
      if (m !== sy) {
        flags.y = true;
        if (sy < 0) flags.ground = true;
      }
      shift(b, 0, m, 0);
    }
    if (sx !== 0) {
      gather(world, b, sx, 0, 0);
      const m = clipX(b, shapes, sx);
      if (m !== sx) flags.x = true;
      shift(b, m, 0, 0);
    }
    if (sz !== 0) {
      gather(world, b, 0, 0, sz);
      const m = clipZ(b, shapes, sz);
      if (m !== sz) flags.z = true;
      shift(b, 0, 0, m);
    }
  }

  /* A body with no vertical motion at all — the first tick of a game, or one
   * standing perfectly still — never runs the downward test and would report
   * itself airborne. Probe a hair below instead of trusting velocity. */
  if (!flags.ground && dy <= 0) {
    gather(world, b, 0, -0.002, 0);
    flags.ground = clipY(b, shapes, -0.002) > -0.001;
  }
}

/*
 * Move `box` by `vel * dt` against the world. The box is not modified; the
 * result is
 *
 *   { x, y, z, onGround, collidedX, collidedY, collidedZ }
 *
 * with (x, y, z) the moved body's feet-centre. Pass `out` to avoid the object.
 */
export function moveAABB(world, box, vel, dt, out) {
  const r = out || {};
  const b = copyBox(workBox, box);

  sweep(world, b, vel.x * dt, vel.y * dt, vel.z * dt);

  r.x = (b.minX + b.maxX) * 0.5;
  r.y = b.minY;
  r.z = (b.minZ + b.maxZ) * 0.5;
  r.onGround = flags.ground;
  r.collidedX = flags.x;
  r.collidedY = flags.y;
  r.collidedZ = flags.z;
  return r;
}

/*
 * The automatic step. Minecraft lets a walking body climb 0.6 of a block — a
 * slab, a stair, the lip of a path — without a jump, and a voxel game without
 * it feels broken within about four seconds of walking.
 *
 * `vel` here is a horizontal displacement for this tick ({x, z} in blocks),
 * not a velocity: the caller has already tried the plain move and knows how
 * much of it was refused. Returns `{ x, y, z, dx, dz }` — the feet-centre after
 * stepping and how far it actually travelled horizontally — or null when there
 * is nothing to step onto. The caller takes it only if `dx, dz` beat what the
 * plain move managed, which is what stops a body from ratcheting up a wall.
 */
export function stepUp(world, box, vel) {
  const dx = vel.x || 0;
  const dz = vel.z || 0;
  if (dx === 0 && dz === 0) return null;

  const b = copyBox(stepBox, box);
  const startX = (b.minX + b.maxX) * 0.5;
  const startZ = (b.minZ + b.maxZ) * 0.5;
  const startY = b.minY;

  /* Up first, but only as far as the ceiling allows: stepping under a
   * one-block overhang must not shove the head into it. */
  gather(world, b, 0, STEP_HEIGHT, 0);
  const up = clipY(b, shapes, STEP_HEIGHT);
  if (up <= EPS) return null;
  shift(b, 0, up, 0);

  sweep(world, b, dx, 0, dz);

  /* Back down onto whatever is now underfoot. */
  gather(world, b, 0, -up, 0);
  shift(b, 0, clipY(b, shapes, -up), 0);

  const movedX = (b.minX + b.maxX) * 0.5 - startX;
  const movedZ = (b.minZ + b.maxZ) * 0.5 - startZ;
  if (Math.abs(movedX) < EPS && Math.abs(movedZ) < EPS) return null;
  /* Ending lower than we began means we stepped off, not up, and the plain
   * move already handles that correctly. */
  if (b.minY < startY - EPS) return null;

  return { x: (b.minX + b.maxX) * 0.5, y: b.minY, z: (b.minZ + b.maxZ) * 0.5, dx: movedX, dz: movedZ };
}

/* ------------------------------------------------------------------ *
 * Fluids
 *
 * Fluids have no collision box, so they are tested by overlap rather than by
 * sweeping. `id` optionally narrows the test to one fluid, which is how the
 * player tells "swimming" from "on fire".
 * ------------------------------------------------------------------ */

function matches(world, x, y, z, id) {
  const b = world.getBlock(x, y, z);
  if (!isLiquid(b)) return 0;
  return id === undefined || b === id ? b : 0;
}

export function isInLiquid(world, box, id) {
  const x0 = Math.floor(box.minX + 0.001), x1 = Math.floor(box.maxX - 0.001);
  const z0 = Math.floor(box.minZ + 0.001), z1 = Math.floor(box.maxZ - 0.001);
  const y0 = Math.max(0, Math.floor(box.minY + 0.001));
  const y1 = Math.min(WORLD_HEIGHT - 1, Math.floor(box.maxY - 0.001));

  for (let y = y0; y <= y1; y++) {
    for (let z = z0; z <= z1; z++) {
      for (let x = x0; x <= x1; x++) {
        if (matches(world, x, y, z, id)) return true;
      }
    }
  }
  return false;
}

/*
 * How deep the body is standing in fluid, in blocks measured up from its feet
 * and never more than its own height. Buoyancy reads this, and so does the
 * decision to play a splash rather than a footstep.
 */
export function liquidDepth(world, box, id) {
  const x0 = Math.floor(box.minX + 0.001), x1 = Math.floor(box.maxX - 0.001);
  const z0 = Math.floor(box.minZ + 0.001), z1 = Math.floor(box.maxZ - 0.001);
  const y0 = Math.max(0, Math.floor(box.minY + 0.001));
  const y1 = Math.min(WORLD_HEIGHT - 1, Math.floor(box.maxY - 0.001));

  let top = -Infinity;
  for (let y = y0; y <= y1; y++) {
    for (let z = z0; z <= z1; z++) {
      for (let x = x0; x <= x1; x++) {
        if (!matches(world, x, y, z, id)) continue;
        /* Only the topmost cell of a column has a surface below the block
         * top; anything with more fluid above it is filled to the brim. */
        const surface = matches(world, x, y + 1, z, id) ? y + 1 : y + LIQUID_SURFACE;
        if (surface > top) top = surface;
      }
    }
  }
  if (top === -Infinity) return 0;
  return Math.max(0, Math.min(top - box.minY, box.maxY - box.minY));
}

/* ------------------------------------------------------------------ *
 * Picking
 * ------------------------------------------------------------------ */

const rayOrigin = [0, 0, 0];
const rayDir = [0, 0, 0];

/*
 * Deliberately a delegation rather than a second DDA. The world owns the
 * traversal because it owns chunk lookup and the face normal it reports has to
 * agree with what `setBlock` expects; two implementations of a voxel ray is
 * two places for the off-by-one at a block boundary to live.
 */
export function raycastBlocks(world, ox, oy, oz, dx, dy, dz, maxDist) {
  const len = Math.hypot(dx, dy, dz);
  if (!(len > 0)) return null;
  rayOrigin[0] = ox; rayOrigin[1] = oy; rayOrigin[2] = oz;
  rayDir[0] = dx / len; rayDir[1] = dy / len; rayDir[2] = dz / len;
  return world.raycast(rayOrigin, rayDir, maxDist);
}
