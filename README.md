# CopyLedger

An open experiment: **can a bot make money by automatically copying the best-scored traders on Hyperliquid?**

By default, everything runs with simulated money. This is a research project, not a product, and nothing here is financial advice.

## How it works

1. **Find.** It scans Hyperliquid's public leaderboard and scores each trader with its own criteria, to try to filter out luck and reckless accounts.
2. **Follow.** It tracks the positions of the selected traders live and can send alerts to Telegram and ntfy.
3. **Copy.** It replicates the top 10 on demo accounts: live prices and order books, taker fees, hourly funding, margin and liquidation rules.
4. **Check.** AI agents give opinions on trades without acting on them. The supervisor's calls are compared with same-size cuts on randomly drawn trades.

## What we measure

- Three demo accounts with different sizes and risk settings.
- Return, maximum drawdown, fees, slippage and funding.
- Service gaps: when the bot is down, copies stop following, and we count it.
- The AI supervisor against chance. No conclusion below 20 measured calls, or if any call has fewer than 20 comparable trades.
- The score itself: do the traders we pick do better afterwards than those we reject?

## Known limits

- Demo results are not real results. Simulated orders have no market impact; real fills could be worse.
- The test started in mid-December 2026. A few weeks in a single market regime prove nothing.
- The rules changed during the test: exits were softened and the trader filter was tightened on December 18, 2026.
- Followers trade after the trader they copy, at a different price.

## Run it

Requires Node.js 22+ and pnpm.

```bash
pnpm install
cp .env.example .env   # optional: Telegram and ntfy alerts
pnpm dev               # worker on 127.0.0.1:4000, dashboard on 127.0.0.1:3000
```

The first discovery takes 30 to 60 minutes. Settings are in `config/scoring.yaml`.

The AI agents are **off by default** in this repository, because they use your own Claude subscription (up to 60 supervisor calls an hour per demo). To turn them on, install Claude Code, check `claudePath`, and set `mode: observation` in the `supervisor` and `watch` sections. Without them, the fixed rules decide alone.

```bash
pnpm test
pnpm typecheck
```

Code comments and the dashboard are in French.

## Real orders

The code can send real orders to a Hyperliquid account. **This is off by default** (`live.mode: off`). If you turn it on, you do so at your own risk.

## License

MIT. See [LICENSE](LICENSE).
