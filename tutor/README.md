# מורה · AI

<div dir="rtl">

אפליקציה שמלמדת אותך מה שתבחר. אתה כותב נושא, היא שואלת שתיים-שלוש שאלות כדי
לדעת מאיפה להתחיל, בונה תוכנית קצרה, ואז מלמדת צעד אחד בכל פעם: הסבר, דוגמה,
תרגיל, ומשוב שמסביר למה — לא רק אם. אם לא הצלחת פעמיים, היא מסבירה מחדש בדרך
אחרת ונותנת תרגיל קל יותר. מה שפתרת חוזר אליך אחרי יום, שלושה, שבוע.

</div>

Every lesson is written on demand by a language model, from your answers. Nothing
is pre-baked except one demo course, which is there so the app is usable and
inspectable before anybody pastes an API key.

## Running it

Plain ES modules, no build step, no dependencies. Served over http, because ES
modules do not load from `file://`:

```bash
npx http-server -p 8080 -s .
open http://localhost:8080/tutor/
```

Or open the prebuilt single file, which works straight off the disk:

```bash
open dist/tutor.html
```

You need an API key from Anthropic or DeepSeek to generate anything. It is
entered in the app's settings, kept in this browser only, and sent to exactly
one host: the endpoint of the vendor it belongs to. There is no server in
between and no account. Without a key the app still opens, and the demo course
— three hand-written Python lessons — runs the whole loop end to end.

## The method, and where each part of it lives

The teaching rules are not advice in a prompt. Where a rule could be made
structural, it was:

| The rule | Where it is actually enforced |
| --- | --- |
| Ask what you want to learn | `ui/welcome.js` — the topic box is the first thing on the page and the only required field in the app |
| Check the level with 2–3 questions | `ai/schemas.js` caps `ask_placement` at three; `ai/normalize.js` refuses a reply with none |
| A short, finishable plan | `plan_course` allows 3–8 lessons; `normalize.course()` refuses fewer than two |
| One small piece at a time | `write_lesson` returns 2–4 **steps**, and `ui/lesson.js` shows exactly one screen of one step at a time |
| An example after every explanation | a step's schema **requires** `example`; a step missing one is dropped by `normalize.lesson()` |
| An exercise after every example | same: `exercise` is required, and a lesson with no surviving step is refused outright |
| Check the answer, give feedback | `grade_answer`, judged on understanding rather than wording |
| Never just "wrong" | `why` is a required field; `normalize.feedback()` supplies one if it is missing, and always attaches a hint to anything short of correct |
| Adapt to my pace | `engine/pace.js` decides from the record, not the last message: first miss → try again with the hint; second miss → re-teach differently; three right in a row → offer to skip ahead |
| One question at a time | placement questions are shown one per screen; an exercise is one question with one answer box |
| Simple language | the system prompt in `ai/tutor.js`, and nothing else — this is the one rule a schema cannot hold |
| A short summary at the end | `summary` is required on every lesson, and the last screen is the summary |
| Suggest the next step | `next` is required, and it is the primary button on that screen |
| Let me ask my own question | one link on every teaching screen; `answer_question` answers it short and hands you back to the step you were on |

The two that code cannot enforce — simple language, and a hint that nudges
rather than answers — are the two worth reading critically when you use it.

## What a lesson is

```
lesson
 ├─ intro          one line: what this is for
 ├─ step ×2–4
 │   ├─ explain    one idea, 3–6 sentences
 │   ├─ key_point  the sentence to remember
 │   ├─ example    one concrete example (fenced code if it is code)
 │   └─ exercise   one question · a hint · the answer · why
 ├─ summary        2–4 bullets
 └─ next           what to do after this
```

A step cannot exist without all three parts, because the schema requires them
and `normalize.js` drops anything that arrives without them. That is the whole
design: the method is the data structure.

## Review

Every exercise you answer enters a queue with a strength, and comes back on
widening intervals — 1, 3, 7, 21, 60 days. Answer it right and it moves up;
miss it and it drops to the bottom and returns tomorrow. An item that survives
the last interval graduates and leaves.

The review screen makes **no network calls at all**. The questions were written
during the lesson and the answers were checked then; a review costs nothing to
run, which is what makes it something you will actually do. Multiple-choice
items are checked against their own answer; open ones are self-graded after the
answer is revealed, and the screen says so rather than implying a reading it
cannot make.

## Layout

```
tutor/
  index.html
  src/
    core/     dom helpers, storage, the four-thing markup renderer, and
              clean.js — the character rules both the model path and the
              file-import path go through
    ai/       provider table, the network client, the schemas, the prompts,
              and normalize.js — the layer nothing skips
    engine/   pace.js (what happens after an answer), review.js (the schedule)
    data/     the hand-written demo course
    ui/       welcome, start, plan, lesson, review, library, settings, shell
    styles/   tokens, base, components
```

`app.js` is the router: seven screens, one at a time. Every navigation aborts
whatever the previous screen had in flight, so a lesson somebody stopped waiting
for never lands on top of the screen they moved to.

## Checks

```bash
node tools/tutor-audit.mjs                                    # containment
NODE_PATH=/opt/node22/lib/node_modules node tools/tutor-smoke.mjs   # the real app
NODE_PATH=/opt/node22/lib/node_modules node tools/csp-check.mjs     # all four pages
node tools/build-single.js tutor/index.html dist/tutor.html
```

