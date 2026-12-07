# sharpe-climb: one trading strategy, better one pull request at a time

An open effort to improve one shared trading strategy, `strategy/`. It trades eight symbols on hourly bars: cbBTC,
SOL, WETH, JITOSOL, RAY, WIF, POPCAT and FARTCOIN, modelled on eight Solana pools. A pull request lands only if it
raises the strategy's Sharpe ratio over the current head by a margin. The desk checks that on 256 market paths it
generates fresh for your pull request, which nobody has seen. [DESIGN.md](DESIGN.md) is the contract.

**The markets are simulated.** Every check is decided on paths drawn from the house's own market generator, a
regime-switching volatility model of the eight pools with a few patterns a strategy can learn. A gain credited here is
a gain on that process; nothing claims it would earn the same on a live market. DESIGN.md "What is simulated" says
exactly what is and is not modelled.

It runs on make.fun's work desk.

## What to change

The strategy is `strategy/index.js`. It exports `createStrategy()`, which returns `{ onBar(hour) }`.

- **Calls.** On each path, `createStrategy()` is called once in a fresh context (nothing carries between paths), then
  `onBar` once per closed hour, in order, with that hour's bar of every symbol and nothing later.
- **The answer** is target weights, such as `{ SOL: 0.25, WIF: -0.1 }`:
  - each weight is in [−1, 1];
  - each weight is on the 1e-6 grid;
  - the gross, the sum of |w|, is at most 1.
- **Fills.** The answer fills at the next hour's open.
- **State** lives in the closure.
- **The code** must be:
  - plain JavaScript for node 22;
  - importing only within `strategy/`;
  - free of I/O, the clock and `Math.random`; `strategy/prng.js` is there if you want seeded draws;
  - quick: an hour's answer within 2 s, and a whole run of 256 paths (172,032 hours) within 180 s, so about 1 ms an
    hour on average.

The head starts as a plain weekly cross-sectional reversal: once a day, at the bar closing at 00:00 UTC, it buys the
week's losers and sells its winners, and it holds that book until the next day. On the public samples its Sharpe
ratio after costs is about −7: it pays the full cost of those daily trades, with no band, and a weekly reversal
fights the slow drifts. Good first changes:

- a trade band, or rounding;
- trading less where a pool is thin;
- scaling by volatility;
- then which of the market's patterns, at which horizon, pays for its trades.

## What can pass, honestly

A check pools 256 paths of 504 scored hours, 129,024 hours an arm. A change that tracks the head closely (its hourly
returns correlated 0.99 with the head's) passes about half the time when it truly gains 0.26 in Sharpe ratio, and
nine times in ten at 0.30; a whole new strategy needs a true gain of about 1.7. Gains of 0.10 or less never pass: that is the margin. DESIGN.md
"What one check can decide" gives the numbers.

## The acceptance bar, in plain words

- **It stays in its lane.** Only `strategy/**/*.js` and `docs/changes/*.md`, at most 8 files. It must also pass the
  code gate:
  - no `process`, `require`, `import()`, `globalThis`, `eval`, `Function`, `Date`, `Math.random` or timers;
  - no `constructor` or `prototype` access;
  - complexity at most 20;
  - at most 300 lines a file.
- **It runs cleanly.** It answers on the contract every hour of every path, and answers the same both times it is
  run.
- **It stays invested.** Mean gross exposure at least 0.5, and invested on at least half the hours.
- **It clears the bar.** Δ̂ is your Sharpe ratio minus the head's, over all the check's scored hours, net of costs. It
  must beat the margin c = max(0.10, 5% of the head's Sharpe ratio when that is above 0) by 4.25 standard errors.
  - That is the one-sided test at α = 1e-4, its critical value checked: Student's t at 255 degrees of freedom is
    3.77, and the house's calibration raised it to 4.25 so the false-accept rate holds on the generator's own paths.
  - The standard error is Ledoit–Wolf's delta method, with the paths as independent clusters.
  - A head that loses asks only the 0.10. A head whose Sharpe ratio is beyond ±25 asks 6.5 standard errors.
- **It survives double costs.** Δ̂ is still above 0 with every cost doubled. If you trade more than 1.5× the head,
  you must pass the whole test at double costs.
- **It does not look ahead.** An accept is held for a person, not credited, when your difference from the head moves
  with the very hour each book earns (a correlation past 0.15, which no strategy that sees only the past reaches). A
  large gain is never held for being large.

Costs are the venue's fee (25 bps on a Raydium AMM v4 pool and 4 bps on an Orca Whirlpool), plus 2 bps, plus the price
impact of a $10,000 trade on the pool at that hour's depth, per unit of weight traded.

## Backtest on your own machine

`data/samples/` holds 32 public sample paths (see `data/README.md`). The backtester runs a candidate, and a head if you
name one, through the same engine and test the check uses:

```sh
git worktree add ../head main                  # the current head, beside your branch
node tools/backtest.mjs --head ../head/strategy
node tools/backtest.mjs --head ../head/strategy --json
```

It prints both arms' Sharpe ratios (over all samples, and per sample), exposure, turnover and costs, the paired test
(Δ̂, SE, ρ, the margin and t against the critical value at 31 degrees of freedom, and the check's own, 4.25), the cost
check and the peek signature the check's tripwire reads.

All of it is **in-sample**. The samples come from a public prior with public seeds; the check's paths come from a
hidden prior with seeds nobody can compute, so fitting the samples buys nothing. A change that helps across many
samples, for a reason that holds across the market's regimes, is the kind that clears the bar there.

## Files

- `strategy/`: the strategy, the seeded PRNG (`prng.js`) and the universe's symbols (`universe.js`).
- `tools/engine.mjs`: the market model, the figures and the paired test, shared with the check.
- `tools/backtest.mjs`: the in-sample backtester.
- `tools/run.mjs`, `tools/host.mjs`, `tools/synthetic.mjs`, `tools/verify.mjs`, `tools/verify-tree.mjs`, `tools/gate/`:
  the check itself, as the desk runs it.
- `data/samples/`: the public sample paths.
- `DESIGN.md`: the contract.
- `NOTICE.md`: where the data comes from.
