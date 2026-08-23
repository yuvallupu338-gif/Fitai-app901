/*
 * library.js — everything you have started.
 *
 * Sorted by when you last touched it, because the course you were in the
 * middle of is the one you came here for.
 */

import { h, clear } from '../core/dom.js';
import * as store from '../core/store.js';
import * as pace from '../engine/pace.js';
import * as review from '../engine/review.js';
import { LEVEL_HE } from '../ai/tutor.js';
import { bar, footerNote } from './shell.js';

export function render(root, ctx) {
  clear(root);
  ctx.bar({ title: 'הקורסים שלי', back: () => ctx.go('welcome') });

  const courses = store.get().courses.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  root.appendChild(h('section.hero-in', { style: { paddingTop: '18px' } },
    h('div.eyebrow', 'ספרייה'),
    h('h2', courses.length ? 'מה שהתחלת' : 'עוד לא התחלת כלום'),

    courses.length
      ? h('div.rows', courses.map((c) => {
        const p = pace.progress(c);
        const dueNow = review.due(c.review).length;
        return h('button.row', {
          class: p.done >= p.total ? 'done' : 'doing',
          onclick: () => ctx.go('plan', { courseId: c.id }),
        },
        h('span.num', p.done >= p.total ? '✓' : `${p.pct}%`),
        h('span.body',
          h('b', c.subject || c.topic),
          h('span', [
            c.demo ? 'הדגמה' : (LEVEL_HE[c.level] || ''),
            `${p.done}/${p.total} שיעורים`,
            dueNow ? `${dueNow} לחזרה` : '',
          ].filter(Boolean).join(' · ')),
          h('div', { style: { marginTop: '8px' } }, bar(p.pct))),
        h('span.go', '←'));
      }))
      : h('div.empty', 'כל קורס שתתחיל יופיע כאן, עם ההתקדמות ותור החזרות שלו.'),

    h('div.toolbar', { style: { marginTop: '20px' } },
      h('button.btn.primary', { onclick: () => ctx.go('welcome') }, 'נושא חדש'),
      store.get().courses.some((c) => c.demo)
        ? null
        : h('button.btn.ghost', { onclick: () => ctx.go('demo') }, 'קורס הדגמה'),
    ),

    footerNote(),
  ));
}
