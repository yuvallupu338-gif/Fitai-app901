/*
 * providers.js — the model vendors this app can talk to, and the shape each
 * one wants its request in.
 *
 * Same two vendors as FitAI, and they still differ in more than a hostname:
 * Anthropic takes the system prompt as a top-level field and returns a tool
 * call as a content block with an already-parsed object; the OpenAI-compatible
 * ones take system as the first message and return the tool arguments as a
 * JSON *string*, which can therefore arrive malformed inside a perfectly
 * healthy HTTP 200.
 *
 * Every request this app makes is a tool call. A tutor that returned prose
 * would be a chat window; the whole app — the step order, the review queue,
 * the pace decisions — is built on the answer arriving as a named object with
 * fields, so free text is never asked for and never accepted.
 */

function anthropicHeaders(key) {
  return {
    'content-type': 'application/json',
    'x-api-key': key,
    'anthropic-version': '2023-06-01',
    // Without this the API rejects any request whose Origin is a browser.
    'anthropic-dangerous-direct-browser-access': 'true',
  };
}

function anthropicBody(req) {
  return {
    model: req.model,
    max_tokens: req.maxTokens,
    system: req.system,
    messages: req.messages,
    tools: [{
      name: req.tool.name,
      description: req.tool.description,
      input_schema: req.tool.schema,
    }],
    tool_choice: { type: 'tool', name: req.tool.name },
  };
}

function anthropicExtract(data, toolName) {
  const block = (data.content || []).find((c) => c && c.type === 'tool_use' && c.name === toolName);
  if (block && block.input && typeof block.input === 'object') return { ok: true, input: block.input };
  return { ok: false, stop: data.stop_reason };
}

function bearerHeaders(key) {
  return { 'content-type': 'application/json', authorization: `Bearer ${key}` };
}

function openaiBody(req) {
  const messages = req.system
    ? [{ role: 'system', content: req.system }].concat(req.messages)
    : req.messages.slice();
  return {
    model: req.model,
    max_tokens: req.maxTokens,
    messages,
    tools: [{
      type: 'function',
      function: {
        name: req.tool.name,
        description: req.tool.description,
        parameters: req.tool.schema,
      },
    }],
    tool_choice: { type: 'function', function: { name: req.tool.name } },
  };
}

function openaiExtract(data, toolName) {
  const msg = ((data.choices || [])[0] || {}).message || {};
  const call = (msg.tool_calls || []).find((c) => c && c.function && c.function.name === toolName);
  if (!call) return { ok: false, stop: ((data.choices || [])[0] || {}).finish_reason };
  try {
    const input = JSON.parse(call.function.arguments);
    if (input && typeof input === 'object') return { ok: true, input };
  } catch (e) { /* fall through to the same "no usable tool call" path */ }
  return { ok: false, stop: 'bad_arguments' };
}

export const PROVIDERS = [
  {
    id: 'anthropic',
    label: 'Anthropic',
    endpoint: 'https://api.anthropic.com/v1/messages',
    consoleHost: 'console.anthropic.com',
    keyHint: 'sk-ant-…',
    // Anthropic documents and supports calls straight from a browser.
    browserOk: true,
    headers: anthropicHeaders,
    body: anthropicBody,
    extract: anthropicExtract,
    models: [
      {
        value: 'claude-sonnet-5',
        label: 'מהיר',
        desc: 'בונה שיעור בכמה שניות ומסביר טוב. ברירת המחדל.',
      },
      {
        value: 'claude-opus-5',
        label: 'מעמיק',
        desc: 'איטי ויקר יותר. עדיף לנושאים מסובכים ולבדיקת תשובות פתוחות.',
      },
    ],
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    endpoint: 'https://api.deepseek.com/chat/completions',
    consoleHost: 'platform.deepseek.com',
    keyHint: 'sk-…',
    // Not documented as browser-callable. The request may be refused by the
    // browser before it leaves the machine, and the error path says so.
    browserOk: false,
    headers: bearerHeaders,
    body: openaiBody,
    extract: openaiExtract,
    models: [
      { value: 'deepseek-v4-flash', label: 'מהיר', desc: 'זול ומהיר. מספיק לרוב השיעורים.' },
      { value: 'deepseek-v4-pro', label: 'מעמיק', desc: 'איטי ויקר יותר, מדייק יותר בנושאים מורכבים.' },
    ],
  },
];

const BY_ID = new Map(PROVIDERS.map((p) => [p.id, p]));

export function providerById(id) { return BY_ID.get(id) || null; }

export function modelsOf(provider) { return provider ? provider.models.slice() : []; }

export function defaultProvider() { return PROVIDERS[0]; }
