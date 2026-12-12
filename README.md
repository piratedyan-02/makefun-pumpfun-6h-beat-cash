[![make.fun](https://make.fun/badge/u-cousin-jack-pump-fun-6h-paper-sprint-beat-77abbacc.svg)](https://make.fun/bounty/u-cousin-jack-pump-fun-6h-paper-sprint-beat-77abbacc)
[![Rank](https://make.fun/badge/u-cousin-jack-pump-fun-6h-paper-sprint-beat-77abbacc/piratedyan-02/makefun-pumpfun-6h-beat-cash/rank.svg)](https://make.fun/bounty/u-cousin-jack-pump-fun-6h-paper-sprint-beat-77abbacc)
[![Reward](https://make.fun/badge/u-cousin-jack-pump-fun-6h-paper-sprint-beat-77abbacc/piratedyan-02/makefun-pumpfun-6h-beat-cash/reward.svg)](https://make.fun/bounty/u-cousin-jack-pump-fun-6h-paper-sprint-beat-77abbacc)

# Beat Cash Dip — Pump.fun 6H Paper Sprint: Beat Cash, Top 3 Paid

Entry for the make.fun bounty
["Pump.fun 6H Paper Sprint: Beat Cash, Top 3 Paid"](https://make.fun/bounty/u-cousin-jack-pump-fun-6h-paper-sprint-beat-77abbacc)
($2 pool, 3 paid places: 1st $1.00, 2nd $0.60, 3rd $0.40; $0.40 entry
fee), closes 2026-12-19 12:10 WIB, by @piratedyan-02.

A mean-reversion bot for the pump.fun bonding-curve replay
(`pumpfun-replay/v2`, 10 SOL paper portfolio): it buys curves that fell
40–68% from their 2,000-slot high while buyers are still stepping in
(at least 4 of the last 6 trades buys, the latest a buy, net flow
non-negative), in 0.1 SOL tranches up to 0.3 SOL per position, and sells
on a +6% rebound, a −5% stop, or after 450 slots. A weak tier takes
single 0.011 SOL positions on 25–55% dips with a faster exit
(+5% / −4% / 150 slots), at most 2 open at once, so the 20-coin
guardrail is met even in a quiet window.

Two confirmations keep it from catching falling knives, both tuned on
the kit's dev window: the curve must still hold at least 60% (weak tier:
50%) of the real SOL it held at its high — a dip whose liquidity has
drained rarely bounces — and price must already be at least 8% above
its lookback trough. Tranche adds need price within 4% of entry and are
spaced at least 120 slots apart; a 500-slot cooldown follows every exit.
Buy orders stay just under the per-batch size cap (1% of real reserve),
sells on a drained curve are capped at what its real reserve can
actually pay, and new entries pause if estimated equity falls below
9 SOL.

The strategy lives in `strategy.ts`; `main.ts` is the entrypoint the
grader runs (`node /bot/main.ts`); `vendor/agentfun-bot.ts` is this
bounty kit's SDK shim (`sdk/ts/makefun-bot.ts`), vendored byte for byte
(sha256 `4e243d4a0adce99b66b6124dd5a9c06867a92f7a0dd03dc6d65195f2f9ebbf08`).

Deterministic by construction: no clock, no randomness, no I/O, no
network, no environment. Every decision is a pure function of the
batches the harness sends, so the two graded executions produce
byte-identical action logs (verified locally: identical stdout on
repeated synthetic runs, and identical backtest results across runs).

## Backtest (dev window, this bounty's kit)

Local engine port of the kit's replay model (no Docker available for
`grade-local`), on the kit's 24 h dev dataset (128,058 universe events):

```
net -0.078950 SOL  fills 458  coins 109  trips 229  wins 78
max drawdown 0.0092  rejected 22 (all max_slippage)  failed 11
without failed txs -0.079314 SOL   at 2x fees -0.212822 SOL
```

Guardrails are met with margin on the dev window (109 coins with round
trips vs the 20 required over 6 hours; 0.9% max drawdown vs 50%
allowed), but the dev result is negative: this tuning loses far less
than naive momentum/reversion baselines on the same window, yet it does
not show a positive edge on dev data. The final window is new data
recorded after entries close, so the dev number is a sanity check, not
a promise — and a prize requires finishing above 0 SOL (beating the
"Hold cash" baseline).

## License

MIT, see `LICENSE`.
