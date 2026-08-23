#!/usr/bin/env node
/*
 * tutor-smoke.mjs — drives the tutor in a real browser.
 *
 * The audit proves the containment layer holds. This proves the app built on
 * top of it actually teaches: that a lesson advances explanation → example →
 * exercise and never shows two of them at once, that a wrong answer produces a
 * reason and a hint rather than a verdict, that a second miss offers a
 * different explanation, that finishing a lesson fills the review queue, and
 * that all of it survives a reload.
 *
 * It runs twice over: once on the hand-written demo course with no key at all,
 * and once on a generated course with the vendor stubbed at the network layer,
 * so the real request-building, the real normaliser and the real screens are
 * all exercised without a cent being spent.
 *
 * Usage:
 *   NODE_PATH=/opt/node22/lib/node_modules node tools/tutor-smoke.mjs
 *   ... --shots     also writes screenshots to dist/shots
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { resolve, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join('/opt/node22/lib/node_modules/', 'x.js'));
const { chromium } = require('playwright');

const SHOTS = process.argv.includes('--shots');
const SHOT_DIR = resolve(ROOT, 'dist/shots');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

const failures = [];
const VERBOSE = process.argv.includes('--verbose');
const check = (cond, msg) => {
  if (!cond) { failures.push(msg); if (VERBOSE) console.error(`  x ${msg}`); }
  else if (VERBOSE) console.log(`  . ${msg}`);
};

async function serve() {
  const server = createServer(async (req, res) => {
    try {
      const url = decodeURIComponent(req.url.split('?')[0]);
      const path = resolve(ROOT, `.${url.endsWith('/') ? `${url}index.html` : url}`);
      if (!path.startsWith(ROOT)) { res.writeHead(403).end(); return; }
      const body = await readFile(path);
      res.writeHead(200, { 'content-type': MIME[extname(path)] || 'application/octet-stream' });
      res.end(body);
    } catch (e) {
      res.writeHead(404).end('not found');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port };
}

/* ------------------------------------------------------------------ *
 * The stubbed vendor
 * ------------------------------------------------------------------ */

/*
 * One canned reply per tool, in the vendor's real wire shape. The grade replies
 * are a sequence rather than a constant, because the point of the second half
 * of this test is what the app does after two misses.
 */
const gradeQueue = [];
const seenRequests = [];

function toolReply(name, input) {
  return { content: [{ type: 'tool_use', name, input }] };
}

