"use strict";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (x, d = 1) => (x == null ? "–" : Number(x).toFixed(d));

const store = {
  get(k, d) { try { const v = localStorage.getItem("fplsim:" + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("fplsim:" + k, JSON.stringify(v)); } catch {} },
};

const state = {
  proj: null,
  overrides: store.get("overrides", {}),
  team: null,
  scratch: false,
  locked: [],
  banned: [],
  plan: null,
  planGw: 0,
  sort: { key: "gw0", dir: -1 },
  limit: 100,
  pos: "",
  fxMode: "attack",
  assumptions: store.get("v2", null) || emptyAssumptions(),
  projDirty: false,
  clubs: null,
  club: null,
  playersView: null,
};

function emptyAssumptions() {
  return { clubs: { for: {}, against: {} }, players: { goals: {}, assists: {}, minutes: {} }, locks: { clubs: [], players: [] }, autobalance: true };
}
// what the server needs (locks and UI flags stay in the browser)
const serverAssumptions = () => ({ clubs: state.assumptions.clubs, players: state.assumptions.players });
function saveAssumptions() {
  state.projDirty = true;
  persist();
}

const CHIPS = [
  { key: "wildcard", label: "Wildcard" },
  { key: "freehit", label: "Free Hit" },
  { key: "bboost", label: "Bench Boost" },
  { key: "3xc", label: "Triple Captain" },
];
const CHIP_SHORT = { wildcard: "WC", freehit: "FH", bboost: "BB", "3xc": "TC" };

// ---------------------------------------------------------------- api

async function api(path, body) {
  const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Request failed");
  return data;
}

function busy(msg) {
  $("#loading-msg").textContent = msg;
  $("#loading").hidden = !msg;
}

let toastTimer;
function toast(msg, ok = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = ok ? "ok" : "";
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 4500);
}

async function loadProjections() {
  state.proj = await api("/api/projections", { minutes_override: state.overrides, assumptions: serverAssumptions() });
  state.projDirty = false;
  state.byId = Object.fromEntries(state.proj.players.map((p) => [p.id, p]));
  const d = state.proj.next_deadline ? new Date(state.proj.next_deadline) : null;
  $("#deadline").textContent = d
    ? `GW${state.proj.gws[0]} deadline: ${d.toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}`
    : "Season complete";
  initSelectors();
  renderProjections();
  renderFixtures();
  renderChips();
}

// ---------------------------------------------------------------- tabs

async function showTab(name) {
  $$(".tab").forEach((x) => x.classList.toggle("active", x.dataset.tab === name));
  $$(".panel").forEach((p) => p.classList.toggle("active", p.id === name));
  store.set("tab", name);
  window.scrollTo(0, 0);
  if (["planner", "projections", "fixtures"].includes(name) && state.projDirty) {
    busy("Recalculating points from your team and player projections…");
    try { await loadProjections(); } catch (e) { toast(e.message); } finally { busy(); }
  }
  if (name === "players" && !state.playersView) loadPlayers();
}
$$(".tab").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));

function initSelectors() {
  const gws = state.proj.gws;
  const opts = (sel, def) => gws.map((g, i) => `<option value="${i + 1}" ${i + 1 === def ? "selected" : ""}>${i + 1} GW${i ? "s" : ""}</option>`).join("");
  if (!$("#horizon").options.length) {
    $("#horizon").innerHTML = opts("#horizon", Math.min(5, gws.length));
    $("#total-n").innerHTML = opts("#total-n", Math.min(5, gws.length));
    $("#fx-n").innerHTML = opts("#fx-n", Math.min(5, gws.length));
    const teams = [...state.proj.teams].sort((a, b) => a.name.localeCompare(b.name));
    $("#team-filter").innerHTML += teams.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join("");
  }
  $("#player-list").innerHTML = [...state.proj.players]
    .sort((a, b) => b.total_xpts - a.total_xpts)
    .map((p) => `<option value="${esc(p.name)} (${p.team_short}, ${p.pos})"></option>`)
    .join("");
  $("#horizon").onchange = renderChips;
}

// ---------------------------------------------------------------- projections table

function heat(x, max = 9) {
  const a = Math.max(0, Math.min(1, x / max)) * 0.55;
  return `background: rgba(var(--heat), ${a.toFixed(3)})`;
}

function bdTitle(p, i) {
  if (i !== 0 || !p.breakdown) return "";
  const names = { app: "Appearance", goals: "Goals", assists: "Assists", cs: "Clean sheet", bonus: "Bonus", cards: "Cards", conceded: "Conceded", saves: "Saves", dc: "Def. contribution" };
  return Object.entries(p.breakdown).map(([k, v]) => `${names[k] || k}: ${v.toFixed(2)}`).join("\n");
}

function renderProjections() {
  if (!state.proj) return;
  const { gws } = state.proj;
  const n = +$("#total-n").value || gws.length;
  const q = $("#search").value.trim().toLowerCase();
  const team = $("#team-filter").value;
  const maxPrice = +$("#max-price").value || 99;
  const total = (p) => p.xpts.slice(0, n).reduce((a, b) => a + b, 0);

  const cols = [
    { key: "name", label: "Player", l: true, v: (p) => p.name },
    { key: "team", label: "Team", l: true, v: (p) => p.team_short },
    { key: "price", label: "£", v: (p) => p.price },
    { key: "own", label: "Own %", v: (p) => p.selected_by },
    { key: "pts", label: "Pts", v: (p) => p.total_points },
    { key: "mins", label: "xMins", v: (p) => p.xmins[0] },
    ...gws.map((g, i) => ({ key: "gw" + i, label: "GW" + g, v: (p) => p.xpts[i] })),
    { key: "total", label: `Next ${n}`, v: total },
    { key: "value", label: "Pts/£", v: (p) => total(p) / p.price },
  ];
  const col = cols.find((c) => c.key === state.sort.key) || cols[6];

  let rows = state.proj.players.filter(
    (p) =>
      (!state.pos || p.pos === state.pos) &&
      (!team || p.team === +team) &&
      p.price <= maxPrice &&
      (!q || p.name.toLowerCase().includes(q) || p.full_name.toLowerCase().includes(q) || p.team_short.toLowerCase() === q)
  );
  rows.sort((a, b) => {
    const x = col.v(a), y = col.v(b);
    return (typeof x === "string" ? x.localeCompare(y) : x - y) * state.sort.dir;
  });

  $("#proj-table thead").innerHTML =
    "<tr><th class='l'>#</th>" +
    cols.map((c) => `<th data-k="${c.key}" class="${c.l ? "l" : ""} ${c.key === col.key ? "sorted" : ""}">${c.label}${c.key === col.key ? (state.sort.dir < 0 ? " ↓" : " ↑") : ""}</th>`).join("") +
    "</tr>";

  const shown = rows.slice(0, state.limit);
  $("#proj-table tbody").innerHTML = shown
    .map((p, idx) => {
      const flag = p.status === "a" ? "" : `<span class="flag ${p.status === "d" ? "d" : "x"}" title="${esc(p.news)}"></span>`;
      const ov = state.overrides[p.id] != null;
      return `<tr>
        <td class="l muted">${idx + 1}</td>
        <td class="l"><span class="pname">${esc(p.name)}</span>${flag} <span class="pos-tag">${p.pos}</span></td>
        <td class="l">${p.team_short}</td>
        <td>${fmt(p.price)}</td>
        <td>${fmt(p.selected_by)}</td>
        <td>${p.total_points}</td>
        <td><button class="mins-btn ${ov ? "ov" : ""}" data-id="${p.id}" title="${ov ? "Your override. Click to change, clear the box to reset" : "Model estimate. Click to override"}">${ov ? state.overrides[p.id] : p.xmins[0]}</button></td>
        ${p.xpts.map((x, i) => `<td class="heat" style="${heat(x)}" title="${esc(bdTitle(p, i))}">${x ? fmt(x) : "<span class='muted'>–</span>"}</td>`).join("")}
        <td class="heat" style="${heat(total(p), 9 * n)}"><b>${fmt(total(p))}</b></td>
        <td>${fmt(total(p) / p.price, 2)}</td>
      </tr>`;
    })
    .join("");
  $("#more").hidden = rows.length <= state.limit;
  renderMovers();
  $("#clear-overrides").hidden = !Object.keys(state.overrides).length;
}

