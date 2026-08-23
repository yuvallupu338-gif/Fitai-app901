/*
 * review.js — the part a chat window cannot do.
 *
 * A conversation teaches you something and then scrolls away. What decides
 * whether you still have it next week is meeting it again just as you are
 * about to forget — so every exercise a learner answers is kept, given a
 * strength, and handed back on a widening schedule.
 *
 * The intervals are the ones spaced-repetition systems have converged on, in
 * days: 1, 3, 7, 21, 60. An item answered correctly moves up one step; an item
 * missed drops to the bottom and comes back tomorrow. An item that survives the
 * last interval has graduated and leaves the queue — a review list that only
 * grows is a review list nobody opens.
 *
 * Nothing here calls a model. The questions were already written, the answers
 * were already checked, and a review is the app spending nothing to be the
 * most useful thing it does.
 */

const DAY = 86400000;
export const INTERVALS = [1, 3, 7, 21, 60];
export const GRADUATED = INTERVALS.length;

/** Cap per course. Beyond this the weakest items are what a learner needs. */
export const MAX_ITEMS = 80;

export function dueAt(strength, now) {
  const s = Math.max(0, Math.min(INTERVALS.length - 1, strength));
  return (now || Date.now()) + INTERVALS[s] * DAY;
}

/**
 * Turns a just-answered exercise into a review item.
 *
 * A first-time correct answer starts at strength 1 — back in three days, not
 * tomorrow. Anything less starts at 0. Both enter the queue: getting something
 * right once is the moment it is most likely to be forgotten, not the moment it
 * is safe.
 */
export function itemFrom({ course, lesson, step, exercise, verdict, attempts, now }) {
  const t = now || Date.now();
  const strength = verdict === 'correct' && (attempts || 1) === 1 ? 1 : 0;
  return {
    id: `${lesson.id}.${step.id}`,
    courseId: course.id,
    lessonId: lesson.id,
    lessonTitle: lesson.title,
    stepTitle: step.title,
    prompt: exercise.prompt,
    kind: exercise.kind,
    choices: exercise.choices || [],
    answer: exercise.answer,
    hint: exercise.hint,
    why: exercise.why || step.keyPoint || '',
    strength,
    due: dueAt(strength, t),
    seen: 1,
    lastAt: t,
  };
}

/**
 * Adds or refreshes one item in a course's queue.
 *
 * Re-answering a step that is already queued updates it rather than adding a
 * second copy, so a lesson repeated three times does not produce three
 * identical review cards.
 */
export function put(queue, item) {
  const list = Array.isArray(queue) ? queue.slice() : [];
  const at = list.findIndex((x) => x && x.id === item.id);
  if (at >= 0) {
    const prev = list[at];
    list[at] = { ...item, seen: (prev.seen || 1) + 1 };
  } else {
    list.push(item);
  }
  return trim(list);
}

/** Records a review answer and reschedules. Returns the new queue. */
export function grade(queue, id, correct, now) {
  const t = now || Date.now();
  const list = (Array.isArray(queue) ? queue : []).map((x) => {
    if (!x || x.id !== id) return x;
    const strength = correct ? x.strength + 1 : 0;
    return { ...x, strength, due: dueAt(strength, t), lastAt: t, seen: (x.seen || 1) + 1 };
  });
  // Graduated items leave. They have survived sixty days of forgetting; the
  // queue is for what has not.
  return trim(list.filter((x) => x && x.strength < GRADUATED));
}

function trim(list) {
  if (list.length <= MAX_ITEMS) return list;
  // Drop the strongest first: those are the ones the learner needs least.
  const sorted = list.slice().sort((a, b) => (b.strength - a.strength) || (b.due - a.due));
  return sorted.slice(sorted.length - MAX_ITEMS);
}

/** Items ready to be reviewed, weakest and longest-overdue first. */
export function due(queue, now) {
  const t = now || Date.now();
  return (Array.isArray(queue) ? queue : [])
    .filter((x) => x && x.due <= t)
    .sort((a, b) => (a.strength - b.strength) || (a.due - b.due));
}

/** Across every course: how many are waiting, and when the next one is. */
export function summary(courses, now) {
  const t = now || Date.now();
  let ready = 0;
  let total = 0;
  let soonest = Infinity;
  for (const c of courses || []) {
    for (const x of c.review || []) {
      if (!x) continue;
      total += 1;
      if (x.due <= t) ready += 1;
      else soonest = Math.min(soonest, x.due);
    }
  }
  return { ready, total, soonest: Number.isFinite(soonest) ? soonest : null };
}

/** "מחר", "בעוד 3 ימים" — for telling somebody when to come back. */
export function whenHe(ts, now) {
  if (!ts) return '';
  const days = Math.round((ts - (now || Date.now())) / DAY);
  if (days <= 0) return 'עכשיו';
  if (days === 1) return 'מחר';
  if (days < 7) return `בעוד ${days} ימים`;
  const weeks = Math.round(days / 7);
  return weeks === 1 ? 'בעוד שבוע' : `בעוד ${weeks} שבועות`;
}
