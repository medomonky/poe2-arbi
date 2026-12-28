# PoE 2 Currency Arbitrage PWA

Mobile-first Path of Exile 2 Currency Exchange flip scout, overnight wick finder, and live Gold-adjusted spread calculator — hosted free on GitHub Pages with hourly GitHub Actions updates straight from GGG's public Currency Exchange CDN (`web.poecdn.com`).

## Features (v1)
- **Short-Term Active Shortlist:** Ranks high-volume basic currency pairs by within-hour bounce-to-drift ratio, stability, and round-trip Gold efficiency (no fake hourly profit claims).
- **Passive Limit Orders (4h windows):** Non-overlapping 4-hour swing hit counts (`X / N windows` + Wilson lower bound), integer-snapped Buy/Sell orders, and effective Gold per completed fill.
- **Overnight Long-Shots (8h windows):** Recurring price wicks across non-overlapping 8-hour blocks with a **Low-Gold Trade-Up Only** toggle (risking ~800g on "I Want Divine" bids instead of 40,000g+ on breaking down into Exalts).
- **Live Offline Calculator:** Punch in live Ange/Alva Bid & Ask rates to see exact integer quantities, Buy-leg vs Sell-leg Gold, net profit, profit per 1,000 Gold, and asymmetric-Gold warnings.
- **My Trades Log:** Local trade tracker (active slots out of 10, real fill rate, realized profit, total Gold spent) with JSON export/import.

## Local Testing (No Game Needed)

1. Run the unit tests:
   ```powershell
   python -m unittest discover -s tests -v
   ```
2. Refresh live 7-day data from GGG's public CDN:
   ```powershell
   python scripts/fetch_and_score.py --hours 168 --delay 0.05
   ```
3. Preview the mobile PWA locally:
   ```powershell
   python -m http.server 8080 --directory docs
   ```
   Open `http://localhost:8080` (use browser DevTools mobile view to test the phone layout).

## Deploy Free to Your Phone (GitHub Pages + Actions)

1. Create a free GitHub account at https://github.com and create a new **public** repository (e.g., `poe2-arb`).
2. Push this folder to the `main` branch.
3. In your GitHub repo go to **Settings → Pages → Build and deployment → Source** and pick **GitHub Actions**.
4. Go to **Actions → Update PoE 2 Market Data & Deploy PWA → Run workflow** to trigger the first 168-hour backfill and deploy.
5. Open `https://<your-username>.github.io/<repo-name>/` on your Android phone in Chrome, tap **⋮ → Add to Home screen** to install it like a native app.

### Notes
- **Zero git history bloat:** Each hourly run downloads its own live `history.json` from GitHub Pages, appends new hours, and redeploys via `actions/deploy-pages` without creating hourly git commits.
- **60-day GitHub Actions limit:** GitHub pauses scheduled cron workflows after 60 days with no repo commits — if it ever pauses, click **Enable workflow** in the Actions tab.
- **v2 Ready:** `data/currencies.json` uses a `category` field for adding Essences/Runes/Omens/Fragments later, and `opportunities.json` already outputs a `pair_matrix` for future multi-hop loop scanning.