$("#proj-table thead").addEventListener("click", (e) => {
  const k = e.target.closest("th")?.dataset.k;
  if (!k) return;
  state.sort = { key: k, dir: state.sort.key === k ? -state.sort.dir : ["name", "team"].includes(k) ? 1 : -1 };
  renderProjections();
});
$("#proj-table tbody").addEventListener("click", (e) => {
  const btn = e.target.closest(".mins-btn");
  if (!btn) return;
  const id = btn.dataset.id;
  const input = document.createElement("input");
  input.type = "number"; input.min = 0; input.max = 90; input.className = "mins-input";
  input.value = state.overrides[id] ?? "";
  input.placeholder = btn.textContent;
  btn.replaceWith(input);
  input.focus();
  const commit = async () => {
    const v = input.value.trim();
    if (v === "") delete state.overrides[id];
    else state.overrides[id] = Math.max(0, Math.min(90, +v));
    store.set("overrides", state.overrides);
    busy("Recalculating projections…");
    try { await loadProjections(); } catch (err) { toast(err.message); } finally { busy(); }
  };
  input.addEventListener("keydown", (ev) => { if (ev.key === "Enter") input.blur(); if (ev.key === "Escape") { input.value = state.overrides[id] ?? ""; input.blur(); } });
  input.addEventListener("blur", commit, { once: true });
});
["#search", "#team-filter", "#max-price", "#total-n"].forEach((s) => $(s).addEventListener("input", () => { state.limit = 100; renderProjections(); }));
$("#pos-filter").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  $$("#pos-filter button").forEach((x) => x.classList.toggle("on", x === b));
  state.pos = b.dataset.pos; state.limit = 100;
  renderProjections();
});
$("#more").onclick = () => { state.limit += 100; renderProjections(); };
$("#clear-overrides").onclick = async () => {
  state.overrides = {}; store.set("overrides", {});
  busy("Recalculating projections…");
  try { await loadProjections(); } finally { busy(); }
};

// ---------------------------------------------------------------- fixtures

function renderFixtures() {
  if (!state.proj) return;
  const { gws, teams } = state.proj;
  const n = +$("#fx-n").value || gws.length;
  const attack = state.fxMode === "attack";
  const val = (f) => (attack ? f.xg : Math.exp(-f.xga));
  const cellVal = (fs) => fs.reduce((a, f) => a + val(f), 0);
  const score = (t) => t.fixtures.slice(0, n).reduce((a, fs) => a + cellVal(fs), 0);
  const rows = [...teams].sort((a, b) => score(b) - score(a));
  $("#fx-table thead").innerHTML = `<tr><th class="l">Team</th>${gws.map((g) => `<th style="text-align:center">GW${g}</th>`).join("")}<th>Next ${n}</th></tr>`;
  $("#fx-table tbody").innerHTML = rows
    .map((t) => `<tr><td class="l pname">${esc(t.name)}</td>${t.fixtures
      .map((fs) => {
        if (!fs.length) return `<td class="fx-cell muted">blank</td>`;
        const v = cellVal(fs);
        const style = attack ? heat((v / fs.length) - 0.8, 1.6) : heat((v / fs.length) - 0.1, 0.4);
        return `<td class="fx-cell" style="${style}">${fs.map((f) => `${f.home ? f.opp : f.opp.toLowerCase()}`).join(" + ")}<small>${attack ? fmt(v, 2) : Math.round(v * 100) + "%"}</small></td>`;
      })
      .join("")}<td><b>${attack ? fmt(score(t), 1) : fmt(score(t), 2)}</b></td></tr>`)
    .join("");

  const maxA = Math.max(...teams.map((t) => t.attack)), maxD = Math.max(...teams.map((t) => t.defence));
  $("#ratings").innerHTML = `<div class="bars">${[...teams].sort((a, b) => b.attack / b.defence - a.attack / a.defence)
    .map((t) => `<div class="bar-row"><b>${t.short}</b>
      <div class="bar" title="Attack ${t.attack}"><i style="width:${(t.attack / maxA) * 100}%;background:var(--good)"></i></div>
      <div class="bar" title="Defence ${t.defence} (lower is better)"><i style="width:${(t.defence / maxD) * 100}%;background:var(--bad)"></i></div></div>`)
    .join("")}</div><p class="hint" style="margin-top:8px">Green: attack. Red: goals conceded (shorter is better). Home opponents are in CAPS, away in lowercase.</p>`;
}
$("#fx-mode").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  $$("#fx-mode button").forEach((x) => x.classList.toggle("on", x === b));
  state.fxMode = b.dataset.mode;
  renderFixtures();
});
$("#fx-n").addEventListener("input", renderFixtures);

// ---------------------------------------------------------------- planner: team

function renderTeamSummary() {
  const el = $("#team-summary");
  if (state.scratch) {
    el.innerHTML = `<div class="team-card"><div class="name">New squad</div><div class="muted">£100m budget. The first gameweek is treated as a wildcard.</div></div>`;
    $("#ft-field").hidden = true; $("#bank-field").hidden = false;
    return;
  }
  const t = state.team;
  if (!t) { el.innerHTML = ""; $("#ft-field").hidden = false; return; }
  $("#ft-field").hidden = false; $("#bank-field").hidden = false;
  el.innerHTML = `<div class="team-card">
    <div class="name">${esc(t.name)}</div>
    <div class="muted">${esc(t.manager)} · ${t.total_points} pts · rank ${t.overall_rank ? t.overall_rank.toLocaleString() : "–"}</div>
    <div class="stats">
      <div class="stat"><b>£${fmt(t.bank)}m</b><span>Bank</span></div>
      <div class="stat"><b>${t.free_transfers}</b><span>Free transfers</span></div>
      <div class="stat"><b>£${fmt(t.squad_value)}m</b><span>Sell value</span></div>
    </div>
    <p class="hint">Free transfers are worked out from your history. Change them below if you have already made transfers this week.</p>
  </div>`;
}

