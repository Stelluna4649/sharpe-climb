import { reversalTargets } from './reversal.js';
import { SYMBOLS } from './universe.js';

export const LOOKBACK_HOURS = 720;
export const DAY_MS = 86400000;
const REBAL_EVERY_MS = 7 * DAY_MS;
const BAND = 0.50;

// Cross-sectional momentum: the head's reversal targets, sign-flipped.
// reversalTargets buys the past losers and sells the past winners;
// negating every weight buys the winners and sells the losers instead.
function momentumTargets(closes) {
  const moves = [];
  for (const [symbol, held] of closes) {
    if (held.length >= 2) {
      moves.push({ symbol, move: held[held.length - 1] / held[0] - 1 });
    }
  }
  const targets = reversalTargets(moves);
  for (const symbol of Object.keys(targets)) targets[symbol] = -targets[symbol];
  return targets;
}

// Total absolute change between two books, over the union of their symbols.
function totalChange(from, to) {
  let diff = 0;
  const keys = new Set([...Object.keys(from), ...Object.keys(to)]);
  for (const symbol of keys) diff += Math.abs((to[symbol] || 0) - (from[symbol] || 0));
  return diff;
}

export function createStrategy() {
  const closes = new Map(SYMBOLS.map((symbol) => [symbol, []]));
  let book = null;
  return {
    onBar(hour) {
      for (const symbol of SYMBOLS) {
        const bar = hour.bars[symbol];
        if (bar === undefined) continue;
        const held = closes.get(symbol);
        held.push(bar.c);
        if (held.length > LOOKBACK_HOURS + 1) held.shift();
      }
      if (book === null || hour.t % REBAL_EVERY_MS === 0) {
        const next = momentumTargets(closes);
        const adopt = Object.keys(next).length > 0
          && (book === null || totalChange(book, next) >= BAND);
        if (adopt) book = next;
      }
      return { ...book };
    },
  };
}
