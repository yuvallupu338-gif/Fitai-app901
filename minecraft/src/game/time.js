/*
 * time.js — the sky's clock, and everything the renderer needs to know about it.
 *
 * One in-game day is twenty minutes, exactly as in Minecraft, and the clock
 * uses the same 0..23999 tick scale: 0 is sunrise, 6000 noon, 12000 sunset,
 * 18000 midnight. Keeping the original's numbers matters more than it sounds —
 * every "mobs spawn at night" rule, every villager schedule and every player's
 * instinct for how long they have before dark is calibrated against them.
 *
 * The output is one `env` object, and it is the only thing the renderer is
 * told about the time of day. Everything in it is already in linear space and
 * already interpolated, so a shader never has to know what a sunset is; it
 * just multiplies by a colour that happens to be orange.
 *
 * Colours are interpolated in linear space rather than sRGB. Interpolating the
 * gamma-encoded values instead is the classic way to get a muddy grey-brown
 * halfway through every sunset, and it is very hard to unsee afterwards.
 */

import { clamp, lerp, smoothstep } from '../core/math.js';
import { fbm2 } from '../core/rng.js';

export const DAY_TICKS = 24000;
export const TICKS_PER_SECOND = 20;      /* 24000 ticks / 20 tps = 20 minutes */

/* ------------------------------------------------------------------ *
 * Key frames
 *
 * Six moments around the clock, each with the colours the sky takes there.
 * Everything between them is a lerp. Values are linear, 0..1, and deliberately
 * over-unity for the sun at midday so the tonemapper has something to work on.
 * ------------------------------------------------------------------ */

const KEYS = [
  { t: 0,     /* sunrise */
    sun: [1.30, 0.62, 0.30], amb: [0.24, 0.24, 0.32],
    top: [0.28, 0.42, 0.72], hor: [0.98, 0.56, 0.32],
    fog: [0.86, 0.60, 0.44], fogD: 0.020, exp: 1.25 },
  { t: 1800,  /* early morning */
    sun: [1.55, 1.25, 0.92], amb: [0.34, 0.37, 0.44],
    top: [0.24, 0.44, 0.86], hor: [0.72, 0.80, 0.94],
    fog: [0.72, 0.81, 0.94], fogD: 0.013, exp: 1.05 },
  { t: 6000,  /* noon */
    sun: [1.70, 1.62, 1.42], amb: [0.42, 0.47, 0.56],
    top: [0.30, 0.52, 0.98], hor: [0.66, 0.80, 1.00],
    fog: [0.70, 0.82, 1.00], fogD: 0.010, exp: 1.00 },
  { t: 11000, /* golden hour */
    sun: [1.60, 1.02, 0.62], amb: [0.34, 0.33, 0.38],
    top: [0.26, 0.42, 0.82], hor: [1.00, 0.66, 0.36],
    fog: [0.92, 0.68, 0.46], fogD: 0.017, exp: 1.15 },
  { t: 12800, /* sunset */
    sun: [1.10, 0.42, 0.20], amb: [0.16, 0.16, 0.24],
    top: [0.13, 0.19, 0.42], hor: [0.86, 0.36, 0.22],
    fog: [0.56, 0.34, 0.32], fogD: 0.024, exp: 1.35 },
  { t: 14500, /* night */
    sun: [0.10, 0.13, 0.26], amb: [0.055, 0.065, 0.115],
    top: [0.015, 0.022, 0.058], hor: [0.045, 0.058, 0.115],
    fog: [0.035, 0.045, 0.090], fogD: 0.016, exp: 1.9 },
  { t: 22300, /* the last of the night, before dawn */
    sun: [0.12, 0.15, 0.30], amb: [0.075, 0.085, 0.14],
    top: [0.030, 0.045, 0.105], hor: [0.16, 0.14, 0.20],
    fog: [0.12, 0.12, 0.18], fogD: 0.018, exp: 1.7 },
];

