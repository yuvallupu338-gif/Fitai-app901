/*
 * textures.js — every surface in the game, computed.
 *
 * Nothing is fetched and nothing is a file. One hundred and forty-odd
 * materials are drawn here from noise and arithmetic, each as three maps:
 * colour, a tangent-space normal, and a packed metallic/emissive/roughness.
 * That third map is the reason this looks different from vanilla — a gold
 * block that knows it is metal and an ice block that knows it is smooth are
 * most of what a "shader pack" actually buys you.
 *
 * The trick that keeps it looking like Minecraft rather than like a
 * photograph: everything is drawn on a logical 16x16 grid — the original's own
 * resolution — and each of those logical texels is rendered as a 4x4 block of
 * real pixels. Detail is added *inside* the texel, as grain and bevel, never
 * as a smooth gradient across the tile. That is exactly what a good 64x HD
 * resource pack does, and it is why the result still reads as Minecraft at a
 * glance while having something for the light to catch.
 *
 * Grass, leaves and water are baked as greyscale luminance. Their colour comes
 * from the biome tint the mesher puts in the vertex, which is how the original
 * gets a swamp and a jungle out of one leaf texture — and how this gets a
 * gradient across a biome border instead of a seam.
 *
 * Everything wraps: every noise lookup is taken modulo the logical grid, so a
 * wall of stone has no visible tile boundary.
 */

import { hash2 } from '../core/rng.js';
import { allTextureNames } from '../world/blocks.js';
import { SKIN_KEYS, bakeSkin, isSkinKey } from './skins.js';

export const TEX_SIZE = 64;
const G = 16;                        /* the logical grid — Minecraft's own */

/* One stone field, shared by the stone block and by every ore drawn on top of
 * it, so a vein in a wall is the same rock as the wall around it. */
const STONE_SEED = 0x1001;

/* ------------------------------------------------------------------ *
 * A small drawing surface
 * ------------------------------------------------------------------ */

/*
 * Work is done on the logical grid: colour, alpha and height per logical
 * texel. Upscaling to real pixels happens once at the end, which is where the
 * sub-texel grain and the bevel are added — doing it per texel would make
 * every texture four times the code for the same result.
 */
class Tile {
  constructor() {
    this.r = new Float32Array(G * G);
    this.g = new Float32Array(G * G);
    this.b = new Float32Array(G * G);
    this.a = new Float32Array(G * G).fill(1);
    this.h = new Float32Array(G * G);     /* 0..1 height, 0.5 is flat */
    this.metal = 0;
    this.rough = 0.92;
    this.emit = 0;
    this.sss = 0;
    this.grain = 0.06;                    /* sub-texel noise depth */
    this.bevel = 0;                       /* per-texel edge shading */
  }
  set(x, y, r, g, b, a = 1, h = 0.5) {
    const i = ((y % G + G) % G) * G + ((x % G + G) % G);
    this.r[i] = r; this.g[i] = g; this.b[i] = b; this.a[i] = a; this.h[i] = h;
  }
  fill(r, g, b, h = 0.5) {
    this.r.fill(r); this.g.fill(g); this.b.fill(b); this.a.fill(1); this.h.fill(h);
  }
  clear() { this.a.fill(0); this.r.fill(0); this.g.fill(0); this.b.fill(0); this.h.fill(0.5); }
  get(x, y) {
    const i = ((y % G + G) % G) * G + ((x % G + G) % G);
    return [this.r[i], this.g[i], this.b[i], this.a[i], this.h[i]];
  }
  shade(x, y, f) {
    const i = ((y % G + G) % G) * G + ((x % G + G) % G);
    this.r[i] *= f; this.g[i] *= f; this.b[i] *= f;
  }
}

/* Deterministic unit noise on the logical grid, wrapping so tiles meet. */
const n1 = (x, y, s) => hash2(((x % G) + G) % G, ((y % G) + G) % G, s) / 4294967296;
const n2 = (x, y, s) => hash2(x, y, s) / 4294967296;

/*
 * Smooth value noise at roughly the requested cell size.
 *
 * "Roughly" is the whole point: the requested size is rounded to a whole
 * number of cells across the grid and the *effective* size is derived back
 * from that count. Asking for cells 2.6 texels wide and getting 2.667 is
 * invisible; getting a period of 15.6 texels on a 16-texel tile is a seam down
 * every wall in the game, so the rounding happens here once rather than in
 * thirty call sites that would each have to remember.
 */