function stubReply(body) {
  const tool = body.tool_choice.name;
  seenRequests.push({ tool, body });

  if (tool === 'ask_placement') {
    return toolReply(tool, {
      subject: 'גיטרה למתחילים',
      questions: [
        { q: 'ניגנת פעם בכלי מיתר?', kind: 'choice', choices: ['אף פעם', 'קצת'], probes: 'רקע' },
        { q: 'מה תרצה לנגן בעוד חודש?', kind: 'open' },
      ],
    });
  }
  if (tool === 'plan_course') {
    return toolReply(tool, {
      level: 'beginner',
      read: 'אין לך רקע, ואתה רוצה לנגן שיר שלם.',
      goal: 'לנגן שיר בארבעה אקורדים בלי לעצור.',
      lessons: [
        { title: 'איך מחזיקים את הגיטרה', aim: 'ישיבה ואחיזה נכונה', minutes: 8 },
        { title: 'האקורד הראשון', aim: 'לנגן Em נקי', minutes: 10 },
      ],
    });
  }
  if (tool === 'write_lesson') {
    return toolReply(tool, {
      title: 'איך מחזיקים את הגיטרה',
      intro: 'לפני כל צליל — איך יושבים.',
      steps: [
        {
          title: 'הישיבה',
          /*
           * A lesson that talks about markup, and a lesson that has been
           * talked into carrying markup, are the same bytes. Both must arrive
           * as visible text: the app's safety here is textContent, not
           * escaping, and this is what proves it in a real browser.
           */
          explain: 'הגיטרה נשענת על הרגל הימנית, והגב ישר. אם אתה מתכופף לראות את המיתרים, '
            + 'הכתף נסגרת והיד מאבדת טווח. '
            + '<b>לא מודגש</b> <img src=x onerror="window.__pwned=1"> '
            + '<script>window.__pwned=1</script>',
          key_point: 'הגב ישר, הגיטרה עולה אליך ולא להפך.',
          example: 'שב על כיסא בלי ידיות, שים את הגיטרה על הירך הימנית ותסתכל קדימה.',
          example_steps: ['רגליים על הרצפה', 'גיטרה על הירך', 'מבט קדימה'],
          exercise: {
            prompt: 'על איזו רגל מניחים את הגיטרה בישיבה קלאסית להתחלה?',
            kind: 'choice',
            choices: ['הימנית', 'השמאלית'],
            answer: 'הימנית',
            hint: 'זו הרגל שבצד יד הפריטה.',
            why: 'הגיטרה נשענת על הרגל שבצד יד הפריטה, כדי שהיד השנייה תגיע חופשי לגריף.',
          },
        },
      ],
      summary: ['גב ישר', 'הגיטרה על הירך הימנית'],
      next: 'עכשיו אפשר לגעת במיתרים.',
    });
  }
  if (tool === 'grade_answer') {
    return toolReply(tool, gradeQueue.shift() || {
      verdict: 'correct', opening: 'יפה.', why: 'בדיוק זה.',
      hint: '', model_answer: 'הימנית', mastery: 90,
    });
  }
  if (tool === 'answer_question') {
    return toolReply(tool, {
      answer: 'כי המשקל של הגיטרה נופל קדימה, והרגל הימנית עוצרת אותו.',
      example: 'נסה להרים את היד הימנית באוויר — אם הגיטרה נשארת במקום, הישיבה נכונה.',
      relevance: 'on_topic',
    });
  }
  if (tool === 'reteach') {
    return toolReply(tool, {
      style: 'concrete',
      text: 'תחשוב על מגש. אם תטה אותו — הכול נופל. הגיטרה זהה: היא צריכה משטח יציב, '
        + 'והירך הימנית היא המשטח.',
      example: 'נסה להניח אותה על השמאלית ותראה איך היד השנייה נחסמת.',
      key_point: 'הרגל הימנית היא המשטח היציב.',
      easier: {
        prompt: 'איזו רגל נותנת ליד השנייה להגיע חופשי לגריף?',
        kind: 'choice',
        choices: ['הימנית', 'השמאלית'],
        answer: 'הימנית',
        hint: 'זו שרחוקה מהגריף.',
        why: 'כשהגיטרה על הימנית, הזרוע השמאלית פנויה.',
      },
    });
  }
  return toolReply(tool, {});
}

/* ------------------------------------------------------------------ *
 * Page helpers
 * ------------------------------------------------------------------ */

const shot = async (page, name) => {
  if (!SHOTS) return;
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: resolve(SHOT_DIR, `tutor-${name}.png`), fullPage: true });
};

/*
 * Clicks a button by its label.
 *
 * `exact` is not a nicety. Playwright's :has-text is a SUBSTRING match, and
 * this app is in Hebrew where "לתוכנית" is a substring of "לתת לתוכנית
 * להחליט" — so the loose form once clicked "next lesson" while the test
 * believed it had clicked "back to the plan", and every assertion after it was
 * being made about the wrong screen. Any label that is a substring of another
 * button on the same screen must be exact.
 */
async function clickText(page, text, opts) {
  const o = opts || {};
  const btn = o.exact
    ? page.getByRole('button', { name: text, exact: true }).first()
    : page.locator(`button:has-text("${text}")`).first();
  try {
    await btn.waitFor({ state: 'visible', timeout: 6000 });
    await btn.click();
    return true;
  } catch (e) {
    failures.push(`${o.label || text}: button not found`);
    return false;
  }
}

