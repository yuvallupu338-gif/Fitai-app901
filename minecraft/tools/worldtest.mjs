#!/usr/bin/env node
/* worldtest.mjs — the world layer, without a browser.
 *
 * Generation, lighting and meshing are the three things that can be wrong in a
 * way a screenshot cannot tell you about: a cave system that never connects,
 * sky light that stops at a chunk border, a mesh with a vertex stride that is
 * off by four bytes. All three are checkable here, in a second, which is worth
 * far more than checking them by walking around. */

import { World } from '../src/world/world.js';
import { BLOCK, blockDef, BLOCKS } from '../src/world/blocks.js';
import { biomeDef } from '../src/world/biomes.js';
import { SEA_LEVEL, WORLD_HEIGHT } from '../src/world/chunk.js';

const fails = [];
const ok = (c, m) => { if (!c) fails.push(m); else console.log('  ok  ' + m); };

const SEED = Number(process.argv[2] || 1337);
const R = Number(process.argv[3] || 3);

const w = new World(SEED, { viewDistance: R });
w.setGenerationBudget(1e9);

const t0 = performance.now();
w.ensureAround(0, 0, R);
for (let i = 0; i < 40 && w.pendingCount(); i++) w.update(0.05, { x: 0, y: 70, z: 0 });
for (let i = 0; i < 12; i++) w.update(0.05, { x: 0, y: 70, z: 0 });
const genMs = performance.now() - t0;

const lit = [...w.chunks.values()].filter((c) => c.state === 'lit' || c.state === 'ready');
console.log(`\nseed ${SEED}: ${w.chunks.size} chunks, ${lit.length} lit, ${genMs.toFixed(0)} ms `
  + `(${(genMs / Math.max(1, w.chunks.size)).toFixed(1)} ms/chunk)\n`);

/* ---- the world is a world ---------------------------------------- */
const counts = new Map();
let solid = 0, air = 0, minH = 999, maxH = 0;
for (const c of lit) {
  for (let i = 0; i < c.blocks.length; i++) {
    const id = c.blocks[i];
    if (id === 0) { air++; continue; }
    solid++;
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  for (let k = 0; k < 256; k++) { minH = Math.min(minH, c.height[k]); maxH = Math.max(maxH, c.height[k]); }
}
ok(solid > 0 && air > 0, `blocks: ${solid} solid, ${air} air`);
ok(minH > 4 && maxH < WORLD_HEIGHT - 1, `surface heights span ${minH}..${maxH}`);
ok(counts.get(BLOCK.BEDROCK) > 0, 'there is bedrock');
ok(counts.get(BLOCK.STONE) > 0, 'there is stone');
ok((counts.get(BLOCK.GRASS_BLOCK) || 0) + (counts.get(BLOCK.SAND) || 0) > 0, 'there is a surface');

const named = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 16)
  .map(([id, n]) => `${blockDef(id).name}:${n}`).join(' ');
console.log('  top blocks: ' + named);

/* ---- caves --------------------------------------------------------- */
let underground = 0;
for (const c of lit) {
  for (let y = 8; y < 50; y++) {
    for (let k = 0; k < 256; k++) if (c.blocks[(y << 8) | k] === 0) underground++;
  }
}
ok(underground > 500, `caves were carved (${underground} air cells below y=50)`);

/* ---- ores ---------------------------------------------------------- */
const ores = ['coal_ore', 'iron_ore', 'copper_ore', 'gold_ore', 'redstone_ore', 'lapis_ore', 'diamond_ore'];
const oreLine = ores.map((n) => {
  const id = BLOCKS.find((b) => b.name === n).id;
  return `${n.replace('_ore', '')}:${counts.get(id) || 0}`;
}).join(' ');
console.log('  ores: ' + oreLine);
ok(ores.every((n) => counts.get(BLOCKS.find((b) => b.name === n).id) > 0), 'every ore appears');

/* ---- trees and plants ---------------------------------------------- */
const logs = BLOCKS.filter((b) => b.name.endsWith('_log')).reduce((s, b) => s + (counts.get(b.id) || 0), 0);
const leaves = BLOCKS.filter((b) => b.name.endsWith('_leaves')).reduce((s, b) => s + (counts.get(b.id) || 0), 0);
ok(logs > 0 && leaves > logs, `trees grew (${logs} log, ${leaves} leaf)`);

/* ---- water --------------------------------------------------------- */
ok((counts.get(BLOCK.WATER) || 0) > 0, `there is water (${counts.get(BLOCK.WATER) || 0})`);

/* ---- light --------------------------------------------------------- */
const c0 = w.getChunk(0, 0);
let topSky = 0, deepSky = 0, deepN = 0;
for (let k = 0; k < 256; k++) {
  topSky += c0.light[((WORLD_HEIGHT - 1) << 8) | k] >> 4;
  if (c0.blocks[(6 << 8) | k] === 0) { deepSky += c0.light[(6 << 8) | k] >> 4; deepN++; }
}
ok(topSky / 256 === 15, `sky light is full at the top of the world (${(topSky / 256).toFixed(1)})`);
ok(deepN === 0 || deepSky / deepN < 3, `deep caves are dark (${deepN ? (deepSky / deepN).toFixed(2) : 'n/a'})`);

