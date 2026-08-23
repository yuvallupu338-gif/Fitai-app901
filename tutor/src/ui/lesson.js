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

import { h, clear, announce, focusStep, modal } from '../core/dom.js';
import * as store from '../core/store.js';
import * as md from '../core/md.js';
import * as pace from '../engine/pace.js';
import * as review from '../engine/review.js';
import { writeLesson, gradeAnswer, reteachStep, askQuestion } from '../ai/tutor.js';
import { demoCourse, gradeLocally, demoReteach } from '../data/demo.js';
import * as client from '../ai/client.js';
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
    // A stored position from an older or hand-edited state must not index
    // outside the lesson it belongs to; it is clamped again once the body is
    // in hand and its real length is known.
    stepIdx: Math.max(0, Math.min(course.lessons[index].pos || 0, 99)),
    phase: 'explain',
    attempts: 1,
    // Attempts within the current exercise reset when a re-teach hands over an
    // easier one; this does not. It is what the review schedule reads, so an
    // idea that took two explanations and three tries does not come back in
    // three days as though it were understood first time.
    stepTries: 0,
    picked: '',
    typed: '',
    feedback: null,
    reteach: null,
    exercise: null,
    hintShown: false,
    revealed: false,
    // Set only when the learner takes the offer to jump ahead; read by the
    // summary so it describes the lesson they had rather than the one written.
    skippedFrom: 0,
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
      save((l) => {
        l.body = body;
        // A finished lesson whose text was shed and is now being re-read is
        // still finished. Flipping it back to 'doing' would take a percentage
        // point off a course somebody had completed.
        if (l.status !== 'done') l.status = 'doing';
        l.pos = 0;
        l.shed = false;
      });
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

  /*
   * THE ONE PLACE THE LEARNER LEADS.
   *
   * Every other control on this screen moves the lesson forward on the tutor's
   * terms, which is what makes this a course rather than a chat window. But a
   * lesson you cannot interrupt with "wait, why?" is a video. So there is one
   * link, on every teaching screen, and it takes one question — answered short,
   * and then straight back to where you were.
   */
  function questionLink() {
    return h('div', { style: { marginTop: '12px', textAlign: 'center' } },
      h('button.linkbtn', { onclick: openQuestion }, 'משהו לא ברור? שאל את המורה'));
  }

  function openQuestion() {
    const box = h('div');
    const close = modal(box, { label: 'שאלה למורה' });
    paintAsk();

    function paintAsk() {
      clear(box);
      const ta = h('textarea#question.textarea', {
        placeholder: 'למשל: למה זה לא עובד עם מספרים? מה ההבדל בין זה לבין…',
        'aria-label': 'השאלה שלך',
      });
      box.appendChild(h('h3', 'מה לא ברור?'));
      box.appendChild(h('p.lead', 'שאלה אחת, במילים שלך. התשובה תהיה קצרה, ואז חוזרים לשיעור.'));
      box.appendChild(ta);

      if (!client.anyKey()) {
        // A canned course has canned lessons; it has no canned answers, and
        // pretending otherwise would be the app inventing one.
        box.appendChild(h('div.note',
          'לשאלות צריך מודל — אין תשובות כתובות מראש. הזן מפתח API בהגדרות ותוכל לשאול '
          + 'בכל שלב, גם בקורס ההדגמה.'));
        box.appendChild(h('div.toolbar', { style: { marginTop: '12px' } },
          h('button.btn.ghost', { onclick: close }, 'סגור'),
          h('button.btn.primary', { onclick: () => { close(); ctx.go('settings'); } }, 'להגדרות')));
        return;
      }

      box.appendChild(h('div.toolbar', { style: { marginTop: '14px' } },
        h('button.btn.ghost', { onclick: close }, 'לא משנה'),
        h('button.btn.primary', { onclick: () => send(ta.value.trim()) }, 'שאל')));
      ta.focus();
    }

    async function send(question) {
      if (!question) return;
      clear(box);
      box.appendChild(h('h3', 'שאלה'));
      box.appendChild(h('p.lead', question));
      box.appendChild(waiting('חושב על תשובה…'));

      try {
        const out = await askQuestion({
          course: s.course,
          lessonTitle: s.lesson.title,
          step: step(),
          question,
          signal: ctx.signal(),
        });
        if (ctx.stale()) { close(); return; }
        paintAnswer(question, out);
      } catch (e) {
        if (ctx.stale() || (e && e.kind === 'aborted')) { close(); return; }
        clear(box);
        box.appendChild(h('h3', 'לא הצלחתי לענות'));
        box.appendChild(errorBox(e, [
          h('button.btn.primary', { onclick: () => send(question) }, 'נסה שוב'),
          h('button.btn.ghost', { onclick: close }, 'סגור'),
        ]));
      }
    }

    function paintAnswer(question, out) {
      clear(box);
      box.appendChild(h('span.tag.explain', 'תשובה'));
      box.appendChild(h('h3', { style: { marginTop: '10px' } }, question));
      box.appendChild(md.render(out.text, 'teach'));
      if (out.example) box.appendChild(md.render(out.example, 'teach'));
      if (out.relevance === 'ahead') {
        box.appendChild(h('div.note', 'שאלת קדימה — נגיע לזה בהמשך הקורס, וזה סימן טוב.'));
      } else if (out.relevance === 'off_topic') {
        box.appendChild(h('div.note', 'זה קצת מחוץ לקורס הזה. אם זה מעניין אותך — שווה נושא משלו.'));
      }
      box.appendChild(h('div.toolbar', { style: { marginTop: '14px' } },
        h('button.btn.ghost', { onclick: () => paintAsk() }, 'עוד שאלה'),
        h('button.btn.primary', { onclick: close }, 'תודה — נמשיך')));
      announce('התקבלה תשובה');
    }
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
      questionLink(),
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
      questionLink(),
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

    const choiceBox = h('div.choices', {
      role: 'group', 'aria-label': ex.prompt,
    }, (ex.choices || []).map((c, i) => h('button.choice', {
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

    const hintBtn = h('button.btn.ghost.sm', {
      disabled: s.hintShown,
      onclick: () => {
        s.hintShown = true;
        hintBtn.disabled = true;
        clear(hintSlot);
        hintSlot.appendChild(h('div.note', h('b', 'רמז: '), md.inline(ex.hint)));
        announce(`רמז: ${ex.hint}`);
      },
    }, 'רמז');

    frame([
      card,
      questionLink(),
      h('div.dock', h('div.toolbar',
        hintBtn,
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
        asked: true,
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
    s.stepTries += 1;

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
        course: c, lesson, step: st, exercise: ex, verdict: fb.verdict, attempts: s.stepTries,
      }));
    });

    s.phase = 'feedback';
    announce(fb.asked
      ? 'הנה התשובה'
      : (fb.verdict === 'correct' ? 'נכון' : (fb.verdict === 'partly' ? 'חלקית' : 'לא נכון')));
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

    /*
     * "I don't know" is not a first miss. The answer is on the screen, so
     * offering "try again" would be asking somebody to type back what they
     * are looking at. What they need is the other explanation.
     */
    if (s.revealed && decision.action === 'retry') {
      decision.action = 'reteach';
      decision.why = 'ביקש לראות את התשובה';
    }

    /*
     * Saying "I don't know" is recorded as a miss, because for the review
     * schedule that is exactly what it is. It is not DRAWN as one: a red card
     * for somebody who was honest rather than wrong teaches them to guess
     * next time.
     */
    const tone = fb.asked ? 'partly' : fb.verdict;
    const head = fb.asked
      ? 'ביקשת לראות'
      : { correct: 'נכון', partly: 'חלקית', wrong: 'עוד לא' }[fb.verdict];
    const reveal = fb.verdict === 'correct' || s.attempts >= 2 || s.revealed
      || decision.action === 'reteach';

    const card = h('div.card',
      h('div', { class: `verdict ${tone}`, style: { marginTop: '0' } },
        h('div.vhead', h('span', { 'aria-hidden': 'true' },
          tone === 'correct' ? '✓' : (tone === 'partly' ? '≈' : '×')), h('span', head)),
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
          onclick: () => { finishLesson(s.stepIdx + 1); },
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
    if (last) { finishLesson(); return; }
    s.stepIdx += 1;
    s.phase = 'explain';
    s.attempts = 1;
    s.stepTries = 0;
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
      questionLink(),
      h('div.dock', h('div.toolbar',
        /*
         * When the model returned no easier exercise, the learner goes back to
         * the original one rather than straight on. They have just been given a
         * second explanation and missed twice; moving them forward with nothing
         * checked is the moment a course stops knowing whether it is working.
         */
        h('button.btn.primary.wide', {
          onclick: () => {
            s.exercise = r.easier || null;
            s.attempts = 1;
            s.picked = '';
            s.typed = '';
            s.hintShown = false;
            s.revealed = false;
            s.phase = 'exercise';
            paint();
          },
        }, r.easier ? 'עכשיו תרגיל קל יותר' : 'בוא ננסה את התרגיל שוב'),
      )),
    ]);
    focusStep(card);
  }

  /* ---------------------------------------------------------------- *
   * The end of a lesson
   * ---------------------------------------------------------------- */

  /**
   * Ends the lesson.
   *
   * `skippedFrom` is the index of the first step that was never shown, when
   * the learner took the offer to jump ahead. It is stored rather than
   * forgotten, because a lesson that skipped two steps must not summarise them
   * as things "we learned here" — the summary reads that number and says what
   * actually happened, and the plan screen can still send them back.
   */
  function finishLesson(skippedFrom) {
    const from = Number.isFinite(skippedFrom) ? skippedFrom : s.body.steps.length;
    save((l) => {
      l.status = 'done';
      l.doneAt = Date.now();
      l.pos = 0;
      l.skippedFrom = from < s.body.steps.length ? from : 0;
    });
    s.skippedFrom = from;
    s.phase = 'summary';
    announce('השיעור הושלם');
    paint();
  }

  function paintSummary() {
    const c = store.courseById(courseId) || s.course;
    const results = (c.lessons[index].results || []);
    /*
     * Steps solved, not answers given.
     *
     * `results` holds one row per ATTEMPT, so somebody who got both exercises
     * right — one of them on the second try — was shown "2/3 correct" for a
     * lesson they had fully solved. What the learner wants to know at the end
     * of a lesson is how much of it they now have, and that is a count of
     * steps.
     */
    const solved = new Set(results.filter((r) => r.verdict === 'correct').map((r) => r.stepId));
    const seen = s.skippedFrom && s.skippedFrom < s.body.steps.length
      ? s.skippedFrom
      : s.body.steps.length;
    const right = solved.size;
    const skipped = s.body.steps.length - seen;
    const nextLesson = c.lessons[index + 1] || null;
    const dueSoon = (c.review || []).length;

    clear(root);
    ctx.bar({ title: s.lesson.title, back: () => ctx.go('plan', { courseId }) });
    root.appendChild(h('section.hero-in', { style: { paddingTop: '18px' } },
      h('div.eyebrow', 'סיכום השיעור'),
      h('h2', s.body.title),

      h('div.card',
        h('h3', 'מה למדנו כאן'),
        // A skipped lesson summarises what was actually taught, not what the
        // model wrote for the parts nobody saw.
        skipped > 0
          ? h('ul.bullets', s.body.steps.slice(0, seen).map((st) => h('li', md.inline(st.keyPoint || st.title))))
          : (s.body.summary.length
            ? h('ul.bullets', s.body.summary.map((b) => h('li', md.inline(b))))
            : h('ul.bullets', s.body.steps.map((st) => h('li', md.inline(st.keyPoint || st.title))))),
        skipped > 0
          ? h('div.note', `דילגת על ${skipped} ${skipped === 1 ? 'צעד' : 'צעדים'} בשיעור הזה. `
            + 'אפשר לחזור אליהם מהתוכנית בכל רגע — הם עדיין כתובים.')
          : null,
        results.length ? h('div.kpis',
          h('div.kpi.mint', h('b', `${right}/${seen}`), h('span', 'צעדים שפתרת')),
          h('div.kpi.violet', h('b', String(results.length)), h('span', 'תשובות')),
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