$("#load-team").onclick = async () => {
  const id = $("#entry-id").value.trim();
  if (!/^\d+$/.test(id)) return toast("Enter your numeric FPL team ID.");
  busy("Loading your team…");
  try {
    state.team = await api("/api/team", { entry_id: id });
    state.scratch = false;
    store.set("entry", id);
    $("#ft").value = state.team.free_transfers;
    $("#bank").value = state.team.bank;
    renderTeamSummary();
    renderChips();
    toast(`Loaded ${state.team.name}`, true);
  } catch (e) { toast(e.message); } finally { busy(); }
};
$("#entry-id").addEventListener("keydown", (e) => e.key === "Enter" && $("#load-team").click());
$("#scratch").onclick = () => {
  state.scratch = true; state.team = null;
  $("#bank").value = 100;
  renderTeamSummary(); renderChips();
};

// ---------------------------------------------------------------- planner: chips

function chipWindow(gw) { return gw <= 19 ? 1 : 2; }

function renderChips() {
  if (!state.proj) return;
  const h = +$("#horizon").value || 5;
  const gws = state.proj.gws.slice(0, h);
  const used = (state.team?.chips_used || []);
  const prev = Object.fromEntries($$("#chips select").map((s) => [s.dataset.chip, s.value]));
  $("#chips").innerHTML = CHIPS.map((c) => {
    const avail = gws.filter((g) => !used.some((u) => u.name === c.key && chipWindow(u.event) === chipWindow(g)) && !(c.key === "wildcard" && state.scratch && g === gws[0]));
    const usedAll = !avail.length;
    return `<div class="chip-row ${usedAll ? "used" : ""}"><span>${c.label}</span>
      <select data-chip="${c.key}" ${usedAll ? "disabled" : ""}><option value="">${usedAll ? "Used / n/a" : "Don't plan"}</option>
      ${avail.map((g) => `<option value="${g}" ${prev[c.key] == g ? "selected" : ""}>GW${g}</option>`).join("")}</select></div>`;
  }).join("");
}

function chipPlan() {
  const out = {};
  for (const s of $$("#chips select")) {
    if (!s.value) continue;
    if (out[s.value]) throw new Error(`Only one chip can be played per gameweek (GW${s.value}).`);
    out[s.value] = s.dataset.chip;
  }
  return out;
}

// ---------------------------------------------------------------- planner: lock/ban

function findPlayer(text) {
  const m = text.match(/^(.*) \((\w+), (\w+)\)$/);
  if (m) return state.proj.players.find((p) => p.name === m[1] && p.team_short === m[2] && p.pos === m[3]);
  const t = text.toLowerCase();
  return state.proj.players.find((p) => p.name.toLowerCase() === t);
}
function addLB(kind) {
  const p = findPlayer($("#player-search").value.trim());
  if (!p) return toast("Pick a player from the list.");
  state.locked = state.locked.filter((x) => x !== p.id);
  state.banned = state.banned.filter((x) => x !== p.id);
  state[kind].push(p.id);
  $("#player-search").value = "";
  renderLB();
}
function renderLB() {
  const pill = (id, kind) => `<span class="pill ${kind === "locked" ? "lock" : "ban"}">${kind === "locked" ? "🔒" : "🚫"} ${esc(state.byId[id]?.name)}<button data-kind="${kind}" data-id="${id}">×</button></span>`;
  $("#lock-ban").innerHTML = state.locked.map((i) => pill(i, "locked")).join("") + state.banned.map((i) => pill(i, "banned")).join("");
}
$("#add-lock").onclick = () => addLB("locked");
$("#add-ban").onclick = () => addLB("banned");
$("#lock-ban").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  state[b.dataset.kind] = state[b.dataset.kind].filter((x) => x !== +b.dataset.id);
  renderLB();
});

// ---------------------------------------------------------------- planner: run

$("#run").onclick = async () => {
  if (!state.team && !state.scratch) return toast("Load your team first, or build a squad from scratch.");
  let chips;
  try { chips = chipPlan(); } catch (e) { return toast(e.message); }
  const body = {
    squad: state.scratch ? null : state.team.squad,
    bank: +$("#bank").value,
    free_transfers: +$("#ft").value,
    horizon: +$("#horizon").value,
    max_hits: +$("#max-hits").value,
    transfer_penalty: +$("#tr-penalty").value,
    decay: +$("#decay").value,
    chips,
    locked: state.locked,
    banned: state.banned,
    minutes_override: state.overrides,
    assumptions: serverAssumptions(),
  };
  busy("Optimising, which can take up to a minute…");
  try {
    state.plan = await api("/api/optimise", body);
    state.planGw = 0;
    renderPlan();
  } catch (e) { toast(e.message); } finally { busy(); }
};

function renderPlan() {
  const r = state.plan;
  const plan = r.plan;
  const nTransfers = plan.filter((g) => !["wildcard", "freehit"].includes(g.chip)).reduce((a, g) => a + g.transfers_in.length, 0);
  const nHits = plan.reduce((a, g) => a + g.hits, 0);
  const gain = r.baseline_xpts != null ? r.total_xpts - r.baseline_xpts : null;

  const summary = `<div class="summary">
    <div class="card"><div class="label">Projected points, GW${r.gws[0]}–${r.gws[r.gws.length - 1]}</div><div class="big">${fmt(r.total_xpts)}</div><div class="hint">after hits</div></div>
    ${gain != null ? `<div class="card"><div class="label">Gain vs no transfers</div><div class="big ${gain > 0 ? "good" : ""}">${gain >= 0 ? "+" : ""}${fmt(gain)}</div><div class="hint">no transfers: ${fmt(r.baseline_xpts)}</div></div>` : ""}
    <div class="card"><div class="label">Transfers planned</div><div class="big">${nTransfers}</div><div class="hint">${nHits ? `${nHits} hit${nHits > 1 ? "s" : ""} (−${nHits * 4})` : "no hits"}</div></div>
    <div class="card"><div class="label">GW${plan[0].gw} captain</div><div class="big" style="font-size:20px">${esc(state.byId[plan[0].captain]?.name)}</div><div class="hint">vice: ${esc(state.byId[plan[0].vice]?.name)}</div></div>
  </div>`;

  const strip = `<div class="gw-strip">${plan.map((g, i) => {
    const tags = [];
    if (g.chip) tags.push(`<span class="badge">${CHIP_SHORT[g.chip]}</span>`);
    if (g.hits) tags.push(`<span class="badge hit">−${g.hits * 4}</span>`);
    const moves = g.chip === "freehit" ? "Free Hit squad" : g.transfers_in.length ? `${g.transfers_in.length} transfer${g.transfers_in.length > 1 ? "s" : ""}` : "Roll transfer";
    return `<button class="gw-btn card ${i === state.planGw ? "on" : ""}" data-i="${i}">
      <div class="t"><span>GW${g.gw}</span><span>${tags.join(" ")}</span></div>
      <div class="s">${moves}</div><div class="s"><b style="color:var(--text)">${fmt(g.net_xpts)}</b> xPts${r.baseline_by_gw ? ` · ${fmt(r.baseline_by_gw[i])} without transfers` : ""}</div></button>`;
  }).join("")}</div>`;

  $("#results").innerHTML = summary + strip + `<div id="gw-detail"></div>`;
  $$(".gw-btn").forEach((b) => (b.onclick = () => { state.planGw = +b.dataset.i; $$(".gw-btn").forEach((x) => x.classList.toggle("on", x === b)); renderGw(); }));
  renderGw();
}

