"""v2 top-down projections: club season totals -> player shares -> weekly points.

Step 1  club goals scored / conceded for the season, blending last season with
        this season's pace (weight on last season falls from 100% at GW1 to 0% at
        GW25). "Goals" throughout = 1/2 actual goals + 1/2 xG. User adjustments
        are deltas on the base, kept balanced (league goals scored = conceded).
Step 2  each club's rest-of-season goals and assists split into player shares
        (rate relative to the club x expected minutes), plus a rest-of-squad row.
Step 3  per-fixture expected goals fitted to the club totals, then FPL points per
        player per gameweek, in the same shape as model.project so v1's
        Projections and Planner work unchanged.
"""
import math

from . import model
from .model import (CS_PTS, DC_PTS, DC_THRESHOLD, GOAL_PTS, HOME_ADV, POS, _f, _parse,
                    expected_floor_div, poisson_ge)

SEASON_GAMES = 38
WEIGHT_GWS = 24            # w = 1 - (GW-1)/24  -> 0 at GW25
REST_SHARE = 0.03          # own goals and fringe players
K_LAST = 450               # minutes before last season's own rate outweighs the price estimate
K_THIS = 360               # minutes before this season's rate outweighs last season's
MINUTES_TARGET = 990
MINUTES_TOLERANCE = 0.05


def last_season_weight(gw):
    return max(0.0, 1.0 - (gw - 1) / WEIGHT_GWS)


def _measure(goals, xg):
    return 0.5 * goals + 0.5 * xg


# --------------------------------------------------------------------------
# This season, as of a gameweek
# --------------------------------------------------------------------------

def _season_so_far(bs, fixtures, histories, as_of_gw):
    teams = [t["id"] for t in bs["teams"]]
    fx_by_id = {f["id"]: f for f in fixtures}
    played = [f for f in fixtures if f["finished"] and f["event"] is not None and f["event"] <= as_of_gw]
    remaining = [f for f in fixtures
                 if (f["event"] is None and not f["finished"]) or (f["event"] is not None and f["event"] > as_of_gw)]

    club = {t: {"played": 0, "goals": 0.0, "xg": 0.0, "conceded": 0.0, "xga": 0.0,
                "assists": 0.0, "xa": 0.0, "clean_sheets": 0} for t in teams}
    played_ids = {f["id"] for f in played}
    for f in played:
        for t, gf, ga in ((f["team_h"], f["team_h_score"], f["team_a_score"]),
                          (f["team_a"], f["team_a_score"], f["team_h_score"])):
            club[t]["played"] += 1
            club[t]["goals"] += gf
            club[t]["conceded"] += ga
            club[t]["clean_sheets"] += ga == 0

    # per-player rows at the club they played for in that match
    player_rows = {}
    for pid, rows in histories.items():
        for r in rows:
            if r["fixture"] not in played_ids:
                continue
            f = fx_by_id[r["fixture"]]
            t = f["team_h"] if r["was_home"] else f["team_a"]
            opp = f["team_a"] if r["was_home"] else f["team_h"]
            xg, xa = _f(r["expected_goals"]), _f(r["expected_assists"])
            club[t]["xg"] += xg
            club[opp]["xga"] += xg
            club[t]["assists"] += r["assists"]
            club[t]["xa"] += xa
            p = player_rows.setdefault(pid, {}).setdefault(t, {"minutes": 0, "goals": 0, "xg": 0.0,
                                                               "assists": 0, "xa": 0.0})
            p["minutes"] += r["minutes"]
            p["goals"] += r["goals_scored"]
            p["xg"] += xg
            p["assists"] += r["assists"]
            p["xa"] += xa
    return club, player_rows, remaining


# --------------------------------------------------------------------------
# Step 1: club season projections
# --------------------------------------------------------------------------