function sampleKeys(t) {
  let a = KEYS[KEYS.length - 1];
  let b = KEYS[0];
  let span = DAY_TICKS - a.t + b.t;
  let local = t >= a.t ? t - a.t : DAY_TICKS - a.t + t;

  for (let i = 0; i < KEYS.length - 1; i++) {
    if (t >= KEYS[i].t && t < KEYS[i + 1].t) {
      a = KEYS[i]; b = KEYS[i + 1];
      span = b.t - a.t;
      local = t - a.t;
      break;
    }
  }
  const k = smoothstep(0, 1, span > 0 ? local / span : 0);
  return { a, b, k };
}

function lerp3(out, a, b, k) {
  out[0] = lerp(a[0], b[0], k);
  out[1] = lerp(a[1], b[1], k);
  out[2] = lerp(a[2], b[2], k);
  return out;
}

/* ------------------------------------------------------------------ *
 * The env object
 * ------------------------------------------------------------------ */

export function makeEnv(opts = {}) {
  const env = {
    time: opts.time !== undefined ? opts.time : 1000,
    day: 0,
    dayT: 0,
    seed: (opts.seed | 0) || 12345,
    paused: false,

    sunDir: new Float32Array([0, 1, 0]),
    moonDir: new Float32Array([0, -1, 0]),
    sunColor: new Float32Array([1, 1, 1]),
    moonColor: new Float32Array([0.30, 0.36, 0.55]),
    skyTop: new Float32Array([0.3, 0.5, 1]),
    skyHorizon: new Float32Array([0.7, 0.82, 1]),
    fogColor: new Float32Array([0.7, 0.82, 1]),
    ambient: new Float32Array([0.4, 0.45, 0.55]),
    biomeFog: new Float32Array([0.7, 0.82, 1]),

    fogDensity: 0.01,
    starAlpha: 0,
    moonPhase: 0,
    rain: 0,
    thunder: 0,
    lightning: 0,
    exposure: 1,
    underwater: 0,
    skyLight: 15,
  };
  advance(env, 0, null, null);
  return env;
}

const tmpA = new Float32Array(3);
const tmpB = new Float32Array(3);

