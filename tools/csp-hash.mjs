#!/usr/bin/env node
/*
 * csp-hash.mjs — re-stamp the hash-based Content-Security-Policy of a
 * single-file page after its inline <style> or <script> changed.
 *
 * A page that inlines its one stylesheet and its one script cannot use
 * 'self' and must not use 'unsafe-inline'; it names the two blocks by hash
 * instead, which also works from file://. Editing either block invalidates
 * the hash and the page goes blank with a CSP violation in the console —
 * run this to make the policy match the file again:
 *
 *   node tools/csp-hash.mjs work-hours/index.html
 *
 * The page must contain exactly one <style> and one <script> block, and an
 * existing meta CSP with script-src/style-src hash sources to update.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const file = process.argv[2];
if (!file) { console.error('usage: node tools/csp-hash.mjs <page.html>'); process.exit(1); }

let html = readFileSync(file, 'utf8');
const one = (re, what) => {
  const m = [...html.matchAll(re)];
  if (m.length !== 1) { console.error(`expected exactly one ${what}, found ${m.length}`); process.exit(1); }
  return m[0][1];
};
const sha = s => `'sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}'`;
const styleHash = sha(one(/<style>([\s\S]*?)<\/style>/g, '<style> block'));
const scriptHash = sha(one(/<script>([\s\S]*?)<\/script>/g, '<script> block'));

const meta = /(<meta http-equiv="Content-Security-Policy" content=")([^"]*)(">)/;
if (!meta.test(html)) { console.error('no meta Content-Security-Policy found in ' + file); process.exit(1); }
html = html.replace(meta, (_, a, policy, z) => {
  policy = policy
    .replace(/script-src [^;]*/, `script-src ${scriptHash}`)
    .replace(/style-src [^;]*/, `style-src ${styleHash}`);
  return a + policy + z;
});
writeFileSync(file, html);
console.log(`${file}\n  script-src ${scriptHash}\n  style-src  ${styleHash}`);
