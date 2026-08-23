/*
 * demo.js — one real course, written by hand, that needs no API key.
 *
 * An app whose first screen is "paste an API key" is an app most people close.
 * This is a genuine three-lesson course with the same shape a generated one
 * has — same steps, same exercises, same feedback fields — so the whole loop
 * can be walked before anybody pays a vendor a cent, and so the smoke test has
 * something deterministic to drive.
 *
 * Its answers are graded here rather than by a model. That is a real
 * limitation and the screen says so: an exact-ish match against a list of
 * accepted answers cannot read intent the way the live tutor does. It is
 * honest about which one you are getting.
 */

/* ------------------------------------------------------------------ *
 * The content
 * ------------------------------------------------------------------ */

const LESSONS = [
  {
    id: 'd1',
    title: 'משתנים — לתת שם לערך',
    aim: 'לשמור ערך בשם ולהשתמש בו שוב.',
    minutes: 8,
    body: {
      title: 'משתנים — לתת שם לערך',
      intro: 'אחרי השיעור הזה תדע לשמור מספר או טקסט בשם, ולהשתמש בו במקום לכתוב אותו שוב ושוב.',
      steps: [
        {
          id: 's1',
          title: 'שם שמצביע על ערך',
          explain: 'משתנה הוא שם שאתה נותן לערך. אתה כותב `name = value`, ומאותו רגע המחשב זוכר את '
            + 'הערך הזה תחת השם. בכל מקום שתכתוב את השם, המחשב ישים שם את הערך.\n\n'
            + 'זה נשמע קטן, אבל זה כל העניין: במקום לכתוב את אותו מספר בעשרה מקומות, אתה כותב '
            + 'שם אחד — וכשהמספר משתנה, אתה מתקן במקום אחד.',
          keyPoint: 'הסימן `=` לא אומר "שווה" — הוא אומר "שים את זה שם".',
          example: 'שמירת גיל בשם `age`, ואז שימוש בו:\n\n```python\nage = 25\nprint(age)\n'
            + '# 25\n```',
          walk: [
            '`age = 25` — נוצר שם בשם age, ובתוכו 25.',
            '`print(age)` — פייתון מחליף את age ב־25 ומדפיס.',
          ],
          exercise: {
            prompt: 'כתוב שורה אחת ששומרת את המספר 7 בשם `lucky`.',
            kind: 'open',
            choices: [],
            answer: 'lucky = 7',
            hint: 'קודם השם, אחר כך סימן שווה, ואז הערך.',
            why: 'הצורה היא תמיד `name = value`. השם משמאל, הערך מימין.',
            accept: ['lucky = 7', 'lucky=7'],
            near: ['lucky', '7'],
          },
          reteach: {
            style: 'analogy',
            text: 'תחשוב על תיבת דואר עם שם עליה. `lucky = 7` זה לכתוב "lucky" על התיבה ולשים '
              + 'בפנים את הפתק 7. כשמישהו שואל "מה יש ב־lucky?", פותחים את התיבה ומוצאים 7.',
            example: '```python\nbox = 7\nprint(box)   # 7\nbox = 9\nprint(box)   # 9\n```',
            keyPoint: 'השם הוא התיבה. הערך הוא מה שבפנים, ואפשר להחליף אותו.',
            easier: {
              prompt: 'איזו שורה שומרת את המספר 3 בשם `n`?',
              kind: 'choice',
              choices: ['n = 3', '3 = n', 'n == 3'],
              answer: 'n = 3',
              hint: 'השם תמיד משמאל לסימן.',
              why: '`3 = n` הפוך, ו־`==` זו שאלה "האם שווה", לא שמירה.',
              accept: ['n = 3'],
              near: [],
            },
          },
        },
        {
          id: 's2',
          title: 'מספר או טקסט',
          explain: 'לערך יש סוג. `25` הוא מספר, ו־`"25"` עם מרכאות הוא טקסט. הם נראים דומה '
            + 'ומתנהגים אחרת לגמרי: מספרים מתחברים, טקסטים נדבקים זה לזה.',
          keyPoint: 'מרכאות הופכות כל דבר לטקסט, גם ספרות.',
          example: '```python\nprint(2 + 3)       # 5\nprint("2" + "3")   # 23\n```',
          walk: [
            '`2 + 3` — שני מספרים, אז חיבור: 5.',
            '`"2" + "3"` — שני טקסטים, אז הדבקה: 23 כטקסט.',
          ],
          exercise: {
            prompt: 'מה ידפיס `print("7" + "1")`?',
            kind: 'choice',
            choices: ['8', '71', 'שגיאה'],
            answer: '71',
            hint: 'שים לב למרכאות — מה הסוג של כל אחד מהם?',
            why: 'שניהם טקסט, ו־`+` על טקסט מדביק אותם זה לזה במקום לחבר.',
            accept: ['71'],
            near: [],
          },
          reteach: {
            style: 'concrete',
            text: 'תחשוב על שתי פתקיות. אם על כל אחת כתוב מספר ואתה מחבר — אתה סופר. אם אתה '
              + 'מדביק את הפתקיות אחת ליד השנייה — אתה מקבל שורה ארוכה יותר, לא סכום. '
              + 'מרכאות אומרות לפייתון "זו פתקית, לא מספר".',
            example: '```python\nprint(10 + 5)        # 15\nprint("10" + "5")    # 105\n```',
            keyPoint: 'אותו סימן `+` עושה שני דברים שונים, לפי הסוג.',
            easier: {
              prompt: 'מה ידפיס `print(4 + 4)`?',
              kind: 'choice',
              choices: ['8', '44'],
              answer: '8',
              hint: 'יש כאן מרכאות?',
              why: 'בלי מרכאות אלה מספרים, ומספרים מתחברים.',
              accept: ['8'],
              near: [],
            },
          },
        },
      ],
      summary: [
        '`name = value` שומר ערך תחת שם.',
        'הסימן `=` הוא "שים שם", לא "שווה".',
        'מרכאות הופכות ספרות לטקסט, ואז `+` מדביק במקום לחבר.',
      ],
      next: 'עכשיו שיש לך ערכים בשמות — השיעור הבא נותן לתוכנית להחליט מה לעשות איתם.',
    },
  },
  {
    id: 'd2',
    title: 'תנאים — לתת לתוכנית להחליט',
    aim: 'להריץ קוד רק כשמשהו נכון.',
    minutes: 9,
    body: {
      title: 'תנאים — לתת לתוכנית להחליט',
      intro: 'אחרי השיעור הזה התוכנית שלך תוכל לעשות דבר אחד במצב אחד, ודבר אחר במצב אחר.',
      steps: [
        {
          id: 's1',
          title: 'if ו־else',
          explain: '`if` בודק שאלה שהתשובה לה כן או לא. אם כן — הקוד המוזח מתחתיו רץ. אם לא — '
            + 'הוא מדלג עליו, ורץ מה שאחרי `else`.\n\nההזחה היא לא עיצוב. בפייתון היא מה '
            + 'שמסמן איזה קוד שייך לתנאי.',
          keyPoint: 'הקוד המוזח מתחת ל־`if` רץ רק כשהתנאי נכון.',
          example: '```python\nage = 20\nif age >= 18:\n    print("בוגר")\nelse:\n    print("קטין")\n'
            + '# בוגר\n```',
          walk: [
            '`age >= 18` נבדק: 20 גדול מ־18, אז נכון.',
            'לכן רצה השורה המוזחת הראשונה, וה־else מדולג.',
          ],
          exercise: {
            prompt: 'אם `age = 15`, מה יודפס בדוגמה שלמעלה?',
            kind: 'choice',
            choices: ['בוגר', 'קטין', 'שניהם'],
            answer: 'קטין',
            hint: 'בדוק קודם אם 15 גדול או שווה ל־18.',
            why: 'התנאי לא מתקיים, אז פייתון מדלג על הבלוק של if ורץ מה שאחרי else. '
              + 'רק אחד מהשניים רץ, אף פעם לא שניהם.',
            accept: ['קטין'],
            near: [],
          },
          reteach: {
            style: 'steps',
            text: 'קרא את זה כמו מזלג בדרך. שלב 1: פייתון מגיע ל־if ובודק את השאלה. '
              + 'שלב 2: אם התשובה כן — הוא פונה ימינה, מריץ את הבלוק המוזח, ומדלג על else. '
              + 'שלב 3: אם התשובה לא — הוא פונה שמאלה ישר ל־else. תמיד נוסעים בדרך אחת בלבד.',
            example: '```python\ntemp = 30\nif temp > 25:\n    print("חם")\nelse:\n    print("נעים")\n'
              + '# חם\n```',
            keyPoint: 'if/else הוא מזלג: תמיד בדיוק ענף אחד רץ.',
            easier: {
              prompt: 'ב־`if temp > 25` כאשר `temp = 10` — האם הבלוק המוזח ירוץ?',
              kind: 'choice',
              choices: ['כן', 'לא'],
              answer: 'לא',
              hint: 'האם 10 גדול מ־25?',
              why: 'התנאי לא מתקיים, אז הבלוק מדולג.',
              accept: ['לא'],
              near: [],
            },
          },
        },
        {
          id: 's2',
          title: 'השוואה אחת מול השמה',
          explain: 'שני סימנים שנראים דומה ועושים דברים הפוכים: `=` שומר ערך בשם, ו־`==` שואל '
            + '"האם שני הדברים שווים?" ומחזיר נכון או לא נכון.\n\nזו הטעות הנפוצה ביותר של '
            + 'מתחילים, ופייתון בכוונה זורק שגיאה כשמבלבלים ביניהם בתוך `if`.',
          keyPoint: '`=` שם, `==` שואל.',
          example: '```python\nname = "דנה"      # שמירה\nif name == "דנה":  # שאלה\n'
            + '    print("שלום דנה")\n```',
          walk: [
            'השורה הראשונה שמה את הטקסט בשם name.',
            'השורה השנייה לא משנה כלום — היא רק שואלת אם הם שווים.',
          ],
          exercise: {
            prompt: 'איזה סימן צריך לבוא בתוך `if x __ 5:` כדי לבדוק אם x הוא 5?',
            kind: 'open',
            choices: [],
            answer: '==',
            hint: 'אחד מהם שומר ערך. אתה לא רוצה לשמור כאן — אתה רוצה לשאול.',
            why: 'בתוך `if` תמיד שואלים, ולכן `==`. סימן `=` שם היה מנסה לשמור ערך במקום לבדוק.',
            accept: ['=='],
            near: ['='],
          },
          reteach: {
            style: 'concrete',
            text: 'סימן אחד הוא פקודה, שניים הם שאלה. `x = 5` זה "קח את 5 ושים ב־x" — אתה '
              + 'משנה משהו. `x == 5` זה "רגע, האם x הוא 5?" — אתה רק בודק, שום דבר לא משתנה.',
            example: '```python\nx = 5        # עכשיו x הוא 5\nprint(x == 5)  # True\n'
              + 'print(x == 9)  # False\n```',
            keyPoint: 'שאלה מחזירה True או False. פקודה לא מחזירה כלום.',
            easier: {
              prompt: 'מה מדפיס `print(3 == 3)`?',
              kind: 'choice',
              choices: ['True', 'False', '3'],
              answer: 'True',
              hint: 'זו שאלה — האם 3 שווה ל־3?',
              why: 'שאלת השוואה מחזירה True כשהיא נכונה.',
              accept: ['true'],
              near: [],
            },
          },
        },
      ],
      summary: [
        '`if` מריץ את הבלוק המוזח רק כשהתנאי נכון, ו־`else` תופס את השאר.',
        'ההזחה היא מה שמסמן לפייתון איזה קוד שייך לתנאי.',
        '`=` שם ערך, `==` שואל אם שווה.',
      ],
      next: 'התוכנית יודעת להחליט. השלב הבא: לתת לה לחזור על פעולה בלי להעתיק שורות.',
    },
  },
  {
    id: 'd3',
    title: 'לולאות — לחזור בלי להעתיק',
    aim: 'להריץ את אותו קוד על כל פריט ברשימה.',
    minutes: 9,
    body: {
      title: 'לולאות — לחזור בלי להעתיק',
      intro: 'אחרי השיעור הזה לא תעתיק שורה חמש פעמים — תכתוב אותה פעם אחת ותגיד למחשב לחזור.',
      steps: [
        {
          id: 's1',
          title: 'for על רשימה',
          explain: '`for` עובר על אוסף פריטים, אחד־אחד. בכל סיבוב הוא שם את הפריט הנוכחי בשם '
            + 'שבחרת, ומריץ את הבלוק המוזח.\n\nהשם שאחרי `for` הוא שלך לבחירה — הוא נוצר מחדש '
            + 'בכל סיבוב.',
          keyPoint: 'הבלוק המוזח רץ פעם אחת לכל פריט.',
          example: '```python\nfor fruit in ["תפוח", "בננה"]:\n    print(fruit)\n# תפוח\n# בננה\n```',
          walk: [
            'סיבוב ראשון: fruit הוא "תפוח", והשורה מדפיסה אותו.',
            'סיבוב שני: fruit הוא "בננה".',
            'אין פריט שלישי, אז הלולאה נגמרת.',
          ],
          exercise: {
            prompt: 'כמה פעמים תרוץ השורה המוזחת ב־`for x in [1, 2, 3, 4]:`?',
            kind: 'open',
            choices: [],
            answer: '4',
            hint: 'ספור את הפריטים ברשימה.',
            why: 'הלולאה רצה פעם אחת לכל פריט, ויש ארבעה.',
            accept: ['4', 'ארבע', '4 פעמים'],
            near: [],
          },
          reteach: {
            style: 'analogy',
            text: 'תחשוב על ערימת מעטפות. אתה לוקח מעטפה, עושה איתה משהו, מניח, לוקח את '
              + 'הבאה — עד שהערימה נגמרת. `for` הוא היד; הרשימה היא הערימה; השם שאחרי for '
              + 'הוא המעטפה שבידך כרגע.',
            example: '```python\nfor n in [10, 20, 30]:\n    print(n)\n# 10\n# 20\n# 30\n```',
            keyPoint: 'מספר הסיבובים נקבע לפי גודל הרשימה, לא לפי מה שבפנים.',
            easier: {
              prompt: 'כמה שורות ידפיס `for n in [5, 6]:` עם `print(n)` בפנים?',
              kind: 'choice',
              choices: ['1', '2', '11'],
              answer: '2',
              hint: 'כמה פריטים יש ברשימה?',
              why: 'שני פריטים, שני סיבובים, שתי שורות.',
              accept: ['2'],
              near: [],
            },
          },
        },
        {
          id: 's2',
          title: 'range — רשימה שנוצרת לבד',
          explain: 'כשאתה רק רוצה לחזור מספר פעמים, אין טעם לכתוב רשימה ביד. `range(5)` נותן '
            + 'לך את המספרים מ־0 עד 4 — חמישה מספרים, אבל מתחילים מאפס ולא מגיעים ל־5.',
          keyPoint: '`range(n)` מתחיל ב־0 ונעצר לפני n.',
          example: '```python\nfor i in range(3):\n    print(i)\n# 0\n# 1\n# 2\n```',
          walk: [
            '`range(3)` מייצר 0, 1, 2.',
            'שלושה מספרים, שלושה סיבובים — אבל 3 עצמו לא מודפס.',
          ],
          exercise: {
            prompt: 'מה המספר האחרון ש־`for i in range(4)` ידפיס?',
            kind: 'choice',
            choices: ['3', '4', '5'],
            answer: '3',
            hint: 'הספירה מתחילה ב־0. ספור ארבעה מספרים מ־0.',
            why: 'range נעצר לפני המספר שנתת, אז 0, 1, 2, 3 — ארבעה מספרים שהאחרון בהם 3.',
            accept: ['3'],
            near: [],
          },
          reteach: {
            style: 'steps',
            text: 'שלב 1: קח את המספר שבסוגריים — כאן 4. שלב 2: זה מספר הסיבובים. '
              + 'שלב 3: הספירה מתחילה מ־0, לא מ־1. אז ארבעה סיבובים שמתחילים ב־0 נגמרים ב־3.',
            example: '```python\nfor i in range(2):\n    print(i)\n# 0\n# 1\n```',
            keyPoint: 'מספר הסיבובים הוא n. המספר האחרון הוא n פחות 1.',
            easier: {
              prompt: 'כמה מספרים יש ב־`range(2)`?',
              kind: 'choice',
              choices: ['1', '2', '3'],
              answer: '2',
              hint: 'המספר בסוגריים הוא הכמות.',
              why: 'שניים: 0 ו־1.',
              accept: ['2'],
              near: [],
            },
          },
        },
      ],
      summary: [
        '`for` מריץ את הבלוק המוזח פעם אחת לכל פריט.',
        'השם שאחרי `for` מקבל את הפריט הנוכחי בכל סיבוב.',
        '`range(n)` נותן n מספרים, מ־0 ועד n פחות 1.',
      ],
      next: 'עם משתנים, תנאים ולולאות אפשר כבר לכתוב תוכנית שלמה. הצעד הבא הטבעי הוא רשימות ופונקציות.',
    },
  },
];