def club_base(bs, fixtures, histories, last, as_of_gw):
    gw = as_of_gw + 1
    w = last_season_weight(gw)
    so_far, player_rows, remaining = _season_so_far(bs, fixtures, histories, as_of_gw)

    last_clubs = last["clubs"]
    current_codes = {str(t["code"]) for t in bs["teams"]}
    relegated = [c for code, c in last_clubs.items() if code not in current_codes]

    def last_for(team):
        c = last_clubs.get(str(team["code"]))
        if c:
            return c, "Last season"
        # promoted: average of the clubs relegated last season
        avg = {k: sum(r[k] for r in relegated) / len(relegated)
               for k in ("goals", "xg", "conceded", "xga", "assists", "xa", "played")}
        return avg, "Avg of relegated (" + ", ".join(r["short"] for r in relegated) + ")"

    clubs = {}
    for t in bs["teams"]:
        tid = t["id"]
        s = so_far[tid]
        lc, source = last_for(t)
        sf_for = _measure(s["goals"], s["xg"])
        sf_against = _measure(s["conceded"], s["xga"])
        last_for_m = _measure(lc["goals"], lc["xg"]) * SEASON_GAMES / max(lc["played"], 1)
        last_against_m = _measure(lc["conceded"], lc["xga"]) * SEASON_GAMES / max(lc["played"], 1)
        n = s["played"]
        ext_for = sf_for / n * SEASON_GAMES if n else last_for_m
        ext_against = sf_against / n * SEASON_GAMES if n else last_against_m
        proj_for = w * last_for_m + (1 - w) * ext_for
        proj_against = w * last_against_m + (1 - w) * ext_against
        clubs[tid] = {
            "id": tid, "name": t["name"], "short": t["short_name"], "code": t["code"],
            "played": n,
            "so_far": {"goals": s["goals"], "xg": round(s["xg"], 2), "for": round(sf_for, 2),
                       "conceded": s["conceded"], "xga": round(s["xga"], 2), "against": round(sf_against, 2),
                       "clean_sheets": s["clean_sheets"],
                       "assists_m": _measure(s["assists"], s["xa"])},
            "last": {"for": round(last_for_m, 2), "against": round(last_against_m, 2), "source": source,
                     "assists_m": _measure(lc["assists"], lc["xa"]) * SEASON_GAMES / max(lc["played"], 1)},
            "extrapolated": {"for": round(ext_for, 2), "against": round(ext_against, 2)},
            "rest_for": max(0.0, proj_for - sf_for),
            "rest_against": max(0.0, proj_against - sf_against),
        }

    # base must be balanced: scale rest-of-season for/against to their common mean
    tot_for = sum(c["rest_for"] for c in clubs.values())
    tot_against = sum(c["rest_against"] for c in clubs.values())
    target = (tot_for + tot_against) / 2
    for c in clubs.values():
        c["rest_for"] *= target / tot_for if tot_for else 0
        c["rest_against"] *= target / tot_against if tot_against else 0

    vs = {tid: {} for tid in clubs}
    for f in remaining:
        h, a = f["team_h"], f["team_a"]
        vs[h][a] = vs[h].get(a, 0) + 1
        vs[a][h] = vs[a].get(h, 0) + 1
    return {"gw": gw, "as_of_gw": as_of_gw, "w": w, "clubs": clubs, "remaining": remaining,
            "remaining_vs": vs, "player_rows": player_rows,
            "assists_per_goal": last["assists_per_goal"]}


