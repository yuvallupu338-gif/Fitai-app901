/*
 * pace.js — what happens after an answer.
 *
 * "אם אני מבין מהר, תתקדם. אם אני מתקשה, תסביר שוב בצורה אחרת" is the rule
 * that separates a tutor from a slideshow, and it is the one a prompt is worst
 * at keeping: a model asked to adapt will adapt to the last message it saw,
 * which is one answer. Adapting needs memory of the last several, so the
 * decision is made here, in code, from the record — and the model is then told
 * what was decided rather than asked to decide it.
 *
 * The rules, in full:
 *
 *   First miss on a step        → try again, with the hint. Nobody learns from
 *                                 being handed the answer at the first stumble.
 *   Second miss on the same step→ the explanation is the problem, not the
 *                                 learner. Re-teach it a different way and give
 *                                 an easier exercise.
 *   Three right in a row        → offer to move faster. Offer, not force: the
 *                                 learner may be enjoying the pace.
 *   Anything else               → carry on.
 *
 * A re-teach never uses the same angle twice in one course. The style rotates
 * concrete → analogy → steps, because "explain it again" that returns the same
 * explanation in different words is the single most useless thing a tutor does.
 */

export const ACTIONS = ['retry', 'reteach', 'next', 'fast'];

const RETEACH_STYLES = ['concrete', 'analogy', 'steps'];

/**
 * @param {Object} s { verdict, attempts, mastery, recentVerdicts, stepsLeft }
 * @returns {{action: string, why: string}}
 */
export function decide(s) {
  const attempts = Math.max(1, s.attempts || 1);
  const verdict = s.verdict || 'partly';
  const recent = Array.isArray(s.recentVerdicts) ? s.recentVerdicts : [];

  if (verdict === 'correct') {
    // Three in a row, first time each, and there is enough lesson left for
    // speeding up to mean anything.
    const streak = trailingCorrect(recent);
    if (streak >= 3 && (s.stepsLeft || 0) >= 1 && attempts === 1) {
      return { action: 'fast', why: 'שלוש תשובות נכונות ברצף' };
    }
    return { action: 'next', why: 'תשובה נכונה' };
  }

  if (attempts >= 2) {
    return { action: 'reteach', why: 'שני ניסיונות על אותו רעיון' };
  }
  return { action: 'retry', why: 'ניסיון ראשון' };
}

/** How many of the most recent answers were correct, counting back. */
export function trailingCorrect(verdicts) {
  let n = 0;
  for (let i = verdicts.length - 1; i >= 0; i -= 1) {
    if (verdicts[i] === 'correct') n += 1;
    else break;
  }
  return n;
}

/** The angle to re-teach from, rotating so no two re-teaches repeat. */
export function nextStyle(reteachCount) {
  const n = Number.isFinite(reteachCount) ? Math.max(0, Math.floor(reteachCount)) : 0;
  return RETEACH_STYLES[n % RETEACH_STYLES.length];
}

/* ------------------------------------------------------------------ *
 * Reading the record
 * ------------------------------------------------------------------ */

/** Every verdict in a course, oldest first. */
export function allVerdicts(course) {
  const out = [];
  for (const lesson of course.lessons || []) {
    for (const r of lesson.results || []) out.push(r.verdict);
  }
  return out;
}

/**
 * A course's mastery, 0–100.
 *
 * Weighted towards the recent half of the answers, because a course is a
 * record of somebody getting better and an average over all of it under-reports
 * where they are now.
 */
export function mastery(course) {
  const scores = [];
  for (const lesson of course.lessons || []) {
    for (const r of lesson.results || []) {
      if (Number.isFinite(r.mastery)) scores.push(r.mastery);
    }
  }
  if (!scores.length) return 0;
  const half = Math.floor(scores.length / 2);
  const older = scores.slice(0, half);
  const newer = scores.slice(half);
  const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
  if (!older.length) return Math.round(mean(newer));
  return Math.round(mean(older) * 0.35 + mean(newer) * 0.65);
}

export function counts(course) {
  const c = { answered: 0, correct: 0, partly: 0, wrong: 0 };
  for (const lesson of course.lessons || []) {
    for (const r of lesson.results || []) {
      c.answered += 1;
      if (r.verdict === 'correct') c.correct += 1;
      else if (r.verdict === 'partly') c.partly += 1;
      else c.wrong += 1;
    }
  }
  return c;
}

export function progress(course) {
  const lessons = course.lessons || [];
  const done = lessons.filter((l) => l.status === 'done').length;
  return { done, total: lessons.length, pct: lessons.length ? Math.round((done / lessons.length) * 100) : 0 };
}

/** The next lesson to open: the one in progress, else the first unfinished. */
export function nextLesson(course) {
  const lessons = course.lessons || [];
  return lessons.find((l) => l.status === 'doing') || lessons.find((l) => l.status !== 'done') || null;
}