function smoothN(x, y, cell, s) {
  const m = Math.max(1, Math.round(G / cell));
  const eff = G / m;
  const fx = x / eff, fy = y / eff;
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const tx = fx - x0, ty = fy - y0;
  const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
  const w = (v) => ((v % m) + m) % m;
  const a = n2(w(x0), w(y0), s), b = n2(w(x0 + 1), w(y0), s);
  const c = n2(w(x0), w(y0 + 1), s), d = n2(w(x0 + 1), w(y0 + 1), s);
  const top = a + (b - a) * sx, bot = c + (d - c) * sx;
  return top + (bot - top) * sy;
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const mix = (a, b, t) => a + (b - a) * t;

/* ------------------------------------------------------------------ *
 * Material recipes
 * ------------------------------------------------------------------ */

/* Flat noise over a base colour. The workhorse: stone, dirt, sand, wool. */
function speckle(t, base, spread, s, hAmp = 0.12) {
  for (let y = 0; y < G; y++) {
    for (let x = 0; x < G; x++) {
      const v = (n1(x, y, s) - 0.5) * 2;
      const f = 1 + v * spread;
      t.set(x, y, clamp01(base[0] / 255 * f), clamp01(base[1] / 255 * f),
        clamp01(base[2] / 255 * f), 1, 0.5 + v * hAmp);
    }
  }
}

/* Two colours in soft blobs, for dirt, gravel and podzol. */
function clumps(t, a, b, cell, s, hAmp = 0.18) {
  for (let y = 0; y < G; y++) {
    for (let x = 0; x < G; x++) {
      const m = smoothN(x, y, cell, s);
      const j = (n1(x, y, s + 7) - 0.5) * 0.35;
      const k = clamp01(m + j);
      const r = mix(a[0], b[0], k) / 255;
      const g = mix(a[1], b[1], k) / 255;
      const bl = mix(a[2], b[2], k) / 255;
      const sh = 1 + (n1(x, y, s + 3) - 0.5) * 0.18;
      t.set(x, y, clamp01(r * sh), clamp01(g * sh), clamp01(bl * sh), 1, 0.5 + (k - 0.5) * hAmp);
    }
  }
}

/*
 * Cobblestone: a Worley-ish cell partition, each cell filled with its own
 * grey and sunk at its border. The mortar being *lower* than the stones is
 * what the normal map turns into the depth you can see from across a room.
 */
function cobble(t, base, s, mossy) {
  const SITES = 13;
  const px = [], py = [];
  for (let i = 0; i < SITES; i++) {
    px.push(n2(i, 0, s) * G);
    py.push(n2(i, 1, s) * G);
  }
  for (let y = 0; y < G; y++) {
    for (let x = 0; x < G; x++) {
      let d0 = 1e9, d1 = 1e9, best = 0;
      for (let i = 0; i < SITES; i++) {
        /* Wrapped distance, so the pattern tiles. */
        let dx = Math.abs(px[i] - x - 0.5); if (dx > G / 2) dx = G - dx;
        let dy = Math.abs(py[i] - y - 0.5); if (dy > G / 2) dy = G - dy;
        const d = dx * dx + dy * dy;
        if (d < d0) { d1 = d0; d0 = d; best = i; }
        else if (d < d1) d1 = d;
      }
      const edge = Math.sqrt(d1) - Math.sqrt(d0);
      const mortar = edge < 0.85;
      const tone = 0.78 + n2(best, 5, s) * 0.36;
      const grain = 1 + (n1(x, y, s + 11) - 0.5) * 0.2;
      let f = tone * grain * (mortar ? 0.55 : 1);
      let r = base[0] / 255 * f, g = base[1] / 255 * f, b = base[2] / 255 * f;
      if (mossy) {
        const m = clamp01(smoothN(x, y, 5, s + 21) * 1.5 - 0.35);
        r = mix(r, 0.30, m); g = mix(g, 0.44, m); b = mix(b, 0.20, m);
      }
      t.set(x, y, clamp01(r), clamp01(g), clamp01(b), 1, mortar ? 0.22 : 0.62 + tone * 0.12);
    }
  }
}

/* Planks: four horizontal boards, dark seams, occasional knots. */
function planks(t, light, dark, s) {
  const boardH = 4;
  for (let y = 0; y < G; y++) {
    const board = Math.floor(y / boardH);
    const inBoard = y % boardH;
    const tone = 0.86 + n2(board, 3, s) * 0.28;
    for (let x = 0; x < G; x++) {
      /* Grain runs along the board. */
      const grain = smoothN(x * 3, board * 9 + inBoard, 5, s + board);
      const k = clamp01(0.30 + grain * 0.7);
      let r = mix(dark[0], light[0], k) / 255 * tone;
      let g = mix(dark[1], light[1], k) / 255 * tone;
      let b = mix(dark[2], light[2], k) / 255 * tone;
      let h = 0.6;
      if (inBoard === 0) { r *= 0.5; g *= 0.5; b *= 0.5; h = 0.18; }
      else if (inBoard === boardH - 1) { r *= 0.82; g *= 0.82; b *= 0.82; h = 0.42; }
      /* A knot every few boards, always in the same place for a given seed. */
      const kx = n2(board, 8, s) * G;
      const dxk = Math.abs(x + 0.5 - kx);
      if (n2(board, 9, s) > 0.55 && dxk < 1.6 && inBoard > 0 && inBoard < boardH - 1) {
        const f = 1 - dxk / 1.6;
        r = mix(r, dark[0] / 255 * 0.55, f); g = mix(g, dark[1] / 255 * 0.55, f);
        b = mix(b, dark[2] / 255 * 0.55, f); h = mix(h, 0.3, f);
      }
      t.set(x, y, clamp01(r), clamp01(g), clamp01(b), 1, h);
    }
  }
}

/* Bark: vertical strips of varying width and tone. */
function bark(t, light, dark, s) {
  for (let x = 0; x < G; x++) {
    const strip = Math.floor(x / 2);
    const tone = 0.78 + n2(strip, 2, s) * 0.4;
    for (let y = 0; y < G; y++) {
      const v = smoothN(x, y * 3, 4, s + strip);
      const k = clamp01(v * 0.8 + 0.15);
      const edge = (x % 2 === 0 && n2(strip, 4, s) > 0.5) ? 0.72 : 1;
      const r = mix(dark[0], light[0], k) / 255 * tone * edge;
      const g = mix(dark[1], light[1], k) / 255 * tone * edge;
      const b = mix(dark[2], light[2], k) / 255 * tone * edge;
      t.set(x, y, clamp01(r), clamp01(g), clamp01(b), 1, 0.35 + k * 0.4);
    }
  }
}

/* Birch's black lenticels: short horizontal dashes, sparse, never on the seam. */
function birchMarks(t, s) {
  for (let i = 0; i < 5; i++) {
    const y = Math.floor(n2(i, 0, s) * G);
    const x0 = Math.floor(n2(i, 1, s) * G);
    const len = 2 + Math.floor(n2(i, 2, s) * 2);
    for (let k = 0; k < len; k++) {
      const f = k === 0 || k === len - 1 ? 0.42 : 0.2;
      const j = ((y * G) + ((x0 + k) % G));
      t.r[j] *= f; t.g[j] *= f; t.b[j] *= f;
      t.h[j] = 0.36;
    }
  }
}

/* Log end: concentric rings around an off-centre heart. */
function rings(t, light, dark, s) {
  const cx = G / 2 + (n2(0, 0, s) - 0.5) * 2;
  const cy = G / 2 + (n2(1, 0, s) - 0.5) * 2;
  for (let y = 0; y < G; y++) {
    for (let x = 0; x < G; x++) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      const wob = smoothN(x, y, 6, s) * 0.9;
      const ring = Math.sin((d + wob) * 2.1) * 0.5 + 0.5;
      const k = clamp01(0.25 + ring * 0.7);
      let r = mix(dark[0], light[0], k) / 255;
      let g = mix(dark[1], light[1], k) / 255;
      let b = mix(dark[2], light[2], k) / 255;
      /* The bark rim. */
      if (x === 0 || y === 0 || x === G - 1 || y === G - 1) { r *= 0.6; g *= 0.6; b *= 0.6; }
      t.set(x, y, clamp01(r), clamp01(g), clamp01(b), 1, 0.45 + ring * 0.2);
    }
  }
}

/* Ore: the stone field with a handful of raised, rimmed blobs on it. */
function ore(t, gem, s, count = 6) {
  speckle(t, [125, 125, 125], 0.13, STONE_SEED, 0.1);
  for (let i = 0; i < count; i++) {
    const cx = n2(i, 1, s) * G;
    const cy = n2(i, 2, s) * G;
    const rad = 1.1 + n2(i, 3, s) * 1.3;
    for (let y = 0; y < G; y++) {
      for (let x = 0; x < G; x++) {
        let dx = Math.abs(x + 0.5 - cx); if (dx > G / 2) dx = G - dx;
        let dy = Math.abs(y + 0.5 - cy); if (dy > G / 2) dy = G - dy;
        const d = Math.hypot(dx, dy) + (n1(x, y, s + i) - 0.5) * 0.7;
        if (d > rad) continue;
        const core = d < rad * 0.55;
        const f = core ? 1.12 : 0.72;                 /* highlight in, dark rim out */
        t.set(x, y, clamp01(gem[0] / 255 * f), clamp01(gem[1] / 255 * f),
          clamp01(gem[2] / 255 * f), 1, core ? 0.78 : 0.6);
      }
    }
  }
}

/*
 * Leaves, as a greyscale mask. Clustered lumps of luminance with real holes
 * punched through, because the holes are what let a canopy read as a canopy
 * from underneath rather than as a green ceiling.
 */
function leaves(t, s, density = 0.86, tone = 1) {
  for (let y = 0; y < G; y++) {
    for (let x = 0; x < G; x++) {
      /* Two octaves: lumps the size of a handful of leaves, and a finer one
       * that breaks their outlines up. One octave alone gives either a soggy
       * blur or television static — the mix is what reads as a canopy. */
      const lump = smoothN(x, y, 4, s);
      const leaf = smoothN(x, y, 2, s + 101);
      const cluster = clamp01(lump * 0.62 + leaf * 0.38);
      const fine = n1(x, y, s + 5);
      const l = clamp01(0.70 + (cluster - 0.5) * 0.5 + (fine - 0.5) * 0.16) * tone;
      /* Holes follow the gaps between lumps rather than being sprinkled at
       * random, so light comes through a canopy in patches, not as a haze. */
      const hole = (cluster * 0.82 + fine * 0.18) < (1 - density) * 2.6;
      t.set(x, y, l, l, l, hole ? 0 : 1, 0.34 + cluster * 0.5);
    }
  }
}

/* Wool and cloth: soft fibrous noise, low contrast, no hard edges. */
function cloth(t, base, s) {
  for (let y = 0; y < G; y++) {
    for (let x = 0; x < G; x++) {
      const f = smoothN(x * 2, y * 2, 3, s) * 0.3 + n1(x, y, s + 2) * 0.2 + 0.72;
      t.set(x, y, clamp01(base[0] / 255 * f), clamp01(base[1] / 255 * f),
        clamp01(base[2] / 255 * f), 1, 0.5 + (f - 0.9) * 0.4);
    }
  }
}

