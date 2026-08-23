/*
 * client.js — the only module in this app that opens a network connection.
 *
 * It sends one structured request and returns the object the model produced.
 * Which vendor answers is a setting; the shape of the question and the shape
 * of the reply are not.
 *
 * Keys live under `tutor.key.<vendor>`, one storage key per vendor, so adding
 * a second vendor never overwrites the first one's key and exporting a course
 * never carries one along. Each key goes to exactly one host: the endpoint of
 * the provider it belongs to.
 *
 * RETRIES, AND WHY THIS ONE HAS THEM
 *
 * FitAI asks a model twice in a whole session and can afford to hand a 429
 * straight to the user. A lesson here is a call, every answer graded is a
 * call, and a single rate-limit blip mid-lesson would land on somebody who has
 * just typed out an answer. So the two failures that are known to be temporary
 * — 429 and 5xx — are retried twice with backoff, and nothing else is: a bad
 * key is not going to become a good key on the second attempt.
 */

import { PROVIDERS, providerById, modelsOf, defaultProvider } from './providers.js';

const KEY_PREFIX = 'tutor.key.';
const CHOICE_KEY = 'tutor.ai.choice';

/* The other app on this origin, whose key this one can borrow — with a click,
   never silently. See borrowable() at the bottom. */
const NEIGHBOUR_PREFIX = 'fitai.key.';

/* ------------------------------------------------------------------ *
 * Keys
 * ------------------------------------------------------------------ */

export function loadKey(providerId) {
  try {
    return window.localStorage.getItem(KEY_PREFIX + providerId) || '';
  } catch (e) {
    return '';
  }
}

export function saveKey(providerId, key) {
  const clean = String(key || '').trim();
  try {
    if (clean) window.localStorage.setItem(KEY_PREFIX + providerId, clean);
    else window.localStorage.removeItem(KEY_PREFIX + providerId);
    return true;
  } catch (e) {
    return false;
  }
}

export function hasKey(providerId) { return !!loadKey(providerId); }

/** Any vendor at all configured? The welcome screen branches on this. */
export function anyKey() { return PROVIDERS.some((p) => hasKey(p.id)); }

/** A key is a long opaque string; catching the obvious paste error is worth it. */
export function keyLooksValid(key) {
  const k = String(key || '').trim();
  return k.length >= 20 && !/\s/.test(k);
}

/* ------------------------------------------------------------------ *
 * Which provider and model
 * ------------------------------------------------------------------ */

/**
 * Returns { provider, model }, preferring a stored choice, then a vendor that
 * actually has a key, then the first vendor in the table. A stored choice that
 * has gone stale — a model dropped from the table — is discarded rather than
 * sent.
 */
export function choice() {
  let stored = null;
  try {
    stored = JSON.parse(window.localStorage.getItem(CHOICE_KEY) || 'null');
  } catch (e) { /* a corrupt choice is the same as no choice */ }

  let provider = stored ? providerById(stored.provider) : null;
  if (!provider) provider = PROVIDERS.find((p) => hasKey(p.id)) || defaultProvider();

  const models = modelsOf(provider);
  const model = stored && models.some((m) => m.value === stored.model)
    ? stored.model
    : (models[0] && models[0].value) || '';

  return { provider, model };
}

export function saveChoice(providerId, model) {
  const provider = providerById(providerId);
  if (!provider || !modelsOf(provider).some((m) => m.value === model)) return false;
  try {
    window.localStorage.setItem(CHOICE_KEY, JSON.stringify({ provider: providerId, model }));
    return true;
  } catch (e) {
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * Errors
 * ------------------------------------------------------------------ */

/**
 * An error carrying a Hebrew sentence the UI can show as-is, plus a `kind` the
 * caller can branch on. Everything thrown from this module is one of these.
 */
export class AiError extends Error {
  constructor(kind, he, detail) {
    super(he);
    this.kind = kind;
    this.he = he;
    this.detail = detail || null;
  }
}

const STATUS_HE = {
  400: 'הבקשה נדחתה. נסה נושא קצר יותר או מודל אחר.',
  401: 'המפתח לא התקבל. בדוק שהעתקת אותו במלואו ושהוא עדיין פעיל בחשבון שלך.',
  402: 'אין יתרה בחשבון של הספק. טען אותו ונסה שוב.',
  403: 'למפתח הזה אין הרשאה למודל שנבחר.',
  404: 'המודל שנבחר לא נמצא בחשבון שלך. בחר מודל אחר בהגדרות.',
  413: 'הבקשה ארוכה מדי. התחל שיעור חדש במקום להמשיך את הנוכחי.',
  422: 'הספק דחה את מבנה הבקשה. נסה מודל אחר.',
  429: 'חרגת ממכסת הבקשות. חכה דקה ונסה שוב.',
  500: 'תקלה בצד של השרת. נסה שוב עוד רגע.',
  503: 'השירות לא זמין כרגע. נסה שוב עוד דקה.',
  529: 'השרת עמוס כרגע. נסה שוב עוד דקה.',
};

const RETRY_STATUS = new Set([429, 500, 502, 503, 504, 529]);
const BACKOFF_MS = [1200, 3000];

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener('abort', () => { clearTimeout(t); reject(new AiError('aborted', 'הפעולה בוטלה.')); },
        { once: true });
    }
  });
}

