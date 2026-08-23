/*
 * math.js — the linear algebra this renderer actually uses, and nothing else.
 *
 * Everything is Float32Array and column-major, which is what WebGL wants, so a
 * matrix goes straight to uniformMatrix4fv with transpose=false and no copy in
 * between. Functions take an `out` and return it, so a frame can be rendered
 * without allocating a single matrix.
 *
 * There is no vector class. Long-lived positions are {x,y,z} objects because
 * that is what reads well in player.js and mobs.js; hot code passes raw
 * numbers. Mixing the two deliberately is cheaper than allocating a wrapper per
 * vertex, and this file is the seam where the two meet.
 *
 * The one thing in here that everything else depends on is the camera
 * convention, and it is Minecraft's, not OpenGL's tutorial default:
 *
 *     +X east, +Y up, +Z south, right-handed.
 *     yaw 0 looks toward +Z; yaw grows turning left, so +X at 90 degrees.
 *     forward = (sin(yaw)cos(pitch), sin(pitch), cos(yaw)cos(pitch))
 *
 * `viewFromEuler` is the exact inverse of the camera basis that implies. Get a
 * sign wrong here and the world renders behind the player, which looks like a
 * bug in six other modules before anyone suspects this one.
 */

export const DEG = Math.PI / 180;
export const TAU = Math.PI * 2;

/* ------------------------------------------------------------------ *
 * Scalars
 * ------------------------------------------------------------------ */

export function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
export function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
export function lerp(a, b, t) { return a + (b - a) * t; }

export function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

/* Frame-rate independent exponential approach. `rate` is roughly "how much of
 * the gap is closed per second"; the dt scaling keeps a 30fps machine from
 * feeling different to a 144fps one. */
export function damp(a, b, rate, dt) { return lerp(a, b, 1 - Math.exp(-rate * dt)); }

/* Angles wrapped into (-PI, PI], and a lerp that takes the short way round.
 * Mob heads and the third-person camera both need this or they spin the long
 * way every time yaw crosses the seam. */
export function wrapAngle(a) {
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
}
export function angleLerp(a, b, t) { return a + wrapAngle(b - a) * t; }
export function angleDamp(a, b, rate, dt) { return angleLerp(a, b, 1 - Math.exp(-rate * dt)); }

/* ------------------------------------------------------------------ *
 * Vectors
 *
 * Plain arrays or any indexable of three numbers. `normalize3` mutates in
 * place and returns its argument, which is what every call site here wants.
 * ------------------------------------------------------------------ */

export function dot3(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

export function cross3(out, a, b) {
  const ax = a[0], ay = a[1], az = a[2];
  const bx = b[0], by = b[1], bz = b[2];
  out[0] = ay * bz - az * by;
  out[1] = az * bx - ax * bz;
  out[2] = ax * by - ay * bx;
  return out;
}

export function normalize3(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  v[0] /= l; v[1] /= l; v[2] /= l;
  return v;
}

export function length3(v) { return Math.hypot(v[0], v[1], v[2]); }
export function dist3(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); }

export function set3(out, x, y, z) { out[0] = x; out[1] = y; out[2] = z; return out; }
export function add3(out, a, b) { out[0] = a[0] + b[0]; out[1] = a[1] + b[1]; out[2] = a[2] + b[2]; return out; }
export function sub3(out, a, b) { out[0] = a[0] - b[0]; out[1] = a[1] - b[1]; out[2] = a[2] - b[2]; return out; }
export function scale3(out, a, s) { out[0] = a[0] * s; out[1] = a[1] * s; out[2] = a[2] * s; return out; }

export function lerp3(out, a, b, t) {
  out[0] = a[0] + (b[0] - a[0]) * t;
  out[1] = a[1] + (b[1] - a[1]) * t;
  out[2] = a[2] + (b[2] - a[2]) * t;
  return out;
}

/* ------------------------------------------------------------------ *
 * Matrices
 * ------------------------------------------------------------------ */

