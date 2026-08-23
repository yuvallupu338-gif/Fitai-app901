/*
 * plan.js — the course, seen whole.
 *
 * This is the screen somebody comes back to on day three, so it answers the
 * two questions they actually have: where was I, and how much is left. The
 * button that continues is the largest thing on the page.
 */

import { h, clear } from '../core/dom.js';
import * as store from '../core/store.js';
import * as pace from '../engine/pace.js';
import * as review from '../engine/review.js';
import { LEVEL_HE } from '../ai/tutor.js';
import { bar, footerNote } from './shell.js';

export function render(root, ctx, opts) {
  const course = store.courseById((opts && opts.courseId) || store.get().current);
  if (!course) { ctx.go('welcome'); return; }

  clear(root);
  ctx.bar({ title: course.subject || course.topic, back: () => ctx.go('welcome') });

  const p = pace.progress(course);
  const c = pace.counts(course);
  const next = pace.nextLesson(course);
  const dueNow = review.due(course.review).length;
  const finished = p.done >= p.total && p.total > 0;

  root.appendChild(h('section.hero-in', { style: { paddingTop: '18px' } },
    h('div.eyebrow', course.demo ? 'קורס הדגמה' : `רמה: ${LEVEL_HE[course.level] || course.level}`),
    h('h2', course.subject || course.topic),
    course.goal ? h('p.sub', h('b', 'בסוף הקורס: '), course.goal) : null,
    course.read ? h('div.note', course.read) : null,

    h('div.card.tight',
      h('div', { style: { display: 'flex', justifyContent: 'space-between', marginBottom: '8px' } },
        h('span', { style: { fontSize: '13.5px', color: 'var(--dim)' } },
          `${p.done} מתוך ${p.total} שיעורים`),
        h('span', { style: { fontSize: '13.5px', color: 'var(--violet)', fontFamily: 'var(--mono)' } },
          `${p.pct}%`)),
      bar(p.pct),
      c.answered ? h('div.kpis',
        h('div.kpi.violet', h('b', String(c.answered)), h('span', 'תרגילים')),
        h('div.kpi.mint', h('b', String(c.correct)), h('span', 'נכונים')),
        h('div.kpi', h('b', `${pace.mastery(course)}`), h('span', 'שליטה')),
        h('div.kpi', h('b', String((course.review || []).length)), h('span', 'בתור לחזרה')),
      ) : null,
    ),

    finished
      ? h('div.card',
        h('h3', 'סיימת את הקורס.'),
        h('p.lead', 'זה הרגע שבו רוב האנשים שוכחים את זה. החזרות הן מה שמונע את זה — '
          + 'הן חוזרות מעצמן, ולוקחות חמש דקות.'),
        h('button.btn.primary', { onclick: () => ctx.go('review', { courseId: course.id }) },
          dueNow ? `לחזרה — ${dueNow} מחכים` : 'לתור החזרות'))
      : h('div.dock', h('div.toolbar',
        h('button.btn.primary.wide', {
          onclick: () => ctx.go('lesson', { courseId: course.id, lessonId: next.id }),
        }, p.done === 0 ? 'להתחיל את השיעור הראשון' : `להמשיך: ${next.title}`))),

    dueNow > 0 && !finished ? h('button.row', {
      onclick: () => ctx.go('review', { courseId: course.id }),
      style: { marginTop: '12px' },
    },
    h('span.num.done', '↻'),
    h('span.body', h('b', `${dueNow} תרגילים מחכים לחזרה`),
      h('span', 'חמש דקות, בלי מודל ובלי עלות')),
    h('span.go', '←')) : null,

    h('div.rule'),
    h('h3', 'התוכנית'),
    h('div.rows', course.lessons.map((l, i) => {
      const done = l.status === 'done';
      const doing = l.status === 'doing';
      // Nothing is locked. A learner who wants lesson four before lesson two
      // gets lesson four; the order is advice, and the tutor is told what has
      // and has not been covered either way.
      return h('button.row', {
        class: done ? 'done' : (doing ? 'doing' : ''),
        onclick: () => ctx.go('lesson', { courseId: course.id, lessonId: l.id }),
      },
      h('span.num', done ? '✓' : String(i + 1)),
      h('span.body',
        h('b', l.title),
        h('span', done
          ? `הושלם · ${(l.results || []).filter((r) => r.verdict === 'correct').length} מתוך ${(l.results || []).length} נכונים`
          : `${l.aim || ''}${l.minutes ? ` · ${l.minutes} דק׳` : ''}`)),
      h('span.go', '←'));
    })),

    h('div.toolbar', { style: { marginTop: '20px' } },
      h('button.btn.sm.ghost', { onclick: () => ctx.go('library') }, 'הקורסים שלי'),
      h('button.btn.sm.ghost.danger', {
        onclick: () => {
          if (!window.confirm(`למחוק את "${course.subject || course.topic}" ואת ההתקדמות בו?`)) return;
          store.removeCourse(course.id);
          ctx.go('welcome');
        },
      }, 'מחיקת הקורס'),
    ),

    footerNote(),
  ));
}
