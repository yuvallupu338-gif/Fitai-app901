/*
 * review.js — the five minutes that decide whether any of it stuck.
 *
 * Everything here was already taught, already answered and already graded, so
 * this screen makes no network calls at all. It costs nothing to run and it is
 * the most valuable thing in the app: a lesson you never met again is a lesson
 * you had, not a lesson you know.
 *
 * A multiple-choice item is checked against its own answer. An open one is not
 * guessed at: the learner is asked to answer in their head or in the box, the
 * answer is revealed, and they say whether they had it. Self-grading is the
 * standard for a reason — it is honest about what the app can and cannot know
 * without asking a model, and asking a model here would turn a free five
 * minutes into a bill.
 */

import { h, clear, announce, focusStep } from '../core/dom.js';
import * as store from '../core/store.js';
import * as md from '../core/md.js';
import * as review from '../engine/review.js';
import { bar, footerNote } from './shell.js';

export function render(root, ctx, opts) {
  const only = opts && opts.courseId ? opts.courseId : null;
  // `typed` is kept so the reveal can put what the learner wrote next to the
  // answer. Self-grading against a box you have already lost is guesswork.
  const s = { queue: [], at: 0, phase: 'ask', picked: '', typed: '', right: 0, total: 0 };

  build();
  paint();

  function build() {
    const st = store.get();
    const courses = only ? st.courses.filter((c) => c.id === only) : st.courses;
    const out = [];
    for (const c of courses) {
      for (const item of review.due(c.review)) {
        out.push({ ...item, courseId: c.id, courseName: c.subject || c.topic });
      }
    }
    s.queue = out.slice(0, 20); // a session, not a marathon
    s.total = s.queue.length;
  }

  function current() { return s.queue[s.at] || null; }

  function paint() {
    const item = current();
    if (!item) return paintDone();
    return s.phase === 'ask' ? paintAsk(item) : paintCheck(item);
  }

  function paintAsk(item) {
    clear(root);
    ctx.bar({ title: 'חזרה', back: () => ctx.back(), showReview: false });

    const typed = h('textarea.textarea', {
      placeholder: 'ענה בראש, או כתוב כאן. אף אחד לא בודק את הניסוח.',
      'aria-label': item.prompt,
      value: s.typed,
    });

    const choiceBox = h('div.choices', (item.choices || []).map((c, i) => h('button.choice', {
      type: 'button',
      'aria-pressed': c === s.picked ? 'true' : 'false',
      onclick: () => {
        s.picked = c;
        s.phase = 'check';
        paint();
      },
    }, h('span.mk', String.fromCharCode(1488 + i)), h('span', c))));

    const card = h('div.card',
      // A plain tag: amber means "exercise" everywhere else in this app, and a
      // breadcrumb is not one.
      h('span.tag', `${item.courseName} · ${item.lessonTitle}`),
      h('h3', { style: { marginTop: '10px' } }, 'זוכר את זה?'),
      md.render(item.prompt, 'teach'),
      item.kind === 'choice' ? choiceBox : typed,
    );

    root.appendChild(h('section.hero-in', { style: { paddingTop: '16px' } },
      h('div.eyebrow', `${s.at + 1} מתוך ${s.total}`),
      bar(Math.round((s.at / Math.max(1, s.total)) * 100)),
      card,
      item.kind === 'choice' ? null : h('div.dock', h('div.toolbar',
        h('button.btn.primary.wide', {
          onclick: () => { s.typed = typed.value.trim(); s.phase = 'check'; paint(); },
        }, 'הראה לי את התשובה'))),
    ));
    focusStep(card);
  }

  function paintCheck(item) {
    clear(root);
    ctx.bar({ title: 'חזרה', back: () => ctx.back(), showReview: false });

    const auto = item.kind === 'choice';
    const correct = auto ? s.picked === item.answer : null;

    const card = h('div.card',
      h('span.tag.example', 'התשובה'),
      md.render(item.prompt, 'teach'),
      auto
        ? h('div.choices', item.choices.map((c) => h('button.choice', {
          type: 'button', disabled: true,
          class: c === item.answer ? 'right' : (c === s.picked ? 'picked-wrong' : ''),
        }, h('span.mk', c === item.answer ? '✓' : (c === s.picked ? '×' : '·')), h('span', c))))
        : h('div',
          s.typed ? h('div.note', h('b', 'מה שכתבת: '), s.typed) : null,
          h('div.keypoint', md.inline(item.answer))),
      item.why ? h('p.lead', { style: { marginTop: '12px' } }, md.inline(item.why)) : null,
      h('div.fhint', `נראה שוב ${review.whenHe(review.dueAt(item.strength + 1))} אם תזכור אותו עכשיו.`),
    );

    const actions = auto
      ? [h('button.btn.primary.wide', { onclick: () => next(correct) }, 'הבא')]
      : [
        h('button.btn.ghost', { onclick: () => next(false) }, 'לא ידעתי'),
        h('button.btn.primary', { onclick: () => next(true) }, 'ידעתי'),
      ];

    root.appendChild(h('section.hero-in', { style: { paddingTop: '16px' } },
      h('div.eyebrow', `${s.at + 1} מתוך ${s.total}`),
      auto
        ? h('div', { class: `verdict ${correct ? 'correct' : 'wrong'}` },
          h('div.vhead', h('span', { 'aria-hidden': 'true' }, correct ? '✓' : '×'),
            h('span', correct ? 'זכרת' : 'לא הפעם')))
        : null,
      card,
      h('div.dock', h('div.toolbar', actions)),
    ));
    focusStep(card);
    if (auto) announce(correct ? 'נכון' : 'לא נכון');
  }

  function next(correct) {
    const item = current();
    if (correct) s.right += 1;
    store.updateCourse(item.courseId, (c) => {
      c.review = review.grade(c.review, item.id, !!correct);
      return c;
    });
    s.at += 1;
    s.phase = 'ask';
    s.picked = '';
    s.typed = '';
    paint();
  }

  function paintDone() {
    clear(root);
    ctx.bar({ title: 'חזרה', back: () => ctx.back(), showReview: false });

    const st = store.get();
    const rest = review.summary(st.courses);
    const nothingToDo = s.total === 0;

    root.appendChild(h('section.hero-in', { style: { paddingTop: '24px' } },
      h('div.eyebrow', 'חזרה'),
      h('h2', nothingToDo ? 'אין מה לחזור עליו כרגע' : 'סיימת את החזרה'),
      nothingToDo
        ? h('p.sub', rest.total
          ? `כל התרגילים שלך עוד לא הבשילו. הבא ${review.whenHe(rest.soonest)}.`
          : 'ברגע שתפתור תרגיל ראשון בשיעור, הוא ייכנס לכאן ויחזור אליך בעוד יום.')
        : h('p.sub', `${s.right} מתוך ${s.total}. מה שלא זכרת יחזור מחר; מה שזכרת יחזור בעוד יותר זמן.`),

      !nothingToDo ? h('div.kpis',
        h('div.kpi.mint', h('b', `${s.right}`), h('span', 'נזכרת')),
        h('div.kpi', h('b', `${s.total - s.right}`), h('span', 'חוזר מחר')),
        h('div.kpi.violet', h('b', `${rest.total}`), h('span', 'בתור')),
      ) : null,

      h('div.toolbar', { style: { marginTop: '20px' } },
        rest.ready > 0
          ? h('button.btn.primary', {
            onclick: () => { s.at = 0; s.right = 0; s.phase = 'ask'; build(); paint(); },
          }, `עוד ${rest.ready} מחכים`)
          : null,
        h('button.btn', { onclick: () => ctx.back() }, 'חזרה'),
      ),

      footerNote(),
    ));
  }
}
