"""FPL Simulator web server.

Usage: .venv/bin/python server.py [port]   (default 8000)
"""
import json
import os
import shutil
import sys
import threading
import traceback
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from fpl import data, lastseason, model, optimizer, team, v2

ROOT = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(ROOT, "static")
MAX_HORIZON = 8

_lock = threading.Lock()
_state = {}


def load_data(force=False):
    with _lock:
        if force or "bs" not in _state:
            if force and os.path.isdir(data.CACHE_DIR):
                shutil.rmtree(data.CACHE_DIR)
            bs = data.bootstrap()
            fx, hist = data.fixtures(), data.player_histories(bs)
            last = lastseason.load(bs)
            as_of = max([e["id"] for e in bs["events"] if e["finished"]] or [0])
            base = v2.club_base(bs, fx, hist, last, as_of)
            _state.update(bs=bs, fx=fx, hist=hist, last=last, base=base,
                          pbase=v2.player_base(bs, hist, last, base), proj={}, v1=None)
        return _state


def projections(overrides=None, assumptions=None):
    """v2 projections (club totals -> shares -> points) with v1's totals attached for comparison."""
    st = load_data()
    overrides = {int(k): v for k, v in (overrides or {}).items() if v not in (None, "")}
    key = json.dumps([sorted(overrides.items()), assumptions or {}], sort_keys=True)
    if key not in st["proj"]:
        if st["v1"] is None:
            st["v1"] = model.project(st["bs"], st["fx"], st["hist"], horizon=MAX_HORIZON)
        p = v2.project(st["bs"], st["fx"], st["hist"], st["last"], assumptions=assumptions,
                       horizon=MAX_HORIZON, minutes_override=overrides)
        v1 = {q["id"]: q["xpts"] for q in st["v1"]["players"]}
        for q in p["players"]:
            q["v1_xpts"] = v1.get(q["id"], [0] * len(p["gws"]))
        if len(st["proj"]) > 50:
            st["proj"].clear()
        st["proj"][key] = p
    return st["proj"][key]


def api_clubs(body):
    st = load_data()
    view = v2.club_view(st["base"], (body.get("assumptions") or {}).get("clubs"))
    view.pop("_fit")
    view["minutes"] = v2.minutes_summary(st["bs"], st["pbase"], (body.get("assumptions") or {}).get("players"))
    view["season"] = st["last"]["season"]
    return view


def api_players(body):
    st = load_data()
    assumptions = body.get("assumptions") or {}
    clubs = v2.club_view(st["base"], assumptions.get("clubs"))["clubs"]
    view = v2.player_view(st["bs"], st["pbase"], assumptions.get("players"), clubs, int(body["team"]),
                          st["base"]["assists_per_goal"])
    view["minutes"] = v2.minutes_summary(st["bs"], st["pbase"], assumptions.get("players"))
    return view


def api_projections(body):
    p = projections(body.get("minutes_override"), body.get("assumptions"))
    events = {e["id"]: e for e in load_data()["bs"]["events"]}
    nxt = events.get(p["gws"][0]) if p["gws"] else None
    return dict(p, next_deadline=nxt and nxt["deadline_time"])


def api_team(body):
    return team.load_team(int(body["entry_id"]), load_data()["bs"])


def api_optimise(body):
    proj = projections(body.get("minutes_override"), body.get("assumptions"))
    squad = body.get("squad")
    kwargs = dict(
        bank=float(body.get("bank", 100.0)),
        free_transfers=int(body.get("free_transfers", 1)),
        horizon=min(int(body.get("horizon", 5)), MAX_HORIZON),
        chips=body.get("chips") or {},
        locked=[int(x) for x in body.get("locked", [])],
        banned=[int(x) for x in body.get("banned", [])],
        decay=float(body.get("decay", 0.9)),
        max_hits_per_gw=int(body.get("max_hits", 1)),
        transfer_penalty=float(body.get("transfer_penalty", 0.3)),
    )
    result = optimizer.optimise(proj, squad=squad, **kwargs)
    if squad:
        # baseline: keep the current squad, only pick XI and captain
        base_kwargs = dict(kwargs, chips={k: v for k, v in kwargs["chips"].items() if v in ("bboost", "3xc")},
                           locked=[])
        base = optimizer.optimise(proj, squad=squad, max_transfers_total=0, **base_kwargs)
        result["baseline_xpts"] = base["total_xpts"]
        result["baseline_by_gw"] = [g["net_xpts"] for g in base["plan"]]
    return result


def api_refresh(body):
    load_data(force=True)
    return {"ok": True}


ROUTES = {"/api/v2/clubs": api_clubs, "/api/v2/players": api_players,
          "/api/projections": api_projections, "/api/team": api_team,
          "/api/optimise": api_optimise, "/api/refresh": api_refresh}


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=STATIC, **kw)

    def log_message(self, fmt, *args):
        if "/api/" in (args[0] if args else ""):
            sys.stderr.write("%s\n" % (fmt % args))

    def _json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _dispatch(self, body):
        path = urlparse(self.path).path
        fn = ROUTES.get(path)
        if not fn:
            return self._json(404, {"error": "not found"})
        try:
            self._json(200, fn(body))
        except Exception as e:  # surface errors to the UI
            traceback.print_exc()
            msg = str(e)
            if "404" in msg:
                msg = "Team not found. Check the team ID (the number in your FPL points page URL)."
            self._json(400, {"error": msg})

    def do_GET(self):
        if self.path.startswith("/api/"):
            q = {k: v[0] for k, v in parse_qs(urlparse(self.path).query).items()}
            return self._dispatch(q)
        return super().do_GET()

    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        body = json.loads(self.rfile.read(n) or b"{}")
        self._dispatch(body)


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    print("Loading FPL data (first run fetches every player's history, ~15s)...")
    load_data()
    projections()
    print(f"FPL Simulator running at http://localhost:{port}")
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()


if __name__ == "__main__":
    main()