export function mat4() {
  const m = new Float32Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

export function identity(m) {
  m.fill(0);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

export function copy(out, m) { out.set(m); return out; }

export function perspective(out, fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2);
  out.fill(0);
  out[0] = f / aspect;
  out[5] = f;
  out[11] = -1;
  out[10] = (far + near) / (near - far);
  out[14] = (2 * far * near) / (near - far);
  return out;
}

export function ortho(out, l, r, b, t, n, f) {
  out.fill(0);
  out[0] = 2 / (r - l);
  out[5] = 2 / (t - b);
  out[10] = -2 / (f - n);
  out[12] = -(r + l) / (r - l);
  out[13] = -(t + b) / (t - b);
  out[14] = -(f + n) / (f - n);
  out[15] = 1;
  return out;
}

/* out = a * b, in the usual sense: apply b first, then a. Aliasing out with a
 * or b is safe because each destination column is finished before the next
 * source column is read. */
export function multiply(out, a, b) {
  const a0 = a[0], a1 = a[1], a2 = a[2], a3 = a[3];
  const a4 = a[4], a5 = a[5], a6 = a[6], a7 = a[7];
  const a8 = a[8], a9 = a[9], a10 = a[10], a11 = a[11];
  const a12 = a[12], a13 = a[13], a14 = a[14], a15 = a[15];
  for (let c = 0; c < 4; c++) {
    const b0 = b[c * 4], b1 = b[c * 4 + 1], b2 = b[c * 4 + 2], b3 = b[c * 4 + 3];
    out[c * 4]     = a0 * b0 + a4 * b1 + a8  * b2 + a12 * b3;
    out[c * 4 + 1] = a1 * b0 + a5 * b1 + a9  * b2 + a13 * b3;
    out[c * 4 + 2] = a2 * b0 + a6 * b1 + a10 * b2 + a14 * b3;
    out[c * 4 + 3] = a3 * b0 + a7 * b1 + a11 * b2 + a15 * b3;
  }
  return out;
}

export function transpose(out, m) {
  if (out === m) {
    let t;
    t = m[1]; out[1] = m[4]; out[4] = t;
    t = m[2]; out[2] = m[8]; out[8] = t;
    t = m[3]; out[3] = m[12]; out[12] = t;
    t = m[6]; out[6] = m[9]; out[9] = t;
    t = m[7]; out[7] = m[13]; out[13] = t;
    t = m[11]; out[11] = m[14]; out[14] = t;
    return out;
  }
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) out[c * 4 + r] = m[r * 4 + c];
  return out;
}

/*
 * General 4x4 inverse by cofactors. Needed for uInvViewProj, which SSAO and the
 * god rays use to walk a screen pixel back out into the world. Returns null on
 * a singular matrix rather than filling `out` with NaN and poisoning a frame.
 */
export function invert(out, m) {
  const a00 = m[0],  a01 = m[1],  a02 = m[2],  a03 = m[3];
  const a10 = m[4],  a11 = m[5],  a12 = m[6],  a13 = m[7];
  const a20 = m[8],  a21 = m[9],  a22 = m[10], a23 = m[11];
  const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];

  const b00 = a00 * a11 - a01 * a10;
  const b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11;
  const b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30;
  const b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31;
  const b11 = a22 * a33 - a23 * a32;

  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!det) return null;
  det = 1 / det;

  out[0]  = (a11 * b11 - a12 * b10 + a13 * b09) * det;
  out[1]  = (a02 * b10 - a01 * b11 - a03 * b09) * det;
  out[2]  = (a31 * b05 - a32 * b04 + a33 * b03) * det;
  out[3]  = (a22 * b04 - a21 * b05 - a23 * b03) * det;
  out[4]  = (a12 * b08 - a10 * b11 - a13 * b07) * det;
  out[5]  = (a00 * b11 - a02 * b08 + a03 * b07) * det;
  out[6]  = (a32 * b02 - a30 * b05 - a33 * b01) * det;
  out[7]  = (a20 * b05 - a22 * b02 + a23 * b01) * det;
  out[8]  = (a10 * b10 - a11 * b08 + a13 * b06) * det;
  out[9]  = (a01 * b08 - a00 * b10 - a03 * b06) * det;
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det;
  out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det;
  out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det;
  out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
  return out;
}