function renderGw() {
  const g = state.plan.plan[state.planGw];
  // squad going into this week (skipping back over a free hit, which reverts)
  let k = state.planGw - 1;
  while (k >= 0 && state.plan.plan[k].chip === "freehit") k--;
  const prevIds = new Set(k < 0
    ? (state.scratch ? [] : state.team.squad.map((s) => s.id))
    : [...state.plan.plan[k].xi, ...state.plan.plan[k].bench].map((p) => p.id));
  const isNew = (id) => !prevIds.has(id) && !(state.scratch && state.planGw === 0);

  let tr;
  if (g.chip === "freehit") {
    tr = `<p class="muted">Free Hit: this squad is for one week only. Your squad goes back to how it was afterwards.</p>`;
  } else if (state.scratch && state.planGw === 0) {
    tr = `<p class="muted">Your starting squad. £${fmt(g.bank)}m left in the bank.</p>`;
  } else if (!g.transfers_in.length) {
    tr = `<p class="muted">No transfers. Roll the free transfer${g.free_transfers ? ` (${g.free_transfers} available → ${Math.min(5, g.free_transfers + 1)} next week)` : ""}.</p>`;
  } else {
    const outs = [...g.transfers_out].sort((a, b) => a.pos_id - b.pos_id);
    const ins = [...g.transfers_in].sort((a, b) => a.pos_id - b.pos_id);
    tr = outs.map((o, i) => {
      const n = ins[i];
      return `<div class="tr"><div class="out"><b>${esc(o.name)}</b><small>${o.team} · ${o.pos} · sell £${fmt(o.sell)}m · ${fmt(o.xpts)} xPts</small></div>
        <div class="arrow">→</div>
        <div class="in"><b>${esc(n.name)}</b><small>${n.team} · ${n.pos} · £${fmt(n.price)}m · ${fmt(n.xpts)} xPts</small></div></div>`;
    }).join("");
  }
  const ft = g.chip === "wildcard" || g.chip === "freehit" ? (g.chip === "wildcard" ? "Wildcard: unlimited free transfers" : "") :
    `${g.free_transfers} free transfer${g.free_transfers === 1 ? "" : "s"} available${g.hits ? ` · ${g.hits} hit${g.hits > 1 ? "s" : ""} (−${g.hits * 4})` : ""}`;

  const shirt = (p, bench = false) => `<div class="pl">
      <div class="shirt ${p.pos_id === 1 ? "gk" : ""}">${p.team}${p.id === g.captain ? `<span class="c">${g.chip === "3xc" ? "T" : "C"}</span>` : p.id === g.vice ? `<span class="c">V</span>` : ""}${isNew(p.id) ? `<span class="new">+</span>` : ""}</div>
      <div class="n">${esc(p.name)}</div><div class="x">${fmt(p.id === g.captain && !bench ? p.xpts * (g.chip === "3xc" ? 3 : 2) : p.xpts)}</div></div>`;
  const lines = [1, 2, 3, 4].map((pos) => `<div class="line">${g.xi.filter((p) => p.pos_id === pos).map((p) => shirt(p)).join("")}</div>`).join("");
  const benchHtml = g.bench.length ? `<div class="line bench">${g.bench.map((p) => shirt(p, true)).join("")}</div><div class="bench-label">Bench (in order)</div>` : "";

  $("#gw-detail").innerHTML = `<div class="gw-detail">
    <div class="pitch">${lines}${benchHtml}</div>
    <div class="card transfers">
      <h3>GW${g.gw} transfers</h3>
      <p class="hint">${ft}</p>
      ${tr}
      <h3>After this week</h3>
      <p>Bank: <b>£${fmt(g.bank)}m</b></p>
      <p>Expected points: <b>${fmt(g.xpts)}</b>${g.hits ? ` − ${g.hits * 4} = <b>${fmt(g.net_xpts)}</b>` : ""}</p>
      <p class="hint">${g.chip === "bboost" ? "Bench Boost: all 15 players score." : "Captain points are doubled on the pitch view. + marks a new signing."}</p>
    </div>
  </div>`;
}

// ---------------------------------------------------------------- step 1: team season projections

async function loadClubs() {
  state.clubs = await api("/api/v2/clubs", { assumptions: serverAssumptions() });
  renderClubs();
}

