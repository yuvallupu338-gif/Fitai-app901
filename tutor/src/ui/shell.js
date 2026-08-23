/*
 * shell.js — the frame every screen sits in, and the three or four pieces
 * every screen needs.
 *
 * The top bar is the only chrome. It carries a way back, the name of what you
 * are in, and a badge when something is waiting to be reviewed — a review that
 * nobody is reminded of does not happen.
 */

import { h, clear } from '../core/dom.js';
import * as review from '../engine/review.js';

/**
 * Paints the top bar.
 *
 * @param {Object} o { title, back: fn|null, ctx }
 */
export function topbar(node, o) {
  const ctx = o.ctx;
  const st = ctx.state();
  const due = review.summary(st.courses).ready;

  clear(node);
  node.appendChild(h('div.topbar',
    o.back
      ? h('button.iconbtn', { onclick: o.back, 'aria-label': 'חזרה' }, '→')
      : h('span.mark', h('span', 'מורה'), h('i', '·'), h('span', 'AI')),
    o.title ? h('span.mark', { style: { fontSize: '15px' } }, o.title) : null,
    h('span.spacer'),
    due > 0 && o.showReview !== false
      ? h('button.iconbtn', {
        onclick: () => ctx.go('review'),
        'aria-label': `חזרה על ${due} תרגילים`,
      }, h('span', { style: { color: 'var(--mint)' } }, '↻'), String(due))
      : null,
    h('button.iconbtn', { onclick: () => ctx.go('library'), 'aria-label': 'הקורסים שלי' }, '☰'),
    h('button.iconbtn', { onclick: () => ctx.go('settings'), 'aria-label': 'הגדרות' }, '⚙'),
  ));
}

/** A waiting state that says what it is waiting for. */
export function waiting(label) {
  return h('div',
    h('div.waiting', h('div.spin'), h('span', label)),
    h('div.thinking', h('div.ln'), h('div.ln'), h('div.ln')),
  );
}

/**
 * An error the learner can act on.
 *
 * Every failure in this app is one of three things — no key, a vendor problem,
 * or a model that returned something unusable — and each one has a different
 * next move. Showing the same "something went wrong" for all three is how an
 * app teaches somebody to give up.
 */
export function errorBox(err, actions) {
  const he = (err && (err.he || err.message)) || 'משהו השתבש.';
  const detail = err && err.detail ? String(err.detail).slice(0, 200) : '';
  return h('div',
    h('div.err', { role: 'alert' }, h('b', 'לא הצלחתי. '), he,
      detail ? h('div', { style: { marginTop: '8px', opacity: '.75', fontSize: '12.5px' } }, detail) : null),
    actions && actions.length ? h('div.toolbar', { style: { marginTop: '12px' } }, actions) : null,
  );
}

export function bar(pct) {
  const fill = h('i');
  fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  return h('div.bar', fill);
}

export function steps(total, at) {
  return h('div.steps', { 'aria-hidden': 'true' },
    Array.from({ length: total }, (_, i) => h('i', { class: i < at ? 'done' : (i === at ? 'on' : '') })));
}

export function footerNote() {
  return h('footer',
    h('span.fbrand', 'מורה · AI'),
    h('div', 'השיעורים נכתבים בזמן אמת על ידי מודל שפה, ולכן הם יכולים לטעות. '
      + 'מה שנשמע מוזר — שווה לבדוק במקור נוסף.'),
    h('div', { style: { marginTop: '6px' } },
      'הקורסים והמפתח נשמרים רק בדפדפן הזה. שום דבר לא נשלח לשום מקום חוץ מספק המודל שבחרת.'),
  );
}
