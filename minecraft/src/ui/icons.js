/*
 * icons.js — the little pictures in the slots.
 *
 * A hotbar slot has to show what is in it, and what is in it is usually a
 * block, which has no picture — it has six textures and a shape. Minecraft
 * draws blocks in the inventory as a small isometric cube, and that is what
 * this does: three faces of the atlas resampled through an inverse affine map
 * and shaded at three different brightnesses so the cube reads as lit.
 *
 * The resampling is done by hand, pixel by pixel, rather than with the canvas
 * transform, because the atlas is a plain Uint8Array of layers — there is no
 * ImageBitmap to draw. Doing it manually also means nearest-neighbour sampling
 * is guaranteed, and a smoothed 16-pixel texture on a 32-pixel icon looks
 * wrong immediately.
 *
 * Icons are cached by (item, size) and built on demand. Building all hundred
 * and eighty eagerly at three sizes is a visible hitch on the loading screen
 * for pictures most of which nobody will ever see.
 */

import { ITEMS, itemDef } from '../game/items.js';
import { blockDef } from '../world/blocks.js';
import { grassColor, foliageColor } from '../world/biomes.js';

/* The three visible faces of a cube seen from above and to one side. Each is a
 * parallelogram given as an origin plus two edge vectors, in icon space 0..1. */
const TOP = { o: [0.5, 0.0], u: [0.5, 0.25], v: [-0.5, 0.25], face: 2, shade: 1.0 };
const LEFT = { o: [0.0, 0.25], u: [0.5, 0.25], v: [0.0, 0.5], face: 5, shade: 0.72 };
const RIGHT = { o: [0.5, 0.5], u: [0.5, -0.25], v: [0.0, 0.5], face: 0, shade: 0.55 };