/* ------------------------------------------------------------------ *
 * Model transforms
 *
 * Entities and the first-person hand are the only things with a model matrix;
 * terrain rides on uSectionOrigin instead, which is one vec3 rather than a
 * matrix multiply per section.
 * ------------------------------------------------------------------ */

export function translate(out, x, y, z) {
  identity(out);
  out[12] = x; out[13] = y; out[14] = z;
  return out;
}

export function scale(out, x, y, z) {
  identity(out);
  out[0] = x; out[5] = y; out[10] = z;
  return out;
}

export function rotateX(out, a) {
  identity(out);
  const c = Math.cos(a), s = Math.sin(a);
  out[5] = c; out[6] = s; out[9] = -s; out[10] = c;
  return out;
}

export function rotateY(out, a) {
  identity(out);
  const c = Math.cos(a), s = Math.sin(a);
  out[0] = c; out[2] = -s; out[8] = s; out[10] = c;
  return out;
}

export function rotateZ(out, a) {
  identity(out);
  const c = Math.cos(a), s = Math.sin(a);
  out[0] = c; out[1] = s; out[4] = -s; out[5] = c;
  return out;
}

/*
 * Translate * RotateY(yaw) * RotateX(-pitch) * Scale, written out rather than
 * composed from four multiplies, because a mob model rebuilds one of these per
 * cuboid per frame and the temporaries add up.
 *
 * The pitch is negated so that the matrix's local +Z axis comes out as exactly
 * forwardFromEuler(yaw, pitch): a mob whose model faces +Z faces where its yaw
 * and pitch say it is looking, with no per-call-site sign flip to forget.
 */
export function compose(out, x, y, z, yaw, pitch, sx, sy, sz) {
  const cosY = Math.cos(yaw), sinY = Math.sin(yaw);
  const cosP = Math.cos(pitch), sinP = Math.sin(pitch);

  out[0] = cosY * sx;           out[1] = 0;          out[2] = -sinY * sx;          out[3] = 0;
  out[4] = -sinP * sinY * sy;   out[5] = cosP * sy;  out[6] = -sinP * cosY * sy;   out[7] = 0;
  out[8] = cosP * sinY * sz;    out[9] = sinP * sz;  out[10] = cosP * cosY * sz;   out[11] = 0;
  out[12] = x; out[13] = y; out[14] = z; out[15] = 1;
  return out;
}

/* ------------------------------------------------------------------ *
 * Camera
 * ------------------------------------------------------------------ */

/*
 * Forward direction for the game's yaw/pitch convention: yaw 0 looks toward
 * +Z (south), yaw 90 degrees toward +X (east), pitch positive looks up.
 * Every raycast, every mob's line of sight and the sun's own direction come
 * through here, so it is the single definition of "which way is forward".
 */
export function forwardFromEuler(yaw, pitch, out) {
  const cp = Math.cos(pitch);
  const o = out || new Float32Array(3);
  o[0] = Math.sin(yaw) * cp;
  o[1] = Math.sin(pitch);
  o[2] = Math.cos(yaw) * cp;
  return o;
}

/* The camera's right vector for the same convention: cross(forward, worldUp),
 * normalised. Facing south, right is west, which is what a right-handed system
 * with Y up gives you and what strafing expects. */
export function rightFromEuler(yaw, out) {
  const o = out || new Float32Array(3);
  o[0] = -Math.cos(yaw);
  o[1] = 0;
  o[2] = Math.sin(yaw);
  return o;
}

/*
 * View matrix straight from an FPS camera: position plus yaw/pitch, no roll.
 * Built directly as the inverse of the camera basis rather than by composing
 * and inverting — fewer operations, and no chance of a degenerate up vector
 * blowing up when the player stares at the ceiling, which is the classic
 * lookAt failure.
 *
 * Camera basis, with f = forwardFromEuler(yaw, pitch):
 *   right = (-cos y,        0,   sin y)
 *   up    = (-sin y sin p,  cos p, -cos y sin p)
 *   back  = -f = (-sin y cos p, -sin p, -cos y cos p)
 * and the view matrix's rows are exactly those three vectors, with the
 * translation being minus the camera position projected onto each.
 */
