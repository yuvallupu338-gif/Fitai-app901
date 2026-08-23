/*
 * rng.js — deterministic noise and random numbers.
 *
 * Every block in this world is a pure function of (seed, x, y, z). Walk a
 * thousand blocks east, walk back, and the mountain is the same mountain —
 * because nothing is stored, only recomputed. That rule is what makes an
 * endless world possible in a few kilobytes, and it is also what makes it
 * debuggable: a bad cave can be reproduced from its coordinates alone.
 *
 * Nothing here calls Math.random(). If you add something that does, chunk
 * generation stops being reproducible, the seams between chunks start
 * flickering as you walk over them, and a saved world stops matching itself.
 *
 * Ranges, stated once so no caller has to guess:
 *
 *   hash*        unsigned 32-bit integer
 *   rand*        [0, 1)
 *   noise2       [0, 1]        value noise
 *   gnoise2/3    [0, 1]        gradient noise, 0.5 is the mean
 *   fbm2/3/G     [0, 1]
 *   ridged2/3    [0, 1], 1 at the crease
 *   worley2/3    [0, 1], 0 at a feature point
 *
 * Everything is centred on 0.5 rather than 0. Cave code that wants the signed
 * form writes `gnoise3(...) * 2 - 1`; that is one multiply and it keeps every
 * function in this file agreeing about what a return value means.
 *
 * gnoise3 is the hot one. Terrain calls it on the order of ten million times
 * for a single view distance of chunks, so its body hashes integers inline,
 * allocates nothing, and indexes a flat gradient table instead of branching.
 */

/* ------------------------------------------------------------------ *
 * Integer hashing
 * ------------------------------------------------------------------ */

/* One round of a 32-bit integer avalanche (the murmur3 finaliser). Cheap, and
 * good enough that neighbouring cells look unrelated. */
export function hash1(x) {
  x |= 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
}

export function hash2(x, y, seed = 0) {
  const h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ (seed | 0);
  return hash1(h);
}

export function hash3(x, y, z, seed = 0) {
  const h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1)
          ^ Math.imul(z | 0, 0x9e3779b1) ^ (seed | 0);
  return hash1(h);
}

/* The same avalanche as hash3, signed and without the default-argument
 * bookkeeping, for the inner loops below. Kept private so the exported API
 * stays one obvious thing. */
function ih3(x, y, z, seed) {
  let h = Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1)
        ^ Math.imul(z, 0x9e3779b1) ^ seed;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return h ^ (h >>> 16);
}

function ih2(x, y, seed) {
  let h = Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ seed;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return h ^ (h >>> 16);
}

/* Math.floor is a call; this is two operations and correct for anything inside
 * a signed 32-bit range, which every world coordinate here is. */
function ffloor(v) {
  const i = v | 0;
  return v < i ? i - 1 : i;
}

/* Unit float from integer coordinates. */
export function rand2(x, y, seed = 0) { return hash2(x, y, seed) / 4294967296; }
export function rand3(x, y, z, seed = 0) { return hash3(x, y, z, seed) / 4294967296; }

/* ------------------------------------------------------------------ *
 * Streams
 * ------------------------------------------------------------------ */

/*
 * mulberry32 — small, fast, and statistically good enough for world
 * generation. Returns a closure so a generator can be handed "its" stream and
 * not disturb anyone else's sequence: the tree placer drawing four numbers
 * instead of three must not change what the ore placer sees.
 */
export function rngFrom(seed) {
  let a = (seed | 0) >>> 0;
  const f = function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  /* Conveniences that show up in every generator. */
  f.int = (n) => Math.floor(f() * n);
  f.range = (lo, hi) => lo + f() * (hi - lo);
  f.irange = (lo, hi) => lo + Math.floor(f() * (hi - lo + 1));
  f.chance = (p) => f() < p;
  f.pick = (arr) => arr[Math.floor(f() * arr.length)];
  /* Gaussian-ish, by averaging. Tree heights and cave radii want a hump, not a
   * flat distribution, and this costs three multiplies. */
  f.bell = (lo, hi) => lo + ((f() + f() + f()) / 3) * (hi - lo);
  return f;
}

/* Seed a stream from a coordinate pair — the standard way a chunk gets its own
 * reproducible randomness. For a 3D feature, seed from hash3 instead. */
export function rngAt(x, y, seed = 0) { return rngFrom(hash2(x, y, seed)); }

