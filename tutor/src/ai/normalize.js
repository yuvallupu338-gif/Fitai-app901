/*
 * normalize.js — nothing a model returns reaches the screen without passing
 * through here first.
 *
 * The schemas in schemas.js are a request, not a guarantee. A vendor can drop
 * a required field, return `choices: []` on a multiple-choice question, put the
 * right answer nowhere in its own list of answers, hand back thirty lessons
 * where eight were asked for, or return an integer as a word. None of that is
 * malice; it is what generation does at the edges. This module is where it
 * stops being the UI's problem.
 *
 * THREE RULES IT ENFORCES THAT THE SCHEMA CANNOT
 *
 * 1. A step without all three of explain, example and exercise is not a step.
 *    It is dropped. A lesson with no surviving step is rejected outright, and
 *    the screen offers to try again — which is a better outcome than a lesson
 *    that quietly skips the exercise, because the exercise is the part that
 *    tells the learner, and the app, whether any of it landed.
 *
 * 2. A multiple-choice question whose correct answer is not one of the choices
 *    becomes an open question. A near-match — different spacing, a trailing
 *    full stop — is repaired to the exact choice text instead. A question no
 *    answer can satisfy is not a hard question; it is a broken one, and the
 *    learner would blame themselves for it.
 *
 * 3. Feedback always carries a reason, and feedback that is not "correct"
 *    always carries a hint. A bare verdict with nothing after it is the one
 *    thing this app must never say, so when a model returns exactly that, the
 *    fallback text below is what the learner sees instead.
 */

import { AiError } from './client.js';

/* Caps. Named, exported, and asserted by tools/tutor-audit.mjs, so a model
   that returns something enormous cannot fill the screen or the storage. */
export const LIMITS = {
  title: 120,
  line: 400,
  prose: 1600,
  bullet: 260,
  choices: 4,
  choiceLen: 200,
  steps: 4,
  lessons: 8,
  questions: 3,
  summary: 4,
  walk: 5,
};

/* ------------------------------------------------------------------ *
 * Primitives
 * ------------------------------------------------------------------ */

/*
 * Control characters, zero-width characters, and the bidirectional overrides.
 *
 * The controls do nothing visible and wreck a screen reader. The overrides do
 * something worse in an app that is right-to-left by default: U+202E and its
 * relatives re-order the characters that follow them, so a line can be made to
 * display in an order it is not written in — which in a tutor is a way to show
 * one answer and grade another. Tabs and newlines are deliberately not in the
 * set, because a code example is made of them.
 *
 * Built from a string rather than written as a literal so that every character
 * in this source file is one you can see.
 */
const STRIP = new RegExp(
  '[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F'
  + '\\u200B-\\u200F\\u202A-\\u202E\\u2066-\\u2069\\uFEFF]', 'g');

/**
 * A model's string, made safe to display and to store.
 *
 * Nothing here strips angle brackets: this app never builds HTML from a string
 * (see core/md.js), so a tag named inside an explanation about HTML must
 * survive as the characters it is.
 */
