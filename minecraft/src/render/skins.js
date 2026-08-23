/*
 * skins.js — the mobs' texture, in Minecraft's own layout.
 *
 * A Minecraft mob skin is a 64x64 sheet with each cuboid unwrapped into a
 * cross: top and bottom along the upper strip, then right, front, left and
 * back in a row beneath. Every model in entitymesh.js maps its boxes with that
 * convention, which is what puts the creeper's face on the creeper's face
 * rather than on the back of its head.
 *
 * These are drawn at 64x64 — one pixel per skin texel, the original's own
 * resolution. That is a deliberate exception to the rest of the atlas, which
 * is baked at four times its logical size: a mob is seen at arm's length and
 * in motion, its silhouette does all the work, and its skin is the one place
 * where extra resolution would read as "not Minecraft" rather than as detail.
 *
 * The faces matter more than anything else here. A creeper is recognisable
 * from its face at fifty blocks in the dark, and getting the mouth one pixel
 * wrong is immediately visible to anyone who has played the game.
 */

import { hash2 } from '../core/rng.js';

export const SKIN_KEYS = [
  'skin_zombie', 'skin_skeleton', 'skin_creeper', 'skin_spider',
  'skin_pig', 'skin_cow', 'skin_sheep', 'skin_chicken', 'skin_item',
];

/* A tiny painter over a 64x64 RGBA buffer. */
class Skin {
  constructor(size) {
    this.n = 64;                 /* logical skin texels, always */
    this.px = new Float32Array(64 * 64 * 4);
    this.size = size;
  }
  set(x, y, r, g, b, a = 1) {
    if (x < 0 || y < 0 || x >= 64 || y >= 64) return;
    const i = (y * 64 + x) * 4;
    this.px[i] = r; this.px[i + 1] = g; this.px[i + 2] = b; this.px[i + 3] = a;
  }
  rect(x, y, w, h, c, jitter = 0.06, seed = 1) {
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        const n = jitter ? (hash2(x + i, y + j, seed) / 4294967296 - 0.5) * jitter : 0;
        this.set(x + i, y + j, clamp(c[0] / 255 + n), clamp(c[1] / 255 + n), clamp(c[2] / 255 + n), 1);
      }
    }
  }
  /* One cuboid's whole cross, filled with a base colour: top, bottom, and the
   * four sides. Details are painted over it afterwards. */
  box(u, v, w, h, d, top, side, bottom, seed) {
    this.rect(u + d, v, w, d, top, 0.05, seed);
    this.rect(u + d + w, v, w, d, bottom || side, 0.05, seed + 1);
    this.rect(u, v + d, d, h, side, 0.06, seed + 2);
    this.rect(u + d, v + d, w, h, side, 0.06, seed + 3);
    this.rect(u + d + w, v + d, d, h, side, 0.06, seed + 4);
    this.rect(u + d + w + d, v + d, w, h, side, 0.06, seed + 5);
  }
  /* Where a box's front face starts, which is where every face goes. */
  front(u, v, d) { return [u + d, v + d]; }
}

const clamp = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/* ------------------------------------------------------------------ *
 * The mobs
 * ------------------------------------------------------------------ */