`tutor-audit.mjs` drives the containment layer with garbage, hostile values and
the malformations that actually happen: a step with no exercise, a multiple
choice whose right answer is not among its choices, a verdict with no reason, a
mastery score of `"lots"`, a lesson thirty steps long, and a bidirectional
override inside a sentence. It runs the same battery down the file-import path,
which is the one an attacker would control completely, and checks the other
half too — that cleaning a legitimate course does not damage it. It sends a
request through a stubbed vendor and reads what went on the wire, including
what happens when a learner types the prompt's own fence delimiters. And it
fills a fake localStorage until it refuses, to prove the app sheds the oldest
lesson's prose and never the learner's answers.

Each of its checks was watched fail on a deliberate mutation of the code it
covers before being trusted — remove the answer-in-choices rule, the hint
fallback, the step-completeness rule, the character stripping, the second-miss
re-teach, the review graduation, the fence stripping, or the shed ordering, and
it fails in a way that names the missing rule.

It also reads the source rather than calling it, for the one guarantee that is
a claim about code which does not exist: no `innerHTML`, no `insertAdjacentHTML`,
no `eval`, no generated `on*` attribute, anywhere in `tutor/src`. That claim
breaks by somebody adding a line, not by a value coming back wrong, so it is
checked the only way it can be.

`tutor-smoke.mjs` drives the app in Chromium twice: once on the demo course with
no key at all, and once on a generated course with the vendor stubbed at the
network layer, so the real request building, the real normaliser and the real
screens are exercised without spending anything. It asserts the things a
screenshot cannot: that the exercise is not on screen while the explanation is,
that a wrong answer produces a reason and a hint rather than a verdict, that a
second miss offers a different explanation and asks for a specific new angle,
that placement asks one question at a time, that answering a review actually
reschedules it, that finishing a lesson fills the review queue, and that a
reload lands you back where you were.

One of its lessons is deliberately hostile: the stubbed model returns an
explanation containing `<b>`, an `<img onerror=…>` and a `<script>` block. All
three must appear on screen as the characters they are, create no elements, and
run nothing. Replace `md.js`'s `textContent` with `innerHTML` and four separate
assertions fail — including the browser's own report that the page's
Content-Security-Policy refused the inline handler.

It finishes on two things the happy path never reaches: a browser whose
`localStorage.setItem` throws, where the app must still run a lesson for the
session and say up front that nothing is being saved; and three narrow
viewports, where the page must not scroll sideways and every visible button
must stay tappable.

Neither is sufficient. A lesson can satisfy every rule here and still be a bad
lesson — the right shape around an explanation that does not explain. Open it
and learn something with it before believing the tools.

## Security

This app shares a browser origin with the two FitAI apps and the game, and a
browser origin is the security boundary — not a directory. Its share of the
storage jar holds a billable API key under `tutor.key.*`.

It carries a Content-Security-Policy with `script-src 'self'` and no
`'unsafe-inline'`, and `style-src 'self'` with no inline styles anywhere, so
markup that reaches the DOM is markup rather than code. `connect-src` names the
two vendors it calls and nothing else. `frame-ancestors` is absent for the same
reason it is absent everywhere else in this repo: a `<meta>` tag ignores it.

Two properties are worth stating plainly, because this app displays several
thousand words per session that a model wrote from a prompt containing text the
learner typed:

- **Nothing here ever builds HTML from a string.** `core/dom.js` is a copy of
  the repo's helper with the `html:` attribute removed, and `core/md.js` renders
  the four markup forms a lesson may contain by creating elements and setting
  `textContent`. There is no `innerHTML` in `tutor/`.
- **Bidirectional overrides are stripped.** In a right-to-left page, `U+202E`
  and its relatives re-order the characters after them, which is a way to
  display one answer and store another. `core/clean.js` removes them along with
  the control and zero-width characters, and leaves everything else — including
  angle brackets, so a lesson about HTML can show a tag.
- **A file is cleaned like a model reply.** Loading a course from JSON is the
  one path into the app that does not pass a model, and it is the one an
  attacker would control completely. `core/clean.js` rebuilds an imported state
  field by field: nothing is copied across, every string goes through the same
  stripping and capping a generated lesson does, and a file whose `lessons` is
  the word `"yes"` produces an empty course rather than a screen that throws.
- **The prompt fence cannot be closed from inside.** Everything the learner
  typed reaches the model inside one delimited block that the system prompt
  describes as data. The delimiters are removed from the text before it is
  wrapped, so the block always has exactly one opening and one closing marker,
  and both were written by the app.

The key is still on a shared origin. The policies make it much harder to get
script running on any of the four pages, but the honest fix for a billable
credential sitting beside a game is a separate origin. Until then, an XSS
anywhere on this origin is a key-disclosure bug.

The app can copy a key FitAI already stored, because they share that jar — but
only when you click the button that says so. Adopting a neighbour's credential
silently would be the wrong lesson for an app about learning.

## Asking it something

Every teaching screen carries one link: *משהו לא ברור? שאל את המורה*. It takes a
single question, answers it in a few sentences, says so if the answer is really
a later lesson, and hands you back to exactly the step you were on. It is the
only place in the app where the learner leads rather than the course — which is
the point of having it, and the reason it is one question rather than a chat
window.

It needs a model, so it is the one thing the demo course cannot do without a
key. There are no pre-written answers, and inventing one would be the app doing
exactly what it warns the model against.

## Scope

It teaches through text. There is no audio, no image input, no code execution,
and no way to check an answer that is a drawing or a chord. A model that is
confidently wrong about a fact will teach it confidently, which is why the
footer says so on every screen.
