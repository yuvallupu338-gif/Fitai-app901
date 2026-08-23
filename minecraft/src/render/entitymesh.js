/*
 * entitymesh.js — a mob's cuboids, turned into one draw call.
 *
 * A Minecraft mob is six to eight boxes on a skeleton, and the obvious way to
 * animate one is a draw call per limb: six for a pig, a hundred and eighty for
 * a field of them. Instead every vertex carries the index of the part it
 * belongs to, all the parts go out in one buffer, and the pose arrives as a
 * uniform array of matrices that the vertex shader indexes into.
 *
 * Each part gets its own matrix slot rather than sharing one per bone name.
 * That costs a few slots — no model here uses more than eight of the
 * twenty-four available — and buys the thing that actually matters: a part can
 * rotate about its own pivot, which is what a limb does. A shared bone would
 * force every box on it to swing about the same point, and a spider's legs
 * would pivot from the middle of its body.
 *
 * UVs follow Minecraft's own box unwrap — top and bottom along the upper
 * strip, then the four sides in a row beneath — because skins.js paints to
 * that layout and a creeper's face has to land on its face.
 */

import { MODELS, poseMob } from '../game/mobs.js';
import { texLayer } from './textures.js';

/* aPos vec3, aNormal vec3, aUV vec2, aBone float, aLayer float. */
export const ENTITY_FLOATS = 10;
export const ENTITY_BYTES = ENTITY_FLOATS * 4;
export const MAX_BONES = 24;

const P = 1 / 16;      /* Minecraft "pixels" to blocks */
const SKIN = 64;       /* the skin sheet is 64x64 texels */

/* Face order, matching the terrain's: +X, -X, +Y, -Y, +Z, -Z. */
const FACE_NORMALS = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
];
const FACE_CORNERS = [
  [[1, 0, 1], [1, 0, 0], [1, 1, 0], [1, 1, 1]],
  [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]],
  [[0, 1, 1], [1, 1, 1], [1, 1, 0], [0, 1, 0]],
  [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]],
  [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]],
  [[1, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 0]],
];

/*
 * Where each face lives on the skin, given the box's sheet origin (u, v) and
 * its size in pixels. This is the layout every Minecraft skin has used since
 * 2010, and the reason a texture drawn for one model reads on another.
 */
function faceRect(f, u, v, w, h, d) {
  switch (f) {
    case 2: return [u + d, v, w, d];                 /* top    */
    case 3: return [u + d + w, v, w, d];             /* bottom */
    case 0: return [u, v + d, d, h];                 /* +X     */
    case 1: return [u + d + w, v + d, d, h];         /* -X     */
    case 4: return [u + d, v + d, w, h];             /* +Z, the front */
    default: return [u + d + w + d, v + d, w, h];    /* -Z, the back  */
  }
}

/*
 * The corner's position within its face, in the face's own (across, down)
 * axes, so a rect on the sheet can be mapped onto it. Down is +v on the sheet
 * and -y on the model for the four sides, which is the flip that puts a
 * creeper's eyes above its mouth rather than below it.
 */
function faceUV(f, c, rect) {
  const [u0, v0, rw, rh] = rect;
  let a, b;
  switch (f) {
    case 2: a = c[0]; b = 1 - c[2]; break;
    case 3: a = c[0]; b = c[2]; break;
    case 0: a = 1 - c[2]; b = 1 - c[1]; break;
    case 1: a = c[2]; b = 1 - c[1]; break;
    case 4: a = c[0]; b = 1 - c[1]; break;
    default: a = 1 - c[0]; b = 1 - c[1]; break;
  }
  return [(u0 + a * rw) / SKIN, (v0 + b * rh) / SKIN];
}

/* ------------------------------------------------------------------ *
 * Building
 * ------------------------------------------------------------------ */

const cache = new Map();