function renderClubs() {
  const v = state.clubs;
  if (!v) return;
  const lastPct = Math.round(v.w * 100);
  $("#clubs-intro").innerHTML = `Projected 38-game totals for GW${v.gw} predictions: <b>${lastPct}%</b> last season (${esc(v.season.replace("-", "/"))})
    and <b>${100 - lastPct}%</b> this season's pace. The weight on last season falls each gameweek and reaches 0% at GW25.
    Promoted clubs use the average of last season's relegated clubs.`;
  const b = v.balance;
  $("#balance").innerHTML = `<span>League totals for the rest of the season:</span> <b>${fmt(b.for)}</b> goals scored · <b>${fmt(b.against)}</b> conceded
    ${b.ok ? `<span class="ok">✓ Balanced</span>` : `<span class="bad">✗ Out of balance by ${fmt(Math.abs(b.for - b.against))}. Fix it to continue.</span>`}
    ${v.clamped.length ? `<span class="bad">Below this season's totals so far: ${v.clamped.map(esc).join(", ")}</span>` : ""}`;
  $("#clubs-next").disabled = !b.ok;
  const locks = new Set(state.assumptions.locks.clubs);

  $("#clubs-table thead").innerHTML = `
    <tr><th class="l"></th><th></th><th class="group" colspan="4">Goals scored</th><th class="group" colspan="4">Goals conceded</th><th class="group" colspan="2">Derived</th><th colspan="2"></th></tr>
    <tr><th class="l">Club</th><th title="Matches played">P</th>
      <th class="sub" title="This season so far (half goals, half xG)">So far</th><th class="sub" title="Last season, per 38 games">Last season</th><th class="sub" title="This season's pace over 38 games">Pace</th><th>Projected season</th>
      <th class="sub">So far</th><th class="sub">Last season</th><th class="sub">Pace</th><th>Projected season</th>
      <th title="Projected clean sheets for the season">Clean sheets</th><th title="Projected assists for the season">Assists</th><th>Lock</th><th></th></tr>`;

  const stepper = (c, k) => {
    const val = k === "for" ? c.season_for : c.season_against;
    const base = k === "for" ? c.base.season_for : c.base.season_against;
    const d = val - base;
    const edited = Math.abs(d) >= 0.05;
    return `<div class="stepper ${edited ? "edited" : ""}"><button data-act="dec" data-k="${k}" data-id="${c.id}" aria-label="Decrease">−</button><input inputmode="decimal" data-k="${k}" data-id="${c.id}" value="${fmt(val)}"><button data-act="inc" data-k="${k}" data-id="${c.id}" aria-label="Increase">+</button></div>
      ${edited ? `<span class="delta ${(d > 0) === (k === "for") ? "up" : "down"}">${d > 0 ? "+" : ""}${fmt(d)} vs ${fmt(base)}</span>` : ""}`;
  };
  $("#clubs-table tbody").innerHTML = v.clubs.map((c) => `<tr>
      <td class="l"><span class="pname">${esc(c.name)}</span>${c.last.source.startsWith("Avg") ? ` <span class="pos-tag" title="${esc(c.last.source)}">PROMOTED</span>` : ""}</td>
      <td>${c.played}</td>
      <td class="sub" title="${c.so_far.goals} goals, ${fmt(c.so_far.xg)} xG">${fmt(c.so_far.for)}</td><td class="sub" title="${esc(c.last.source)}">${fmt(c.last.for)}</td><td class="sub">${fmt(c.extrapolated.for)}</td>
      <td>${stepper(c, "for")}</td>
      <td class="sub" title="${c.so_far.conceded} conceded, ${fmt(c.so_far.xga)} xG against">${fmt(c.so_far.against)}</td><td class="sub" title="${esc(c.last.source)}">${fmt(c.last.against)}</td><td class="sub">${fmt(c.extrapolated.against)}</td>
      <td>${stepper(c, "against")}</td>
      <td>${fmt(c.clean_sheets)}</td><td>${fmt(c.assists)}</td>
      <td><button class="lock ${locks.has(c.id) ? "on" : ""}" data-lock="${c.id}" title="Locked clubs aren't changed by auto-balance">${locks.has(c.id) ? "🔒" : "🔓"}</button></td>
      <td>${Math.abs(c.adj.for) + Math.abs(c.adj.against) >= 0.05 ? `<button class="ghost small" data-reset="${c.id}">Reset</button>` : ""}</td>
    </tr>`).join("");
}

function clubById(id) { return state.clubs.clubs.find((c) => c.id === +id); }

function roundAdj(obj) {
  for (const k of Object.keys(obj)) {
    obj[k] = Math.round(obj[k] * 1e6) / 1e6;
    if (Math.abs(obj[k]) < 1e-6) delete obj[k];
  }
}

async function setClub(id, kind, value) {
  const c = clubById(id);
  const current = kind === "for" ? c.season_for : c.season_against;
  const floor = kind === "for" ? c.so_far.for : c.so_far.against;
  if (!isFinite(value)) return renderClubs();
  if (value < floor - 1e-9) {
    toast(`${c.name} have already ${kind === "for" ? "scored" : "conceded"} ${fmt(floor)} this season. The season total can't go below that.`);
    return renderClubs();
  }
  return applyClubDelta(id, kind, value - current);
}

async function applyClubDelta(id, kind, delta) {
  const c = clubById(id);
  if (Math.abs(delta) < 1e-9) return renderClubs();
  const adj = state.assumptions.clubs;
  const other = kind === "for" ? "against" : "for";
  const changes = { [kind]: { [id]: delta }, [other]: {} };

  if (state.assumptions.autobalance) {
    const locks = new Set(state.assumptions.locks.clubs);
    const opps = Object.entries(state.clubs.remaining_vs[id] || {}).filter(([o]) => !locks.has(+o));
    const n = opps.reduce((a, [, k]) => a + k, 0);
    if (!n) {
      toast(`All of ${c.name}'s remaining opponents are locked, so the change can't be balanced. Unlock one or turn off auto-balance.`);
      return renderClubs();
    }
    for (const [o, k] of opps) {
      const share = (delta * k) / n;
      const oc = clubById(o);
      const rest = other === "for" ? oc.rest_for : oc.rest_against;
      if (rest + share < -1e-9) {
        toast(`That would push ${oc.name} below their totals so far. Try a smaller change.`);
        return renderClubs();
      }
      changes[other][o] = share;
    }
  }
  for (const k of ["for", "against"]) {
    for (const [t, d] of Object.entries(changes[k])) adj[k][t] = (adj[k][t] || 0) + d;
    roundAdj(adj[k]);
  }
  saveAssumptions();
  state.playersView = null;
  try { await loadClubs(); } catch (e) { toast(e.message); }
}

$("#clubs-table").addEventListener("click", (e) => {
  const btn = e.target.closest("button");
  if (!btn) return;
  if (btn.dataset.act) {
    const c = clubById(btn.dataset.id);
    const cur = btn.dataset.k === "for" ? c.season_for : c.season_against;
    setClub(btn.dataset.id, btn.dataset.k, cur + (btn.dataset.act === "inc" ? 1 : -1));
  } else if (btn.dataset.lock) {
    const id = +btn.dataset.lock;
    const locks = state.assumptions.locks.clubs;
    state.assumptions.locks.clubs = locks.includes(id) ? locks.filter((x) => x !== id) : [...locks, id];
    persist();
    renderClubs();
  } else if (btn.dataset.reset) {
    // undo the exact stored adjustment through the same balancing path, so the league stays balanced
    const id = btn.dataset.reset;
    (async () => {
      for (const k of ["for", "against"]) {
        const d = state.assumptions.clubs[k][id] || 0;
        if (Math.abs(d) > 1e-9) await applyClubDelta(id, k, -d);
      }
    })();
  }
});
$("#clubs-table").addEventListener("change", (e) => {
  const inp = e.target.closest("input[data-k]");
  if (inp) setClub(inp.dataset.id, inp.dataset.k, parseFloat(inp.value));
});
$("#clubs-table").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.target.matches("input[data-k]")) e.target.blur();
});
$("#autobalance").addEventListener("change", (e) => {
  state.assumptions.autobalance = e.target.checked;
  persist();
});
$("#clubs-reset").onclick = async () => {
  state.assumptions.clubs = { for: {}, against: {} };
  saveAssumptions();
  state.playersView = null;
  await loadClubs();
};
$("#clubs-next").onclick = () => showTab("players");

// ---------------------------------------------------------------- step 2: player shares

async function loadPlayers(team) {
  if (team) state.club = +team;
  if (!state.club) state.club = store.get("club", null) || [...state.clubs.clubs].sort((a, b) => a.name.localeCompare(b.name))[0].id;
  store.set("club", state.club);
  try {
    state.playersView = await api("/api/v2/players", { assumptions: serverAssumptions(), team: state.club });
    renderPlayers();
  } catch (e) { toast(e.message); }
}