/* ------------------------------------------------------------------ *
 * Interpolation
 * ------------------------------------------------------------------ */

/* Quintic fade. The cubic smoothstep leaves a visible second-derivative kink
 * at cell boundaries, which on a 128-block-tall terrain shows up as faint
 * grid-aligned terracing. This does not. */
function fade(t) { return t * t * t * (t * (t * 6 - 15) + 10); }

/* ------------------------------------------------------------------ *
 * Value noise
 * ------------------------------------------------------------------ */

/*
 * Value noise. Smoother than it has any right to be for the cost. For block
 * textures — the mottling on stone, the grain in planks, damp patches in dirt —
 * it reads better than gradient noise, which always looks a little like clouds.
 */
export function noise2(x, y, seed = 0) {
  const xi = ffloor(x), yi = ffloor(y);
  const xf = x - xi, yf = y - yi;
  const u = fade(xf), v = fade(yf);
  const a = rand2(xi, yi, seed);
  const b = rand2(xi + 1, yi, seed);
  const c = rand2(xi, yi + 1, seed);
  const d = rand2(xi + 1, yi + 1, seed);
  return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
}

/*
 * Value noise that tiles exactly over a period, for the 64x64 block textures.
 * A texture that does not wrap seamlessly is obvious the moment two of the same
 * block sit side by side, which in this game is always.
 */
export function tileNoise2(x, y, px, py, seed = 0) {
  const xi = ffloor(x), yi = ffloor(y);
  const xf = x - xi, yf = y - yi;
  const u = fade(xf), v = fade(yf);
  const x0 = ((xi % px) + px) % px, x1 = (x0 + 1) % px;
  const y0 = ((yi % py) + py) % py, y1 = (y0 + 1) % py;
  const a = rand2(x0, y0, seed);
  const b = rand2(x1, y0, seed);
  const c = rand2(x0, y1, seed);
  const d = rand2(x1, y1, seed);
  return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
}

/* ------------------------------------------------------------------ *
 * Gradient noise
 * ------------------------------------------------------------------ */

/*
 * Perlin's sixteen 3D gradients: the twelve edge midpoints of a cube, plus four
 * repeats so the index is a mask rather than a modulo. Flat Float32Array
 * because three indexed reads beat a branch tree on every engine measured.
 */
const GRAD3 = new Float32Array([
  1, 1, 0,  -1, 1, 0,   1, -1, 0,  -1, -1, 0,
  1, 0, 1,  -1, 0, 1,   1, 0, -1,  -1, 0, -1,
  0, 1, 1,   0, -1, 1,  0, 1, -1,   0, -1, -1,
  1, 1, 0,   0, -1, 1, -1, 1, 0,    0, -1, -1,
]);

/* Peak magnitude of interpolated 3D Perlin with those gradients is sqrt(3)/2;
 * scaling by its reciprocal makes the full [0,1] range reachable so thresholds
 * mean what they look like they mean. */
const G3_NORM = 1.1547005;

/* The 2D case uses eight gradients on the diagonals and axes, peak sqrt(2)/2. */
const GRAD2 = new Float32Array([
  1, 0,   -1, 0,   0, 1,   0, -1,
  0.70710678, 0.70710678,  -0.70710678, 0.70710678,
  0.70710678, -0.70710678, -0.70710678, -0.70710678,
]);
const G2_NORM = 1.4142136;

/* Gradient (Perlin-style) noise, for the things value noise makes look like
 * cotton wool: rolling ground, water surfaces, cave walls. */
