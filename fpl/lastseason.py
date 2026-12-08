"""Last season's club and player data.

The FPL API only serves the current season. It does give each player's past
season totals (element-summary `history_past`), but not which club they played
for, and nothing at club level. So last season comes from the community archive
github.com/vaastav/Fantasy-Premier-League, which has every player's match rows
tagged with their club. It is downloaded once and condensed into
cache/last_season_<season>.json (a finished season never changes).
"""
import csv
import io
import json
import os
import urllib.request

from .data import CACHE_DIR, HEADERS

ARCHIVE = "https://raw.githubusercontent.com/vaastav/Fantasy-Premier-League/master/data/{season}/{path}"


def previous_season(bs):
    """'2025-26' when the current season started in 2026."""
    start = int(bs["events"][0]["deadline_time"][:4])
    return f"{start - 1}-{str(start)[2:]}"


def _csv(season, path):
    req = urllib.request.Request(ARCHIVE.format(season=season, path=path), headers=HEADERS)
    with urllib.request.urlopen(req, timeout=60) as r:
        return list(csv.DictReader(io.StringIO(r.read().decode("utf-8"))))


def _f(x):
    try:
        return float(x)
    except (TypeError, ValueError):
        return 0.0


def build(season):
    teams = _csv(season, "teams.csv")
    players = _csv(season, "players_raw.csv")
    fixtures = _csv(season, "fixtures.csv")
    rows = _csv(season, "gws/merged_gw.csv")

    team_code = {int(t["id"]): int(t["code"]) for t in teams}
    name_code = {t["name"]: int(t["code"]) for t in teams}
    player_code = {int(p["id"]): int(p["code"]) for p in players}

    clubs = {c: {"code": c, "name": t["name"], "short": t["short_name"], "played": 0,
                 "goals": 0.0, "xg": 0.0, "conceded": 0.0, "xga": 0.0, "assists": 0.0, "xa": 0.0,
                 "clean_sheets": 0}
             for t in teams for c in [int(t["code"])]}
    fx = {}
    for f in fixtures:
        if f["finished"] != "True":
            continue
        h, a = team_code[int(f["team_h"])], team_code[int(f["team_a"])]
        hs, as_ = int(f["team_h_score"]), int(f["team_a_score"])
        fx[int(f["id"])] = (h, a)
        for c, gf, ga in ((h, hs, as_), (a, as_, hs)):
            clubs[c]["played"] += 1
            clubs[c]["goals"] += gf
            clubs[c]["conceded"] += ga
            clubs[c]["clean_sheets"] += ga == 0

    xg_fix = {}  # (fixture, club) -> xG
    out_players = {}
    for r in rows:
        club = name_code.get(r["team"])
        fid = int(r["fixture"])
        if club is None or fid not in fx:
            continue
        xg_fix[(fid, club)] = xg_fix.get((fid, club), 0.0) + _f(r["expected_goals"])
        clubs[club]["assists"] += _f(r["assists"])
        clubs[club]["xa"] += _f(r["expected_assists"])
        code = player_code.get(int(r["element"]))
        if code is None:
            continue
        p = out_players.setdefault(str(code), {}).setdefault(str(club), {
            "minutes": 0, "goals": 0.0, "xg": 0.0, "assists": 0.0, "xa": 0.0, "pos": r["position"]})
        p["minutes"] += int(_f(r["minutes"]))
        p["goals"] += _f(r["goals_scored"])
        p["xg"] += _f(r["expected_goals"])
        p["assists"] += _f(r["assists"])
        p["xa"] += _f(r["expected_assists"])

    for (fid, club), xg in xg_fix.items():
        h, a = fx[fid]
        clubs[club]["xg"] += xg
        clubs[a if club == h else h]["xga"] += xg

    total_goals = sum(c["goals"] for c in clubs.values())
    total_assists = sum(c["assists"] for c in clubs.values())
    return {
        "season": season,
        "clubs": {str(k): v for k, v in clubs.items()},
        "players": out_players,
        "assists_per_goal": total_assists / total_goals if total_goals else 0.7,
    }


def load(bs):
    season = previous_season(bs)
    os.makedirs(CACHE_DIR, exist_ok=True)
    f = os.path.join(CACHE_DIR, f"last_season_{season}.json")
    if os.path.exists(f):
        with open(f) as fh:
            return json.load(fh)
    data = build(season)
    with open(f, "w") as fh:
        json.dump(data, fh)
    return data