def fit_fixtures(rest_for, rest_against, remaining, iters=200):
    """Fit attack A and defence D so that summed fixture xG matches each club's totals.

    lambda(home h vs away a) = A_h * D_a * H for the home side, A_a * D_h / H for the away side.
    """
    teams = list(rest_for)
    A = {t: max(rest_for[t], 1e-6) / max(1, sum(1 for f in remaining if t in (f["team_h"], f["team_a"])))
         for t in teams}
    D = {t: 1.0 for t in teams}
    H = lambda home: HOME_ADV if home else 1 / HOME_ADV
    sides = {t: [] for t in teams}  # (opponent, is_home)
    for f in remaining:
        sides[f["team_h"]].append((f["team_a"], True))
        sides[f["team_a"]].append((f["team_h"], False))
    for _ in range(iters):
        for t in teams:
            den = sum(D[o] * H(home) for o, home in sides[t])
            A[t] = rest_for[t] / den if den else 0.0
        for t in teams:
            den = sum(A[o] * H(not home) for o, home in sides[t])
            D[t] = rest_against[t] / den if den else 0.0
    return A, D


def lam(A, D, team, opp, home):
    return A[team] * D[opp] * (HOME_ADV if home else 1 / HOME_ADV)


def apply_club_adjustments(base, adj):
    """Return per-club final rest-of-season for/against with user deltas applied."""
    adj = adj or {}
    d_for = {int(k): float(v) for k, v in (adj.get("for") or {}).items()}
    d_against = {int(k): float(v) for k, v in (adj.get("against") or {}).items()}
    rest_for, rest_against, clamped = {}, {}, []
    for tid, c in base["clubs"].items():
        rf = c["rest_for"] + d_for.get(tid, 0.0)
        ra = c["rest_against"] + d_against.get(tid, 0.0)
        if rf < 0 or ra < 0:
            clamped.append(c["short"])
        rest_for[tid] = max(0.0, rf)
        rest_against[tid] = max(0.0, ra)
    return rest_for, rest_against, d_for, d_against, clamped


def club_view(base, adj=None):
    rest_for, rest_against, d_for, d_against, clamped = apply_club_adjustments(base, adj)
    A, D = fit_fixtures(rest_for, rest_against, base["remaining"])
    apg = base["assists_per_goal"]
    cs_rest = {t: 0.0 for t in rest_for}
    for f in base["remaining"]:
        h, a = f["team_h"], f["team_a"]
        cs_rest[h] += math.exp(-lam(A, D, a, h, False))
        cs_rest[a] += math.exp(-lam(A, D, h, a, True))
    rows = []
    for tid, c in base["clubs"].items():
        sf = c["so_far"]
        rows.append({
            "id": tid, "name": c["name"], "short": c["short"], "played": c["played"],
            "remaining": sum(base["remaining_vs"][tid].values()),
            "so_far": sf, "last": c["last"], "extrapolated": c["extrapolated"],
            "base": {"season_for": round(sf["for"] + c["rest_for"], 2),
                     "season_against": round(sf["against"] + c["rest_against"], 2)},
            "adj": {"for": round(d_for.get(tid, 0.0), 2), "against": round(d_against.get(tid, 0.0), 2)},
            "season_for": round(sf["for"] + rest_for[tid], 2),
            "season_against": round(sf["against"] + rest_against[tid], 2),
            "rest_for": round(rest_for[tid], 2),
            "rest_against": round(rest_against[tid], 2),
            "clean_sheets": round(sf["clean_sheets"] + cs_rest[tid], 1),
            "assists": round(sf["assists_m"] + rest_for[tid] * apg, 1),
        })
    tot_for = sum(rest_for.values())
    tot_against = sum(rest_against.values())
    return {
        "gw": base["gw"], "w": round(base["w"], 4), "assists_per_goal": round(apg, 3),
        "clubs": sorted(rows, key=lambda r: -r["season_for"]),
        "remaining_vs": base["remaining_vs"],
        "balance": {"for": round(tot_for, 2), "against": round(tot_against, 2),
                    "ok": abs(tot_for - tot_against) < 0.05 and not clamped},
        "clamped": clamped,
        "_fit": (A, D, rest_for, rest_against),
    }


# --------------------------------------------------------------------------
# Step 2: player shares
# --------------------------------------------------------------------------

