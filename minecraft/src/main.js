/*
 * main.js — the loop, and the wiring between the pieces that make a game.
 *
 * Everything under src/ is deliberately unaware of everything else: the world
 * does not know it is being drawn, the renderer does not know what a player
 * is, and the UI does not know what a chunk is. This file is the only one
 * allowed to know about all of them at once.
 *
 * The loop is split in two on purpose. Simulation runs at a fixed 20 ticks a
 * second — Minecraft's own rate, and the reason its physics constants transfer
 * unchanged — while the camera and the renderer run as fast as the display
 * will take them. A variable-rate simulation makes jump height depend on frame
 * rate; a fixed-rate camera makes a 144Hz monitor feel like a 20Hz one.
 *
 * Between the two sits the mesher pump, which is why this can stream an
 * endless world without stuttering: generation, lighting and meshing each run
 * on a millisecond budget and pick up next frame where they left off.
 */

import { loadSettings, saveSettings, listWorlds, loadWorld, saveWorld } from './core/store.js';
import { Renderer } from './render/renderer.js';
import { texLayer } from './render/textures.js';
import { ParticleSystem } from './render/particles.js';
import { World } from './world/world.js';
import { meshSection } from './world/mesher.js';
import { SEA_LEVEL } from './world/chunk.js';
import { blockDef } from './world/blocks.js';
import { findSpawn } from './world/generator.js';
import { Player } from './game/player.js';
import { Input } from './game/input.js';
import { Interaction } from './game/interact.js';
import { GameAudio } from './game/audio.js';
import { makeEnv, advance } from './game/time.js';
import { blockOf } from './game/items.js';
import { updateMobs, spawnCycle } from './game/mobs.js';
import { HUD } from './ui/hud.js';
import { Screens } from './ui/screens.js';
import { makeIconCache } from './ui/icons.js';

const TICK = 1 / 20;
const MAX_CATCHUP = 5;
const MESH_BUDGET_MS = 6;
const GEN_BUDGET_MS = 5;
const AUTOSAVE_MS = 30000;

const canvas = document.getElementById('view');
const uiRoot = document.getElementById('ui');

const game = {
  state: 'menu',
  settings: loadSettings(),
  renderer: null, world: null, player: null, input: null, audio: null,
  interaction: null, hud: null, screens: null, icons: null, ui: null,
  env: makeEnv(),
  particles: null,
  mobs: [],
  hit: null,
  worldId: null,
  worldName: '',
  stats: { fps: 0, frameMs: 0, pending: 0, meshed: 0 },
};

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */

function boot() {
  try {
    game.renderer = new Renderer(canvas, game.settings);
  } catch (err) { fatal(err); return; }

  game.input = new Input(canvas, game.settings);
  game.audio = new GameAudio();
  game.audio.setMuted(!!game.settings.mute);
  game.audio.resumeOnGesture(document.body);
  game.particles = new ParticleSystem(3000);

  game.screens = new Screens(uiRoot, {
    onStart: startWorld,
    onLoad: loadExisting,
    onResume: resume,
    onQuit: quitToMenu,
    onSave: persist,
    onSettings: applySettings,
    onRespawn: respawn,
    onCloseInventory: () => { if (game.state === 'inventory') resume(); },
  });
  game.hud = new HUD(uiRoot, null);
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
  const sub = document.querySelector('#screen-menu .sub');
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
  const title = document.getElementById('load-title');
  if (title) title.textContent = game.worldName;
  const progress = (p, text) => {
    if (bar) bar.style.width = Math.round(p * 100) + '%';
    if (note && text) note.textContent = text;
  };

  progress(0.02, 'אופה טקסטורות…');
  await game.renderer.setAtlas((p, key) => progress(0.02 + p * 0.36, 'אופה טקסטורות · ' + key));

  if (!game.icons) {
    game.icons = makeIconCache(game.renderer.atlas, texLayer, null);
    game.hud.setIcons(game.icons);
    game.screens.setIcons(game.icons);
  }

  progress(0.40, 'יוצר שטח…');
  game.world = new World(seed, { viewDistance: game.settings.viewDistance });
  if (saved && saved.world) game.world.load(saved.world);

  const spawn = findSpawn(seed);
  game.player = new Player(spawn, mode);
  if (saved && saved.player) game.player.fromJSON(saved.player);
  game.env = makeEnv({ time: saved && saved.time != null ? saved.time : 1000, seed });
  game.mobs.length = 0;
  game.particles.clear();
  game.interaction = new Interaction(game.world, game.player, game.audio, game.particles);
  /* interact.js emits (displayName, count, itemId). */
  game.interaction.on('pickup', (name, n) => {
    game.hud.toast(name + (n > 1 ? ' \u00d7' + n : ''), 1200);
    game.audio.pickup();
  });
  /* Right-clicking a crafting table, furnace or chest opens its window rather
   * than placing whatever is in hand. Without this the blocks are furniture. */
  game.interaction.on('open', (kind) => {
    if (kind === 'crafting_table') openInventory('table');
    else if (kind === 'furnace') openInventory('furnace');
    else openInventory('inventory');
  });

  /*
   * Generate and mesh the ring around spawn before the fade lifts. Dropping a
   * player into a world that is still a grey void is the one loading failure
   * anybody actually notices.
   */
  const radius = Math.min(6, game.settings.viewDistance);
  const px = game.player.pos;
  const cx = Math.floor(px.x) >> 4, cz = Math.floor(px.z) >> 4;
  game.world.setGenerationBudget(20);
  for (let guard = 0; guard < 600; guard++) {
    game.world.ensureAround(cx, cz, radius);
    game.world.update(0.05, px);
    const pending = game.world.pendingCount();
    const total = (radius * 2 + 3) * (radius * 2 + 3);
    progress(0.40 + 0.38 * (1 - Math.min(1, pending / total)), 'יוצר שטח…');
    if (pending === 0) break;
    await nextFrame();
  }

  progress(0.78, 'בונה תצוגה…');
  for (let guard = 0; guard < 400; guard++) {
    const left = pumpMeshing(20);
    progress(0.78 + 0.22 * (1 - Math.min(1, left / 300)), 'בונה תצוגה…');
    if (left === 0) break;
    await nextFrame();
  }
  game.world.setGenerationBudget(GEN_BUDGET_MS);

  /* Stand the player on the ground, in case the terrain under a saved
   * position changed shape or the spawn estimate was off. */
  if (!saved || !saved.player) {
    const gy = game.world.highestBlock(Math.floor(px.x), Math.floor(px.z));
    game.player.pos.y = Math.max(gy + 1.02, SEA_LEVEL + 1);
    game.player.vel.y = 0;
  }

  progress(1, 'מוכן');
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
  game.player.respawn(game.world);
  const p = game.player.pos;
  const gy = game.world.highestBlock(Math.floor(p.x), Math.floor(p.z));
  if (gy > 0) p.y = gy + 1.02;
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
 * Meshing happens in bursts: one broken block dirties one section, but walking
 * into new terrain dirties hundreds. Draining the queue on a millisecond
 * budget turns a two-second freeze into a few frames of slightly shorter view
 * distance, and only one of those is visible.
 * ------------------------------------------------------------------ */

function pumpMeshing(budgetMs) {
  const t0 = performance.now();
  const queue = game.world.dirtySections();
  let done = 0;
  while (queue.length) {
    const job = queue.shift();
    const chunk = job.chunk;
    if (!chunk || chunk.state === 'empty') continue;
    const mesh = meshSection(game.world, chunk, job.sy, texLayer);
    game.renderer.uploadSection(chunk, job.sy, mesh);
    chunk.dirty[job.sy] = 0;
    done++;
    if (performance.now() - t0 > budgetMs) break;
  }
  game.stats.meshed = done;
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
    fpsAccum = 0; fpsFrames = 0;
  }

  if (!game.world || game.state === 'menu' || game.state === 'loading') {
    if (game.input) game.input.endFrame();
    return;
  }

  const playing = game.state === 'play';
  if (playing) {
    game.player.updateCamera(dt, game.input);
    if (game.input.consume('Escape')) { pause(); return; }
    if (game.input.consume('KeyE')) { openInventory('inventory'); return; }
    if (game.input.consume('F3')) game.hud.toggleDebug();
    const wheel = game.input.consumeWheel();
    if (wheel) game.player.inventory.cycle(-wheel);
    for (let i = 0; i < 9; i++) {
      if (game.input.consume('Digit' + (i + 1))) game.player.inventory.select(i);
    }
  }

  accumulator += playing ? dt : 0;
  let steps = 0;
  while (accumulator >= TICK && steps < MAX_CATCHUP) {
    tick(TICK);
    accumulator -= TICK;
    steps++;
  }
  if (steps === MAX_CATCHUP) accumulator = 0;

  const p = game.player.pos;
  game.world.setGenerationBudget(GEN_BUDGET_MS);
  game.world.ensureAround(Math.floor(p.x) >> 4, Math.floor(p.z) >> 4, game.settings.viewDistance);
  game.world.update(dt, p);
  game.stats.pending = pumpMeshing(MESH_BUDGET_MS);

  advance(game.env, playing ? dt : 0, game.world, p);
  game.env.underwater = game.player.submerged ? 1 : 0;
  game.particles.emitWeather(game.env, p, game.world, dt);
  game.particles.update(dt, game.world);

  game.hit = game.world.raycast(game.player.eyePos(), forwardOf(game.player), game.player.reach);

  game.renderer.render(game.world, game.player, game.env, {
    hit: game.hit,
    breakStage: game.interaction ? game.interaction.stage : -1,
    heldBlock: blockOf(game.player.inventory.heldId()),
    particles: game.particles,
    mobs: game.mobs,
    items: game.interaction ? game.interaction.items : [],
  });

  game.hud.update(game.player, game.env, game.world, game.hit, {
    ...game.stats,
    ...game.renderer.stats,
    mobs: game.mobs.length,
    items: game.interaction ? game.interaction.items.length : 0,
  });

  if (game.screens.tickFurnace) game.screens.tickFurnace(dt);

  if (playing && now - lastSave > AUTOSAVE_MS) { persist(); lastSave = now; }
  game.input.endFrame();
}