/* A solid mineral block: flat colour, a faint facet pattern, smooth. */
function metal(t, base, s, facet = 0.22) {
  for (let y = 0; y < G; y++) {
    for (let x = 0; x < G; x++) {
      const inset = (x === 0 || y === 0) ? 1.14 : (x === G - 1 || y === G - 1) ? 0.86 : 1;
      const f = inset * (1 + (smoothN(x, y, 4, s) - 0.5) * facet);
      t.set(x, y, clamp01(base[0] / 255 * f), clamp01(base[1] / 255 * f),
        clamp01(base[2] / 255 * f), 1, 0.5 + (f - 1) * 0.5);
    }
  }
}

/* Gem block: a lattice of cut facets. */
function gemBlock(t, base, s) {
  for (let y = 0; y < G; y++) {
    for (let x = 0; x < G; x++) {
      const cellX = Math.floor(x / 4), cellY = Math.floor(y / 4);
      const ix = x % 4, iy = y % 4;
      const tone = 0.8 + n2(cellX, cellY, s) * 0.3;
      let f = tone;
      if (ix === 0 || iy === 0) f *= 1.22;
      if (ix === 3 || iy === 3) f *= 0.72;
      if (ix === 1 && iy === 1) f *= 1.32;
      t.set(x, y, clamp01(base[0] / 255 * f), clamp01(base[1] / 255 * f),
        clamp01(base[2] / 255 * f), 1, ix === 1 && iy === 1 ? 0.85 : 0.5);
    }
  }
}

/* Brick, in a running bond. */
function bricks(t, brick, mortar, s) {
  const bh = 4, bw = 8;
  for (let y = 0; y < G; y++) {
    const row = Math.floor(y / bh);
    const off = (row % 2) * (bw / 2);
    for (let x = 0; x < G; x++) {
      const lx = (x + off) % bw;
      const ly = y % bh;
      const isMortar = ly === 0 || lx === 0;
      /* Modulo the two bricks that fit across the tile: on the offset rows a
       * brick straddles the seam, and without the wrap its two halves would
       * get different tones and show the join. */
      const idx = (Math.floor((x + off) / bw) % (G / bw)) + row * 7;
      const tone = 0.86 + n2(idx, row, s) * 0.3;
      const grain = 1 + (n1(x, y, s + 4) - 0.5) * 0.14;
      const c = isMortar ? mortar : brick;
      const f = (isMortar ? 1 : tone) * grain;
      t.set(x, y, clamp01(c[0] / 255 * f), clamp01(c[1] / 255 * f), clamp01(c[2] / 255 * f),
        1, isMortar ? 0.2 : 0.68);
    }
  }
}

/* Glass: an opaque frame, a mostly-transparent middle, one diagonal glint. */
function glass(t, tintR, tintG, tintB, s) {
  t.clear();
  for (let y = 0; y < G; y++) {
    for (let x = 0; x < G; x++) {
      const edge = x === 0 || y === 0 || x === G - 1 || y === G - 1;
      const inner = x === 1 || y === 1 || x === G - 2 || y === G - 2;
      if (edge) t.set(x, y, tintR * 0.92, tintG * 0.92, tintB * 0.92, 1, 0.7);
      else if (inner) t.set(x, y, tintR, tintG, tintB, 0.42, 0.6);
      else {
        const glint = (x + y === 7 || x + y === 8) ? 0.5 : 0.09;
        t.set(x, y, 1, 1, 1, glint, 0.5);
      }
    }
  }
  void s;
}

/*
 * A plant sprite: a stem with a slight lean and a blossom on top. Procedural
 * rather than hand-drawn pixel art, so eleven flowers cost eleven parameter
 * sets instead of eleven bitmaps — and they still come out with the hard alpha
 * edges the look depends on.
 */
function flower(t, petal, centre, s, tall = false) {
  t.clear();
  const stemA = [0.33, 0.55, 0.20];
  const stemB = [0.22, 0.40, 0.14];
  const baseY = G - 1;
  const topY = tall ? 3 : 6;
  const lean = (n2(0, 0, s) - 0.5) * 2.4;
  const stemXs = [];
  for (let y = baseY; y >= topY; y--) {
    const p = (baseY - y) / (baseY - topY);
    const x = Math.round(G / 2 + lean * p * p);
    stemXs[y] = x;
    const c = (y % 3 === 0) ? stemB : stemA;
    t.set(x, y, c[0], c[1], c[2], 1, 0.6);
    if (y % 4 === 2) {                         /* a leaf, alternating sides */
      const d = (y % 8 === 2) ? 1 : -1;
      t.set(x + d, y, stemA[0] * 0.9, stemA[1] * 0.9, stemA[2] * 0.9, 1, 0.55);
      t.set(x + d * 2, y, stemB[0], stemB[1], stemB[2], 1, 0.52);
    }
  }
  const cx = stemXs[topY] !== undefined ? stemXs[topY] : G / 2;
  const cy = topY - 1;
  const petals = [
    [0, 0], [1, 0], [-1, 0], [0, -1], [0, 1],
    [1, -1], [-1, -1], [1, 1], [-1, 1], [2, 0], [-2, 0], [0, -2],
  ];
  for (let i = 0; i < petals.length; i++) {
    const [dx, dy] = petals[i];
    if (Math.abs(dx) === 2 && n2(i, 1, s) < 0.45) continue;
    const f = 0.86 + n2(i, 2, s) * 0.3;
    t.set(cx + dx, cy + dy, clamp01(petal[0] / 255 * f), clamp01(petal[1] / 255 * f),
      clamp01(petal[2] / 255 * f), 1, 0.62);
  }
  t.set(cx, cy, centre[0] / 255, centre[1] / 255, centre[2] / 255, 1, 0.7);
}

/* Grass and fern: greyscale blades, tinted at draw time by the biome. */
function blades(t, s, tall) {
  t.clear();
  const count = 9;
  for (let i = 0; i < count; i++) {
    const x0 = Math.floor(n2(i, 0, s) * G);
    const h = (tall ? 9 : 6) + Math.floor(n2(i, 1, s) * 5);
    const bend = (n2(i, 2, s) - 0.5) * 2.2;
    for (let k = 0; k < h; k++) {
      const y = G - 1 - k;
      const p = k / h;
      const x = Math.round(x0 + bend * p * p);
      const l = clamp01(0.72 + p * 0.24 + (n2(i, k, s) - 0.5) * 0.14);
      t.set(x, y, l, l, l, 1, 0.5 + p * 0.2);
      if (k < h - 2 && n2(i, k + 20, s) > 0.62) {
        t.set(x + 1, y, l * 0.9, l * 0.9, l * 0.9, 1, 0.5);
      }
    }
  }
}

/* Liquids: swirling low-contrast noise. The motion is the shader's job; this
 * only has to give it something with structure to move. */
function liquid(t, a, b, s, grey) {
  for (let y = 0; y < G; y++) {
    for (let x = 0; x < G; x++) {
      const v = clamp01(smoothN(x, y, 5, s) * 0.6 + smoothN(x, y, 2.5, s + 3) * 0.4);
      const k = clamp01(v * 1.1 - 0.05);
      const r = mix(a[0], b[0], k) / 255;
      const g = mix(a[1], b[1], k) / 255;
      const bl = mix(a[2], b[2], k) / 255;
      if (grey) { const l = clamp01(0.72 + (k - 0.5) * 0.36); t.set(x, y, l, l, l, 1, 0.5 + (k - 0.5) * 0.3); }
      else t.set(x, y, r, g, bl, 1, 0.5 + (k - 0.5) * 0.3);
    }
  }
}

/* ------------------------------------------------------------------ *
 * The catalogue
 *
 * One entry per texture name the block registry asks for, plus the handful the
 * renderer needs that are not blocks. Each is a function that fills a Tile.
 * ------------------------------------------------------------------ */