export function makeIconCache(atlas, texLayer, itemSprites) {
  const cache = new Map();

  function iconFor(itemId, px = 32) {
    const key = itemId * 1000 + px;
    let c = cache.get(key);
    if (c) return c;
    c = build(itemId, px);
    cache.set(key, c);
    return c;
  }

  function build(itemId, px) {
    const canvas = document.createElement('canvas');
    canvas.width = px;
    canvas.height = px;
    const ctx = canvas.getContext('2d');
    if (!ctx || !atlas) return canvas;
    const img = ctx.createImageData(px, px);
    const out = img.data;

    const def = itemDef(itemId);
    if (def.block) drawBlock(out, px, def.block);
    else drawSprite(out, px, def, itemSprites);

    ctx.putImageData(img, 0, 0);
    return canvas;
  }

  /* One texel of one atlas layer, nearest-sampled. The atlas stores v=0 first,
   * so the row index is flipped back here to draw the texture upright. */
  function sample(layer, u, v, o) {
    const S = atlas.size;
    let x = Math.floor(u * S);
    let y = Math.floor((1 - v) * S);
    x = x < 0 ? 0 : x >= S ? S - 1 : x;
    y = y < 0 ? 0 : y >= S ? S - 1 : y;
    const i = (layer * S * S + y * S + x) * 4;
    o[0] = atlas.albedo[i];
    o[1] = atlas.albedo[i + 1];
    o[2] = atlas.albedo[i + 2];
    o[3] = atlas.albedo[i + 3];
  }

  const px4 = [0, 0, 0, 0];

  function drawBlock(out, px, blockId) {
    const def = blockDef(blockId);

    /* A flower has no cube to draw; it is drawn flat, like an item. */
    if (def.render === 'cross' || def.render === 'torch') {
      const layer = texLayer(def.tex.side);
      const tint = tintOf(def);
      for (let y = 0; y < px; y++) {
        for (let x = 0; x < px; x++) {
          sample(layer, x / px, 1 - y / px, px4);
          const o = (y * px + x) * 4;
          out[o] = px4[0] * tint[0];
          out[o + 1] = px4[1] * tint[1];
          out[o + 2] = px4[2] * tint[2];
          out[o + 3] = px4[3];
        }
      }
      return;
    }

    const tint = tintOf(def);
    for (const f of [TOP, LEFT, RIGHT]) {
      const layer = texLayer(faceTex(def, f.face));
      /* Invert the 2x2 edge matrix once per face, then every pixel is two
       * multiplies to find its (u, v) on that face. */
      const a = f.u[0], b = f.v[0], c = f.u[1], d = f.v[1];
      const det = a * d - b * c;
      if (Math.abs(det) < 1e-9) continue;
      const ia = d / det, ib = -b / det, ic = -c / det, id = a / det;

      for (let y = 0; y < px; y++) {
        for (let x = 0; x < px; x++) {
          const sx = (x + 0.5) / px - f.o[0];
          const sy = (y + 0.5) / px - f.o[1];
          const u = ia * sx + ib * sy;
          const v = ic * sx + id * sy;
          if (u < 0 || u > 1 || v < 0 || v > 1) continue;
          sample(layer, u, f.face === 2 ? 1 - v : 1 - v, px4);
          if (px4[3] < 8) continue;
          const o = (y * px + x) * 4;
          out[o] = Math.min(255, px4[0] * tint[0] * f.shade);
          out[o + 1] = Math.min(255, px4[1] * tint[1] * f.shade);
          out[o + 2] = Math.min(255, px4[2] * tint[2] * f.shade);
          out[o + 3] = 255;
        }
      }
    }
  }

  /*
   * A non-block item. If the sprite bank has a picture for it, that is used;
   * otherwise the name is turned into a small deterministic glyph, which is a
   * poor icon but an honest one — it is stable, it is distinguishable, and it
   * is obviously a placeholder rather than a wrong picture.
   */
  function drawSprite(out, px, def, sprites) {
    const bank = sprites && sprites.index && sprites.index.get(def.icon.sprite || def.name);
    if (bank !== undefined) {
      const S = sprites.size;
      for (let y = 0; y < px; y++) {
        for (let x = 0; x < px; x++) {
          const sx = Math.min(S - 1, Math.floor((x / px) * S));
          const sy = Math.min(S - 1, Math.floor((y / px) * S));
          const i = (bank * S * S + sy * S + sx) * 4;
          const o = (y * px + x) * 4;
          out[o] = sprites.pixels[i];
          out[o + 1] = sprites.pixels[i + 1];
          out[o + 2] = sprites.pixels[i + 2];
          out[o + 3] = sprites.pixels[i + 3];
        }
      }
      return;
    }
    fallback(out, px, def);
  }

  function fallback(out, px, def) {
    /* A rounded lozenge in a colour derived from the name, with a highlight —
     * the same three-tone shading the real sprites use, so a missing icon
     * still sits comfortably in the row. */
    let h = 0;
    for (let i = 0; i < def.name.length; i++) h = (Math.imul(h, 31) + def.name.charCodeAt(i)) | 0;
    const hue = ((h >>> 8) % 360) / 360;
    const base = hsl(hue, 0.45, 0.55);
    const lo = hsl(hue, 0.45, 0.34);
    const hi = hsl(hue, 0.35, 0.74);
    const cx = px / 2, cy = px / 2, r = px * 0.31;
    for (let y = 0; y < px; y++) {
      for (let x = 0; x < px; x++) {
        const dx = (x + 0.5 - cx) / r, dy = (y + 0.5 - cy) / (r * 1.25);
        const d = Math.abs(dx) + Math.abs(dy);
        if (d > 1.05) continue;
        const o = (y * px + x) * 4;
        const c = d > 0.88 ? lo : (dx + dy < -0.35 ? hi : base);
        out[o] = c[0]; out[o + 1] = c[1]; out[o + 2] = c[2]; out[o + 3] = 255;
      }
    }
  }

  /* The inventory is not in a biome, so tinted blocks get the colour of the
   * one people picture when they think of the block: plains grass. */
  function tintOf(def) {
    if (def.tint === 'grass') { const c = grassColor(5); return [c[0] / 255, c[1] / 255, c[2] / 255]; }
    if (def.tint === 'foliage') { const c = foliageColor(7); return [c[0] / 255, c[1] / 255, c[2] / 255]; }
    if (def.tint === 'water') return [0.25, 0.46, 0.9];
    return [1, 1, 1];
  }

  function faceTex(def, f) {
    const t = def.tex;
    if (f === 2) return t.top;
    if (f === 3) return t.bottom;
    if (f === 5) return t.north || t.side;
    return t.east || t.side;
  }

  return {
    iconFor,
    clear() { cache.clear(); },
    /* Every item that can appear in the creative palette, in a sensible order:
     * blocks first, then materials, then tools. */
    catalogue() {
      const blocks = [], other = [];
      for (const it of ITEMS) {
        if (!it.id) continue;
        (it.block ? blocks : other).push(it.id);
      }
      return blocks.concat(other);
    },
  };
}

function hsl(h, s, l) {
  const f = (n) => {
    const k = (n + h * 12) % 12;
    const a = s * Math.min(l, 1 - l);
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [f(0), f(8), f(4)];
}