/* ------------------------------------------------------------------ *
 * The course object the app stores
 * ------------------------------------------------------------------ */

export const DEMO_TOPIC = 'יסודות פייתון';

export function demoCourse(id) {
  return {
    id,
    demo: true,
    topic: DEMO_TOPIC,
    subject: DEMO_TOPIC,
    why: 'להתנסות באפליקציה בלי מפתח API.',
    minutes: 60,
    level: 'beginner',
    read: 'קורס הדגמה — התוכן כאן נכתב מראש, כדי שתוכל לראות איך שיעור עובד לפני שאתה מחבר מודל.',
    goal: 'לכתוב תוכנית פייתון קטנה עם משתנה, תנאי ולולאה.',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    placement: null,
    lessons: LESSONS.map((l) => ({
      id: l.id,
      title: l.title,
      aim: l.aim,
      minutes: l.minutes,
      status: 'todo',
      body: l.body,
      pos: 0,
      results: [],
      doneAt: 0,
    })),
    review: [],
    reteaches: 0,
  };
}

/* ------------------------------------------------------------------ *
 * Grading, without a model
 * ------------------------------------------------------------------ */

/** The answer split into comparable pieces, so "המספר 3." contains "3". */
function tokens(s) {
  return String(s || '').split(/[^0-9A-Za-z\u0590-\u05FF=+*/<>._-]+/).filter(Boolean);
}

