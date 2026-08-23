/*
 * start.js — from a topic to a course.
 *
 * Three screens, in order: what you want and why, two or three questions to
 * find out where you already are, and then the plan being built.
 *
 * ONE QUESTION AT A TIME.
 *
 * The placement questions arrive as a batch and are shown one per screen. A
 * form with three boxes gets skimmed and half-answered; a single question with
 * nothing else on the page gets an answer. It costs three taps and it is the
 * difference between a plan built on what somebody knows and a plan built on
 * what they could be bothered to type.
 */

import { h, clear, announce, focusStep } from '../core/dom.js';
import * as store from '../core/store.js';
import * as client from '../ai/client.js';
import { askPlacement, planCourse } from '../ai/tutor.js';
import { waiting, errorBox, steps as stepBar } from './shell.js';

const TIMES = [
  { v: 30, label: 'חצי שעה בשבוע' },
  { v: 60, label: 'שעה בשבוע' },
  { v: 150, label: 'שעתיים-שלוש' },
  { v: 300, label: 'כמה שיידרש' },
];

export function render(root, ctx, opts) {
  const s = {
    topic: (opts && opts.topic) || '',
    why: '',
    minutes: 60,
    subject: '',
    questions: null,
    answers: [],
    at: 0,
  };

  paintIntro();

  /* ---------------------------------------------------------------- *
   * 1. What, and why
   * ---------------------------------------------------------------- */

  function paintIntro() {
    clear(root);
    ctx.bar({ title: 'נושא חדש', back: () => ctx.go('welcome') });

    const topic = h('input.input', { type: 'text', value: s.topic, 'aria-label': 'הנושא' });
    const why = h('textarea.textarea', {
      placeholder: 'לא חובה. למשל: אני רוצה להבין את הקוד של החברה, או פשוט סקרן.',
      'aria-label': 'למה זה מעניין אותך',
    });
    why.value = s.why;

    let minutes = s.minutes;
    const timeChips = h('div.chips', TIMES.map((t) => h('button.chip', {
      type: 'button',
      'aria-pressed': t.v === minutes ? 'true' : 'false',
      onclick: (e) => {
        minutes = t.v;
        for (const c of timeChips.children) c.setAttribute('aria-pressed', 'false');
        e.currentTarget.setAttribute('aria-pressed', 'true');
      },
    }, t.label)));

    root.appendChild(h('section.hero-in', { style: { paddingTop: '18px' } },
      h('div.eyebrow', 'שלב 1 מתוך 2'),
      h('h2', 'מה אנחנו לומדים?'),
      h('div.card',
        h('div.field', h('label', 'הנושא'), topic,
          h('div.fhint', 'ככל שזה יותר מדויק, השיעור יהיה יותר שלך. '
            + '"אנגלית" זה נושא; "אנגלית לראיון עבודה בהייטק" זה קורס.')),
        h('div.field', h('label', 'למה זה מעניין אותך?'), why),
        h('div.field', h('span.flabel', 'כמה זמן יש לך?'), timeChips,
          h('div.fhint', 'זה קובע כמה שיעורים בתוכנית ובאיזה אורך, לא כמה מהר תתקדם.')),
      ),
      h('div.dock', h('div.toolbar',
        h('button.btn.primary.wide', {
          onclick: () => {
            const v = topic.value.trim();
            if (!v) { topic.focus(); return; }
            s.topic = v;
            s.why = why.value.trim();
            s.minutes = minutes;
            fetchQuestions();
          },
        }, 'בוא נבדוק מאיפה מתחילים'))),
    ));
  }

  /* ---------------------------------------------------------------- *
   * 2. Two or three questions
   * ---------------------------------------------------------------- */

  async function fetchQuestions() {
    if (!client.anyKey()) {
      paintNoKey();
      return;
    }
    clear(root);
    ctx.bar({ title: 'נושא חדש', back: () => paintIntro() });
    root.appendChild(h('section.hero-in', { style: { paddingTop: '18px' } },
      h('div.eyebrow', 'שלב 2 מתוך 2'),
      h('h2', 'רגע, אני חושב על השאלות'),
      h('p.sub', `מכין שתיים-שלוש שאלות קצרות על ${s.topic}, כדי לדעת מאיפה להתחיל.`),
      waiting('כותב שאלות…'),
    ));

    try {
      const out = await askPlacement({
        topic: s.topic, why: s.why, minutes: s.minutes, signal: ctx.signal(),
      });
      if (ctx.stale()) return;
      s.subject = out.subject;
      s.questions = out.questions;
      s.answers = out.questions.map(() => '');
      s.at = 0;
      paintQuestion();
    } catch (e) {
      if (ctx.stale() || (e && e.kind === 'aborted')) return;
      paintError(e, fetchQuestions);
    }
  }

  function paintQuestion() {
    const q = s.questions[s.at];
    clear(root);
    ctx.bar({
      title: s.subject,
      back: () => (s.at > 0 ? (s.at -= 1, paintQuestion()) : paintIntro()),
    });

    const card = h('div.card');
    let picked = s.answers[s.at] || '';

    const openBox = h('textarea.textarea', {
      placeholder: 'תשובה קצרה במילים שלך. אין תשובה נכונה כאן.',
      'aria-label': q.q,
    });
    openBox.value = picked;

    const choiceBox = h('div.choices', q.choices.map((c, i) => h('button.choice', {
      type: 'button',
      'aria-pressed': c === picked ? 'true' : 'false',
      onclick: () => {
        picked = c;
        for (const node of choiceBox.children) node.setAttribute('aria-pressed', 'false');
        choiceBox.children[i].setAttribute('aria-pressed', 'true');
      },
    }, h('span.mk', String.fromCharCode(1488 + i)), h('span', c))));

    card.appendChild(h('div.eyebrow', `שאלה ${s.at + 1} מתוך ${s.questions.length}`));
    card.appendChild(h('h3', q.q));
    if (q.probes) card.appendChild(h('p.lead', q.probes));
    card.appendChild(q.kind === 'choice' ? choiceBox : openBox);

    const section = h('section.hero-in', { style: { paddingTop: '18px' } },
      stepBar(s.questions.length, s.at),
      card,
      h('div.dock', h('div.toolbar',
        h('button.btn.ghost', {
          onclick: () => { s.answers[s.at] = ''; advance(); },
        }, 'לא יודע'),
        h('button.btn.primary', {
          onclick: () => {
            s.answers[s.at] = q.kind === 'choice' ? picked : openBox.value.trim();
            advance();
          },
        }, s.at + 1 < s.questions.length ? 'הבא' : 'בנה לי תוכנית'),
      )),
    );
    root.appendChild(section);
    focusStep(card);
  }

  function advance() {
    if (s.at + 1 < s.questions.length) {
      s.at += 1;
      paintQuestion();
      return;
    }
    buildPlan();
  }

  /* ---------------------------------------------------------------- *
   * 3. The plan
   * ---------------------------------------------------------------- */

  async function buildPlan() {
    clear(root);
    ctx.bar({ title: s.subject });
    root.appendChild(h('section.hero-in', { style: { paddingTop: '18px' } },
      h('h2', 'בונה לך תוכנית'),
      h('p.sub', 'קורא את התשובות שלך, מחליט מאיפה להתחיל, ומרכיב את השיעורים לפי הסדר.'),
      waiting('בונה תוכנית…'),
    ));

    try {
      const plan = await planCourse({
        topic: s.topic,
        subject: s.subject,
        why: s.why,
        minutes: s.minutes,
        questions: s.questions,
        answers: s.answers,
        signal: ctx.signal(),
      });
      if (ctx.stale()) return;

      const course = store.addCourse({
        topic: s.topic,
        subject: s.subject || s.topic,
        why: s.why,
        minutes: s.minutes,
        level: plan.level,
        read: plan.read,
        goal: plan.goal,
        placement: { questions: s.questions, answers: s.answers },
        lessons: plan.lessons.map((l, i) => ({
          id: `l${i + 1}`,
          title: l.title,
          aim: l.aim,
          minutes: l.minutes,
          status: 'todo',
          body: null,
          pos: 0,
          results: [],
          doneAt: 0,
        })),
        review: [],
        reteaches: 0,
      });
      announce('התוכנית מוכנה');
      ctx.go('plan', { courseId: course.id, fresh: true });
    } catch (e) {
      if (ctx.stale() || (e && e.kind === 'aborted')) return;
      paintError(e, buildPlan);
    }
  }

  /* ---------------------------------------------------------------- *
   * Failures
   * ---------------------------------------------------------------- */

  function paintError(err, retry) {
    clear(root);
    ctx.bar({ title: s.subject || s.topic, back: () => ctx.go('welcome') });
    root.appendChild(h('section.hero-in', { style: { paddingTop: '18px' } },
      h('h2', 'לא הצלחתי להמשיך'),
      errorBox(err, [
        h('button.btn.primary', { onclick: retry }, 'נסה שוב'),
        err && err.kind === 'no_key'
          ? h('button.btn', { onclick: () => ctx.go('settings') }, 'להגדרות')
          : null,
        h('button.btn.ghost', { onclick: () => ctx.go('welcome') }, 'חזרה'),
      ]),
    ));
  }

  function paintNoKey() {
    clear(root);
    ctx.bar({ title: s.topic, back: () => paintIntro() });
    root.appendChild(h('section.hero-in', { style: { paddingTop: '18px' } },
      h('h2', 'צריך מפתח כדי לכתוב שיעור'),
      h('p.sub', 'האפליקציה לא מריצה מודל בעצמה. היא פונה למודל שלך עם המפתח שלך, ישירות '
        + 'מהדפדפן — בלי שרת באמצע ובלי חשבון. זה לוקח דקה להגדיר.'),
      h('div.toolbar', { style: { marginTop: '18px' } },
        h('button.btn.primary', { onclick: () => ctx.go('settings') }, 'להגדרות'),
        h('button.btn.ghost', { onclick: () => ctx.go('demo') }, 'קורס הדגמה בלי מפתח'),
      ),
    ));
  }
}
