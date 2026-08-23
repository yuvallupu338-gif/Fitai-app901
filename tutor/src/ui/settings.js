/*
 * settings.js — the key, the model, and the data.
 *
 * The key screen is the one place this app asks for something before it can
 * give anything, so it explains rather than demands: where the key comes from,
 * what it costs, where it is kept, and what happens without one.
 */

import { h, clear, announce } from '../core/dom.js';
import * as store from '../core/store.js';
import * as client from '../ai/client.js';
import { footerNote } from './shell.js';

export function render(root, ctx) {
  clear(root);
  ctx.bar({ title: 'הגדרות', back: () => ctx.back() });

  const chosen = client.choice();
  let providerId = chosen.provider.id;
  let model = chosen.model;

  const status = h('div');
  const modelBox = h('div.field');
  const keyBox = h('div.field');

  /*
   * The description under the select changes; the select does not.
   *
   * Repainting the whole field from the select's own change handler replaces
   * the element the browser is focused on, so choosing a model with the
   * keyboard threw focus back to the top of the page mid-interaction. Only the
   * one line that actually depends on the choice is rewritten.
   */
  function paintModels() {
    clear(modelBox);
    const provider = client.providerById(providerId);
    const models = client.modelsOf(provider);
    if (!models.some((m) => m.value === model)) model = models[0].value;

    const desc = h('div.fhint');
    const say = () => {
      const found = models.find((m) => m.value === model);
      desc.textContent = (found && found.desc) || '';
    };

    modelBox.appendChild(h('label', { for: 'model' }, 'איזה מודל'));
    modelBox.appendChild(h('select#model.select', {
      onchange: (e) => { model = e.target.value; client.saveChoice(providerId, model); say(); },
    }, models.map((m) => h('option', { value: m.value, selected: m.value === model }, `${m.label} — ${m.value}`))));
    say();
    modelBox.appendChild(desc);
  }

  function paintKey() {
    clear(keyBox);
    const provider = client.providerById(providerId);
    const existing = client.loadKey(provider.id);

    keyBox.appendChild(h('label', { for: 'key' }, `מפתח API של ${provider.label}`));
    const input = h('input#key.input.ltr', {
      type: 'password',
      value: existing,
      placeholder: provider.keyHint,
      autocomplete: 'off',
      spellcheck: 'false',
      'aria-describedby': 'keyhint',
    });
    keyBox.appendChild(input);
    keyBox.appendChild(h('div#keyhint.fhint',
      `מנפיקים אותו ב־${provider.consoleHost}. הוא נשמר רק בדפדפן הזה ונשלח רק לשרת של `
      + `${provider.label} — לשום מקום אחר.`));

    keyBox.appendChild(h('div.toolbar', { style: { marginTop: '12px' } },
      h('button.btn.primary', {
        onclick: () => {
          const v = input.value.trim();
          if (v && !client.keyLooksValid(v)) {
            paintStatus('err', 'זה לא נראה כמו מפתח שלם. ודא שהעתקת את כולו, בלי רווחים.');
            return;
          }
          const saved = client.saveKey(provider.id, v);
          if (!saved) { paintStatus('err', 'הדפדפן לא מרשה לשמור. בגלישה פרטית זה קורה.'); return; }
          client.saveChoice(providerId, model);
          paintStatus('ok', v ? 'המפתח נשמר. אפשר להתחיל ללמוד.' : 'המפתח נמחק מהמכשיר.');
          announce(v ? 'המפתח נשמר' : 'המפתח נמחק');
        },
      }, 'שמור'),
      existing ? h('button.btn.ghost.danger', {
        onclick: () => {
          client.saveKey(provider.id, '');
          input.value = '';
          paintStatus('ok', 'המפתח נמחק מהמכשיר.');
        },
      }, 'מחק מפתח') : null,
    ));

    // The neighbouring app's key, offered rather than taken.
    const lend = client.borrowable().find((b) => b.provider.id === provider.id);
    if (lend && !existing) {
      keyBox.appendChild(h('div.note',
        h('div', `כבר יש מפתח ${provider.label} שמור באפליקציית FitAI, שיושבת על אותו דומיין. `
          + 'אפשר להשתמש בו גם כאן. שים לב שזה יוצר עותק שני — מחיקת המפתח שם לא '
          + 'תמחק אותו כאן, ולהפך.'),
        h('button.btn.sm', {
          style: { marginTop: '10px' },
          onclick: () => {
            client.saveKey(provider.id, lend.key);
            paintKey();
            paintStatus('ok', 'המפתח הועתק מ־FitAI.');
          },
        }, 'השתמש במפתח הקיים')));
    }
  }

  function paintStatus(kind, msg) {
    clear(status);
    status.appendChild(h(kind === 'err' ? 'div.err' : 'div.ok', { role: 'status' }, msg));
  }

  const providerBox = h('div.field',
    h('span.flabel', 'ספק המודל'),
    h('div.chips', client.PROVIDERS.map((p) => h('button.chip', {
      type: 'button',
      'aria-pressed': p.id === providerId ? 'true' : 'false',
      onclick: () => {
        providerId = p.id;
        model = client.modelsOf(p)[0].value;
        client.saveChoice(providerId, model);
        paintModels();
        paintKey();
        clear(status);
        // Re-paint the pressed state without rebuilding the screen.
        for (const chip of providerBox.querySelectorAll('.chip')) {
          chip.setAttribute('aria-pressed', chip.textContent === p.label ? 'true' : 'false');
        }
      },
    }, p.label))),
    h('div.fhint', 'שני הספקים עובדים. Anthropic מצהיר על תמיכה בקריאה ישירה מהדפדפן; '
      + 'DeepSeek לא, ולכן ייתכן שהדפדפן יחסום אותו לפני שהבקשה יוצאת.'),
  );

  paintModels();
  paintKey();

  root.appendChild(h('section.hero-in', { style: { paddingTop: '18px' } },
    h('div.eyebrow', 'הגדרות'),
    h('h2', 'המודל שמלמד אותך'),
    h('p.sub', 'האפליקציה לא מריצה מודל בעצמה — היא פונה למודל שלך, עם המפתח שלך, '
      + 'ישירות מהדפדפן. אין שרת ביניים ואין חשבון.'),

    h('div.card',
      providerBox,
      modelBox,
      keyBox,
      status,
    ),

    h('div.card',
      h('h3', 'המידע שלך'),
      h('p.lead', store.persists()
        ? 'הקורסים נשמרים בדפדפן הזה בלבד. אפשר לייצא אותם לקובץ ולהעביר למכשיר אחר.'
        : 'הדפדפן הזה לא מרשה לשמור — כנראה גלישה פרטית. הקורס יעבוד עכשיו וייעלם ברענון.'),
      h('div.toolbar',
        h('button.btn.sm', {
          onclick: () => {
            const blob = new Blob([store.exportJson()], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = h('a', { href: url, download: 'tutor-courses.json' });
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          },
        }, 'ייצוא לקובץ'),
        // A <label for> pointing at a visually hidden input is unreachable by
        // keyboard and shows no focus ring. A button that opens the picker is
        // both, and the input stays hidden with nothing pointing at it.
        h('button.btn.sm', {
          onclick: () => { const f = root.querySelector('#importfile'); if (f) f.click(); },
        }, 'טעינה מקובץ'),
        h('input#importfile.sr-only', {
          type: 'file', accept: 'application/json,.json', tabindex: '-1', 'aria-hidden': 'true',
          onchange: (e) => {
            const file = e.target.files && e.target.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = () => {
              const out = store.importJson(String(reader.result || ''));
              if (out.ok) { announce('הקורסים נטענו'); ctx.go('library'); }
              else paintStatus('err', out.error);
            };
            reader.onerror = () => paintStatus('err', 'לא הצלחתי לקרוא את הקובץ.');
            reader.readAsText(file);
          },
        }),
        h('button.btn.sm.ghost.danger', {
          onclick: () => {
            if (!window.confirm('למחוק את כל הקורסים וההתקדמות מהמכשיר הזה? אי אפשר לבטל.')) return;
            store.reset();
            ctx.go('welcome');
          },
        }, 'מחיקת הכל'),
      ),
      h('div.fhint', 'הייצוא לא כולל את מפתח ה־API. אפשר לשלוח אותו למישהו בלי לשלוח לו את המפתח.'),
    ),

    footerNote(),
  ));
}
