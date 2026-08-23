/*
 * lesson.js — the screen where the teaching happens.
 *
 * One idea per screen, in a fixed order that never varies: the explanation,
 * then one example, then one exercise, then feedback. You cannot see the
 * exercise while re-reading the explanation, and that is deliberate — an
 * exercise you can answer by scrolling up is a reading-comprehension test.
 *
 * WHAT HAPPENS WHEN AN ANSWER IS WRONG
 *
 * Not "wrong". First why — what specifically in what you wrote does not work —
 * then one hint, then the same question again. Miss it a second time and the
 * app stops blaming the learner: engine/pace.js calls for a re-teach, the model
 * is asked for the same idea from a different angle (a rotation, so the second
 * explanation is never a rewording of the first), and the retry is an easier
 * exercise so there is a win to be had before moving on.
 *
 * Every answered exercise is written into the course's review queue on the way
 * past. That is the only part of a lesson that outlives it.
 */

import { h, clear, announce, focusStep } from '../core/dom.js';
import * as store from '../core/store.js';
import * as md from '../core/md.js';
import * as pace from '../engine/pace.js';
import * as review from '../engine/review.js';
import { writeLesson, gradeAnswer, reteachStep } from '../ai/tutor.js';
import { demoCourse, gradeLocally, demoReteach } from '../data/demo.js';
import { waiting, errorBox, steps as stepBar } from './shell.js';

