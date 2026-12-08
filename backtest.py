"""Backtest the projection models: project each past GW using only data before it.

Usage: .venv/bin/python backtest.py
Compares v1 (bottom-up, this season only), v2 (top-down club totals -> player
shares, blended with last season, no user edits) and a points-per-game baseline.
Note: injury news isn't available historically, so availability is ignored for
all players (every model sees the same info).
"""
import copy
import math

from fpl import data, lastseason, model, v2


def corr(a, b):
    n = len(a)
    ma, mb = sum(a) / n, sum(b) / n
    cov = sum((x - ma) * (y - mb) for x, y in zip(a, b))
    va = sum((x - ma) ** 2 for x in a)
    vb = sum((y - mb) ** 2 for y in b)
    return cov / math.sqrt(va * vb)


def main():
    bs = data.bootstrap()
    fx = data.fixtures()
    hist = data.player_histories(bs)
    last = lastseason.load(bs)
    bs_bt = copy.deepcopy(bs)
    for p in bs_bt["elements"]:
        p["status"], p["chance_of_playing_next_round"], p["news"] = "a", None, ""

    last_gw = max(e["id"] for e in bs["events"] if e["finished"])
    print(f"{'GW':>3} {'n':>4} {'v1 r':>6} {'v2 r':>6} {'ppg r':>6} {'v1 MAE':>7} {'v2 MAE':>7} {'ppg MAE':>7} "
          f"{'v1 top50':>8} {'v2 top50':>8}")
    tot = {"v1": [], "v2": [], "ppg": []}
    for gw in range(2, last_gw + 1):
        preds = {
            "v1": {p["id"]: p["xpts"][0] for p in model.project(bs_bt, fx, hist, as_of_gw=gw - 1, horizon=1)["players"]},
            "v2": {p["id"]: p["xpts"][0] for p in v2.project(bs_bt, fx, hist, last, as_of_gw=gw - 1, horizon=1)["players"]},
        }
        actual, ppg = {}, {}
        for pid, rows in hist.items():
            cur = [r for r in rows if r["round"] == gw]
            prev = [r for r in rows if r["round"] < gw]
            if not cur or not prev:
                continue
            actual[pid] = sum(r["total_points"] for r in cur)
            ppg[pid] = sum(r["total_points"] for r in prev) / len(prev)
        # evaluate on players who had played this season before the GW
        ids = [i for i in actual if any(r["minutes"] > 0 for r in hist[i] if r["round"] < gw)]
        a = [actual[i] for i in ids]
        preds["ppg"] = ppg
        top_actual = set(sorted(ids, key=lambda i: -actual[i])[:50])
        row = {}
        for k, pred in preds.items():
            m = [pred.get(i, 0) for i in ids]
            row[k] = (corr(m, a), sum(abs(x - y) for x, y in zip(m, a)) / len(a),
                      len(top_actual & set(sorted(ids, key=lambda i: -pred.get(i, 0))[:50])))
            tot[k].append(row[k])
        print(f"{gw:>3} {len(ids):>4} {row['v1'][0]:>6.3f} {row['v2'][0]:>6.3f} {row['ppg'][0]:>6.3f} "
              f"{row['v1'][1]:>7.3f} {row['v2'][1]:>7.3f} {row['ppg'][1]:>7.3f} {row['v1'][2]:>8} {row['v2'][2]:>8}")
    mean = lambda k, j: sum(r[j] for r in tot[k]) / len(tot[k])
    print(f"{'avg':>3} {'':>4} {mean('v1', 0):>6.3f} {mean('v2', 0):>6.3f} {mean('ppg', 0):>6.3f} "
          f"{mean('v1', 1):>7.3f} {mean('v2', 1):>7.3f} {mean('ppg', 1):>7.3f} {mean('v1', 2):>8.1f} {mean('v2', 2):>8.1f}")


if __name__ == "__main__":
    main()
