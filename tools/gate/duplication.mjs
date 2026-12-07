// The gate's duplication check over NEW code: jscpd (4.3.0, from the image's /base/tools/gate/node_modules; its CommonJS
// build, since 4.3.0's ES module entry imports `colors/safe` with no extension and does not load) over the merged
// tree's strategy/, which it tokenizes and never runs.
//
//   new lines          a submitted strategy/**/*.js file's non-blank lines that are not in the head's version of that file
//                      (a longest-common-subsequence line diff; a file the head lacks is new throughout)
//   duplicated         a new line inside a clone jscpd reports (either side of the clone, the clone's other side
//                      anywhere in strategy/, the same file included)
//   the rule           once the submission adds >= DUP_MIN_NEW_LINES new lines, duplicated / new <= DUP_MAX_RATIO
//
// jscpd's own knobs are its defaults written out (minLines 5, minTokens 50, mode mild), with its file size and line caps
// raised so no file of the tree is skipped.

import { createRequire } from 'node:module';
import { join } from 'node:path';

export const DUP_MIN_NEW_LINES = 20;
export const DUP_MAX_RATIO = 0.03;
export const JSCPD_OPTIONS = { minLines: 5, minTokens: 50, mode: 'mild', maxLines: 1_000_000, maxSize: '16mb' };

const splitLines = (text) => text.replace(/\r\n?/g, '\n').split('\n');

/**
 * The 1-based numbers of `next`'s lines that are not in `prev` (null when the head has no such file: every line), by a
 * longest common subsequence of the two line lists. Blank lines are never new.
 */
export function newLineNumbers(prev, next) {
  const b = splitLines(next);
  const out = [];
  if (prev === null) {
    b.forEach((l, i) => {
      if (l.trim() !== '') out.push(i + 1);
    });
    return out;
  }
  const a = splitLines(prev);
  // Trim the common head and tail, then an LCS table over what is left.
  let lo = 0;
  while (lo < a.length && lo < b.length && a[lo] === b[lo]) lo += 1;
  let ha = a.length;
  let hb = b.length;
  while (ha > lo && hb > lo && a[ha - 1] === b[hb - 1]) {
    ha -= 1;
    hb -= 1;
  }
  const n = ha - lo;
  const m = hb - lo;
  const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i][j] = a[lo + i] === b[lo + j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (j < m) {
    if (i < n && a[lo + i] === b[lo + j]) {
      i += 1;
      j += 1;
    } else if (i < n && table[i + 1][j] >= table[i][j + 1]) {
      i += 1;
    } else {
      if (b[lo + j].trim() !== '') out.push(lo + j + 1);
      j += 1;
    }
  }
  return out;
}

/**
 * The duplication of the new code of `changed` (Map: tree-relative path -> {prev: head text | null, next: merged
 * text}, strategy/**\/*.js only) in the tree at `treeDir`: {new_lines, duplicated_new_lines, ratio, applied, clones, ok}.
 */
export async function duplicationOf(treeDir, changed) {
  const fresh = new Map();
  let total = 0;
  for (const [path, { prev, next }] of changed) {
    const lines = newLineNumbers(prev, next);
    if (lines.length > 0) fresh.set(join(treeDir, path), { path, lines: new Set(lines), dup: new Set() });
    total += lines.length;
  }
  const report = { new_lines: total, duplicated_new_lines: 0, ratio: 0, applied: total >= DUP_MIN_NEW_LINES, clones: 0, ok: true };
  if (!report.applied) return report;
  const { detectClones } = createRequire(import.meta.url)('jscpd');
  const clones = await detectClones({
    ...JSCPD_OPTIONS,
    path: [join(treeDir, 'strategy')],
    format: ['javascript'],
    silent: true,
    reporters: [],
    gitignore: false,
    absolute: true,
  });
  for (const c of clones) {
    let touches = false;
    for (const side of [c.duplicationA, c.duplicationB]) {
      const f = fresh.get(side.sourceId);
      if (f === undefined) continue;
      for (let l = side.start.line; l <= side.end.line; l++) {
        if (f.lines.has(l)) {
          f.dup.add(l);
          touches = true;
        }
      }
    }
    if (touches) report.clones += 1;
  }
  for (const f of fresh.values()) report.duplicated_new_lines += f.dup.size;
  report.ratio = Number((report.duplicated_new_lines / total).toFixed(4));
  report.ok = report.duplicated_new_lines <= DUP_MAX_RATIO * total;
  return report;
}