function clubKeys(view) {
  return [...view.rows.map((r) => String(r.id)), `rest:${view.team.id}`];
}

function renderPlayers() {
  const v = state.playersView;
  if (!v) return;
  const tid = v.team.id;
  const pa = state.assumptions.players;
  const edited = new Set();
  const teamOf = (k) => (k.startsWith("rest:") ? +k.slice(5) : state.byId?.[k]?.team);
  for (const kind of ["goals", "assists", "minutes"]) for (const k of Object.keys(pa[kind])) edited.add(teamOf(k));

  $("#club-pills").innerHTML = [...state.clubs.clubs].sort((a, b) => a.name.localeCompare(b.name)).map((c) =>
    `<button class="${c.id === tid ? "on" : ""} ${v.minutes[c.id]?.flag ? "mflag" : ""} ${edited.has(c.id) ? "edited" : ""}" data-club="${c.id}"
      title="${esc(c.name)}${v.minutes[c.id]?.flag ? ": expected minutes total " + fmt(v.minutes[c.id].total, 0) : ""}">${esc(c.short)}</button>`).join("");

  const apg = state.clubs.assists_per_goal;
  $("#club-summary").innerHTML = `
    <div><div class="label">${esc(v.team.name)}: rest of season</div><b>${fmt(v.team.rest_for)}</b> goals · <b>${fmt(v.team.rest_for * apg)}</b> assists</div>
    <div><div class="label">Matches left</div><b>${v.team.remaining}</b></div>
    <div><div class="label">Projected season goals</div><b>${fmt(v.team.season_for)}</b></div>
    <div><div class="label">Expected minutes per match</div><b class="${v.minutes_flag ? "warnc" : "okc"}">${fmt(v.minutes_total, 0)}</b> <span class="hint">target 990 (±5%)</span></div>`;

  const locks = new Set(state.assumptions.locks.players);
  const lockBtn = (k) => `<button class="lock ${locks.has(k) ? "on" : ""}" data-plock="${k}" title="Locked rows keep their share when others change">${locks.has(k) ? "🔒" : "🔓"}</button>`;
  const shareInput = (kind, k, val, base) => `<input class="share-input ${Math.abs(val - base) >= 0.05 ? "edited" : ""}" data-share="${kind}" data-key="${k}" inputmode="decimal" value="${fmt(val, 1)}" title="Starting share ${fmt(base, 1)}%">`;

  $("#players-table thead").innerHTML = `<tr><th class="l">Player</th><th class="l">Pos</th><th>£</th><th title="Expected minutes per match">Mins / match</th>
    <th>Goal share %</th><th title="Projected goals, rest of season">Goals</th><th>Assist share %</th><th title="Projected assists, rest of season">Assists</th>
    <th class="l">Basis</th><th>Lock</th></tr>`;
  $("#players-table tbody").innerHTML = v.rows.map((r) => {
    const k = String(r.id);
    const flag = r.status === "a" ? "" : `<span class="flag ${r.status === "d" ? "d" : "x"}" title="${esc(r.news)}"></span>`;
    return `<tr>
      <td class="l"><span class="pname">${esc(r.name)}</span>${flag}</td><td class="l pos-tag">${r.pos}</td><td>${fmt(r.price)}</td>
      <td><input class="min-input ${Math.abs(r.minutes - r.base_minutes) >= 0.5 ? "edited" : ""}" data-min="${r.id}" data-base="${r.base_minutes}" inputmode="numeric" value="${fmt(r.minutes, 0)}" title="Model estimate ${fmt(r.base_minutes, 0)}"></td>
      <td>${shareInput("goals", k, r.goal_share, r.base_goal_share)}</td><td>${fmt(r.goals, 2)}</td>
      <td>${shareInput("assists", k, r.assist_share, r.base_assist_share)}</td><td>${fmt(r.assists, 2)}</td>
      <td class="basis">${esc(r.last_src)}${r.this_mins ? ` · ${r.this_mins} mins this season` : ""}</td>
      <td>${lockBtn(k)}</td></tr>`;
  }).join("") + (() => {
    const k = `rest:${tid}`;
    return `<tr class="rest"><td class="l" colspan="4"><span class="pname">Rest of squad</span> <span class="hint">fringe players and own goals</span></td>
      <td>${shareInput("goals", k, v.rest.goal_share, 3)}</td><td>${fmt((v.rest.goal_share / 100) * v.team.rest_for, 2)}</td>
      <td>${shareInput("assists", k, v.rest.assist_share, 3)}</td><td>${fmt((v.rest.assist_share / 100) * v.team.rest_for * apg, 2)}</td>
      <td></td><td>${lockBtn(k)}</td></tr>`;
  })();

  const gs = v.rows.reduce((a, r) => a + r.goal_share, 0) + v.rest.goal_share;
  const as = v.rows.reduce((a, r) => a + r.assist_share, 0) + v.rest.assist_share;
  const ok = (x) => Math.abs(x - 100) < 0.05;
  $("#players-table tfoot").innerHTML = `<tr><td class="l" colspan="3">Total</td>
    <td class="${v.minutes_flag ? "warnc" : "okc"}" title="Should be within 5% of 990">${fmt(v.minutes_total, 0)}${v.minutes_flag ? " ⚠" : ""}</td>
    <td class="${ok(gs) ? "okc" : "warnc"}">${fmt(gs, 1)}% ${ok(gs) ? "✓" : ""}</td><td>${fmt(v.team.rest_for)}</td>
    <td class="${ok(as) ? "okc" : "warnc"}">${fmt(as, 1)}% ${ok(as) ? "✓" : ""}</td><td>${fmt(v.team.rest_for * apg)}</td><td></td><td></td></tr>`;
}

async function setShare(kind, key, value) {
  const v = state.playersView;
  const field = kind === "goals" ? "goal_share" : "assist_share";
  const cur = Object.fromEntries(v.rows.map((r) => [String(r.id), r[field]]));
  cur[`rest:${v.team.id}`] = v.rest[field];
  const locks = new Set(state.assumptions.locks.players);
  const others = Object.keys(cur).filter((k) => k !== key && !locks.has(k));
  const lockedSum = Object.keys(cur).filter((k) => k !== key && locks.has(k)).reduce((a, k) => a + cur[k], 0);
  if (!isFinite(value)) return renderPlayers();
  value = Math.max(0, Math.min(100 - lockedSum, value));
  const delta = value - cur[key];
  if (Math.abs(delta) < 1e-9) return renderPlayers();
  if (!others.length) {
    toast("Every other row is locked, so there's nothing to rebalance against. Unlock a row first.");
    return renderPlayers();
  }
  const pool = others.reduce((a, k) => a + cur[k], 0);
  const adj = state.assumptions.players[kind];
  adj[key] = (adj[key] || 0) + delta;
  for (const k of others) {
    const part = pool > 0 ? (cur[k] / pool) * delta : delta / others.length;
    adj[k] = (adj[k] || 0) - part;
  }
  roundAdj(adj);
  saveAssumptions();
  await loadPlayers();
}

