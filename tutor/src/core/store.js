/*
 * store.js — everything this app remembers, under one localStorage key.
 *
 * The key is `tutor.v1`, not `fitai.*`: three apps share this origin and one
 * jar, and a namespace collision between them would look like corruption
 * rather than a bug. If storage is unavailable — private browsing, a full
 * quota — the app degrades to an in-memory copy for the session instead of
 * throwing, and says so rather than pretending the course is saved.
 *
 * WHAT MAKES THIS ONE DIFFERENT FROM A SETTINGS BLOB
 *
 * A course holds the full text of every lesson the model wrote, and five
 * megabytes of localStorage is perhaps thirty of them. Rather than failing the
 * save that crosses the line — which is the save right after the learner
 * finished a lesson, the worst possible moment — write() sheds. Finished
 * lessons give up their body text, oldest first, and keep their summary and
 * their results. What you did is never what gets dropped; only the prose you
 * have already read.
 */

import { importedState } from './clean.js';

const KEY = 'tutor.v1';

const memory = { data: null };
let storageWorks = true;
let shedCount = 0;

function read() {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (raw) return JSON.parse(raw);
  } catch (e) { /* fall through to whatever this session has in hand */ }
  return memory.data;
}

/** Finished lessons, oldest first, that still carry body text worth dropping. */
function sheddable(data) {
  const out = [];
  for (const c of data.courses || []) {
    for (const l of c.lessons || []) {
      if (l.body && l.status === 'done') out.push({ at: l.doneAt || 0, lesson: l });
    }
  }
  return out.sort((a, b) => a.at - b.at).map((x) => x.lesson);
}

/*
 * Is this "the jar is full" or "there is no jar"?
 *
 * They throw from the same line and mean opposite things. A full jar is worth
 * making room in. A browser that refuses storage outright — private mode, a
 * blocking policy — will refuse the next write just as hard, so shedding every
 * finished lesson's text against it destroys the session's content and buys
 * nothing. The probe at load already answered the second question; the error
 * name answers the first.
 */
function isQuota(e) {
  if (!e) return false;
  const name = String(e.name || '');
  return name === 'QuotaExceededError'
    || name === 'NS_ERROR_DOM_QUOTA_REACHED'
    || e.code === 22 || e.code === 1014;
}

function write(data) {
  memory.data = data;
  const json = () => JSON.stringify(data);
  try {
    window.localStorage.setItem(KEY, json());
    return true;
  } catch (e) {
    if (!storageWorks || !isQuota(e)) {
      // Nothing to make room in. The session still works in memory.
      storageWorks = false;
      return false;
    }
  }

  // Shed one finished lesson body at a time and retry. Mutating the live object
  // is the point: if it were a copy, memory and storage would disagree and the
  // next write would fail in exactly the same place.
  for (const lesson of sheddable(data)) {
    lesson.body = null;
    lesson.shed = true;
    shedCount += 1;
    try {
      window.localStorage.setItem(KEY, json());
      return true;
    } catch (e) { /* keep shedding */ }
  }

  // Nothing left to give. The session still works; it just will not survive a
  // reload, and persists() now says so everywhere the UI asks.
  storageWorks = false;
  return false;
}

/*
 * Asked once at load rather than discovered at the first real save, because
 * the warning belongs before somebody answers three placement questions.
 */
(function probeStorage() {
  try {
    const k = `${KEY}.probe`;
    window.localStorage.setItem(k, '1');
    window.localStorage.removeItem(k);
  } catch (e) {
    storageWorks = false;
  }
}());

/** False when nothing done in this app will survive a reload. */
export function persists() { return storageWorks; }

/** How many finished lessons have given up their text to make room. */
export function shedded() { return shedCount; }

const EMPTY = {
  v: 1,
  stage: 'welcome',
  current: null,
  courses: [],
};

const subs = new Set();

function normalize(raw) {
  const d = raw && typeof raw === 'object' ? raw : {};
  return {
    v: 1,
    stage: typeof d.stage === 'string' ? d.stage : 'welcome',
    current: typeof d.current === 'string' ? d.current : null,
    courses: Array.isArray(d.courses) ? d.courses.filter((c) => c && typeof c.id === 'string') : [],
  };
}

