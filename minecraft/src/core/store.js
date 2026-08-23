/*
 * store.js — worlds and settings, on this device and nowhere else.
 *
 * Nothing here is sent anywhere; the page's CSP has `connect-src 'none'` and
 * this file is the only reason that is not a limitation. A saved world is the
 * seed plus the blocks the player changed — never the terrain itself, which is
 * a pure function of the seed and costs nothing to recompute. A world someone
 * has played for hours is a few hundred kilobytes of edits.
 *
 * The rule this file lives by: **never throw**. localStorage is missing in
 * Node, throws on access in some private-browsing modes, fills up, and comes
 * back holding whatever a previous version of the game or a bored player left
 * in it. None of that may stop the game from starting. A failed save returns
 * false and the caller can tell the player; a corrupt read returns the default
 * and the game carries on with a fresh settings object rather than a white
 * screen.
 *
 * Storage is never touched at module scope, so this file imports cleanly under
 * Node with no DOM.
 */

const PREFIX = 'cubecraft:';
const K_INDEX = PREFIX + 'worlds';
const K_SETTINGS = PREFIX + 'settings';
const K_WORLD = PREFIX + 'world:';

/* ------------------------------------------------------------------ *
 * Backing store
 * ------------------------------------------------------------------ */

/*
 * A Map standing in for localStorage when there is not one, or when touching it
 * throws. The game then runs perfectly and forgets everything on reload, which
 * is a far better failure than refusing to load — and it is also what makes the
 * whole module testable outside a browser.
 */
const memory = new Map();
const memoryBacking = {
  getItem: (k) => (memory.has(k) ? memory.get(k) : null),
  setItem: (k, v) => { memory.set(k, v); },
  removeItem: (k) => { memory.delete(k); },
  key: (i) => [...memory.keys()][i] ?? null,
  get length() { return memory.size; },
};

let backing;
function store() {
  if (backing) return backing;
  try {
    const ls = globalThis.localStorage;
    /* Probe it. Safari in private mode hands you an object whose setItem
     * throws, so the only honest test is to write something. */
    const probe = PREFIX + 'probe';
    ls.setItem(probe, '1');
    ls.removeItem(probe);
    backing = ls;
  } catch {
    backing = memoryBacking;
  }
  return backing;
}

function readRaw(key) {
  try { return store().getItem(key); } catch { return null; }
}

/* Write, and mean it. A quota error on an overwrite is often just the old value
 * still holding the space, so drop the key and try once more before giving up:
 * that one retry is the difference between "your world was saved" and "your
 * world was not" surprisingly often. */
function writeRaw(key, text) {
  const s = store();
  try {
    s.setItem(key, text);
    return true;
  } catch {
    try {
      s.removeItem(key);
      s.setItem(key, text);
      return true;
    } catch {
      return false;
    }
  }
}

function removeRaw(key) {
  try { store().removeItem(key); return true; } catch { return false; }
}

function readJSON(key, fallback) {
  const raw = readRaw(key);
  if (raw === null || raw === '') return fallback;
  try {
    const v = JSON.parse(raw);
    return v === null || v === undefined ? fallback : v;
  } catch {
    /* Truncated by a quota failure mid-write, or hand-edited. Either way the
     * value is gone; pretend it was never there. */
    return fallback;
  }
}

function writeJSON(key, value) {
  let text;
  try { text = JSON.stringify(value); } catch { return false; }
  if (typeof text !== 'string') return false;
  return writeRaw(key, text);
}

/* ------------------------------------------------------------------ *
 * Settings
 * ------------------------------------------------------------------ */

/*
 * The defaults are also the schema: `loadSettings` copies this object and then
 * accepts a stored value only where it is the same kind of thing, so a stored
 * `renderScale: "big"` or a `fov: NaN` cannot reach the renderer. Numbers are
 * clamped to a range the renderer can actually honour, which also quietly
 * upgrades a save from a version whose limits were different.
 */
const SETTINGS_DEFAULTS = Object.freeze({
  renderScale: 1,        /* 0.5 .. 1 of device pixels */
  viewDistance: 8,       /* chunks */
  fov: 70,               /* degrees, vertical */
  sensitivity: 1,
  shadows: true,
  ssao: true,
  bloom: true,
  ssr: false,            /* screen-space reflections on water: expensive, off */
  clouds: true,
  godrays: true,
  vsync: true,
  mute: false,
  invertY: false,
  smoothLighting: true,
  showFps: false,
});