$("#players-table").addEventListener("change", async (e) => {
  const s = e.target.closest("input[data-share]");
  if (s) return setShare(s.dataset.share, s.dataset.key, parseFloat(s.value));
  const m = e.target.closest("input[data-min]");
  if (m) {
    const val = Math.max(0, Math.min(90, parseFloat(m.value)));
    if (!isFinite(val)) return renderPlayers();
    const d = val - parseFloat(m.dataset.base);
    const adj = state.assumptions.players.minutes;
    if (Math.abs(d) < 0.5) delete adj[m.dataset.min];
    else adj[m.dataset.min] = Math.round(d * 10) / 10;
    saveAssumptions();
    await loadPlayers();
  }
});
$("#players-table").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.target.matches("input")) e.target.blur();
});
$("#players-table").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-plock]");
  if (!b) return;
  const k = b.dataset.plock;
  const locks = state.assumptions.locks.players;
  state.assumptions.locks.players = locks.includes(k) ? locks.filter((x) => x !== k) : [...locks, k];
  persist();
  renderPlayers();
});
$("#club-pills").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-club]");
  if (b) loadPlayers(b.dataset.club);
});
$("#players-reset-club").onclick = async () => {
  const keys = clubKeys(state.playersView);
  for (const kind of ["goals", "assists", "minutes"]) for (const k of keys) delete state.assumptions.players[kind][k];
  saveAssumptions();
  await loadPlayers();
};
$("#players-reset").onclick = async () => {
  state.assumptions.players = { goals: {}, assists: {}, minutes: {} };
  saveAssumptions();
  await loadPlayers();
};
$("#players-next").onclick = () => showTab("planner");

// ---------------------------------------------------------------- v2 vs v1 comparison

function renderMovers() {
  const el = $("#movers");
  if (!el || !state.proj) return;
  const n = +$("#total-n").value || state.proj.gws.length;
  const sum = (a) => a.slice(0, n).reduce((x, y) => x + y, 0);
  const rows = state.proj.players
    .map((p) => ({ p, v2: sum(p.xpts), v1: sum(p.v1_xpts || []) }))
    .filter((r) => Math.max(r.v1, r.v2) >= 2 * n);
  rows.forEach((r) => (r.d = r.v2 - r.v1));
  const li = (r) => `<li><b>${esc(r.p.name)}</b> <span class="muted">${r.p.team_short} ${r.p.pos}</span>
    <span class="${r.d > 0 ? "okc" : "warnc"}">${r.d > 0 ? "+" : ""}${fmt(r.d)}</span> <span class="muted">(${fmt(r.v1)} → ${fmt(r.v2)})</span></li>`;
  const up = [...rows].sort((a, b) => b.d - a.d).slice(0, 8);
  const down = [...rows].sort((a, b) => a.d - b.d).slice(0, 8);
  el.innerHTML = `<div class="card"><h3>Biggest risers vs the v1 model, next ${n} GW${n > 1 ? "s" : ""}</h3><ol>${up.map(li).join("")}</ol></div>
    <div class="card"><h3>Biggest fallers vs the v1 model</h3><ol>${down.map(li).join("")}</ol></div>`;
}

// ---------------------------------------------------------------- named scenarios

// Scenarios store the full assumptions (adjustments, locks, auto-balance) by name in this browser.
// Adjustments are deltas on the base figures, so a scenario stays valid as gameweeks pass.
state.scenarios = store.get("scenarios", {});
state.scenario = store.get("scenario", null);
if (state.scenario && !state.scenarios[state.scenario]) state.scenario = null;

function stable(x) {
  if (Array.isArray(x)) return "[" + x.map(stable).join(",") + "]";
  if (x && typeof x === "object") return "{" + Object.keys(x).sort().map((k) => JSON.stringify(k) + ":" + stable(x[k])).join(",") + "}";
  return JSON.stringify(x);
}
const edits = (a) => ({ clubs: a.clubs, players: a.players });
const hasEdits = (a) => [a.clubs.for, a.clubs.against, a.players.goals, a.players.assists, a.players.minutes].some((m) => Object.keys(m || {}).length);
function isDirty() {
  const cur = state.scenarios[state.scenario];
  return cur ? stable(edits(state.assumptions)) !== stable(edits(cur.assumptions)) : hasEdits(state.assumptions);
}
function persistScenarios() {
  store.set("scenarios", state.scenarios);
  store.set("scenario", state.scenario);
}
function persist() {
  store.set("v2", state.assumptions);
  renderScenarioBar();
}

function renderScenarioBar() {
  const names = Object.keys(state.scenarios).sort((a, b) => a.localeCompare(b));
  const label = (n) => {
    const s = state.scenarios[n];
    const d = s.saved_at ? new Date(s.saved_at).toLocaleDateString(undefined, { day: "numeric", month: "short" }) : "";
    return `${esc(n)}${s.gw ? ` · saved GW${s.gw}` : ""}${d ? `, ${d}` : ""}`;
  };
  $("#sc-select").innerHTML =
    (state.scenario ? "" : `<option value="" selected>${hasEdits(state.assumptions) ? "Unsaved scenario" : "Base projections (no edits)"}</option>`) +
    (state.scenario || hasEdits(state.assumptions) ? `<option value="__base__">Start again from base projections</option>` : "") +
    names.map((n) => `<option value="${esc(n)}" ${n === state.scenario ? "selected" : ""}>${label(n)}</option>`).join("");
  const dirty = isDirty();
  const st = $("#sc-status");
  st.className = "sc-status" + (dirty ? " dirty" : "");
  st.textContent = state.scenario
    ? (dirty ? "Unsaved changes" : "All changes saved")
    : (dirty ? "Your edits aren't saved as a scenario yet" : names.length ? `${names.length} saved` : "");
  $("#sc-save").disabled = !dirty;
  $("#sc-rename").disabled = $("#sc-delete").disabled = !state.scenario;
  $("#sc-export").disabled = !names.length && !hasEdits(state.assumptions);
}

async function applyAssumptions(a) {
  state.assumptions = JSON.parse(JSON.stringify(a));
  saveAssumptions();
  state.playersView = null;
  const tab = store.get("tab", "clubs");
  busy("Loading scenario…");
  try {
    await loadClubs();
    if (tab === "players") await loadPlayers();
    if (["planner", "projections", "fixtures"].includes(tab)) await loadProjections();
  } catch (e) { toast(e.message); } finally { busy(); }
}