const fwd = [0, 0, 0];
function forwardOf(player) {
  player.forward(fwd);
  return { x: fwd[0], y: fwd[1], z: fwd[2] };
}

function tick(dt) {
  const w = game.world;
  const p = game.player;

  p.update(dt, w, game.input, game.env);
  drainPlayerEvents(p);
  game.interaction.update(dt, game.hit, game.input, game.env);
  w.tick(dt, p.pos);

  if (p.mode === 'survival') {
    spawnCycle(w, p, game.env, dt, game.mobs);
    updateMobs(game.mobs, dt, w, p, game.env, game.audio, { particles: game.particles });
  }

  game.audio.setListener(p.pos, fwd);
  game.audio.ambient(game.env, w, p.pos);

  if (p.dead && game.state === 'play') {
    setState('dead');
    game.input.exitLock();
    game.audio.die();
    game.screens.showDeath(p.deathCause);
  }
}

/* The player reports what happened as a list rather than calling into audio
 * itself, so it stays a module that can be tested without a speaker. */
function drainPlayerEvents(p) {
  if (!p.events || !p.events.length) return;
  for (const e of p.events) {
    switch (e.type) {
      case 'step': game.audio.footstep(e.material || 'stone', e.wet); break;
      case 'jump': game.audio.jump(); break;
      case 'land': {
        game.audio.land(e.material || 'stone', e.force || 0.3);
        const below = game.world.getBlock(Math.floor(p.pos.x), Math.floor(p.pos.y) - 1, Math.floor(p.pos.z));
        if (below && e.force > 0.4) {
          game.particles.emitLandingDust(p.pos.x, p.pos.y, p.pos.z, below, e.force, undefined, game.world);
        }
        break;
      }
      case 'hurt': game.audio.hurt(); break;
      case 'eat': game.audio.eat(); break;
      case 'levelup': game.audio.levelUp(); break;
      default: break;
    }
  }
}

const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));

/* Minecraft takes any text as a seed and hashes it; a numeric seed is used as
 * itself, so sharing one reproduces the world exactly. */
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
game.teleport = (x, y, z) => {
  if (!game.player) return;
  game.player.pos.x = x; game.player.pos.y = y; game.player.pos.z = z;
  game.player.vel.x = game.player.vel.y = game.player.vel.z = 0;
};
game.setTime = (t) => {
  game.env.time = t;
  advance(game.env, 0, game.world, game.player ? game.player.pos : null);
};
game.pause = pause;
game.resume = resume;
game.save = persist;
game.blockDef = blockDef;

boot();