export function render(root, ctx, opts) {
  const courseId = (opts && opts.courseId) || store.get().current;
  const course = store.courseById(courseId);
  if (!course) { ctx.go('welcome'); return; }
  const lessonId = (opts && opts.lessonId) || (pace.nextLesson(course) || {}).id;
  const index = course.lessons.findIndex((l) => l.id === lessonId);
  if (index < 0) { ctx.go('plan', { courseId }); return; }

  const s = {
    course,
    index,
    lesson: course.lessons[index],
    body: course.lessons[index].body,
    stepIdx: Math.min(course.lessons[index].pos || 0, 99),
    phase: 'explain',
    attempts: 1,
    picked: '',
    typed: '',
    feedback: null,
    reteach: null,
    exercise: null,
    hintShown: false,
    revealed: false,
  };

  if (!s.body) restoreOrFetch();
  else { s.stepIdx = Math.min(s.stepIdx, s.body.steps.length - 1); begin(); }

  /**
   * Opening a lesson marks it in progress, so the plan screen and the welcome
   * screen agree with each other about where the learner is.
   */
  function begin() {
    if (s.lesson.status !== 'done') save((l) => { l.status = 'doing'; });
    paint();
  }

  /*
   * A demo lesson's text was never generated, so it is never regenerated: if
   * storage pressure dropped its body (see core/store.js), the hand-written
   * copy is still in the source and costs nothing to put back. Only a real
   * course has to ask a model.
   */
  function restoreOrFetch() {
    if (s.course.demo) {
      const fresh = demoCourse(s.course.id).lessons.find((l) => l.id === s.lesson.id);
      if (fresh && fresh.body) {
        s.body = fresh.body;
        s.stepIdx = Math.min(s.stepIdx, s.body.steps.length - 1);
        save((l) => { l.body = fresh.body; l.shed = false; });
        begin();
        return;
      }
    }
    fetchLesson();
  }

  /* ---------------------------------------------------------------- *
   * Getting the lesson written
   * ---------------------------------------------------------------- */

  async function fetchLesson() {
    clear(root);
    ctx.bar({ title: s.lesson.title, back: () => ctx.go('plan', { courseId }) });
    root.appendChild(h('section.hero-in', { style: { paddingTop: '18px' } },
      h('div.eyebrow', `שיעור ${index + 1} מתוך ${course.lessons.length}`),
      h('h2', s.lesson.title),
      s.lesson.aim ? h('p.sub', s.lesson.aim) : null,
      waiting('כותב את השיעור — זה לוקח בערך חצי דקה…'),
      s.lesson.shed
        ? h('div.note', 'את השיעור הזה כבר עברת. הטקסט המלא נמחק כשנגמר המקום בדפדפן, '
          + 'אז הוא נכתב עכשיו מחדש — התרגילים והתשובות שלך נשמרו.')
        : null,
    ));

    try {
      const body = await writeLesson({ course, lesson: s.lesson, index, signal: ctx.signal() });
      if (ctx.stale()) return;
      s.body = body;
      s.stepIdx = 0;
      save((l) => { l.body = body; l.status = 'doing'; l.pos = 0; l.shed = false; });
      paint();
    } catch (e) {
      if (ctx.stale() || (e && e.kind === 'aborted')) return;
      clear(root);
      ctx.bar({ title: s.lesson.title, back: () => ctx.go('plan', { courseId }) });
      root.appendChild(h('section.hero-in', { style: { paddingTop: '18px' } },
        h('h2', 'השיעור לא נכתב'),
        errorBox(e, [
          h('button.btn.primary', { onclick: fetchLesson }, 'נסה שוב'),
          e && e.kind === 'no_key' ? h('button.btn', { onclick: () => ctx.go('settings') }, 'להגדרות') : null,
          h('button.btn.ghost', { onclick: () => ctx.go('plan', { courseId }) }, 'לתוכנית'),
        ]),
      ));
    }
  }

  /** Writes through to the stored course and keeps the local copy in step. */
  function save(fn) {
    const updated = store.updateCourse(courseId, (c) => {
      const lesson = c.lessons[index];
      fn(lesson, c);
      return c;
    });
    if (updated) {
      s.course = updated;
      s.lesson = updated.lessons[index];
    }
  }

  /* ---------------------------------------------------------------- *
   * Painting
   * ---------------------------------------------------------------- */

  function step() { return s.body.steps[s.stepIdx]; }
  function exercise() { return s.exercise || step().exercise; }

  function frame(children) {
    clear(root);
    ctx.bar({ title: s.lesson.title, back: () => ctx.go('plan', { courseId }) });
    const section = h('section.hero-in', { style: { paddingTop: '16px' } },
      h('div.eyebrow', `שיעור ${index + 1} · צעד ${s.stepIdx + 1} מתוך ${s.body.steps.length}`),
      stepBar(s.body.steps.length, s.stepIdx),
      children,
    );
    root.appendChild(section);
    return section;
  }

  function paint() {
    if (s.phase === 'explain') return paintExplain();
    if (s.phase === 'example') return paintExample();
    if (s.phase === 'exercise') return paintExercise();
    if (s.phase === 'feedback') return paintFeedback();
    if (s.phase === 'reteach') return paintReteach();
    if (s.phase === 'summary') return paintSummary();
    return paintExplain();
  }

  function paintExplain() {
    const st = step();
    const card = h('div.card',
      h('span.tag.explain', 'הסבר'),
      h('h3', { style: { marginTop: '10px' } }, st.title),
      md.render(st.explain, 'teach'),
      st.keyPoint ? h('div.keypoint', h('b', 'מה שכדאי לזכור: '), md.inline(st.keyPoint)) : null,
    );
    frame([
      s.stepIdx === 0 && s.body.intro ? h('p.sub', { style: { marginBottom: '6px' } }, s.body.intro) : null,
      card,
      h('div.dock', h('div.toolbar',
        h('button.btn.primary.wide', {
          onclick: () => { s.phase = 'example'; paint(); },
        }, 'הבנתי — תראה לי דוגמה'))),
    ]);
    focusStep(card);
  }

  function paintExample() {
    const st = step();
    const card = h('div.card',
      h('span.tag.example', 'דוגמה'),
      h('h3', { style: { marginTop: '10px' } }, st.title),
      md.render(st.example, 'teach'),
      st.walk.length
        ? h('ol.walk', st.walk.map((w) => h('li', md.inline(w))))
        : null,
    );
    frame([
      card,
      h('div.dock', h('div.toolbar',
        h('button.btn.ghost', { onclick: () => { s.phase = 'explain'; paint(); } }, 'להסבר'),
        h('button.btn.primary', {
          onclick: () => { s.phase = 'exercise'; s.hintShown = false; paint(); },
        }, 'לתרגיל ←'))),
    ]);
    focusStep(card);
  }

  function paintExercise() {
    const ex = exercise();
    const card = h('div.card');
    card.appendChild(h('span.tag.exercise', s.exercise ? 'תרגיל קל יותר' : 'תרגיל'));
    card.appendChild(h('h3', { style: { marginTop: '10px' } }, 'תורך'));
    card.appendChild(md.render(ex.prompt, 'teach'));

    let submit;
    const typed = h('textarea.textarea', {
      placeholder: 'התשובה שלך, במילים שלך.',
      'aria-label': ex.prompt,
      onkeydown: (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); go(); }
      },
    });
    typed.value = s.typed;

    const choiceBox = h('div.choices', (ex.choices || []).map((c, i) => h('button.choice', {
      type: 'button',
      'aria-pressed': c === s.picked ? 'true' : 'false',
      onclick: () => {
        s.picked = c;
        for (const node of choiceBox.children) node.setAttribute('aria-pressed', 'false');
        choiceBox.children[i].setAttribute('aria-pressed', 'true');
        if (submit) submit.disabled = false;
      },
    }, h('span.mk', String.fromCharCode(1488 + i)), h('span', c))));

    card.appendChild(ex.kind === 'choice' ? choiceBox : typed);

    const hintSlot = h('div');
    if (s.hintShown) hintSlot.appendChild(h('div.note', h('b', 'רמז: '), md.inline(ex.hint)));
    card.appendChild(hintSlot);

    if (s.attempts > 1) {
      card.appendChild(h('div.fhint', { style: { marginTop: '10px' } },
        `ניסיון ${s.attempts}. קח את הזמן.`));
    }

    function go() {
      const answer = ex.kind === 'choice' ? s.picked : typed.value.trim();
      if (!answer) { (ex.kind === 'choice' ? choiceBox : typed).focus(); return; }
      s.typed = ex.kind === 'choice' ? '' : answer;
      grade(answer);
    }

    submit = h('button.btn.primary', {
      onclick: go,
      disabled: ex.kind === 'choice' && !s.picked,
    }, 'בדוק את התשובה');

    frame([
      card,
      h('div.dock', h('div.toolbar',
        h('button.btn.ghost.sm', {
          onclick: () => {
            if (s.hintShown) return;
            s.hintShown = true;
            clear(hintSlot);
            hintSlot.appendChild(h('div.note', h('b', 'רמז: '), md.inline(ex.hint)));
            announce(`רמז: ${ex.hint}`);
          },
        }, 'רמז'),
        h('button.btn.ghost.sm', {
          onclick: () => { s.revealed = true; grade('(לא ידעתי)', 'wrong'); },
        }, 'לא יודע'),
        submit,
      )),
    ]);
    focusStep(card);
  }

  /* ---------------------------------------------------------------- *
   * Grading
   * ---------------------------------------------------------------- */

  async function grade(answer, forced) {
    const ex = exercise();
    const st = step();

    if (forced) {
      // "I don't know" is not a wrong answer to be reasoned about; it is a
      // request for the answer. No model call, no pretending to have read it.
      finishGrade({
        verdict: 'wrong',
        opening: 'זה בסדר — עדיף לומר שלא יודעים מאשר לנחש.',
        why: ex.why || st.keyPoint || 'הרעיון הזה עוד לא ישב.',
        hint: ex.hint,
        modelAnswer: ex.answer,
        mastery: 15,
      }, answer);
      return;
    }

    if (s.course.demo) {
      finishGrade(gradeLocally(ex, answer), answer);
      return;
    }

    const card = h('div.card', waiting('בודק את התשובה…'));
    frame([card]);

    try {
      const fb = await gradeAnswer({
        course: s.course,
        lessonTitle: s.lesson.title,
        step: { ...st, exercise: ex },
        answer,
        signal: ctx.signal(),
      });
      if (ctx.stale()) return;
      finishGrade(fb, answer);
    } catch (e) {
      if (ctx.stale() || (e && e.kind === 'aborted')) return;
      frame([
        h('div.card',
          h('h3', 'לא הצלחתי לבדוק'),
          errorBox(e, [
            h('button.btn.primary', { onclick: () => grade(answer) }, 'נסה שוב'),
            h('button.btn.ghost', { onclick: () => { s.phase = 'exercise'; paint(); } }, 'חזרה לתרגיל'),
          ])),
      ]);
    }
  }

  function finishGrade(fb, answer) {
    const st = step();
    const ex = exercise();
    s.feedback = { ...fb, answer };

    // The record: what was asked, what came back, and the label the tutor uses
    // later to remember what this learner finds hard.
    save((lesson, c) => {
      lesson.results = (lesson.results || []).concat([{
        stepId: st.id,
        verdict: fb.verdict,
        mastery: fb.mastery,
        attempts: s.attempts,
        label: st.title,
        at: Date.now(),
      }]);
      lesson.pos = s.stepIdx;
      c.review = review.put(c.review, review.itemFrom({
        course: c, lesson, step: st, exercise: ex, verdict: fb.verdict, attempts: s.attempts,
      }));
    });

    s.phase = 'feedback';
    announce(fb.verdict === 'correct' ? 'נכון' : (fb.verdict === 'partly' ? 'חלקית' : 'לא נכון'));
    paint();
  }

  function paintFeedback() {
    const fb = s.feedback;
    const ex = exercise();
    const st = step();
    const last = s.stepIdx >= s.body.steps.length - 1;

    const verdicts = pace.allVerdicts(s.course);
    const decision = pace.decide({
      verdict: fb.verdict,
      attempts: s.attempts,
      mastery: fb.mastery,
      recentVerdicts: verdicts,
      stepsLeft: s.body.steps.length - 1 - s.stepIdx,
    });

    const head = { correct: 'נכון', partly: 'חלקית', wrong: 'עוד לא' }[fb.verdict];
    const reveal = fb.verdict === 'correct' || s.attempts >= 2 || s.revealed
      || decision.action === 'reteach';

    const card = h('div.card',
      h('div', { class: `verdict ${fb.verdict}`, style: { marginTop: '0' } },
        h('div.vhead', h('span', { 'aria-hidden': 'true' },
          fb.verdict === 'correct' ? '✓' : (fb.verdict === 'partly' ? '≈' : '×')), h('span', head)),
        fb.opening ? h('p', md.inline(fb.opening)) : null,
        h('p', md.inline(fb.why)),
        fb.verdict !== 'correct' && fb.hint
          ? h('div.hint', h('b', 'רמז: '), md.inline(fb.hint))
          : null,
      ),
      ex.kind === 'choice' && fb.verdict !== 'correct'
        ? h('div.choices', ex.choices.map((c) => h('button.choice', {
          type: 'button', disabled: true,
          class: c === ex.answer && reveal ? 'right' : (c === fb.answer ? 'picked-wrong' : ''),
        }, h('span.mk', c === ex.answer && reveal ? '✓' : (c === fb.answer ? '×' : '·')), h('span', c))))
        : null,
      reveal && fb.modelAnswer
        ? h('div.note', h('b', 'התשובה: '), md.inline(fb.modelAnswer))
        : null,
      fb.local
        ? h('div.fhint', 'בקורס ההדגמה הבדיקה היא השוואת טקסט, לא קריאה של המורה. '
          + 'עם מפתח API המורה קורא מה שכתבת ומגיב לזה.')
        : null,
    );

    const actions = [];
    if (decision.action === 'retry') {
      actions.push(h('button.btn.primary', {
        onclick: () => {
          s.attempts += 1;
          s.hintShown = true;
          s.picked = '';
          s.phase = 'exercise';
          paint();
        },
      }, 'נסה שוב'));
      actions.push(h('button.btn.ghost', { onclick: askReteach }, 'הסבר לי אחרת'));
    } else if (decision.action === 'reteach') {
      actions.push(h('button.btn.primary', { onclick: askReteach }, 'הסבר לי אחרת'));
      actions.push(h('button.btn.ghost', { onclick: () => advance(last) },
        last ? 'המשך לסיכום' : 'המשך בכל זאת'));
    } else {
      actions.push(h('button.btn.primary', { onclick: () => advance(last) },
        last ? 'לסיכום השיעור' : 'הצעד הבא ←'));
      if (decision.action === 'fast') {
        actions.push(h('button.btn.ghost', {
          onclick: () => { finishLesson(true); },
        }, 'אני איתך — דלג לסוף'));
      }
    }

    frame([
      card,
      decision.action === 'fast'
        ? h('div.ok', { role: 'status' }, 'שלוש נכונות ברצף. אם זה קל מדי — אפשר לדלג קדימה.')
        : null,
      h('div.dock', h('div.toolbar', actions)),
    ]);
    focusStep(card);
  }

  function advance(last) {
    if (last) { finishLesson(false); return; }
    s.stepIdx += 1;
    s.phase = 'explain';
    s.attempts = 1;
    s.picked = '';
    s.typed = '';
    s.feedback = null;
    s.exercise = null;
    s.reteach = null;
    s.hintShown = false;
    s.revealed = false;
    save((l) => { l.pos = s.stepIdx; });
    paint();
  }

  /* ---------------------------------------------------------------- *
   * The same idea, a second way
   * ---------------------------------------------------------------- */

  async function askReteach() {
    const st = step();

    if (s.course.demo) {
      const pre = demoReteach(st);
      if (pre) { s.reteach = pre; s.phase = 'reteach'; paint(); return; }
    }

    const card = h('div.card', waiting('חושב על דרך אחרת להסביר את זה…'));
    frame([card]);

    const style = pace.nextStyle(s.course.reteaches || 0);
    try {
      const out = await reteachStep({
        course: s.course,
        step: st,
        answer: s.feedback ? s.feedback.answer : '',
        feedback: s.feedback ? s.feedback.why : '',
        style,
        signal: ctx.signal(),
      });
      if (ctx.stale()) return;
      s.reteach = out;
      save((l, c) => { c.reteaches = (c.reteaches || 0) + 1; });
      s.phase = 'reteach';
      paint();
    } catch (e) {
      if (ctx.stale() || (e && e.kind === 'aborted')) return;
      frame([
        h('div.card',
          h('h3', 'לא הצלחתי לנסח מחדש'),
          errorBox(e, [
            h('button.btn.primary', { onclick: askReteach }, 'נסה שוב'),
            h('button.btn.ghost', { onclick: () => { s.phase = 'feedback'; paint(); } }, 'חזרה למשוב'),
          ])),
      ]);
    }
  }

  function paintReteach() {
    const r = s.reteach;
    const styleHe = { analogy: 'דרך אנלוגיה', steps: 'שלב אחרי שלב', concrete: 'עם דוגמה קונקרטית' };
    const card = h('div.card',
      h('span.tag.explain', `שוב, ${styleHe[r.style] || 'אחרת'}`),
      h('h3', { style: { marginTop: '10px' } }, step().title),
      md.render(r.text, 'teach'),
      r.example ? md.render(r.example, 'teach') : null,
      r.keyPoint ? h('div.keypoint', h('b', 'מה שכדאי לזכור: '), md.inline(r.keyPoint)) : null,
    );

    frame([
      card,
      h('div.dock', h('div.toolbar',
        r.easier
          ? h('button.btn.primary.wide', {
            onclick: () => {
              s.exercise = r.easier;
              s.attempts = 1;
              s.picked = '';
              s.typed = '';
              s.hintShown = false;
              s.revealed = false;
              s.phase = 'exercise';
              paint();
            },
          }, 'עכשיו תרגיל קל יותר')
          : h('button.btn.primary.wide', {
            onclick: () => advance(s.stepIdx >= s.body.steps.length - 1),
          }, 'המשך'),
      )),
    ]);
    focusStep(card);
  }

  /* ---------------------------------------------------------------- *
   * The end of a lesson
   * ---------------------------------------------------------------- */

  function finishLesson(skipped) {
    save((l) => {
      l.status = 'done';
      l.doneAt = Date.now();
      l.pos = 0;
      l.skipped = !!skipped;
    });
    s.phase = 'summary';
    announce('השיעור הושלם');
    paint();
  }

  function paintSummary() {
    const c = store.courseById(courseId) || s.course;
    const results = (c.lessons[index].results || []);
    const right = results.filter((r) => r.verdict === 'correct').length;
    const nextLesson = c.lessons[index + 1] || null;
    const dueSoon = (c.review || []).length;

    clear(root);
    ctx.bar({ title: s.lesson.title, back: () => ctx.go('plan', { courseId }) });
    root.appendChild(h('section.hero-in', { style: { paddingTop: '18px' } },
      h('div.eyebrow', 'סיכום השיעור'),
      h('h2', s.body.title),

      h('div.card',
        h('h3', 'מה למדנו כאן'),
        s.body.summary.length
          ? h('ul.bullets', s.body.summary.map((b) => h('li', md.inline(b))))
          : h('ul.bullets', s.body.steps.map((st) => h('li', md.inline(st.keyPoint || st.title)))),
        results.length ? h('div.kpis',
          h('div.kpi.mint', h('b', `${right}/${results.length}`), h('span', 'תרגילים נכונים')),
          h('div.kpi.violet', h('b', String(s.body.steps.length)), h('span', 'צעדים')),
          h('div.kpi', h('b', String(dueSoon)), h('span', 'בתור לחזרה')),
        ) : null,
      ),

      h('div.card.flat',
        h('h3', 'הצעד הבא'),
        h('p.lead', s.body.next || (nextLesson
          ? `השיעור הבא: ${nextLesson.title}`
          : 'סיימת את כל השיעורים בקורס הזה.')),
        h('div.toolbar',
          nextLesson
            ? h('button.btn.primary', {
              onclick: () => ctx.go('lesson', { courseId, lessonId: nextLesson.id }),
            }, `לשיעור הבא: ${nextLesson.title}`)
            : h('button.btn.primary', { onclick: () => ctx.go('plan', { courseId }) }, 'לסיכום הקורס'),
          h('button.btn.ghost', { onclick: () => ctx.go('plan', { courseId }) }, 'לתוכנית'),
        ),
      ),

      h('div.note',
        'התרגילים מהשיעור הזה יחזרו אליך בעוד יום-יומיים, ואז בהפרשים גדלים. '
        + 'זה החלק שקובע אם תזכור את זה בעוד חודש, והוא לא עולה כלום.'),
    ));
  }
}
