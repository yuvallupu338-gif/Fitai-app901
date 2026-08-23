/*
 * main.js — the loop, and the wiring between the six things that make a game.
 *
 * Everything under src/ is deliberately unaware of everything else: the world
 * does not know it is being drawn, the renderer does not know what a player
 * is, and the UI does not know what a chunk is. This file is where those
 * pieces are introduced to each other, and it is the only file allowed to know
 * about all of them at once.
 *
 * The loop is split in two on purpose. Simulation runs at a fixed 20 ticks a
 * second — Minecraft's own rate, and the reason its physics constants transfer
 * — while rendering and the camera run as fast as the display will take them.
 * A variable-rate simulation would make jump heights depend on frame rate, and
 * a fixed-rate camera would make a 144Hz monitor feel like a 20Hz one.
 *
 * Between the two sits the mesher pump, which is the whole reason this game
 * can stream an endless world without stuttering: chunk generation, lighting
 * and meshing all run on a millisecond budget per frame and simply pick up
 * where they left off next time.
 */

import { loadSettings, saveSettings, listWorlds, loadWorld, saveWorld } from './core/store.js';
import { Renderer } from './render/renderer.js';
import { texLayer } from './render/textures.js';
import { ParticleSystem } from './render/particles.js';
import { World } from './world/world.js';
import { meshSection } from './world/mesher.js';
import { SEA_LEVEL, SECTIONS } from './world/chunk.js';
import { findSpawn } from './world/generator.js';
import { Player } from './game/player.js';
import { Input } from './game/input.js';
import { Interaction } from './game/interact.js';
import { GameAudio } from './game/audio.js';
import { makeEnv, advance } from './game/time.js';
import { updateMobs, spawnCycle } from './game/mobs.js';
import { HUD } from './ui/hud.js';
import { Screens } from './ui/screens.js';
import { makeIconCache } from './ui/icons.js';

const TICK_MS = 50;              /* 20 ticks per second */
const MAX_CATCHUP = 5;           /* never simulate more than a quarter second at once */
const MESH_BUDGET_MS = 6;
const GEN_BUDGET_MS = 5;
const AUTOSAVE_MS = 30000;

const canvas = document.getElementById('view');
const uiRoot = document.getElementById('ui');

const game = {
  state: 'menu',
  settings: loadSettings(),
  renderer: null,
  world: null,
  player: null,
  env: makeEnv(),
  input: null,
  audio: null,
  particles: new ParticleSystem(4000),
  interaction: null,
  mobs: [],
  hud: null,
  screens: null,
  icons: null,
  ui: null,
  hit: null,
  worldId: null,
  worldName: '',
  stats: { fps: 0, frameMs: 0, meshed: 0, pending: 0 },
};

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */

async function boot() {
  try {
    game.renderer = new Renderer(canvas, game.settings);
  } catch (err) {
    fatal(err);
    return;
  }

  game.input = new Input(canvas, game.settings);
  game.audio = new GameAudio();
  game.audio.setMuted(!!game.settings.mute);
  game.audio.resumeOnGesture(document.body);

  game.screens = new Screens(uiRoot, {
    onStart: startWorld,
    onLoad: loadExisting,
    onResume: resume,
    onQuit: quitToMenu,
    onSettings: applySettings,
    onRespawn: respawn,
    onCloseInventory: () => { if (game.state === 'inventory') resume(); },
  });

  game.hud = new HUD(uiRoot, null, game.settings);
  game.ui = {
    openInventory: (kind, extra) => openInventory(kind, extra),
    toast: (t, ms) => game.hud.toast(t, ms),
    screens: game.screens,
  };

  window.addEventListener('resize', onResize, { passive: true });
  window.addEventListener('beforeunload', () => { if (game.world) persist(); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && game.state === 'play') pause();
  });

  onResize();
  game.screens.show('menu');
  game.screens.setContinue(listWorlds()[0] || null);
  requestAnimationFrame(frame);
}

