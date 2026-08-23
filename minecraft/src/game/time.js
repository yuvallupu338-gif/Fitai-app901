/*
 * time.js — the game clock, the sky's colour, and the weather.
 *
 * Everything the renderer knows about "what time is it and what does that look
 * like" comes out of one object, `env`, rebuilt from scratch every frame by
 * `advance`. Nothing else in the program is allowed an opinion about the
 * colour of the sun: the sky shader, the terrain shader, the water, the
 * clouds, the particles and the tonemapper all read the same numbers, which is
 * the only reason a sunset looks like one sunset rather than six lights that
 * happen to be orange at the same time.
 *
 * The colour work is a keyframe ramp, not a physical model. The atmosphere
 * integral lives in the sky shader and gets a vote there; here we say what
 * Minecraft's own sky is at eight moments of the day and interpolate between
 * them. Two rules make that not look cheap:
 *
 *   - The interpolation happens in linear light, not in sRGB. Crossfading
 *     8-bit sRGB values through the middle of a hue rotation is how sunsets
 *     turn muddy brown halfway between red and blue; in linear space the same
 *     two endpoints pass through a colour that is actually on the way.
 *   - Hue and intensity are stored separately for the light sources. A stop
 *     says "this colour" and "this bright", and the colour is normalised to
 *     its own maximum before being scaled, so making noon brighter cannot
 *     accidentally make it yellower.
 *
 * The clock itself is Minecraft's: 24000 ticks to a day, twenty real minutes,
 * so twenty ticks a second. Sunrise sits at 23000 and sunset at 12000, which
 * makes daylight 13000 ticks and night 11000 — the asymmetry is real and the
 * solar arc below is built around it rather than around a tidy noon at 6000.
 */

import { clamp, clamp01, damp, DEG, TAU } from '../core/math.js';
import { fbm2, rand2 } from '../core/rng.js';
import { biomeDef, FOG_RGB, SKY_RGB } from '../world/biomes.js';

/* ------------------------------------------------------------------ *
 * The clock
 * ------------------------------------------------------------------ */

export const DAY_TICKS = 24000;
export const TICKS_PER_SECOND = 20;      /* 24000 ticks / 1200 seconds */

const SUNRISE = 23000;
const SUNSET = 12000;
const DAY_SPAN = 13000;                  /* 23000 -> 24000 -> 12000    */
const NIGHT_SPAN = DAY_TICKS - DAY_SPAN;

/* How far the sun's circle leans off vertical. Enough that noon is not dead
 * overhead — which would give every horizontal surface the same light and
 * every vertical one none — and little enough that it still reads as a sun
 * rather than a lamp on a stand. */
const TILT = 12 * DEG;
const TILT_C = Math.cos(TILT);
const TILT_S = Math.sin(TILT);

/*
 * Ticks to a solar phase in [0, 2pi): 0 at sunrise, pi at sunset, wrapping
 * through the short night. Piecewise linear in time and continuous at both
 * ends, which is all the sun's position needs to be — the interesting
 * non-linearity of dawn is in the colour ramp, not in the geometry.
 */
function solarPhase(time) {
  if (time >= SUNRISE) return ((time - SUNRISE) / DAY_SPAN) * Math.PI;
  if (time < SUNSET) return ((time + (DAY_TICKS - SUNRISE)) / DAY_SPAN) * Math.PI;
  return Math.PI + ((time - SUNSET) / NIGHT_SPAN) * Math.PI;
}

/* ------------------------------------------------------------------ *
 * sRGB <-> linear
 *
 * The stops below are written the way a colour is written everywhere else in
 * this project — 0..255, the number you would type into a paint program. The
 * ramp needs them linear. The 256-entry table costs nothing and removes a
 * `pow` from a path that runs on every stop of every frame.
 * ------------------------------------------------------------------ */

const TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  TO_LINEAR[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function toSRGB(v) {
  if (v <= 0) return 0;
  return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

function linearise(rgb255) {
  return new Float32Array([TO_LINEAR[rgb255[0]], TO_LINEAR[rgb255[1]], TO_LINEAR[rgb255[2]]]);
}

/* A light's hue, divided out of its own brightness so the stop's intensity
 * number is the only thing that says how bright it is. */
function hueOf(rgb255) {
  const c = linearise(rgb255);
  const m = Math.max(c[0], c[1], c[2]) || 1;
  c[0] /= m; c[1] /= m; c[2] /= m;
  return c;
}

/* ------------------------------------------------------------------ *
 * The day, in fifteen colours
 *
 * `top`/`hor`/`fog` are what the sky is; they come back out in the same 0..1
 * sRGB-ish encoding the sky shader was written against, where Minecraft's noon
 * blue is (0.47, 0.65, 1.00). `sun` and `amb` are lights and come back linear,
 * scaled by `sunI`/`ambI`, which is why they may exceed 1.
 * ------------------------------------------------------------------ */

const RAW_STOPS = [
  /* first light on the ground, sun a finger above the horizon */
  { t: 0,     top: [96, 146, 240],  hor: [206, 178, 178], fog: [190, 194, 216], sun: [255, 196, 140], sunI: 0.62, amb: [118, 128, 160], ambI: 0.26 },
  { t: 1200,  top: [110, 158, 248], hor: [180, 202, 242], fog: [178, 200, 230], sun: [255, 226, 190], sunI: 1.00, amb: [124, 140, 176], ambI: 0.31 },
  { t: 3000,  top: [116, 163, 252], hor: [168, 202, 248], fog: [170, 198, 236], sun: [255, 244, 224], sunI: 1.22, amb: [128, 146, 182], ambI: 0.35 },
  /* noon: the sun's arc peaks at 5500, not 6000, because sunrise is at 23000 */
  { t: 5500,  top: [120, 166, 255], hor: [163, 200, 250], fog: [166, 198, 238], sun: [255, 250, 242], sunI: 1.34, amb: [130, 150, 188], ambI: 0.38 },
  { t: 8000,  top: [116, 163, 252], hor: [170, 202, 248], fog: [172, 198, 236], sun: [255, 242, 216], sunI: 1.20, amb: [128, 146, 182], ambI: 0.35 },
  /* golden hour */
  { t: 10500, top: [98, 142, 232],  hor: [224, 172, 130], fog: [208, 184, 172], sun: [255, 196, 124], sunI: 0.88, amb: [120, 118, 138], ambI: 0.29 },
  { t: 11600, top: [74, 102, 186],  hor: [244, 128, 72],  fog: [214, 142, 110], sun: [255, 140, 68],  sunI: 0.58, amb: [104, 94, 116],  ambI: 0.24 },
  /* sunset proper — the sun is on the horizon at exactly 12000 */
  { t: 12000, top: [52, 64, 138],   hor: [228, 86, 52],   fog: [182, 102, 92],  sun: [222, 92, 46],   sunI: 0.34, amb: [82, 72, 100],   ambI: 0.20 },
  { t: 12700, top: [30, 38, 92],    hor: [132, 62, 74],   fog: [104, 66, 82],   sun: [96, 40, 32],    sunI: 0.09, amb: [58, 56, 88],    ambI: 0.16 },
  { t: 13500, top: [16, 20, 52],    hor: [46, 38, 72],    fog: [44, 42, 68],    sun: [40, 34, 48],    sunI: 0.00, amb: [42, 46, 76],    ambI: 0.13 },
  /* deep night. Not black: a moonlit Minecraft night is navy, and a black one
   * is unplayable without a torch in every hand. */
  { t: 18000, top: [8, 11, 26],     hor: [17, 22, 44],    fog: [17, 21, 40],    sun: [30, 32, 48],    sunI: 0.00, amb: [34, 42, 72],    ambI: 0.11 },
  { t: 22300, top: [14, 20, 46],    hor: [44, 42, 68],    fog: [38, 38, 60],    sun: [60, 42, 48],    sunI: 0.00, amb: [42, 50, 82],    ambI: 0.12 },
  /* astronomical dawn, then the red of sunrise at exactly 23000 */
  { t: 23000, top: [46, 62, 124],   hor: [238, 112, 66],  fog: [188, 120, 104], sun: [232, 104, 50],  sunI: 0.28, amb: [76, 76, 108],   ambI: 0.18 },
  { t: 23500, top: [72, 108, 196],  hor: [248, 154, 96],  fog: [206, 158, 134], sun: [255, 150, 86],  sunI: 0.48, amb: [98, 102, 132],  ambI: 0.22 },
];

/* Baked once: linear sky colours, normalised light hues, and a terminal stop
 * that repeats midnight-of-the-next-morning at t = 24000 so the search below
 * never has to special-case the wrap. */
const STOPS = RAW_STOPS.map((s) => ({
  t: s.t,
  top: linearise(s.top),
  hor: linearise(s.hor),
  fog: linearise(s.fog),
  sun: hueOf(s.sun),
  sunI: s.sunI,
  amb: hueOf(s.amb),
  ambI: s.ambI,
}));
STOPS.push({ ...STOPS[0], t: DAY_TICKS });

/* ------------------------------------------------------------------ *
 * Ramp sampling
 * ------------------------------------------------------------------ */

/* Scratch, so a frame of sky colour allocates nothing. */
const S_TOP = new Float32Array(3);
const S_HOR = new Float32Array(3);
const S_FOG = new Float32Array(3);
const S_SUN = new Float32Array(3);
const S_AMB = new Float32Array(3);

function mix3(out, a, b, u) {
  out[0] = a[0] + (b[0] - a[0]) * u;
  out[1] = a[1] + (b[1] - a[1]) * u;
  out[2] = a[2] + (b[2] - a[2]) * u;
  return out;
}

function sampleRamp(time) {
  let i = 0;
  while (i < STOPS.length - 2 && STOPS[i + 1].t <= time) i++;
  const a = STOPS[i], b = STOPS[i + 1];
  const span = b.t - a.t;
  let u = span > 0 ? (time - a.t) / span : 0;
  u = clamp01(u);
  /* Smoothstep the blend, not the time. Linear crossfades leave a visible
   * crease at every keyframe, and dawn has four of them in ninety seconds. */
  u = u * u * (3 - 2 * u);

  mix3(S_TOP, a.top, b.top, u);
  mix3(S_HOR, a.hor, b.hor, u);
  mix3(S_FOG, a.fog, b.fog, u);

  const sunI = a.sunI + (b.sunI - a.sunI) * u;
  mix3(S_SUN, a.sun, b.sun, u);
  S_SUN[0] *= sunI; S_SUN[1] *= sunI; S_SUN[2] *= sunI;

  const ambI = a.ambI + (b.ambI - a.ambI) * u;
  mix3(S_AMB, a.amb, b.amb, u);
  S_AMB[0] *= ambI; S_AMB[1] *= ambI; S_AMB[2] *= ambI;
}

/* ------------------------------------------------------------------ *
 * Weather
 *
 * One slow noise field, sampled against a clock that counts days, decides
 * everything. Thresholding the same field twice — once low for rain, once high
 * for thunder — is what makes a thunderstorm always arrive inside a rainstorm
 * and never on its own, without any state machine to get out of step.
 * ------------------------------------------------------------------ */

const RAIN_RAMP = 30;                    /* seconds from dry to soaked */
const THUNDER_RAMP = 55;

function weatherField(env) {
  const clock = env.day + env.dayT;
  return fbm2(clock * 0.55, 3.71, env.seed ^ 0x5c1f, 3);
}

function approach(v, target, rate, dt) {
  const step = rate * dt;
  if (target > v) return v + step > target ? target : v + step;
  return v - step < target ? target : v - step;
}

/* ------------------------------------------------------------------ *
 * The environment object
 * ------------------------------------------------------------------ */

/*
 * `opts`: { time, day, seed, weather }. `weather: false` pins a permanently
 * clear sky, which is what the debug hooks and the loading screen want.
 */
export function makeEnv(opts = {}) {
  const env = {
    time: opts.time == null ? 1000 : (((opts.time % DAY_TICKS) + DAY_TICKS) % DAY_TICKS),
    day: opts.day | 0,
    dayT: 0,
    seed: (opts.seed | 0) || 0,
    weatherOn: opts.weather !== false,

    sunDir: new Float32Array([0, 1, 0]),
    moonDir: new Float32Array([0, -1, 0]),
    sunColor: new Float32Array([1, 1, 1]),
    moonColor: new Float32Array([0, 0, 0]),

    skyTop: new Float32Array([0.47, 0.65, 1]),
    skyHorizon: new Float32Array([0.64, 0.78, 0.98]),
    fogColor: new Float32Array([0.65, 0.78, 0.93]),
    biomeFog: new Float32Array([0.72, 0.83, 0.99]),
    ambient: new Float32Array([0.13, 0.15, 0.2]),

    fogDensity: 0.0034,
    starAlpha: 0,
    moonPhase: 0,
    /* The same phase as a 0..1 fraction. SKY_FRAG wants `cos(phase * TAU)`,
     * which needs the fraction; the contract wants the 0..7 index Minecraft
     * shows in F3. Both are here rather than one of them being wrong. */
    moonPhaseT: 0,

    rain: 0,
    thunder: 0,
    lightning: 0,          /* seconds of flash left, 0 when not flashing */
    strikeIn: 6,           /* seconds until the next strike is scheduled */
    strikeSeq: 0,
    snow: 0,               /* 0 = falls as rain, 1 = falls as snow          */

    exposure: 1,
    exposureBase: 1,
    underwater: 0,
    underground: 0,
    skyLight: 15,
  };

  /* `skyColor` in the contract's shorthand is the top of the gradient. It is
   * the same array, not a copy, so nothing can drift between the two names. */
  env.skyColor = env.skyTop;

  advance(env, 0, null, null);
  return env;
}

/* Player position arrives as {x,y,z} from the player and as [x,y,z] from the
 * debug hooks. Neither is worth converting at every call site. */
function px(p) { return p ? (p.x !== undefined ? p.x : p[0]) : 0; }
function py(p) { return p ? (p.y !== undefined ? p.y : p[1]) : 64; }
function pz(p) { return p ? (p.z !== undefined ? p.z : p[2]) : 0; }

/*
 * One frame of world clock. `dt` is real seconds; pass 0 to recompute the
 * whole environment for the current `env.time` without advancing anything,
 * which is what the time-of-day debug hook does.
 */
export function advance(env, dt, world, playerPos) {
  const step = dt > 0 ? dt : 0;

  /* ---- clock ---------------------------------------------------- */
  env.time += step * TICKS_PER_SECOND;
  while (env.time >= DAY_TICKS) { env.time -= DAY_TICKS; env.day++; }
  while (env.time < 0) { env.time += DAY_TICKS; env.day--; }
  env.dayT = env.time / DAY_TICKS;

  /* Minecraft's eight-phase moon, full on day 0. */
  env.moonPhase = ((env.day % 8) + 8) % 8;
  env.moonPhaseT = env.moonPhase / 8;

  /* ---- celestial geometry --------------------------------------- */
  const phi = solarPhase(env.time);
  const sx = Math.cos(phi);
  const sy = Math.sin(phi);
  env.sunDir[0] = sx;
  env.sunDir[1] = sy * TILT_C;
  env.sunDir[2] = sy * TILT_S;
  env.moonDir[0] = -env.sunDir[0];
  env.moonDir[1] = -env.sunDir[1];
  env.moonDir[2] = -env.sunDir[2];

  const sunY = env.sunDir[1];
  const moonY = env.moonDir[1];

  /* ---- weather -------------------------------------------------- */
  if (env.weatherOn) {
    const w = weatherField(env);
    const rainTarget = smooth01(w, 0.615, 0.705);
    const thunderTarget = smooth01(w, 0.795, 0.870) * rainTarget;
    env.rain = approach(env.rain, rainTarget, 1 / RAIN_RAMP, step);
    env.thunder = approach(env.thunder, thunderTarget, 1 / THUNDER_RAMP, step);
  } else {
    env.rain = approach(env.rain, 0, 1 / RAIN_RAMP, step);
    env.thunder = approach(env.thunder, 0, 1 / THUNDER_RAMP, step);
  }

  /* Lightning: a countdown, then a flash that decays over a quarter second.
   * The interval is hashed rather than Math.random()'d so a replayed session
   * gets the same storm, and it shortens as the storm builds. */
  if (env.lightning > 0) env.lightning = Math.max(0, env.lightning - step);
  if (env.thunder > 0.02) {
    env.strikeIn -= step;
    if (env.strikeIn <= 0) {
      const r = rand2(env.strikeSeq++, env.day, env.seed ^ 0x51ed3b);
      env.strikeIn = (2.0 + r * 16.0) / Math.max(0.25, env.thunder);
      env.lightning = 0.26;
    }
  } else {
    env.strikeIn = 4;
    if (step > 0) env.lightning = Math.max(0, env.lightning - step * 3);
  }

  /* ---- colour --------------------------------------------------- */
  sampleRamp(env.time);

  const rain = env.rain;

  /* Overcast: the sky loses its gradient and most of its saturation, and the
   * sun stops being a light source long before it stops being a direction. */
  const skyGrey = rain * 0.72;
  const skyDark = 1 - rain * 0.42;
  writeSky(env.skyTop, S_TOP, skyGrey, skyDark);
  writeSky(env.skyHorizon, S_HOR, skyGrey * 0.85, skyDark * 1.02);
  writeSky(env.fogColor, S_FOG, skyGrey * 0.8, 1 - rain * 0.22);

  const sunDim = (1 - rain * 0.74) * (1 - env.thunder * 0.25);
  env.sunColor[0] = S_SUN[0] * sunDim;
  env.sunColor[1] = S_SUN[1] * sunDim;
  env.sunColor[2] = S_SUN[2] * sunDim;

  /* Moonlight. Dim, blue, and gated on the phase — a new moon really is dark,
   * and a night that is always the same brightness is a night nobody looks at
   * twice. It is folded into the ambient term rather than shipped as a second
   * directional light: one shadow-casting light is enough geometry. */
  const phaseBright = 0.16 + 0.84 * (0.5 + 0.5 * Math.cos(env.moonPhaseT * TAU));
  const moonUp = smooth01(moonY, -0.06, 0.22);
  const moonI = 0.115 * moonUp * phaseBright * (1 - rain * 0.7);
  env.moonColor[0] = 0.62 * moonI;
  env.moonColor[1] = 0.72 * moonI;
  env.moonColor[2] = 1.00 * moonI;

  /* Overcast daylight is flat, which means less sun and more ambient, not
   * simply less of everything. */
  const ambBoost = 1 + rain * 0.35;
  env.ambient[0] = (S_AMB[0] * ambBoost + env.moonColor[0]);
  env.ambient[1] = (S_AMB[1] * ambBoost + env.moonColor[1]);
  env.ambient[2] = (S_AMB[2] * ambBoost + env.moonColor[2]);
  if (rain > 0) desaturate(env.ambient, rain * 0.5);

  env.starAlpha = smooth01(-sunY, -0.02, 0.16) * (1 - rain * 0.92);

  /* ---- fog ------------------------------------------------------ */
  /* Exp-squared: `1 - exp(-(d * density)^2)`, so 1/density is roughly the
   * distance at which the world has gone. Clear noon puts that at 290 blocks,
   * a downpour at 105. */
  let density = 1 / (290 - rain * 185);
  density *= 1 + (1 - smooth01(sunY, -0.15, 0.2)) * 0.14;   /* night haze */
  env.fogDensity = density;

  /* ---- the biome underfoot -------------------------------------- */
  if (world && playerPos) {
    const bx = Math.floor(px(playerPos)), bz = Math.floor(pz(playerPos));
    const bid = world.getBiome(bx, bz);
    const o = bid * 3;
    env.biomeFog[0] = FOG_RGB[o] / 255;
    env.biomeFog[1] = FOG_RGB[o + 1] / 255;
    env.biomeFog[2] = FOG_RGB[o + 2] / 255;

    /* The biome tints the sky and the fog, it does not repaint them: at
     * midnight a desert and a swamp are both black, and a fog that stayed
     * sand-coloured after dark would look like a bug. */
    const lit = smooth01(sunY, -0.18, 0.25) * (1 - rain * 0.6);
    mixInto(env.fogColor, env.biomeFog[0], env.biomeFog[1], env.biomeFog[2], 0.42 * lit);
    mixInto(env.skyHorizon, SKY_RGB[o] / 255, SKY_RGB[o + 1] / 255, SKY_RGB[o + 2] / 255, 0.22 * lit);

    /* Snow instead of rain where it is cold enough. Smoothed over the
     * temperature rather than switched, so a border does not flicker between
     * two precipitation types as the player walks along it. */
    const temp = biomeDef(bid).temp;
    env.snow = 1 - smooth01(temp, 0.12, 0.24);

    /* Underground, for the exposure target below. The height map is the cheap
     * answer and the right one: three blocks of overhang is a cave mouth, not
     * a cave. */
    const h = world.highestBlock(bx, bz);
    env.underground = py(playerPos) < h - 3 ? 1 : 0;
  }

  /* ---- exposure ------------------------------------------------- */
  /*
   * Eye adaptation. The target is a rough guess at how bright the frame is
   * about to be — sun elevation, ambient, and whether there is any sky
   * overhead at all — and the actual exposure crawls toward it. That crawl is
   * the whole point: stepping out of a cave at noon should be a second of
   * blown-out white that settles, which is what eyes do, and clipping to the
   * correct value in one frame reads as a bug.
   */
  const sunUp = Math.max(0, sunY);
  let brightness = luma(env.sunColor) * sunUp * 0.85 + luma(env.ambient) * 1.4;
  if (env.underground) brightness *= 0.18;
  if (env.underwater) brightness *= 0.55;
  /*
   * The lower clamp is not a safety rail, it is the exposure of brightest
   * daylight: at noon the heuristic wants 0.20 and this is what it actually
   * gets, so this number alone sets how a sunlit frame is exposed. Measured
   * against the renderer's own capture, 0.55 put a noon frame at a mean
   * luminance of 0.29, which is a photograph taken a stop and a half under.
   */
  const target = clamp(0.42 / (0.10 + brightness), 0.85, 3.4);

  /* Brightening is faster than darkening, as it is in the eye. */
  const rate = target < env.exposureBase ? 0.55 : 0.28;
  env.exposureBase = step > 0
    ? damp(env.exposureBase, target, rate, step)
    : target;

  /* The flash is applied on top and never fed back into the adaptation, so a
   * strike blows the frame out and the next one is unaffected. */
  const flash = env.lightning > 0 ? Math.pow(env.lightning / 0.26, 2) : 0;
  env.exposure = env.exposureBase * (1 + flash * 2.4);
  if (flash > 0) {
    env.ambient[0] += flash * 0.55;
    env.ambient[1] += flash * 0.58;
    env.ambient[2] += flash * 0.70;
  }

  env.skyLight = skyLightLevel(env);
  return env;
}

/* ------------------------------------------------------------------ *
 * Sky light
 * ------------------------------------------------------------------ */

/*
 * Minecraft's sky light multiplier, 0..15: 15 at noon, 4 at midnight, and
 * lower under a storm. The world uses it to decide whether the surface counts
 * as dark enough to spawn a hostile mob, so it has to be an integer and it has
 * to bottom out at 4 rather than at 0 — a clear midnight is light level 4
 * everywhere, which is exactly one below the spawn threshold.
 */
export function skyLightLevel(env) {
  let f = clamp01(env.sunDir[1] * 2 + 0.5);
  f *= 1 - env.rain * (5 / 16);
  f *= 1 - env.thunder * (5 / 16);
  return clamp(Math.round(f * 11) + 4, 4, 15);
}

/* ------------------------------------------------------------------ *
 * Small colour helpers
 * ------------------------------------------------------------------ */

function smooth01(x, e0, e1) {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

function luma(c) { return c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722; }

function desaturate(c, amount) {
  const l = luma(c);
  c[0] += (l - c[0]) * amount;
  c[1] += (l - c[1]) * amount;
  c[2] += (l - c[2]) * amount;
}

/* Linear ramp colour -> the 0..1 sRGB encoding the sky shader expects, with
 * the overcast grey and dim folded in while the value is still linear. */
function writeSky(out, lin, grey, dim) {
  let r = lin[0] * dim, g = lin[1] * dim, b = lin[2] * dim;
  if (grey > 0) {
    const l = r * 0.2126 + g * 0.7152 + b * 0.0722;
    /* Storm grey is not neutral grey; it is very slightly blue. */
    r += (l * 1.00 - r) * grey;
    g += (l * 1.03 - g) * grey;
    b += (l * 1.10 - b) * grey;
  }
  out[0] = toSRGB(r);
  out[1] = toSRGB(g);
  out[2] = toSRGB(b);
}

/* Mix an already-encoded colour toward a loose r,g,b. Encoded, not linear:
 * these are the last nudges applied to a finished sky, and re-linearising a
 * 22% tint shift to be rigorous about it would move nothing anybody can see. */
function mixInto(out, r, g, b, a) {
  out[0] += (r - out[0]) * a;
  out[1] += (g - out[1]) * a;
  out[2] += (b - out[2]) * a;
}

/*
 * "06:12" for the debug overlay. Minecraft's clock starts the day at tick 0 =
 * 06:00, which is why the offset is there and why a screenshot at tick 6000
 * says noon.
 */
export function clockString(env) {
  const hours = ((env.time / DAY_TICKS) * 24 + 6) % 24;
  const h = Math.floor(hours);
  const m = Math.floor((hours - h) * 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function isNight(env) { return env.time > 13000 && env.time < 23000; }
export function isRaining(env) { return env.rain > 0.35; }
