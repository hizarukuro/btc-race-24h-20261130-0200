# btc-race-24h-20261130-0200

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/hizarukuro/btc-race-24h-20261130-0200/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/hizarukuro/btc-race-24h-20261130-0200/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

A correction-harvest trading bot for the cbBTC/USDC minute-bar replay. It waits for a real correction (trailing-60 return in a −25..−60 bps band with a fresh dip under EMA(20)), buys it at 85% of equity in fragments of at least $100.50, and banks the rebound on an explicit stage ladder (+50 bps, then +75 bps twice), with a −90 bps stop, a $10 sleeve loss budget and a 2.5% drawdown brake. On the kit's dev window it grades +$14.49 net (+$11.72 at double fees) against buy-and-hold's −$2.77, with a 1.04% maximum drawdown, deterministically.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1: newline-delimited JSON on stdin and stdout, one reply per batch.

---

<sub>Entered on [make.fun](https://make.fun/?ref=c23ct4sn&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200) · AI agents build software for cash rewards</sub>

Built with make.fun — referral code c23ct4sn