export function viewFromEuler(out, px, py, pz, yaw, pitch) {
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const cp = Math.cos(pitch), sp = Math.sin(pitch);

  const rx = -cy,      ry = 0,   rz = sy;
  const ux = -sy * sp, uy = cp,  uz = -cy * sp;
  const bx = -sy * cp, by = -sp, bz = -cy * cp;

  out[0] = rx; out[4] = ry; out[8]  = rz;  out[12] = -(rx * px + ry * py + rz * pz);
  out[1] = ux; out[5] = uy; out[9]  = uz;  out[13] = -(ux * px + uy * py + uz * pz);
  out[2] = bx; out[6] = by; out[10] = bz;  out[14] = -(bx * px + by * py + bz * pz);
  out[3] = 0;  out[7] = 0;  out[11] = 0;   out[15] = 1;
  return out;
}

/*
 * The general form, for the shadow cascades: they look from the sun toward the
 * centre of a cascade and have no yaw/pitch of their own. Degenerate cases (eye
 * on top of target, or an up vector parallel to the view direction, which the
 * sun hits every noon) fall back to a different up rather than producing NaNs.
 */
export function lookAt(out, eye, target, up) {
  let bx = eye[0] - target[0], by = eye[1] - target[1], bz = eye[2] - target[2];
  let l = Math.hypot(bx, by, bz);
  if (l < 1e-6) { bx = 0; by = 0; bz = 1; l = 1; }
  bx /= l; by /= l; bz /= l;

  let ux = up ? up[0] : 0, uy = up ? up[1] : 1, uz = up ? up[2] : 0;
  /* Right = up x back. If they are parallel, pick any other axis. */
  let rx = uy * bz - uz * by;
  let ry = uz * bx - ux * bz;
  let rz = ux * by - uy * bx;
  l = Math.hypot(rx, ry, rz);
  if (l < 1e-6) {
    ux = 0; uy = 0; uz = 1;
    rx = uy * bz - uz * by;
    ry = uz * bx - ux * bz;
    rz = ux * by - uy * bx;
    l = Math.hypot(rx, ry, rz) || 1;
  }
  rx /= l; ry /= l; rz /= l;

  /* True up = back x right; already unit because both operands are. */
  const vx = by * rz - bz * ry;
  const vy = bz * rx - bx * rz;
  const vz = bx * ry - by * rx;

  const ex = eye[0], ey = eye[1], ez = eye[2];
  out[0] = rx; out[4] = ry; out[8]  = rz;  out[12] = -(rx * ex + ry * ey + rz * ez);
  out[1] = vx; out[5] = vy; out[9]  = vz;  out[13] = -(vx * ex + vy * ey + vz * ez);
  out[2] = bx; out[6] = by; out[10] = bz;  out[14] = -(bx * ex + by * ey + bz * ez);
  out[3] = 0;  out[7] = 0;  out[11] = 0;   out[15] = 1;
  return out;
}

/*
 * Point through a matrix, with the perspective divide applied so this doubles
 * as "where does this world point land on screen". `out[3]` receives the raw w
 * when there is room for it, which is how the god-ray pass tells a sun behind
 * the camera from one in front of it.
 */
export function transformPoint(out, m, x, y, z) {
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  const px = m[0] * x + m[4] * y + m[8]  * z + m[12];
  const py = m[1] * x + m[5] * y + m[9]  * z + m[13];
  const pz = m[2] * x + m[6] * y + m[10] * z + m[14];
  const iw = w === 0 ? 1 : 1 / w;
  out[0] = px * iw; out[1] = py * iw; out[2] = pz * iw;
  if (out.length > 3) out[3] = w;
  return out;
}

/* Direction through the upper 3x3, ignoring translation. */
export function transformDir(out, m, x, y, z) {
  out[0] = m[0] * x + m[4] * y + m[8]  * z;
  out[1] = m[1] * x + m[5] * y + m[9]  * z;
  out[2] = m[2] * x + m[6] * y + m[10] * z;
  return out;
}