def _player_rate(stats, club_per_match, kind):
    """Player output per 90 relative to the club's output per match."""
    if not stats or stats["minutes"] <= 0 or club_per_match <= 0:
        return None, 0
    g, x = (stats["goals"], stats["xg"]) if kind == "goals" else (stats["assists"], stats["xa"])
    return _measure(g, x) / stats["minutes"] * 90 / club_per_match, stats["minutes"]


def player_base(bs, histories, last, base):
    """Base goal/assist shares and expected minutes for every current player."""
    w = base["w"]
    as_of = base["as_of_gw"]
    teams = {t["id"]: t for t in bs["teams"]}
    code_to_tid = {t["code"]: t["id"] for t in bs["teams"]}
    last_clubs = last["clubs"]
    last_players = last["players"]
    elements = [p for p in bs["elements"] if p["status"] != "u"]

    def club_pm_last(code, kind):
        c = last_clubs.get(str(code))
        if not c:
            return 0
        g, x = (c["goals"], c["xg"]) if kind == "goals" else (c["assists"], c["xa"])
        return _measure(g, x) / max(c["played"], 1)

    def club_pm_this(tid, kind):
        c = base["clubs"][tid]
        sf = c["so_far"]
        m = sf["for"] if kind == "goals" else sf["assists_m"]
        return m / c["played"] if c["played"] else 0

    # last-season rates at the player's current club (the comparables for the price estimate)
    last_rate = {}
    for p in elements:
        code = teams[p["team"]]["code"]
        st = last_players.get(str(p["code"]), {}).get(str(code))
        for kind in ("goals", "assists"):
            r, mins = _player_rate(st, club_pm_last(code, kind), kind)
            last_rate[(p["id"], kind)] = (r, mins)

    comparables = {}
    for p in elements:
        r, mins = last_rate[(p["id"], "goals")]
        if r is not None and mins >= 900:
            comparables.setdefault(p["element_type"], []).append(p)

    def price_estimate(p, kind):
        pool = comparables.get(p["element_type"], [])
        for width in (5, 10, 15, 30):
            near = [q for q in pool if abs(q["now_cost"] - p["now_cost"]) <= width and q["id"] != p["id"]]
            if len(near) >= 3:
                return sum(last_rate[(q["id"], kind)][0] for q in near) / len(near), len(near), width / 10
        return 0.0, 0, None

    out = {}
    for p in elements:
        tid = p["team"]
        code = teams[tid]["code"]
        this_stats = base["player_rows"].get(p["id"], {}).get(tid)
        # expected minutes per match
        prof = model.minutes_profile(p, histories, as_of)
        rows_this = [r for r in histories.get(p["id"], []) if r["round"] <= as_of]
        if rows_this:
            minutes = prof[0] * prof[2]
        elif as_of == 0:
            # before the first gameweek, last season's minutes are all there is
            tot = sum(v["minutes"] for v in last_players.get(str(p["code"]), {}).values())
            minutes = min(90.0, tot / SEASON_GAMES)
        else:
            minutes = 0.0  # hasn't played this season
        rec = {"id": p["id"], "team": tid, "minutes": round(minutes, 1), "profile": prof if rows_this else None}
        for kind in ("goals", "assists"):
            r_last, m_last = last_rate[(p["id"], kind)]
            est, n_est, width = price_estimate(p, kind)
            if r_last is None or m_last == 0:
                r_last_final, last_src = est, f"price estimate ({n_est} players within £{width}m)"
            else:
                r_last_final = (r_last * m_last + est * K_LAST) / (m_last + K_LAST)
                last_src = f"{m_last} mins last season"
            r_this, m_this = _player_rate(this_stats, club_pm_this(tid, kind), kind)
            if r_this is None:
                rate = r_last_final
            else:
                r_this_final = (r_this * m_this + r_last_final * K_THIS) / (m_this + K_THIS)
                rate = w * r_last_final + (1 - w) * r_this_final
            rec[kind] = {"rate": rate, "last_rate": r_last_final, "this_rate": r_this,
                         "last_src": last_src, "this_mins": m_this}
        out[p["id"]] = rec

    # shares: rate x minutes, normalised within each club to (1 - REST_SHARE)
    for tid in teams:
        members = [r for r in out.values() if r["team"] == tid]
        for kind in ("goals", "assists"):
            raw = {r["id"]: r[kind]["rate"] * r["minutes"] / 90 for r in members}
            total = sum(raw.values())
            for r in members:
                r[kind]["share"] = (1 - REST_SHARE) * (raw[r["id"]] / total if total else 1 / len(members))
    return out


