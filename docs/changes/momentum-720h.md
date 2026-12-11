# Momentum instead of reversal (720h, weekly, band 0.50)

One change, in `strategy/index.js` only.

The head trades a daily cross-sectional reversal: it buys the day's losers and
sells the winners, rebalanced every day with no no-trade band, so it pays the
full cost of its trades daily. The market model in DESIGN.md instead has slow
drifts that persist for weeks, which the reversal trades against.

This change:
- flips the sign: buy the winners, sell the losers (cross-sectional momentum);
- lengthens the lookback to 720 hours (the strategy's full-history cumulative
  return in effect), matching the slow-drift horizon;
- rebalances weekly instead of daily;
- adds a 0.50 no-trade band, so small target changes are not traded.

Local check with the repository's own `tools/backtest.mjs` on the 32 public
sample paths (in-sample, public prior): candidate Sharpe 4.13 against the
head's -7.70, paired gain 11.83 (t = 6.23), turnover 0.31x the head's, gain
still positive at double costs (13.60). Split-half and leave-one-out runs on
the samples stayed in the same range; the desk's check on its own paths
decides.
