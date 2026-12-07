// The static quality gate of a sharpe-climb check (tools/verify.mjs runs it after the scope, tools/verify-tree.mjs over
// a whole head), written from campaigns/spec-jq/repo/tools/gate/gate.mjs. Every tool reads the merged tree as DATA,
// parsing and tokenizing it, never importing or running a line of it, and every config is this directory's own (the
// image's /base: a merge can never change it). The tools are pinned in package.json and package-lock.json and
// installed into node_modules here when the image is built (a check has no network).
//
//   the merged tree    the head's strategy/ (`headDir`: the staged head at /input/head, or the image's /base when the
//                      check has no staged head) with the submission's files (`filesDir`, the desk's authentic bytes at
//                      /input/files) laid over it, written under `scratch` (in /output), and nothing else of either
//   ESLint             eslint.config.mjs over each submitted .js file (`lint: 'submitted'`), or over every .js file of
//                      the tree's strategy/ (`lint: 'all'`, the whole-tree check): complexity, max-lines, inline config
//                      off, unused directives, `@ts-*` silencers, the import and global ban list
//   dependency-cruiser depcruise.mjs over the tree's strategy/: no cycles, nothing imported from outside strategy/,
//                      every import resolvable
//   jscpd              duplication.mjs: <= 3% of the new code duplicated once the submission adds >= 20 new lines (a
//                      whole-tree check judges no new code: each landed change was held to it on its own check)
//
// runGate's answer: {ok, failures: [text], eslint, silencers, bans, depcruise, duplication}. `failures` names every
// refusal (capped at FAILURES_MAX), a path and line first. A tool that cannot run throws: the caller's FAULT, never the
// submission's refusal.

import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ESLint } from 'eslint';
import houseConfig from './eslint.config.mjs';
import { cruiseTree, STRATEGY_DIR } from './depcruise.mjs';
import { duplicationOf } from './duplication.mjs';

export const FAILURES_MAX = 50;
/** The rules that hold the ban list; their findings are counted as `bans`. */
const BAN_RULES = new Set(['no-restricted-globals', 'no-restricted-properties', 'no-restricted-syntax', 'gate/no-long-literal', 'no-eval', 'no-implied-eval', 'no-new-func', 'no-undef']);
const SILENCER_RULE = 'gate/no-ts-silencer';

/** Copies every regular file under `from` to `to` (links and anything else skipped, node_modules never entered). */
function copyTree(from, to) {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    if (name === 'node_modules' || name === '.git') continue;
    const src = join(from, name);
    const st = lstatSync(src);
    if (st.isDirectory()) copyTree(src, join(to, name));
    else if (st.isFile()) copyFileSync(src, join(to, name));
  }
}

/** The merged tree under `scratch`: the head's strategy/, then each submitted file over it. Returns its real path. */
export function mergeTree(headDir, filesDir, submitted, scratch) {
  const tree = join(scratch, 'tree');
  rmSync(tree, { recursive: true, force: true });
  mkdirSync(tree, { recursive: true });
  if (existsSync(join(headDir, STRATEGY_DIR))) copyTree(join(headDir, STRATEGY_DIR), join(tree, STRATEGY_DIR));
  for (const path of submitted) {
    mkdirSync(dirname(join(tree, path)), { recursive: true });
    writeFileSync(join(tree, path), readFileSync(join(filesDir, path)));
  }
  return realpathSync(tree);
}

/** Every .js file under the tree's strategy/, as tree-relative paths, sorted. */
export function strategyFiles(tree) {
  const out = [];
  const walk = (rel) => {
    const dir = join(tree, rel);
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const path = `${rel}/${name}`;
      const st = lstatSync(join(tree, path));
      if (st.isDirectory()) walk(path);
      else if (st.isFile() && name.endsWith('.js')) out.push(path);
    }
  };
  walk(STRATEGY_DIR);
  return out.sort();
}

const readOrNull = (path) => {
  try {
    return lstatSync(path).isFile() ? readFileSync(path, 'utf8') : null;
  } catch {
    return null;
  }
};

/**
 * The gate (the header): `headDir` the head's tree, `filesDir` the submitted files' directory, `submitted` their
 * relative paths (none on a whole-tree check), `scratch` a writable directory, `lint` 'submitted' or 'all'.
 */
export async function runGate({ headDir, filesDir = headDir, submitted = [], scratch, lint = 'submitted' }) {
  const tree = mergeTree(headDir, filesDir, submitted, scratch);
  const failures = [];
  const fail = (text) => {
    if (failures.length < FAILURES_MAX) failures.push(text);
  };
  const report = { ok: false, failures, eslint: { files: 0, errors: 0, warnings: 0 }, silencers: 0, bans: 0, depcruise: null, duplication: null };

  const eslint = new ESLint({ cwd: tree, overrideConfigFile: true, overrideConfig: houseConfig, warnIgnored: true });
  const js = lint === 'all' ? strategyFiles(tree) : submitted.filter((p) => p.endsWith('.js')).sort();
  for (const path of js) {
    const [result] = await eslint.lintText(readFileSync(join(tree, path), 'utf8'), { filePath: join(tree, path) });
    report.eslint.files += 1;
    for (const m of result.messages) {
      if (m.severity === 2) report.eslint.errors += 1;
      else report.eslint.warnings += 1;
      if (m.ruleId === SILENCER_RULE) report.silencers += 1;
      else if (BAN_RULES.has(m.ruleId)) report.bans += 1;
      fail(`${path}:${m.line ?? 0} ${m.ruleId ?? (m.fatal ? 'parse' : 'inline-config')}: ${m.message}`);
    }
  }

  const cruised = await cruiseTree(tree);
  report.depcruise = { modules: cruised.modules, violations: cruised.violations.length };
  for (const v of cruised.violations) fail(`${v.from} ${v.rule}${v.to === v.from ? '' : ` -> ${v.to}`}`);

  const changed = new Map();
  if (lint !== 'all') {
    for (const path of js.filter((p) => p.startsWith(`${STRATEGY_DIR}/`))) {
      changed.set(path, { prev: readOrNull(join(headDir, path)), next: readFileSync(join(tree, path), 'utf8') });
    }
  }
  report.duplication = await duplicationOf(tree, changed);
  if (!report.duplication.ok) {
    const d = report.duplication;
    fail(`duplication: ${d.duplicated_new_lines} of ${d.new_lines} new lines are in clones (${(d.ratio * 100).toFixed(2)}%, over 3%)`);
  }

  const problems = report.eslint.errors + report.eslint.warnings + cruised.violations.length + (report.duplication.ok ? 0 : 1);
  report.ok = problems === 0;
  return report;
}