const PAINT = {
  /* Head box at (0,0) 8x8x8; body (16,16) 8x12x4; arm/leg (40,16)/(0,16). */
  skin_zombie(s) {
    const skin = [79, 148, 74];
    const shirt = [64, 84, 140];
    const trousers = [70, 70, 110];
    s.box(0, 0, 8, 8, 8, [58, 110, 55], skin, [58, 110, 55], 11);
    s.box(16, 16, 8, 12, 4, shirt, shirt, trousers, 21);
    s.box(40, 16, 4, 12, 4, skin, skin, skin, 31);
    s.box(0, 16, 4, 12, 4, trousers, trousers, [52, 46, 40], 41);
    /* The face: two sunken black eyes and a flat mouth. */
    const [fx, fy] = s.front(0, 0, 8);
    for (const [x, y] of [[1, 2], [2, 2], [5, 2], [6, 2]]) s.set(fx + x, fy + y, 0.05, 0.06, 0.05, 1);
    for (const [x, y] of [[1, 3], [6, 3]]) s.set(fx + x, fy + y, 0.10, 0.14, 0.10, 1);
    for (let x = 2; x < 6; x++) s.set(fx + x, fy + 5, 0.16, 0.10, 0.10, 1);
    /* Torn shirt: a few darker patches. */
    const [bx, by] = s.front(16, 16, 4);
    for (let i = 0; i < 9; i++) {
      const x = hash2(i, 7, 3) % 8, y = hash2(i, 9, 3) % 12;
      s.set(bx + x, by + y, 0.20, 0.28, 0.44, 1);
    }
  },

  skin_skeleton(s) {
    const bone = [212, 212, 208];
    const dark = [170, 170, 164];
    s.box(0, 0, 8, 8, 8, bone, bone, bone, 12);
    s.box(16, 16, 8, 12, 4, bone, bone, bone, 22);
    s.box(40, 16, 2, 12, 2, dark, dark, dark, 32);
    s.box(0, 16, 2, 12, 2, dark, dark, dark, 42);
    const [fx, fy] = s.front(0, 0, 8);
    for (const [x, y] of [[1, 2], [2, 2], [5, 2], [6, 2], [1, 3], [2, 3], [5, 3], [6, 3]]) {
      s.set(fx + x, fy + y, 0.03, 0.03, 0.03, 1);
    }
    for (let x = 2; x < 6; x++) s.set(fx + x, fy + 6, 0.22, 0.22, 0.20, 1);
    for (let x = 2; x < 6; x += 2) s.set(fx + x, fy + 5, 0.28, 0.28, 0.26, 1);
    /* Ribs, so the torso is not a blank slab. */
    const [bx, by] = s.front(16, 16, 4);
    for (let y = 1; y < 10; y += 2) for (let x = 1; x < 7; x++) s.set(bx + x, by + y, 0.62, 0.62, 0.60, 1);
  },

  /* The one that has to be exactly right. */
  skin_creeper(s) {
    const green = [94, 158, 74];
    s.box(0, 0, 8, 8, 8, green, green, green, 13);
    s.box(16, 16, 8, 12, 4, green, green, green, 23);
    s.box(0, 16, 4, 6, 4, green, green, green, 33);
    /* The mottling: darker blotches over everything, which is what stops the
     * creeper being a plain green block with a face. */
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        const i = (y * 64 + x) * 4;
        if (s.px[i + 3] === 0) continue;
        const n = (hash2(x >> 1, y >> 1, 77) / 4294967296) + (hash2(x, y, 78) / 4294967296) * 0.5;
        const f = n > 1.05 ? 0.72 : n < 0.45 ? 1.16 : 1;
        s.px[i] *= f; s.px[i + 1] *= f; s.px[i + 2] *= f;
      }
    }
    /* The face. Two square eyes, and the mouth: a wide bar with two fangs
     * hanging under its outer thirds. */
    const [fx, fy] = s.front(0, 0, 8);
    const black = (x, y) => s.set(fx + x, fy + y, 0.02, 0.02, 0.02, 1);
    for (let y = 2; y < 4; y++) for (let x = 1; x < 3; x++) black(x, y);
    for (let y = 2; y < 4; y++) for (let x = 5; x < 7; x++) black(x, y);
    for (let x = 2; x < 6; x++) { black(x, 4); black(x, 5); }
    black(2, 6); black(5, 6);
  },

  skin_spider(s) {
    const body = [58, 44, 38];
    s.box(32, 4, 8, 8, 8, body, body, body, 14);
    s.box(0, 0, 6, 6, 6, [44, 32, 28], [44, 32, 28], [44, 32, 28], 24);
    s.box(0, 12, 10, 8, 12, body, body, body, 34);
    s.box(18, 0, 14, 2, 2, [40, 30, 26], [40, 30, 26], [40, 30, 26], 44);
    /* Eight red eyes in two rows, which is the whole silhouette at range. */
    const [fx, fy] = s.front(32, 4, 8);
    for (const [x, y] of [[1, 2], [2, 2], [5, 2], [6, 2], [2, 4], [3, 4], [4, 4], [5, 4]]) {
      s.set(fx + x, fy + y, 0.85, 0.10, 0.08, 1);
    }
  },

  skin_pig(s) {
    const pink = [238, 145, 145];
    const snout = [224, 122, 122];
    s.box(0, 0, 8, 8, 8, pink, pink, pink, 15);
    s.box(28, 8, 10, 8, 16, pink, pink, pink, 25);
    s.box(0, 16, 4, 6, 4, [206, 112, 112], [206, 112, 112], [206, 112, 112], 35);
    const [fx, fy] = s.front(0, 0, 8);
    for (let y = 3; y < 7; y++) for (let x = 2; x < 6; x++) s.set(fx + x, fy + y, snout[0] / 255, snout[1] / 255, snout[2] / 255, 1);
    s.set(fx + 3, fy + 4, 0.42, 0.20, 0.22, 1);
    s.set(fx + 4, fy + 4, 0.42, 0.20, 0.22, 1);
    for (const x of [1, 6]) { s.set(fx + x, fy + 1, 0.04, 0.04, 0.05, 1); s.set(fx + x, fy + 2, 0.95, 0.95, 0.95, 1); }
  },

  skin_cow(s) {
    const white = [232, 232, 228];
    const black = [30, 26, 24];
    s.box(0, 0, 8, 8, 6, black, black, black, 16);
    s.box(18, 4, 12, 10, 18, white, white, white, 26);
    s.box(0, 16, 4, 12, 4, black, black, black, 36);
    /* The patches. Big irregular blobs, not noise — a cow is two colours. */
    const [bx, by] = s.front(18, 4, 18);
    for (let i = 0; i < 5; i++) {
      const cx = 1 + (hash2(i, 1, 55) % 10), cy = 1 + (hash2(i, 2, 55) % 8);
      const r = 1.5 + (hash2(i, 3, 55) % 3);
      for (let y = -3; y <= 3; y++) {
        for (let x = -3; x <= 3; x++) {
          if (x * x + y * y > r * r) continue;
          s.set(bx + cx + x, by + cy + y, black[0] / 255, black[1] / 255, black[2] / 255, 1);
        }
      }
    }
    const [fx, fy] = s.front(0, 0, 6);
    for (let y = 4; y < 7; y++) for (let x = 2; x < 6; x++) s.set(fx + x, fy + y, 0.85, 0.70, 0.70, 1);
    for (const x of [1, 6]) { s.set(fx + x, fy + 2, 0.95, 0.95, 0.95, 1); s.set(fx + x, fy + 3, 0.05, 0.05, 0.05, 1); }
    /* Horns. */
    for (const x of [0, 7]) { s.set(fx + x, fy + 0, 0.78, 0.74, 0.62, 1); }
  },

  skin_sheep(s) {
    const wool = [232, 232, 228];
    const face = [216, 176, 158];
    s.box(0, 0, 6, 6, 6, face, face, face, 17);
    s.box(18, 4, 10, 10, 16, wool, wool, wool, 27);
    s.box(0, 16, 4, 10, 4, wool, wool, wool, 37);
    /* Fleece: soft clumps rather than flat white. */
    const [bx, by] = s.front(18, 4, 16);
    for (let y = 0; y < 10; y++) {
      for (let x = 0; x < 10; x++) {
        const n = hash2(x, y, 91) / 4294967296;
        if (n > 0.62) s.set(bx + x, by + y, 0.84, 0.84, 0.82, 1);
        else if (n < 0.2) s.set(bx + x, by + y, 0.97, 0.97, 0.96, 1);
      }
    }
    const [fx, fy] = s.front(0, 0, 6);
    for (const x of [1, 4]) { s.set(fx + x, fy + 2, 0.05, 0.05, 0.05, 1); }
    for (let x = 1; x < 5; x++) s.set(fx + x, fy + 4, 0.62, 0.46, 0.42, 1);
  },

  skin_chicken(s) {
    const white = [232, 232, 232];
    const beak = [242, 176, 46];
    s.box(0, 0, 4, 6, 3, white, white, white, 18);
    s.box(0, 9, 6, 8, 6, white, white, white, 28);
    s.box(24, 13, 1, 5, 6, [212, 212, 212], [212, 212, 212], [212, 212, 212], 38);
    s.box(26, 0, 3, 4, 3, beak, beak, beak, 48);
    const [fx, fy] = s.front(0, 0, 3);
    for (const x of [0, 3]) s.set(fx + x, fy + 1, 0.05, 0.05, 0.05, 1);
    for (let x = 1; x < 3; x++) s.set(fx + x, fy + 3, beak[0] / 255, beak[1] / 255, beak[2] / 255, 1);
    /* The comb and wattle, in red. */
    for (let x = 1; x < 3; x++) s.set(fx + x, fy + 0, 0.78, 0.16, 0.14, 1);
    s.set(fx + 1, fy + 4, 0.78, 0.16, 0.14, 1);
  },

  /* A dropped item's cube uses its own block texture, so this layer only has
   * to exist for the model builder to point at something. */
  skin_item(s) {
    s.rect(0, 0, 64, 64, [200, 200, 200], 0.04, 5);
  },
};

