/*
 * welcome.js — the first screen.
 *
 * It has one job: get somebody from "I want to learn X" to a first lesson
 * without a form. The topic box is the first thing on the page and the only
 * required field in the whole app.
 */

import { h, clear } from '../core/dom.js';
import * as store from '../core/store.js';
import * as client from '../ai/client.js';
import * as pace from '../engine/pace.js';
import * as review from '../engine/review.js';
import { footerNote } from './shell.js';

/* Six, not twelve. They are there to show the range of what counts as a
   topic — a language, an instrument, a field, a skill — not to be browsed. */
const IDEAS = [
  'יסודות פייתון',
  'אנגלית לשיחה',
  'גיטרה — אקורדים ראשונים',
  'איך עובד שוק ההון',
  'סטטיסטיקה בסיסית',
  'לכתוב מייל שמשכנע',
];

export function render(root, ctx) {
  clear(root);
  ctx.bar({});

  const st = store.get();
  const open = st.courses.filter((c) => pace.progress(c).done < (c.lessons || []).length);
  const dueNow = review.summary(st.courses).ready;
  const hasKey = client.anyKey();

  const topic = h('input.input', {
    type: 'text',
    placeholder: 'למשל: יסודות פייתון, או אקורדים בגיטרה',
    'aria-label': 'מה תרצה ללמוד',
    onkeydown: (e) => { if (e.key === 'Enter') start(); },
  });

  function start() {
    const v = topic.value.trim();
    if (!v) { topic.focus(); return; }
    ctx.go('start', { topic: v });
  }

  root.appendChild(h('section.hero-in', { style: { paddingTop: '34px' } },
    h('div.eyebrow', 'מורה פרטי'),
    h('h1', 'תגיד מה אתה רוצה ללמוד.', h('br'), h('em', 'השיעור ייכתב בשבילך.')),
    h('p.sub',
      'לא קורס מהמדף. המורה שואל אותך שתי-שלוש שאלות כדי לדעת מאיפה להתחיל, בונה תוכנית '
      + 'קצרה, ואז מלמד אותך צעד אחד בכל פעם: הסבר, דוגמה, תרגיל — ומשוב שמסביר למה, '
      + 'לא רק אם.'),

    h('div.card', { style: { marginTop: '24px' } },
      h('label.flabel', { for: 'topic' }, 'מה תרצה ללמוד?'),
      topic,
      h('div.chips', IDEAS.map((idea) => h('button.chip', {
        type: 'button',
        onclick: () => { topic.value = idea; topic.focus(); },
      }, idea))),
      h('div.toolbar', { style: { marginTop: '16px' } },
        h('button.btn.primary', { onclick: start }, 'אני מתחיל'),
      ),
      hasKey ? null : h('div.note',
        'עוד אין מפתח API, אז אי אפשר לכתוב שיעור חדש. אפשר להזין מפתח בהגדרות — '
        + 'או לפתוח את קורס ההדגמה למטה ולראות בדיוק איך זה עובד.'),
    ),

    open.length ? h('div', { style: { marginTop: '26px' } },
      h('h3', 'להמשיך מאיפה שעצרת'),
      h('div.rows', open.slice(0, 3).map((c) => {
        const p = pace.progress(c);
        return h('button.row', { onclick: () => ctx.go('plan', { courseId: c.id }) },
          h('span.num.doing', `${p.done + 1}`),
          h('span.body',
            h('b', c.subject || c.topic),
            h('span', `${p.done} מתוך ${p.total} שיעורים · ${c.demo ? 'הדגמה' : 'נבנה עבורך'}`)),
          h('span.go', '←'));
      })),
    ) : null,

    dueNow > 0 ? h('div.card.flat',
      h('h3', 'חזרה קצרה מחכה לך'),
      h('p.lead', `${dueNow} תרגילים שכבר פתרת חוזרים היום. חמש דקות, בלי מודל, בלי עלות — `
        + 'וזה מה שקובע אם תזכור את זה בעוד חודש.'),
      h('button.btn', { onclick: () => ctx.go('review') }, 'לחזרה'),
    ) : null,

    h('div.rule'),
    h('h3', 'איך זה עובד'),
    h('div.rows',
      step('1', 'שתיים-שלוש שאלות', 'לא מבחן. רק כדי לא להסביר לך מה שאתה כבר יודע.'),
      step('2', 'תוכנית קצרה', 'ארבעה עד שישה שיעורים שאפשר באמת לסיים.'),
      step('3', 'צעד אחד בכל פעם', 'הסבר קצר, דוגמה אחת, ותרגיל אחד שבודק בדיוק את זה.'),
      step('4', 'משוב שמלמד', 'טעית? קודם למה, ואז רמז. אף פעם לא רק "לא נכון".'),
      step('5', 'חזרה בעוד יומיים', 'מה שפתרת חוזר בהדרגה, כדי שיישאר.'),
    ),

    h('div.facts', { style: { marginTop: '22px' } },
      h('span.fact', 'שיעור של ', h('b', '8–12 דק׳')),
      h('span.fact', 'רץ ', h('b', 'בדפדפן בלבד')),
      store.persists()
        ? h('span.fact', 'נשמר ', h('b', 'במכשיר'))
        : h('span.fact.warn', 'לא נשמר ', h('b', 'בגלישה פרטית')),
    ),

    h('div.toolbar', { style: { marginTop: '18px' } },
      h('button.btn.sm.ghost', { onclick: () => ctx.go('demo') }, 'פתח קורס הדגמה'),
      h('button.btn.sm.ghost', { onclick: () => ctx.go('settings') }, 'הגדרות ומפתח'),
      st.courses.length ? h('button.btn.sm.ghost', { onclick: () => ctx.go('library') }, 'הקורסים שלי') : null,
    ),

    footerNote(),
  ));
}

function step(n, title, body) {
  return h('div.row', { style: { cursor: 'default' } },
    h('span.num', n),
    h('span.body', h('b', title), h('span', body)));
}