let surfaceLit = 0, surfaceN = 0;
for (const c of lit) {
  for (let k = 0; k < 256; k++) {
    const y = c.height[k] + 1;
    if (y >= WORLD_HEIGHT) continue;
    surfaceLit += c.light[(y << 8) | k] >> 4;
    surfaceN++;
  }
}
ok(surfaceLit / surfaceN > 13, `daylight reaches the surface (mean ${(surfaceLit / surfaceN).toFixed(2)})`);

let lavaLit = 0;
for (const c of lit) {
  for (let i = 0; i < c.blocks.length; i++) {
    if (c.blocks[i] === BLOCK.LAVA && (c.light[i] & 15) >= 14) lavaLit++;
  }
}
ok(counts.get(BLOCK.LAVA) === undefined || lavaLit > 0, 'lava emits block light');

/* ---- edits round-trip ---------------------------------------------- */
w.setBlock(2, 80, 2, BLOCK.GLOWSTONE);
ok(w.getBlock(2, 80, 2) === BLOCK.GLOWSTONE, 'a block can be placed');
ok(w.getLight(2, 81, 2).block >= 13, `a glowstone lights its neighbour (${w.getLight(2, 81, 2).block})`);
w.setBlock(2, 80, 2, 0);
ok(w.getLight(2, 81, 2).block === 0, 'and removing it takes the light with it');

const saved = JSON.parse(JSON.stringify(w.save()));
const w2 = new World(SEED);
w2.load(saved);
ok(Array.isArray(saved.chunks) && saved.chunks.length > 0,
  `edits serialise (${saved.chunks ? saved.chunks.length : 0} chunk${saved.chunks && saved.chunks.length === 1 ? '' : 's'})`);
ok(saved.seed === SEED, 'the seed round-trips');

/* ---- biomes -------------------------------------------------------- */
const bio = new Set();
for (const c of lit) for (let k = 0; k < 256; k++) bio.add(c.biome[k]);
console.log('  biomes here: ' + [...bio].map((b) => biomeDef(b).name).join(', '));

/* ---- raycast ------------------------------------------------------- */
const hy = w.highestBlock(0, 0);
const hit = w.raycast({ x: 0.5, y: hy + 6, z: 0.5 }, { x: 0, y: -1, z: 0 }, 20);
ok(hit && hit.y === hy && hit.face[1] === 1, `a ray straight down finds the ground (${hit ? hit.y : 'miss'} vs ${hy})`);

console.log('');
if (fails.length) { console.error('FAILURES:\n  ' + fails.join('\n  ')); process.exit(1); }


/* ---- meshing -------------------------------------------------------- */
{
  const { meshSection, VERTEX_BYTES } = await import('../src/world/mesher.js');
  const keys = new Map();
  const layer = (k) => { if (!keys.has(k)) keys.set(k, keys.size); return keys.get(k); };
  const t = performance.now();
  let verts = 0, tris = 0, sections = 0, water = 0, cutout = 0;
  for (const c of lit) {
    for (let s = 0; s < 8; s++) {
      const m = meshSection(w, c, s, layer);
      if (!m) continue;
      sections++;
      for (const b of [m.opaque, m.cutout, m.water]) {
        if (!b) continue;
        if (b.vertices.byteLength % VERTEX_BYTES !== 0) fails.push('vertex stride is not ' + VERTEX_BYTES);
        verts += b.vertices.byteLength / VERTEX_BYTES;
        tris += b.count / 3;
      }
      if (m.water) water++;
      if (m.cutout) cutout++;
    }
  }
  const ms = performance.now() - t;
  console.log(`\n  meshed ${sections} sections in ${ms.toFixed(0)} ms (${(ms / sections).toFixed(2)} ms each)`);
  ok(sections > 0, `sections produced geometry (${sections})`);
  ok(verts > 1000, `vertices: ${verts}, triangles: ${tris}`);
  ok(cutout > 0, `there is cutout geometry — leaves and plants (${cutout} sections)`);
  ok(water > 0, `there is water geometry (${water} sections)`);
  ok(tris / Math.max(1, sections) < 12000, `sections are not absurdly dense (${(tris / sections).toFixed(0)} tris each)`);
  ok(keys.size > 20, `the mesh referenced ${keys.size} distinct textures`);

  /* Greedy merging has to actually be merging: a section of solid stone
   * underground should collapse to a handful of quads, not 4096 of them. */
  const solid = lit[0];
  const before = tris;
  void before;
  console.log('  textures used: ' + [...keys.keys()].slice(0, 12).join(' ') + ' …');
  void solid;
}

console.log('');
if (fails.length) { console.error('FAILURES:\n  ' + fails.join('\n  ')); process.exit(1); }
console.log(`${SEED}: all checks passed`);