/* ------------------------------------------------------------------ *
 * The call
 * ------------------------------------------------------------------ */

/**
 * Sends one structured request and returns the tool input the model produced.
 *
 * @param {Object} req { system, messages, tool: {name, description, schema},
 *                       maxTokens, signal }
 * @returns {Promise<Object>} the raw tool input — unvalidated here on purpose;
 *                            normalize.js is what decides it is usable.
 */
export async function callTool(req) {
  const chosen = choice();
  const provider = req.provider ? providerById(req.provider) : chosen.provider;
  const model = req.model || chosen.model;

  if (!provider) throw new AiError('no_provider', 'לא נבחר ספק מודל.');

  const key = loadKey(provider.id);
  if (!key) {
    throw new AiError('no_key', `אין מפתח API ל־${provider.label}. הזן מפתח בהגדרות כדי להתחיל.`);
  }

  const payload = JSON.stringify(provider.body({
    model,
    maxTokens: req.maxTokens || 2400,
    system: req.system,
    messages: req.messages,
    tool: req.tool,
  }));

  for (let attempt = 0; ; attempt += 1) {
    let res;
    try {
      res = await fetch(provider.endpoint, {
        method: 'POST',
        headers: provider.headers(key),
        body: payload,
        signal: req.signal,
      });
    } catch (e) {
      if (e && e.name === 'AbortError') throw new AiError('aborted', 'הפעולה בוטלה.');
      // A browser reports CORS refusals, DNS failures and a dead connection
      // with the same contentless TypeError, so name all three — and name the
      // one that is specific to this provider.
      throw new AiError('network',
        'לא הצלחתי להגיע לשרת. בדוק את החיבור לאינטרנט. '
        + (provider.browserOk
          ? 'אם פתחת את הקובץ ישירות מהדיסק, חלק מהדפדפנים חוסמים את הבקשה — נסה שרת מקומי.'
          : `${provider.label} לא מצהיר על תמיכה בקריאה ישירה מדפדפן, ולכן ייתכן שהדפדפן חסם את `
            + 'הבקשה לפני שיצאה. במקרה כזה צריך שרת ביניים, וזה לא משהו שהאפליקציה הזאת מריצה.'),
        String((e && e.message) || e));
    }

    if (res.ok) return extract(await body(res), provider, req.tool.name);

    if (RETRY_STATUS.has(res.status) && attempt < BACKOFF_MS.length) {
      // Honour Retry-After when the server sent one; it knows better than the
      // table does.
      const after = Number(res.headers.get('retry-after'));
      const wait = Number.isFinite(after) && after > 0 && after <= 30
        ? after * 1000
        : BACKOFF_MS[attempt];
      await sleep(wait, req.signal);
      continue;
    }

    let detail = '';
    try {
      const err = await res.json();
      detail = (err && ((err.error && err.error.message) || err.message)) || '';
    } catch (e) { /* a non-JSON error body is still an error */ }
    throw new AiError(`http_${res.status}`, STATUS_HE[res.status] || `השרת החזיר שגיאה ${res.status}.`, detail);
  }
}

async function body(res) {
  try {
    return await res.json();
  } catch (e) {
    throw new AiError('bad_json', 'התשובה מהשרת לא הייתה קריאה. נסה שוב.');
  }
}

function extract(data, provider, toolName) {
  const got = provider.extract(data, toolName);
  if (got.ok) return got.input;
  if (got.stop === 'max_tokens' || got.stop === 'length') {
    throw new AiError('truncated', 'התשובה נקטעה באמצע. נסה שוב — או שיעור קצר יותר.');
  }
  if (got.stop === 'refusal') {
    throw new AiError('refused', 'המודל סירב ללמד את הנושא הזה. נסח אותו אחרת או בחר נושא אחר.');
  }
  if (got.stop === 'bad_arguments') {
    throw new AiError('bad_tool', 'המודל החזיר תשובה פגומה. נסה שוב.');
  }
  throw new AiError('no_tool', 'המודל לא ענה בפורמט שביקשתי. נסה שוב, או מודל אחר.');
}

/* ------------------------------------------------------------------ *
 * The neighbour's key
 * ------------------------------------------------------------------ */

/**
 * Vendors whose key is already stored by FitAI on this same origin.
 *
 * This app can read it because a browser origin is the security boundary and
 * both apps sit on one — that is a fact about the deployment, not a feature.
 * What is a feature is that it takes a click: the settings screen offers the
 * copy, says where the key came from, and nothing moves until somebody says
 * so. Silently adopting a credential from a neighbouring app would be the
 * wrong lesson to teach in an app about learning.
 */
export function borrowable() {
  const out = [];
  for (const p of PROVIDERS) {
    if (hasKey(p.id)) continue;
    let k = '';
    try { k = window.localStorage.getItem(NEIGHBOUR_PREFIX + p.id) || ''; } catch (e) { k = ''; }
    if (k && keyLooksValid(k)) out.push({ provider: p, key: k });
  }
  return out;
}

export { PROVIDERS, providerById, modelsOf };