function fatal(err) {
  console.error(err);
  const el = document.getElementById('screen-menu');
  const sub = el && el.querySelector('.sub');
  if (sub) {
    sub.textContent = /webgl/i.test(String(err && err.message))
      ? 'הדפדפן הזה לא מספק WebGL2, והמשחק לא יכול לרוץ בלעדיו.'
      : 'משהו נשבר בהפעלה: ' + (err && err.message ? err.message : err);
  }
}

function onResize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const scale = game.settings.renderScale || 1;
  canvas.width = Math.max(2, Math.round(window.innerWidth * dpr * scale));
  canvas.height = Math.max(2, Math.round(window.innerHeight * dpr * scale));
  if (game.renderer) game.renderer.resize();
}

/* ------------------------------------------------------------------ *
 * Starting and stopping a world
 * ------------------------------------------------------------------ */

async function startWorld(opts) {
  const seed = typeof opts.seed === 'number' ? opts.seed : hashSeed(String(opts.seed || ''));
  game.worldId = opts.id || ('w' + Date.now().toString(36));
  game.worldName = opts.name || 'עולם חדש';
  await enterWorld(seed, opts.mode || 'survival', null);
}

async function loadExisting(id) {
  const data = loadWorld(id);
  if (!data) return;
  game.worldId = id;
  game.worldName = data.name || 'עולם';
  await enterWorld(data.seed, data.mode || 'survival', data);
}

async function enterWorld(seed, mode, saved) {
  setState('loading');
  game.screens.show('loading');
  const bar = document.querySelector('#load-bar i');
  const note = document.getElementById('load-note');
  const setProgress = (p, text) => {
    if (bar) bar.style.width = Math.round(p * 100) + '%';
    if (note && text) note.textContent = text;
  };

  setProgress(0.02, 'אופה טקסטורות…');
  await game.renderer.setAtlas((p, key) => setProgress(0.02 + p * 0.38, 'אופה טקסטורות · ' + key));

  if (!game.icons) {
    game.icons = makeIconCache(game.renderer.atlas, game.renderer.itemSprites);
    game.hud.setIcons(game.icons);
    game.screens.setIcons(game.icons);
  }

  setProgress(0.42, 'יוצר שטח…');
  game.world = new World(seed, { viewDistance: game.settings.viewDistance });
  if (saved && saved.world) game.world.load(saved.world);

  const spawn = saved && saved.player
    ? { x: saved.player.pos.x, y: saved.player.pos.y, z: saved.player.pos.z }
    : findSpawn(seed);

  game.player = new Player(spawn, mode);
  if (saved && saved.player) game.player.fromJSON(saved.player);
  game.env = makeEnv({ time: saved && saved.time != null ? saved.time : 1000 });
  game.mobs.length = 0;
  game.particles.clear();
  game.interaction = new Interaction(game.world, game.player, game.audio, game.particles);
  game.interaction.onPickup = (name) => game.hud.toast(name, 1400);

  /* Generate and mesh the ring around spawn before the fade lifts. Dropping
   * the player into a world that is still a grey void is the one loading
   * failure people actually notice. */
  const radius = Math.min(6, game.settings.viewDistance);
  const cx = Math.floor(spawn.x / 16), cz = Math.floor(spawn.z / 16);
  game.world.setGenerationBudget(24);
  for (let guard = 0; guard < 900; guard++) {
    game.world.ensureAround(cx, cz, radius);
    game.world.update(0.05, spawn);
    const pending = game.world.pendingCount();
    setProgress(0.42 + 0.4 * (1 - Math.min(1, pending / ((radius * 2 + 1) ** 2))), 'יוצר שטח…');
    if (pending === 0) break;
    await nextFrame();
  }

  setProgress(0.84, 'בונה תצוגה…');
  for (let guard = 0; guard < 400; guard++) {
    const left = pumpMeshing(24);
    setProgress(0.84 + 0.16 * (1 - Math.min(1, left / 400)), 'בונה תצוגה…');
    if (left === 0) break;
    await nextFrame();
  }
  game.world.setGenerationBudget(GEN_BUDGET_MS);

  /* Stand the player on the ground rather than wherever the save said, in case
   * the terrain under them changed shape. */
  if (!saved || !saved.player) {
    const gy = game.world.highestBlock(Math.floor(spawn.x), Math.floor(spawn.z));
    game.player.pos.y = Math.max(gy + 1.02, SEA_LEVEL + 1);
  }

  setProgress(1, 'מוכן');
  game.screens.hide();
  document.getElementById('hud').hidden = false;
  if (game.input.touch) document.getElementById('touch').hidden = false;
  setState('play');
  game.input.bind();
  game.input.requestLock();
  lastTime = performance.now();
  accumulator = 0;
}