const WOOD = {
  oak: [[168, 133, 78], [107, 82, 44]],
  birch: [[213, 199, 156], [166, 152, 112]],
  spruce: [[114, 84, 48], [74, 53, 29]],
  jungle: [[161, 116, 83], [104, 74, 50]],
  acacia: [[186, 105, 58], [122, 68, 38]],
  dark_oak: [[74, 51, 27], [46, 31, 16]],
};
const BARK = {
  oak: [[124, 98, 56], [80, 62, 35]],
  birch: [[220, 220, 214], [160, 162, 152]],
  spruce: [[91, 68, 39], [56, 41, 23]],
  jungle: [[86, 68, 44], [58, 45, 28]],
  acacia: [[118, 96, 68], [76, 61, 42]],
  dark_oak: [[57, 42, 25], [36, 26, 15]],
};
const LEAF_TONE = { oak: 1, birch: 1.04, spruce: 0.86, jungle: 1.02, acacia: 0.96, dark_oak: 0.82 };

const WOOL_COLOURS = {
  white: [233, 236, 236], orange: [240, 118, 19], magenta: [189, 68, 179],
  light_blue: [58, 175, 217], yellow: [248, 198, 39], lime: [112, 185, 25],
  pink: [237, 141, 172], gray: [62, 68, 71], light_gray: [142, 142, 134],
  cyan: [21, 137, 145], purple: [121, 42, 172], blue: [53, 57, 157],
  brown: [114, 71, 40], green: [84, 109, 27], red: [160, 39, 34],
  black: [20, 21, 25],
};

const RECIPES = {};

/* --- stone family ------------------------------------------------- */
RECIPES.stone = (t) => { speckle(t, [125, 125, 125], 0.13, STONE_SEED, 0.1); t.rough = 0.94; };
RECIPES.granite = (t) => { clumps(t, [149, 103, 85], [180, 133, 110], 4, 0x1002); t.rough = 0.88; };
RECIPES.diorite = (t) => { clumps(t, [188, 188, 190], [225, 226, 227], 4, 0x1003); t.rough = 0.86; };
RECIPES.andesite = (t) => { clumps(t, [124, 124, 126], [153, 154, 155], 4, 0x1004); t.rough = 0.9; };
RECIPES.cobblestone = (t) => { cobble(t, [128, 128, 128], 0x1005, false); t.rough = 0.96; t.bevel = 0.5; };
RECIPES.mossy_cobblestone = (t) => { cobble(t, [122, 126, 118], 0x1006, true); t.rough = 0.97; t.bevel = 0.5; };
RECIPES.stone_bricks = (t) => { bricks(t, [122, 122, 122], [98, 98, 98], 0x1007); t.rough = 0.93; t.bevel = 0.4; };
RECIPES.cracked_stone_bricks = (t) => {
  bricks(t, [118, 118, 118], [94, 94, 94], 0x1008);
  for (let i = 0; i < 22; i++) {
    const x = Math.floor(n2(i, 0, 0x18) * G), y = Math.floor(n2(i, 1, 0x18) * G);
    t.shade(x, y, 0.55); t.shade(x + 1, y, 0.7);
  }
  t.rough = 0.95;
};
RECIPES.mossy_stone_bricks = (t) => {
  bricks(t, [118, 122, 114], [92, 98, 90], 0x1009);
  for (let y = 0; y < G; y++) for (let x = 0; x < G; x++) {
    const m = clamp01(smoothN(x, y, 5, 0x19) * 1.4 - 0.4);
    const i = y * G + x;
    t.r[i] = mix(t.r[i], 0.28, m); t.g[i] = mix(t.g[i], 0.42, m); t.b[i] = mix(t.b[i], 0.19, m);
  }
  t.rough = 0.96;
};
RECIPES.chiseled_stone_bricks = (t) => {
  speckle(t, [118, 118, 118], 0.08, 0x100a, 0.06);
  for (let y = 0; y < G; y++) for (let x = 0; x < G; x++) {
    const border = x < 2 || y < 2 || x > G - 3 || y > G - 3;
    const centre = x > 4 && x < 11 && y > 4 && y < 11;
    if (border) { t.shade(x, y, 0.78); t.h[y * G + x] = 0.3; }
    else if (centre) { t.shade(x, y, 1.1); t.h[y * G + x] = 0.72; }
  }
  t.rough = 0.92;
};

/* --- ground -------------------------------------------------------- */
RECIPES.dirt = (t) => { clumps(t, [134, 96, 67], [107, 76, 52], 3.5, 0x2001); t.rough = 1; };
RECIPES.coarse_dirt = (t) => { clumps(t, [119, 85, 59], [90, 63, 42], 2.6, 0x2002); t.rough = 1; };
RECIPES.grass_top = (t) => {
  /* Greyscale: the biome tint supplies the green at draw time. */
  for (let y = 0; y < G; y++) for (let x = 0; x < G; x++) {
    const v = clamp01(0.78 + (smoothN(x, y, 2.6, 0x2003) - 0.5) * 0.34 + (n1(x, y, 0x2013) - 0.5) * 0.16);
    t.set(x, y, v, v, v, 1, 0.45 + v * 0.2);
  }
  t.rough = 0.98;
};
RECIPES.grass_side = (t) => {
  clumps(t, [134, 96, 67], [107, 76, 52], 3.5, 0x2001);
  /* The fringe. Its ragged lower edge is the single most recognisable
   * silhouette in the game. */
  for (let x = 0; x < G; x++) {
    const depth = 3 + Math.floor(n1(x, 0, 0x2004) * 3);
    for (let y = 0; y < depth; y++) {
      const v = clamp01(0.78 + (smoothN(x, y, 2.6, 0x2003) - 0.5) * 0.3);
      t.set(x, y, v, v, v, 1, 0.55);
    }
  }
  t.rough = 0.98;
};
RECIPES.podzol_top = (t) => { clumps(t, [145, 101, 38], [110, 74, 26], 3, 0x2005); t.rough = 1; };
RECIPES.podzol_side = (t) => {
  clumps(t, [134, 96, 67], [107, 76, 52], 3.5, 0x2001);
  for (let x = 0; x < G; x++) {
    const depth = 2 + Math.floor(n1(x, 0, 0x2006) * 3);
    for (let y = 0; y < depth; y++) t.set(x, y, 0.56, 0.39, 0.14, 1, 0.55);
  }
};
RECIPES.mycelium_top = (t) => { clumps(t, [111, 99, 105], [141, 125, 133], 3, 0x2007); t.rough = 1; };
RECIPES.mycelium_side = (t) => {
  clumps(t, [134, 96, 67], [107, 76, 52], 3.5, 0x2001);
  for (let x = 0; x < G; x++) {
    const depth = 2 + Math.floor(n1(x, 0, 0x2008) * 3);
    for (let y = 0; y < depth; y++) t.set(x, y, 0.47, 0.42, 0.45, 1, 0.55);
  }
};
RECIPES.farmland = (t) => {
  clumps(t, [110, 74, 47], [86, 57, 36], 3, 0x2009);
  for (let y = 0; y < G; y++) if (y % 4 === 0) for (let x = 0; x < G; x++) { t.shade(x, y, 0.7); t.h[y * G + x] = 0.25; }
};
RECIPES.sand = (t) => {
  speckle(t, [219, 207, 163], 0.07, 0x2010, 0.06);
  /* The four-dot dither, which is most of what makes sand read as sand. */
  for (let y = 0; y < G; y++) for (let x = 0; x < G; x++) {
    if ((x + y) % 4 === 0 && n1(x, y, 0x2011) > 0.4) t.shade(x, y, 1.13);
    if ((x + 2 * y) % 4 === 0 && n1(x, y, 0x2012) > 0.55) t.shade(x, y, 0.9);
  }
  t.rough = 1; t.grain = 0.12;
};
RECIPES.red_sand = (t) => { RECIPES.sand(t); for (let i = 0; i < G * G; i++) { t.r[i] *= 1.02; t.g[i] *= 0.72; t.b[i] *= 0.42; } };
RECIPES.sandstone_top = (t) => { speckle(t, [223, 214, 170], 0.05, 0x2014, 0.05); };
RECIPES.sandstone_bottom = (t) => { speckle(t, [216, 206, 160], 0.06, 0x2015, 0.05); };
RECIPES.sandstone_side = (t) => {
  speckle(t, [219, 209, 165], 0.05, 0x2016, 0.05);
  for (let y = 0; y < G; y++) {
    const band = y >> 2;
    for (let x = 0; x < G; x++) {
      const f = 0.94 + n2(band, x >> 2, 0x2017) * 0.12;
      t.shade(x, y, y % 4 === 0 ? f * 0.86 : f);
      if (y % 4 === 0) t.h[y * G + x] = 0.34;
    }
  }
};
RECIPES.red_sandstone_top = (t) => { RECIPES.sandstone_top(t); redden(t); };
RECIPES.red_sandstone_bottom = (t) => { RECIPES.sandstone_bottom(t); redden(t); };
RECIPES.red_sandstone_side = (t) => { RECIPES.sandstone_side(t); redden(t); };
function redden(t) { for (let i = 0; i < G * G; i++) { t.g[i] *= 0.70; t.b[i] *= 0.40; } }
RECIPES.gravel = (t) => { clumps(t, [131, 127, 126], [88, 85, 84], 2.2, 0x2018, 0.3); t.rough = 1; t.bevel = 0.35; };
RECIPES.clay = (t) => { speckle(t, [160, 166, 179], 0.06, 0x2019, 0.05); t.rough = 0.86; };
RECIPES.terracotta = (t) => { clumps(t, [152, 94, 67], [126, 77, 55], 4, 0x201a); t.rough = 0.9; };
RECIPES.bedrock = (t) => { clumps(t, [85, 85, 85], [40, 40, 40], 2, 0x201b, 0.35); t.rough = 1; t.bevel = 0.4; };

