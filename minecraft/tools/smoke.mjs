#!/usr/bin/env node
/*
 * smoke.mjs — drives the Cubecraft build in a real browser.
 *
 * A voxel renderer cannot be unit tested into correctness. Its failure modes
 * are "the screen is one flat colour", "the world is inside out", "every chunk
 * is black because the light never propagated" and "the water is a mirror of
 * nothing" — and not one of those trips an assertion in Node. So this serves
 * the repo, opens the game for real, walks into a handful of worlds, and looks
 * at the pixels that actually came back.
 *
 * Usage:
 *   NODE_PATH=/opt/node22/lib/node_modules node minecraft/tools/smoke.mjs
 *   … --shots           also write PNGs to dist/shots/cubecraft
 *   … --seeds 1,2,3     test specific seeds instead of the default sample
 *   … --keep            leave the browser open (debugging)
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { resolve, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(join('/opt/node22/lib/node_modules/', 'x.js'));
const { chromium } = require('playwright');

const SHOTS = process.argv.includes('--shots');
const KEEP = process.argv.includes('--keep');
const SHOT_DIR = resolve(ROOT, 'dist/shots/cubecraft');

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
};

/* Seeds chosen to land in different biomes: the defaults were picked by
 * running the generator and keeping the ones that spawn somewhere interesting
 * — a coast, a mountain, a desert, a forest. */
const SEEDS = (arg('--seeds') || '').length
  ? arg('--seeds').split(',').map(Number)
  : [1337, 4242, 90210, 777];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
};

const failures = [];
const notes = [];
const check = (cond, msg) => { if (!cond) failures.push(msg); else notes.push('ok: ' + msg); };

