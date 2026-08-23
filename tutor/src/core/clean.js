/*
 * clean.js — the primitives that make a foreign string safe to show, and the
 * one function that applies them to a whole imported file.
 *
 * These used to live in ai/normalize.js, which was the right place while the
 * only foreign text in this app came from a model. It does not any more: the
 * settings screen loads a course from a JSON file, and a file is something
 * somebody can write by hand, mail to a friend, or edit into a shape the app
 * has never seen. An import that skipped the cleaning would be a hole straight
 * through the layer the rest of the app is built on — the same lesson bodies,
 * the same screens, none of the checks.
 *
 * So the primitives sit here, in core, where both the model path and the file
 * path can reach them. ai/normalize.js still owns the *rules* about what a
 * lesson is; this file owns what a string is allowed to contain.
 */

/* Caps. Named and exported so tools/tutor-audit.mjs can assert them. */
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
  courses: 40,
  results: 300,
  review: 120,
};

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
 * A foreign string, made safe to display and to store.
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

export function stamp(v) {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/* ------------------------------------------------------------------ *
 * A whole imported file
 * ------------------------------------------------------------------ */

/** Loose equality, for matching a stated answer against a list of choices. */
export function loose(s) {
  return String(s === null || s === undefined ? '' : s)
    .toLowerCase()
    .replace(/["'`\u05F3\u05F4]/g, '')
    .replace(/[.,;:!?]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Makes a multiple-choice question answerable, or stops it being one.
 *
 * The rule: a question whose correct answer is not among its choices is not a
 * hard question, it is a broken one, and the learner blames themselves for it.
 * A near-match — different spacing, a trailing full stop — is repaired to the
 * exact choice text; anything else becomes an open question.
 *
 * It lives here rather than in ai/normalize.js because BOTH paths need it. It
 * was in normalize.js alone, and the file-import path — which is the path
 * somebody else writes — went around it.
 *
 * @returns {{kind: string, choices: string[], answer: string}}
 */
export function repairChoices(kind, rawChoices, answer) {
  if (kind !== 'choice') return { kind: 'open', choices: [], answer };

  const all = list(rawChoices, 12, LIMITS.choiceLen);
  const hit = all.find((c) => loose(c) === loose(answer));

  /*
   * Capping keeps the correct answer.
   *
   * Taking the first N would silently drop it whenever a model put it last,
   * and the question would then fall through to "open" — losing a perfectly
   * good multiple choice for no reason but ordering.
   */
  let choices = all.slice(0, LIMITS.choices);
  if (hit && !choices.includes(hit)) choices = choices.slice(0, LIMITS.choices - 1).concat([hit]);

  if (choices.length < 2) return { kind: 'open', choices: [], answer };
  if (!hit) return { kind: 'open', choices: [], answer };
  return { kind: 'choice', choices, answer: hit };
}

function cleanExercise(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const prompt = text(raw.prompt, LIMITS.line);
  const answer = text(raw.answer, LIMITS.line);
  if (!prompt || !answer) return null;
  const fixed = repairChoices(oneOf(raw.kind, ['open', 'choice'], 'open'), raw.choices, answer);
  return {
    prompt,
    kind: fixed.kind,
    choices: fixed.choices,
    answer: fixed.answer,
    hint: text(raw.hint, 300),
    why: text(raw.why, LIMITS.line),
    // Carried through because the demo course grades locally against them.
    accept: list(raw.accept, 6, LIMITS.line),
    near: list(raw.near, 6, LIMITS.line),
  };
}

function cleanStep(raw, i) {
  if (!raw || typeof raw !== 'object') return null;
  const explain = text(raw.explain, LIMITS.prose);
  const example = text(raw.example, LIMITS.prose);
  const ex = cleanExercise(raw.exercise);
  if (!explain || !example || !ex) return null;
  const step = {
    id: `s${i + 1}`,
    title: text(raw.title, 90) || `צעד ${i + 1}`,
    explain,
    keyPoint: text(raw.keyPoint, 220),
    example,
    walk: list(raw.walk, LIMITS.walk, 200),
    exercise: ex,
  };
  if (raw.reteach && typeof raw.reteach === 'object') {
    const body = text(raw.reteach.text, LIMITS.prose);
    if (body) {
      step.reteach = {
        style: oneOf(raw.reteach.style, ['analogy', 'steps', 'concrete'], 'concrete'),
        text: body,
        example: text(raw.reteach.example, LIMITS.prose),
        keyPoint: text(raw.reteach.key_point || raw.reteach.keyPoint, 220),
        easier: cleanExercise(raw.reteach.easier),
      };
    }
  }
  return step;
}

function cleanBody(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const steps = [];
  for (const s of Array.isArray(raw.steps) ? raw.steps : []) {
    const step = cleanStep(s, steps.length);
    if (step) steps.push(step);
    if (steps.length >= LIMITS.steps) break;
  }
  if (!steps.length) return null;
  return {
    title: text(raw.title, LIMITS.title) || 'שיעור',
    intro: text(raw.intro, LIMITS.line),
    steps,
    summary: list(raw.summary, LIMITS.summary, LIMITS.bullet),
    next: text(raw.next, 240),
  };
}

function cleanReviewItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = text(raw.id, 80);
  const prompt = text(raw.prompt, LIMITS.line);
  const answer = text(raw.answer, LIMITS.line);
  if (!id || !prompt || !answer) return null;
  const fixed = repairChoices(oneOf(raw.kind, ['open', 'choice'], 'open'), raw.choices, answer);
  return {
    id,
    courseId: text(raw.courseId, 80),
    lessonId: text(raw.lessonId, 80),
    lessonTitle: text(raw.lessonTitle, LIMITS.title),
    stepTitle: text(raw.stepTitle, 90),
    prompt,
    kind: fixed.kind,
    choices: fixed.choices,
    answer: fixed.answer,
    hint: text(raw.hint, 300),
    why: text(raw.why, LIMITS.line),
    strength: clampInt(raw.strength, 0, 10, 0),
    due: stamp(raw.due),
    seen: clampInt(raw.seen, 1, 999, 1),
    lastAt: stamp(raw.lastAt),
  };
}

function cleanLesson(raw, i) {
  if (!raw || typeof raw !== 'object') return null;
  const title = text(raw.title, LIMITS.title);
  if (!title) return null;
  return {
    id: text(raw.id, 80) || `l${i + 1}`,
    title,
    aim: text(raw.aim, 240),
    minutes: clampInt(raw.minutes, 5, 30, 12),
    status: oneOf(raw.status, ['todo', 'doing', 'done'], 'todo'),
    body: cleanBody(raw.body),
    pos: clampInt(raw.pos, 0, LIMITS.steps - 1, 0),
    results: (Array.isArray(raw.results) ? raw.results : [])
      .slice(0, LIMITS.results)
      .filter((r) => r && typeof r === 'object')
      .map((r) => ({
        stepId: text(r.stepId, 40),
        verdict: oneOf(r.verdict, ['correct', 'partly', 'wrong'], 'partly'),
        mastery: clampInt(r.mastery, 0, 100, 50),
        attempts: clampInt(r.attempts, 1, 99, 1),
        label: text(r.label, 90),
        at: stamp(r.at),
      })),
    doneAt: stamp(raw.doneAt),
    skipped: !!raw.skipped,
    shed: !!raw.shed,
  };
}

function cleanCourse(raw, i) {
  if (!raw || typeof raw !== 'object') return null;
  const id = text(raw.id, 80);
  if (!id) return null;
  const lessons = [];
  for (const l of Array.isArray(raw.lessons) ? raw.lessons : []) {
    const lesson = cleanLesson(l, lessons.length);
    if (lesson) lessons.push(lesson);
    if (lessons.length >= LIMITS.lessons) break;
  }
  const topic = text(raw.topic, LIMITS.title) || text(raw.subject, LIMITS.title) || `קורס ${i + 1}`;
  return {
    id,
    demo: !!raw.demo,
    topic,
    subject: text(raw.subject, LIMITS.title) || topic,
    why: text(raw.why, LIMITS.line),
    minutes: clampInt(raw.minutes, 10, 1000, 60),
    level: oneOf(raw.level, ['beginner', 'intermediate', 'advanced'], 'beginner'),
    read: text(raw.read, LIMITS.line),
    goal: text(raw.goal, LIMITS.line),
    createdAt: stamp(raw.createdAt),
    updatedAt: stamp(raw.updatedAt),
    lessons,
    review: (Array.isArray(raw.review) ? raw.review : [])
      .slice(0, LIMITS.review)
      .map(cleanReviewItem)
      .filter(Boolean),
    reteaches: clampInt(raw.reteaches, 0, 999, 0),
  };
}

/**
 * A whole stored state, rebuilt field by field from an untrusted object.
 *
 * Nothing is copied across: every value in the result was produced here, from
 * a cleaner or a clamp. A file with extra keys loses them, a file with a
 * lesson body full of bidi overrides gets a clean one, and a file with
 * `lessons: "yes"` gets an empty course rather than a screen that throws on
 * `.map`.
 */
export function importedState(raw) {
  const d = raw && typeof raw === 'object' ? raw : {};
  const courses = [];
  for (const c of Array.isArray(d.courses) ? d.courses : []) {
    const course = cleanCourse(c, courses.length);
    if (course) courses.push(course);
    if (courses.length >= LIMITS.courses) break;
  }
  const current = text(d.current, 80);
  return {
    v: 1,
    // An imported file lands on the library rather than resuming whatever
    // screen the machine it came from happened to be on.
    stage: 'library',
    current: courses.some((c) => c.id === current) ? current : null,
    courses,
  };
}