/* --- liquids -------------------------------------------------------- */
RECIPES.water = (t) => { liquid(t, [60, 110, 200], [90, 150, 235], 0x3001, true); t.rough = 0.04; t.sss = 0.9; };
RECIPES.water_flow = (t) => { liquid(t, [60, 110, 200], [110, 170, 245], 0x3002, true); t.rough = 0.05; t.sss = 0.9; };
RECIPES.lava = (t) => {
  liquid(t, [126, 30, 4], [255, 158, 40], 0x3003, false);
  t.emit = 0.9; t.rough = 0.55;
};
RECIPES.lava_flow = (t) => { liquid(t, [140, 36, 4], [255, 176, 60], 0x3004, false); t.emit = 0.9; t.rough = 0.55; };

/* --- wood ----------------------------------------------------------- */
/* The seed is the species' index, not its name length: `spruce`, `jungle` and
 * `acacia` are all six letters, and seeding by length gave all three the same
 * grain, the same knots and the same rings in three different browns. */
Object.keys(WOOD).forEach((k, wi) => {
  RECIPES[`${k}_planks`] = (t) => { planks(t, WOOD[k][0], WOOD[k][1], 0x4000 + wi * 31); t.rough = 0.88; t.bevel = 0.3; };
  RECIPES[`${k}_log`] = (t) => {
    bark(t, BARK[k][0], BARK[k][1], 0x4100 + wi * 31);
    /* Birch is the one bark nobody would recognise without its markings. */
    if (k === 'birch') birchMarks(t, 0x4180);
    t.rough = 0.95;
  };
  RECIPES[`${k}_log_top`] = (t) => { rings(t, WOOD[k][0], WOOD[k][1], 0x4200 + wi * 31); t.rough = 0.9; };
  RECIPES[`${k}_leaves`] = (t) => { leaves(t, 0x4300 + wi * 31, k === 'spruce' ? 0.9 : 0.84, LEAF_TONE[k]); t.rough = 0.95; t.sss = 0.6; };
});