def apply_player_adjustments(pbase, adj, team_ids):
    """Final shares (each club sums to exactly 1 including rest of squad) and minutes."""
    adj = adj or {}
    s_adj = {k: {str(i): float(v) for i, v in (adj.get(k) or {}).items()} for k in ("goals", "assists")}
    m_adj = {str(i): float(v) for i, v in (adj.get("minutes") or {}).items()}
    final = {}
    rest = {}
    for tid in team_ids:
        members = [r for r in pbase.values() if r["team"] == tid]
        for kind in ("goals", "assists"):
            vals = {r["id"]: max(0.0, r[kind]["share"] + s_adj[kind].get(str(r["id"]), 0.0) / 100) for r in members}
            rv = max(0.0, REST_SHARE + s_adj[kind].get(f"rest:{tid}", 0.0) / 100)
            total = sum(vals.values()) + rv
            for pid, v in vals.items():
                final.setdefault(pid, {})[kind] = v / total if total else 0.0
            rest.setdefault(tid, {})[kind] = rv / total if total else 1.0
        for r in members:
            final[r["id"]]["minutes"] = max(0.0, min(90.0, r["minutes"] + m_adj.get(str(r["id"]), 0.0)))
            final[r["id"]]["minutes_edited"] = str(r["id"]) in m_adj and m_adj[str(r["id"])] != 0
    return final, rest


def player_view(bs, pbase, adj, club_rows, team_id, assists_per_goal):
    team_ids = [t["id"] for t in bs["teams"]]
    final, rest = apply_player_adjustments(pbase, adj, team_ids)
    el = {p["id"]: p for p in bs["elements"]}
    club = next(c for c in club_rows if c["id"] == team_id)
    rows = []
    for r in pbase.values():
        if r["team"] != team_id:
            continue
        p = el[r["id"]]
        f = final[r["id"]]
        rows.append({
            "id": r["id"], "name": p["web_name"], "pos": POS[p["element_type"]], "price": p["now_cost"] / 10,
            "status": p["status"], "news": p["news"],
            "base_minutes": round(r["minutes"], 1), "minutes": round(f["minutes"], 1),
            "base_goal_share": round(r["goals"]["share"] * 100, 2), "goal_share": round(f["goals"] * 100, 2),
            "base_assist_share": round(r["assists"]["share"] * 100, 2), "assist_share": round(f["assists"] * 100, 2),
            "goals": round(f["goals"] * club["rest_for"], 2),
            "assists": round(f["assists"] * club["rest_for"] * assists_per_goal, 2),
            "last_src": r["goals"]["last_src"], "this_mins": r["goals"]["this_mins"],
        })
    rows.sort(key=lambda x: (-x["goal_share"], -x["minutes"]))
    mins_total = sum(final[r["id"]]["minutes"] for r in pbase.values() if r["team"] == team_id)
    return {
        "team": {k: club[k] for k in ("id", "name", "short", "rest_for", "season_for", "remaining")},
        "rows": rows,
        "rest": {"goal_share": round(rest[team_id]["goals"] * 100, 2),
                 "assist_share": round(rest[team_id]["assists"] * 100, 2)},
        "minutes_total": round(mins_total, 1),
        "minutes_flag": abs(mins_total - MINUTES_TARGET) > MINUTES_TARGET * MINUTES_TOLERANCE,
    }


