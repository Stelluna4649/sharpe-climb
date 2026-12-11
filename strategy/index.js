import { reversalTargets } from './reversal.js';
import { SYMBOLS, FEE_BPS } from './universe.js';

export const LOOKBACK_HOURS = 720;
export const DAY_MS = 86400000;
const REBAL_EVERY_MS = 7 * DAY_MS;
const BAND = 0.50;
const SIGN = -1;
const ROUND_STEP = 0;
const FEE_AWARE = false;
const VOL_SCALE = false;

const GRID = 1000000;
const towardZero = (w) => {
  const q = Math.trunc(w * GRID);
  return q === 0 ? 0 : q / GRID;
};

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
        const moves = [];
        const vols = {};
        for (const [symbol, held] of closes) {
          if (held.length >= 2) {
            moves.push({ symbol, move: held[held.length - 1] / held[0] - 1 });
            if (VOL_SCALE) {
              let mean = 0;
              const rets = [];
              for (let i = 1; i < held.length; i++) { const r = Math.log(held[i] / held[i - 1]); rets.push(r); mean += r; }
              mean /= rets.length;
              let v = 0;
              for (const r of rets) v += (r - mean) * (r - mean);
              vols[symbol] = Math.sqrt(v / Math.max(1, rets.length - 1)) * Math.sqrt(held.length - 1);
            }
          }
        }
        let next;
        if (VOL_SCALE) {
          let total = 0;
          for (const m of moves) total += m.move;
          const centre = total / moves.length;
          const raw = moves.map((m) => ({ symbol: m.symbol, x: SIGN * (-(m.move - centre)) / Math.max(vols[m.symbol], 1e-9) }));
          let spread = 0;
          for (const r of raw) spread += Math.abs(r.x);
          next = {};
          if (spread > 0) for (const r of raw) { const w = towardZero(r.x / spread); if (w !== 0) next[r.symbol] = w; }
        } else {
          next = reversalTargets(moves);
          if (SIGN < 0) for (const k of Object.keys(next)) next[k] = -next[k];
        }
        if (FEE_AWARE) {
          let gross = 0;
          for (const k of Object.keys(next)) { next[k] = next[k] * (FEE_BPS[k] <= 4 ? 1 : 0.25); gross += Math.abs(next[k]); }
          if (gross > 0) for (const k of Object.keys(next)) next[k] = towardZero(next[k] / gross);
        }
        if (ROUND_STEP > 0) {
          let gross = 0;
          for (const k of Object.keys(next)) {
            next[k] = towardZero(Math.trunc(next[k] / ROUND_STEP) * ROUND_STEP * GRID / GRID);
            if (next[k] === 0) delete next[k]; else gross += Math.abs(next[k]);
          }
          if (gross > 0 && gross < 0.999) for (const k of Object.keys(next)) next[k] = towardZero(next[k] / gross);
        }
        if (Object.keys(next).length > 0) {
          if (book !== null && BAND > 0) {
            let diff = 0;
            const keys = new Set([...Object.keys(book), ...Object.keys(next)]);
            for (const k of keys) diff += Math.abs((next[k] || 0) - (book[k] || 0));
            if (diff >= BAND) book = next;
          } else {
            book = next;
          }
        }
      }
      return { ...book };
    },
  };
}