function quitToMenu() {
  persist();
  game.input.unbind();
  game.input.exitLock();
  setState('menu');
  game.world = null;
  game.player = null;
  game.mobs.length = 0;
  document.getElementById('hud').hidden = true;
  document.getElementById('touch').hidden = true;
  game.screens.show('menu');
  game.screens.setContinue(listWorlds()[0] || null);
}

function persist() {
  if (!game.world || !game.player || !game.worldId) return false;
  return saveWorld(game.worldId, {
    id: game.worldId,
    name: game.worldName,
    seed: game.world.seed,
    mode: game.player.mode,
    time: game.env.time,
    savedAt: Date.now(),
    world: game.world.save(),
    player: game.player.toJSON(),
  });
}

function respawn() {
  const spawn = findSpawn(game.world.seed);
  game.player.respawn(game.world, spawn);
  game.screens.hide();
  setState('play');
  game.input.bind();
  game.input.requestLock();
}

/* ------------------------------------------------------------------ *
 * State
 * ------------------------------------------------------------------ */

function setState(s) {
  game.state = s;
  document.body.classList.toggle('playing', s === 'play');
}

function pause() {
  if (game.state !== 'play') return;
  setState('pause');
  game.input.exitLock();
  game.screens.show('pause');
  persist();
}

function resume() {
  if (game.state !== 'pause' && game.state !== 'inventory') return;
  game.screens.hide();
  setState('play');
  game.input.bind();
  game.input.requestLock();
}

function openInventory(kind, extra) {
  if (game.state !== 'play') return;
  setState('inventory');
  game.input.exitLock();
  game.screens.openInventory(kind || 'inventory', game.player, extra);
}

function applySettings(next) {
  Object.assign(game.settings, next);
  saveSettings(game.settings);
  game.renderer.setQuality(game.settings);
  game.audio.setMuted(!!game.settings.mute);
  if (game.world) game.world.viewDistance = game.settings.viewDistance;
  onResize();
}

/* ------------------------------------------------------------------ *
 * The mesher pump
 *
 * Meshing is the most expensive thing that happens outside the GPU, and it
 * happens in bursts — a single block break dirties one section, but walking
 * into new terrain dirties hundreds. Draining the queue on a millisecond
 * budget turns a two-second freeze into a few frames of slightly shorter
 * view distance, which nobody notices.
 * ------------------------------------------------------------------ */

function pumpMeshing(budgetMs) {
  const t0 = performance.now();
  const queue = game.world.dirtySections();
  let done = 0;
  while (queue.length) {
    const job = queue.shift();
    const { chunk, sy } = job;
    if (!chunk || chunk.state === 'empty') continue;
    const mesh = meshSection(game.world, chunk, sy, texLayer);
    game.renderer.uploadSection(chunk, sy, mesh);
    chunk.dirty[sy] = 0;
    done++;
    if (performance.now() - t0 > budgetMs) break;
  }
  game.stats.meshed = done;
  /* Anything left goes back for the next frame. */
  if (queue.length) game.world.requeueSections(queue);
  return queue.length;
}

/* ------------------------------------------------------------------ *
 * The loop
 * ------------------------------------------------------------------ */

let lastTime = 0;
let accumulator = 0;
let lastSave = 0;
let fpsAccum = 0;
let fpsFrames = 0;