def minutes_summary(bs, pbase, adj):
    team_ids = [t["id"] for t in bs["teams"]]
    final, _ = apply_player_adjustments(pbase, adj, team_ids)
    out = {}
    for tid in team_ids:
        tot = sum(final[r["id"]]["minutes"] for r in pbase.values() if r["team"] == tid)
        out[tid] = {"total": round(tot, 1),
                    "flag": abs(tot - MINUTES_TARGET) > MINUTES_TARGET * MINUTES_TOLERANCE}
    return out


# --------------------------------------------------------------------------
# Step 3: weekly points
# --------------------------------------------------------------------------

def project(bs, fixtures, histories, last, assumptions=None, as_of_gw=None, horizon=6,
            minutes_override=None, now=None):
    """Same output shape as model.project, driven by the v2 assumptions."""
    assumptions = assumptions or {}
    minutes_override = {int(k): v for k, v in (minutes_override or {}).items() if v not in (None, "")}
    events = bs["events"]
    last_finished = max([e["id"] for e in events if e["finished"]] or [0])
    if as_of_gw is None:
        as_of_gw = last_finished
    gws = [g for g in range(as_of_gw + 1, as_of_gw + 1 + horizon) if g <= len(events)]
    if now is None:
        now = model.datetime.now(model.timezone.utc) if as_of_gw == last_finished \
            else _parse(next(e for e in events if e["id"] == as_of_gw + 1)["deadline_time"])

    base = club_base(bs, fixtures, histories, last, as_of_gw)
    cv = club_view(base, assumptions.get("clubs"))
    A, D, rest_for, rest_against = cv["_fit"]
    pbase = player_base(bs, histories, last, base)
    team_ids = [t["id"] for t in bs["teams"]]
    final, _ = apply_player_adjustments(pbase, assumptions.get("players"), team_ids)
    rates = model.player_rates(bs, histories, as_of_gw)
    apg = base["assists_per_goal"]
    teams = {t["id"]: t for t in bs["teams"]}
    el = {p["id"]: p for p in bs["elements"]}

    # fixtures in the horizon, per team per gw
    team_fx = {}
    for f in base["remaining"]:
        if f["event"] in gws:
            ko = _parse(f["kickoff_time"]) if f["kickoff_time"] else now
            team_fx.setdefault((f["team_h"], f["event"]), []).append((f["team_a"], True, ko))
            team_fx.setdefault((f["team_a"], f["event"]), []).append((f["team_h"], False, ko))
    n_rem = {t: max(1, sum(base["remaining_vs"][t].values())) for t in team_ids}
    avg_for = {t: rest_for[t] / n_rem[t] for t in team_ids}
    avg_against = {t: rest_against[t] / n_rem[t] for t in team_ids}

    # availability, profile and per-fixture share renormalisation
    info = {}
    for pid, r in pbase.items():
        p = el[pid]
        f = final[pid]
        if pid in minutes_override:
            prof = model.profile_from_minutes(float(minutes_override[pid]))
            avail = lambda ko: 1.0
        else:
            prof = r["profile"] if (r["profile"] and not f["minutes_edited"]) else model.profile_from_minutes(f["minutes"])
            avail = model.availability_fn(p, now)
        info[pid] = (prof, avail)

    pts = {pid: [0.0] * len(gws) for pid in pbase}
    mins = {pid: [0.0] * len(gws) for pid in pbase}
    bd_first = {pid: {} for pid in pbase}
    for tid in team_ids:
        members = [pid for pid, r in pbase.items() if r["team"] == tid]
        for gi, g in enumerate(gws):
            for opp, home, ko in team_fx.get((tid, g), []):
                l_for = lam(A, D, tid, opp, home)
                l_against = lam(A, D, opp, tid, not home)
                a = {pid: info[pid][1](ko) for pid in members}
                sg = sum(final[pid]["goals"] for pid in members)
                sga = sum(final[pid]["goals"] * a[pid] for pid in members)
                sa = sum(final[pid]["assists"] for pid in members)
                saa = sum(final[pid]["assists"] * a[pid] for pid in members)
                for pid in members:
                    pos = el[pid]["element_type"]
                    p_play, p60, mins_if = info[pid][0]
                    p_play, p60 = p_play * a[pid], p60 * a[pid]
                    m = p_play * mins_if
                    goals = final[pid]["goals"] * a[pid] * (sg / sga if sga else 0) * l_for
                    assists = final[pid]["assists"] * a[pid] * (sa / saa if saa else 0) * l_for * apg
                    rt = rates[pid]
                    attack_mult = l_for / avg_for[tid] if avg_for[tid] else 1.0
                    bd = {
                        "app": 2 * p60 + (p_play - p60),
                        "goals": GOAL_PTS[pos] * goals,
                        "assists": 3 * assists,
                        "cs": CS_PTS[pos] * p60 * math.exp(-l_against),
                        "bonus": rt["bonus"] * m / 90 * (0.7 + 0.3 * attack_mult),
                        "cards": -rt["yc"] * m / 90,
                    }
                    if pos in (1, 2):
                        bd["conceded"] = -p_play * expected_floor_div(l_against * mins_if / 90, 2)
                    if pos == 1:
                        mult = l_against / avg_against[tid] if avg_against[tid] else 1.0
                        bd["saves"] = p_play * expected_floor_div(rt["saves"] * mins_if / 90 * mult, 3)
                    thr = DC_THRESHOLD[pos]
                    if thr:
                        bd["dc"] = DC_PTS * p_play * poisson_ge(thr, rt["dc"] * mins_if / 90)
                    pts[pid][gi] += sum(bd.values())
                    mins[pid][gi] += m
                    if gi == 0:
                        for k, v in bd.items():
                            bd_first[pid][k] = bd_first[pid].get(k, 0) + v

    players = []
    for pid in pbase:
        p = el[pid]
        t = p["team"]
        xpts = [round(x, 2) for x in pts[pid]]
        players.append({
            "id": pid, "name": p["web_name"], "full_name": f"{p['first_name']} {p['second_name']}",
            "team": t, "team_short": teams[t]["short_name"], "pos": POS[p["element_type"]],
            "pos_id": p["element_type"], "price": p["now_cost"] / 10,
            "selected_by": _f(p["selected_by_percent"]), "status": p["status"], "news": p["news"],
            "total_points": p["total_points"], "form": _f(p["form"]),
            "xpts": xpts, "xmins": [round(x) for x in mins[pid]], "total_xpts": round(sum(xpts), 2),
            "breakdown": {k: round(v, 2) for k, v in bd_first[pid].items()},
            "overridden": pid in minutes_override,
        })

    team_out = []
    for tid in team_ids:
        row = {"id": tid, "name": teams[tid]["name"], "short": teams[tid]["short_name"],
               "attack": round(avg_for[tid], 3), "defence": round(avg_against[tid], 3), "fixtures": []}
        for g in gws:
            row["fixtures"].append([{"opp": teams[o]["short_name"], "home": h,
                                     "xg": round(lam(A, D, tid, o, h), 2),
                                     "xga": round(lam(A, D, o, tid, not h), 2)}
                                    for o, h, _ in team_fx.get((tid, g), [])])
        team_out.append(row)

    mu = sum(avg_for.values()) / len(avg_for)
    for row in team_out:  # ratings relative to an average club, as in v1
        row["attack"] = round(row["attack"] / mu, 3) if mu else 1.0
        row["defence"] = round(row["defence"] / mu, 3) if mu else 1.0
    return {"as_of_gw": as_of_gw, "gws": gws, "mu": round(mu, 3), "players": players, "teams": team_out,
            "model": "v2", "w": round(base["w"], 4)}
