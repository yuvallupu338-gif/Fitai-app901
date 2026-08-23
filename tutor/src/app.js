/*
 * app.js — boot and router.
 *
 * Seven screens, one at a time, no history stack beyond a remembered previous
 * view. There is no hash routing on purpose: this app has one place you are and
 * one place you came from, and a URL that could drop somebody into the middle
 * of a lesson they have not been taught would be a worse experience, not a
 * better one.
 *
 * ABORTING WHAT THE LAST SCREEN STARTED
 *
 * A lesson takes half a minute to write, and somebody who gets bored and taps
 * back must not have the finished lesson land on top of the screen they moved
 * to. Every navigation bumps a token and aborts the previous screen's
 * controller, and every async caller checks ctx.stale() before it paints.
 */

import { h, clear, qs } from './core/dom.js';
import * as store from './core/store.js';
import { demoCourse, DEMO_TOPIC } from './data/demo.js';
import { topbar } from './ui/shell.js';

import * as welcome from './ui/welcome.js';
import * as start from './ui/start.js';
import * as plan from './ui/plan.js';
import * as lesson from './ui/lesson.js';
import * as reviewUi from './ui/review.js';
import * as library from './ui/library.js';
import * as settings from './ui/settings.js';

const root = qs('#app');
const barNode = qs('#bar');

let token = 0;
let controller = null;
let previous = { view: 'welcome', opts: null };
let currentView = 'welcome';
let currentOpts = null;

const VIEWS = {
  welcome: welcome.render,
  start: start.render,
  plan: plan.render,
  lesson: lesson.render,
  review: reviewUi.render,
  library: library.render,
  settings: settings.render,
};

function makeCtx(mine) {
  return {
    go,
    back,
    state: () => store.get(),
    stale: () => mine !== token,
    signal: () => (controller ? controller.signal : undefined),
    bar: (o) => topbar(barNode, { ...o, ctx: makeCtx(mine) }),
  };
}

function go(view, opts) {
  // 'demo' is not a screen; it is a course that may need creating first.
  if (view === 'demo') return openDemo();

  /*
   * One step of history, WITH its arguments. Remembering only the view name
   * meant coming back from settings to a lesson re-entered whichever lesson
   * the course happened to be pointing at, which is not where the reader was.
   */
  if (view !== currentView) previous = { view: currentView, opts: currentOpts };
  currentView = view;
  currentOpts = opts || null;

  token += 1;
  if (controller) controller.abort();
  controller = typeof AbortController === 'function' ? new AbortController() : null;

  const render = VIEWS[view] || VIEWS.welcome;
  const ctx = makeCtx(token);
  store.set({ stage: view, current: (opts && opts.courseId) || store.get().current });
  window.scrollTo(0, 0);
  render(root, ctx, opts || {});
}

function back() {
  go(previous.view || 'welcome', previous.opts || {});
}

function openDemo() {
  const existing = store.get().courses.find((c) => c.demo);
  if (existing) { go('plan', { courseId: existing.id }); return; }
  const course = store.addCourse(demoCourse(store.newId('demo')));
  go('plan', { courseId: course.id, fresh: true });
}

function boot() {
  const st = store.get();
  // Coming back to an app you left in the middle of a course should put you
  // back in that course, not on a marketing page.
  if (st.current && store.courseById(st.current) && st.stage !== 'welcome') {
    go('plan', { courseId: st.current });
    return;
  }
  go('welcome');
}

/*
 * A last-resort net. A screen that throws mid-render leaves a blank page and
 * no way out, and the state that caused it is still in storage, so a reload
 * lands on the same blank page. This at least offers the door.
 */
window.addEventListener('error', (e) => {
  if (root.childElementCount) return;
  clear(root);
  root.appendChild(h('section', { style: { paddingTop: '40px' } },
    h('h2', 'משהו נשבר בציור המסך'),
    h('p.sub', 'זה באג באפליקציה, לא משהו שעשית. הקורסים שלך עדיין שמורים.'),
    h('div.err', String((e && e.message) || 'unknown')),
    h('div.toolbar', { style: { marginTop: '14px' } },
      h('button.btn.primary', { onclick: () => go('welcome') }, 'למסך הפתיחה'),
      h('button.btn.ghost', { onclick: () => go('settings') }, 'הגדרות'))));
});

boot();

export { go, DEMO_TOPIC };
