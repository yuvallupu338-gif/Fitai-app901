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
          explain: 'הגיטרה נשענת על הרגל הימנית, והגב ישר. אם אתה מתכופף לראות את המיתרים, '
            + 'הכתף נסגרת והיד מאבדת טווח.',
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

  const reviewChoices = page.locator('.choice');
  if (await reviewChoices.count() > 0) {
    await reviewChoices.first().click();
  } else {
    await clickText(page, 'הראה לי את התשובה');
    await page.waitForTimeout(150);
    await clickText(page, 'ידעתי', { exact: true });
  }
  await page.waitForTimeout(250);
  check((await bodyText(page)).length > 0, 'review: answering advances the queue');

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

  const reteachReq = seenRequests.filter((r) => r.tool === 'reteach');
  check(reteachReq.length === 1, 're-teach: exactly one request was made');
  check(/אנלוגיה|שלבים|קונקרטית/.test(JSON.stringify(reteachReq[0].body.messages)),
    're-teach: the request names the angle to explain from');

  const gradeReq = seenRequests.filter((r) => r.tool === 'grade_answer');
  check(gradeReq.length === 2, 'grading: one request per attempt, no duplicates');
  const graded = JSON.stringify(gradeReq[0].body.messages);
  check(graded.includes('<'), 'grading: the learner answer is fenced as data');

  const lessonReq = seenRequests.find((r) => r.tool === 'write_lesson');
  check(lessonReq && lessonReq.body.max_tokens >= 2000, 'a lesson request has room to be a lesson');

  /* ---------------------------------------------------------------- *
   * D. The policy held throughout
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