function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.25, (now - lastTime) / 1000) || 0;
  lastTime = now;

  fpsAccum += dt;
  fpsFrames++;
  if (fpsAccum >= 0.5) {
    game.stats.fps = fpsFrames / fpsAccum;
    game.stats.frameMs = (fpsAccum * 1000) / fpsFrames;
    fpsAccum = 0;
    fpsFrames = 0;
  }

  if (!game.world || game.state === 'menu' || game.state === 'loading') {
    game.input.endFrame();
    return;
  }

  const playing = game.state === 'play';

  /* The camera runs every frame even while paused-but-visible, so the world
   * behind a menu is not a frozen still. */
  if (playing) {
    game.player.updateCamera(dt, game.input, game.settings);
    if (game.input.consume('Escape')) { pause(); return; }
    if (game.input.consume('KeyE')) { openInventory('inventory'); return; }
    if (game.input.consume('F3')) game.hud.toggleDebug();
    const wheel = game.input.consumeWheel();
    if (wheel) game.player.inventory.cycle(wheel);
    for (let i = 0; i < 9; i++) {
      if (game.input.consume('Digit' + (i + 1))) game.player.inventory.selected = i;
    }
  }

  /* Fixed-step simulation. */
  accumulator += playing ? dt : 0;
  let steps = 0;
  while (accumulator >= TICK_MS / 1000 && steps < MAX_CATCHUP) {
    tick(TICK_MS / 1000);
    accumulator -= TICK_MS / 1000;
    steps++;
  }
  if (steps === MAX_CATCHUP) accumulator = 0;

  /* Streaming, meshing and the frame itself. */
  const p = game.player.pos;
  game.world.setGenerationBudget(GEN_BUDGET_MS);
  game.world.ensureAround(Math.floor(p.x / 16), Math.floor(p.z / 16), game.settings.viewDistance);
  game.world.update(dt, p);
  game.stats.pending = pumpMeshing(MESH_BUDGET_MS);

  advance(game.env, playing ? dt : 0, game.world, p);
  game.env.underwater = game.player.headInWater ? 1 : 0;
  game.particles.update(dt, game.world);

  game.hit = game.world.raycast(game.player.eyePos(), game.player.forward(), game.player.reach);
  game.renderer.render(game.world, game.player, game.env, {
    hit: game.hit,
    breakStage: game.interaction ? game.interaction.stage : -1,
    particles: game.particles,
    mobs: game.mobs,
    items: game.interaction ? game.interaction.items : [],
  });

  game.hud.update(game.player, game.env, game.world, game.hit, {
    ...game.stats,
    ...game.renderer.stats,
    mobs: game.mobs.length,
  });

  if (playing && now - lastSave > AUTOSAVE_MS) { persist(); lastSave = now; }
  game.input.endFrame();
}

function tick(dt) {
  const w = game.world;
  const p = game.player;

  p.update(dt, w, game.input, game.env);
  game.interaction.update(dt, game.hit, game.input, game.env);
  w.tick(dt, p.pos);

  if (p.mode === 'survival') {
    spawnCycle(w, p, game.env, dt, game.mobs);
    updateMobs(game.mobs, dt, w, p, game.env, game.audio);
  }

  game.audio.ambient(game.env, w, p.pos);

  if (p.health <= 0 && game.state === 'play') {
    setState('dead');
    game.input.exitLock();
    game.screens.showDeath(p.lastDamageCause);
  }
}

const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));

/* Minecraft accepts any text as a seed and hashes it; numbers are used as
 * themselves so a shared numeric seed reproduces exactly. */
function hashSeed(text) {
  const t = text.trim();
  if (t === '') return (Math.random() * 0x7fffffff) | 0;
  if (/^-?\d+$/.test(t)) return Number(t) | 0;
  let h = 0;
  for (let i = 0; i < t.length; i++) h = (Math.imul(h, 31) + t.charCodeAt(i)) | 0;
  return h;
}

/* ------------------------------------------------------------------ *
 * The handle the smoke test drives
 * ------------------------------------------------------------------ */

window.cubecraft = game;
game.newWorld = (seed, mode) => startWorld({ seed, mode, name: 'test' });
game.teleport = (x, y, z) => { if (game.player) { game.player.pos.x = x; game.player.pos.y = y; game.player.pos.z = z; game.player.vel.x = game.player.vel.y = game.player.vel.z = 0; } };
game.setTime = (t) => { game.env.time = t; advance(game.env, 0, game.world, game.player ? game.player.pos : null); };
game.pause = pause;
game.resume = resume;
game.save = persist;

boot();
