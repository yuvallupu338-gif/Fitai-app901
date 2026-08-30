import { plans, config } from './config.js';

const liveEnabled = () => Boolean(config.aiApiKey) && ['anthropic', 'claude'].includes(config.aiProvider);

export async function coachReply({ message, enrollment, path, planId, history = [], coachStyle = 'supportive' }) {
  if (liveEnabled()) {
    try {
      return await claudeReply({ message, enrollment, path, planId, history, coachStyle });
    } catch (e) {
      console.error('ai_provider_failed, falling back to demo coach:', e?.message || e);
    }
  }
  return demoReply({ message, enrollment, path, planId });
}

async function claudeReply({ message, enrollment, path, planId, history, coachStyle }) {
  const goal = enrollment?.customGoal || path?.goal || 'להתקדם באופן מדיד';
  const styleMap = { supportive: 'תומך ומעודד', direct: 'ישיר וענייני', playful: 'קליל ומשחקי' };
  const system = [
    'אתה "המאמן" של LEVELUP AI – פלטפורמת למידה מבוססת-משחק לצעירים.',
    `מטרת הלומד: ${goal}.`,
    path?.title ? `המסלול הפעיל: ${path.title}.` : '',
    enrollment?.level ? `רמת הלומד: ${enrollment.level}.` : '',
    `סגנון האימון המבוקש: ${styleMap[coachStyle] || styleMap.supportive}.`,
    'כללי עבודה מחייבים:',
    '- רמז לפני פתרון: לעולם אל תמסור תשובה מלאה לשאלת משימה או חידון. תן רמז מדורג, שאל מה כבר נוסה, וכוון לצעד הקטן הבא.',
    '- ענה בשפת ההודעה של הלומד (ברירת מחדל: עברית).',
    '- תשובות קצרות: עד כ-120 מילים, בלי כותרות.',
    '- שמור על תוכן בטוח ומתאים לגיל, בלי בקשת פרטים אישיים.',
    '- אם השאלה אינה קשורה ללמידה או למסלול, הפנה בעדינות חזרה למשימה הנוכחית.'
  ].filter(Boolean).join('\n');

  const messages = [];
  for (const m of [...history.slice(-10), { role: 'user', content: message }]) {
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const content = String(m.content || '').slice(0, 2000);
    if (!content) continue;
    const last = messages.at(-1);
    if (last && last.role === role) last.content += `\n${content}`;
    else messages.push({ role, content });
  }
  if (messages[0]?.role !== 'user') messages.shift();

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': config.aiApiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'server-side-fallback-2026-07-01'
    },
    body: JSON.stringify({ model: config.aiModel, max_tokens: 1024, fallbacks: 'default', system, messages }),
    signal: AbortSignal.timeout(60000)
  });
  if (!res.ok) throw new Error(`ai_http_${res.status}`);
  const data = await res.json();
  if (data.stop_reason === 'refusal') throw new Error('ai_refusal');
  const text = (data.content || []).filter(c => c.type === 'text').map(c => c.text).join('').trim();
  if (!text) throw new Error('ai_empty_reply');
  return { reply: text.slice(0, 4000), demo: false, model: data.model, planLimit: plans[planId]?.coachDailyLimit || 5 };
}

function demoReply({ message, enrollment, path, planId }) {
  const m = String(message || '').toLowerCase();
  const goal = enrollment?.customGoal || path?.goal || 'להתקדם באופן מדיד';
  let reply;
  if (/תשובה|answer|פתרון|solution/.test(m)) reply = 'אתן קודם רמז: פרק את המשימה לשלב הקטן ביותר שאפשר לבדוק. כתוב מה כבר ניסית, ואכוון אותך בלי לקפוץ ישר לפתרון.';
  else if (/קשה|תקוע|לא מצליח|stuck|hard/.test(m)) reply = `נקטין את הצעד. המטרה שלך היא ${goal}. בחר פעולה אחת של 10 דקות, בדוק מה השתנה, ורק אז המשך לשלב הבא.`;
  else reply = `המטרה שלך היא ${goal}. התמקד עכשיו במשימה אחת, בדוק אותה מול קריטריון ההשלמה, ורק אחר כך הוסף קושי. כתוב מה ניסית ומה קרה כדי לקבל כיוון מדויק יותר.`;
  return { reply, demo: true, planLimit: plans[planId]?.coachDailyLimit || 5 };
}