/* --- built ---------------------------------------------------------- */
RECIPES.glass = (t) => { glass(t, 0.86, 0.94, 0.97, 0x5001); t.rough = 0.03; t.sss = 0.5; };
RECIPES.glowstone = (t) => {
  clumps(t, [222, 179, 96], [151, 111, 55], 2.4, 0x5002, 0.3);
  for (let i = 0; i < 10; i++) {
    const x = Math.floor(n2(i, 0, 0x5003) * G), y = Math.floor(n2(i, 1, 0x5003) * G);
    t.set(x, y, 1, 0.92, 0.62, 1, 0.8);
  }
  t.emit = 1; t.rough = 0.7;
};
RECIPES.sea_lantern = (t) => {
  metal(t, [172, 199, 190], 0x5004, 0.2);
  for (let y = 0; y < G; y++) for (let x = 0; x < G; x++) {
    if ((Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0) t.shade(x, y, 1.18);
  }
  t.emit = 1; t.rough = 0.35;
};
RECIPES.torch = (t) => {
  t.clear();
  for (let y = 6; y < G; y++) {
    for (let x = 7; x <= 8; x++) {
      const f = 0.8 + n1(x, y, 0x5005) * 0.3;
      t.set(x, y, 0.62 * f, 0.46 * f, 0.24 * f, 1, 0.6);
    }
  }
  for (let y = 3; y < 6; y++) for (let x = 6; x <= 9; x++) {
    const d = Math.abs(x - 7.5) + Math.abs(y - 4.5);
    if (d > 3) continue;
    t.set(x, y, 1, mix(0.9, 0.5, d / 3), mix(0.6, 0.1, d / 3), 1, 0.7);
  }
  t.emit = 1; t.rough = 0.6;
};
RECIPES.crafting_table_top = (t) => {
  planks(t, WOOD.oak[0], WOOD.oak[1], 0x5006);
  for (let y = 0; y < G; y++) for (let x = 0; x < G; x++) {
    if (x % 8 === 0 || y % 8 === 0 || x === G - 1 || y === G - 1) { t.shade(x, y, 0.6); t.h[y * G + x] = 0.25; }
  }
};
RECIPES.crafting_table_side = (t) => {
  planks(t, WOOD.oak[0], WOOD.oak[1], 0x5007);
  for (let y = 0; y < 4; y++) for (let x = 0; x < G; x++) t.shade(x, y, 0.72);
  for (let y = 8; y < 12; y++) for (let x = 2; x < 7; x++) t.shade(x, y, 0.66);
};
RECIPES.crafting_table_front = (t) => {
  planks(t, WOOD.oak[0], WOOD.oak[1], 0x5008);
  for (let y = 6; y < 12; y++) for (let x = 3; x < 13; x++) t.shade(x, y, x % 2 ? 0.7 : 1.15);
};
RECIPES.furnace_top = (t) => { cobble(t, [122, 122, 122], 0x5009, false); };
RECIPES.furnace_side = (t) => { cobble(t, [118, 118, 118], 0x500a, false); };
RECIPES.furnace_front = (t) => {
  cobble(t, [118, 118, 118], 0x500a, false);
  for (let y = 5; y < 13; y++) for (let x = 3; x < 13; x++) {
    const dark = y > 6 && y < 12 && x > 4 && x < 11;
    t.set(x, y, dark ? 0.09 : 0.3, dark ? 0.08 : 0.29, dark ? 0.08 : 0.3, 1, dark ? 0.2 : 0.45);
  }
  for (let x = 5; x < 11; x++) t.set(x, 11, 0.55, 0.55, 0.56, 1, 0.5);
};
RECIPES.chest_top = (t) => { planks(t, [154, 110, 58], [104, 72, 36], 0x500b); };
RECIPES.chest_side = (t) => {
  planks(t, [154, 110, 58], [104, 72, 36], 0x500c);
  for (let x = 0; x < G; x++) { t.shade(x, 5, 0.55); t.shade(x, 6, 0.62); }
};
RECIPES.chest_front = (t) => {
  RECIPES.chest_side(t);
  for (let y = 5; y < 9; y++) for (let x = 7; x < 10; x++) t.set(x, y, 0.55, 0.5, 0.24, 1, 0.75);
  t.set(8, 7, 0.15, 0.13, 0.06, 1, 0.3);
};
RECIPES.bookshelf = (t) => {
  planks(t, WOOD.oak[0], WOOD.oak[1], 0x500d);
  for (const shelfY of [1, 9]) {
    for (let x = 1; x < G - 1; x++) {
      const h = 5 + Math.floor(n2(x, shelfY, 0x500e) * 2);
      const hue = n2(x, shelfY + 3, 0x500e);
      const col = hue < 0.3 ? [0.62, 0.2, 0.18] : hue < 0.6 ? [0.2, 0.32, 0.6] : [0.55, 0.45, 0.2];
      for (let y = shelfY; y < shelfY + h; y++) t.set(x, y, col[0], col[1], col[2], 1, 0.62);
    }
  }
  for (let x = 0; x < G; x++) { t.shade(x, 0, 0.6); t.shade(x, 7, 0.6); t.shade(x, 8, 0.6); t.shade(x, 15, 0.6); }
};

/* --- ores and mineral blocks ---------------------------------------- */
RECIPES.coal_ore = (t) => { ore(t, [26, 26, 26], 0x6001, 7); t.rough = 0.95; };
RECIPES.iron_ore = (t) => { ore(t, [200, 155, 122], 0x6002, 6); };
RECIPES.copper_ore = (t) => { ore(t, [206, 122, 84], 0x6003, 6); };
RECIPES.gold_ore = (t) => { ore(t, [246, 205, 82], 0x6004, 5); t.metal = 0.3; t.rough = 0.6; };
RECIPES.redstone_ore = (t) => { ore(t, [214, 47, 40], 0x6005, 7); t.emit = 0.22; };
RECIPES.lapis_ore = (t) => { ore(t, [42, 84, 186], 0x6006, 6); };
RECIPES.diamond_ore = (t) => { ore(t, [104, 224, 224], 0x6007, 5); t.rough = 0.3; t.sss = 0.4; };
RECIPES.emerald_ore = (t) => { ore(t, [40, 200, 90], 0x6008, 4); t.rough = 0.35; t.sss = 0.4; };
RECIPES.coal_block = (t) => { speckle(t, [23, 23, 23], 0.3, 0x6009, 0.2); t.rough = 0.85; };
RECIPES.iron_block = (t) => { metal(t, [220, 220, 220], 0x600a); t.metal = 0.95; t.rough = 0.28; };
RECIPES.gold_block = (t) => { metal(t, [247, 213, 79], 0x600b); t.metal = 0.98; t.rough = 0.16; };
RECIPES.diamond_block = (t) => { gemBlock(t, [98, 219, 214], 0x600c); t.metal = 0.9; t.rough = 0.18; t.sss = 0.5; };
RECIPES.emerald_block = (t) => { gemBlock(t, [42, 204, 90], 0x600d); t.metal = 0.9; t.rough = 0.22; t.sss = 0.5; };
RECIPES.lapis_block = (t) => { clumps(t, [30, 67, 140], [58, 106, 190], 3, 0x600e); t.metal = 0.9; t.rough = 0.3; };
RECIPES.redstone_block = (t) => { clumps(t, [140, 20, 12], [190, 36, 26], 2.4, 0x600f); t.emit = 0.18; t.rough = 0.6; };
RECIPES.obsidian = (t) => {
  clumps(t, [16, 12, 24], [30, 22, 44], 3, 0x6010, 0.2);
  for (let i = 0; i < 12; i++) {
    const x = Math.floor(n2(i, 0, 0x6011) * G), y = Math.floor(n2(i, 1, 0x6011) * G);
    t.set(x, y, 0.34, 0.24, 0.48, 1, 0.7);
  }
  t.rough = 0.22; t.metal = 0.1;
};

/* --- cold ------------------------------------------------------------ */
RECIPES.snow = (t) => { speckle(t, [248, 252, 252], 0.035, 0x7001, 0.05); t.rough = 0.8; t.sss = 0.5; };
RECIPES.ice = (t) => {
  liquid(t, [140, 180, 240], [190, 220, 252], 0x7002, false);
  for (let i = 0; i < 8; i++) {
    const x = Math.floor(n2(i, 0, 0x7003) * G);
    for (let y = 0; y < G; y++) if (n1(x, y, 0x7003) > 0.4) t.shade(x, y, 1.12);
  }
  t.rough = 0.05; t.sss = 0.85;
};
RECIPES.packed_ice = (t) => { liquid(t, [126, 166, 232], [166, 200, 248], 0x7004, false); t.rough = 0.1; t.sss = 0.6; };

/* --- growing --------------------------------------------------------- */
RECIPES.cactus_top = (t) => { speckle(t, [90, 138, 56], 0.1, 0x8001, 0.1); };
RECIPES.cactus_bottom = (t) => { speckle(t, [120, 92, 52], 0.1, 0x8002, 0.1); };
RECIPES.cactus_side = (t) => {
  speckle(t, [70, 116, 44], 0.08, 0x8003, 0.08);
  for (let x = 0; x < G; x++) if (x % 4 === 1) for (let y = 0; y < G; y++) t.shade(x, y, 0.82);
  for (let i = 0; i < 14; i++) {
    const x = Math.floor(n2(i, 0, 0x8004) * G), y = Math.floor(n2(i, 1, 0x8004) * G);
    t.set(x, y, 0.78, 0.78, 0.6, 1, 0.85);
  }
};
RECIPES.pumpkin_top = (t) => { speckle(t, [196, 124, 26], 0.1, 0x8005, 0.12); };
RECIPES.pumpkin_side = (t) => {
  speckle(t, [199, 122, 24], 0.07, 0x8006, 0.08);
  for (let x = 0; x < G; x++) if (x % 4 === 0) for (let y = 0; y < G; y++) { t.shade(x, y, 0.78); t.h[y * G + x] = 0.3; }
};
RECIPES.pumpkin_face = (t) => {
  RECIPES.pumpkin_side(t);
  const dark = (x, y) => t.set(x, y, 0.14, 0.09, 0.03, 1, 0.2);
  for (let i = 0; i < 3; i++) { dark(3 + i, 5); dark(4 + i, 6); dark(10 - i, 5); dark(9 - i, 6); }
  for (let x = 4; x < 12; x++) dark(x, 10);
  for (let x = 5; x < 11; x += 2) { dark(x, 11); dark(x, 9); }
};
RECIPES.pumpkin_face_lit = (t) => {
  RECIPES.pumpkin_side(t);
  const lit = (x, y) => t.set(x, y, 1, 0.86, 0.4, 1, 0.8);
  for (let i = 0; i < 3; i++) { lit(3 + i, 5); lit(4 + i, 6); lit(10 - i, 5); lit(9 - i, 6); }
  for (let x = 4; x < 12; x++) lit(x, 10);
  for (let x = 5; x < 11; x += 2) { lit(x, 11); lit(x, 9); }
  t.emit = 0.85;
};
RECIPES.melon_top = (t) => { clumps(t, [110, 148, 40], [86, 122, 30], 3, 0x8007); };
RECIPES.melon_side = (t) => {
  clumps(t, [88, 128, 32], [62, 100, 24], 3, 0x8008);
  for (let x = 0; x < G; x++) if ((x + 2) % 4 === 0) for (let y = 0; y < G; y++) t.shade(x, y, 1.22);
};
RECIPES.hay_top = (t) => { speckle(t, [166, 140, 34], 0.14, 0x8009, 0.1); };
RECIPES.hay_side = (t) => {
  speckle(t, [176, 148, 36], 0.12, 0x800a, 0.1);
  for (let y = 0; y < G; y++) if (y % 8 === 0) for (let x = 0; x < G; x++) t.shade(x, y, 0.66);
  for (let y = 0; y < G; y++) for (let x = 0; x < G; x++) if (n1(x, y, 0x800b) > 0.82) t.shade(x, y, 1.2);
};
RECIPES.bricks = (t) => { bricks(t, [150, 97, 83], [166, 152, 144], 0x800c); t.rough = 0.92; t.bevel = 0.45; };
RECIPES.tnt_top = (t) => { speckle(t, [162, 44, 34], 0.08, 0x800d, 0.06); };
RECIPES.tnt_bottom = (t) => { speckle(t, [124, 82, 56], 0.1, 0x800e, 0.08); };
RECIPES.tnt_side = (t) => {
  speckle(t, [158, 42, 32], 0.06, 0x800f, 0.05);
  for (let y = 5; y < 11; y++) for (let x = 0; x < G; x++) t.set(x, y, 0.92, 0.92, 0.9, 1, 0.55);
  for (let x = 2; x < 14; x += 3) for (let y = 6; y < 10; y++) t.set(x, y, 0.12, 0.12, 0.12, 1, 0.5);
};
RECIPES.sponge = (t) => {
  speckle(t, [195, 192, 76], 0.12, 0x8010, 0.2);
  for (let i = 0; i < 26; i++) {
    const x = Math.floor(n2(i, 0, 0x8011) * G), y = Math.floor(n2(i, 1, 0x8011) * G);
    t.set(x, y, 0.4, 0.39, 0.13, 1, 0.15);
  }
  t.rough = 1;
};

/* --- wool ------------------------------------------------------------ */
for (const [name, col] of Object.entries(WOOL_COLOURS)) {
  RECIPES[`${name}_wool`] = (t) => { cloth(t, col, 0x9000 + name.length * 7); t.rough = 1; };
}

/* --- plants ---------------------------------------------------------- */
RECIPES.grass_plant = (t) => { blades(t, 0xa001, false); t.rough = 0.96; t.sss = 0.7; };
RECIPES.fern = (t) => { blades(t, 0xa002, true); t.rough = 0.96; t.sss = 0.7; };
RECIPES.dead_bush = (t) => {
  t.clear();
  for (let i = 0; i < 7; i++) {
    const x0 = 3 + Math.floor(n2(i, 0, 0xa003) * 10);
    const h = 5 + Math.floor(n2(i, 1, 0xa003) * 6);
    for (let k = 0; k < h; k++) {
      const x = Math.round(x0 + (n2(i, k, 0xa003) - 0.5) * 2.4);
      t.set(x, G - 1 - k, 0.42, 0.30, 0.14, 1, 0.55);
    }
  }
};
const FLOWERS = {
  dandelion: [[255, 220, 60], [250, 250, 160]],
  poppy: [[220, 40, 34], [40, 30, 20]],
  blue_orchid: [[60, 160, 230], [230, 240, 120]],
  allium: [[180, 130, 220], [220, 200, 240]],
  azure_bluet: [[240, 240, 240], [240, 200, 60]],
  red_tulip: [[210, 40, 40], [70, 130, 40]],
  oxeye_daisy: [[245, 245, 240], [250, 210, 60]],
  cornflower: [[70, 100, 210], [130, 160, 240]],
  lily_of_the_valley: [[248, 248, 248], [220, 230, 210]],
};
for (const [name, [petal, centre]] of Object.entries(FLOWERS)) {
  RECIPES[name] = (t) => { flower(t, petal, centre, 0xb000 + name.length * 13, name === 'allium'); t.rough = 0.9; t.sss = 0.5; };
}
RECIPES.sugar_cane = (t) => {
  t.clear();
  for (let x = 5; x < 11; x++) {
    for (let y = 0; y < G; y++) {
      const edge = x === 5 || x === 10;
      const seg = y % 5 === 0;
      const l = clamp01((edge ? 0.78 : 0.97) * (seg ? 0.84 : 1) + (n1(x, y, 0xa004) - 0.5) * 0.12);
      t.set(x, y, l, l, l, 1, 0.6);
    }
  }
  t.rough = 0.95; t.sss = 0.6;
};
RECIPES.red_mushroom = (t) => {
  t.clear();
  for (let y = 9; y < G; y++) for (let x = 7; x <= 8; x++) t.set(x, y, 0.88, 0.85, 0.80, 1, 0.6);
  for (let y = 4; y < 9; y++) {
    const w = y < 6 ? 3 : 4;
    for (let x = 8 - w; x <= 7 + w; x++) {
      const spot = n1(x, y, 0xa005) > 0.78;
      t.set(x, y, spot ? 0.95 : 0.78, spot ? 0.92 : 0.16, spot ? 0.9 : 0.14, 1, 0.7);
    }
  }
};
RECIPES.brown_mushroom = (t) => {
  t.clear();
  for (let y = 10; y < G; y++) for (let x = 7; x <= 8; x++) t.set(x, y, 0.85, 0.80, 0.74, 1, 0.6);
  for (let y = 6; y < 10; y++) {
    const w = y < 7 ? 3 : 4;
    for (let x = 8 - w; x <= 7 + w; x++) {
      const f = 0.86 + n1(x, y, 0xa006) * 0.28;
      t.set(x, y, 0.60 * f, 0.42 * f, 0.28 * f, 1, 0.68);
    }
  }
  t.emit = 0.05;
};

/* --- things the renderer needs that are not blocks -------------------- */
for (let s = 0; s < 10; s++) {
  RECIPES['break_' + s] = (t) => {
    t.clear();
    /* Cracks radiate from the centre; each stage strictly contains the last,
     * so the overlay reads as damage accumulating rather than changing. */
    const arms = 5;
    const reach = 1 + Math.round((s / 9) * 8);
    for (let a = 0; a < arms; a++) {
      const ang = (a / arms) * Math.PI * 2 + n2(a, 0, 0xc001) * 0.9;
      let x = 8, y = 8;
      for (let k = 0; k < reach; k++) {
        x += Math.cos(ang) + (n2(a, k, 0xc002) - 0.5) * 0.9;
        y += Math.sin(ang) + (n2(a, k, 0xc003) - 0.5) * 0.9;
        const xi = Math.round(x), yi = Math.round(y);
        if (xi < 0 || yi < 0 || xi >= G || yi >= G) break;
        t.set(xi, yi, 0, 0, 0, 0.78, 0.3);
        /* Splinters off the main crack. The test is on `k` alone, never on
         * `reach`: anything that depends on the stage would let a splinter
         * drawn at stage 4 disappear at stage 5, and the overlay has to grow
         * monotonically or the block looks like it is healing. */
        if (k > 1 && n2(a, k, 0xc004) > 0.55) {
          t.set(xi + 1, yi, 0, 0, 0, 0.5, 0.35);
        }
      }
    }
  };
}
RECIPES.sun = (t) => {
  t.clear();
  for (let y = 0; y < G; y++) for (let x = 0; x < G; x++) {
    const d = Math.hypot(x - 7.5, y - 7.5);
    if (d > 7.4) continue;
    const f = 1 - (d / 7.4) * 0.2;
    t.set(x, y, f, f * 0.97, f * 0.86, 1, 0.5);
  }
  t.emit = 1;
};
RECIPES.moon = (t) => {
  t.clear();
  for (let y = 0; y < G; y++) for (let x = 0; x < G; x++) {
    const d = Math.hypot(x - 7.5, y - 7.5);
    if (d > 7.2) continue;
    const crater = smoothN(x, y, 3, 0xd001);
    const f = 0.82 + crater * 0.22;
    t.set(x, y, f, f, f * 1.02, 1, 0.5 + crater * 0.2);
  }
  t.emit = 0.7;
};
RECIPES.particle = (t) => { t.fill(1, 1, 1, 0.5); };
RECIPES.cloud = (t) => {
  for (let y = 0; y < G; y++) for (let x = 0; x < G; x++) {
    const v = clamp01(smoothN(x, y, 4, 0xd002) * 1.3 - 0.1);
    t.set(x, y, 1, 1, 1, v, 0.5);
  }
};
RECIPES.hand = (t) => { speckle(t, [214, 162, 124], 0.06, 0xd003, 0.05); t.rough = 0.9; };

/* ------------------------------------------------------------------ *
 * The key list
 * ------------------------------------------------------------------ */

const EXTRA = [
  'break_0', 'break_1', 'break_2', 'break_3', 'break_4',
  'break_5', 'break_6', 'break_7', 'break_8', 'break_9',
  'sun', 'moon', 'particle', 'cloud', 'water_flow', 'lava_flow', 'hand',
];

/* Every name any block mentions, plus the renderer's own, in a stable order.
 * Deriving it from the registry rather than writing it out means a block
 * added tomorrow cannot end up pointing at a texture nobody baked. */
export const TEXTURE_KEYS = (() => {
  const seen = new Set();
  const out = [];
  for (const n of allTextureNames()) { if (!seen.has(n)) { seen.add(n); out.push(n); } }
  for (const n of EXTRA) { if (!seen.has(n)) { seen.add(n); out.push(n); } }
  /* The mob skins share the albedo array because the entity shader samples it
   * by layer, exactly as the terrain does. They are painted at 64x64 — one
   * pixel per skin texel — rather than at the four-times-logical size
   * everything else uses; see skins.js for why. */
  for (const n of SKIN_KEYS) { if (!seen.has(n)) { seen.add(n); out.push(n); } }
  return out;
})();

const KEY_INDEX = new Map(TEXTURE_KEYS.map((k, i) => [k, i]));
export function texLayer(key) { return KEY_INDEX.get(key) ?? 0; }

/* Anything in the registry with no recipe would otherwise be a silent black
 * square, so it gets a loud magenta one instead and shows up immediately. */
const MISSING = (t) => {
  for (let y = 0; y < G; y++) for (let x = 0; x < G; x++) {
    const c = ((x >> 2) + (y >> 2)) % 2;
    t.set(x, y, c ? 1 : 0.1, 0, c ? 1 : 0.1, 1, 0.5);
  }
};

/* ------------------------------------------------------------------ *
 * Upscale, and the derived maps
 * ------------------------------------------------------------------ */

/*
 * The logical tile becomes real pixels here, and this is where the extra
 * resolution earns its keep: each texel gets sub-texel grain and a soft bevel
 * toward its own edges, both written into the height field as well as the
 * colour. The normal map is then a Sobel of that height, which is what gives
 * mortar its depth and planks their round-over.
 */
function upscale(tile, size, albedo, normal, mer, offset) {
  const scale = size / G;
  const hi = new Float32Array(size * size);

  /*
   * The vertical flip. Every recipe above draws the way a person draws — y=0
   * at the top, roots at the bottom of the tile — while GL samples v=0 from
   * the first row of the upload, and the mesher puts v=0 at the bottom of a
   * block face. Flipping once, here, is what keeps the flowers the right way
   * up and the grass fringe on the top edge of the block instead of the
   * bottom; the alternative is remembering to invert y in a hundred and fifty
   * separate recipes.
   */
  for (let py = 0; py < size; py++) {
    const gy = Math.floor((size - 1 - py) / scale);
    for (let px = 0; px < size; px++) {
      const gx = Math.floor(px / scale);
      const i = gy * G + gx;
      const o = offset + (py * size + px) * 4;

      /* Grain, and a bevel that darkens the far edges of each texel. */
      const fx = (px / scale) - gx, fy = ((size - 1 - py) / scale) - gy;
      const grain = (n2(px, py, 0xf00d) - 0.5) * tile.grain;
      let bev = 0;
      if (tile.bevel) {
        const e = Math.min(fx, fy, 1 - fx, 1 - fy);
        bev = (e < 0.18 ? -(0.18 - e) * tile.bevel * 2.2 : 0);
        if (fx < 0.18 && fy < 0.18) bev += 0.1 * tile.bevel;
      }
      const f = 1 + grain + bev;

      albedo[o] = clamp01(tile.r[i] * f) * 255;
      albedo[o + 1] = clamp01(tile.g[i] * f) * 255;
      albedo[o + 2] = clamp01(tile.b[i] * f) * 255;
      albedo[o + 3] = tile.a[i] * 255;

      hi[py * size + px] = clamp01(tile.h[i] + grain * 0.9 + bev * 0.8);
    }
  }

  /* Sobel, wrapping, so the relief tiles as cleanly as the colour. */
  const at = (x, y) => hi[(((y % size) + size) % size) * size + (((x % size) + size) % size)];
  const strength = 2.4;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const tl = at(px - 1, py - 1), tc = at(px, py - 1), tr = at(px + 1, py - 1);
      const ml = at(px - 1, py), mr = at(px + 1, py);
      const bl = at(px - 1, py + 1), bc = at(px, py + 1), br = at(px + 1, py + 1);
      const dx = (tr + 2 * mr + br) - (tl + 2 * ml + bl);
      const dy = (bl + 2 * bc + br) - (tl + 2 * tc + tr);
      let nx = -dx * strength, ny = -dy * strength, nz = 1;
      const len = Math.hypot(nx, ny, nz);
      nx /= len; ny /= len; nz /= len;
      const o = offset + (py * size + px) * 4;
      normal[o] = (nx * 0.5 + 0.5) * 255;
      normal[o + 1] = (ny * 0.5 + 0.5) * 255;
      normal[o + 2] = (nz * 0.5 + 0.5) * 255;
      normal[o + 3] = hi[py * size + px] * 255;

      mer[o] = tile.metal * 255;
      mer[o + 1] = tile.emit * 255;
      mer[o + 2] = tile.rough * 255;
      mer[o + 3] = tile.sss * 255;
    }
  }
}