function loose(s) {
  return String(s === null || s === undefined ? '' : s)
    .toLowerCase()
    .replace(/["'`׳״]/g, '')
    .replace(/[.,;:!?]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Checks an answer against the accepted list. Returns the same object shape
 * that normalize.feedback() produces, so the lesson screen cannot tell the
 * difference.
 *
 * `near` holds the answers that are on the right track without being right —
 * that is what makes "partly" possible here at all. Without a model this is a
 * string comparison, and the screen says so rather than implying a reading.
 */
export function gradeLocally(exercise, answer) {
  const given = loose(answer);
  const accept = (exercise.accept || [exercise.answer]).map(loose).filter(Boolean);
  const near = (exercise.near || []).map(loose).filter(Boolean);

  /*
   * "3" and "המספר 3" are the same answer.
   *
   * Requiring an accepted answer to be at least three characters before
   * allowing it to appear inside a longer reply meant that every short answer
   * — a digit, an operator, a single word — had to be typed alone, and anybody
   * who wrote a sentence around it was told they were wrong. A short answer is
   * matched on a token boundary instead: present as its own word, not merely
   * as a substring of another one.
   */
  const contains = (hay, needle) => (needle.length > 2
    ? hay.includes(needle)
    : tokens(hay).includes(needle));

  const hit = accept.some((a) => given === a || contains(given, a));
  const close = !hit && near.some((a) => given === a || contains(given, a));
  const verdict = hit ? 'correct' : (close ? 'partly' : 'wrong');

  const opening = {
    correct: 'בדיוק.',
    partly: 'אתה בכיוון.',
    wrong: 'לא הפעם — ובוא נראה למה.',
  }[verdict];

  const why = verdict === 'correct'
    ? (exercise.why || 'זו התשובה הנכונה.')
    : `${exercise.why || ''}`.trim() || 'התשובה הנכונה מתבססת על מה שהוסבר בצעד הזה.';

  return {
    verdict,
    opening,
    why,
    hint: verdict === 'correct' ? '' : exercise.hint,
    modelAnswer: exercise.answer,
    mastery: verdict === 'correct' ? 85 : (verdict === 'partly' ? 55 : 25),
    local: true,
  };
}

/** The pre-written second explanation for a demo step. */
export function demoReteach(step) {
  return step && step.reteach ? step.reteach : null;
}
