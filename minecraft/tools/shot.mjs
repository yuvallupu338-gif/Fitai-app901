#!/usr/bin/env node
/*
 * shot.mjs — put the game on screen and take a picture of it.
 *
 * The renderer's own capture reports numbers; this reports what it looks like,
 * which for anything to do with light is the only test that means anything.
 * Every knob the look depends on is an argument, so one change can be compared
 * against the same frame before and after.
 *
 *   node minecraft/tools/shot.mjs --time 6000 --seed 1337 --out noon
 *   … --dist 6 --scale 0.75 --yaw 0.7 --pitch -0.1 --pos 12,80,-40
 *   … --off clouds,bloom   --mode creative   --width 900 --height 560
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

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i >= 0 ? process.argv[i + 1] : d; };
const num = (n, d) => Number(arg(n, d));
const OUT = resolve(ROOT, 'dist/shots/cubecraft');
mkdirSync(OUT, { recursive: true });

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const server = createServer(async (req, res) => {
  try {
    let url = decodeURIComponent(req.url.split('?')[0]);
    if (url.endsWith('/')) url += 'index.html';
    const p = resolve(ROOT, '.' + url);
    if (!p.startsWith(ROOT)) { res.writeHead(403).end(); return; }
    const body = await readFile(p);
    res.writeHead(200, { 'content-type': (MIME[extname(p)] || 'application/octet-stream') + '; charset=utf-8' });
    res.end(body);
  } catch { res.writeHead(404).end('not found'); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const browser = await chromium.launch({
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: num('width', 860), height: num('height', 520) } });
const errs = [];
page.on('pageerror', (e) => errs.push('PAGEERROR: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errs.push('CONSOLE: ' + m.text().slice(0, 400)); });

await page.goto(`http://127.0.0.1:${port}/minecraft/`, { waitUntil: 'load' });
await page.waitForFunction(() => !!window.cubecraft, null, { timeout: 20000 });

const off = (arg('off', '') || '').split(',').filter(Boolean);
await page.evaluate(([dist, scale, o]) => {
  const g = window.cubecraft;
  g.settings.viewDistance = dist;
  g.settings.renderScale = scale;
  for (const k of o) g.settings[k] = false;
}, [num('dist', 6), num('scale', 0.75), off]);
if (process.argv.includes('--shadows')) {
  await page.evaluate((n) => { window.cubecraft.settings.shadows = n; }, num('shadows', 2));
}

await page.evaluate(([seed, mode]) => window.cubecraft.newWorld(seed, mode),
  [num('seed', 1337), arg('mode', 'creative')]);
await page.waitForFunction(() => window.cubecraft.state === 'play', null, { timeout: 300000 });

await page.evaluate(([time, yaw, pitch, pos, o]) => {
  const g = window.cubecraft;
  g.setTime(time);
  g.player.yaw = yaw;
  g.player.pitch = pitch;
  if (pos) { const [x, y, z] = pos.split(',').map(Number); g.teleport(x, y, z); }
  g.renderer.setQuality(g.settings);
  for (const k of o) g.renderer.setQuality({ [k]: false });
  /* The advisory banner and the touch layer are not part of the picture. */
  const r = document.getElementById('rotate'); if (r) r.hidden = true;
  const t = document.getElementById('touch'); if (t) t.hidden = true;
}, [num('time', 6000), num('yaw', 0.7), num('pitch', -0.1), arg('pos', ''), off]);

/* Wait for real frames rather than wall clock: under software rendering this
 * runs at a few frames a second and a fixed sleep is a coin toss. */
const from = await page.evaluate(() => window.cubecraft.renderer.frames);
await page.waitForFunction((f) => window.cubecraft.renderer.frames >= f, from + 14, { timeout: 180000 });

const name = arg('out', 'shot');
await page.screenshot({ path: join(OUT, name + '.png'), timeout: 180000 });

await page.evaluate(() => window.cubecraft.renderer.requestCapture());
await page.waitForFunction(() => !!window.cubecraft.renderer.lastCapture, null, { timeout: 60000 });
const c = await page.evaluate(() => window.cubecraft.renderer.lastCapture);
const s = await page.evaluate(() => ({ ...window.cubecraft.renderer.stats }));
console.log(`${name}: lum ${c.lum.toFixed(3)} stdev ${c.stdev.toFixed(3)} black ${(c.black * 100).toFixed(1)}%`
  + ` | ${s.sections} sections ${s.tris} tris ${s.draws} draws ${s.ms.toFixed(1)}ms`);
if (errs.length) console.log('ERRORS: ' + errs.slice(0, 4).join(' | '));
await browser.close();
server.close();