let state = normalize(read() || EMPTY);

export function get() { return state; }

export function set(patch) {
  state = normalize({ ...state, ...patch });
  write(state);
  emit();
  return state;
}

export function update(fn) {
  const next = fn(state);
  return set(next || state);
}

export function subscribe(fn) {
  subs.add(fn);
  return () => subs.delete(fn);
}

function emit() {
  for (const fn of subs) {
    try { fn(state); } catch (e) { /* one bad listener must not stop the rest */ }
  }
}

export function reset() {
  state = normalize(EMPTY);
  try { window.localStorage.removeItem(KEY); } catch (e) { /* memory copy is authoritative anyway */ }
  memory.data = null;
  write(state);
  emit();
  return state;
}

/* ------------------------------------------------------------------ *
 * Courses
 * ------------------------------------------------------------------ */

/**
 * A short, collision-resistant id.
 *
 * crypto.randomUUID is not available on every browser this app claims to run
 * on (older iOS Safari, and any http:// origin that is not localhost), and an
 * id generator that throws would take the whole app down at "start a course".
 */
export function newId(prefix) {
  const rnd = (typeof crypto !== 'undefined' && crypto.getRandomValues)
    ? Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(36)).join('')
    : Math.random().toString(36).slice(2, 10);
  return `${prefix || 'id'}_${Date.now().toString(36)}${rnd}`.slice(0, 40);
}

export function courseById(id) {
  return state.courses.find((c) => c.id === id) || null;
}

export function currentCourse() {
  return state.current ? courseById(state.current) : null;
}

export function addCourse(course) {
  const c = { ...course, id: course.id || newId('c'), createdAt: Date.now(), updatedAt: Date.now() };
  set({ courses: [c, ...state.courses], current: c.id });
  return c;
}

/**
 * Mutates one course through a callback and saves.
 *
 * Every screen edits a course rather than the whole blob, and doing it through
 * one function is what keeps `updatedAt` honest — the library sorts on it.
 */
export function updateCourse(id, fn) {
  const courses = state.courses.map((c) => {
    if (c.id !== id) return c;
    const next = fn({ ...c }) || c;
    return { ...next, id: c.id, updatedAt: Date.now() };
  });
  set({ courses });
  return courseById(id);
}

export function removeCourse(id) {
  const courses = state.courses.filter((c) => c.id !== id);
  set({ courses, current: state.current === id ? null : state.current });
}

/* ------------------------------------------------------------------ *
 * Taking it with you
 * ------------------------------------------------------------------ */

export function exportJson() {
  return JSON.stringify({ app: 'tutor', v: 1, at: new Date().toISOString(), state }, null, 2);
}

/**
 * Reads an export back. Returns { ok, error }.
 *
 * API keys are stored under their own keys and are deliberately not part of
 * this, so a course file can be mailed to somebody without mailing them a
 * billable credential.
 */
export function importJson(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text || ''));
  } catch (e) {
    return { ok: false, error: 'הקובץ אינו JSON תקין.' };
  }
  const body = parsed && parsed.state ? parsed.state : parsed;
  if (!body || typeof body !== 'object' || !Array.isArray(body.courses)) {
    return { ok: false, error: 'זה לא קובץ גיבוי של האפליקציה הזאת.' };
  }
  /*
   * A file is not a model reply, and it is not this app's own output either —
   * it is whatever somebody handed you. It goes through the same cleaning a
   * generated lesson does, rebuilt field by field, before any screen sees it.
   * Without this the one path into the app that skips ai/normalize.js is also
   * the one path an attacker controls completely.
   */
  const clean = importedState(body);
  if (!clean.courses.length) {
    return { ok: false, error: 'לא מצאתי בקובץ קורס שאפשר לפתוח.' };
  }
  state = normalize(clean);
  const saved = write(state);
  emit();
  return saved ? { ok: true } : { ok: true, warn: 'נטען, אבל הדפדפן לא מרשה לשמור.' };
}