export function buildMobMesh(kind) {
  if (cache.has(kind)) return cache.get(kind);
  const model = MODELS[kind];
  if (!model) return null;

  const layer = texLayer('skin_' + (model.skin || kind));
  const parts = model.parts;
  const verts = [];
  const idx = [];

  for (let pi = 0; pi < parts.length && pi < MAX_BONES; pi++) {
    const part = parts[pi];
    const [ox, oy, oz, w, h, d] = part.box;
    const [pxv, pyv, pzv] = part.pivot;
    const [su, sv] = part.uv;

    for (let f = 0; f < 6; f++) {
      const rect = faceRect(f, su, sv, w, h, d);
      const base = verts.length / ENTITY_FLOATS;
      for (let k = 0; k < 4; k++) {
        const c = FACE_CORNERS[f][k];
        /* Absolute model-space position in blocks: the pivot plus the box's
         * own offset. The pose matrix undoes the pivot before rotating. */
        const x = (pxv + ox + c[0] * w) * P;
        const y = (pyv + oy + c[1] * h) * P;
        const z = (pzv + oz + c[2] * d) * P;
        const n = FACE_NORMALS[f];
        const [uu, vv] = faceUV(f, c, rect);
        verts.push(x, y, z, n[0], n[1], n[2], uu, vv, pi, layer);
      }
      idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  }

  const mesh = {
    vertices: new Float32Array(verts),
    indices: new Uint16Array(idx),
    count: idx.length,
    parts,
    pivots: parts.map((p) => [p.pivot[0] * P, p.pivot[1] * P, p.pivot[2] * P]),
  };
  cache.set(kind, mesh);
  return mesh;
}

/* ------------------------------------------------------------------ *
 * Posing
 * ------------------------------------------------------------------ */

const pose = {};
const tmp = new Float32Array(16);

/*
 * One matrix per part: translate to the pivot, rotate, translate back. Written
 * out by hand rather than composed from three mat4 multiplies, because this
 * runs for every part of every visible mob every frame and the general form
 * spends most of its time multiplying by zeroes and ones.
 */
export function boneMatrices(mob, mesh, out) {
  const p = poseMob(mob, pose);
  const n = Math.min(mesh.parts.length, MAX_BONES);

  for (let i = 0; i < n; i++) {
    const part = mesh.parts[i];
    const r = p[part.bone] || EMPTY;
    const [px, py, pz] = mesh.pivots[i];
    const s = r.scale || 1;

    const rx = r.rx || 0, ry = r.ry || 0, rz = r.rz || 0;
    const cx = Math.cos(rx), sx = Math.sin(rx);
    const cy = Math.cos(ry), sy = Math.sin(ry);
    const cz = Math.cos(rz), sz = Math.sin(rz);

    /* R = Ry * Rx * Rz, the order Minecraft's own models use. */
    const m00 = (cy * cz + sy * sx * sz) * s;
    const m01 = (cx * sz) * s;
    const m02 = (-sy * cz + cy * sx * sz) * s;
    const m10 = (-cy * sz + sy * sx * cz) * s;
    const m11 = (cx * cz) * s;
    const m12 = (sy * sz + cy * sx * cz) * s;
    const m20 = (sy * cx) * s;
    const m21 = (-sx) * s;
    const m22 = (cy * cx) * s;

    const o = i * 16;
    out[o] = m00; out[o + 1] = m01; out[o + 2] = m02; out[o + 3] = 0;
    out[o + 4] = m10; out[o + 5] = m11; out[o + 6] = m12; out[o + 7] = 0;
    out[o + 8] = m20; out[o + 9] = m21; out[o + 10] = m22; out[o + 11] = 0;
    /* The pivot, put back after the rotation. */
    out[o + 12] = px - (m00 * px + m10 * py + m20 * pz);
    out[o + 13] = py - (m01 * px + m11 * py + m21 * pz);
    out[o + 14] = pz - (m02 * px + m12 * py + m22 * pz);
    out[o + 15] = 1;
  }
  /* Any unused slot has to be the identity: a mob with six parts still ships
   * twenty-four matrices, and a zeroed one collapses geometry to the origin
   * if anything ever indexes it. */
  for (let i = n; i < MAX_BONES; i++) {
    const o = i * 16;
    for (let k = 0; k < 16; k++) out[o + k] = 0;
    out[o] = out[o + 5] = out[o + 10] = out[o + 15] = 1;
  }
  void tmp;
  return out;
}

const EMPTY = {};

/* The identity palette, for anything drawn unposed. */
export function identityBones(out) {
  for (let i = 0; i < MAX_BONES; i++) {
    const o = i * 16;
    for (let k = 0; k < 16; k++) out[o + k] = 0;
    out[o] = out[o + 5] = out[o + 10] = out[o + 15] = 1;
  }
  return out;
}
