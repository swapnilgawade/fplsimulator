# FPL Simulator

Predicts Fantasy Premier League points and plans your transfers several gameweeks ahead.

## Run it

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
.venv/bin/python server.py      # http://localhost:8000
```

The first start downloads every player's match history from the public FPL API (~15s), plus last
season's archive (see below). It is cached in `cache/` and refreshed automatically after each gameweek,
or with the **Refresh data** button.

## The v2 flow

Projections are built top down, and you can edit each layer before planning:

1. **Teams.** Projected season goals scored and conceded for every club (half actual goals, half xG).
   The projection blends last season with this season's pace. The weight on last season falls from 100% at
   GW1 to 0% at GW25. Promoted clubs use the average of last season's relegated clubs. Edit any club; with
   auto-balance on, the change is matched by its remaining opponents (by fixtures left), so league goals
   scored always equal goals conceded. Clean sheets and assists are worked out from the goals.
2. **Players.** Each club's rest-of-season goals and assists split into player shares (rate relative to
   the club × expected minutes, same weighting). Players in their first season at a club start from the
   average of players at the same position and a similar price. Edit a share and the unlocked rows
   rebalance so the club totals 100%. Expected minutes are flagged when a club is more than 5% from 990.
3. **Planner / Projections / Fixtures.** Weekly points from those inputs, then v1's optimiser, unchanged.
   The Projections tab lists the players who moved most compared with the v1 model.

Edits are saved in the browser as adjustments to the base figures, so they carry over as the data updates.

**Scenarios.** The bar above the steps saves the current edits as a named scenario, and loads, renames
or deletes saved ones. "Start again from base projections" clears the edits. Scenarios live in the browser you
made them in; **Export** downloads them all as a JSON file and **Import** adds them back, in any browser,
without overwriting scenarios already there.

### Last season's data

The FPL API only serves the current season: it has players' past-season totals but not which club they
played for, and no club-level data. Last season therefore comes from the community archive
[vaastav/Fantasy-Premier-League](https://github.com/vaastav/Fantasy-Premier-League) (per-match player
rows tagged with club). It's downloaded once and condensed into `cache/last_season_<season>.json`.

## What's in it

| Tab | What it does |
|---|---|
| **Teams / Players** | Steps 1 and 2 above. |
| **Planner** | Enter your FPL team ID (or start from £100m). The optimiser picks transfers, starting XI and captain for the next 1–8 GWs, accounting for free-transfer banking (max 5), −4 hits, bank and real selling prices, 2/5/5/3 and 3-per-club rules, valid formations, and any chips you plan (WC, FH, BB, TC). Lock/ban players, set a transfer threshold and a future discount. It compares the plan with making no transfers. |
| **Projections** | Expected points per player per GW, sortable and filterable. Hover a cell for the breakdown. Click **xMins** to override expected minutes (fed into the planner too). |
| **Fixtures** | A ticker of each team's expected goals or clean-sheet probability, plus the fitted team attack/defence ratings. |

## The v1 model (`fpl/model.py`)

Still used for per-player rates (defensive contributions, saves, bonus, cards), minutes and injury news,
and as the comparison baseline.

1. **Team ratings**: a multiplicative attack × defence × home-advantage model fitted to per-match team xG
   (blended 75/25 with real goals), recency-weighted and shrunk towards average. Opponent strength is
   accounted for.
2. **Player rates**: recency-weighted per-90 xG, xA, defensive contributions, saves, bonus and cards, shrunk
   towards a price-based prior for the position (so a 3-game sample doesn't dominate).
3. **Minutes**: recency-weighted P(plays), P(60+), minutes when playing, multiplied by availability parsed
   from FPL injury news ("Expected back 25 Oct", chance of playing %).
4. **Points**: official 2026/27 scoring per fixture: appearance, goals by position, assists, clean sheets
   (Poisson), goals-conceded penalty, saves per 3, defensive contribution threshold (10 CBIT for DEF, 12 CBIRT
   for MID/FWD), bonus and cards. Double and blank gameweeks are handled.

`backtest.py` re-runs v1 and v2 as of each past gameweek and scores them against what actually happened
(GW2–14 of 2026/27: v2 average correlation 0.446, v1 0.432, points-per-game baseline 0.344):

```bash
.venv/bin/python backtest.py
```

## Layout

```
server.py          stdlib HTTP server + JSON API
fpl/data.py        FPL API fetching and caching
fpl/model.py       v1 projection model (player rates, minutes, availability)
fpl/v2.py          v2 top-down model: club totals -> player shares -> weekly points
fpl/lastseason.py  last season's club and player data (archive)
fpl/optimizer.py   multi-GW MIP (PuLP + HiGHS)
fpl/team.py        loads a manager's squad, bank, selling prices, free transfers
static/            single-page UI (no build step)
backtest.py        model evaluation
```

## Known limitations / ideas

- Price changes during the horizon aren't modelled (buy/sell at current prices).
- Free transfers are inferred from history; transfers already made for the upcoming GW aren't visible
  publicly, so set **Free transfers** and **Bank** by hand if you've already moved.
- No set-piece/penalty-taker adjustment beyond what shows up in xG.