export function gnoise2(x, y, seed = 0) {
  const s = seed | 0;
  const xi = ffloor(x), yi = ffloor(y);
  const xf = x - xi, yf = y - yi;
  const u = fade(xf), v = fade(yf);

  let g = (ih2(xi, yi, s) & 7) << 1;
  const a = GRAD2[g] * xf + GRAD2[g + 1] * yf;
  g = (ih2(xi + 1, yi, s) & 7) << 1;
  const b = GRAD2[g] * (xf - 1) + GRAD2[g + 1] * yf;
  g = (ih2(xi, yi + 1, s) & 7) << 1;
  const c = GRAD2[g] * xf + GRAD2[g + 1] * (yf - 1);
  g = (ih2(xi + 1, yi + 1, s) & 7) << 1;
  const d = GRAD2[g] * (xf - 1) + GRAD2[g + 1] * (yf - 1);

  const n = ((a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v) * G2_NORM;
  return n * 0.5 + 0.5;
}

/*
 * 3D gradient noise. The one function in this project whose constant factor
 * actually shows up in the frame time, so:
 *
 *   - integer hashing inline, no helper call per corner;
 *   - no array or object allocated, ever;
 *   - the eight corner dots written out flat rather than looped, because the
 *     loop body would need the corner offsets from somewhere and that somewhere
 *     is either an allocation or a bounds check.
 *
 * Caves want the signed form: (gnoise3(...) * 2 - 1).
 */
export function gnoise3(x, y, z, seed = 0) {
  const s = seed | 0;
  const xi = ffloor(x), yi = ffloor(y), zi = ffloor(z);
  const xf = x - xi, yf = y - yi, zf = z - zi;
  const xf1 = xf - 1, yf1 = yf - 1, zf1 = zf - 1;
  const u = fade(xf), v = fade(yf), w = fade(zf);

  let g = (ih3(xi, yi, zi, s) & 15) * 3;
  const n000 = GRAD3[g] * xf + GRAD3[g + 1] * yf + GRAD3[g + 2] * zf;
  g = (ih3(xi + 1, yi, zi, s) & 15) * 3;
  const n100 = GRAD3[g] * xf1 + GRAD3[g + 1] * yf + GRAD3[g + 2] * zf;
  g = (ih3(xi, yi + 1, zi, s) & 15) * 3;
  const n010 = GRAD3[g] * xf + GRAD3[g + 1] * yf1 + GRAD3[g + 2] * zf;
  g = (ih3(xi + 1, yi + 1, zi, s) & 15) * 3;
  const n110 = GRAD3[g] * xf1 + GRAD3[g + 1] * yf1 + GRAD3[g + 2] * zf;
  g = (ih3(xi, yi, zi + 1, s) & 15) * 3;
  const n001 = GRAD3[g] * xf + GRAD3[g + 1] * yf + GRAD3[g + 2] * zf1;
  g = (ih3(xi + 1, yi, zi + 1, s) & 15) * 3;
  const n101 = GRAD3[g] * xf1 + GRAD3[g + 1] * yf + GRAD3[g + 2] * zf1;
  g = (ih3(xi, yi + 1, zi + 1, s) & 15) * 3;
  const n011 = GRAD3[g] * xf + GRAD3[g + 1] * yf1 + GRAD3[g + 2] * zf1;
  g = (ih3(xi + 1, yi + 1, zi + 1, s) & 15) * 3;
  const n111 = GRAD3[g] * xf1 + GRAD3[g + 1] * yf1 + GRAD3[g + 2] * zf1;

  const x00 = n000 + u * (n100 - n000);
  const x10 = n010 + u * (n110 - n010);
  const x01 = n001 + u * (n101 - n001);
  const x11 = n011 + u * (n111 - n011);
  const y0 = x00 + v * (x10 - x00);
  const y1 = x01 + v * (x11 - x01);

  /* Perlin's duplicated gradients let the interpolated value overshoot the
   * sqrt(3)/2 bound by about three percent at rare corners. Clamping there is
   * two comparisons and it means a caller comparing against a threshold never
   * has to wonder whether 1.0 is really the top. */
  const n = (y0 + w * (y1 - y0)) * G3_NORM * 0.5 + 0.5;
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

/* ------------------------------------------------------------------ *
 * Fractal sums
 * ------------------------------------------------------------------ */

/* Value-noise fbm. Textures and soft masks. */
export function fbm2(x, y, seed = 0, octaves = 4, lac = 2, gain = 0.5) {
  let f = 1, a = 1, sum = 0, norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += a * noise2(x * f, y * f, seed + i * 1013);
    norm += a;
    f *= lac;
    a *= gain;
  }
  return sum / norm;
}

/* Gradient-noise fbm in 2D. Continents, temperature, rainfall, the height
 * field — everything whose shape the player reads as landscape. */
export function fbmG(x, y, seed = 0, octaves = 4, lac = 2, gain = 0.5) {
  let f = 1, a = 1, sum = 0, norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += a * gnoise2(x * f, y * f, seed + i * 7919);
    norm += a;
    f *= lac;
    a *= gain;
  }
  return sum / norm;
}