let scMode = null; // "saveas" | "rename"
function openNameEditor(mode) {
  scMode = mode;
  $("#sc-name").value = mode === "rename" ? state.scenario : "";
  $("#sc-ok").textContent = mode === "rename" ? "Rename" : "Save";
  $("#sc-actions").hidden = true;
  $("#sc-edit").hidden = false;
  $("#sc-name").focus();
}
function closeNameEditor() {
  scMode = null;
  $("#sc-edit").hidden = true;
  $("#sc-actions").hidden = false;
}

function saveScenario(name) {
  state.scenarios[name] = {
    assumptions: JSON.parse(JSON.stringify(state.assumptions)),
    saved_at: new Date().toISOString(),
    gw: state.clubs?.gw ?? null,
  };
  state.scenario = name;
  persistScenarios();
  renderScenarioBar();
  toast(`Saved "${name}"`, true);
}

$("#sc-save").onclick = () => (state.scenario ? saveScenario(state.scenario) : openNameEditor("saveas"));
$("#sc-saveas").onclick = () => openNameEditor("saveas");
$("#sc-rename").onclick = () => openNameEditor("rename");
$("#sc-cancel").onclick = closeNameEditor;
$("#sc-name").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("#sc-ok").click();
  if (e.key === "Escape") closeNameEditor();
});
$("#sc-ok").onclick = () => {
  const name = $("#sc-name").value.trim().replace(/\s+/g, " ");
  if (!name) return toast("Give the scenario a name.");
  if (name.startsWith("__")) return toast("Pick a different name.");
  if (scMode === "rename") {
    if (name !== state.scenario && state.scenarios[name]) return toast(`There's already a scenario called "${name}".`);
    state.scenarios[name] = state.scenarios[state.scenario];
    if (name !== state.scenario) delete state.scenarios[state.scenario];
    state.scenario = name;
    persistScenarios();
    closeNameEditor();
    renderScenarioBar();
    return toast(`Renamed to "${name}"`, true);
  }
  if (state.scenarios[name] && name !== state.scenario && !confirm(`Replace the saved scenario "${name}"?`)) return;
  closeNameEditor();
  saveScenario(name);
};
$("#sc-delete").onclick = () => {
  const name = state.scenario;
  if (!name || !confirm(`Delete the saved scenario "${name}"? Your current edits stay on screen as an unsaved scenario.`)) return;
  delete state.scenarios[name];
  state.scenario = null;
  persistScenarios();
  renderScenarioBar();
  toast(`Deleted "${name}"`, true);
};
$("#sc-select").addEventListener("change", async (e) => {
  const v = e.target.value;
  if (v === (state.scenario || "")) return;
  const what = state.scenario ? `"${state.scenario}"` : "your edits";
  if (isDirty() && !confirm(`Discard the unsaved changes to ${what}?`)) return renderScenarioBar();
  if (v === "__base__") {
    state.scenario = null;
    persistScenarios();
    const fresh = emptyAssumptions();
    fresh.autobalance = state.assumptions.autobalance;
    await applyAssumptions(fresh);
  } else if (state.scenarios[v]) {
    state.scenario = v;
    persistScenarios();
    await applyAssumptions(state.scenarios[v].assumptions);
  }
  $("#autobalance").checked = state.assumptions.autobalance !== false;
  renderScenarioBar();
});

// ---- export / import

$("#sc-export").onclick = () => {
  const out = {};
  for (const [n, s] of Object.entries(state.scenarios)) out[n] = s;
  if (!state.scenario && hasEdits(state.assumptions)) {
    out[`Unsaved (${new Date().toLocaleDateString()})`] = { assumptions: state.assumptions, saved_at: new Date().toISOString(), gw: state.clubs?.gw ?? null };
  }
  const file = { app: "fplsimulator", kind: "scenarios", version: 1, exported_at: new Date().toISOString(), scenarios: out };
  const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `fpl-scenarios-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

const ADJ_KEY = /^(\d+|rest:\d+)$/;
function cleanMap(m) {
  if (m == null) return {};
  if (typeof m !== "object" || Array.isArray(m)) throw new Error("bad map");
  const out = {};
  for (const [k, v] of Object.entries(m)) {
    if (!ADJ_KEY.test(k) || typeof v !== "number" || !isFinite(v)) throw new Error("bad entry");
    out[k] = v;
  }
  return out;
}
function cleanAssumptions(a) {
  const out = emptyAssumptions();
  out.clubs.for = cleanMap(a?.clubs?.for);
  out.clubs.against = cleanMap(a?.clubs?.against);
  for (const k of ["goals", "assists", "minutes"]) out.players[k] = cleanMap(a?.players?.[k]);
  out.locks.clubs = (a?.locks?.clubs || []).filter((x) => Number.isInteger(x));
  out.locks.players = (a?.locks?.players || []).filter((x) => typeof x === "string" && ADJ_KEY.test(x));
  out.autobalance = a?.autobalance !== false;
  return out;
}

$("#sc-import").onclick = () => $("#sc-file").click();
$("#sc-file").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  e.target.value = "";
  if (!f) return;
  let file;
  try { file = JSON.parse(await f.text()); } catch { return toast("That file isn't valid JSON."); }
  if (file?.app !== "fplsimulator" || file?.kind !== "scenarios" || typeof file.scenarios !== "object") {
    return toast("That isn't an FPL Simulator scenarios file.");
  }
  let added = 0, same = 0, bad = 0;
  for (const [rawName, s] of Object.entries(file.scenarios)) {
    let a;
    try { a = cleanAssumptions(s?.assumptions); } catch { bad++; continue; }
    let name = String(rawName).trim().slice(0, 60) || "Imported";
    if (state.scenarios[name] && stable(edits(state.scenarios[name].assumptions)) === stable(edits(a))) { same++; continue; }
    for (let i = 2; state.scenarios[name]; i++) name = `${String(rawName).trim().slice(0, 54)} (${i})`;
    state.scenarios[name] = { assumptions: a, saved_at: typeof s.saved_at === "string" ? s.saved_at : new Date().toISOString(),
                              gw: Number.isInteger(s.gw) ? s.gw : null };
    added++;
  }
  persistScenarios();
  renderScenarioBar();
  toast(`Imported ${added} scenario${added === 1 ? "" : "s"}${same ? `, ${same} already here` : ""}${bad ? `, ${bad} skipped (unreadable)` : ""}.`, added > 0);
});

// ---------------------------------------------------------------- refresh / boot

$("#refresh").onclick = async () => {
  busy("Re-downloading FPL data, which takes about 15s…");
  try { await api("/api/refresh"); await loadClubs(); state.playersView = null; await loadProjections(); toast("Data refreshed", true); }
  catch (e) { toast(e.message); } finally { busy(); }
};

(async function boot() {
  $("#entry-id").value = store.get("entry", "");
  $("#autobalance").checked = state.assumptions.autobalance !== false;
  renderScenarioBar();
  busy("Loading projections…");
  try {
    await loadClubs();
    await loadProjections();
    await showTab(store.get("tab", "clubs"));
    if ($("#entry-id").value) $("#load-team").click();
  } catch (e) { toast(e.message); } finally { if (!$("#entry-id").value) busy(); }
})();