const bodyText = (page) => page.locator('#app').innerText();

async function run() {
  const { server, port } = await serve();
  const base = `http://127.0.0.1:${port}/tutor/`;
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 430, height: 900 } });

  const consoleErrors = [];
  const cspViolations = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(String(e && e.message)));
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      (window.__csp = window.__csp || []).push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });

  /* ---------------------------------------------------------------- *
   * A. The demo course, with no key at all
   * ---------------------------------------------------------------- */

  await page.goto(base, { waitUntil: 'networkidle' });
  check((await bodyText(page)).includes('מה תרצה ללמוד'),
    'welcome: the topic question is the first thing on the page');
  await shot(page, '01-welcome');

  await clickText(page, 'פתח קורס הדגמה');
  await page.waitForTimeout(200);
  let text = await bodyText(page);
  check(text.includes('יסודות פייתון'), 'demo: the plan screen names the course');
  check(text.includes('משתנים'), 'demo: the lesson list is shown');
  await shot(page, '02-plan');

  await clickText(page, 'להתחיל את השיעור הראשון');
  await page.waitForTimeout(200);

  // One idea per screen: the explanation is up, and the exercise is not.
  text = await bodyText(page);
  check(text.includes('הסבר'), 'lesson: the explanation comes first');
  check(!text.includes('תורך'), 'lesson: the exercise is NOT visible while explaining');
  check((await page.locator('textarea').count()) === 0,
    'lesson: no answer box on the explanation screen — an exercise you can answer by '
    + 'scrolling up is a reading test');
  await shot(page, '03-explain');

  await clickText(page, 'תראה לי דוגמה');
  await page.waitForTimeout(150);
  text = await bodyText(page);
  check(text.includes('דוגמה'), 'lesson: the example follows the explanation');
  check((await page.locator('pre.block').count()) >= 1, 'lesson: fenced code renders as a code block');
  check((await page.locator('pre.block').first().evaluate((n) => getComputedStyle(n).direction)) === 'ltr',
    'lesson: code stays left-to-right inside a right-to-left page');
  await shot(page, '04-example');

  await clickText(page, 'לתרגיל');
  await page.waitForTimeout(150);
  text = await bodyText(page);
  check(text.includes('תורך'), 'lesson: the exercise follows the example');
  check(!text.includes('מה שכדאי לזכור'), 'lesson: the explanation is gone while answering');
  await shot(page, '05-exercise');

  // A wrong answer, first: a reason and a hint, never a bare verdict.
  await page.locator('textarea').first().fill('אין לי מושג');
  await clickText(page, 'בדוק את התשובה');
  await page.waitForTimeout(250);
  text = await bodyText(page);
  check(text.includes('עוד לא'), 'wrong answer: the verdict is stated');
  check(text.includes('רמז'), 'wrong answer: a hint is offered');
  const verdictBody = await page.locator('.verdict p').allInnerTexts();
  check(verdictBody.join(' ').trim().length > 25,
    'wrong answer: there is an actual explanation, not just the word');
  check(await page.locator('button:has-text("נסה שוב")').count() > 0,
    'wrong answer: the first miss earns another try, not the answer');
  await shot(page, '06-wrong');

  await clickText(page, 'נסה שוב');
  await page.waitForTimeout(150);
  await page.locator('textarea').first().fill('lucky = 7');
  await clickText(page, 'בדוק את התשובה');
  await page.waitForTimeout(250);
  text = await bodyText(page);
  check(text.includes('נכון'), 'right answer: marked correct');
  check(!text.includes('רמז:'), 'right answer: no hint is pushed at somebody who got it');
  await shot(page, '07-correct');

  // Step two of the same lesson: a multiple-choice question.
  await clickText(page, 'הצעד הבא');
  await page.waitForTimeout(150);
  await clickText(page, 'תראה לי דוגמה');
  await page.waitForTimeout(120);
  await clickText(page, 'לתרגיל');
  await page.waitForTimeout(120);
  const choices = page.locator('.choice');
  check(await choices.count() >= 2, 'a choice exercise renders its options as buttons');
  await choices.filter({ hasText: '71' }).first().click();
  await clickText(page, 'בדוק את התשובה');
  await page.waitForTimeout(250);
  check((await bodyText(page)).includes('נכון'), 'the right choice is graded correct');

  await clickText(page, 'לסיכום השיעור');
  await page.waitForTimeout(200);
  text = await bodyText(page);
  check(text.includes('סיכום השיעור'), 'the lesson ends in a summary');
  check(text.includes('מה למדנו כאן'), 'the summary says what was learned');
  check(text.includes('הצעד הבא'), 'the summary suggests what to do next');
  check(text.includes('בתור לחזרה'), 'the answered exercises entered the review queue');
  /*
   * Both steps were solved; one of them took two attempts. A learner who
   * finished the lesson must not be shown a fraction below one for it.
   */
  check(text.includes('2/2'),
    `the score counts steps solved, not answers given (summary said: ${
      (text.match(/\d+\/\d+/) || ['nothing'])[0]})`);
  check(!text.includes('דילגת'), 'a lesson nobody skipped does not claim they did');
  await shot(page, '08-summary');

  await clickText(page, 'לתוכנית', { exact: true });
  await page.waitForTimeout(200);
  const pctBefore = await page.locator('.bar > i').first().evaluate((n) => n.style.width);
  check(pctBefore && pctBefore !== '0%', `the plan shows progress (${pctBefore})`);

  // It survives a reload, which is the whole promise of storing anything.
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(250);
  text = await bodyText(page);
  check(text.includes('יסודות פייתון'), 'reload: lands back in the course');
  const pctAfter = await page.locator('.bar > i').first().evaluate((n) => n.style.width);
  check(pctAfter === pctBefore, `reload: progress survived (${pctBefore} then ${pctAfter})`);

  /* ---------------------------------------------------------------- *
   * B. The review queue, with its due dates brought forward
   * ---------------------------------------------------------------- */

  await page.evaluate(() => {
    const st = JSON.parse(localStorage.getItem('tutor.v1'));
    for (const c of st.courses) for (const item of c.review || []) item.due = Date.now() - 1000;
    localStorage.setItem('tutor.v1', JSON.stringify(st));
  });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(250);

  const badge = page.locator('.topbar button:has-text("↻")');
  check(await badge.count() > 0, 'review: a badge appears when something is due');
  await badge.first().click();
  await page.waitForTimeout(250);
  text = await bodyText(page);
  check(text.includes('זוכר את זה'), 'review: the first item is asked');
  await shot(page, '09-review');

  const readQueue = () => page.evaluate(() => {
    const st = JSON.parse(localStorage.getItem('tutor.v1'));
    return st.courses.flatMap((c) => c.review || [])
      .map((x) => `${x.id}:${x.strength}:${x.due}`)
      .sort();
  });
  const queueBefore = await readQueue();

  const reviewChoices = page.locator('.choice');
  if (await reviewChoices.count() > 0) {
    await reviewChoices.first().click();
    await page.waitForTimeout(200);
    await clickText(page, 'הבא', { exact: true });
  } else {
    await clickText(page, 'הראה לי את התשובה');
    await page.waitForTimeout(150);
    await clickText(page, 'ידעתי', { exact: true });
  }
  await page.waitForTimeout(300);

  /*
   * The point of a review is that answering it CHANGES the schedule. The
   * earlier version of this check asserted the page still had text on it,
   * which it would have had if the button did nothing at all.
   */
  const queueAfter = await readQueue();
  check(queueAfter.join('|') !== queueBefore.join('|'),
    'review: answering reschedules the item rather than leaving it where it was');
  const moved = queueAfter.filter((x, i) => x !== (queueBefore[i] || ''));
  check(moved.length >= 1, `review: something actually moved (${moved.length} item(s))`);
  const stillDue = await page.evaluate(() => {
    const st = JSON.parse(localStorage.getItem('tutor.v1'));
    return st.courses.flatMap((c) => c.review || []).filter((x) => x.due <= Date.now()).length;
  });
  check(stillDue < queueBefore.length,
    `review: the answered item is no longer due today (${stillDue} left of ${queueBefore.length})`);

  /* ---------------------------------------------------------------- *
   * B2. "I don't know" hands over the answer, and does not then ask for it
   * ---------------------------------------------------------------- */

  await page.evaluate(() => localStorage.removeItem('tutor.v1'));
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.waitForTimeout(200);
  await clickText(page, 'פתח קורס הדגמה');
  await page.waitForTimeout(200);
  await clickText(page, 'להתחיל את השיעור הראשון');
  await page.waitForTimeout(200);
  await clickText(page, 'תראה לי דוגמה');
  await page.waitForTimeout(150);
  await clickText(page, 'לתרגיל');
  await page.waitForTimeout(150);
  await clickText(page, 'לא יודע');
  await page.waitForTimeout(300);
  text = await bodyText(page);
  check(text.includes('lucky = 7'), '"I do not know": the answer is handed over');
  check(await page.locator('button:has-text("נסה שוב")').count() === 0,
    '"I do not know": it does not then ask you to type back the answer on screen');
  check(await page.locator('button:has-text("הסבר לי אחרת")').count() > 0,
    '"I do not know": what it offers instead is the other explanation');
  await shot(page, '14-dont-know');

  /* ---------------------------------------------------------------- *
   * C. A generated course, with the vendor stubbed
   * ---------------------------------------------------------------- */

  await page.route('https://api.anthropic.com/**', async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(stubReply(body)),
    });
  });

  await page.evaluate(() => {
    localStorage.setItem('tutor.key.anthropic', 'sk-ant-0000000000000000000000000000');
    localStorage.setItem('tutor.ai.choice', JSON.stringify({ provider: 'anthropic', model: 'claude-sonnet-5' }));
    localStorage.setItem('tutor.v1', JSON.stringify({ v: 1, stage: 'welcome', current: null, courses: [] }));
  });
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.waitForTimeout(200);

  await page.locator('#app input.input').first().fill('גיטרה למתחילים');
  await clickText(page, 'אני מתחיל');
  await page.waitForTimeout(200);
  check((await bodyText(page)).includes('מה אנחנו לומדים'), 'new course: the topic screen opens');

  await clickText(page, 'בוא נבדוק מאיפה מתחילים');
  await page.waitForTimeout(400);
  text = await bodyText(page);
  check(text.includes('שאלה 1 מתוך 2'), 'placement: the questions are numbered');
  check(text.includes('ניגנת פעם'), 'placement: the first question is shown');
  check(!text.includes('מה תרצה לנגן'),
    'placement: ONE question at a time — the second is not on screen yet');
  await shot(page, '10-placement');

  await page.locator('.choice').first().click();
  await clickText(page, 'הבא', { exact: true });
  await page.waitForTimeout(200);
  text = await bodyText(page);
  check(text.includes('מה תרצה לנגן'), 'placement: the second question follows');
  check(!text.includes('ניגנת פעם'), 'placement: and the first one is gone');
  await page.locator('textarea').first().fill('שיר שלם');
  await clickText(page, 'בנה לי תוכנית');
  await page.waitForTimeout(500);

  text = await bodyText(page);
  check(text.includes('גיטרה'), 'plan: the generated course is shown');
  check(text.includes('אקורדים') || text.includes('אקורד'), 'plan: the generated lessons are listed');
  check(text.includes('לנגן שיר'), 'plan: the goal the model returned is shown');
  await shot(page, '11-generated-plan');

  // Two misses in a row must produce a different explanation, not the same one.
  gradeQueue.push(
    { verdict: 'wrong', opening: 'לא הפעם.', why: 'הרגל הזאת חוסמת את היד השנייה.',
      hint: 'תחשוב איזו יד צריכה להגיע לגריף.', model_answer: 'הימנית', mastery: 20 },
    { verdict: 'wrong', opening: 'עדיין לא.', why: 'אותה בעיה — היד נחסמת.',
      hint: 'הרגל הרחוקה מהגריף.', model_answer: 'הימנית', mastery: 15 },
  );

  await clickText(page, 'להתחיל את השיעור הראשון');
  await page.waitForTimeout(600);
  check((await bodyText(page)).includes('הישיבה'), 'generated lesson: the written lesson renders');

  const markup = await page.evaluate(() => {
    const card = document.querySelector('#app .card');
    // Only what the MODEL's text could have produced. The app builds its own
    // <b> for the key-point label, and that is markup this app wrote.
    const fromModel = card ? card.querySelectorAll('.teach *') : [];
    return {
      text: card ? card.textContent : '',
      injected: card ? card.querySelectorAll('script, img, iframe, object, svg').length : -1,
      inProse: Array.from(fromModel).map((n) => n.tagName.toLowerCase()),
      pwned: typeof window.__pwned,
    };
  });
  check(markup.text.includes('<script>') && markup.text.includes('<b>לא מודגש</b>'),
    'model text that looks like markup is shown as the characters it is');
  check(markup.injected === 0,
    `and no script, image or frame element exists anywhere in the card (found ${markup.injected})`);
  check(markup.inProse.every((t) => t === 'strong' || t === 'code'),
    `and the only elements inside the prose are the two md.js builds itself `
    + `(found: ${markup.inProse.join(', ') || 'none'})`);
  check(markup.pwned === 'undefined', 'and runs nothing');

  await clickText(page, 'תראה לי דוגמה');
  await page.waitForTimeout(150);
  await clickText(page, 'לתרגיל');
  await page.waitForTimeout(150);
  await page.locator('.choice').filter({ hasText: 'השמאלית' }).first().click();
  await clickText(page, 'בדוק את התשובה');
  await page.waitForTimeout(400);
  check((await bodyText(page)).includes('חוסמת את היד'), 'grading: the model reason is shown');
  check(await page.locator('button:has-text("נסה שוב")').count() > 0,
    'grading: first miss offers another try');

  await clickText(page, 'נסה שוב');
  await page.waitForTimeout(150);
  await page.locator('.choice').filter({ hasText: 'השמאלית' }).first().click();
  await clickText(page, 'בדוק את התשובה');
  await page.waitForTimeout(400);
  text = await bodyText(page);
  check(await page.locator('button:has-text("הסבר לי אחרת")').count() > 0,
    'grading: a second miss offers a different explanation instead of another identical retry');
  await shot(page, '12-second-miss');

  await clickText(page, 'הסבר לי אחרת');
  await page.waitForTimeout(500);
  text = await bodyText(page);
  check(text.includes('מגש'), 're-teach: a genuinely different explanation is shown');
  check(text.includes('תרגיל קל יותר') || await page.locator('button:has-text("תרגיל קל יותר")').count() > 0,
    're-teach: it ends in an easier exercise, so there is a win to be had');
  await shot(page, '13-reteach');

  // The one control that belongs to the learner rather than the tutor.
  await page.locator('button:has-text("שאל את המורה")').first().click();
  await page.waitForTimeout(250);
  check((await page.locator('.modal-box').count()) === 1, 'question: the box opens');
  await page.locator('.modal-box textarea').first().fill('למה דווקא הרגל הזאת?');
  await page.locator('.modal-box button:has-text("שאל")').first().click();
  await page.waitForTimeout(400);
  const modalText = await page.locator('.modal-box').innerText();
  check(modalText.includes('נופל קדימה'), 'question: the answer is shown');
  check(modalText.includes('למה דווקא הרגל'), 'question: next to what was asked');
  const qReq = seenRequests.filter((r) => r.tool === 'answer_question');
  check(qReq.length === 1, 'question: exactly one request');
  check(JSON.stringify(qReq[0].body.messages).includes('למה דווקא הרגל'),
    'question: the learner text reaches the model');
  await shot(page, '16-question');
  await page.locator('.modal-box button:has-text("נמשיך")').first().click();
  await page.waitForTimeout(250);
  check((await page.locator('.modal-box').count()) === 0, 'question: closing returns you to the step');
  check((await bodyText(page)).includes('מגש'), 'question: and the step is where you left it');

  /*
   * Finish the re-taught step, then read the schedule it produced. An idea
   * that took two explanations and three tries must not come back in three
   * days as though it had been understood first time.
   */
  gradeQueue.push({
    verdict: 'correct', opening: 'עכשיו כן.', why: 'בדיוק — היד השנייה פנויה.',
    hint: '', model_answer: 'הימנית', mastery: 70,
  });
  await clickText(page, 'תרגיל קל יותר');
  await page.waitForTimeout(200);
  await page.locator('.choice').filter({ hasText: 'הימנית' }).first().click();
  await clickText(page, 'בדוק את התשובה');
  await page.waitForTimeout(400);
  check((await bodyText(page)).includes('נכון'), 'the easier exercise is graded');

  const scheduled = await page.evaluate(() => {
    const st = JSON.parse(localStorage.getItem('tutor.v1'));
    const items = st.courses.flatMap((c) => c.review || []);
    return items.map((x) => ({ id: x.id, strength: x.strength }));
  });
  check(scheduled.length >= 1, 'the answered step is in the review queue');
  check(scheduled.every((x) => x.strength === 0),
    'an idea that needed a re-teach comes back tomorrow, not in three days '
    + `(strengths: ${scheduled.map((x) => x.strength).join(', ')})`);

  const reteachReq = seenRequests.filter((r) => r.tool === 'reteach');
  check(reteachReq.length === 1, 're-teach: exactly one request was made');
  /*
   * The rotation starts at "concrete". Matching any of the three styles — which
   * is what this asserted before — would have passed even if the app had sent
   * a fixed string, or the wrong one, every time.
   */
  const reteachBody = JSON.stringify(reteachReq[0].body.messages);
  check(reteachBody.includes('קונקרטית'),
    're-teach: the first one asks for the first angle in the rotation');
  check(!reteachBody.includes('אנלוגיה') && !reteachBody.includes('שלבים'),
    're-teach: and only that one — the style sent is chosen, not listed');
  const counter = await page.evaluate(() => {
    const st = JSON.parse(localStorage.getItem('tutor.v1'));
    return st.courses.map((c) => c.reteaches || 0);
  });
  check(counter.some((n) => n === 1),
    `re-teach: the rotation counter advanced, so the next one asks for a different angle (${counter.join(', ')})`);

  const gradeReq = seenRequests.filter((r) => r.tool === 'grade_answer');
  check(gradeReq.length === 3,
    `grading: one request per attempt and no more — two misses and the easier retry `
    + `(got ${gradeReq.length})`);
  const graded = JSON.stringify(gradeReq[0].body.messages);
  check(graded.includes('<'), 'grading: the learner answer is fenced as data');

  const lessonReq = seenRequests.find((r) => r.tool === 'write_lesson');
  check(lessonReq && lessonReq.body.max_tokens >= 2000, 'a lesson request has room to be a lesson');

  /* ---------------------------------------------------------------- *
   * C2. The narrow phone
   * ---------------------------------------------------------------- */

  /*
   * 320 CSS pixels is an iPhone SE in landscape-blind portrait and the floor
   * this repo builds to. Two things break first at that width: a code block
   * pushes the page itself sideways, and a row of buttons in the dock stops
   * being tappable.
   */
  for (const width of [320, 360, 414]) {
    await page.setViewportSize({ width, height: 780 });
    await page.waitForTimeout(200);
    const overflow = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth,
      view: document.documentElement.clientWidth,
    }));
    check(overflow.doc <= overflow.view + 1,
      `${width}px: the page itself does not scroll sideways (${overflow.doc} vs ${overflow.view})`);

    const small = await page.evaluate(() => Array.from(document.querySelectorAll('.dock button, .btn'))
      .filter((b) => b.offsetParent !== null)
      .map((b) => Math.round(b.getBoundingClientRect().height))
      .filter((hgt) => hgt < 38));
    check(small.length === 0, `${width}px: every visible button is tappable (short ones: ${small.join(', ')})`);
  }
  await shot(page, '15-narrow');
  await page.setViewportSize({ width: 430, height: 900 });

  /* ---------------------------------------------------------------- *
   * D. A browser that refuses to store anything
   * ---------------------------------------------------------------- */

  /*
   * Private browsing, a full quota, some enterprise policies: setItem throws.
   * The app must still work for the session — refusing to run would help
   * nobody — and must say so BEFORE somebody answers three placement questions
   * they are about to lose.
   */
  const sealed = await browser.newContext();
  const sealedPage = await sealed.newPage({ viewport: { width: 430, height: 900 } });
  const sealedErrors = [];
  sealedPage.on('pageerror', (e) => sealedErrors.push(String(e && e.message)));
  await sealedPage.addInitScript(() => {
    const throwing = {
      getItem: () => null,
      setItem: () => { throw new Error('QuotaExceededError'); },
      removeItem: () => { throw new Error('QuotaExceededError'); },
      key: () => null,
      clear: () => {},
      length: 0,
    };
    Object.defineProperty(window, 'localStorage', { get: () => throwing, configurable: true });
  });
  await sealedPage.goto(base, { waitUntil: 'networkidle' });
  await sealedPage.waitForTimeout(300);
  const sealedText = await sealedPage.locator('#app').innerText();
  check(sealedText.includes('מה תרצה ללמוד'), 'no storage: the app still opens');
  check(sealedText.includes('גלישה פרטית'),
    'no storage: it says so up front rather than after a lost course');

  await sealedPage.locator('button:has-text("פתח קורס הדגמה")').first().click();
  await sealedPage.waitForTimeout(300);
  await sealedPage.locator('button:has-text("להתחיל את השיעור הראשון")').first().click();
  await sealedPage.waitForTimeout(300);
  check((await sealedPage.locator('#app').innerText()).includes('הסבר'),
    'no storage: a lesson still runs for the session');
  check(sealedErrors.length === 0,
    `no storage: nothing throws (got: ${sealedErrors.slice(0, 2).join(' | ')})`);
  await sealed.close();

  /* ---------------------------------------------------------------- *
   * E. The policy held throughout
   * ---------------------------------------------------------------- */

  const csp = await page.evaluate(() => window.__csp || []);
  check(csp.length === 0, `no CSP violations (got: ${csp.join(', ')})`);
  const realErrors = consoleErrors.filter((e) => !/favicon|net::ERR_ABORTED/i.test(e));
  check(realErrors.length === 0, `no console errors (got: ${realErrors.slice(0, 3).join(' | ')})`);

  await browser.close();
  server.close();
}

try {
  await run();
} catch (e) {
  console.error(`\ntutor-smoke: crashed — ${e && e.message}`);
  failures.push(`crashed: ${e && e.message}`);
}

if (failures.length) {
  console.error(`\ntutor-smoke: ${failures.length} failure(s)\n`);
  for (const f of failures) console.error(`  x ${f}`);
  process.exit(1);
}
console.log('tutor-smoke: all checks passed');