export function text(v, max) {
  let s = v;
  if (typeof s === 'number' && Number.isFinite(s)) s = String(s);
  if (typeof s !== 'string') return '';
  const cleaned = s
    .replace(/\r\n?/g, '\n')
    .replace(STRIP, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const cap = max || LIMITS.line;
  return cleaned.length > cap ? `${cleaned.slice(0, cap).trim()}…` : cleaned;
}

export function list(v, maxItems, maxLen) {
  if (!Array.isArray(v)) return [];
  const out = [];
  const seen = new Set();
  for (const item of v) {
    const t = text(item, maxLen || LIMITS.bullet);
    if (!t) continue;
    const k = t.toLowerCase();
    if (seen.has(k)) continue; // a duplicated choice is a bug the learner sees
    seen.add(k);
    out.push(t);
    if (out.length >= (maxItems || 6)) break;
  }
  return out;
}

export function oneOf(v, allowed, fallback) {
  const t = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return allowed.includes(t) ? t : fallback;
}

export function clampInt(v, lo, hi, fallback) {
  const raw = v === null || v === undefined ? '' : v;
  const n = typeof raw === 'number' ? raw : parseInt(String(raw).replace(/[^\d-]/g, ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

/** Loose equality, for matching a stated answer against a list of choices. */
function loose(s) {
  return String(s === null || s === undefined ? '' : s)
    .toLowerCase()
    .replace(/["'`׳״]/g, '')
    .replace(/[.,;:!?]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/* ------------------------------------------------------------------ *
 * An exercise
 * ------------------------------------------------------------------ */

/**
 * Returns a usable exercise, or null.
 *
 * `fallbackHint` is what rule 3 above leans on: a step's key point is a better
 * nudge than a generic sentence, and the caller knows it.
 */
export function exercise(raw, fallbackHint) {
  if (!raw || typeof raw !== 'object') return null;
  const prompt = text(raw.prompt, LIMITS.line);
  const answer = text(raw.answer, LIMITS.line);
  // Without a question or a right answer there is nothing to grade against,
  // and grading against nothing is how a learner gets told they are wrong for
  // being right.
  if (!prompt || !answer) return null;

  let kind = oneOf(raw.kind, ['open', 'choice'], 'open');
  let choices = list(raw.choices, LIMITS.choices, LIMITS.choiceLen);
  let fixed = answer;

  if (kind === 'choice') {
    if (choices.length < 2) {
      kind = 'open';
      choices = [];
    } else {
      const hit = choices.find((c) => loose(c) === loose(answer));
      if (hit) {
        fixed = hit; // repair spacing or punctuation drift to the exact text
      } else {
        // Rule 2: an unanswerable multiple choice becomes an open question
        // rather than a trap.
        kind = 'open';
        choices = [];
      }
    }
  } else {
    choices = [];
  }

  return {
    prompt,
    kind,
    choices,
    answer: fixed,
    hint: text(raw.hint, 300) || text(fallbackHint, 300) || 'חשוב שוב על ההסבר — התשובה נמצאת בו.',
    why: text(raw.why, LIMITS.line),
  };
}

/* ------------------------------------------------------------------ *
 * Placement questions
 * ------------------------------------------------------------------ */

export function placement(raw, topic) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const questions = [];
  for (const q of Array.isArray(r.questions) ? r.questions : []) {
    if (!q || typeof q !== 'object') continue;
    const body = text(q.q, LIMITS.line);
    if (!body) continue;
    let kind = oneOf(q.kind, ['open', 'choice'], 'open');
    let choices = list(q.choices, LIMITS.choices, LIMITS.choiceLen);
    if (kind === 'choice' && choices.length < 2) { kind = 'open'; choices = []; }
    if (kind === 'open') choices = [];
    questions.push({ id: `q${questions.length + 1}`, q: body, kind, choices, probes: text(q.probes, 160) });
    if (questions.length >= LIMITS.questions) break;
  }
  if (!questions.length) {
    throw new AiError('unusable', 'המודל לא החזיר שאלות שאפשר לשאול. נסה שוב.');
  }
  return { subject: text(r.subject, LIMITS.title) || text(topic, LIMITS.title), questions };
}

/* ------------------------------------------------------------------ *
 * The course plan
 * ------------------------------------------------------------------ */

export function course(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const lessons = [];
  for (const l of Array.isArray(r.lessons) ? r.lessons : []) {
    if (!l || typeof l !== 'object') continue;
    const title = text(l.title, LIMITS.title);
    if (!title) continue;
    lessons.push({
      title,
      aim: text(l.aim, 240),
      minutes: clampInt(l.minutes, 5, 30, 12),
    });
    if (lessons.length >= LIMITS.lessons) break;
  }
  if (lessons.length < 2) {
    throw new AiError('unusable', 'המודל לא החזיר תוכנית לימודים שאפשר להתחיל. נסה שוב.');
  }
  return {
    level: oneOf(r.level, ['beginner', 'intermediate', 'advanced'], 'beginner'),
    read: text(r.read, LIMITS.line),
    goal: text(r.goal, LIMITS.line),
    lessons,
  };
}

/* ------------------------------------------------------------------ *
 * A lesson
 * ------------------------------------------------------------------ */

export function lesson(raw, fallbackTitle) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const steps = [];
  for (const s of Array.isArray(r.steps) ? r.steps : []) {
    if (!s || typeof s !== 'object') continue;
    const explain = text(s.explain, LIMITS.prose);
    const example = text(s.example, LIMITS.prose);
    const keyPoint = text(s.key_point, 220);
    const ex = exercise(s.exercise, keyPoint);
    // Rule 1: all three, or it is not a step.
    if (!explain || !example || !ex) continue;
    steps.push({
      id: `s${steps.length + 1}`,
      title: text(s.title, 90) || `צעד ${steps.length + 1}`,
      explain,
      keyPoint,
      example,
      walk: list(s.example_steps, LIMITS.walk, 200),
      exercise: ex,
    });
    if (steps.length >= LIMITS.steps) break;
  }
  if (!steps.length) {
    throw new AiError('unusable', 'המודל החזיר שיעור בלי תרגילים. נסה לבנות אותו שוב.');
  }
  return {
    title: text(r.title, LIMITS.title) || text(fallbackTitle, LIMITS.title) || 'שיעור',
    intro: text(r.intro, LIMITS.line),
    steps,
    summary: list(r.summary, LIMITS.summary, LIMITS.bullet),
    next: text(r.next, 240),
  };
}

/* ------------------------------------------------------------------ *
 * Feedback on one answer
 * ------------------------------------------------------------------ */

const WHY_FALLBACK = {
  correct: 'זה בדיוק הרעיון — התשובה שלך תופסת את מה שהצעד הזה לימד.',
  partly: 'תפסת חלק מהרעיון, אבל חלק אחר עדיין חסר בתשובה.',
  wrong: 'התשובה הזאת לא מתארת את מה שקורה כאן, אז שווה לחזור להסבר לרגע.',
};

const HINT_FALLBACK = 'חזור למשפט המרכזי של הצעד ונסה לנסח את התשובה במילים שלך.';

export function feedback(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const verdict = oneOf(r.verdict, ['correct', 'partly', 'wrong'], 'partly');
  // Rule 3. `why` is not optional here even though a model may treat it so,
  // and a hint is mandatory on anything short of correct.
  const why = text(r.why, 600) || WHY_FALLBACK[verdict];
  const hint = verdict === 'correct' ? text(r.hint, 300) : (text(r.hint, 300) || HINT_FALLBACK);
  return {
    verdict,
    opening: text(r.opening, 200),
    why,
    hint,
    modelAnswer: text(r.model_answer, 500),
    mastery: clampInt(r.mastery, 0, 100, verdict === 'correct' ? 80 : (verdict === 'partly' ? 50 : 25)),
  };
}

/* ------------------------------------------------------------------ *
 * A second explanation
 * ------------------------------------------------------------------ */

export function reteach(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const body = text(r.text, LIMITS.prose);
  if (!body) throw new AiError('unusable', 'לא הצלחתי לנסח את ההסבר מחדש. נסה שוב.');
  const keyPoint = text(r.key_point, 220);
  return {
    style: oneOf(r.style, ['analogy', 'steps', 'concrete'], 'concrete'),
    text: body,
    example: text(r.example, LIMITS.prose),
    keyPoint,
    easier: exercise(r.easier, keyPoint),
  };
}