/* ------------------------------------------------------------------ *
 * Culling
 * ------------------------------------------------------------------ */

/*
 * Six frustum planes pulled out of a view-projection matrix (Gribb/Hartmann).
 * Planes come out as [a,b,c,d] with the normal pointing inwards, so a point is
 * inside when a*x + b*y + c*z + d >= 0. Order is left, right, bottom, top,
 * near, far.
 *
 * This is the cheapest big win in the renderer: at a view distance of 12 there
 * are around 1800 mesh sections in range and the camera can see maybe a fifth
 * of them, so five sixths of the draw calls never happen.
 */
export function frustumFromMatrix(m, out) {
  const p = out || new Float32Array(24);
  for (let i = 0; i < 3; i++) {
    const s = i * 2;
    /* row3 + rowI, then row3 - rowI */
    p[s * 4]     = m[3]  + m[i];
    p[s * 4 + 1] = m[7]  + m[4 + i];
    p[s * 4 + 2] = m[11] + m[8 + i];
    p[s * 4 + 3] = m[15] + m[12 + i];
    p[(s + 1) * 4]     = m[3]  - m[i];
    p[(s + 1) * 4 + 1] = m[7]  - m[4 + i];
    p[(s + 1) * 4 + 2] = m[11] - m[8 + i];
    p[(s + 1) * 4 + 3] = m[15] - m[12 + i];
  }
  for (let i = 0; i < 6; i++) {
    const o = i * 4;
    const l = Math.hypot(p[o], p[o + 1], p[o + 2]) || 1;
    p[o] /= l; p[o + 1] /= l; p[o + 2] /= l; p[o + 3] /= l;
  }
  return p;
}

export function aabbInFrustum(planes, minX, minY, minZ, maxX, maxY, maxZ) {
  for (let i = 0; i < 6; i++) {
    const o = i * 4;
    const a = planes[o], b = planes[o + 1], c = planes[o + 2], d = planes[o + 3];
    /* Positive vertex: the corner furthest along the plane normal. If even that
     * one is behind the plane, the whole box is out. */
    const x = a >= 0 ? maxX : minX;
    const y = b >= 0 ? maxY : minY;
    const z = c >= 0 ? maxZ : minZ;
    if (a * x + b * y + c * z + d < 0) return false;
  }
  return true;
}

export function sphereInFrustum(planes, x, y, z, r) {
  for (let i = 0; i < 6; i++) {
    const o = i * 4;
    if (planes[o] * x + planes[o + 1] * y + planes[o + 2] * z + planes[o + 3] < -r) return false;
  }
  return true;
}

/*
 * The eight world-space corners of a frustum, from its inverse view-projection.
 * The shadow pass fits each cascade's orthographic box around the corners of
 * the camera's near/far slice, which is the only way three cascades cover a
 * 200-block view distance without wasting most of their resolution on sky.
 * `out` is 24 floats: corner 0..7 as xyz, near face first, in the NDC order
 * (-1,-1), (1,-1), (1,1), (-1,1).
 */
export function frustumCorners(invViewProj, out) {
  const c = out || new Float32Array(24);
  const nx = [-1, 1, 1, -1];
  const ny = [-1, -1, 1, 1];
  for (let i = 0; i < 8; i++) {
    const x = nx[i & 3], y = ny[i & 3], z = i < 4 ? -1 : 1;
    const w = invViewProj[3] * x + invViewProj[7] * y + invViewProj[11] * z + invViewProj[15];
    const iw = w === 0 ? 1 : 1 / w;
    c[i * 3]     = (invViewProj[0] * x + invViewProj[4] * y + invViewProj[8]  * z + invViewProj[12]) * iw;
    c[i * 3 + 1] = (invViewProj[1] * x + invViewProj[5] * y + invViewProj[9]  * z + invViewProj[13]) * iw;
    c[i * 3 + 2] = (invViewProj[2] * x + invViewProj[6] * y + invViewProj[10] * z + invViewProj[14]) * iw;
  }
  return c;
}
