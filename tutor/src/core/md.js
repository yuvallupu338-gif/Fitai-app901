/*
 * md.js — the four pieces of markup a lesson is allowed to contain.
 *
 * A model asked for an explanation writes `**like this**` and fences its code
 * whether or not you ask it to, and showing those asterisks to the learner
 * looks like a bug. So this understands exactly four things — fenced code
 * blocks, inline `code`, **bold** and paragraph breaks — and renders them as
 * real elements.
 *
 * It builds nodes and sets textContent. It never assembles a string of HTML,
 * which is the property that matters: the text being rendered was written by a
 * model, from a prompt that may quote something the learner typed, and this
 * module is the only place in the app that turns any of it into structure.
 * Anything it does not recognise stays literal text.
 */

const MAX = 6000; // one card's worth of prose; longer is a runaway, not a lesson

const HEBREW = /[\u0590-\u05FF]/;

/** Inline run: `code` and **bold**, everything else literal. */
export function inline(text) {
  const frag = document.createDocumentFragment();
  const src = String(text == null ? '' : text).slice(0, MAX);
  // One pass, one regex, so a stray marker can never leave the parser in a
  // half-open state: whatever does not match is text.
  const re = /`([^`\n]+)`|\*\*([^*\n]+(?:\*(?!\*)[^*\n]*)*)\*\*/g;
  let last = 0;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (m.index > last) frag.appendChild(document.createTextNode(src.slice(last, m.index)));
    if (m[1] !== undefined) {
      const c = document.createElement('code');
      /*
       * `code` is left-to-right by default, because `for i in range(10)`
       * reversed is not code any more. But a model teaching in Hebrew also
       * back-ticks Hebrew — a term, a formula written in words — and forcing
       * THAT left-to-right flips the order of the words inside it, so a line
       * that says "the name is on the left" renders with the name on the
       * right. So the direction follows the content.
       */
      c.className = HEBREW.test(m[1]) ? 'tick he' : 'tick';
      c.textContent = m[1];
      frag.appendChild(c);
    } else {
      const b = document.createElement('strong');
      b.textContent = m[2];
      frag.appendChild(b);
    }
    last = re.lastIndex;
  }
  if (last < src.length) frag.appendChild(document.createTextNode(src.slice(last)));
  return frag;
}

/** A single paragraph element carrying an inline run. */
export function para(text, cls) {
  const p = document.createElement('p');
  if (cls) p.className = cls;
  p.appendChild(inline(text));
  return p;
}

/**
 * Block-level render: paragraphs plus fenced code.
 *
 * `cls` is put on every paragraph so a caller can size the prose (`.teach`)
 * without wrapping the whole thing in another element.
 */
export function render(text, cls) {
  const frag = document.createDocumentFragment();
  const src = String(text == null ? '' : text).replace(/\r\n?/g, '\n').slice(0, MAX);

  // Split on fences. An odd number of fences means the last one never closed;
  // the tail is then prose, not an unterminated code block that eats the rest.
  const parts = src.split(/```/);
  parts.forEach((part, i) => {
    const isCode = i % 2 === 1 && i < parts.length - 1;
    if (isCode) {
      const body = part.replace(/^[a-zA-Z0-9+#.-]*\n/, '').replace(/\n+$/, '');
      if (!body.trim()) return;
      const pre = document.createElement('pre');
      pre.className = 'block';
      pre.textContent = body;
      frag.appendChild(pre);
      return;
    }
    const prose = i % 2 === 1 ? '```' + part : part; // the unclosed fence, shown as typed
    for (const chunk of prose.split(/\n{2,}/)) {
      const t = chunk.trim();
      if (t) frag.appendChild(para(t, cls));
    }
  });
  return frag;
}