/* ------------------------------------------------------------------ *
 * Baking
 * ------------------------------------------------------------------ */

/*
 * Draw one skin into an atlas layer. The three maps are filled together: skins
 * are matte and non-metallic across the board, so the normal is flat and the
 * MER is a constant — a mob does not need relief, it needs a silhouette.
 */
export function bakeSkin(key, size, albedo, normal, mer, offset) {
  const s = new Skin(size);
  const paint = PAINT[key];
  if (paint) paint(s);

  for (let y = 0; y < size; y++) {
    const sy = Math.floor((y / size) * 64);
    for (let x = 0; x < size; x++) {
      const sx = Math.floor((x / size) * 64);
      const i = (sy * 64 + sx) * 4;
      const o = offset + (y * size + x) * 4;
      albedo[o] = s.px[i] * 255;
      albedo[o + 1] = s.px[i + 1] * 255;
      albedo[o + 2] = s.px[i + 2] * 255;
      albedo[o + 3] = s.px[i + 3] * 255;
      normal[o] = 128; normal[o + 1] = 128; normal[o + 2] = 255; normal[o + 3] = 128;
      mer[o] = 0; mer[o + 1] = 0; mer[o + 2] = 235; mer[o + 3] = 0;
    }
  }
}

export function isSkinKey(key) { return key.startsWith('skin_'); }
