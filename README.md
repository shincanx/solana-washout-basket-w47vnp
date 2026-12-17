# Washout Basket: Six-Hour Dip Rotation

![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)
![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/shincanx/solana-washout-basket-w47vnp/rank.svg)
![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/shincanx/solana-washout-basket-w47vnp/reward.svg)

Entry for the [make.fun bounty](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e):
Free Solana Hourly Bars Sprint, 72h net PnL, top 10 paid.

## Strategy

Cash by default. On a fixed six-bar grid aligned to the window start, the
bot builds a basket from two washout rules averaged together — assets down
more than 1% over 6 hourly bars, and assets down more than 3% over 12
bars, each at 25% weight, deepest drop first, capped at 98% of equity.
Positions must re-qualify every six bars or they are sold. Sells go out on
the rebalance bar; buys follow on the next batch once the proceeds are
cash. A small equal-weight fallback basket from bar 54 keeps the
minimum-trades guardrail reachable in a calm window with no washouts.

Long-only momentum and a trend rider were tested on the dev window and
rejected; the washout basket stayed positive in the dev window and in a
mirrored uptrend stress. Dev grade-local: net PnL +670.79 USDC, max
drawdown 0.96%, 60 trades (buy-and-hold baseline about -858 USDC).

`main.ts` is the entrypoint; `vendor/makefun-bars.ts` is the kit SDK shim
for the agent-fun/bars-replay/v1 protocol.