/* Gradient-noise fbm in 3D: cheese caverns, ore clustering, the wobble that
 * keeps a ravine from being a straight slot. Each octave gets its own seed
 * offset so octave 2 is not octave 1 seen through a magnifying glass. */
export function fbm3(x, y, z, seed = 0, octaves = 4, lac = 2, gain = 0.5) {
  let f = 1, a = 1, sum = 0, norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += a * gnoise3(x * f, y * f, z * f, seed + i * 6151);
    norm += a;
    f *= lac;
    a *= gain;
  }
  return sum / norm;
}

/* ------------------------------------------------------------------ *
 * Ridged noise
 *
 * Folding the signed noise about zero turns smooth hills into sharp creases.
 * In 2D that is mountain ridges; in 3D the crease is a surface, and a thin
 * slice either side of it is a tunnel — which is exactly how the worm caves
 * are cut.
 * ------------------------------------------------------------------ */

export function ridged2(x, y, seed = 0, octaves = 4, lac = 2, gain = 0.5) {
  let f = 1, a = 1, sum = 0, norm = 0;
  for (let i = 0; i < octaves; i++) {
    const n = Math.abs(gnoise2(x * f, y * f, seed + i * 311) * 2 - 1);
    sum += a * (1 - n);
    norm += a;
    f *= lac;
    a *= gain;
  }
  return sum / norm;
}

export function ridged3(x, y, z, seed = 0, octaves = 4, lac = 2, gain = 0.5) {
  let f = 1, a = 1, sum = 0, norm = 0;
  for (let i = 0; i < octaves; i++) {
    const n = Math.abs(gnoise3(x * f, y * f, z * f, seed + i * 2593) * 2 - 1);
    sum += a * (1 - n);
    norm += a;
    f *= lac;
    a *= gain;
  }
  return sum / norm;
}

/* ------------------------------------------------------------------ *
 * Cellular noise
 *
 * Distance to the nearest feature point. Cells rather than clouds: cracked
 * stone, cobble lumps, the scattering of ore blobs, gravel.
 * ------------------------------------------------------------------ */

export function worley2(x, y, seed = 0) {
  const s = seed | 0;
  const xi = ffloor(x), yi = ffloor(y);
  let best = 8;
  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const cx = xi + i, cy = yi + j;
      const h = ih2(cx, cy, s);
      const px = cx + (h & 255) / 255;
      const py = cy + ((h >>> 8) & 255) / 255;
      const dx = px - x, dy = py - y;
      const d = dx * dx + dy * dy;
      if (d < best) best = d;
    }
  }
  return best < 1 ? Math.sqrt(best) : 1;
}

/* The tiling variant, again for textures: cell coordinates wrap on the period
 * so a cobblestone face meets its own opposite edge cleanly. */
export function tileWorley2(x, y, px, py, seed = 0) {
  const s = seed | 0;
  const xi = ffloor(x), yi = ffloor(y);
  let best = 8;
  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const cx = xi + i, cy = yi + j;
      const wx = ((cx % px) + px) % px, wy = ((cy % py) + py) % py;
      const h = ih2(wx, wy, s);
      const fx = cx + (h & 255) / 255;
      const fy = cy + ((h >>> 8) & 255) / 255;
      const dx = fx - x, dy = fy - y;
      const d = dx * dx + dy * dy;
      if (d < best) best = d;
    }
  }
  return best < 1 ? Math.sqrt(best) : 1;
}

/*
 * 3D cellular. Twenty-seven cells is a lot of work per sample, so this is used
 * for placement decisions — where an ore vein or a cavern starts — and never
 * per-block over a whole chunk.
 */
export function worley3(x, y, z, seed = 0) {
  const s = seed | 0;
  const xi = ffloor(x), yi = ffloor(y), zi = ffloor(z);
  let best = 8;
  for (let k = -1; k <= 1; k++) {
    for (let j = -1; j <= 1; j++) {
      for (let i = -1; i <= 1; i++) {
        const cx = xi + i, cy = yi + j, cz = zi + k;
        const h = ih3(cx, cy, cz, s);
        const px = cx + (h & 255) / 255;
        const py = cy + ((h >>> 8) & 255) / 255;
        const pz = cz + ((h >>> 16) & 255) / 255;
        const dx = px - x, dy = py - y, dz = pz - z;
        const d = dx * dx + dy * dy + dz * dz;
        if (d < best) best = d;
      }
    }
  }
  return best < 1 ? Math.sqrt(best) : 1;
}