const SETTINGS_RANGE = {
  renderScale: [0.4, 2],
  viewDistance: [2, 32],
  fov: [30, 120],
  sensitivity: [0.05, 8],
};

function sanitizeSettings(raw) {
  const out = { ...SETTINGS_DEFAULTS };
  if (!raw || typeof raw !== 'object') return out;
  for (const k of Object.keys(SETTINGS_DEFAULTS)) {
    const v = raw[k];
    const def = SETTINGS_DEFAULTS[k];
    if (typeof def === 'boolean') {
      if (typeof v === 'boolean') out[k] = v;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      const r = SETTINGS_RANGE[k];
      out[k] = r ? Math.min(r[1], Math.max(r[0], v)) : v;
    }
  }
  return out;
}

export function loadSettings() {
  return sanitizeSettings(readJSON(K_SETTINGS, null));
}

export function saveSettings(s) {
  return writeJSON(K_SETTINGS, sanitizeSettings(s));
}

/* ------------------------------------------------------------------ *
 * Worlds
 *
 * Two layers. The index is a small array of metadata that the title screen
 * reads to list worlds without deserialising megabytes of block edits; the
 * payload lives under its own key and is only touched when a world is actually
 * opened. That split is what keeps the world list instant no matter how long
 * someone has been building.
 * ------------------------------------------------------------------ */

function sanitizeEntry(e) {
  if (!e || typeof e !== 'object') return null;
  const id = typeof e.id === 'string' ? e.id : null;
  if (!id) return null;
  return {
    id,
    name: typeof e.name === 'string' ? e.name : id,
    seed: Number.isFinite(e.seed) ? e.seed : 0,
    created: Number.isFinite(e.created) ? e.created : 0,
    updated: Number.isFinite(e.updated) ? e.updated : 0,
    mode: e.mode === 'creative' ? 'creative' : 'survival',
    bytes: Number.isFinite(e.bytes) ? e.bytes : 0,
  };
}

function readIndex() {
  const raw = readJSON(K_INDEX, []);
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const e of raw) {
    const s = sanitizeEntry(e);
    if (s && !seen.has(s.id)) { seen.add(s.id); out.push(s); }
  }
  return out;
}

/* Newest first: the world someone was last in should be the one under their
 * thumb when the list opens. */
export function listWorlds() {
  return readIndex().sort((a, b) => b.updated - a.updated);
}

export function loadWorld(id) {
  if (typeof id !== 'string' || !id) return null;
  const data = readJSON(K_WORLD + id, null);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  return data;
}

/*
 * Save the payload first, then the index. In that order a save interrupted
 * halfway leaves an index that does not yet mention a world whose data is
 * already on disk — a leaked key, harmless. The other order leaves the list
 * showing a world that cannot be opened, which looks like data loss to the
 * person who wrote it.
 */
export function saveWorld(id, data) {
  if (typeof id !== 'string' || !id || !data || typeof data !== 'object') return false;

  let text;
  try { text = JSON.stringify(data); } catch { return false; }
  if (!writeRaw(K_WORLD + id, text)) return false;

  const index = readIndex();
  const now = Date.now();
  const prev = index.find((e) => e.id === id);
  const entry = sanitizeEntry({
    id,
    name: data.name ?? (prev && prev.name) ?? id,
    seed: data.seed ?? (prev && prev.seed) ?? 0,
    created: (prev && prev.created) || now,
    updated: now,
    mode: data.mode ?? (prev && prev.mode),
    bytes: text.length,
  });
  const next = index.filter((e) => e.id !== id);
  next.push(entry);
  /* The payload is already written, so a failed index write is not a failed
   * save — but it is a world that will not appear in the list, so say so. */
  return writeJSON(K_INDEX, next);
}

export function deleteWorld(id) {
  if (typeof id !== 'string' || !id) return false;
  removeRaw(K_WORLD + id);
  const index = readIndex();
  const next = index.filter((e) => e.id !== id);
  if (next.length === index.length) return false;
  return writeJSON(K_INDEX, next);
}
