/*
 * schemas.js — the five things this app ever asks a model for.
 *
 * THE SHAPE IS THE TEACHING METHOD.
 *
 * The rules this tutor follows — one small piece at a time, an example after
 * every explanation, an exercise after every example, never a bare "wrong" —
 * could have been written as sentences in a prompt and hoped for. They are
 * written here instead, as required fields.
 *
 * A lesson is not a list of paragraphs; it is a list of STEPS, and a step
 * cannot exist without an explanation, an example and an exercise, because the
 * schema will not let one through without all three. Feedback cannot exist
 * without a `why`. An exercise cannot exist without a `hint`. A model that
 * would rather write six paragraphs and move on is structurally unable to.
 *
 * What the schema cannot enforce — that the fields are short, simple and in
 * Hebrew, that the hint nudges rather than gives away — is what the prompts in
 * tutor.js are for, and what normalize.js checks after the fact.
 */

const str = (desc, max) => ({ type: 'string', description: desc, maxLength: max || 600 });
const strList = (desc, maxItems, maxLen) => ({
  type: 'array', description: desc, maxItems, items: { type: 'string', maxLength: maxLen || 300 },
});

/* The exercise object, shared by a lesson step and by a re-teach. Both need
   exactly the same thing, and two copies of it would drift. */
const EXERCISE = {
  type: 'object',
  description: 'תרגיל קטן אחד על מה שהוסבר עכשיו. לא מבחן — בדיקה אחת קצרה.',
  properties: {
    prompt: str('השאלה עצמה. שאלה אחת בלבד, קצרה וברורה.', 400),
    kind: {
      type: 'string', enum: ['open', 'choice'],
      description: '"choice" לשאלת בחירה עם אפשרויות, "open" לשאלה שדורשת תשובה חופשית.',
    },
    choices: strList('האפשרויות, רק כאשר kind הוא "choice". בין 2 ל־4, אחת מהן נכונה.', 4, 200),
    answer: str('התשובה הנכונה. בשאלת בחירה — הטקסט המדויק של האפשרות הנכונה.', 400),
    hint: str('רמז עדין שמכוון לכיוון הנכון בלי לתת את התשובה. חובה.', 300),
    why: str('למה זו התשובה — משפט או שניים שמסבירים את העיקרון, לא רק מה נכון.', 400),
  },
  required: ['prompt', 'kind', 'answer', 'hint', 'why'],
  additionalProperties: false,
};

/* ------------------------------------------------------------------ *
 * 1. Checking the level — two or three short questions
 * ------------------------------------------------------------------ */

export const ASK_PLACEMENT = {
  name: 'ask_placement',
  description: 'מחזיר 2–3 שאלות קצרות שיגלו את רמת הלומד בנושא שביקש.',
  schema: {
    type: 'object',
    properties: {
      subject: str('שם הנושא כפי שכדאי להציג אותו — קצר, 2–5 מילים.', 80),
      questions: {
        type: 'array',
        description: 'בין 2 ל־3 שאלות. כל שאלה בודקת דבר אחר, וכולן קצרות.',
        minItems: 2,
        maxItems: 3,
        items: {
          type: 'object',
          properties: {
            q: str('השאלה. שאלה אחת בלבד, בשפה פשוטה.', 300),
            kind: { type: 'string', enum: ['open', 'choice'] },
            choices: strList('האפשרויות, רק כאשר kind הוא "choice". בין 2 ל־4.', 4, 160),
            probes: str('מה השאלה הזאת בודקת. משפט קצר, מוצג ללומד כהסבר.', 160),
          },
          required: ['q', 'kind'],
          additionalProperties: false,
        },
      },
    },
    required: ['subject', 'questions'],
    additionalProperties: false,
  },
};

/* ------------------------------------------------------------------ *
 * 2. Reading the answers and building the course, in one call
 * ------------------------------------------------------------------ */

export const PLAN_COURSE = {
  name: 'plan_course',
  description: 'קורא את תשובות הלומד, קובע רמה, ובונה תוכנית לימודים קצרה ומעשית.',
  schema: {
    type: 'object',
    properties: {
      level: {
        type: 'string', enum: ['beginner', 'intermediate', 'advanced'],
        description: 'הרמה שעולה מהתשובות. בספק — הנמוכה מבין השתיים.',
      },
      read: str('מה הבנת על הלומד מהתשובות שלו. 1–2 משפטים, מנוסח אליו בגוף שני, בלי להתנשא.', 400),
      goal: str('מה הוא יֵדע לעשות בסוף הקורס. משפט אחד קונקרטי ומדיד.', 300),
      lessons: {
        type: 'array',
        description: 'בין 4 ל־8 שיעורים, כל אחד צעד אחד קטן קדימה, בסדר שבו צריך ללמוד אותם.',
        minItems: 3,
        maxItems: 8,
        items: {
          type: 'object',
          properties: {
            title: str('שם השיעור. קצר וקונקרטי.', 120),
            aim: str('מה הלומד יוכל לעשות בסוף השיעור הזה. משפט אחד.', 240),
            minutes: { type: 'integer', description: 'כמה דקות השיעור לוקח. בין 5 ל־30.', minimum: 5, maximum: 30 },
          },
          required: ['title', 'aim', 'minutes'],
          additionalProperties: false,
        },
      },
    },
    required: ['level', 'read', 'goal', 'lessons'],
    additionalProperties: false,
  },
};

/* ------------------------------------------------------------------ *
 * 3. Writing one lesson
 * ------------------------------------------------------------------ */

