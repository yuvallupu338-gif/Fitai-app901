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
 *
 * The character-level cleaning these rules sit on top of lives in
 * core/clean.js, which the file-import path uses too.
 */

import { AiError } from './client.js';
import { LIMITS, text, list, oneOf, clampInt } from '../core/clean.js';

/*
 * The primitives moved to core/clean.js when the settings screen learned to
 * load a course from a file: a JSON file is foreign text too, and it reaches
 * the same screens without passing a model. They are re-exported here because
 * this is still where the rest of the app — and tools/tutor-audit.mjs — expects
 * to find them, and because a second copy of a character-stripping rule is a
 * second copy that can drift.
 */
export { LIMITS, text, list, oneOf, clampInt };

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
 * An answer to a question the learner asked
 * ------------------------------------------------------------------ */

export function answer(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const body = text(r.answer, 900);
  // A question that comes back with nothing is worse than an error, because
  // the learner is left believing they asked something stupid.
  if (!body) throw new AiError('unusable', 'לא קיבלתי תשובה לשאלה. נסה לנסח אותה אחרת.');
  return {
    text: body,
    example: text(r.example, LIMITS.prose),
    relevance: oneOf(r.relevance, ['on_topic', 'ahead', 'off_topic'], 'on_topic'),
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