/* ------------------------------------------------------------------ *
 * Baking
 * ------------------------------------------------------------------ */

/*
 * A generator, so the caller can hand a frame back to the browser between
 * textures. Baking a hundred and fifty materials is a few hundred milliseconds
 * of solid arithmetic, and done in one go it is indistinguishable from a hang.
 */
export function* bakeAtlasStep(size = TEX_SIZE) {
  const layers = TEXTURE_KEYS.length;
  const bytes = size * size * 4;
  const albedo = new Uint8Array(layers * bytes);
  const normal = new Uint8Array(layers * bytes);
  const mer = new Uint8Array(layers * bytes);
  const tile = new Tile();

  for (let i = 0; i < layers; i++) {
    const key = TEXTURE_KEYS[i];
    tile.fill(0.5, 0.5, 0.5);
    tile.metal = 0; tile.rough = 0.92; tile.emit = 0; tile.sss = 0;
    tile.grain = 0.06; tile.bevel = 0;
    if (isSkinKey(key)) {
      bakeSkin(key, size, albedo, normal, mer, i * bytes);
    } else {
      const recipe = RECIPES[key] || MISSING;
      recipe(tile);
      upscale(tile, size, albedo, normal, mer, i * bytes);
    }
    yield { done: false, progress: (i + 1) / layers, key, index: i, total: layers };
  }
  return { albedo, normal, mer, layers, keys: TEXTURE_KEYS, size };
}

export function bakeAtlas(size = TEX_SIZE) {
  const it = bakeAtlasStep(size);
  let r = it.next();
  while (!r.done) r = it.next();
  return r.value;
}

/* Which registry names have no recipe — used by the tests, so a missing
 * texture is a failing assertion rather than a magenta square nobody notices. */
export function missingRecipes() {
  return TEXTURE_KEYS.filter((k) => !RECIPES[k] && !isSkinKey(k));
}