export function advance(env, dt, world, playerPos) {
  if (!env.paused) env.time += dt * TICKS_PER_SECOND;
  while (env.time >= DAY_TICKS) { env.time -= DAY_TICKS; env.day++; }
  while (env.time < 0) { env.time += DAY_TICKS; env.day--; }
  env.dayT = env.time / DAY_TICKS;
  env.moonPhase = env.day % 8;

  /*
   * The sun's arc. Minecraft's sun rises due east and sets due west; tilting
   * the circle very slightly off the vertical plane keeps noon from being a
   * perfectly overhead light, which flattens everything it touches.
   */
  /* Angle zero is sunrise on the eastern horizon, so sin() is the elevation
   * directly: 0 at tick 0, +1 at noon, 0 again at sunset, -1 at midnight. */
  const ang = (env.time / DAY_TICKS) * Math.PI * 2;
  const tilt = 0.18;
  const cy = Math.sin(ang);
  const cx = Math.cos(ang);
  env.sunDir[0] = cx * (1 - tilt);
  env.sunDir[1] = cy;
  env.sunDir[2] = cx * tilt + Math.sin(ang * 0.5) * 0.06;
  normalize(env.sunDir);
  env.moonDir[0] = -env.sunDir[0];
  env.moonDir[1] = -env.sunDir[1];
  env.moonDir[2] = -env.sunDir[2];

  /* --- weather ---------------------------------------------------- */
  /* One slow noise field over the whole day count decides the weather, so it
   * is reproducible from the world seed and does not flicker. */
  const wx = env.day + env.dayT;
  const w = fbm2(wx * 0.35, env.seed * 0.001, env.seed ^ 0x5ea1, 3, 2, 0.5);
  const wantRain = clamp((w - 0.62) * 6, 0, 1);
  env.rain += (wantRain - env.rain) * Math.min(1, dt * 0.06);
  env.thunder = clamp((env.rain - 0.75) * 4, 0, 1);
  if (env.lightning > 0) env.lightning = Math.max(0, env.lightning - dt * 3.2);
  else if (env.thunder > 0.2 && Math.random() < dt * 0.05 * env.thunder) env.lightning = 1;

  /* --- colours ----------------------------------------------------- */
  const { a, b, k } = sampleKeys(env.time);
  lerp3(env.sunColor, a.sun, b.sun, k);
  lerp3(env.ambient, a.amb, b.amb, k);
  lerp3(env.skyTop, a.top, b.top, k);
  lerp3(env.skyHorizon, a.hor, b.hor, k);
  lerp3(env.fogColor, a.fog, b.fog, k);
  env.fogDensity = lerp(a.fogD, b.fogD, k);
  let exposure = lerp(a.exp, b.exp, k);

  /* Rain desaturates the sky, kills the sun and closes the fog in. */
  if (env.rain > 0.001) {
    const r = env.rain;
    for (let i = 0; i < 3; i++) {
      const gs = (env.skyTop[0] + env.skyTop[1] + env.skyTop[2]) / 3;
      env.skyTop[i] = lerp(env.skyTop[i], gs * 0.62, r);
      const gh = (env.skyHorizon[0] + env.skyHorizon[1] + env.skyHorizon[2]) / 3;
      env.skyHorizon[i] = lerp(env.skyHorizon[i], gh * 0.66, r);
      const gf = (env.fogColor[0] + env.fogColor[1] + env.fogColor[2]) / 3;
      env.fogColor[i] = lerp(env.fogColor[i], gf * 0.7, r);
      env.sunColor[i] *= 1 - r * 0.72;
      env.ambient[i] = lerp(env.ambient[i], env.ambient[i] * 0.8 + 0.03, r);
    }
    env.fogDensity = lerp(env.fogDensity, 0.045, r);
  }

  /* A lightning flash briefly floods the whole scene. */
  if (env.lightning > 0) {
    const f = env.lightning * env.lightning;
    for (let i = 0; i < 3; i++) {
      env.ambient[i] += f * 0.9;
      env.skyTop[i] += f * 0.7;
      env.skyHorizon[i] += f * 0.7;
    }
  }

  /* Stars fade in once the sun is properly down and out again before dawn. */
  env.starAlpha = clamp(-env.sunDir[1] * 3.2 - 0.28, 0, 1) * (1 - env.rain * 0.9);

  /*
   * Minecraft's sky-light multiplier: 15 in the day, 4 at night. It is what
   * the mob spawner reads, and what makes a torch worth carrying at noon in a
   * cave but not on a hillside.
   */
  const elev = env.sunDir[1];
  env.skyLight = Math.round(clamp(smoothstep(-0.14, 0.16, elev), 0, 1) * 11 + 4
    - env.rain * 3);

  /*
   * Exposure adapts, slowly. Walking out of a cave into noon should blow out
   * for a moment and settle, which is both what a real eye does and what makes
   * the cave feel as dark as it is while you are in it.
   */
  let target = exposure;
  if (world && playerPos) {
    const l = world.getLight(Math.floor(playerPos.x), Math.floor(playerPos.y) + 1,
      Math.floor(playerPos.z));
    const openness = clamp(l.sky / 15, 0, 1);
    const torch = clamp(l.block / 15, 0, 1);
    /* Underground and unlit, open the aperture; outdoors, close it. */
    target = lerp(exposure * 2.35, exposure, Math.max(openness * openness, torch * 0.55));
    if (env.underwater) target *= 1.15;
  }
  env.exposure += (target - env.exposure) * Math.min(1, dt * 0.9);
  if (!(env.exposure > 0)) env.exposure = target;

  return env;
}

function normalize(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  v[0] /= l; v[1] /= l; v[2] /= l;
}

/* What the world uses to decide whether it is dark enough for something to
 * spawn. Kept here so there is one definition of "night". */
export function skyLightLevel(env) { return env.skyLight; }
export function isNight(env) { return env.time > 13000 && env.time < 23000; }
export function isRaining(env) { return env.rain > 0.35; }

/* "Day 4, 06:12" for the debug overlay. */
export function clockString(env) {
  const h = Math.floor(((env.time / DAY_TICKS) * 24 + 6) % 24);
  const m = Math.floor(((((env.time / DAY_TICKS) * 24 + 6) % 24) - h) * 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
