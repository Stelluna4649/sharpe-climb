// The gate's module-graph check: dependency-cruiser (18.9.0, from the image's /base/tools/gate/node_modules) over the
// merged tree's strategy/, which it parses and never runs, under these rules (written from campaigns/spec-jq's
// depcruise.mjs; sharpe-climb has no design of layers, and strategy/prng.js is provided for a strategy that wants it, so
// a module nothing imports is no fault):
//
//   no-circular           no import cycle
//   inside-strategy       strategy/ imports only modules inside strategy/: no node builtin, no package, nothing above it
//   not-resolvable        every import names a file that is there
//
// Every rule is an error; any violation fails the gate. Option names checked against dependency-cruiser 18.9.0's
// types (types/options.d.mts, types/restrictions.d.mts, types/rule-set.d.mts).

import { cruise } from 'dependency-cruiser';

export const STRATEGY_DIR = 'strategy';
export const ENTRY = 'strategy/index.js';

/** The rule set (the header). */
export function ruleSet() {
  return {
    forbidden: [
      { name: 'no-circular', severity: 'error', from: {}, to: { circular: true } },
      { name: 'inside-strategy', severity: 'error', from: { path: '^strategy/' }, to: { pathNot: '^strategy/' } },
      { name: 'not-resolvable', severity: 'error', from: {}, to: { couldNotResolve: true } },
    ],
  };
}

/**
 * dependency-cruiser over `treeDir`/strategy: {modules, violations: [{rule, from, to}]}. Throws when the cruise itself
 * fails (a tool fault, not the submission's).
 */
export async function cruiseTree(treeDir) {
  const result = await cruise([STRATEGY_DIR], {
    baseDir: treeDir,
    validate: true,
    ruleSet: ruleSet(),
    moduleSystems: ['es6'],
    doNotFollow: { path: 'node_modules' },
    tsPreCompilationDeps: false,
    preserveSymlinks: false,
    cache: false,
    outputType: 'json',
  });
  const out = typeof result.output === 'string' ? JSON.parse(result.output) : result.output;
  const violations = (out.summary?.violations ?? []).map((v) => ({ rule: v.rule.name, from: v.from, to: v.to }));
  const key = (v) => `${v.rule} ${v.from} ${v.to}`;
  violations.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  return { modules: out.modules?.length ?? 0, violations };
}
