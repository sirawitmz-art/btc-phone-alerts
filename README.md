# BTC phone alerts (Mark)

Every ~30 min GitHub runs the real dashboard (`index.html` = v38) in headless Chrome,
reads Track B (ไม้ 1 / ไม้ 2) and Track A (SMA 10/40) signals and pushes **new** ones to the ntfy app.

- Public Binance market data only. No API keys, no orders.
- Secret needed: `NTFY_TOPIC` (Settings → Secrets and variables → Actions).
- Test: Actions → btc-alerts → Run workflow.
- `state.json` remembers which signals were already sent (no repeats).
- Updating the dashboard: replace `index.html` with the new version.