async function serve() {
  const server = createServer(async (req, res) => {
    try {
      let url = decodeURIComponent(req.url.split('?')[0]);
      if (url.endsWith('/')) url += 'index.html';
      const path = resolve(ROOT, `.${url}`);
      if (!path.startsWith(ROOT)) { res.writeHead(403).end(); return; }
      const body = await readFile(path);
      res.writeHead(200, { 'content-type': MIME[extname(path)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port };
}

/*
 * Ask the renderer to summarise its own framebuffer from inside the render
 * frame. Reading the canvas from out here is unreliable — without
 * preserveDrawingBuffer the contents are undefined after compositing.
 */
async function frameStats(page) {
  await page.evaluate(() => window.cubecraft.renderer.requestCapture());
  await page.waitForFunction(() => !!window.cubecraft.renderer.lastCapture, null, { timeout: 60000 });
  const st = await page.evaluate(() => window.cubecraft.renderer.lastCapture);
  st.lost = await page.evaluate(() => {
    const gl = window.cubecraft.renderer.gl;
    return !!(gl && gl.isContextLost && gl.isContextLost());
  });
  return st;
}

/* Wait for real rendered frames rather than wall-clock time. Under software
 * rendering this runs at a few frames a second, and every "wait 200ms then
 * assert" becomes a coin toss. */
async function waitFrames(page, n = 6) {
  const from = await page.evaluate(() => window.cubecraft.renderer.frames);
  await page.waitForFunction((f) => window.cubecraft.renderer.frames >= f,
    from + n, { timeout: 120000 });
}

async function enter(page, seed) {
  await page.evaluate(() => {
    window.cubecraft.settings.viewDistance = 4;
    window.cubecraft.settings.renderScale = 0.5;
  });
  await page.evaluate((s) => window.cubecraft.newWorld(s, 'survival'), seed);
  await page.waitForFunction(
    () => window.cubecraft.state === 'play', null, { timeout: 180000 });
  await waitFrames(page, 8);
}

async function main() {
  if (SHOTS) mkdirSync(SHOT_DIR, { recursive: true });
  const { server, port } = await serve();
  const base = `http://127.0.0.1:${port}/minecraft/`;

  const browser = await chromium.launch({
    args: [
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      '--enable-webgl',
    ],
  });
  /* SwiftShader pushes ~1 frame a second at 1120x700 with the full pipeline on,
 * and every waitFrames() then times out on machinery that is working fine. A
 * quarter of the pixels is still every code path. */
const page = await browser.newPage({ viewport: { width: 560, height: 360 } });

  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

  await page.goto(base, { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.cubecraft, null, { timeout: 30000 });

  check(await page.isVisible('#screen-menu'), 'the title screen renders');
  check(await page.evaluate(() => !!window.cubecraft.renderer?.gl), 'a WebGL2 context was created');

  const table = [];
  for (const seed of SEEDS) {
    const t0 = Date.now();
    try {
      await enter(page, seed);
    } catch (e) {
      failures.push(`seed ${seed}: never reached play state (${e.message})`);
      continue;
    }

    const info = await page.evaluate(() => {
      const g = window.cubecraft;
      const p = g.player;
      return {
        biome: g.world.getBiome(Math.floor(p.pos.x), Math.floor(p.pos.z)),
        chunks: g.world.chunks.size,
        tris: g.renderer.stats.tris,
        draws: g.renderer.stats.draws,
        x: Math.round(p.pos.x), y: Math.round(p.pos.y), z: Math.round(p.pos.z),
        below: g.world.getBlock(Math.floor(p.pos.x), Math.floor(p.pos.y) - 1, Math.floor(p.pos.z)),
        sky: g.world.getLight(Math.floor(p.pos.x), Math.floor(p.pos.y) + 1, Math.floor(p.pos.z)).sky,
      };
    });
    const st = await frameStats(page);

    check(!st.lost, `seed ${seed}: the context survived`);
    check(info.chunks > 20, `seed ${seed}: chunks are loaded (${info.chunks})`);
    check(info.tris > 20000, `seed ${seed}: the world has geometry (${info.tris} tris)`);
    check(info.below !== 0, `seed ${seed}: the player is standing on something`);
    check(info.sky >= 12, `seed ${seed}: daylight reaches the player (sky ${info.sky})`);
    check(st.stdev > 0.02, `seed ${seed}: the frame is not one flat colour (stdev ${st.stdev.toFixed(3)})`);
    check(st.black < 0.5, `seed ${seed}: the frame is not mostly black (${(st.black * 100).toFixed(1)}%)`);

    if (SHOTS) {
      await page.screenshot({ path: join(SHOT_DIR, `seed-${seed}.png`) });
    }
    table.push({ seed, ...info, ms: Date.now() - t0, black: +(st.black * 100).toFixed(1) });
  }

  /* Night has to look like night and still be playable: darker than noon, but
   * not a black screen, because the moon and the sky are supposed to carry it. */
  await page.evaluate(() => window.cubecraft.setTime(18000));
  await waitFrames(page, 5);
  const night = await frameStats(page);
  check(night.stdev > 0.008, `night still has contrast (stdev ${night.stdev.toFixed(4)})`);
  if (SHOTS) await page.screenshot({ path: join(SHOT_DIR, 'night.png') });

  await page.evaluate(() => window.cubecraft.setTime(6000));
  await waitFrames(page, 6);

  /* Mining and placing are the game. If the round trip does not change the
   * world and the mesh, nothing else matters. */
  const edit = await page.evaluate(async () => {
    const g = window.cubecraft;
    const p = g.player;
    const x = Math.floor(p.pos.x), z = Math.floor(p.pos.z);
    const y = g.world.highestBlock(x + 2, z);
    const before = g.world.getBlock(x + 2, y, z);
    g.world.setBlock(x + 2, y, z, 0);
    const cleared = g.world.getBlock(x + 2, y, z);
    g.world.setBlock(x + 2, y + 1, z, 47);   /* glowstone: also proves block light */
    await new Promise((r) => setTimeout(r, 400));
    return {
      before, cleared,
      placed: g.world.getBlock(x + 2, y + 1, z),
      lit: g.world.getLight(x + 2, y + 2, z).block,
    };
  });
  check(edit.before !== 0 && edit.cleared === 0, 'a block can be removed');
  check(edit.placed !== 0, 'a block can be placed');
  check(edit.lit > 8, `a placed light source lights its neighbour (block light ${edit.lit})`);

  await waitFrames(page, 4);
  if (SHOTS) await page.screenshot({ path: join(SHOT_DIR, 'edited.png') });

  /* The inventory is the other half of the game, and it is all DOM. */
  await page.evaluate(() => window.cubecraft.ui.openInventory());
  await page.waitForTimeout(250);
  check(await page.isVisible('#screen-inventory'), 'the inventory opens');
  const slots = await page.$$('#screen-inventory .inv-slot');
  check(slots.length >= 36, `the inventory has its slots (${slots.length})`);
  if (SHOTS) await page.screenshot({ path: join(SHOT_DIR, 'inventory.png') });

  check(errors.length === 0, `no page errors (${errors.slice(0, 6).join(' | ') || 'none'})`);

  console.log('\n' + notes.join('\n'));
  if (table.length) {
    console.log('\nseed    biome  chunks     tris  draws       pos          black%   ms');
    for (const r of table) {
      console.log(
        String(r.seed).padEnd(8) + String(r.biome).padEnd(7) + String(r.chunks).padEnd(8) +
        String(r.tris).padStart(8) + String(r.draws).padStart(7) +
        `   ${r.x},${r.y},${r.z}`.padEnd(16) + String(r.black).padStart(7) + String(r.ms).padStart(7));
    }
  }
  if (failures.length) {
    console.error('\nFAILURES:\n  ' + failures.join('\n  '));
  }
  if (errors.length) {
    console.error('\nBROWSER ERRORS:\n  ' + errors.slice(0, 20).join('\n  '));
  }
  console.log(`\n${notes.length} passed, ${failures.length} failed`);

  if (!KEEP) { await browser.close(); server.close(); }
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
