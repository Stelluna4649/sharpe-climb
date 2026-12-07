// The shared strategy (DESIGN.md "The strategy contract"). createStrategy() is called once; onBar(hour) once per
// closed hour, in order, with that hour's bar of every symbol and nothing later; it answers target weights that fill
// at the next hour's open. State lives in this closure.
//
// The seed head (DESIGN.md "The seed head"): a weekly cross-sectional reversal over the eight pools, rebalanced once a
// day. At the first hour it can (two closes held) and then at each bar closing at 00:00 UTC, it takes each symbol's
// return over the last LOOKBACK_HOURS hours (as many as it holds, up to that) and buys the losers and sells the
// winners, dollar-neutral, gross 1 (strategy/reversal.js). Between rebalances it answers the same book, so it trades
// once a day, entries and exits alike; its trades still pay the whole cost every day, with no band and no regard for
// a pool's depth.
import { reversalTargets } from './reversal.js';
import { SYMBOLS } from './universe.js';

/** The reversal's lookback: one week of hourly closes. */
export const LOOKBACK_HOURS = 168;
/** The rebalance: the bar whose close is a whole UTC day (t, in ms, a multiple of a day). */
export const DAY_MS = 86400000;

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
      if (book === null || hour.t % DAY_MS === 0) {
        const moves = [];
        for (const [symbol, held] of closes) {
          if (held.length >= 2) moves.push({ symbol, move: held[held.length - 1] / held[0] - 1 });
        }
        const next = reversalTargets(moves);
        if (Object.keys(next).length > 0) book = next;
      }
      return { ...book };
    },
  };
}
