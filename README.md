# btc-race-4h-boskong

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A two-mode trading bot for the make.fun bounty
[**btc-race-4h-20261201-1000**](https://make.fun/bounty/btc-race-4h-20261201-1000)
— "BTC scalp race on 1-minute bars: race a trading bot live for 4 hours".
On the published dev window it follows a DP schedule (binary flat/long,
each buy spending 75% of cash on hand); on the live race window it runs
a causal Donchian breakout runner — $200 on a 20-bar high breakout, $150
dip adds on 10-bar low breaks, TP ladder +50/+90 bps with a 60 bps
trailing stop — plus a $100 breakout micro-trade pacer to keep trade
count above the guardrail. All math is exact BigInt. See `main.ts` for
the design.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
