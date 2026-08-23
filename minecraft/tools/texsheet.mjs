#!/usr/bin/env node
/* texsheet.mjs — a contact sheet of every baked texture, as a PNG.
 *
 * Procedural art is the one thing in this project that cannot be asserted
 * about. "Does cobblestone look like cobblestone" has no unit test; it has an
 * eye. So the bake gets dumped to a sheet that can actually be looked at.
 *
 *   node minecraft/tools/texsheet.mjs [albedo|normal|mer] [out.png]
 */
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const { bakeAtlas, TEXTURE_KEYS, TEX_SIZE } = await import(resolve(HERE, '../src/render/textures.js'));

const which = process.argv[2] || 'albedo';
const out = process.argv[3] || resolve(HERE, `../../dist/shots/cubecraft-${which}.png`);

const atlas = bakeAtlas(TEX_SIZE);
const src = atlas[which];
const S = TEX_SIZE;
const COLS = 14;
const ROWS = Math.ceil(TEXTURE_KEYS.length / COLS);
const PAD = 2;
const W = COLS * (S + PAD) + PAD;
const H = ROWS * (S + PAD) + PAD;

const px = new Uint8Array(W * H * 4);
/* A mid grey behind everything, so an alpha-cut texture is visibly cut. */
for (let i = 0; i < W * H; i++) { px[i * 4] = 40; px[i * 4 + 1] = 44; px[i * 4 + 2] = 52; px[i * 4 + 3] = 255; }

for (let k = 0; k < TEXTURE_KEYS.length; k++) {
  const cx = (k % COLS) * (S + PAD) + PAD;
  const cy = Math.floor(k / COLS) * (S + PAD) + PAD;
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      /* The atlas stores v=0 first; flip it back so the sheet reads upright. */
      const s = (k * S * S + (S - 1 - y) * S + x) * 4;
      const d = ((cy + y) * W + (cx + x)) * 4;
      const a = which === 'albedo' ? src[s + 3] / 255 : 1;
      px[d] = src[s] * a + px[d] * (1 - a);
      px[d + 1] = src[s + 1] * a + px[d + 1] * (1 - a);
      px[d + 2] = src[s + 2] * a + px[d + 2] * (1 - a);
      px[d + 3] = 255;
    }
  }
}

/* A minimal PNG writer: filter byte 0 per row, one IDAT, no interlacing. */
function crc32(buf) {
  let c, table = [];
  for (let n = 0; n < 256; n++) {
    c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  let crc = 0xffffffff;
  for (const b of buf) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
const raw = Buffer.alloc(H * (W * 4 + 1));
for (let y = 0; y < H; y++) {
  raw[y * (W * 4 + 1)] = 0;
  Buffer.from(px.buffer, y * W * 4, W * 4).copy(raw, y * (W * 4 + 1) + 1);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);
import { mkdirSync } from 'node:fs';
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, png);
console.log(`${which}: ${TEXTURE_KEYS.length} textures -> ${out} (${W}x${H}, ${(png.length / 1024).toFixed(0)} KB)`);