export const WRITE_LESSON = {
  name: 'write_lesson',
  description: 'כותב שיעור אחד: 2–4 צעדים, ובכל צעד הסבר, דוגמה ותרגיל.',
  schema: {
    type: 'object',
    properties: {
      title: str('שם השיעור.', 120),
      intro: str('משפט פתיחה אחד: מה הולך לקרות כאן ולמה זה שווה את הזמן.', 300),
      steps: {
        type: 'array',
        description: 'בין 2 ל־4 צעדים. כל צעד הוא רעיון אחד בלבד — לא שניים.',
        minItems: 2,
        maxItems: 4,
        items: {
          type: 'object',
          properties: {
            title: str('שם הצעד. 2–5 מילים.', 90),
            explain: str(
              'ההסבר. שפה פשוטה, בלי ז׳רגון שלא הוסבר, 3–6 משפטים. רעיון אחד בלבד.', 1200),
            key_point: str('המשפט האחד שכדאי לזכור מהצעד הזה.', 220),
            example: str('דוגמה פשוטה וקונקרטית אחת להסבר. אם זה קוד — בתוך גדר ```.', 900),
            example_steps: strList('פירוק הדוגמה לשלבים, עד 5 שורות. אפשר להשאיר ריק.', 5, 200),
            exercise: EXERCISE,
          },
          required: ['title', 'explain', 'key_point', 'example', 'exercise'],
          additionalProperties: false,
        },
      },
      summary: strList('סיכום השיעור: 2–4 נקודות קצרות, מה נלמד כאן.', 4, 220),
      next: str('הצעד הבא המומלץ, במשפט אחד.', 240),
    },
    required: ['title', 'steps', 'summary', 'next'],
    additionalProperties: false,
  },
};

/* ------------------------------------------------------------------ *
 * 4. Checking one answer
 * ------------------------------------------------------------------ */

export const GRADE_ANSWER = {
  name: 'grade_answer',
  description: 'בודק תשובה אחת של הלומד ומחזיר משוב שמסביר ומכוון.',
  schema: {
    type: 'object',
    properties: {
      verdict: {
        type: 'string', enum: ['correct', 'partly', 'wrong'],
        description: 'correct = נכון בעיקרון גם אם הניסוח שונה. partly = תפס חלק. wrong = פספס.',
      },
      opening: str('משפט פתיחה קצר ומעודד, מותאם למה שהוא באמת כתב. לא "כל הכבוד" גנרי.', 200),
      why: str(
        'למה התשובה נכונה או לא — מה בדיוק במה שהוא כתב עובד או לא עובד. חובה, גם כשנכון.', 600),
      hint: str(
        'רמז עדין לניסיון הבא: מכוון לכיוון בלי לתת את התשובה. חובה כשלא נכון לגמרי.', 300),
      model_answer: str('התשובה המלאה, להצגה אחרי שהוא ניסה.', 500),
      mastery: {
        type: 'integer',
        description: 'עד כמה הוא שולט ברעיון הזה, 0–100, לפי התשובה הזאת בלבד.',
        minimum: 0, maximum: 100,
      },
    },
    required: ['verdict', 'why', 'model_answer', 'mastery'],
    additionalProperties: false,
  },
};

/* ------------------------------------------------------------------ *
 * 5. Explaining the same thing a second way
 * ------------------------------------------------------------------ */

export const RETEACH = {
  name: 'reteach',
  description: 'מסביר את אותו רעיון מחדש בדרך אחרת, ונותן תרגיל קל יותר עליו.',
  schema: {
    type: 'object',
    properties: {
      style: {
        type: 'string', enum: ['analogy', 'steps', 'concrete'],
        description: 'הדרך שנבחרה: אנלוגיה מהחיים, פירוק לשלבים, או דוגמה קונקרטית מאוד.',
      },
      text: str('ההסבר החדש. חייב לתקוף את הרעיון מזווית אחרת, לא לחזור על אותן מילים.', 1200),
      example: str('דוגמה חדשה, פשוטה יותר מהקודמת.', 900),
      key_point: str('המשפט האחד שכדאי לזכור.', 220),
      easier: EXERCISE,
    },
    required: ['style', 'text', 'example', 'key_point', 'easier'],
    additionalProperties: false,
  },
};

/* ------------------------------------------------------------------ *
 * 6. Answering a question the learner asked
 * ------------------------------------------------------------------ */

export const ANSWER_QUESTION = {
  name: 'answer_question',
  description: 'עונה על שאלה אחת של הלומד על מה שנלמד עכשיו, קצר ולעניין.',
  schema: {
    type: 'object',
    properties: {
      answer: str(
        'התשובה. קצרה — 2–5 משפטים. עונה על מה שנשאל ולא על משהו סמוך. '
        + 'אם השאלה חורגת מהשיעור, ענה בקצרה ואמור שנגיע לזה בהמשך.', 900),
      example: str('דוגמה קצרה אחת, רק אם היא באמת מבהירה. אפשר להשאיר ריק.', 700),
      relevance: {
        type: 'string', enum: ['on_topic', 'ahead', 'off_topic'],
        description: 'on_topic = על החומר הנוכחי. ahead = נכון אבל מוקדם. off_topic = לא קשור לקורס.',
      },
    },
    required: ['answer', 'relevance'],
    additionalProperties: false,
  },
};

export const TOOLS = {
  ASK_PLACEMENT, PLAN_COURSE, WRITE_LESSON, GRADE_ANSWER, RETEACH, ANSWER_QUESTION,
};
