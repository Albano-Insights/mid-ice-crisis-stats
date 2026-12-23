const CONFIG = {
  repo: "Albano-Insights/mid-ice-crisis-stats",
  ourNames: ["Mid Ice Crisis", "Globo Gym King Cobras D"],
};

const state = {};

async function loadJSON(path) {
  const res = await fetch(`data/${path}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`failed to load ${path}: ${res.status}`);
  return res.json();
}

function isUs(teamName) {
  return CONFIG.ourNames.includes(teamName);
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k === "class") node.className = v;
    else if (k === "html") node.innerHTML = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of [].concat(children)) {
    if (c == null) continue;
    node.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  }
  return node;
}

// A span whose content is a pre-rendered SVG string built server-side (design template 4.8) --
// no client-side chart instance, no layout cost, works inside a table cell.
function sparkSpan(svg) {
  return el("span", { html: svg || "" });
}

function statTile(label, value) {
  return el("div", { class: "stat-tile" }, [
    el("div", { class: "value" }, String(value)),
    el("div", { class: "label" }, label),
  ]);
}

// Every view opens with one of these: what the page is for and how to drive it, in a couple of
// lines. Kept deliberately short -- it's orientation for a teammate landing here cold, not docs.
function pageIntro(children) {
  return el("div", { class: "page-intro" }, children);
}

function strong(text) {
  return el("strong", {}, text);
}

// ---------------------------------------------------------------------------
// Tooltip system -- one delegated listener, a central TIPS map (design template section 3)
// ---------------------------------------------------------------------------

const TIPS = {
  PTS: "Points = Goals + Assists.",
  G: "Goals scored.",
  A: "Total assists (primary + secondary).",
  A1: "Primary assist -- the pass immediately before the goal.",
  A2: "Secondary assist -- the pass before that. Awarded less often than a primary assist.",
  "P/GP": "Points per game played. The rate stat that's fair to compare across players who've missed games.",
  PIM: "Penalty minutes. Most players finish a season with few, so 20 or more is a habit rather than bad luck.",
  Hat: "Hat tricks -- games with 3+ goals by that player.",
  GP: "Games played.",
  Momentum: "Are they scoring more or less than usual lately? Compares their last 10 games this season "
    + "with how much they normally score. Hot = better than usual for them, Cold = worse, Steady = about the same. "
    + "Everyone is measured against themselves, so a 0.4-a-game defenceman can be Hot and a 2-a-game scorer can be Cold. "
    + "Needs at least 6 games this season before it will say anything.",
  MomentumInactive: "They haven't played in over 45 days, so there's nothing current to judge. "
    + "Their old streak isn't shown because it's over.",
  "SV%": "Save percentage — the share of shots the goalie stopped. About .900 is par for this league; .910 or better is strong.",
  GAA: "Goals Against Average -- goals allowed per 60 minutes. Lower is better.",
  "W-L": "Goalie win-loss record in games they started.",
  Streak: "Consecutive games with the same result (win, loss, or tie), most recent first.",
  "Goal Diff": "Goals for minus goals against, cumulative across all tracked seasons.",
  Form: "How the team has been doing lately. A win counts 2, a tie 1, a loss 0, and it compares the back half "
    + "of their recent games with the front half.",
  Caliber: "How good a player this is, judged across every team and league they've played in. "
    + "Divisions go D (lowest), C3, C2, C1, B, A. Each spell with a team starts at its division, then moves up or "
    + "down depending on how they scored against everyone else in it. The spells are averaged, with the longer "
    + "and more recent ones counting more — hockey from two years ago counts about half as much as this month's. "
    + "Being the best player in D grades about the same as holding your own in C3.",
  Confidence: "How much hockey the grade is based on. H = 30 games or more, M = 10 to 29, L = under 10. "
    + "A low one means treat the grade as a first impression.",
  Fit: "How they're doing against the division they're in right now. 'plays up' = good enough for a higher "
    + "division, 'depth' = a role player at this one, 'level' = right where they belong. "
    + "This is about which division suits them, not whether they're on a hot streak.",
  "Div. Rank": "Where their scoring ranked against everyone else in that division that season. "
    + "90th means they outscored 90 out of every 100 skaters in it. Only players with 3 or more games are counted. "
    + "Where enough of a division has positions filled in, defencemen are ranked against defencemen instead of "
    + "against forwards — the chip says which.",
  Tenure: "Time in the league site's system: first game anywhere to now, and how many seasons (any league) they've been rostered in.",
  "D %": "Share of all their games played in a D division (either adult league). Low = most of their hockey is at a higher level.",
  Trajectory: "Which DIVISION they've been playing in lately, compared with earlier in their career — not how much they score. "
    + "Moving down a level is usually a roster choice, not a decline.",
  WOWY: "How the team does with this player in the lineup compared with without them — goals scored minus goals "
    + "allowed per game, from our division only. It nudges the grade slightly, never more than a quarter of a division.",
  Persistence: "Getting asked back to the same level season after season says something a points total can't — "
    + "checkers and stay-at-home defencemen keep their spot by being useful. Worth a small bump to the grade, "
    + "and a small one only.",
  "vs Us": "This player's line against our team specifically, and our record in those games.",
  Clutch: "Points on third-period or OT goals while the game was within one — 'late & close'.",
  "+/-": "True plus/minus from on-ice tags: +1 on the ice for an even-strength or shorthanded goal for, −1 against; power-play goals count for nobody. Only goals someone has tagged from the film count — hover for coverage. For opponents it comes from our games only, i.e. their +/− against us.",
  Position: "F or D, hand-entered in data/positions.json -- the league site doesn't record positions. "
    + "Grades are still production-based, so a stay-at-home defenseman grades low; compare D against D.",
};

function initTooltipSystem() {
  const el_ = document.createElement("div");
  el_.id = "gTip";
  document.body.appendChild(el_);
  let on = false;

  document.addEventListener("mouseover", (e) => {
    const t = e.target.closest("[data-tip]");
    if (!t) return;
    el_.textContent = t.dataset.tip;
    el_.style.opacity = "1";
    on = true;
  });
  document.addEventListener("mousemove", (e) => {
    if (!on) return;
    const x = e.clientX, y = e.clientY, w = el_.offsetWidth, h = el_.offsetHeight;
    const vw = window.innerWidth, vh = window.innerHeight;
    el_.style.left = (x + 14 + w > vw - 8 ? x - w - 14 : x + 14) + "px";
    el_.style.top = (y - h - 8 < 0 ? y + 14 : y - h - 8) + "px";
  });
  document.addEventListener("mouseout", (e) => {
    if (!e.target.closest("[data-tip]")) return;
    el_.style.opacity = "0";
    on = false;
  });
}

function tipTh(label, tipKey) {
  return el("th", { "data-tip": TIPS[tipKey] || TIPS[label] || "" }, label);
}

// ---------------------------------------------------------------------------
// Momentum badges (the composite score's 3 visual bands)
// ---------------------------------------------------------------------------

function momentumBadge(momentum, { compact = false } = {}) {
  if (!momentum) return null;
  // "inactive" is not a fourth flavour of hot/cold -- it means the window has closed and we are
  // deliberately declining to call a direction, so it gets the muted band and a pause glyph
  // rather than the steady arrow, which would read as "measured, and flat".
  const band = momentum.direction === "hot" ? "mb-hi"
    : momentum.direction === "cold" ? "mb-lo"
    : momentum.direction === "inactive" ? "mb-off" : "mb-md";
  const arrow = momentum.direction === "hot" ? "▲"
    : momentum.direction === "cold" ? "▼"
    : momentum.direction === "inactive" ? "⏸" : "►";
  const tip = momentum.direction === "inactive" ? TIPS.MomentumInactive : TIPS.Momentum;
  return el("span", { class: `mb ${band}`, "data-tip": tip }, compact ? arrow : `${arrow} ${momentum.label}`);
}

// ---------------------------------------------------------------------------
// Simple + diverging bar charts (counts, and +/- series like goal differential)
// ---------------------------------------------------------------------------

function barChart(rows, valueKey, labelKey, max) {
  const container = el("div");
  const top = max ?? Math.max(1, ...rows.map((r) => r[valueKey] || 0));
  for (const row of rows) {
    const pct = Math.max(2, Math.round(((row[valueKey] || 0) / top) * 100));
    container.appendChild(
      el("div", { class: "bar-row" }, [
        el("div", { class: "name" }, row[labelKey]),
        el("div", { class: "bar-track" }, [el("div", { class: "bar-fill", style: `width:${pct}%` })]),
        el("div", {}, String(row[valueKey] ?? 0)),
      ])
    );
  }
  return container;
}

function divergingBarChart(rows, valueKey, labelKey) {
  const container = el("div");
  const maxAbs = Math.max(1, ...rows.map((r) => Math.abs(r[valueKey])));
  for (const row of rows) {
    const v = row[valueKey];
    const pct = Math.min(50, (Math.abs(v) / maxAbs) * 50);
    container.appendChild(
      el("div", { class: "diverging-row" }, [
        el("div", { class: `name${row.is_us ? " is-us" : ""}` }, row[labelKey]),
        el("div", { class: "diverging-track" }, [
          el("div", { class: "diverging-center" }),
          el("div", { class: `diverging-fill ${v >= 0 ? "pos" : "neg"}`, style: `width:${pct}%` }),
        ]),
        el("div", {}, v >= 0 ? `+${v}` : String(v)),
      ])
    );
  }
  return container;
}

// ---------------------------------------------------------------------------
// Sortable-but-formatted table helper -- click a header to sort by its key
// ---------------------------------------------------------------------------

function sortableTable(columns, rows, defaultKey, defaultDir = -1) {
  // columns: [{label, key, tip, render(row) -> Node|string, sortValue?(row) -> comparable}]
  // `sortValue` is for columns whose displayed value isn't a plain row[key] (e.g. momentum, which
  // is nested at row.momentum.value) -- falls back to row[key] when not given.
  let sortKey = defaultKey, sortDir = defaultDir; // 1 = asc, -1 = desc
  const colByKey = Object.fromEntries(columns.filter((c) => c.key).map((c) => [c.key, c]));
  const valueOf = (row, key) => {
    const col = colByKey[key];
    return col && col.sortValue ? col.sortValue(row) : row[key];
  };
  const thead = el("tr");
  const tbody = el("tbody");
  const table = el("table", {}, [el("thead", {}, thead), tbody]);

  function draw() {
    const sorted = [...rows].sort((a, b) => {
      const av = valueOf(a, sortKey), bv = valueOf(b, sortKey);
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      return av < bv ? -sortDir : av > bv ? sortDir : 0;  // sortDir -1 = descending (biggest first)
    });
    tbody.replaceChildren(
      ...sorted.map((r, i) => el("tr", {}, columns.map((c) => el("td", {}, c.render(r, i)))))
    );
    thead.querySelectorAll("th").forEach((th, i) => {
      th.classList.toggle("sort-active", columns[i].key === sortKey);
      const arrow = th.querySelector(".sort-arrow");
      if (arrow) arrow.textContent = columns[i].key === sortKey ? (sortDir === 1 ? "↑" : "↓") : "";
    });
  }

  thead.replaceChildren(
    ...columns.map((c) =>
      el(
        "th",
        { "data-tip": c.tip || "", onclick: c.key ? () => { sortDir = sortKey === c.key ? -sortDir : -1; sortKey = c.key; draw(); } : null },
        [c.label, c.key ? el("span", { class: "sort-arrow" }) : null]
      )
    )
  );
  draw();
  return table;
}

// ---------------------------------------------------------------------------
// Chart.js trend charts (Overview) -- bar+line combo per the design template,
// destroy-before-recreate discipline so switching granularity doesn't leak instances.
// ---------------------------------------------------------------------------

// Chart series colors come from the stylesheet (--s1..--s5, docs/design/DESIGN_SPEC.md) so light/dark
// and any re-brand need no JS edit. Read at draw time: the theme can change under us.
function seriesColor(slot) {
  return getComputedStyle(document.documentElement).getPropertyValue(`--s${slot}`).trim() || "#1f5fd6";
}

const CH = {};

function destroyChart(key) {
  if (CH[key]) {
    CH[key].destroy();
    delete CH[key];
  }
}

function rollingAvg(values, window) {
  const out = [];
  for (let i = 0; i < values.length; i++) {
    const lo = Math.max(0, i - window + 1);
    const chunk = values.slice(lo, i + 1);
    out.push(chunk.reduce((a, b) => a + b, 0) / chunk.length);
  }
  return out;
}

let chartDefaultsSet = false;
function ensureChartDefaults() {
  if (chartDefaultsSet || typeof Chart === "undefined") return;
  const muted = getComputedStyle(document.body).getPropertyValue("--mu").trim() || "#8b949e";
  Chart.defaults.color = muted;
  Chart.defaults.font.size = 10;
  chartDefaultsSet = true;
}

function buildTrendChart(canvasId, buckets, metricKey, { title, color = "#1d6fd6", avgWindow = 1 } = {}) {
  destroyChart(canvasId);
  const canvasEl = document.getElementById(canvasId);
  if (!canvasEl || typeof Chart === "undefined") return;
  ensureChartDefaults();

  const labels = buckets.map((b) => b.label);
  const raw = buckets.map((b) => b[metricKey]);
  const datasets = [
    { type: "bar", data: raw, backgroundColor: "rgba(128,128,128,0.35)", borderRadius: 2, order: 2 },
  ];
  if (avgWindow > 1 && raw.length > 1) {
    datasets.push({
      type: "line", data: rollingAvg(raw, avgWindow), borderColor: color, backgroundColor: color,
      borderWidth: 2.5, pointRadius: 0, tension: 0.3, order: 1,
    });
  }

  CH[canvasId] = new Chart(canvasEl.getContext("2d"), {
    data: { labels, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      plugins: { legend: { display: false }, title: { display: true, text: title || "", font: { size: 10 } } },
      scales: {
        x: { ticks: { maxTicksLimit: 8, autoSkip: true, font: { size: 9 } }, grid: { display: false } },
        y: { beginAtZero: true, ticks: { font: { size: 9 }, precision: 0 } },
      },
    },
  });
}

async function renderTrendsCard(view) {
  const ts = await loadJSON("team_timeseries.json");
  const grains = ["week", "month", "season"];
  let gran = "month";

  const toggle = el(
    "div",
    { class: "scope-toggle" },
    grains.map((g, i) => el("button", { class: i === 1 ? "active" : "", onclick: () => setGran(g) }, g[0].toUpperCase() + g.slice(1)))
  );

  const card = el("div", { class: "card" }, [
    el("div", { class: "sec" }, "Trends"),
    el("div", { class: "fbar" }, [toggle]),
    el("div", { class: "grid" }, [
      el("div", { class: "cw" }, el("canvas", { id: "tGF" })),
      el("div", { class: "cw" }, el("canvas", { id: "tGA" })),
      el("div", { class: "cw" }, el("canvas", { id: "tPIM" })),
      el("div", { class: "cw" }, el("canvas", { id: "tWins" })),
    ]),
  ]);
  view.appendChild(card);

  function draw() {
    const buckets = ts[gran] || [];
    const avgWindow = gran === "season" ? 1 : gran === "month" ? 2 : 3;
    if (!buckets.length) return;
    buildTrendChart("tGF", buckets, "gf", { title: "Goals For", color: seriesColor(1), avgWindow });
    buildTrendChart("tGA", buckets, "ga", { title: "Goals Against", color: seriesColor(2), avgWindow });
    buildTrendChart("tPIM", buckets, "pims", { title: "PIM", color: seriesColor(4), avgWindow });
    buildTrendChart("tWins", buckets, "w", { title: "Wins", color: seriesColor(3), avgWindow });
  }

  function setGran(next) {
    gran = next;
    toggle.querySelectorAll("button").forEach((b, i) => b.classList.toggle("active", grains[i] === gran));
    draw();
  }

  draw();
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

function kpiCard(label, value, trendData) {
  const children = [el("div", { class: "label" }, label), el("div", { class: "value-row" }, [el("div", { class: "value" }, String(value))])];
  if (trendData) {
    children.push(el("div", { class: "spark-wrap" }, [sparkSpan(trendData.spark_svg), " ", momentumBadge(trendData.momentum, { compact: true })]));
  }
  return el("div", { class: "kpi-card" }, children);
}

// ---------------------------------------------------------------------------
// Insights
// ---------------------------------------------------------------------------


const INSIGHT_ICON = {
  hot_streak: "🔥", cold_streak: "❄️", scoring_leader: "🏆",
  goal_diff: "📊", win_streak: "🚀", pim_leader: "🥊", our_rank: "📍", rising: "📈", plus_minus: "🛡️",
  // League Lowdown note kinds
  our_week: "🏒", biggest_win: "💥", high_scoring: "🎯", shutout: "🧱", hat_trick: "🎩",
  week_leader: "⭐", mover: "⬆️", faller: "⬇️", hat_leader: "🎩", hat_rarity: "🔍",
  tightest: "🤏", goals_per_game: "📈", best_record: "🥇", week_gainer: "⚡", week_climber: "🧗",
};

function latestSeasonWithContent(dataBySeasonId, isEmptyFn) {
  const ids = Object.keys(dataBySeasonId).filter((id) => !isEmptyFn(dataBySeasonId[id])).sort((a, b) => Number(b) - Number(a));
  return ids[0] || Object.keys(dataBySeasonId).sort((a, b) => Number(b) - Number(a))[0];
}

function last5Dots(results) {
  return el("span", { class: "dots", "data-tip": results.length ? `Last ${results.length}: ${results.join(" ")}` : "No games yet" },
    results.map((r) => el("span", { class: r === "W" ? "w" : r === "L" ? "l" : "o" })));
}

// Standings: the league's own table for our division, our row highlighted; a team name scouts
// that team (Players tab, filtered). OTL is a point, exactly as the league counts it.
function standingsCard(standings, seasonId) {
  const s = standings[seasonId];
  if (!s) return null;
  const cols = [
    { key: "_rank", label: "#", sortable: false },
    { key: "name", label: "Team", render: (r) => el("a", { class: "plink", href: `#players?scope=league&team=${encodeURIComponent(r.name)}`,
        onclick: (e) => { e.preventDefault(); location.hash = `#players?scope=league&team=${encodeURIComponent(r.name)}`; } }, r.name) },
    { key: "gp", label: "GP" }, { key: "w", label: "W" }, { key: "l", label: "L" },
    { key: "otl", label: "OTL", tip: "OTL" }, { key: "pts", label: "PTS" },
    { key: "gf", label: "GF" }, { key: "ga", label: "GA" },
    { key: "diff", label: "Diff", render: (r) => r.diff == null ? "—" : (r.diff > 0 ? "+" : "") + r.diff },
    { key: "pims", label: "PIM" },
    { key: "last5", label: "Last 5", sortable: false, render: (r) => last5Dots(r.last5 || []) },
  ];
  const rows = s.rows.map((r, i) => ({ ...r, _rank: i + 1 }));
  const table = el("table", { class: "standings" }, [
    el("thead", {}, el("tr", {}, cols.map((c) => c.tip ? tipTh(c.label, c.tip) : el("th", {}, c.label)))),
    el("tbody", {}, rows.map((r) => el("tr", { class: r.is_us ? "row-us" : "" }, cols.map((c) =>
      el("td", {}, c.render ? c.render(r) : r[c.key] == null ? "—" : String(r[c.key])))))),
  ]);
  return el("div", { class: "table-scroll" }, table);
}

// ---------------------------------------------------------------------------
// League Lowdown (Overview): the week just played in our division, and where the rest of the BH
// Adult ladder stands. Both read league_lowdown.json; the sentences are written by
// build_league_lowdown from the scoresheets, so they can't drift from the numbers beside them.
// ---------------------------------------------------------------------------

// Shared by "Notable right now" and both Lowdown cards, so the three lists are the same object.
// Accepts either shape of key (head/headline, pid/player_id) because the insight feed and the
// lowdown notes name them differently.
function insightRow(i, fromView) {
  const pid = i.pid != null ? i.pid : i.player_id;
  const linkable = pid != null && state.spotlightIds && state.spotlightIds.has(pid);
  return el("div", {
    class: `insight-card${linkable ? " rcard-link" : ""}`,
    style: "display:flex;gap:0.7rem;padding:0.6rem 0;border-bottom:1px solid var(--bd)",
    onclick: linkable ? () => goSpotlight(pid, fromView || "overview") : null,
  }, [
    el("div", { style: "font-size:1.2rem;line-height:1" }, i.icon || INSIGHT_ICON[i.kind] || "•"),
    el("div", {}, [
      el("div", { style: "font-weight:600" }, i.head != null ? i.head : i.headline),
      el("div", { class: "muted", style: "font-size:0.88em" }, i.detail),
    ]),
  ]);
}

// Pure: the week card's heading. An archived season must not read as current, and a window that
// had to reach back past 7 days for a quiet stretch should say so rather than call it "this week".
function lowdownWeekHeading(week) {
  if (!week) return null;
  if (week.is_final_week) return `Final week · ${week.label}`;
  if (week.widened) return `Last ${week.games} division games · ${week.label}`;
  return `This week · ${week.label}`;
}

// Pure: movers worth a row, each tagged with the direction its arrow points. A team that held its
// place but banked points stays in (that is the "we're still top and pulling away" case); one that
// did neither is dropped.
function lowdownMovers(movers, limit = 5) {
  return (movers || [])
    .filter((m) => m.from_rank !== m.to_rank || m.pts_gained > 0)
    .slice(0, limit)
    .map((m) => ({ ...m, dir: m.to_rank < m.from_rank ? "up" : m.to_rank > m.from_rank ? "down" : "flat" }));
}

// Diverging polarity per DESIGN_SPEC: --gn improving, --rd declining, --mu no signal. Inline so
// the Lowdown adds no stylesheet rules of its own.
// Pure: what the week card leads with before anything is expanded. The Lowdown sits at the top of
// Overview, so this is the first thing anyone reads, and it has to hold up in two different weeks:
// one where we played, and one where the division played without us.
//
// Our own result wins when we have one -- this is our dashboard, not the league's -- and the widest
// of our games is the one worth leading with, since a 8-1 says more than a 3-2. With no game of
// ours in the window it falls through to the week's widest margin, then to anything at all, so the
// card never leads with an empty string. Returns the ids it consumed so the sections below can drop
// the duplicate rather than print the same sentence twice.
function lowdownHeadline(week) {
  if (!week || !week.games || !week.games.length) return null;
  const margin = (g) => Math.abs((g.hf || 0) - (g.af || 0));
  const ours = week.games.filter((g) => g.is_ours);
  const lead = (ours.length ? ours : week.games).reduce((a, b) => (margin(b) > margin(a) ? b : a));
  const ourWeek = (week.notes || []).find((n) => n.kind === "our_week");
  let sub = null, usedKind = null;
  if (ourWeek) {
    // The title row already carries "This week · Oct 16 – Oct 23", so the note's own "over this
    // week" is said twice on one card. Trimmed here rather than in the build, because the build's
    // sentence still has to stand alone wherever else a note is listed.
    const said = ourWeek.headline.replace(/ over (this week|the final week)$/, "");
    sub = `${said}, ${ourWeek.detail.replace(/\.$/, "")}.`;
    usedKind = "our_week";
  } else {
    // A week we sat out: say what actually moved instead of nothing.
    const climber = (week.notes || []).find((n) => n.kind === "mover");
    if (climber) { sub = `${climber.headline}. ${climber.detail}`; usedKind = "mover"; }
  }
  return { line: lead.headline, sub, usedKind, usedGameId: lead.game_id };
}

// Pure: the one league-wide line worth showing above the fold. Ordered by how much it says about
// us -- where our division sits, then how the ladder looks, then who is running away with it --
// and the chosen note is dropped from the list below so it is not read twice.
const LEAGUE_HEADLINE_ORDER = ["our_rank", "hat_rarity", "tightest", "scoring_leader", "best_record"];

function lowdownLeagueHeadline(league) {
  if (!league || !league.notes || !league.notes.length) return null;
  for (const kind of LEAGUE_HEADLINE_ORDER) {
    const note = league.notes.find((n) => n.kind === kind);
    if (note) return note;
  }
  return league.notes[0];
}

// A <details> section with a count in its summary, so a closed card still says how much is behind
// each fold. Matches the native disclosure already used by .season-games and .cb-details.
function lowdownFold(label, count, build, { open = false } = {}) {
  if (!count) return null;
  const body = el("div", { class: "lowdown-fold-body" });
  const d = el("details", { class: "lowdown-fold", open: open ? "" : null }, [
    el("summary", {}, [label, el("span", { class: "lowdown-count" }, String(count))]),
    body,
  ]);
  // Built lazily on first open: a closed card then costs nothing, which matters now that four of
  // these sit at the top of every visit.
  let built = open;
  if (open) body.replaceChildren(...[].concat(build()));
  d.addEventListener("toggle", () => {
    if (d.open && !built) { built = true; body.replaceChildren(...[].concat(build())); }
  });
  return d;
}

const MOVER_ARROW = { up: "▲", down: "▼", flat: "—" };
const MOVER_COLOR = { up: "var(--gn)", down: "var(--rd)", flat: "var(--mu)" };

function lowdownWeekBody(week, recaps) {
  if (!week || !week.games.length) {
    return [el("p", { class: "empty-state" }, "No division games in this window yet.")];
  }
  const head = lowdownHeadline(week);
  const out = [];
  if (head) {
    out.push(el("div", { class: "lowdown-head" }, [
      el("div", { class: "lowdown-line" }, head.line),
      head.sub ? el("div", { class: "lowdown-sub" }, head.sub) : null,
    ]));
  }

  const gamesTable = () => {
    const rows = [];
    for (const g of week.games) {
      const r = recaps && recaps[String(g.game_id)];
      const detail = r ? el("tr", { style: "display:none" }, el("td", { colspan: "3" }, divisionRecapBlock(r))) : null;
      const us = g.is_ours ? (isUs(g.home) ? g.hf : g.af) : null;
      const them = g.is_ours ? (isUs(g.home) ? g.af : g.hf) : null;
      rows.push(el("tr", {
        class: [g.is_ours ? "row-us" : "", detail ? "row-clickable" : ""].filter(Boolean).join(" "),
        onclick: detail ? (e) => { e.stopPropagation(); detail.style.display = detail.style.display === "none" ? "" : "none"; } : null,
      }, [
        el("td", {}, g.date),
        // No separate score column: the headline already names both teams and the score, so a
        // Score column alongside it said the same thing three times across the row.
        el("td", {}, g.is_ours ? pillFor(us, them, g.decided_in) : ""),
        el("td", {}, [g.headline, r ? el("span", { class: "muted small" }, " · recap") : null]),
      ]));
      if (detail) rows.push(detail);
    }
    return el("div", { class: "table-scroll" }, el("table", {}, [
      el("thead", {}, el("tr", {}, ["Date", "", "What happened"].map((h) => el("th", {}, h)))),
      el("tbody", {}, rows),
    ]));
  };

  const movers = lowdownMovers(week.movers);
  const moversStrip = () => el("div", { class: "lowdown-movers" }, movers.map((m) =>
    el("div", { class: m.is_us ? "is-us" : "" }, [
      el("span", { style: `color:${MOVER_COLOR[m.dir]}` }, MOVER_ARROW[m.dir]),
      ` ${m.name} `,
      el("span", { class: "muted" }, [
        m.dir === "flat" ? `held ${ordinal(m.to_rank)}` : `${ordinal(m.from_rank)} → ${ordinal(m.to_rank)}`,
        // A team can move without scoring (passed from below), and "+0" reads like a bug.
        m.pts_gained > 0 ? `, +${m.pts_gained}` : "",
      ].join("")),
    ])));

  const scorers = () => el("div", { class: "table-scroll" }, el("table", {}, [
    el("thead", {}, el("tr", {}, ["Player", "Team", "GP", "G", "A", "P"].map((h) => el("th", {}, h)))),
    el("tbody", {}, week.leaders.map((p) => el("tr", { class: p.is_us ? "row-us" : "" }, [
      el("td", {}, playerNameCell(p, "overview")),
      el("td", {}, p.team || ""),
      el("td", {}, String(p.gp)), el("td", {}, String(p.g)),
      el("td", {}, String(p.a)), el("td", {}, String(p.p)),
    ]))),
  ]));

  // Whatever the headline already said is dropped here rather than repeated: the note it used, and
  // the game it led with if a note just restates that same game's headline.
  const notes = (week.notes || []).filter((n) =>
    n.kind !== (head && head.usedKind) && !(head && n.headline === head.line));

  out.push(
    lowdownFold("Games", week.games.length, gamesTable),
    lowdownFold("Movers", movers.length, moversStrip),
    lowdownFold("Who scored", week.leaders.length, scorers),
    lowdownFold("The read", notes.length, () => notes.map((n) => insightRow(n, "overview"))),
  );
  return out.filter(Boolean);
}

function lowdownLeagueBody(league) {
  if (!league || !league.divisions.length) {
    return [el("p", { class: "empty-state" }, "No league table yet this season.")];
  }
  // Fixed 2dp: the build rounds and JSON drops trailing zeros, so one division rendered "4"
  // beside another's "4.6" and the column no longer scanned as numbers.
  const num = (v) => v == null ? "—" : Number(v).toFixed(2);
  const head = lowdownLeagueHeadline(league);
  const out = [];
  if (head) {
    out.push(el("div", { class: "lowdown-head" }, [
      el("div", { class: "lowdown-line" }, head.headline),
      el("div", { class: "lowdown-sub" }, head.detail),
    ]));
  }

  const table = () => {
    const cols = [
      { label: "Division", tip: "Every division in our league, best tier first", render: (d) => d.level_label },
      { label: "Teams", render: (d) => String(d.team_count) },
      { label: "Leader", render: (d) => d.leader ? `${d.leader.name} (${d.leader.pts} in ${d.leader.gp})` : "—" },
      { label: "Spread", tip: "Points-per-game spread", render: (d) => d.ranked ? num(d.ranked.ppg_spread) : "—" },
      { label: "Tight", tip: "Tightest race rank", render: (d) => d.tightness_rank ? `#${d.tightness_rank}` : "—" },
      { label: "G/GM", tip: "Goals per team per game", render: (d) => d.ranked ? num(d.ranked.goals_per_game) : "—" },
      { label: "Margin", tip: "Average goal differential per game, ignoring sign", render: (d) => d.ranked ? num(d.ranked.mean_abs_diff) : "—" },
    ];
    return el("div", { class: "table-scroll" }, el("table", { class: "standings" }, [
      // data-tip directly rather than tipTh(): tipTh takes a key into TIPS, and these columns are
      // explained in the glossary under their own names instead.
      el("thead", {}, el("tr", {}, cols.map((c) => el("th", { "data-tip": c.tip || null }, c.label)))),
      el("tbody", {}, league.divisions.map((d) => el("tr", { class: d.is_ours ? "row-us" : "" },
        cols.map((c) => el("td", {}, c.render(d)))))),
    ]));
  };

  const notes = (league.notes || []).filter((n) => n !== head);
  out.push(
    lowdownFold("All divisions", league.divisions.length, table),
    lowdownFold("The read", notes.length, () => notes.map((n) => insightRow(n, "overview"))),
  );
  return out.filter(Boolean);
}

async function renderOverview() {
  const view = document.getElementById("view-overview");
  view.innerHTML = "";
  const [summary, ourLb, standings, insights, outliers, teamPace, outlook, lowdown, playoffs] = await Promise.all([
    loadJSON("team_summary.json"), loadJSON("player_leaderboards.json"), loadJSON("standings.json"),
    loadJSON("league_insights.json"), loadJSON("league_outliers.json"), loadJSON("team_pace.json"),
    loadJSON("outlook.json").catch(() => ({})),
    loadJSON("league_lowdown.json").catch(() => ({ week: {}, league: null })),
    loadJSON("playoffs.json").catch(() => ({})),
  ]);
  await ensureSpotlightIds();
  const o = summary.overall;
  const streak = summary.current_streak;
  const form = summary.recent_form || {};

  // Season picker drives standings, notable and (as its Season grain) trends. Default: the latest
  // season with any games; pre-season, the table still lists the division.
  const seasonIds = Object.keys(standings).sort((a, b) => Number(b) - Number(a));
  let seasonId = seasonIds.find((id) => standings[id].rows.some((r) => r.gp)) || seasonIds[0];
  const seasonSel = el("select", { id: "ov-season" }, seasonIds.map((id) => el("option", { value: id }, standings[id].season_label)));
  seasonSel.value = seasonId;

  const thisSeason = (id) => summary.by_season[id] || {};
  // The Lowdown leads the page: it is the part that actually changes week to week, so it is the
  // headline. Everything behind it is folded away by default -- the standings, outlook and trends
  // below are the reference material you go looking for, this is the bit you read.
  const weekTitle = el("div", { class: "sec" }, "The week in the division");
  const weekBody = el("div");
  view.appendChild(el("div", { class: "card lowdown-card" }, [weekTitle, weekBody]));

  // Part two: the rest of the ladder. Deliberately not wired to the season picker -- it is always
  // the current season, because the week-over-week snapshots only run forward.
  if (lowdown.league) {
    const lg = lowdown.league;
    view.appendChild(el("div", { class: "card lowdown-card" }, [
      el("div", { class: "sec" }, [
        "Around the leagues",
        el("span", { class: "lowdown-scope" },
          `${lg.league_label} · ${lg.season_label} · as of ${lg.as_of}`
          + `${lg.compared_to ? ` · vs ${lg.compared_to}` : ""}`),
      ]),
      ...lowdownLeagueBody(lg),
    ]));
  }

  const kpis = el("div", { class: "kpi-grid grid" });
  const standingsBody = el("div");
  const card = el("div", { class: "card" }, [
    el("div", { class: "sec", id: "ov-title" }),
    el("div", { class: "fbar" }, [el("label", {}, "Season"), seasonSel, el("span", { class: "muted small" }, "Standings are the league's official table; OTL counts as a point.")]),
    kpis, standingsBody,
  ]);
  view.appendChild(card);

  const outlookBody = el("div");
  view.appendChild(el("div", { class: "card" }, [
    el("div", { class: "sec" }, "Standings outlook"),
    el("p", { class: "muted small" }, "Where the table is likely to end up: each team's remaining schedule, how hard it is, and a projected finish. Click a team for its schedule; click a completed game for what happened."),
    outlookBody,
  ]));

  // Playoffs. The card is absent, not empty, for a season with no tree posted -- the league books
  // the ice midway through, so for the first half of a season there is genuinely nothing to show,
  // and an empty "Playoffs" card every October would read as missing data.
  const playoffCard = el("div", { class: "card", hidden: true }, [
    el("div", { class: "sec", id: "ov-playoff-title" }, "Playoffs"),
    el("p", { class: "muted small", id: "ov-playoff-note" }),
    el("div", { id: "ov-playoff-body" }),
  ]);
  view.appendChild(playoffCard);

  // Trends + pace share one card: the same grains, and the division's cumulative goal diff sits
  // beside ours so "are we on pace" is one look.
  await renderTrendsCard(view);
  const trendsCard = view.lastElementChild;
  const paceBody = el("div", { style: "margin-top:0.6rem" });
  trendsCard.appendChild(paceBody);

  const notableBody = el("div");
  view.appendChild(el("div", { class: "card" }, [
    el("div", { class: "sec" }, "Notable right now"),
    el("p", { class: "muted small" }, "One list, ours and theirs: streaks, leaders, who's rising, and who's carrying the tagged +/−. Everything is computed from the scoresheets."),
    notableBody,
  ]));


  function draw() {
    const st = standings[seasonId];
    const rank = st.rows.findIndex((r) => r.is_us) + 1;
    const mine = st.rows.find((r) => r.is_us) || {};
    document.getElementById("ov-title").replaceChildren(`${st.season_label} · ${st.level_label || "Division"}`);
    kpis.replaceChildren(
      kpiCard("This season", mine.gp ? `${mine.w}-${mine.l}-${mine.otl || 0}` : "—"),
      kpiCard("Place", mine.gp ? `${ordinal(rank)} of ${st.rows.length}` : `${st.rows.length} teams`),
      kpiCard("All-time", `${o.w}-${o.l}-${o.otl || 0}`),
      kpiCard("Goal diff", o.gf - o.ga >= 0 ? `+${o.gf - o.ga}` : String(o.gf - o.ga), form.goal_diff),
      kpiCard("Form", streak.result ? `${streak.length}${streak.result}` : "—", form.points_pace),
    );
    standingsBody.replaceChildren(standingsCard(standings, seasonId) || el("p", { class: "empty-state" }, "No standings for this season."));

    const po = playoffs[seasonId];
    playoffCard.hidden = !po;
    if (po) {
      document.getElementById("ov-playoff-title").replaceChildren(...[
        po.title,
        el("span", { class: "lowdown-scope" },
          po.complete ? `Final · ${po.games_played} games`
            : `${po.games_played} of ${po.games_total} played`),
      ]);
      document.getElementById("ov-playoff-note").replaceChildren(po.projected_seeding
        ? "The league posts the bracket -- dates, rinks and game numbers -- before the seeding is settled. Dotted names are this page filling the blanks from the table above, and are replaced the moment the league names them."
        : "The league's own bracket for this season.");
      document.getElementById("ov-playoff-body").replaceChildren(bracket(po));
    }

    outlookBody.replaceChildren(el("p", { class: "muted small" }, "Loading…"));
    const week = (lowdown.week || {})[seasonId];
    // The window label rides in the title row, the way the league card carries its scope, so the
    // card leads with the headline itself rather than a line of preamble.
    weekTitle.replaceChildren(...[
      `The week in ${st.level_label || "the division"}`,
      week ? el("span", { class: "lowdown-scope" }, lowdownWeekHeading(week)) : null,
    ].filter(Boolean));
    weekBody.replaceChildren(el("p", { class: "muted small" }, "Loading…"));
    ensureDivisionRecaps(seasonId).then((recaps) => {
      // The strip is only meaningful for a season still being played; an archived season has no
      // "next up", and divisionUpcoming returns [] there, so the node is simply absent.
      const strip = divisionUpcomingStrip(outlook[seasonId], todayIso());
      outlookBody.replaceChildren(...[strip, outlookTable(outlook[seasonId], recaps)].filter(Boolean));
      weekBody.replaceChildren(...lowdownWeekBody(week, recaps));
    });

    const teams = (teamPace[seasonId] || []).filter((t) => t.games.length);
    if (teams.length) {
      const paceRows = teams.map((t) => ({ name: t.name, is_us: t.is_us, diff: t.games[t.games.length - 1].cume_diff })).sort((a, b) => b.diff - a.diff);
      paceBody.replaceChildren(el("div", { class: "sec", style: "margin-top:0.4rem" }, "Cumulative goal differential, whole division"), divergingBarChart(paceRows, "diff", "name"));
    } else paceBody.replaceChildren();

    // Notable: the insight feed + our risers + tagged +/- leaders, de-duplicated by headline.
    const items = [];
    for (const i of (insights[seasonId] || {}).insights || []) items.push({ icon: INSIGHT_ICON[i.kind] || "•", head: i.headline, detail: i.detail });
    const lb = ourLb.by_season[seasonId] || [];
    // Ask the engine, don't re-derive. This used to filter on `games_played >= 3 && value > 0.3`,
    // a third definition of "rising" alongside the badge's and the builder's -- so 44 players were
    // announced here as rising while the badge on their own row read steady, because 0.3 is below
    // most players' own bar. The direction already encodes the window, the sample minimum and the
    // per-player threshold; anything else here will drift away from it again.
    for (const r of [...lb].filter((r) => r.momentum.direction === "hot").sort((a, b) => b.momentum.value - a.momentum.value).slice(0, 3))
      items.push({ icon: "📈", head: `${r.name} is rising`, detail: `+${r.momentum.value.toFixed(2)}/gm vs their own ${r.momentum.threshold?.toFixed(2) ?? "0.50"} bar · ${r.points} pts in ${r.games_played} GP`, pid: r.player_id });
    for (const r of [...lb].filter((r) => r.plus_minus_tagged != null && r.plus_minus_tagged > 0).sort((a, b) => b.plus_minus_tagged - a.plus_minus_tagged).slice(0, 2))
      items.push({ icon: "🛡️", head: `${r.name} is +${r.plus_minus_tagged} in tagged goals`, detail: "Best on the team where someone has tagged the film.", pid: r.player_id });
    const seen = new Set();
    notableBody.replaceChildren(...items.filter((i) => !seen.has(i.head) && seen.add(i.head))
      .map((i) => insightRow(i, "overview")));
    if (!items.length) notableBody.replaceChildren(el("p", { class: "empty-state" }, "Nothing yet — not enough games this season."));
    syncHash("overview");
  }
  seasonSel.addEventListener("change", () => { seasonId = seasonSel.value; draw(); });
  state.routes.overview = {
    params: () => ({ season: seasonId === seasonIds[0] ? "" : seasonId }),
    apply: (p) => { if (p.season && standings[p.season]) { seasonId = p.season; seasonSel.value = seasonId; } draw(); },
  };
  draw();
}


// Standings outlook: current vs projected finish, strength of schedule, and each team's
// schedule on click (results so far, win probability for what's left).
function pct(x) { return x == null ? "—" : `.${String(Math.round(x * 1000)).padStart(3, "0")}`; }
// The viewer's own calendar day, as YYYY-MM-DD. Deliberately local rather than UTC: a 10:45 PM
// Eastern game is still "tonight" to someone reading this in Florida, and toISOString() would have
// already rolled it over to tomorrow.
function todayIso() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ----------------------------------------------------------------------
// Division upcoming strip
// ----------------------------------------------------------------------
// The outlook table below answers "where will the table end up", but seeing what the division
// actually plays next meant expanding every team one at a time. This flattens it: one deduped,
// chronological list of in-division games, each with both teams' current place so a glance tells
// you which results move the table.
//
// Window, not a count. The division plays about once a team per week, so a fixed "next 8" stretched
// 16 days ahead on a quiet stretch and read as a schedule. A 7-day window with a floor keeps it to
// "what's next" while never going near-empty on a bye week.
//
// Every game appears on BOTH teams' schedules in outlook.json, so dedupe by game_id or each one
// renders twice. `time` only arrived in outlook.json with this change, so treat it as optional --
// the strip must still render against data built before it.
function divisionUpcoming(block, todayIso, days = 7, floor = 4) {
  if (!block || !block.teams || !todayIso) return [];
  const rank = {};
  const usNames = new Set();
  for (const t of block.teams) {
    rank[t.name] = t.current_rank;
    if (t.is_us) usNames.add(t.name);
  }
  const seen = new Map();
  for (const t of block.teams) {
    for (const g of t.games || []) {
      if (!g.in_division || !g.regular || g.final) continue;
      if (!g.iso_date || g.iso_date < todayIso || seen.has(g.game_id)) continue;
      const home = g.home ? t.name : g.opponent;
      const away = g.home ? g.opponent : t.name;
      seen.set(g.game_id, {
        game_id: g.game_id, iso_date: g.iso_date, date: g.date, time: g.time || null,
        rink: g.rink || null, home, away,
        home_rank: rank[home] == null ? null : rank[home],
        away_rank: rank[away] == null ? null : rank[away],
        is_us: usNames.has(home) || usNames.has(away),
      });
    }
  }
  // Within a day, order by puck drop: three games on one night sorted by game_id put a 10:45 PM
  // game ahead of a 6:15 PM one. Games with no time sort last, then by id for a stable order.
  const mins = (t) => {
    const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec((t || "").trim());
    if (!m) return Infinity;
    const h = Number(m[1]) % 12 + (/pm/i.test(m[3]) ? 12 : 0);
    return h * 60 + Number(m[2]);
  };
  const rows = [...seen.values()].sort((a, b) =>
    a.iso_date !== b.iso_date ? (a.iso_date < b.iso_date ? -1 : 1)
      : mins(a.time) !== mins(b.time) ? mins(a.time) - mins(b.time)
      : a.game_id - b.game_id);
  const [y, m, d] = todayIso.split("-").map(Number);
  const cutoffIso = new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
  const inWindow = rows.filter((r) => r.iso_date <= cutoffIso);
  return inWindow.length >= floor ? inWindow : rows.slice(0, floor);
}

// ----------------------------------------------------------------------

function divisionUpcomingStrip(block, todayIso) {
  const rows = divisionUpcoming(block, todayIso);
  if (!rows.length) return null;
  const side = (name, r) => [
    el("span", { class: r == null ? "" : "du-team" }, name),
    r == null ? null : el("span", { class: "muted small" }, ` (${ordinal(r)})`),
  ];
  const card = (g) => el("div", {
    class: `rcard${g.is_us ? " rcard-us" : ""}`,
    "data-tip": g.rink ? `${g.rink}${g.time ? ` · ${g.time}` : ""}` : null,
  }, [
    el("div", { class: "muted small" }, [g.date, g.time].filter(Boolean).join(" · ")),
    el("div", { class: "du-match" }, [...side(g.away, g.away_rank), el("span", { class: "muted" }, " at "), ...side(g.home, g.home_rank)]),
  ]);
  return el("div", { style: "margin-top:0.2rem" }, [
    el("div", { class: "sec" }, "Around the division — next up"),
    el("p", { class: "muted small" },
      "Every in-division game in the next week, with each team's current place, so you can see which results move the table. Ours is edged in red."),
    el("div", { class: "rstrip" }, rows.map(card)),
  ]);
}

// ----------------------------------------------------------------------
// Playoff bracket
// ----------------------------------------------------------------------
// One column per round, straight off the league's own tree page (see lib/playoff_tree.py). The
// bracket is NOT drawn with connector lines on purpose: this league's trees are not clean ladders
// -- the top seeds get byes, a consolation game is scheduled alongside and feeds nothing, and the
// field has been seven teams some seasons and eight others -- so a slot says in words where its
// team comes from, which holds for any shape and still reads on a phone.
function bracketTeam(t) {
  const lost = t.score != null && !t.winner;
  const cls = ["bracket-team", t.winner ? "won" : "", lost ? "lost" : "", t.projected ? "projected" : ""].filter(Boolean).join(" ");
  const who = t.name
    ? el("span", { class: "who" }, [t.name, t.is_us ? " " : null, t.is_us ? el("span", { class: "muted small" }, "· us") : null].filter(Boolean))
    : el("span", { class: "who awaiting" }, t.awaiting || "To be decided");
  return el("div", { class: cls, ...(t.projected ? { "data-tip": "Projected from the current standings, not yet announced by the league." } : {}) }, [
    el("span", { class: "seed" }, t.seed ? `#${t.seed}` : ""),
    who,
    el("span", { class: "score" }, t.score == null ? "" : String(t.score)),
  ]);
}

function bracketGame(g) {
  const cls = ["bracket-game", g.involves_us ? "is-us" : "", g.is_consolation ? "is-cons" : ""].filter(Boolean).join(" ");
  return el("div", { class: cls }, [
    ...g.teams.map(bracketTeam),
    el("div", { class: "bracket-when" }, [
      g.is_consolation ? el("span", {}, "Consolation · ") : null,
      g.when || g.label || "",
    ].filter(Boolean)),
  ]);
}

function bracket(po) {
  const wrap = el("div");
  if (po.champion) {
    wrap.appendChild(el("div", { class: "bracket-champ" }, [
      el("strong", {}, `${po.champion} won ${po.season_label}`),
      el("span", { class: "muted small" }, po.we_won ? "That is us." : "We did not."),
    ]));
  }
  const cols = el("div", { class: "bracket" });
  // Round indexes start at 1 (column 0 of the tree page is the seed list), and a season can skip a
  // round label, so group by the round_index the parser recorded rather than by position.
  const byRound = new Map();
  for (const g of po.games) {
    if (!byRound.has(g.round_index)) byRound.set(g.round_index, []);
    byRound.get(g.round_index).push(g);
  }
  for (const ri of [...byRound.keys()].sort((a, b) => a - b)) {
    const games = byRound.get(ri);
    cols.appendChild(el("div", { class: "bracket-round" }, [
      el("div", { class: "label" }, games[0].round || `Round ${ri}`),
      ...games.map(bracketGame),
    ]));
  }
  wrap.appendChild(cols);
  if (po.byes.length) {
    wrap.appendChild(el("p", { class: "muted small", style: "margin:0.5rem 0 0" },
      `Bye to ${po.byes.length === 1 ? "seed" : "seeds"} ${po.byes.map((b) => `#${b}`).join(" and ")}.`));
  }
  return wrap;
}


function outlookTable(o, recaps) {
  if (!o || !o.teams.length) return el("p", { class: "empty-state" }, "No schedule for this season yet.");
  const table = el("table", { class: "outlook" }, [el("thead", {}, el("tr", {}, [
    el("th", {}, "Proj"), el("th", {}, "Team"), el("th", {}, "Now"), el("th", {}, "GP"), el("th", {}, "PTS"), el("th", {}, "Left"),
    el("th", { "data-tip": "Average rating of the division opponents played so far (.500 = an average team). Higher = tougher." }, "SoS so far"),
    el("th", { "data-tip": "Average rating of the division opponents still to play. Higher = tougher road." }, "SoS left"),
    el("th", { "data-tip": "Points% shrunk toward last season's (or .500), nudged by goal differential." }, "Rating"),
    el("th", { "data-tip": "Current points + 2 × win probability for every remaining division game." }, "Proj PTS"),
  ]))]);
  const tb = el("tbody");
  for (const t of o.teams) {
    const move = t.current_rank - t.projected_rank;
    const detail = el("tr", { style: "display:none" }, el("td", { colspan: "10" }, teamScheduleTable(t, recaps)));
    tb.appendChild(el("tr", { class: `row-clickable${t.is_us ? " row-us" : ""}`, onclick: () => { detail.style.display = detail.style.display === "none" ? "" : "none"; } }, [
      el("td", {}, [String(t.projected_rank), move ? el("span", { class: move > 0 ? "up small" : "dn small", style: `color:var(${move > 0 ? "--gn" : "--rd"});margin-left:0.25rem` }, move > 0 ? `▲${move}` : `▼${-move}`) : null]),
      el("td", {}, [t.name, " ", el("span", { class: "muted small" }, t.prior_source === "last season" ? "" : "· new")]),
      el("td", {}, String(t.current_rank)), el("td", {}, String(t.gp)), el("td", {}, String(t.pts)), el("td", {}, String(t.remaining)),
      el("td", {}, pct(t.sos_played)), el("td", {}, pct(t.sos_remaining)), el("td", {}, pct(t.rating)),
      el("td", {}, strong(t.projected_pts.toFixed(1))),
    ]));
    tb.appendChild(detail);
  }
  table.appendChild(tb);
  return el("div", {}, [el("div", { class: "table-scroll" }, table), el("p", { class: "muted small", style: "margin:0.4rem 0 0" }, o.method)]);
}

// Recaps for every division game (data/division_recaps/<season>.json), loaded per season on demand.
async function ensureDivisionRecaps(seasonId) {
  state.divisionRecaps = state.divisionRecaps || {};
  if (!state.divisionRecaps[seasonId]) {
    try { state.divisionRecaps[seasonId] = await loadJSON(`division_recaps/${seasonId}.json`); } catch { state.divisionRecaps[seasonId] = {}; }
  }
  return state.divisionRecaps[seasonId];
}

function divisionRecapBlock(r) {
  return el("div", { class: "recap recap-mini" }, [
    el("div", { class: "recap-head" }, r.headline),
    ...r.paragraphs.map((t) => el("p", {}, t)),
    r.video ? el("a", { class: "small", href: r.video, target: "_blank", rel: "noopener" }, "🎬 Watch") : null,
  ]);
}

function teamScheduleTable(t, recaps) {
  // A completed game's row opens its recap (from the division recap file) underneath.
  const rows = [];
  for (const g of t.games) {
    const r = recaps && recaps[String(g.game_id)];
    const detail = r ? el("tr", { style: "display:none" }, el("td", { colspan: "3" }, divisionRecapBlock(r))) : null;
    rows.push(el("tr", { class: g.final ? (r ? "row-clickable" : "") : "muted", onclick: detail ? (e) => { e.stopPropagation(); detail.style.display = detail.style.display === "none" ? "" : "none"; } : null }, [
      el("td", {}, g.date),
      el("td", {}, [g.home ? "" : "@ ", g.opponent, g.in_division ? "" : el("span", { class: "muted small" }, " (non-division)")]),
      el("td", {}, g.final ? [pillFor(g.gf, g.ga, g.decided_in), ` ${g.gf}-${g.ga}`, r ? el("span", { class: "muted small" }, " · recap") : null] : g.win_prob != null ? `${Math.round(g.win_prob * 100)}% to win` : "—"),
    ]));
    if (detail) rows.push(detail);
  }
  return el("div", { class: "table-scroll", style: "padding:0.3rem 0 0.5rem" }, el("table", {}, [
    el("thead", {}, el("tr", {}, ["Date", "Opponent", "Result / outlook"].map((h) => el("th", {}, h)))), el("tbody", {}, rows)]));
}

function ordinal(n) { const s = ["th", "st", "nd", "rd"], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); }

// ---------------------------------------------------------------------------
// Leaderboards (Our Team / Whole Division toggle)
// ---------------------------------------------------------------------------

function playerNameCell(r, fromView) {
  const cls = r.team && isUs(r.team) ? "is-us" : "";
  if (state.spotlightIds && state.spotlightIds.has(r.player_id)) {
    return el("a", { href: "#", class: `plink ${cls}`, "data-tip": "Open Player Spotlight",
      onclick: (e) => { e.preventDefault(); e.stopPropagation(); goSpotlight(r.player_id, fromView); } }, r.name);
  }
  return el("span", { class: cls }, r.name);
}

function leaderboardColumns(showTeam) {
  const cols = [
    { label: "Player", key: "name", render: (r) => playerNameCell(r, "players") },
    // Sorts F before D before unknown, so sorting by this column groups the lines rather than
    // scattering them: the point of keying a position is being able to read the D together.
    {
      label: "Pos", key: "_pos", tip: TIPS.Position,
      // Highest-first is this table's first click, so F must be the biggest value: a first click
      // on "Pos" should open with the forwards, not with everyone who has no position yet.
      sortValue: (r) => ({ F: 2, D: 1 }[r.position] ?? 0),
      render: (r) => positionChip(r.position) || el("span", { class: "muted", "data-tip": TIPS.Position }, "\u2014"),
    },
  ];
  if (showTeam) cols.push({ label: "Team", key: "team", render: (r) => r.team || "" });
  cols.push(
    { label: "GP", key: "games_played", tip: TIPS.GP, render: (r) => String(r.games_played) },
    { label: "G", key: "goals", tip: TIPS.G, render: (r) => String(r.goals) },
    { label: "A1", key: "primary_assists", tip: TIPS.A1, render: (r) => String(r.primary_assists) },
    { label: "A2", key: "secondary_assists", tip: TIPS.A2, render: (r) => String(r.secondary_assists) },
    { label: "A", key: "assists", tip: TIPS.A, render: (r) => String(r.assists) },
    { label: "PTS", key: "points", tip: TIPS.PTS, render: (r) => String(r.points) },
    { label: "P/GP", key: "points_per_game", tip: TIPS["P/GP"], render: (r) => String(r.points_per_game) },
    { label: "Hat", key: "hat_tricks", tip: TIPS.Hat, render: (r) => String(r.hat_tricks) },
    { label: "PIM", key: "pims", tip: TIPS.PIM, render: (r) => String(r.pims) },
    {
      label: "+/−", key: "_pm", tip: TIPS["+/-"], sortValue: (r) => (r.plus_minus_tagged ? r.plus_minus_tagged.plus_minus : null),
      render: (r) => r.plus_minus_tagged
        ? el("span", { class: r.plus_minus_tagged.plus_minus > 0 ? "pct-hi" : r.plus_minus_tagged.plus_minus < 0 ? "pct-lo" : "", "data-tip": `${r.plus_minus_tagged.plus} for / ${r.plus_minus_tagged.minus} against over ${r.plus_minus_tagged.goals_tagged} tagged goals` },
            `${r.plus_minus_tagged.plus_minus > 0 ? "+" : ""}${r.plus_minus_tagged.plus_minus}`)
        : el("span", { class: "muted" }, "—"),
    },
    {
      label: "Momentum", key: "_momentum", tip: TIPS.Momentum,
      sortValue: (r) => r.momentum.value,
      render: (r) => el("span", {}, [sparkSpan(r.spark_svg), " ", momentumBadge(r.momentum, { compact: true })]),
    }
  );
  return cols;
}

// ---------------------------------------------------------------------------
// Games (with box score viewer + correction form)
// ---------------------------------------------------------------------------

function pillFor(us, them, decidedIn) {
  // decidedIn: "OT" / "SO" from the schedule's score marker -- an OT loss is still an L in the
  // standings, but it's a point and worth seeing at a glance.
  const suffix = decidedIn ? ` (${decidedIn})` : "";
  if (us > them) return el("span", { class: "pill win", "data-tip": decidedIn ? `Won in ${decidedIn === "SO" ? "a shootout" : "overtime"}` : null }, `W${suffix}`);
  if (us < them) return el("span", { class: decidedIn ? "pill tie" : "pill loss", "data-tip": decidedIn ? `Lost in ${decidedIn === "SO" ? "a shootout" : "overtime"} — a point in the standings` : null }, `L${suffix}`);
  return el("span", { class: "pill tie" }, "T");
}

// Options for "who it should be" on a goal: everyone on the scoring side's sheet, valued the way
// an on-ice tag values a skater -- the jersey number when it names one player, the name when two
// of them wear it (or when they're a sub added without one).
function correctionRosterOptions(box, goal) {
  const teamName = goal.team === "home" ? box.home_name : box.away_name;
  const shared = sharedNumbers(box, teamName);
  const roster = (box.rosters[teamName] || [])
    .slice()
    .sort((a, b) => (a.number == null) - (b.number == null) || (a.number ?? 0) - (b.number ?? 0) || a.name.localeCompare(b.name));
  return roster.map((p) => {
    const token = rosterSkaterToken(p, shared);
    const worn = p.number != null ? p.number : p.wore;
    return el("option", { value: String(token) },
      `${worn != null ? "#" + worn : "#—"} ${p.name}${p.position === "G" ? " (G)" : ""}${typeof token === "string" && worn != null ? " — by name" : ""}`);
  });
}

function buildCorrectionIssueUrl(gameId, goal, box) {
  // Team names rather than home/away: GitHub won't reliably pre-fill a dropdown, and the processor
  // works the side out from "Who scored" vs the two team names.
  const base = `https://github.com/${CONFIG.repo}/issues/new`;
  const scorer = goal.team === "home" ? box.home_name : box.away_name;
  const params = new URLSearchParams({
    template: "stat-correction.yml",
    title: `Stat correction: game ${gameId} — ${scorer} goal, P${goal.period} ${goal.time}`,
    game_id: String(gameId), scoring_team_name: scorer, home_team_name: box.home_name, away_team_name: box.away_name,
    period: goal.period, time: goal.time,
  });
  return `${base}?${params.toString()}`;
}

// Film deep links: data/film_sync.json maps each scoresheet goal to a video timestamp (found by
// watching the scoreboard's score change on the game film -- see scripts/film_sync.py). Loaded
// once, shared by the box score and every Spotlight game log.
async function ensureFilmSync() {
  if (state.filmSync) return state.filmSync;
  try { state.filmSync = await loadJSON("film_sync.json"); } catch { state.filmSync = {}; }
  return state.filmSync;
}

function youtubeAt(url, seconds) {
  const u = new URL(url);
  u.searchParams.set("t", `${Math.max(0, Math.round(seconds))}s`);
  return u.toString();
}

function filmLinkForGoal(gameId, goal) {
  const sync = state.filmSync && state.filmSync[String(gameId)];
  if (!sync) return null;
  const match = sync.goals.find((g) => g.team === goal.team && g.period === goal.period && g.time === goal.time);
  if (!match || match.video_t == null) return null;
  const mm = Math.floor(match.video_t / 60), ss = String(match.video_t % 60).padStart(2, "0");
  const approx = match.method === "estimate";
  const tip = match.method === "manual" ? "Hand-anchored timestamp"
    : approx ? "Approximate — no scoreboard sync for this game yet, so this is a linear guess. Scrub forward a few minutes; when you find it, use “Tag on-ice” to pin the exact second."
    : `Found from the scoreboard changing on film (between ${Math.round(match.bracket[0])}s and ${Math.round(match.bracket[1])}s) — link starts a little early.`;
  return el("a", { class: `film-link${approx ? " film-approx" : ""}`, href: youtubeAt(sync.url, match.video_t), target: "_blank", rel: "noopener", "data-tip": tip, onclick: (e) => e.stopPropagation() }, `${approx ? "~" : ""}▶ ${mm}:${ss}`);
}

// The penalty twin of filmLinkForGoal. film_sync.py has always written a `penalties` array next to
// `goals` -- hand-keyed only, since the score does not move on a penalty and there is nothing on the
// board to detect one by -- but nothing here ever read it, so those links existed only in the
// YouTube description. Matched on (team, period, off-ice time), the same identity the anchor file
// uses, and already backed off by LEAD_IN_S so the link opens on the infraction rather than on the
// player sitting in the box.
function filmLinkForPenalty(gameId, side, pen) {
  const sync = state.filmSync && state.filmSync[String(gameId)];
  if (!sync || !sync.penalties) return null;
  const match = sync.penalties.find((x) =>
    x.team === side && String(x.period) === String(pen.period) && x.time === pen.off_ice);
  if (!match || match.video_t == null) return null;
  const mm = Math.floor(match.video_t / 60), ss = String(match.video_t % 60).padStart(2, "0");
  return el("a", { class: "film-link", href: youtubeAt(sync.url, match.video_t), target: "_blank",
    rel: "noopener", "data-tip": "Hand-anchored timestamp — opens just before the infraction",
    onclick: (e) => e.stopPropagation() }, `▶ ${mm}:${ss}`);
}

// One tiny ▶ per goal, right next to the score, ours or theirs -- click to watch that goal.
function goalLinks(g, ours) {
  const sync = state.filmSync && state.filmSync[String(g.game_id)];
  if (!sync) return null;
  const side = (g.is_home === ours) ? "home" : "away";
  const links = sync.goals.filter((x) => x.team === side && x.video_t != null).map((x) =>
    el("a", { class: `goal-dot ${ours ? "ours" : "theirs"}${x.method === "estimate" ? " approx" : ""}`, href: youtubeAt(sync.url, x.video_t), target: "_blank", rel: "noopener",
      "data-tip": `P${x.period} ${x.time}${x.scorer_number != null ? " · " + (typeof x.scorer_number === "string" ? x.scorer_number : "#" + x.scorer_number) : ""} — ${x.method === "estimate" ? "approximate spot on film (scrub nearby)" : "watch this goal"}`, onclick: (e) => e.stopPropagation() }, "▶"));
  return links.length ? el("span", { class: "goal-dots" }, links) : null;
}

function filmLinkForGame(gameId) {
  const sync = state.filmSync && state.filmSync[String(gameId)];
  if (!sync) return null;
  return el("a", { class: "film-link", href: sync.url, target: "_blank", rel: "noopener", "data-tip": `${sync.matched}/${sync.total} goals linked on film`, onclick: (e) => e.stopPropagation() }, "🎬");
}

// "13:33" -> 813, "1:02:15" -> 3735, "813" -> 813. null if it doesn't parse.
function parseVideoTime(text) {
  const t = String(text || "").trim();
  if (!t) return null;
  if (/^\d+$/.test(t)) return Number(t);
  const parts = t.split(":").map((x) => x.trim());
  if (parts.length < 2 || parts.length > 3 || parts.some((x) => !/^\d{1,2}$/.test(x))) return null;
  return parts.reduce((acc, x) => acc * 60 + Number(x), 0);
}

// A scoresheet identifies skaters by jersey number, but a sheet can leave a number blank or list
// two players with the same one. Those players are tagged and displayed by roster name instead:
// an on-ice token is a number (int) when it's unique on that roster, otherwise the name (string).
function rosterSkaterToken(p, shared) {
  return p.number == null || shared.has(p.number) ? p.name : p.number;
}
function sharedNumbers(box, teamName) {
  return new Set(Object.keys((box.shared_numbers || {})[teamName] || {}).map(Number));
}
function onIceTokenLabel(token) {
  return typeof token === "number" ? `#${token}` : token;
}
// number -> display name for a goal line; a shared number names both candidates rather than
// silently picking one.
function rosterNameLookup(box, teamName) {
  const shared = (box.shared_numbers || {})[teamName] || {};
  const out = {};
  for (const p of box.rosters[teamName] || []) {
    if (p.number == null) continue;
    out[p.number] = shared[p.number] ? `${shared[p.number].join(" or ")} (both #${p.number})` : p.name;
  }
  return out;
}

function buildOnIceIssueUrl(gameId, goal, box, sides, videoT) {
  const scorer = goal.team === "home" ? box.home_name : box.away_name;
  const params = new URLSearchParams({
    template: "on-ice-tag.yml", title: `On-ice tag: game ${gameId} — ${scorer} goal, P${goal.period} ${goal.time}`,
    game_id: String(gameId), scoring_team_name: scorer, period: goal.period, time: goal.time,
    home_team_name: box.home_name, away_team_name: box.away_name,
  });
  if (sides.home) params.set("on_ice_home", sides.home.join(", "));
  if (sides.away) params.set("on_ice_away", sides.away.join(", "));
  if (videoT != null && videoT !== "") params.set("video_t", String(videoT));
  return `https://github.com/${CONFIG.repo}/issues/new?${params.toString()}`;
}

// A scoresheet that left a sub off entirely can't be fixed with a field correction -- there is no
// entry to correct -- so it gets its own issue form, which writes a `roster_add`. Until that lands
// the player isn't in the grid below and literally cannot be tagged.
function buildRosterAddIssueUrl(gameId, box, teamName) {
  const params = new URLSearchParams({
    template: "roster-add.yml", title: `Missing skater: game ${gameId} — ${teamName}`,
    game_id: String(gameId), team_name: teamName,
    home_team_name: box.home_name, away_team_name: box.away_name,
  });
  return `https://github.com/${CONFIG.repo}/issues/new?${params.toString()}`;
}

function onIceForm(gameId, goal, box, existing) {
  // Both benches side by side, one submit. Tagging the opponent too is what gives THEM a +/- in
  // our games (their "vs us" line). Team names only -- nobody thinks in home/away at the rink.
  const ourSide = isUs(box.home_name) ? "home" : isUs(box.away_name) ? "away" : null;
  const wrap = el("div", { class: "correction-form onice-form" });
  const videoIn = el("input", { type: "text", placeholder: "e.g. 13:33", style: "width:8rem", inputmode: "numeric" });
  const videoEcho = el("span", { class: "muted small" });
  videoIn.addEventListener("input", () => {
    const secs = parseVideoTime(videoIn.value);
    videoEcho.textContent = videoIn.value.trim() ? (secs == null ? "  ← use mm:ss" : `  = ${secs}s`) : "";
  });
  const cols = {}, counts = {};
  for (const side of ["home", "away"]) {
    const teamName = side === "home" ? box.home_name : box.away_name;
    const shared = sharedNumbers(box, teamName);
    // Numbered skaters first, then anyone the sheet left without a number, by name.
    const roster = (box.rosters[teamName] || []).filter((p) => p.position !== "G")
      .sort((a, b) => (a.number == null) - (b.number == null) || (a.number ?? 0) - (b.number ?? 0) || a.name.localeCompare(b.name));
    const pre = new Set(((existing && existing.on_ice && existing.on_ice[side]) || []).map(String));
    counts[side] = el("span", { class: "muted small" }, pre.size ? `${pre.size} selected` : "");
    cols[side] = el("div", { class: "onice-col" }, [
      el("div", { class: "onice-head" }, [
        el("span", { class: side === ourSide ? "is-us" : "" }, [teamName, side === goal.team ? el("span", { class: "muted" }, " · scored") : null]),
        counts[side],
      ]),
      el("div", { class: "onice-grid" }, roster.map((p) => {
        const token = rosterSkaterToken(p, shared);
        return el("label", { class: "onice-player", "data-tip": typeof token === "string" ? (p.wore != null ? `#${p.wore} is worn by someone else on this sheet too — tagged by name, so both of them still count` : p.number == null ? "No number on the sheet — tagged by name" : `#${p.number} is shared on this sheet — tagged by name`) : null }, [
          el("input", { type: "checkbox", value: String(token), checked: pre.has(String(token)) ? "" : null }),
          el("span", { class: "num" }, p.number != null ? `#${p.number}` : p.wore != null ? `#${p.wore}` : "#—"), " ", p.name,
        ]);
      })),
      el("a", { class: "onice-missing", href: buildRosterAddIssueUrl(gameId, box, teamName), target: "_blank", rel: "noopener",
        "data-tip": "Someone dressed and played but isn't here? The scoresheet left them off — add them and they'll be pickable (and get the game) everywhere." },
        "+ Someone missing?"),
    ]);
  }
  const msg = el("span", { class: "muted small" });
  const picked = (side) => [...cols[side].querySelectorAll("input[type=checkbox]:checked")].map((c) => (/^\d+$/.test(c.value) ? Number(c.value) : c.value));
  wrap.addEventListener("change", () => {
    for (const side of ["home", "away"]) { const n = picked(side).length; counts[side].textContent = n ? `${n} selected` : ""; }
  });
  const submit = el("button", { onclick: () => {
    const sides = {};
    for (const side of ["home", "away"]) {
      const nums = picked(side);
      if (nums.length) {
        if (nums.length < 3 || nums.length > 6) { msg.textContent = `${side === "home" ? box.home_name : box.away_name}: pick 3-6 skaters (or none).`; return; }
        sides[side] = nums;
      }
    }
    if (!Object.keys(sides).length) { msg.textContent = "Pick the skaters on the ice for at least one team."; return; }
    const secs = parseVideoTime(videoIn.value);
    if (videoIn.value.trim() && secs == null) { msg.textContent = "Video time should look like 13:33."; return; }
    window.open(buildOnIceIssueUrl(gameId, goal, box, sides, secs), "_blank");
  } }, "Open GitHub issue to submit");
  wrap.append(
    el("label", {}, "Skaters on the ice when it went in — both benches if you can, ours at minimum"),
    el("div", { class: "onice-cols" }, ourSide === "away" ? [cols.away, cols.home] : [cols.home, cols.away]),
    el("label", {}, "▶ link landed on the wrong moment? Time in the video where it went in (optional)"), el("div", {}, [videoIn, videoEcho]),
    el("div", { style: "margin-top:0.4rem" }, [submit, " ", msg]),
  );
  return wrap;
}

function onIceSummary(goal, box, existing) {
  if (!existing || !existing.on_ice) return null;
  const parts = [];
  for (const [side, nums] of Object.entries(existing.on_ice)) {
    const teamName = side === "home" ? box.home_name : box.away_name;
    const sign = side === goal.team ? "+" : "−";
    const list = nums.map(onIceTokenLabel).join(" ");
    parts.push(el("span", { class: `onice-tag ${side === goal.team ? "plus" : "minus"}`, "data-tip": `${teamName}: ${list} — each gets a ${sign}1 (unless it was a PP goal)` },
      `${sign} ${teamName}: ${list}`));
  }
  return el("div", { class: "onice-summary" }, parts);
}

// A scorer/assist field holds the jersey number the scorekeeper wrote, or -- when a correction had
// to name the player because two of them wore that number -- the name itself. Mirrors
// credited_name() in build_site_data.py.
function creditedName(value, rosterByNumber) {
  if (value == null) return null;
  if (typeof value === "string") return value;
  return rosterByNumber[value] || `#${value}`;
}

function renderGoal(gameId, goal, rosterByNumber, box) {
  const scorer = creditedName(goal.scorer_number, rosterByNumber) || "Unknown";
  const a1 = creditedName(goal.assist1_number, rosterByNumber);
  const a2 = creditedName(goal.assist2_number, rosterByNumber);
  const corrections = goal._corrections || {};

  const badge = (field, label) =>
    corrections[field]
      // The reason is optional, so the tooltip has to read on its own without one -- and `original`
      // is null when the correction added a field the scoresheet left empty, not a jersey number.
      ? el("span", { class: "corrected-badge", title: [corrections[field].original == null ? "Added." : `Was ${corrections[field].original}.`, corrections[field].reason].filter(Boolean).join(" ") }, ` ✎ ${label} corrected`)
      : null;

  const detailLine = el("div", {}, [
    filmLinkForGoal(gameId, goal), filmLinkForGoal(gameId, goal) ? " " : "",
    el("strong", {}, scorer), badge("scorer_number", "scorer"),
    a1 ? "  (assist: " : "", a1, badge("assist1_number", "assist"),
    a2 ? ", " : "", a2, a2 ? badge("assist2_number", "assist") : "",
    a1 ? ")" : "", goal.situation ? ` [${goal.situation}]` : "",
  ]);

  const existingTag = (box && box.on_ice_tags || []).find((t) => t.team === goal.team && t.period === goal.period && t.time === goal.time);
  const tagBtn = el("button", { class: "suggest-fix-link" }, existingTag ? "Edit on-ice tag" : "Tag on-ice");
  const tagForm = box ? onIceForm(gameId, goal, box, existingTag) : null;
  if (tagForm) tagBtn.addEventListener("click", () => tagForm.classList.toggle("open"));

  const formId = `fix-${gameId}-${goal.period}-${goal.time}`.replace(/[^a-zA-Z0-9-]/g, "");
  const toggleBtn = el("button", { class: "suggest-fix-link" }, "Suggest a fix");
  const form = el("div", { class: "correction-form", id: formId }, [
    el("label", {}, "Field to correct"),
    el("select", { id: `${formId}-field` }, [
      el("option", { value: "scorer_number" }, "Scorer"),
      el("option", { value: "assist1_number" }, "Primary assist"),
      el("option", { value: "assist2_number" }, "Secondary assist"),
    ]),
    el("label", {}, "Who it should be"),
    // The scoring side's sheet, not a free number: a number that identifies nobody (or two
    // people) credits nobody, which is the whole failure this picker exists to avoid. The value
    // is an on-ice-style token -- the jersey number when it names one player, the name itself
    // when it doesn't -- and the roster-add link below covers anyone who isn't here.
    el("select", { id: `${formId}-value` }, [
      el("option", { value: "" }, "— pick a player —"),
      ...correctionRosterOptions(box, goal),
    ]),
    el("label", {}, "Reason (optional)"),
    el("textarea", { id: `${formId}-reason`, rows: "2" }),
    el(
      "button",
      {
        onclick: () => {
          const field = document.getElementById(`${formId}-field`).value;
          const value = document.getElementById(`${formId}-value`).value;
          const reason = document.getElementById(`${formId}-reason`).value;
          if (!value) return;
          const original = field === "scorer_number" ? goal.scorer_number : field === "assist1_number" ? goal.assist1_number : goal.assist2_number;
          const url = new URL(buildCorrectionIssueUrl(gameId, goal, box));
          url.searchParams.set("field", field.replace("_number", ""));
          url.searchParams.set("original", original ?? "");
          url.searchParams.set("corrected", value);
          url.searchParams.set("reason", reason);
          window.open(url.toString(), "_blank");
        },
      },
      "Open GitHub issue to submit"
    ),
  ]);
  toggleBtn.addEventListener("click", () => form.classList.toggle("open"));

  return el("div", { class: "box-score-goal" }, [el("div", {}, `P${goal.period}`), el("div", {}, goal.time),
    el("div", {}, [detailLine, onIceSummary(goal, box, existingTag), tagBtn, " ", toggleBtn, tagForm, form])]);
}

// The scoresheet's penalty table, which the box score never showed -- only the PIM total made it
// as far as the games list. One row per penalty: when, who, what, how long. There is no shots-on-
// goal column anywhere in the league's data (the scoresheet has none and the team page's "shots"
// is a season column it barely fills in), so the box score can't carry one.
function penaltyRows(box, side) {
  const teamName = side === "home" ? box.home_name : box.away_name;
  const rosterByNumber = rosterNameLookup(box, teamName);
  const pens = (box.penalties || {})[side] || [];
  if (!pens.length) return [el("p", { class: "empty-state" }, "No penalties.")];
  const order = { 1: 1, 2: 2, 3: 3 };
  // The clock counts down, so later in the period is a SMALLER time -- and "11:02" vs "4:10" has
  // to be compared as a clock, not as text, or the fourth minute sorts ahead of the eleventh.
  const clock = (t) => {
    const str = String(t || "");
    if (!str) return -1;
    if (!str.includes(":")) return Number(str) || 0;
    const [m, sec] = str.split(":");
    return Number(m) * 60 + Number(sec);
  };
  const sorted = pens.slice().sort((a, b) =>
    (order[a.period] || 9) - (order[b.period] || 9) || clock(b.off_ice) - clock(a.off_ice));
  return sorted.map((pen) => el("div", { class: "box-score-pen" }, [
    el("div", {}, `P${pen.period}`),
    el("div", {}, pen.off_ice || ""),
    el("div", {}, [
      el("strong", {}, creditedName(pen.number, rosterByNumber) || "Unknown"),
      ` — ${pen.infraction || "Penalty"}`,
      pen.minutes ? el("span", { class: "muted" }, ` (${pen.minutes})`) : null,
      filmLinkForPenalty(box.game_id, side, pen),
    ]),
  ]));
}

function penaltyTotal(box, side) {
  const pens = (box.penalties || {})[side] || [];
  const pim = pens.reduce((sum, p) => sum + (p.minutes || 0), 0);
  return pens.length ? `${pens.length} for ${pim} PIM` : "none";
}

function recapCard(box) {
  const r = box.recap;
  if (!r) return null;
  const when = new Date(r.generated_at);
  return el("div", { class: "recap" }, [
    el("div", { class: "recap-head" }, r.headline),
    ...r.paragraphs.map((t) => el("p", {}, t)),
    el("div", { class: "muted small" }, [
      "Written from the scoresheet by the nightly build; it rewrites itself after any stat correction or on-ice tag. ",
      r.corrections ? `${r.corrections} corrected goal${r.corrections === 1 ? "" : "s"} (✎) reflected. ` : "",
      `Last written ${when.toLocaleDateString()}. `,
      box.video ? el("a", { href: box.video.url, target: "_blank", rel: "noopener" }, "🎬 Watch the game") : null,
    ]),
  ]);
}

// ---------------------------------------------------------------------------------------------
// Who dressed, and what they did. The box score above answers "how did the goals happen"; this
// answers "who was on the sheet" -- the question you ask when checking whether a sub played, or
// why a regular has no points this week.
//
// Collapsed by default: it is the longest block on the card (up to ~20 rows a side) and the goals
// are what people come for. Built lazily on first open, matching lowdownFold().
// ---------------------------------------------------------------------------------------------

// number -> {g, a, pim} from this sheet alone. A shared number is left out entirely: the sheet
// cannot say which of the two players it was, and crediting either would invent a stat line.
function rosterStatsByNumber(box, side, teamName) {
  const shared = sharedNumbers(box, teamName);
  const stats = {};
  const bump = (num, key, by = 1) => {
    if (num == null || shared.has(num)) return;
    (stats[num] = stats[num] || { g: 0, a: 0, pim: 0 })[key] += by;
  };
  for (const goal of box.goals || []) {
    if (goal.team !== side) continue;
    bump(goal.scorer_number, "g");
    bump(goal.assist1_number, "a");
    bump(goal.assist2_number, "a");
  }
  for (const pen of (box.penalties || {})[side] || []) bump(pen.number, "pim", pen.minutes || 0);
  return stats;
}

function rosterTable(box, side) {
  const teamName = side === "home" ? box.home_name : box.away_name;
  const roster = box.rosters[teamName] || [];
  if (!roster.length) return el("p", { class: "empty-state" }, "No roster on this sheet.");

  const shared = sharedNumbers(box, teamName);
  const stats = rosterStatsByNumber(box, side, teamName);
  // Goalies last, then by points, then by number: the skaters who did something sort to the top,
  // and a goalie's blank G/A line never leads the table.
  const rows = [...roster].sort((a, b) => {
    const ga = a.position === "G", gb = b.position === "G";
    if (ga !== gb) return ga ? 1 : -1;
    const sa = stats[a.number] || {}, sb = stats[b.number] || {};
    const pa = (sa.g || 0) + (sa.a || 0), pb = (sb.g || 0) + (sb.a || 0);
    if (pa !== pb) return pb - pa;
    return (a.number ?? 999) - (b.number ?? 999);
  });

  return el("div", { class: "table-scroll" }, el("table", { class: "roster-table" }, [
    el("thead", {}, el("tr", {}, ["#", "Player", "G", "A", "PIM"].map((h) => el("th", {}, h)))),
    el("tbody", {}, rows.map((p) => {
      const s = stats[p.number] || { g: 0, a: 0, pim: 0 };
      const isShared = p.number != null && shared.has(p.number);
      // "C" on these sheets is the captain and "G" the goalie -- neither is a forward/defense
      // marker, so they are shown as badges and never fed to the position filter.
      const badges = [];
      if (p.position === "C") badges.push(el("span", { class: "r-badge", title: "Captain" }, "C"));
      if (p.position === "G") badges.push(el("span", { class: "r-badge r-g", title: "Goalie" }, "G"));
      const cell = (v) => el("td", { class: "num" }, isShared ? "—" : (v ? String(v) : "·"));
      return el("tr", { class: p.position === "G" ? "r-goalie" : "" }, [
        el("td", { class: "num muted" }, p.number == null ? "—" : String(p.number)),
        el("td", {}, [p.name, ...badges,
          isShared ? el("span", { class: "muted small", title: "Another player wore this number on this sheet, so nothing is credited to either." }, " shared #") : null]),
        cell(s.g), cell(s.a), cell(s.pim),
      ]);
    })),
  ]));
}

function rosterSection(box) {
  const dressed = ["away", "home"].reduce((n, side) =>
    n + ((box.rosters[side === "home" ? box.home_name : box.away_name] || []).length), 0);
  if (!dressed) return null;
  const body = el("div", {});
  const d = el("details", { class: "roster-fold" }, [
    el("summary", {}, [
      el("span", { class: "box-score-section" }, "Rosters"),
      el("span", { class: "lowdown-count" }, String(dressed)),
    ]),
    body,
  ]);
  let built = false;
  d.addEventListener("toggle", () => {
    if (!d.open || built) return;
    built = true;
    body.replaceChildren(el("div", { class: "grid" }, ["away", "home"].map((side) => el("div", {}, [
      el("h3", {}, side === "home" ? box.home_name : box.away_name),
      rosterTable(box, side),
    ]))));
  });
  return d;
}

async function openBoxScore(gameId, container) {
  const [box] = await Promise.all([loadJSON(`games/${gameId}.json`), ensureFilmSync()]);
  container.innerHTML = "";
  const recap = recapCard(box);
  if (recap) container.appendChild(recap);
  const awayRoster = rosterNameLookup(box, box.away_name);
  const homeRoster = rosterNameLookup(box, box.home_name);
  const goalsByTeam = { away: box.goals.filter((g) => g.team === "away"), home: box.goals.filter((g) => g.team === "home") };

  const sharedNotes = Object.entries(box.shared_numbers || {}).flatMap(([team, byNum]) =>
    Object.entries(byNum).map(([n, names]) => `${team}: ${names.join(" and ")} are both #${n}`));
  if (sharedNotes.length) {
    container.appendChild(el("p", { class: "muted small", style: "margin:0 0 0.5rem" },
      `⚠ ${sharedNotes.join("; ")} on this sheet — anything on that number isn't credited to either until a fix says who it was.`));
  }

  if (box.tag_coverage || state.filmSync[String(gameId)]) {
    const cov = box.tag_coverage;
    const sync = state.filmSync[String(gameId)];
    container.appendChild(el("p", { class: "muted small", style: "margin:0 0 0.5rem" }, [
      sync ? `🎬 ${sync.matched}/${sync.total} goals linked on film${sync.goals.some((g) => g.method === "estimate") ? " (approximate — pin exact times with Tag on-ice)" : ""}. ` : "",
      cov ? `${cov.tagged}/${cov.total} goals have on-ice tags (+/−). ` : "No on-ice tags yet — click ▶ on a goal, then “Tag on-ice”. ",
    ]));
  }
  container.appendChild(scoreHeadline(gameId, box));
  container.appendChild(
    el("div", { class: "grid" }, [
      el("div", {}, [
        el("h3", {}, `${box.away_name} (${box.away_final})`),
        ...goalsByTeam.away.map((g) => renderGoal(gameId, g, awayRoster, box)),
        goalsByTeam.away.length ? null : el("p", { class: "empty-state" }, "No goals."),
      ]),
      el("div", {}, [
        el("h3", {}, `${box.home_name} (${box.home_final})`),
        ...goalsByTeam.home.map((g) => renderGoal(gameId, g, homeRoster, box)),
        goalsByTeam.home.length ? null : el("p", { class: "empty-state" }, "No goals."),
      ]),
    ])
  );

  container.appendChild(el("h4", { class: "box-score-section" }, "Penalties"));
  container.appendChild(
    el("div", { class: "grid" }, ["away", "home"].map((side) => el("div", {}, [
      el("h3", {}, `${side === "home" ? box.home_name : box.away_name} (${penaltyTotal(box, side)})`),
      ...penaltyRows(box, side),
    ])))
  );
  const rosters = rosterSection(box);
  if (rosters) container.appendChild(rosters);
}

// The box score headline: each team's crest, its goals, and its shots on goal, over a bar
// showing how the shots split. Shots used to be a muted one-liner under the film note and read as
// a footnote; they are a headline number, so they are set like one.
//
// Shots are not on the scoresheet -- it records goalie SAVES -- so they are derived in
// parse_shots() on the Python side as (other goalie's saves + own goals), and are absent on about
// a third of sheets. The crest, the score and the scoresheet link render either way.
const LOGO_EXT = ["png", "svg", "webp", "jpg"];

function teamSlug(name) {
  return String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

// Initials for the fallback crest: a team nobody has supplied a logo for still gets a mark, so
// the row never collapses to a ragged mix of images and blanks.
function teamInitials(name) {
  const words = String(name || "").split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return words.slice(0, 3).map((w) => w[0]).join("").toUpperCase();
}

// Drop a file into docs/assets/logos/<slug>.<ext> and it appears here. Until then the monogram
// shows. Each extension is tried in turn, so a .svg works without renaming anything.
function teamCrest(name, side) {
  const slug = teamSlug(name);
  const mono = el("span", { class: `sl-crest sl-crest-${side} sl-mono`, title: name }, teamInitials(name));
  if (!slug) return mono;
  const img = el("img", {
    class: `sl-crest sl-crest-${side}`, alt: `${name} logo`, loading: "lazy",
    src: `assets/logos/${slug}.${LOGO_EXT[0]}`,
  });
  let tried = 0;
  img.addEventListener("error", () => {
    tried += 1;
    if (tried < LOGO_EXT.length) { img.src = `assets/logos/${slug}.${LOGO_EXT[tried]}`; return; }
    img.replaceWith(mono);  // no file supplied for this team yet
  });
  return img;
}

function scoreHeadline(gameId, box) {
  const url = `https://stats.panthers.timetoscore.com/oss-scoresheet?game_id=${gameId}&mode=display`;
  const shots = box.shots || {};
  const known = shots.home != null && shots.away != null;
  const total = known ? shots.home + shots.away : 0;
  const won = (side) => box.home_final != null && box.away_final != null &&
    (side === "home" ? box.home_final > box.away_final : box.away_final > box.home_final);

  const row = (side) => {
    const name = side === "home" ? box.home_name : box.away_name;
    const goals = side === "home" ? box.home_final : box.away_final;
    return el("div", { class: `sl-row${won(side) ? " sl-won" : ""}` }, [
      teamCrest(name, side),
      el("div", { class: "sl-name" }, [name, el("span", { class: "sl-side" }, side === "home" ? "home" : "away")]),
      el("div", { class: "sl-shots" }, known
        ? [el("span", { class: "sl-shots-n" }, String(shots[side])), el("span", { class: "sl-shots-l" }, "shots")]
        : [el("span", { class: "sl-shots-l" }, "—")]),
      el("div", { class: "sl-goals" }, goals == null ? "–" : String(goals)),
    ]);
  };

  // Shot share. Identity is carried by the crest and name on each row and by the number written
  // on each segment, never by color alone; the numbers wear text tokens, the bar carries the hue.
  const bar = known && total > 0 ? el("div", { class: "sl-bar", title: `Shots on goal: ${box.away_name} ${shots.away}, ${box.home_name} ${shots.home}` }, [
    el("div", { class: "sl-seg sl-seg-away", style: `width:${(shots.away / total) * 100}%` }, el("span", {}, String(shots.away))),
    el("div", { class: "sl-seg sl-seg-home", style: `width:${(shots.home / total) * 100}%` }, el("span", {}, String(shots.home))),
  ]) : null;

  const note = known
    ? el("span", { class: "sl-note", title: "The scoresheet records goalie saves, not shots. Shots = the other goalie's saves + this team's goals." }, "shots on goal, from goalie saves")
    : el("span", { class: "sl-note" }, "shots on goal weren't tallied on this scoresheet");

  return el("div", { class: "scoreline" }, [
    row("away"), row("home"), bar,
    el("div", { class: "sl-foot" }, [note, el("a", { href: url, target: "_blank", rel: "noopener" }, "View scoresheet ↗")]),
  ]);
}

function gameResultLetter(g) {
  if (!g.is_final || g.home_final == null) return null;
  const us = g.is_home ? g.home_final : g.away_final;
  const them = g.is_home ? g.away_final : g.home_final;
  return us > them ? "W" : us < them ? "L" : "T";
}

function seasonGamesTable(games) {
  // games: one season's rows, chronological. Ends in a totals row summing GF/GA/PIM and W-L-T.
  const totals = { gf: 0, ga: 0, pims: 0, w: 0, l: 0, t: 0 };
  const tbody = el("tbody");

  for (const g of games) {
    const us = g.is_home ? g.home_final : g.away_final;
    const them = g.is_home ? g.away_final : g.home_final;
    const result = gameResultLetter(g);
    if (result) {
      totals.gf += us; totals.ga += them; totals.pims += g.pims || 0;
      totals.w += result === "W" ? 1 : 0; totals.l += result === "L" ? 1 : 0; totals.t += result === "T" ? 1 : 0;
    }

    // pims is only ever set when a box score was actually loaded for this game (build_games skips it
    // otherwise) -- use that, not just is_final, to decide whether there's a box score to expand.
    // A handful of "final" games on the league site have no scoresheet at all (a data-entry gap),
    // and treating those as clickable would 404 silently when openBoxScore fetches a file that
    // was never generated for them.
    const hasBoxScore = g.pims != null;
    const detail = el("div", { class: "card", style: "display:none;" });
    const detailRow = el("tr", {}, el("td", { colspan: "8" }, detail));
    const row = el(
      "tr",
      { class: hasBoxScore ? "row-clickable" : "" },
      [
        el("td", {}, g.date),
        el("td", { class: "muted" }, g.time || ""),
        el("td", {}, [g.is_home ? "" : "@ ", g.opponent]),
        el("td", {}, result ? pillFor(us, them, g.decided_in) : el("span", { style: "color:var(--mu)" }, "—")),
        el("td", {}, result ? [String(us), goalLinks(g, true)] : "—"),
        el("td", {}, result ? [String(them), goalLinks(g, false)] : "—"),
        el("td", {}, g.pims != null ? String(g.pims) : "—"),
        el("td", {}, g.video ? el("a", { href: g.video.url, target: "_blank", rel: "noopener", onclick: (e) => e.stopPropagation() }, "🎬") : ""),
      ]
    );
    if (hasBoxScore) {
      const toggle = async (force) => {
        const showing = detail.style.display !== "none";
        const open = force == null ? !showing : force;
        if (open === showing) return;
        detail.style.display = open ? "block" : "none";
        if (open && !detail.dataset.loaded) {
          await openBoxScore(g.game_id, detail);
          detail.dataset.loaded = "1";
        }
        if (open) state.openGame = g.game_id;
        else if (state.openGame === g.game_id) state.openGame = null;
        syncHash("games");
      };
      row.addEventListener("click", () => toggle());
      state.gameRows = state.gameRows || {};
      state.gameRows[g.game_id] = { row, toggle };
    }
    tbody.appendChild(row);
    tbody.appendChild(detailRow);
  }

  tbody.appendChild(
    el("tr", { style: "font-weight:700;border-top:2px solid var(--bd)" }, [
      el("td", {}, "Total"),
      el("td", {}),
      el("td", {}),
      el("td", {}, `${totals.w}-${totals.l}${totals.t ? "-" + totals.t : ""}`),
      el("td", {}, String(totals.gf)),
      el("td", {}, String(totals.ga)),
      el("td", {}, String(totals.pims)),
      el("td", {}),
    ])
  );

  return el("table", {}, [
    el("thead", {}, el("tr", {}, ["Date", "Time", "Opponent", "Result", "GF", "GA", "PIM", "Film"].map((h) => el("th", {}, h)))),
    tbody,
  ]);
}

async function renderGames() {
  const view = document.getElementById("view-games");
  view.innerHTML = "";
  const panes = { results: el("div"), h2h: el("div"), upcoming: el("div") };
  let pane = "results";
  const seg = el("div", { class: "scope-toggle", id: "games-seg" }, [
    el("button", { class: "active", onclick: () => setPane("results") }, "Results"),
    el("button", { onclick: () => setPane("h2h") }, "Head-to-Head"),
    el("button", { onclick: () => setPane("upcoming") }, "Upcoming"),
  ]);
  view.appendChild(el("div", { class: "card", style: "padding-bottom:0.4rem" }, [
    el("div", { class: "fbar", style: "margin:0" }, [seg, el("span", { class: "muted small" }, "Click a game for its box score; “Suggest a fix” and “Tag on-ice” live there.")]),
  ]));
  for (const p of Object.values(panes)) view.appendChild(p);

  const [index, h2h] = await Promise.all([loadJSON("games_index.json"), loadJSON("head_to_head.json"), ensureFilmSync()]);

  // --- Results: every game by season, newest first, each ending in a Total row.
  const bySeason = new Map();
  for (const g of [...index].sort((a, b) => (a.iso_date < b.iso_date ? -1 : a.iso_date > b.iso_date ? 1 : a.game_id - b.game_id))) {
    if (!bySeason.has(g.season_id)) bySeason.set(g.season_id, []);
    bySeason.get(g.season_id).push(g);
  }
  [...bySeason.keys()].sort((a, b) => b - a).forEach((seasonId, i) => {
    const games = bySeason.get(seasonId);
    panes.results.appendChild(el("details", { class: "card season-games", open: i === 0 ? "" : undefined }, [
      el("summary", { class: "sec" }, `${games[0].season_label} (${games.length} games)`),
      el("div", { class: "table-scroll", style: "margin-top:0.6rem" }, seasonGamesTable(games)),
    ]));
  });

  // --- Head-to-Head: one row per opponent, expandable to the meetings; "Next" bridges to Upcoming.
  const nextVs = {};
  for (const g of index) if (!g.is_final && !nextVs[g.opponent]) nextVs[g.opponent] = g;
  const rows = Object.entries(h2h).sort((a, b) => b[1].meetings.length - a[1].meetings.length);
  const h2hTable = el("table", {}, [el("thead", {}, el("tr", {}, ["Opponent", "GP", "Record", "GF", "GA", "Last 5", "Last meeting", "Next"].map((h) => el("th", {}, h))))]);
  const tb = el("tbody");
  for (const [opp, r] of rows) {
    const last = r.meetings[r.meetings.length - 1];
    const nxt = nextVs[opp];
    const detail = el("tr", { style: "display:none" }, el("td", { colspan: "8" }, el("div", { class: "table-scroll" }, el("table", {}, [
      el("thead", {}, el("tr", {}, ["Date", "Season", "Result", "Type"].map((h) => el("th", {}, h)))),
      el("tbody", {}, [...r.meetings].reverse().map((m) => el("tr", {}, [el("td", {}, m.date), el("td", {}, m.season_label), el("td", {}, [pillFor(m.us, m.them), ` ${m.us}-${m.them}`]), el("td", {}, m.game_type || "")]))),
    ]))));
    const row = el("tr", { class: "row-clickable", onclick: () => { detail.style.display = detail.style.display === "none" ? "" : "none"; } }, [
      el("td", {}, [opp, " ", el("a", { class: "muted small", href: `#players?scope=league&team=${encodeURIComponent(opp)}`, onclick: (e) => e.stopPropagation() }, "scout →")]),
      el("td", {}, String(r.meetings.length)),
      el("td", {}, `${r.w}-${r.l}${r.t ? "-" + r.t : ""}`),
      el("td", {}, String(r.gf)), el("td", {}, String(r.ga)),
      el("td", {}, last5Dots(r.meetings.slice(-5).map((m) => (m.us > m.them ? "W" : m.us < m.them ? "L" : "T")))),
      el("td", {}, last ? `${last.date} (${last.season_label}) ${last.us}-${last.them}` : "—"),
      el("td", {}, nxt ? `${nxt.date}` : el("span", { class: "muted" }, "—")),
    ]);
    tb.appendChild(row); tb.appendChild(detail);
  }
  h2hTable.appendChild(tb);
  panes.h2h.appendChild(el("div", { class: "card" }, [el("div", { class: "sec" }, "Head-to-Head, all seasons and both team names"), el("div", { class: "table-scroll" }, h2hTable)]));

  // --- Upcoming: the next games as a list, then the calendar (games + rink skates) and the sync link.
  const upcoming = index.filter((g) => !g.is_final).slice(0, 8);
  const upTable = el("table", {}, [el("thead", {}, el("tr", {}, ["Date", "Time", "Opponent", "Rink", "All-time vs them"].map((h) => el("th", {}, h))))]);
  upTable.appendChild(el("tbody", {}, upcoming.map((g) => {
    const r = h2h[g.opponent];
    return el("tr", {}, [
      el("td", {}, g.date), el("td", {}, g.time || ""), el("td", {}, [g.is_home ? "" : "@ ", g.opponent]), el("td", {}, (g.rink || "").replace("Baptist Health Iceplex ", "")),
      el("td", {}, r ? [`${r.w}-${r.l}${r.t ? "-" + r.t : ""}`, " ", el("a", { class: "muted small", href: `#players?scope=league&team=${encodeURIComponent(g.opponent)}` }, "scout →")] : el("span", { class: "muted" }, "never played")),
    ]);
  })));
  panes.upcoming.appendChild(el("div", { class: "card" }, [el("div", { class: "sec" }, "Next up"), upcoming.length ? el("div", { class: "table-scroll" }, upTable) : el("p", { class: "empty-state" }, "Nothing on the schedule yet.")]));
  panes.upcoming.appendChild(await calendarCard());
  panes.upcoming.appendChild(benchSyncCard());

  function setPane(next) {
    pane = next;
    seg.querySelectorAll("button").forEach((b, i) => b.classList.toggle("active", ["results", "h2h", "upcoming"][i] === next));
    for (const [k, p] of Object.entries(panes)) p.style.display = k === next ? "" : "none";
    syncHash("games");
  }
  state.routes.games = {
    params: () => ({ tab: pane === "results" ? "" : pane, game: pane === "results" && state.openGame ? state.openGame : "" }),
    apply: async (p) => {
      setPane(["h2h", "upcoming"].includes(p.tab) ? p.tab : "results");
      const target = state.gameRows && state.gameRows[Number(p.game)];
      if (!target) return;
      target.row.closest("details").open = true;
      await target.toggle(true);
      target.row.scrollIntoView({ block: "start", behavior: "smooth" });
    },
  };
  setPane("results");
}

// ---------------------------------------------------------------------------
// Head-to-head
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Schedule heatmap
// ---------------------------------------------------------------------------

function benchSyncCard() {
  const icsUrl = new URL("data/schedule.ics", location.href).href;
  const input = el("input", { type: "text", readonly: "", value: icsUrl, onclick: (e) => e.target.select() });
  const copyBtn = el("button", { class: "copy-ics-btn" }, "Copy link");
  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(icsUrl);
      copyBtn.textContent = "Copied!";
    } catch {
      input.select();
      document.execCommand("copy");
      copyBtn.textContent = "Copied!";
    }
    setTimeout(() => (copyBtn.textContent = "Copy link"), 1500);
  });
  return el("div", { class: "card bench-sync" }, [
    el("div", { class: "sec" }, "Sync to Bench App"),
    el("p", { class: "muted" },
      "This link is a live calendar feed of our schedule, rebuilt daily straight from the league site -- " +
      "point Bench App at it once and new games, time changes, and rink changes show up automatically."),
    el("div", { class: "bench-sync-row" }, [input, copyBtn]),
    el("p", { class: "muted small" }, [
      "In Bench App: Schedule → Add → ",
      el("strong", {}, "Sync Schedule"),
      " → paste this link → Start Syncing (or Preview Syncing without PRO). ",
      el("a", { href: "https://help.benchapp.com/en/articles/7876954-sync-your-schedule-from-your-league", target: "_blank", rel: "noopener" }, "Bench App help →"),
    ]),
  ]);
}

function formatEventTime(iso) {
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

// True month-grid calendar: our games plotted on their date, public rink events (Stick & Puck /
// pick-up hockey, already filtered server-side to just those) overlaid with a link back to the
// facility's own booking dashboard. Paged month-by-month rather than a flat list per the user's ask.

function localDateKey(d) {
  // yyyy-mm-dd in the viewer's own local calendar day -- never toISOString/slice, which is UTC and
  // can land a late-night game or event on the wrong day for anyone west of Greenwich.
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function calendarEntryForGame(g) {
  const result = gameResultLetter(g);
  const us = g.is_home ? g.home_final : g.away_final;
  const them = g.is_home ? g.away_final : g.home_final;
  const cls = result === "W" ? "win" : result === "L" ? "loss" : result === "T" ? "tie" : "upcoming";
  const label = result ? `${result} ${us}-${them}` : g.time || "TBD";
  const tip = `${g.is_home ? "vs" : "@"} ${g.opponent} · ${g.date}${g.time ? " " + g.time : ""}${g.rink ? " · " + g.rink : ""}`;
  return el("div", { class: `cal-entry game ${cls}`, "data-tip": tip }, `${g.is_home ? "" : "@"}${g.opponent} ${label}`);
}

function calendarEntryForEvent(e) {
  const text = `${formatEventTime(e.start)} ${e.title}`;
  const tip = `${e.title}${e.label ? " · " + e.label : ""} · ${formatEventTime(e.start)}–${formatEventTime(e.end)}`;
  if (e.dashboard_url) {
    return el("a", { class: "cal-entry event", href: e.dashboard_url, target: "_blank", rel: "noopener", "data-tip": tip }, text);
  }
  return el("div", { class: "cal-entry event", "data-tip": tip }, text);
}

function buildCalendarGrid(year, month, gamesByDate, eventsByDate) {
  const first = new Date(year, month, 1);
  const startOffset = first.getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const todayKey = localDateKey(new Date());

  const grid = el("div", { class: "cal-grid" });
  ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].forEach((d) => grid.appendChild(el("div", { class: "cal-dow" }, d)));
  for (let i = 0; i < startOffset; i++) grid.appendChild(el("div", { class: "cal-day other-month" }));

  for (let day = 1; day <= daysInMonth; day++) {
    const dateKey = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const cell = el("div", { class: `cal-day${dateKey === todayKey ? " today" : ""}` });
    cell.appendChild(el("div", { class: "cal-daynum" }, String(day)));
    for (const g of gamesByDate.get(dateKey) || []) cell.appendChild(calendarEntryForGame(g));
    for (const e of eventsByDate.get(dateKey) || []) cell.appendChild(calendarEntryForEvent(e));
    grid.appendChild(cell);
  }

  const trailing = (7 - ((startOffset + daysInMonth) % 7)) % 7;
  for (let i = 0; i < trailing; i++) grid.appendChild(el("div", { class: "cal-day other-month" }));
  return grid;
}

function monthAgendaList(year, month, gamesByDate) {
  const prefix = `${year}-${String(month + 1).padStart(2, "0")}`;
  const rows = [];
  for (const [dateKey, games] of gamesByDate) {
    if (dateKey.startsWith(prefix)) rows.push(...games);
  }
  rows.sort((a, b) => (a.iso_date < b.iso_date ? -1 : a.iso_date > b.iso_date ? 1 : a.game_id - b.game_id));
  if (!rows.length) return el("p", { class: "muted small" }, "No games this month.");

  const box = el("div");
  for (const g of rows) {
    const result = gameResultLetter(g);
    const us = g.is_home ? g.home_final : g.away_final;
    const them = g.is_home ? g.away_final : g.home_final;
    box.appendChild(
      el("div", { class: "game-list-item", style: "cursor:default" }, [
        el("div", {}, [`${g.date} · `, g.is_home ? "" : "@ ", g.opponent]),
        el("div", {}, result ? [pillFor(us, them, g.decided_in), ` ${us}-${them}`, g.pims != null ? ` · ${g.pims} PIM` : ""] : el("span", { class: "muted" }, g.time || "Upcoming")),
      ])
    );
  }
  return box;
}

async function calendarCard() {
  const index = await loadJSON("games_index.json");
  const gamesByDate = new Map();
  const chronological = [...index].filter((g) => g.iso_date).sort((a, b) => (a.iso_date < b.iso_date ? -1 : a.iso_date > b.iso_date ? 1 : a.game_id - b.game_id));
  for (const g of chronological) {
    if (!gamesByDate.has(g.iso_date)) gamesByDate.set(g.iso_date, []);
    gamesByDate.get(g.iso_date).push(g);
  }

  let events = [];
  try {
    events = await loadJSON("rink_events.json");
  } catch {
    /* no rink calendar configured -- games-only calendar is still useful */
  }
  const eventsByDate = new Map();
  for (const e of events) {
    const dateKey = e.start.slice(0, 10);
    if (!eventsByDate.has(dateKey)) eventsByDate.set(dateKey, []);
    eventsByDate.get(dateKey).push(e);
  }

  const today = new Date();
  const todayKey = localDateKey(today);
  const next = chronological.find((g) => g.iso_date >= todayKey);
  const anchorKey = next ? next.iso_date : chronological.length ? chronological[chronological.length - 1].iso_date : todayKey;
  const anchor = new Date(anchorKey + "T00:00:00");
  const cursor = { year: anchor.getFullYear(), month: anchor.getMonth() };

  const label = el("div", { class: "cal-month-label" });
  const gridWrap = el("div");
  const agendaWrap = el("div", { style: "margin-top:0.75rem" });

  function draw() {
    label.textContent = new Date(cursor.year, cursor.month, 1).toLocaleDateString([], { month: "long", year: "numeric" });
    gridWrap.innerHTML = "";
    gridWrap.appendChild(buildCalendarGrid(cursor.year, cursor.month, gamesByDate, eventsByDate));
    agendaWrap.innerHTML = "";
    agendaWrap.appendChild(el("div", { class: "sec" }, "This Month"));
    agendaWrap.appendChild(monthAgendaList(cursor.year, cursor.month, gamesByDate));
  }

  const prevBtn = el("button", { class: "cal-nav-btn" }, "‹ Prev");
  const nextBtn = el("button", { class: "cal-nav-btn" }, "Next ›");
  const todayBtn = el("button", { class: "cal-nav-btn" }, "Today");
  prevBtn.addEventListener("click", () => {
    cursor.month -= 1;
    if (cursor.month < 0) { cursor.month = 11; cursor.year -= 1; }
    draw();
  });
  nextBtn.addEventListener("click", () => {
    cursor.month += 1;
    if (cursor.month > 11) { cursor.month = 0; cursor.year += 1; }
    draw();
  });
  todayBtn.addEventListener("click", () => {
    cursor.year = today.getFullYear();
    cursor.month = today.getMonth();
    draw();
  });
  draw();

  return el("div", { class: "card" }, [
    el("div", { class: "cal-head" }, [el("div", { class: "sec" }, "Schedule Calendar"), el("div", { class: "cal-nav" }, [prevBtn, label, nextBtn, todayBtn])]),
    gridWrap,
    agendaWrap,
  ]);
}

// ---------------------------------------------------------------------------
// League outliers (division leaders + team pace)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Scouting Report
// ---------------------------------------------------------------------------

async function renderScouting() {
  const view = document.getElementById("view-scouting");
  view.innerHTML = "";
  view.appendChild(
    pageIntro([
      "Auto-built for our ", strong("next scheduled game"),
      " — their form, who to watch, their whole roster graded on everything they've ever played, their goalie, and film of past meetings. ",
      "It rebuilds itself every night, so check it the day of. No one has to write it.",
    ])
  );
  const r = await loadJSON("scouting_report.json");
  await ensureSpotlightIds();

  if (!r.has_upcoming_game) {
    view.appendChild(el("div", { class: "card" }, el("p", { class: "empty-state" }, "No upcoming game found on the schedule right now.")));
    return;
  }

  const rec = r.opponent_record;
  const recStr = rec && rec.gp != null ? `${rec.w}-${rec.l}${rec.t ? "-" + rec.t : ""}${rec.otw || rec.otl ? ` (${rec.otw || 0}/${rec.otl || 0} OT)` : ""}` : "no record yet";

  view.appendChild(
    el("div", { class: "card" }, [
      el("div", { class: "scout-header" }, [
        el("div", { class: "opp-name" }, `vs ${r.opponent.name}`),
        el("div", { class: "meta" }, `${r.game.date} · ${r.game.time} · ${r.game.rink} · ${r.game.is_home ? "Home" : "Away"} · ${r.game.game_type}`),
      ]),
      r.stats_note ? el("p", { class: "empty-state", style: "margin-top:0.5rem" }, r.stats_note) : null,
      el("div", { class: "kpi-grid grid", style: "margin-top:0.75rem" }, [
        kpiCard("Their Record", recStr),
        kpiCard("Recent Form", r.recent_form.length ? r.recent_form.join(" ") : "—"),
        kpiCard("All-Time vs Us", r.head_to_head ? `${r.head_to_head.w}-${r.head_to_head.l}${r.head_to_head.t ? "-" + r.head_to_head.t : ""}` : "First meeting"),
        kpiCard("Level", r.opponent.level_label || "—"),
      ]),
    ])
  );
  const headerInsert = (node) => view.appendChild(node);
  if (r.past_films && r.past_films.length) {
    headerInsert(
      el("div", { class: "card" }, [
        el("div", { class: "sec" }, "Game Film vs This Opponent"),
        el(
          "div",
          { class: "rstrip" },
          [...r.past_films].reverse().map((f) =>
            el("a", { class: "rcard film-card", href: f.url, target: "_blank", rel: "noopener" }, [
              el("div", {}, [pillFor(f.us, f.them), ` ${f.us}-${f.them}`]),
              el("div", { class: "name" }, `${f.date} · ${f.season_label}`),
              el("div", { class: "team" }, "🎬 Watch"),
            ])
          )
        ),
      ])
    );
  }

  if (r.keys_to_game && r.keys_to_game.length) {
    view.appendChild(
      el("div", { class: "card" }, [
        el("div", { class: "sec" }, "Keys to the Game"),
        el("ul", { class: "keys-list" }, [
          ...r.keys_to_game.map((k) => el("li", {}, k)),
          r.pim_leader ? el("li", {}, [strong("Discipline: "), `${r.pim_leader.name} leads ${r.opponent.name} with ${r.pim_leader.pims} PIM this tracked season.`]) : null,
          ...(r.goalies || []).map((g) => el("li", {}, [strong("Goalie: "), `${g.name} — ${g.gp} GP, ${g.w || 0}-${g.l || 0}, ${g.gaa ?? "—"} GAA, ${g.save_pct ?? "—"} SV%.`])),
        ]),
      ])
    );
  }

  if (r.top_threats && r.top_threats.length) {
    view.appendChild(
      el("div", { class: "card" }, [
        el("div", { class: "sec" }, "Players to Watch"),
        el(
          "div",
          {},
          r.top_threats.map((t, i) =>
            el("div", { class: "threat-row" }, [
              el("div", { class: "rank" }, String(i + 1)),
              el("div", {}, [
                el("div", {}, playerNameCell({ ...t, team: r.opponent.name }, "scouting")),
                el("div", { style: "color:var(--mu);font-size:0.85em" }, `${t.goals}G ${t.assists}A · ${t.games_played} GP`),
              ]),
              el("div", {}, String(t.points) + " pts"),
              el("div", {}, [sparkSpan(t.spark_svg), " ", momentumBadge(t.momentum, { compact: true })]),
            ])
          )
        ),
      ])
    );
  }

  // Their season so far: every game they've played this season, each with a recap.
  try {
    const [outlook, recaps] = await Promise.all([loadJSON("outlook.json"), ensureDivisionRecaps(r.generated_for_season)]);
    const team = ((outlook[r.generated_for_season] || {}).teams || []).find((t) => t.name === r.opponent.name);
    if (team) {
      const played = team.games.filter((g) => g.final);
      view.appendChild(el("div", { class: "card" }, [
        el("div", { class: "sec" }, `${r.opponent.name} this season`),
        el("p", { class: "muted small" }, played.length
          ? `${team.pts} pts in ${team.gp} GP · ${ordinal(team.current_rank)} now, projected ${ordinal(team.projected_rank)} · strength of schedule so far ${pct(team.sos_played)}. Click a game for the recap.`
          : "They haven't played yet this season."),
        teamScheduleTable(team, recaps),
      ]));
    }
  } catch (e) { console.warn("opponent season card", e); }

  const when = await whenGoalsHappenCard([r.opponent.name], `When ${r.opponent.name} Score (and Get Scored On)`);
  if (when) view.appendChild(when);
  view.appendChild(await opponentRosterCard(r.opponent.name));

  if (r.head_to_head && r.head_to_head.meetings && r.head_to_head.meetings.length) {
    const table = el("table", {}, [el("thead", {}, el("tr", {}, ["Date", "Season", "Result"].map((h) => el("th", {}, h))))]);
    const tbody = el("tbody");
    for (const m of [...r.head_to_head.meetings].reverse()) {
      tbody.appendChild(el("tr", {}, [el("td", {}, m.date), el("td", {}, m.season_label), el("td", {}, [pillFor(m.us, m.them), ` ${m.us}-${m.them}`])]));
    }
    table.appendChild(tbody);
    view.appendChild(el("div", { class: "card" }, [el("div", { class: "sec" }, "Past Meetings"), el("div", { class: "table-scroll" }, table)]));
  }

}

// ---------------------------------------------------------------------------
// Players (roster grid) -> Player Spotlight drill-in
//
// The Spotlight is the one destination every player name on the site leads to. It pulls a
// skater's stats from EVERY league and team on the league site (not just our division), places
// each stint in its division, and rolls that up into a caliber grade -- "what level of hockey
// player is this, really?" -- per the design template's single-entity detail layout: window KPI
// cards, one combo chart, small multiples, a stint table, and a recent log.
// ---------------------------------------------------------------------------

// Tier -> theme token, so bars and badges match the palette in both light and dark mode. Resolved
// to literal colors at draw time because Chart.js can't read CSS variables itself.
const TIER_VAR = { D: "--mu", C3: "--bl", C2: "--gn", C1: "--or", B: "--pu", A: "--rd" };
const TIER_ORDER = Object.keys(TIER_VAR);

function tierColor(tier) {
  const v = TIER_VAR[tier];
  if (!v) return "rgba(128,128,128,0.35)";
  return getComputedStyle(document.body).getPropertyValue(v).trim() || "#8b949e";
}

function caliberBadge(caliber, { compact = false } = {}) {
  if (!caliber) return el("span", { class: "cal-badge cal-none", "data-tip": TIPS.Caliber }, "Ungraded");
  const cls = `cal-${caliber.tier.replace("/", "")}`;
  const text = compact ? caliber.tier : caliber.label;
  return el("span", { class: `cal-badge ${cls}`, "data-tip": TIPS.Caliber, style: `--tier:${tierColor(caliber.tier)}` }, [
    text,
    el("span", { class: "cal-conf", "data-tip": TIPS.Confidence }, caliber.confidence[0].toUpperCase()),
  ]);
}

// The caliber-LEVEL arrow. It belongs only beside the caliber grade, and it says "level" out loud:
// as a bare "rising"/"fading" chip next to a points sparkline it read as a claim about scoring and
// was frequently the opposite of one.
function trajectoryBadge(traj) {
  if (!traj || traj.direction === "flat") return null;
  const up = traj.direction === "up a level";
  return el("span", { class: `mb ${up ? "mb-hi" : "mb-md"}`, "data-tip":
    `${TIPS.Trajectory} Here: ${traj.earlier.toFixed(2)} → ${traj.recent.toFixed(2)} on the division scale.` },
    up ? "↗ up a level" : "↘ down a level");
}

// ONE badge for "how is this player doing", in points, at both time scales people actually ask
// about: this stretch, and this season against their past. They used to be three separate chips
// built from two different units -- a points sparkline, a points momentum arrow, and a caliber-rung
// "fading" -- so a hot scorer could be shown green, ▲ and "fading" at the same time.
function formBadge(momentum, pointsTrend) {
  if (!momentum) return null;
  const dir = momentum.direction;
  const band = dir === "hot" ? "mb-hi" : dir === "cold" ? "mb-lo" : dir === "inactive" ? "mb-off" : "mb-md";
  const face = dir === "hot" ? "▲ Hot" : dir === "cold" ? "▼ Cold"
    : dir === "inactive" ? "⏸ Not playing" : "► Steady";

  // Plain English, with the numbers that produced it. No jargon, no formula names.
  const lines = [];
  if (dir === "inactive") {
    lines.push(`Hasn't played in ${momentum.days_since} days, so there's nothing current to judge.`);
  } else if (momentum.baseline_rate != null) {
    // baseline_rate is only set when the builder actually judged the window. Without it the
    // window exists but was too short to call, and the old branch produced "last 1 games this
    // season are about usual for them".
    const rate = momentum.baseline_rate;
    const verdict = dir === "hot" ? "better than usual for them"
      : dir === "cold" ? "worse than usual for them" : "about usual for them";
    lines.push(`Right now: last ${momentum.window_games} games this season are ${verdict}.`);
    if (rate != null) lines.push(`They normally score ${rate.toFixed(2)} points a game.`);
  } else if (momentum.window_games) {
    const g = momentum.window_games;
    lines.push(`Only ${g} game${g === 1 ? "" : "s"} this season so far \u2014 not enough to call a direction yet.`);
  } else {
    lines.push(momentum.label);
  }
  if (pointsTrend) {
    const w = pointsTrend.direction === "up" ? "more" : pointsTrend.direction === "down" ? "less" : "about the same";
    lines.push(pointsTrend.direction === "same"
      ? `Season to season: ${pointsTrend.now.toFixed(2)} a game this season, ${pointsTrend.before.toFixed(2)} before — about the same.`
      : `Season to season: scoring ${w} than they used to — ${pointsTrend.before.toFixed(2)} a game before, ${pointsTrend.now.toFixed(2)} now.`);
  }

  const arc = pointsTrend && pointsTrend.direction !== "same"
    ? (pointsTrend.direction === "up" ? " · ↗ up on past seasons" : " · ↘ down on past seasons") : "";
  return el("span", { class: `mb ${band}`, "data-tip": lines.join(" ") }, face + arc);
}

function vsUsLine(v) {
  if (!v || !v.gp) return null;
  const rec = `${v.our_w}-${v.our_l}${v.our_t ? "-" + v.our_t : ""}`;
  const hot = v.points_per_game >= 1;
  return el("div", { class: `vsus${hot ? " vsus-hot" : ""}`, "data-tip": TIPS["vs Us"] }, [
    strong("vs us: "), `${v.goals}G ${v.assists}A in ${v.gp} GP (${v.points_per_game.toFixed(2)} P/GP) · we're ${rec}`,
  ]);
}

function fitBadge(fit) {
  if (!fit) return null;
  const cls = fit.direction === "above" ? "mb-hi" : fit.direction === "below" ? "mb-lo" : "mb-md";
  const arrow = fit.direction === "above" ? "▲" : fit.direction === "below" ? "▼" : "►";
  const label = fit.direction === "above" ? "plays up" : fit.direction === "below" ? "depth" : "level";
  return el("span", { class: `mb ${cls}`, "data-tip": TIPS.Fit }, `${arrow} ${label}`);
}

function teamChips(teams) {
  return el("div", { class: "chips" }, teams.map((t) =>
    el("span", { class: `chip${t.is_us ? " chip-us" : ""}` }, [
      t.team,
      t.level_label ? el("span", { class: "chip-mu" }, ` · ${t.level_label.replace("Adult ", "")}`) : null,
      t.league_label ? el("span", { class: "chip-mu" }, ` · ${t.league_label}`) : null,
    ])
  ));
}

// Teams from earlier seasons. Without these the header shows only the current season's teams, so a
// player who spent a past season up in C3 reads as having only ever played one place, even though
// the levels table below has been counting those games all along.
function pastTeamChips(teams) {
  if (!teams || !teams.length) return null;
  return el("div", { class: "chips chips-past" }, [
    el("span", { class: "chips-lead" }, "also played"),
    ...teams.map((t) =>
      el("span", { class: `chip chip-past${t.is_us ? " chip-us" : ""}` }, [
        t.team,
        t.level_label ? el("span", { class: "chip-mu" }, ` · ${t.level_label.replace("Adult ", "")}`) : null,
        t.season_label ? el("span", { class: "chip-mu" }, ` · ${t.season_label}`) : null,
      ])
    ),
  ]);
}

function positionChip(position) {
  if (!position) return null;
  return el("span", { class: `pos-chip pos-${position}`, "data-tip": TIPS.Position }, position);
}

function monthYear(iso) {
  const d = new Date(iso + "T00:00:00");
  return d.toLocaleDateString([], { month: "short", year: "numeric" });
}

function tenureLine(r) {
  // "Since Oct 2024 · 5 seasons · 72% BH Adult · 55% D"
  const t = r.tenure, m = r.league_mix;
  if (!t || !m) return null;
  const leagueName = Object.keys(m.by_league)[0] || "";
  const mixTip = "Share of all their games, every league: " + Object.entries(m.by_league).map(([l, n]) => `${l} ${Math.round(100 * n / m.games)}%`).join(" · ");
  return el("div", { class: "tenure" }, [
    el("span", { "data-tip": TIPS.Tenure }, `Since ${monthYear(t.first_date)} · ${t.seasons} season${t.seasons === 1 ? "" : "s"}`),
    " · ",
    el("span", { "data-tip": mixTip }, `${m.our_league_pct}% our league`),
    " · ",
    el("span", { "data-tip": TIPS["D %"] }, `${m.d_pct}% in D`),
    el("span", { class: "mix-bar", "data-tip": mixTip }, [
      el("span", { class: "mix-ours", style: `width:${m.our_league_pct}%` }),
    ]),
  ]);
}

function playerCard(r, fromView, rank) {
  const card = el("div", { class: `pcard scard${r.is_ours ? " pcard-ours" : ""}`, onclick: () => goSpotlight(r.player_id, fromView) }, [
    el("div", { class: "pcard-top" }, [
      el("div", { class: "name" }, [rank ? el("span", { class: "rank" }, `#${rank} `) : null, r.name, " ", positionChip(r.position)]),
      caliberBadge(r.caliber, { compact: true }),
    ]),
    el("div", { class: "team" }, r.current_teams.length
      ? r.current_teams.map((t) => `${t.team}${t.level_label ? " (" + t.level_label.replace("Adult ", "") + ")" : ""}`).join(" · ")
      : "No current team"),
    el("div", { class: "pcard-stats" }, [
      el("span", {}, [strong(String(r.points_per_game.toFixed(2))), " P/GP"]),
      el("span", { class: "muted" }, `${r.points} pts · ${r.gp} GP`),
    ]),
    tenureLine(r),
    vsUsLine(r.vs_us),
    r.plus_minus ? el("div", { class: `vsus${r.plus_minus.plus_minus < 0 ? " vsus-hot" : ""}`, "data-tip": TIPS["+/-"] }, [
      strong(`${r.is_ours ? "+/−" : "+/− vs us"}: `), `${r.plus_minus.plus_minus > 0 ? "+" : ""}${r.plus_minus.plus_minus}`,
      el("span", { class: "muted" }, ` (${r.plus_minus.plus} for / ${r.plus_minus.minus} against, ${r.plus_minus.goals_tagged} tagged)`),
    ]) : null,
    el("div", { class: "spark-wrap" }, [sparkSpan(r.spark_svg), " ", formBadge(r.momentum, r.points_trend), " ", fitBadge(r.fit)]),
  ]);
  return card;
}


// Rankings: where everyone stands in points, goals, assists and tagged +/- -- on our team and across
// the division -- for a season. The four lists are the leaderboards re-cut; a player's own rank on
// each is also shown on the Spotlight header.
const RANK_STATS = [
  { key: "points", label: "Points" }, { key: "goals", label: "Goals" }, { key: "assists", label: "Assists" },
  { key: "_pm", label: "+/− (tagged)", value: (r) => (r.plus_minus_tagged ? r.plus_minus_tagged.plus_minus : null) },
];
function rankValue(stat, r) { return stat.value ? stat.value(r) : r[stat.key]; }
function rankedRows(rows, stat) {
  const withVal = rows.map((r) => ({ r, v: rankValue(stat, r) })).filter((x) => x.v != null && !Number.isNaN(x.v));
  withVal.sort((a, b) => b.v - a.v || (b.r.games_played || 0) - (a.r.games_played || 0));
  let rank = 0, prev = null;
  return withVal.map((x, i) => { if (x.v !== prev) { rank = i + 1; prev = x.v; } return { ...x, rank }; });
}
function rankOf(rows, stat, playerId) {
  const hit = rankedRows(rows, stat).find((x) => x.r.player_id === playerId);
  return hit ? { rank: hit.rank, of: rankedRows(rows, stat).length, value: hit.v } : null;
}
function leaderboardCard(ourLb, divisionLb, seasonKeys) {
  // Every column, sortable, points first. "#" follows whatever column is sorted, so sorting by
  // assists re-ranks everyone by assists. Career = our team only; the division tables are per season.
  let scope = "our";
  const seasonSel = el("select", { id: "lb-season" }, [
    el("option", { value: "career" }, "All-time"),
    ...seasonKeys.map((k) => el("option", { value: k }, (state.seasonLabels || {})[k] || `Season ${k}`)),
  ]);
  seasonSel.value = seasonKeys.find((k) => (ourLb.by_season[k] || []).length) || "career";
  const toggle = el("div", { class: "scope-toggle" }, [
    el("button", { class: "active", onclick: () => setScope("our") }, "Our Team"),
    el("button", { onclick: () => setScope("division") }, "Whole Division"),
  ]);
  const body = el("div", { class: "table-scroll" });
  const card = el("div", { class: "card" }, [
    el("div", { class: "sec" }, "Leaderboard"),
    el("div", { class: "fbar" }, [toggle, el("label", {}, "Season"), seasonSel, el("span", { class: "muted small" }, "Click any header to sort; # follows the sort. +/− only counts goals someone has tagged on film.")]),
    body,
  ]);
  function draw() {
    const season = seasonSel.value;
    const rows = scope === "our" ? (season === "career" ? ourLb.career : ourLb.by_season[season] || []) : (season === "career" ? [] : divisionLb[season] || []);
    if (!rows.length) {
      body.replaceChildren(el("p", { class: "empty-state" }, scope === "division" && season === "career" ? "Pick a season for the whole-division table." : "No games yet."));
      return;
    }
    const cols = [{ label: "#", render: (r, i) => String(i + 1) }, ...leaderboardColumns(scope === "division")];
    body.replaceChildren(sortableTable(cols, rows, "points"));
  }
  function setScope(next) {
    scope = next;
    toggle.querySelectorAll("button").forEach((b, i) => b.classList.toggle("active", ["our", "division"][i] === next));
    draw();
  }
  seasonSel.addEventListener("change", draw);
  draw();
  return card;
}

// "#3 on the team · #14 in the division" for each stat, for the Spotlight header.
function playerRankLine(playerId, ourLb, divisionLb) {
  const seasonKeys = Object.keys(ourLb.by_season).sort((a, b) => Number(b) - Number(a));
  const season = seasonKeys.find((k) => (divisionLb[k] || []).some((r) => r.player_id === playerId) || (ourLb.by_season[k] || []).some((r) => r.player_id === playerId));
  if (!season) return null;
  const label = (state.seasonLabels || {})[season] || `Season ${season}`;
  const parts = RANK_STATS.map((stat) => {
    const team = rankOf(ourLb.by_season[season] || [], stat, playerId);
    const div = rankOf(divisionLb[season] || [], stat, playerId);
    if (!team && !div) return null;
    return el("span", { class: "rank-chip" }, [strong(stat.label + " "), team ? `#${team.rank} team` : "", team && div ? " · " : "", div ? `#${div.rank} of ${div.of} in division` : ""]);
  }).filter(Boolean);
  return parts.length ? el("div", { class: "rank-line" }, [el("span", { class: "muted small" }, `${label} ranks: `), ...parts]) : null;
}

// ---------------------------------------------------------------------------------------------
// Hand-keying F/D.
//
// The league site records no positions (its only roster codes are C for captain and G for
// goalie), so data/positions.json is the sole source for the position filter above and for
// ranking defensemen against defensemen. Somebody has to type them in.
//
// This is a whole sitting in one issue, not one issue per player: a position is not an event the
// way a goal correction or a missing skater is, it is a fact being filled in, forty-odd at a
// time. Keying here is local and free; nothing leaves the page until the button is pressed, and
// what it submits is only the rows that actually differ from what the site already has.
// ---------------------------------------------------------------------------------------------

const NO_ID_NOTE = "Dressed for us, but there is no single player id to key by -- either the "
  + "league credits these stats to another division's team, or this name maps to two different "
  + "player ids. This row is keyed by name instead.";

const POSITION_ISSUE_URL_LIMIT = 6000; // GitHub rejects very long issue URLs; see buildPositionsIssueUrl

function buildPositionsIssueUrl(changes) {
  // "1331 F  # Blake Marconi" -- the key is what the parser reads; the name is for whoever opens
  // the issue, and scripts/process_positions_issue.py deliberately ignores it. The key is a
  // league player id for most players and "name:<Full Name>" for the ones the league credits to
  // another division's team, who therefore have no id of ours to key.
  const body = changes.map(c => `${c.key} ${c.pos || "-"}  # ${c.name}`).join("\n");
  const params = new URLSearchParams({
    template: "positions.yml",
    title: `Positions: ${changes.length} player${changes.length === 1 ? "" : "s"}`,
    assignments: body,
  });
  return `https://github.com/${CONFIG.repo}/issues/new?${params.toString()}`;
}

// The Position dropdown is where you discover positions are blank, so the way to fill them in
// has to be reachable from there too, not only from a fold elsewhere on the page.
function posKeyLink() {
  const d = document.getElementById("set-positions");
  if (!d) return el("span", {});
  const unset = d.querySelector(".lowdown-count")?.textContent || "";
  return el("button", {
    class: "btn-plain posed-jump",
    title: "Hand-key F/D for our roster",
    onclick: () => { d.open = true; d.scrollIntoView({ behavior: "smooth", block: "center" }); },
  }, unset.endsWith("unset") ? `Set positions (${unset})` : "Set positions");
}

// How much of the population behind this filter actually has a position. Without this the filter
// looks broken when it is merely empty: picking "Defense" on an unkeyed roster returns nothing,
// and nothing on the page says the difference between "no defensemen" and "nobody keyed yet".
function posCoverageNote(ours) {
  // Counted over OUR players only. The division is the filter's population but it is not the
  // keyable one -- you can only key a bench you know -- so "21/112" would read as a backlog of 91
  // opponents nobody is ever going to fill in.
  const keyed = ours.filter((r) => r.position).length;
  if (!ours.length) return el("span", {});
  const note = el("span", { class: "muted small posed-coverage" });
  if (!keyed) {
    note.textContent = "none keyed yet — F/D will match nothing";
    note.classList.add("posed-coverage-none");
  } else {
    note.textContent = keyed < ours.length ? `${keyed}/${ours.length} of ours keyed` : "all of ours keyed";
  }
  note.title = "Positions are hand-entered; the league site records none. Opponents are left "
    + 'unkeyed on purpose, and anyone without one is reachable under "Unknown".';
  return note;
}

function positionKeyingCard(roster) {
  // data/derived/our_roster.json: everyone who has dressed for us, read off the scoresheets.
  // This used to filter the players index instead, which is a different and smaller set --
  // "skaters the league credits to a team in our division". That set was short by nine: the
  // placeholder slot the league records in place of our goalie, and eight real skaters who cannot
  // be pinned to one id -- some because the league credits their stats to another division's team,
  // and two because "Perry Mayer" is two different player ids, both credited to a team of ours.
  // None of them could be keyed at all. Opponents are still excluded: their positions are
  // nobody's to assert.
  const ours = (roster || []).filter(p => !p.is_goalie);
  const keepers = (roster || []).filter(p => p.is_goalie);
  if (!ours.length) return null;

  const staged = new Map();           // key -> "F" | "D" | null, only for rows the user touched
  const unset = ours.filter(p => !p.position).length;

  const body = el("div", {});
  const d = el("details", { id: "set-positions", class: "card posed-fold" }, [
    el("summary", {}, [
      el("span", { class: "sec" }, "Set positions"),
      el("span", { class: "lowdown-count" }, unset ? `${unset} unset` : "all set"),
    ]),
    body,
  ]);

  let built = false;
  d.addEventListener("toggle", () => {
    if (!d.open || built) return;
    built = true;

    const status = el("span", { class: "muted small" });
    const submit = el("a", { class: "btn posed-submit", target: "_blank", rel: "noopener" }, "Open one issue");
    const reset = el("button", { class: "btn-plain", onclick: () => { staged.clear(); draw(); } }, "Reset");

    function changeList() {
      return [...staged.entries()]
        .filter(([key, pos]) => (ours.find(p => p.key === key) || {}).position !== pos)
        .map(([key, pos]) => ({ key, pos, name: (ours.find(p => p.key === key) || {}).name || key }));
    }

    function draw() {
      const changes = changeList();
      const url = buildPositionsIssueUrl(changes);
      const tooLong = url.length > POSITION_ISSUE_URL_LIMIT;
      submit.href = changes.length && !tooLong ? url : "#";
      submit.classList.toggle("is-disabled", !changes.length || tooLong);
      submit.textContent = changes.length
        ? `Open one issue with ${changes.length} change${changes.length === 1 ? "" : "s"}`
        : "Open one issue";
      status.textContent = tooLong
        ? "Too many at once for a single link — submit these, then key the rest."
        : changes.length ? "Nothing is sent until you press the button." : "Key F or D below; nothing is saved yet.";
      for (const row of body.querySelectorAll("tr[data-key]")) {
        const key = row.dataset.key;
        const cur = staged.has(key) ? staged.get(key) : (ours.find(p => p.key === key) || {}).position || null;
        row.classList.toggle("is-changed", changes.some(c => c.key === key));
        for (const b of row.querySelectorAll("button[data-pos]")) {
          b.classList.toggle("is-on", (b.dataset.pos || null) === (cur || null) ||
                                      (b.dataset.pos === "" && !cur));
        }
      }
    }

    const numbers = p => ((p.numbers || []).length ? "#" + p.numbers.join("/") : "");
    const rows = ours.map(p => {
      const mk = (label, value, title) => el("button", {
        class: "btn-pos", "data-pos": value, title,
        onclick: () => { staged.set(p.key, value || null); draw(); },
      }, label);
      return el("tr", { "data-key": p.key }, [
        el("td", { class: "num muted" }, String(p.games ?? "")),
        el("td", {}, [
          p.name,
          // Mark the rows with no league id of their own, so one that cannot be matched to a
          // career page reads as a known condition rather than as a data error.
          p.in_index ? null : el("span", { class: "posed-flag", title: NO_ID_NOTE }, " \u273b"),
          el("span", { class: "posed-sub muted" }, " " + numbers(p)),
        ].filter(Boolean)),
        el("td", { class: "posed-cell" }, [mk("F", "F", "Forward"), mk("D", "D", "Defense"), mk("—", "", "Unknown")]),
      ]);
    });
    // Goalies are listed but never keyed: a goalie is neither a forward nor a defenseman, so the
    // buttons would be asking a question with no right answer. They are here so the table
    // reconciles with a scoresheet instead of looking like it is missing people.
    const keeperRows = keepers.map(p => el("tr", { class: "posed-keeper" }, [
      el("td", { class: "num muted" }, String(p.games ?? "")),
      el("td", {}, [p.name, el("span", { class: "posed-sub muted" }, " " + numbers(p))]),
      el("td", { class: "posed-cell muted" }, "G"),
    ]));

    body.replaceChildren(
      el("p", { class: "muted small", style: "margin:0 0 0.6rem" }, [
        "Everyone who has dressed for us, read off the scoresheets: ", strong(String(ours.length)),
        " skaters",
        keepers.length ? " and " + keepers.length + " goalie" + (keepers.length === 1 ? "" : "s") : "",
        ". Key as many as you like, then press the button once: it opens ", strong("a single"),
        " pre-filled GitHub issue with everything you changed. A bot applies them and closes it. ",
        "Only rows you actually changed are included.",
      ]),
      el("div", { class: "fbar posed-bar" }, [submit, reset, status]),
      el("div", { class: "table-scroll" }, el("table", { class: "posed-table" }, [
        el("thead", {}, el("tr", {}, ["GP", "Player", "Position"].map(h => el("th", {}, h)))),
        el("tbody", {}, [...rows, ...keeperRows]),
      ])),
    );
    draw();
  });
  return d;
}

async function renderPlayers() {
  const view = document.getElementById("view-players");
  view.innerHTML = "";
  const grid = el("div", { id: "players-grid" });
  const detail = el("div", { id: "players-detail", style: "display:none" });
  view.appendChild(grid);
  view.appendChild(detail);

  grid.appendChild(
    pageIntro([
      "Every skater who's ever appeared in our division — us, every opponent, one-night fill-ins — graded on ",
      strong("everything they've played"), ": every team, in both adult leagues on the league site. ",
      "The badge is the ", strong("caliber grade"), " (D → C3 → C2 → C1 → B → A): where their production ranks in each division they've played in, ",
      "rolled up across all of it. Sorted best-first. Filter by ", strong("position"), " to rank defensemen against defensemen ",
      "(positions are hand-entered — the league site doesn't record them). Pick a ", strong("team"),
      " to scout it: their roster this season, each player graded on everything they've ever played.",
    ])
  );

  const index = await loadJSON("players_index.json");
  await ensureSpotlightIds();  // the leaderboard's name links need to know who has a Spotlight
  if (!index.length) {
    grid.appendChild(el("div", { class: "card" }, el("p", { class: "empty-state" }, "No player profiles yet — re-run scrape.py and build_site_data.py.")));
    return;
  }

  let scope = "current";
  let sortKey = "caliber";
  let query = "";
  const scopes = ["current", "ours", "league"];
  const scopeToggle = el("div", { class: "scope-toggle" }, [
    el("button", { class: "active", onclick: () => setScope("current") }, "Our Roster"),
    el("button", { onclick: () => setScope("ours") }, "Ever Ours"),
    el("button", { onclick: () => setScope("league") }, "Whole League"),
  ]);
  const search = el("input", { type: "search", id: "player-search", placeholder: "Search a name…",
    oninput: (e) => { query = e.target.value.trim().toLowerCase(); draw(); } });
  const count = el("span", { class: "muted small" });

  // Position + team filters. Positions are hand-maintained in data/positions.json (the league site
  // records none), so "Unknown" is a real bucket, not an error state. Picking a position re-ranks
  // the grid within that position -- the # on each card is its rank in the current view.
  let posFilter = "all";
  let teamFilter = "all";
  let teamNow = true;  // scouting default: the team's roster this season, not everyone who ever wore the jersey
  const posSel = el("select", { id: "player-pos", onchange: (e) => { posFilter = e.target.value; draw(); } }, [
    el("option", { value: "all" }, "All positions"),
    el("option", { value: "F" }, "Forwards"),
    el("option", { value: "D" }, "Defense"),
    el("option", { value: "none" }, "Unknown"),
  ]);
  // Only teams in our division: a player's C3 / other-league stints are on their Spotlight, but the
  // filter is for "who has skated for X in our league".
  const teamCounts = new Map();
  for (const r of index) for (const t of r.division_teams || []) teamCounts.set(t, (teamCounts.get(t) || 0) + 1);
  const teamSel = el("select", { id: "player-team", onchange: (e) => {
    teamFilter = e.target.value;
    if (teamFilter !== "all" && scope !== "league") setScope("league");  // scouting a team means looking past our own roster
    else draw();
  } }, [
    el("option", { value: "all" }, "All division teams"),
    ...[...teamCounts.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([t, n]) => el("option", { value: t }, `${t} (${n})`)),
  ]);
  const nowBox = el("input", { type: "checkbox", id: "player-team-now", checked: "", onchange: (e) => { teamNow = e.target.checked; draw(); } });
  const nowLabel = el("label", { for: "player-team-now", "data-tip": "On: only that team's roster this season. Off: everyone who has ever skated for them in our division." }, [nowBox, " this season"]);
  const sortSel = el("select", { onchange: (e) => { sortKey = e.target.value; draw(); } }, [
    el("option", { value: "caliber" }, "Caliber"),
    el("option", { value: "ppg" }, "P/GP (all leagues)"),
    el("option", { value: "l10" }, "P/GP last 10"),
    el("option", { value: "momentum" }, "Momentum"),
    el("option", { value: "gp" }, "Games played"),
  ]);
  // Cards (caliber, all-time, from players_index) or Table (the season leaderboards -- every
  // column, sortable). Same scope buttons drive both; Season applies to the table.
  const [ourLb, divisionLb, standingsForLabels] = await Promise.all([loadJSON("player_leaderboards.json"), loadJSON("division_leaderboards.json"), loadJSON("standings.json").catch(() => ({}))]);
  const seasonKeys = Object.keys(ourLb.by_season).sort((a, b) => Number(b) - Number(a));
  state.seasonLabels = Object.fromEntries(Object.entries(standingsForLabels).map(([k, v]) => [k, v.season_label]));
  const seasonName = (k) => state.seasonLabels[k] || `Season ${k}`;
  const seasonSel = el("select", { id: "player-season", onchange: () => draw() }, [
    el("option", { value: "career" }, "All-time"),
    ...seasonKeys.map((k) => el("option", { value: k }, seasonName(k))),
  ]);
  const body = el("div", { class: "pgrid" });
  grid.appendChild(leaderboardCard(ourLb, divisionLb, seasonKeys));
  const keying = positionKeyingCard(await loadJSON("our_roster.json").catch(() => []));
  if (keying) grid.appendChild(keying);
  grid.appendChild(el("div", { class: "card" }, [
    el("div", { class: "sec" }, "Players, graded"),
    el("div", { class: "fbar" }, [scopeToggle, el("label", {}, "Position"), posSel, posKeyLink(), posCoverageNote(index.filter((r) => r.is_ours)), el("label", {}, "Team"), teamSel, nowLabel, el("label", {}, "Season"), seasonSel, el("label", {}, "Sort"), sortSel, search, count]),
    body,
  ]));
  function setMode() {}
  function tableRows() {
    // Table = leaderboard rows (per season or career), narrowed by the same scope/team/position/search.
    const division = scope === "league";
    const season = seasonSel.value;
    let rows = division ? (season === "career" ? [] : divisionLb[season] || [])
      : season === "career" ? ourLb.career : ourLb.by_season[season] || [];
    const byId = new Map(index.map((r) => [r.player_id, r]));
    return rows.filter((r) => {
      const p = byId.get(r.player_id);
      if (posFilter === "F" && (!p || p.position !== "F")) return false;
      if (posFilter === "D" && (!p || p.position !== "D")) return false;
      if (posFilter === "none" && p && p.position) return false;
      if (teamFilter !== "all" && !(p && ((teamNow ? p.division_teams_now : p.division_teams) || []).includes(teamFilter))) return false;
      if (query && !r.name.toLowerCase().includes(query)) return false;
      if (!division && scope === "current" && p && !p.on_our_roster_now) return false;
      return true;
    });
  }

  const sorters = {
    caliber: (a, b) => (b.caliber ? b.caliber.score : -1) - (a.caliber ? a.caliber.score : -1) || b.points_per_game - a.points_per_game,
    ppg: (a, b) => b.points_per_game - a.points_per_game,
    l10: (a, b) => b.l10_points_per_game - a.l10_points_per_game,
    momentum: (a, b) => b.momentum.value - a.momentum.value,
    gp: (a, b) => b.gp - a.gp,
  };

  // Who appeared in our division in a given season -- from the leaderboards, which are per season.
  const seasonMembers = (k) => new Set([...(divisionLb[k] || []), ...(ourLb.by_season[k] || [])].map((r) => r.player_id));
  function inScope(r) {
    if (seasonSel.value !== "career" && !seasonMembers(seasonSel.value).has(r.player_id)) return false;
    if (posFilter === "F" && r.position !== "F") return false;
    if (posFilter === "D" && r.position !== "D") return false;
    if (posFilter === "none" && r.position) return false;
    if (teamFilter !== "all" && !((teamNow ? r.division_teams_now : r.division_teams) || []).includes(teamFilter)) return false;
    if (query) return r.name.toLowerCase().includes(query);  // a search looks across every scope
    if (scope === "current") return r.on_our_roster_now;
    if (scope === "ours") return r.is_ours;
    return true;
  }

  function draw() {
    syncHash("players");
    const rows = index.filter(inScope).sort(sorters[sortKey]);
    count.textContent = `${rows.length} player${rows.length === 1 ? "" : "s"}`;
    if (!rows.length) {
      body.replaceChildren(el("p", { class: "empty-state" }, query ? `No one matching “${query}”.` : "No players in this scope."));
      return;
    }
    body.replaceChildren(...rows.map((r, i) => {
      try { return playerCard(r, "players", i + 1); }
      catch (e) { console.error("playerCard failed for", r.name, e); return el("div", { class: "card", style: "color:var(--rd)" }, `Error rendering ${r.name}: ${e.message}`); }
    }));
  }
  function setScope(next) {
    scope = next;
    scopeToggle.querySelectorAll("button").forEach((b, i) => b.classList.toggle("active", scopes[i] === next));
    draw();
  }
  state.routes.players = {
    params: () => ({ scope: scope === "current" ? "" : scope, pos: posFilter === "all" ? "" : posFilter,
      team: teamFilter === "all" ? "" : teamFilter, now: teamFilter !== "all" && !teamNow ? "0" : "",
      sort: sortKey === "caliber" ? "" : sortKey, q: query,
      season: seasonSel.value === "career" ? "" : seasonSel.value }),
    apply: (p) => {
      scope = scopes.includes(p.scope) ? p.scope : "current";
      scopeToggle.querySelectorAll("button").forEach((b, i) => b.classList.toggle("active", scopes[i] === scope));
      posFilter = ["F", "D", "none"].includes(p.pos) ? p.pos : "all"; posSel.value = posFilter;
      teamFilter = p.team && teamCounts.has(p.team) ? p.team : "all"; teamSel.value = teamFilter;
      teamNow = p.now !== "0"; nowBox.checked = teamNow;
      sortKey = sorters[p.sort] ? p.sort : "caliber"; sortSel.value = sortKey;
      query = (p.q || "").trim().toLowerCase(); search.value = p.q || "";
      seasonSel.value = p.season && seasonKeys.includes(p.season) ? p.season : "career";
      draw();
    },
  };
  draw();
}

// Drill-down with breadcrumb return: callers pass their own view id so Back goes where the
// user actually came from (design template 5). Grid -> detail inside the Players view is two
// sibling divs toggled with display:none, which preserves the grid's scroll position.
async function goSpotlight(playerId, fromView) {
  state.spotlightFrom = fromView || state.spotlightFrom || "players";
  writeHash(`player/${playerId}`, {}, { push: true });
  await activateTab("players");
  const grid = document.getElementById("players-grid");
  const detail = document.getElementById("players-detail");
  grid.style.display = "none";
  detail.style.display = "block";
  detail.innerHTML = "";
  window.scrollTo({ top: 0 });
  try {
    await buildSpotlight(playerId, detail);
  } catch (err) {
    detail.appendChild(el("div", { class: "card empty-state" }, `Couldn't load this player: ${err.message}`));
  }
}

function leaveSpotlight(silent = false) {
  const detail = document.getElementById("players-detail");
  if (!detail || detail.style.display === "none") return;
  detail.style.display = "none";
  document.getElementById("players-grid").style.display = "block";
  if (silent) return;  // the router is already taking us somewhere
  const back = state.spotlightFrom && state.spotlightFrom !== "players" ? state.spotlightFrom : "players";
  if (back !== "players") activateTab(back);
  syncHash(back);
}

function windowCard(label, w, baseline) {
  // Border tint vs the All card: instant "is this recent form or normal for them?"
  const diff = w.points_per_game - baseline.points_per_game;
  const cls = label === "All" ? "" : diff > 0.15 ? " scard-up" : diff < -0.15 ? " scard-dn" : "";
  return el("div", { class: `kpi-card scard${cls}` }, [
    el("div", { class: "label" }, label === "All" ? "All games" : `Last ${label.slice(1)}`),
    el("div", { class: "value-row" }, [el("div", { class: "value" }, w.points_per_game.toFixed(2)), el("span", { class: "muted small" }, "P/GP")]),
    el("div", { class: "muted small" }, `${w.goals}G ${w.assists}A · ${w.points} pts · ${w.gp} GP`),
  ]);
}

// The grade, decomposed: base (percentile-in-division, recency weighted) + persistence + WOWY.
function caliberBreakdown(c) {
  const row = (label, value, tip) => el("div", { class: "cb-row", "data-tip": tip || "" }, [el("span", { class: "muted" }, label), el("span", { class: "cb-val" }, value)]);
  const w = c.wowy;
  return el("div", { class: "cb" }, [
    row("Base (production in division, recency-weighted)", c.base_score.toFixed(2), TIPS.Caliber),
    row(`Persistence (${c.seasons_at_top_tier} season${c.seasons_at_top_tier === 1 ? "" : "s"} at top level)`, `+${c.persistence_bonus.toFixed(2)}`, TIPS.Persistence),
    row(w && c.wowy_adjustment != null ? `WOWY (${w.with_diff >= 0 ? "+" : ""}${w.with_diff.toFixed(2)} dressed / ${w.without_diff >= 0 ? "+" : ""}${w.without_diff.toFixed(2)} without, ${w.with_gp}/${w.without_gp} GP)` : "WOWY (not enough games without them)",
        c.wowy_adjustment != null ? `${c.wowy_adjustment >= 0 ? "+" : ""}${c.wowy_adjustment.toFixed(2)}` : "—", TIPS.WOWY),
    row("Caliber", strong(c.score.toFixed(2))),
  ]);
}

function vsUsCard(v) {
  if (!v || !v.games || !v.games.length) return null;
  const table = el("table", {}, [
    el("thead", {}, el("tr", {}, ["Date", "Season", "G", "A", "PTS", "Our result"].map((h) => el("th", {}, h)))),
    el("tbody", {}, [...v.games].reverse().map((g) => el("tr", { class: g.points >= 2 ? "row-hot" : g.points === 1 ? "row-warm" : "" }, [
      el("td", {}, g.date), el("td", {}, g.season_label), el("td", {}, String(g.goals)), el("td", {}, String(g.assists)),
      el("td", {}, strong(String(g.points))), el("td", {}, el("span", { class: `pill ${g.our_result === "W" ? "win" : g.our_result === "L" ? "loss" : "tie"}` }, g.our_result)),
    ]))),
  ]);
  return el("div", { class: "card" }, [el("div", { class: "sec" }, "Against Us"), el("div", { class: "table-scroll" }, table)]);
}

function situationalCard(sit) {
  if (!sit) return null;
  const per = sit.points_by_period;
  const rows = ["1", "2", "3", "OT"].filter((k) => k !== "OT" || per.OT).map((k) => ({ name: k === "OT" ? "OT" : `Period ${k}`, count: per[k] }));
  return el("div", { class: "card" }, [
    el("div", { class: "sec" }, "When they produce"),
    el("div", { class: "grid" }, [
      el("div", {}, [el("h3", {}, "Points by period"), barChart(rows, "count", "name")]),
      el("div", { class: "kpi-grid grid" }, [
        kpiCard("Late & close pts", String(sit.late_close_points)),
        kpiCard("PP points", String(sit.pp_points)),
        kpiCard("Game-winners", String(sit.game_winners)),
      ]),
    ]),
  ]);
}

function buildSpotlightChart(canvasId, log) {
  destroyChart(canvasId);
  const canvasEl = document.getElementById(canvasId);
  if (!canvasEl || typeof Chart === "undefined") return;
  ensureChartDefaults();
  // One bar per game, colored by the division it was played in, with a 10-game rolling P/GP
  // line on top. Every league's games are merged onto a single date-ordered axis (design
  // template: align onto one shared axis before charting).
  const labels = log.map((g) => g.date.slice(5));
  const pts = log.map((g) => g.pts);
  CH[canvasId] = new Chart(canvasEl.getContext("2d"), {
    data: {
      labels,
      datasets: [
        { type: "bar", data: pts, backgroundColor: log.map((g) => tierColor(g.tier)), borderRadius: 2, order: 2, label: "Points" },
        { type: "line", data: rollingAvg(pts, 10), borderColor: seriesColor(1), backgroundColor: seriesColor(1), borderWidth: 2.5, pointRadius: 0, tension: 0.3, order: 1, label: "10-game P/GP" },
      ],
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { display: false },
        title: { display: true, text: "Points per game, every league (bars colored by division)", font: { size: 10 } },
        tooltip: { callbacks: { title: (items) => { const g = log[items[0].dataIndex]; return `${g.date} · ${g.team} vs ${g.opponent}${g.level_label ? " · " + g.level_label : ""}`; } } },
      },
      scales: {
        x: { ticks: { maxTicksLimit: 10, autoSkip: true, font: { size: 9 } }, grid: { display: false } },
        y: { beginAtZero: true, ticks: { font: { size: 9 }, precision: 0 } },
      },
    },
  });
}

function buildLevelChart(canvasId, levels) {
  destroyChart(canvasId);
  const canvasEl = document.getElementById(canvasId);
  if (!canvasEl || typeof Chart === "undefined") return;
  ensureChartDefaults();
  CH[canvasId] = new Chart(canvasEl.getContext("2d"), {
    type: "bar",
    data: {
      labels: levels.map((l) => `${l.tier} (${l.gp} GP)`),
      datasets: [
        { label: "Player P/GP", data: levels.map((l) => l.points_per_game), backgroundColor: levels.map((l) => tierColor(l.tier)), borderRadius: 2 },
        { label: "Division avg", data: levels.map((l) => l.division_avg_ppg ?? 0), backgroundColor: "rgba(128,128,128,0.35)", borderRadius: 2 },
      ],
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: { legend: { display: true, labels: { boxWidth: 10, font: { size: 9 } } }, title: { display: true, text: "P/GP by division vs. that division's average", font: { size: 10 } } },
      scales: { x: { grid: { display: false }, ticks: { font: { size: 9 } } }, y: { beginAtZero: true, ticks: { font: { size: 9 } } } },
    },
  });
}

function buildSeasonChart(canvasId, seasons) {
  destroyChart(canvasId);
  const canvasEl = document.getElementById(canvasId);
  if (!canvasEl || typeof Chart === "undefined") return;
  ensureChartDefaults();
  CH[canvasId] = new Chart(canvasEl.getContext("2d"), {
    data: {
      labels: seasons.map((s) => s.season_label),
      datasets: [
        { type: "bar", data: seasons.map((s) => s.points), backgroundColor: "rgba(128,128,128,0.35)", borderRadius: 2, order: 2, label: "Points", yAxisID: "y" },
        { type: "line", data: seasons.map((s) => s.points_per_game), borderColor: seriesColor(1), backgroundColor: seriesColor(1), borderWidth: 2.5, pointRadius: 3, tension: 0.2, order: 1, label: "P/GP", yAxisID: "y1" },
      ],
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      plugins: { legend: { display: true, labels: { boxWidth: 10, font: { size: 9 } } }, title: { display: true, text: "Season by season (all teams that season)", font: { size: 10 } } },
      scales: {
        x: { grid: { display: false }, ticks: { font: { size: 9 }, maxTicksLimit: 8 } },
        y: { beginAtZero: true, position: "left", ticks: { font: { size: 9 }, precision: 0 } },
        y1: { beginAtZero: true, position: "right", grid: { display: false }, ticks: { font: { size: 9 } } },
      },
    },
  });
}

function stintTable(stints) {
  const cols = [
    { label: "Team", key: "team", render: (s) => el("span", { class: s.is_us ? "is-us" : "" }, s.team) },
    { label: "Season", key: "season_label", render: (s) => s.season_label },
    { label: "League", key: "league_label", render: (s) => s.league_label || "—" },
    { label: "Division", key: "_tier", sortValue: (s) => (s.tier ? s.tier.rung : -1), render: (s) => s.level_label ? el("span", { class: "tier-dot", style: `--tier:${tierColor(s.tier && s.tier.name)}` }, s.level_label.replace("Adult ", "")) : el("span", { class: "muted" }, "unranked") },
    { label: "GP", key: "gp", tip: TIPS.GP, render: (s) => String(s.gp) },
    { label: "G", key: "goals", tip: TIPS.G, render: (s) => String(s.goals) },
    { label: "A", key: "assists", tip: TIPS.A, render: (s) => String(s.assists) },
    { label: "PTS", key: "points", tip: TIPS.PTS, render: (s) => String(s.points) },
    { label: "P/GP", key: "points_per_game", tip: TIPS["P/GP"], render: (s) => s.points_per_game.toFixed(2) },
    { label: "PIM", key: "pims", tip: TIPS.PIM, render: (s) => String(s.pims) },
    {
      label: "Div. Rank", key: "_pct", tip: TIPS["Div. Rank"], sortValue: (s) => (s.rank ? s.rank.pct : -1),
      render: (s) => s.rank
        ? el("span", { class: `pct ${s.rank.pct >= 75 ? "pct-hi" : s.rank.pct < 25 ? "pct-lo" : ""}`,
            // The peer group is part of the number: #3/87 among all skaters and #3/6 among our own
            // defensemen are different claims, and only the title says which one this is.
            title: `${Math.round(s.rank.pct)}th percentile among ${s.rank.of} ${s.rank.peers || "skaters"} in this division` },
            `${Math.round(s.rank.pct)}th · #${s.rank.rank}/${s.rank.of}`)
        : el("span", { class: "muted" }, s.gp < 3 ? "< 3 GP" : "—"),
    },
  ];
  return sortableTable(cols, stints, "_first", -1);
}

async function buildSpotlight(playerId, container) {
  const p = await loadJSON(`players/${playerId}.json`);
  const c = p.caliber;

  container.appendChild(
    el("div", { class: "card" }, [
      el("div", { class: "bc" }, [
        el("a", { href: "#", onclick: (e) => { e.preventDefault(); leaveSpotlight(); } }, "‹ Back"),
        el("span", { class: "muted" }, " / Player Spotlight"),
      ]),
      el("div", { class: "sp-head" }, [
        el("div", {}, [
          el("div", { class: "sp-name" }, [p.name, " ", positionChip(p.position)]),
          teamChips(p.current_teams),
          pastTeamChips(p.past_teams),
          tenureLine(p),
        ]),
        el("div", { class: "sp-grade" }, [
          el("div", { class: "sec" }, "Caliber"),
          el("div", {}, [caliberBadge(c), " ", c ? trajectoryBadge(c.trajectory) : null]),
          c ? el("div", { class: "muted small" }, `score ${c.score.toFixed(2)} · ${c.graded_gp} graded GP · ${c.confidence} confidence`) : null,
        ]),
      ]),
      await (async () => { const [o, d] = await Promise.all([loadJSON("player_leaderboards.json"), loadJSON("division_leaderboards.json")]); return playerRankLine(playerId, o, d); })(),
      el("p", { class: "verdict" }, p.verdict),
      c ? el("details", { class: "cb-details" }, [el("summary", { class: "muted small" }, "How the grade is built"), caliberBreakdown(c)]) : null,
      p.is_ours ? null : vsUsLine(p.vs_us),
    ])
  );

  const w = p.windows;
  container.appendChild(
    el("div", { class: "card" }, [
      el("div", { class: "sec" }, "Production by level"),
      el("div", { class: "grid" }, [
        el("div", { class: "cw" }, el("canvas", { id: "spLevels" })),
        el("div", { class: "cw" }, el("canvas", { id: "spSeasons" })),
      ]),
      el("div", { class: "table-scroll", style: "margin-top:0.6rem" }, stintTable(p.stints.map((s) => ({ ...s, _first: s.first_date || "" })))),
      el("p", { class: "muted small" }, "Div. Rank is this player's P/GP percentile among every skater (3+ GP) in that division that season. Stints under 3 GP or in an unranked event don't count toward the grade."),
      el("div", { class: "sec", style: "margin-top:0.6rem" }, "Form — every league combined"),
      el("div", { class: "kpi-grid grid" }, [
        ...["L5", "L10", "L20", "All"].map((k) => windowCard(k, w[k], w.All)),
        p.plus_minus ? el("div", { class: "kpi-card", "data-tip": TIPS["+/-"] }, [
          el("div", { class: "label" }, "+/− (tagged)"),
          el("div", { class: "value-row" }, [el("div", { class: "value" }, `${p.plus_minus.plus_minus > 0 ? "+" : ""}${p.plus_minus.plus_minus}`)]),
          el("div", { class: "muted small" }, `${p.plus_minus.plus} for / ${p.plus_minus.minus} against · ${p.plus_minus.goals_tagged} goals tagged`),
        ]) : null,
      ]),
      el("div", { class: "spark-wrap", style: "margin-top:0.5rem" }, ["Momentum: ", momentumBadge(p.trend.momentum), " ", sparkSpan(p.trend.spark_svg)]),
    ])
  );

  const vs = p.is_ours ? null : vsUsCard(p.vs_us);
  if (vs) container.appendChild(vs);
  const sc = situationalCard(p.situational);
  if (sc) container.appendChild(sc);

  await ensureFilmSync();
  let showAll = false;
  const logWrap = el("div", { class: "table-scroll" });
  const logCard = el("div", { class: "card" }, [
    el("div", { class: "sec" }, "Game log"),
    el("div", { class: "legend" }, TIER_ORDER.filter((t) => p.levels.some((l) => l.tier === t)).map((t) =>
      el("span", { class: "legend-item" }, [el("span", { class: "legend-swatch", style: `background:${tierColor(t)}` }), t]))),
    el("div", { class: "cw cw-tall" }, el("canvas", { id: "spGames" })),
    logWrap,
  ]);
  const drawLog = () => {
  const recent = [...p.log].slice(showAll ? 0 : -15).reverse();
  const logTable = el("table", {}, [
    el("thead", {}, el("tr", {}, ["Date", "Team", "Opponent", "Division", "G", "A", "PTS", "PIM", "Film"].map((h) => el("th", {}, h)))),
    el("tbody", {}, recent.map((g) =>
      el("tr", { class: g.pts >= 2 ? "row-hot" : g.pts === 1 ? "row-warm" : "" }, [
        el("td", {}, g.date), el("td", { class: g.is_us ? "is-us" : "" }, g.team), el("td", {}, g.opponent),
        el("td", {}, g.level_label ? g.level_label.replace("Adult ", "") : el("span", { class: "muted" }, g.season_label)),
        el("td", {}, String(g.goals)), el("td", {}, String(g.assists)), el("td", {}, strong(String(g.pts))), el("td", {}, String(g.pims)),
        el("td", {}, filmLinkForGame(g.game_id) || ""),
      ]))),
  ]);
  logWrap.replaceChildren(logTable, p.log.length > 15 ? el("a", { href: "#", class: "small", style: "display:inline-block;margin-top:0.4rem", onclick: (e) => { e.preventDefault(); showAll = !showAll; drawLog(); } }, showAll ? "Show last 15" : `Show all ${p.log.length} games`) : null);
  };
  drawLog();
  container.appendChild(logCard);

  buildSpotlightChart("spGames", p.log);
  buildLevelChart("spLevels", p.levels);
  buildSeasonChart("spSeasons", p.seasons);
}

// Which players have a Spotlight file -- loaded once, shared by every view that links names.
async function ensureSpotlightIds() {
  if (state.spotlightIds) return;
  try {
    const index = await loadJSON("players_index.json");
    state.spotlightIds = new Set(index.map((r) => r.player_id));
  } catch {
    state.spotlightIds = new Set();
  }
}

// GF / GA by period, PP share, late-and-close record -- from situational.json, pooled over the
// team's seasons (name-matched, so a rename is handled by passing every alias).
async function whenGoalsHappenCard(teamNames, title) {
  let sit;
  try { sit = await loadJSON("situational.json"); } catch { return null; }
  const names = [].concat(teamNames);
  const acc = { games: 0, gf: { 1: 0, 2: 0, 3: 0, OT: 0 }, ga: { 1: 0, 2: 0, 3: 0, OT: 0 }, pp_gf: 0, pp_ga: 0, sh_gf: 0,
    lc_gf: 0, lc_ga: 0, lc_w: 0, lc_l: 0, fg_games: 0, fg_w: 0 };
  for (const teams of Object.values(sit)) for (const n of names) {
    const t = teams[n]; if (!t) continue;
    acc.games += t.games;
    for (const k of ["1", "2", "3", "OT"]) { acc.gf[k] += t.gf_by_period[k]; acc.ga[k] += t.ga_by_period[k]; }
    acc.pp_gf += t.pp_gf; acc.pp_ga += t.pp_ga; acc.sh_gf += t.sh_gf;
    acc.lc_gf += t.late_close_gf; acc.lc_ga += t.late_close_ga; acc.lc_w += t.late_close_w; acc.lc_l += t.late_close_l;
    acc.fg_games += t.first_goal_games; acc.fg_w += t.first_goal_w;
  }
  if (!acc.games) return null;
  const totalGf = Object.values(acc.gf).reduce((a, b) => a + b, 0), totalGa = Object.values(acc.ga).reduce((a, b) => a + b, 0);
  const rows = ["1", "2", "3", "OT"].filter((k) => k !== "OT" || acc.gf.OT || acc.ga.OT).map((k) => ({ name: k === "OT" ? "OT" : `Period ${k}`, gf: acc.gf[k], ga: acc.ga[k], diff: acc.gf[k] - acc.ga[k] }));
  const max = Math.max(1, ...rows.map((r) => Math.max(r.gf, r.ga)));
  const worst = [...rows].sort((a, b) => a.diff - b.diff)[0];
  const best = [...rows].sort((a, b) => b.diff - a.diff)[0];
  return el("div", { class: "card" }, [
    el("div", { class: "sec" }, title),
    el("div", { class: "grid" }, [
      el("div", {}, [
        el("h3", {}, "Goals for / against by period"),
        ...rows.map((r) => el("div", { class: "period-row" }, [
          el("div", { class: "name" }, r.name),
          el("div", { class: "period-bars" }, [
            el("div", { class: "bar-track" }, [el("div", { class: "bar-fill gf", style: `width:${Math.round(100 * r.gf / max)}%` })]),
            el("div", { class: "bar-track" }, [el("div", { class: "bar-fill ga", style: `width:${Math.round(100 * r.ga / max)}%` })]),
          ]),
          el("div", { class: "period-nums" }, [el("span", { class: "gf-n" }, String(r.gf)), " / ", el("span", { class: "ga-n" }, String(r.ga))]),
        ])),
        el("div", { class: "muted small", style: "margin-top:0.3rem" }, `Best period: ${best.name} (${best.diff >= 0 ? "+" : ""}${best.diff}) · worst: ${worst.name} (${worst.diff >= 0 ? "+" : ""}${worst.diff})`),
      ]),
      el("div", { class: "kpi-grid grid" }, [
        kpiCard("Late & close", `${acc.lc_w}-${acc.lc_l}`),
        kpiCard("Late & close goals", `${acc.lc_gf} for / ${acc.lc_ga} against`),
        kpiCard("Score first → win", acc.fg_games ? `${acc.fg_w}/${acc.fg_games}` : "—"),
        kpiCard("PP share of goals", totalGf ? `${Math.round(100 * acc.pp_gf / totalGf)}%` : "—"),
        kpiCard("PP share allowed", totalGa ? `${Math.round(100 * acc.pp_ga / totalGa)}%` : "—"),
      ]),
    ]),
  ]);
}

// The opponent's roster this season, graded -- the Players tab's scouting lens, dropped straight
// into the report for the next game so nobody has to go set the filters themselves.
async function opponentRosterCard(oppName) {
  let index = [];
  try { index = await loadJSON("players_index.json"); } catch { /* no spotlights built yet */ }
  let rows = index.filter((p) => (p.division_teams_now || []).includes(oppName));
  let note = "Everyone rostered for them this season, graded on everything they've ever played. Ranked by caliber — click a player for their full Spotlight.";
  if (!rows.length) {
    rows = index.filter((p) => (p.division_teams || []).includes(oppName));
    note = "No roster posted for this season yet — this is everyone who has skated for them in our division before.";
  }
  rows.sort((a, b) => (b.caliber ? b.caliber.score : -1) - (a.caliber ? a.caliber.score : -1) || b.points_per_game - a.points_per_game);

  const card = el("div", { class: "card" }, [el("div", { class: "sec" }, `Their Roster, Graded — ${oppName}`)]);
  if (!rows.length) {
    card.appendChild(el("p", { class: "empty-state" }, "No graded players found for this team yet."));
    return card;
  }

  const graded = rows.filter((p) => p.caliber);
  const avgScore = graded.length ? graded.reduce((a, p) => a + p.caliber.score, 0) / graded.length : null;
  const aboveD = graded.filter((p) => p.caliber.tier !== "D");
  const ringers = rows.filter((p) => p.league_mix && p.league_mix.d_pct < 50);
  const playsUp = rows.filter((p) => p.fit && p.fit.direction === "above");
  const killers = rows.filter((p) => p.vs_us && p.vs_us.gp >= 2 && p.vs_us.points_per_game >= 1).sort((a, b) => b.vs_us.points - a.vs_us.points);
  const summary = el("div", { class: "kpi-grid grid" }, [
    kpiCard("Skaters", String(rows.length)),
    kpiCard("Avg Caliber", avgScore != null ? `${avgScore.toFixed(2)} · ${caliberLabelFor(avgScore)}` : "—"),
    kpiCard("Grade C3 or better", String(aboveD.length)),
    kpiCard("Play mostly above D", String(ringers.length)),
    kpiCard("Producing above D", String(playsUp.length)),
  ]);
  card.appendChild(summary);
  card.appendChild(el("p", { class: "muted small" }, note));
  if (aboveD.length) {
    card.appendChild(el("p", { class: "verdict" }, [
      strong("Key on: "),
      aboveD.slice(0, 4).map((p) => `${p.name} (${p.caliber.label}${p.league_mix ? `, ${p.league_mix.d_pct}% in D` : ""})`).join(" · "),
    ]));
  }
  if (killers.length) {
    card.appendChild(el("p", { class: "verdict" }, [
      strong("They've hurt us: "),
      killers.slice(0, 4).map((p) => `${p.name} (${p.vs_us.goals}G ${p.vs_us.assists}A in ${p.vs_us.gp} vs us)`).join(" · "),
    ]));
  }
  card.appendChild(el("div", { class: "pgrid", style: "margin-top:0.6rem" }, rows.map((p, i) => {
    try { return playerCard(p, "scouting", i + 1); }
    catch (e) { console.error("playerCard failed for", p.name, e); return el("div", { class: "card", style: "color:var(--rd)" }, `Error rendering ${p.name}: ${e.message}`); }
  })));
  return card;
}

// Same band logic as spotlight.py's caliber_label, for a roster-average score computed client-side.
function caliberLabelFor(score) {
  const names = ["D", "C3", "C2", "C1", "B", "A"];
  let idx = 0;
  for (let i = 0; i < names.length; i++) if (Math.abs(i + 1 - score) < Math.abs(idx + 1 - score)) idx = i;
  const frac = score - (idx + 0.5);
  return `${frac < 0.33 ? "Entry-level" : frac < 0.67 ? "Solid" : "Top-end"} ${names[idx]}`;
}

// ---------------------------------------------------------------------------
// Metrics appendix -- every number on the site: what it means, how it's actually
// computed, and how to read it. Per the design template, a definition is not done
// until it carries the formula AND an interpretive benchmark, not just a name.
// ---------------------------------------------------------------------------

const METRIC_GROUPS = [
  {
    title: "Skater Stats",
    note: "Recomputed here from individual goals on each scoresheet — so a filed correction changes these.",
    rows: [
      { name: "GP", means: "Games this player was on the scoresheet roster for.", formula: "count of games", read: "Trend math needs at least 3." },
      { name: "G", means: "Goals scored.", formula: "count", read: "Compare against the division on League Outliers." },
      { name: "A1", means: "Primary assist — the pass that directly set up the goal.", formula: "count", read: "The cleaner read on playmaking." },
      { name: "A2", means: "Secondary assist — the pass before the primary.", formula: "count", read: "Noisier; awarded inconsistently." },
      { name: "A", means: "All assists.", formula: "A1 + A2", read: "Split it out when you care who actually made the play." },
      { name: "PTS", means: "Points — the standard scoring currency.", formula: "G + A1 + A2", read: "Counts a goal and an assist the same." },
      { name: "P/GP", means: "Points per game. The fair comparison when someone's missed nights.", formula: "PTS ÷ GP", read: "Around 1.00 is a point a night — strong at this level." },
      { name: "Hat", means: "Hat tricks.", formula: "games with 3 or more goals", read: "Rare enough that any at all is notable." },
      { name: "PIM", means: "Penalty minutes.", formula: "sum of this player's penalties", read: "20+ in a season is a habit, not bad luck." },
      { name: "+/−", means: "True plus/minus, from goals someone tagged on the film.", formula: "+1 on ice for an ES/SH goal for, −1 against; PP goals count for nobody", read: "Hover for coverage: a +3 over 6 tagged goals is a lot less than a +3 over 40." },
      { name: "Shots", means: "Shown only where the league bothered to fill them in.", formula: "as reported, never recomputed", read: "Usually blank — don't read into the gaps." },
    ],
  },
  {
    title: "Goalie Stats",
    note: "Taken straight from the league's own goalie table. Not recomputed here, and not touched by corrections.",
    rows: [
      { name: "GP", means: "Games played in net.", formula: "as reported", read: "Who's actually been carrying the crease." },
      { name: "W-L", means: "Record in games they started.", formula: "as reported", read: "Team-dependent — read it next to SV%." },
      { name: "GAA", means: "Goals against average — goals allowed per full game.", formula: "as reported", read: "Lower is better." },
      { name: "SV%", means: "Save percentage — share of shots stopped.", formula: "as reported", read: ".900 is roughly replacement here; .910+ is a problem for us." },
    ],
  },
  {
    title: "Team Stats",
    note: "These come from the league's standings table, not from our own goal-by-goal math — which is why a corrected goal moves a player's line but never the team's record.",
    rows: [
      { name: "W-L-T", means: "Record, with OT results split out where the league tracks them.", formula: "league standings", read: "The official version." },
      { name: "GF / GA", means: "Goals for and goals against.", formula: "league standings", read: "—" },
      { name: "Goal Diff", means: "The best single-number read on a team.", formula: "GF − GA", read: "Positive means we're outscoring the division." },
      { name: "PTS", means: "Standings points.", formula: "as the league awards them", read: "What actually decides position." },
      { name: "Streak", means: "Consecutive games with the same result, most recent first.", formula: "walk backward from the last game", read: "3+ either way is a real run." },
      { name: "Form", means: "Recent results pace — are we climbing or sliding?", formula: "W=2, T=1, L=0, then half-split", read: "Positive means trending up." },
    ],
  },
  {
    title: "Player Spotlight & Caliber",
    note: "Built from the league site's per-player career pages, which span every team and league on the site — so these include games played for other teams, in the other rink's adult league, and are NOT touched by our scoresheet corrections.",
    rows: [
      { name: "Stint", means: "One player on one team for one season.", formula: "a row of the career page, matched to a division via that season's standings", read: "The unit everything else is built from." },
      { name: "Ladder", means: "The one scale both adult leagues share.", formula: "D = 1, C3 = 2, C2 = 3, C1 = 4, B = 5, A = 6; Upper/Lower/Gold/Bronze splits ±0.25", read: "Combined divisions (A/B) sit halfway." },
      { name: "Div. Rank", means: "How the stint's P/GP ranked in its division that season.", formula: "percentile among every skater with 3+ GP in that division-season", read: "75th+ is a top-quarter producer there; under 25th is depth." },
      { name: "Stint rung", means: "What one stint says about caliber.", formula: "division rung + (percentile − 50) ÷ 50 × 0.75", read: "Dominating D (90th pct) ≈ a mid-C3 player; bottom of C3 ≈ a strong D player." },
      { name: "Caliber", means: "The grade on the badge.", formula: "GP-weighted mean of stint rungs, over stints with 3+ GP in a ranked division", read: "Bands are centered on each rung: Entry-level / Solid / Top-end say where in the band it lands." },
      { name: "Recency", means: "Newer stints count more.", formula: "stint weight = GP × 0.5^(age in days ÷ 730)", read: "A stint from two seasons ago counts half; the grade follows the player, not their history." },
      { name: "Persistence", means: "Kept on a roster at your top level, season after season.", formula: "+0.15 per extra season at the top tier, capped +0.30", read: "The only credit a stay-at-home D-man gets from a points-based grade — small on purpose." },
      { name: "WOWY", means: "With-or-without-you, from our division's games.", formula: "(team goal diff/GP dressed − without) clamped ±2, × 0.125", read: "Up to ±0.25 rungs. Needs 3+ games on each side; noisiest for players who never miss." },
      { name: "Trajectory", means: "Is their level moving?", formula: "caliber over last 365 days − caliber before that", read: "↗ / ↘ at a quarter rung or more." },
      { name: "vs Us", means: "Their line against our team only.", formula: "from our own box scores, corrections applied", read: "1+ P/GP over 2+ games is someone to shadow." },
      { name: "Late & close", means: "Goals with the game on the line.", formula: "3rd period or OT goals while the score was within one", read: "For teams: the record in games that had one. For players: points on them." },
      { name: "Confidence", means: "How much evidence is behind the grade.", formula: "graded GP: < 10 low · 10–29 medium · 30+ high", read: "A 'low' Top-end C3 is a hunch; a 'high' one is a fact." },
      { name: "Fit", means: "Grade vs. the division they're playing in now.", formula: "caliber − current division's rung; ≥ +0.5 plays up · ≤ −0.5 depth", read: "'Plays up' is your promotion list; 'depth' is who's still finding it at this level." },
      { name: "Windows", means: "Form over the last 5 / 10 / 20 games, every league merged.", formula: "trailing counts on the date-ordered game log", read: "A card tinted green/red is more than 0.15 P/GP off their all-games rate." },
      { name: "Tenure", means: "How long they've been in the system.", formula: "first game date → latest, any league; seasons = distinct seasons rostered", read: "A 1-season player's grade is thin evidence, whatever the confidence letter says." },
      { name: "League %", means: "How much of their hockey is our league / D.", formula: "games in BH Adult ÷ all games; games in any D division ÷ all games", read: "A low D% on a D roster is a ringer — check the Spotlight." },
      { name: "Position", means: "F or D.", formula: "hand-entered in data/positions.json — the league site records none", read: "Grades are production-based, so rank D against D with the position filter; 'Unknown' means nobody has filled it in yet." },
    ],
  },
  {
    title: "Trend & Momentum",
    note: "The analytical core. Every trend on the site is self-referential — a player is measured against their own recent self, never against a league baseline.",
    rows: [
      { name: "Window", means: "How far back every trend on this site looks.", formula: "last 10 games of the current season", read: "It stops at the season break — never averages two seasons, or two divisions, into one trend." },
      { name: "Sparkline", means: "The little line next to a name.", formula: "the same window", read: "Green rising, red falling, grey flat." },
      { name: "Half-split", means: "Is this player improving inside that window?", formula: "mean(2nd half) − mean(1st half)", read: "Needs no baseline and no model. Blind to order inside each half, so a spike early in the second half still counts." },
      { name: "Momentum", means: "The composite that sorts every leaderboard by default.", formula: "half-split(PTS) + 0.25 × half-split(G)", read: "Points lead; finishing is a lower-weight support signal." },
      { name: "Hot / Steady / Cold", means: "The three badge bands.", formula: "swing ≥ max(0.50, half the player’s own P/GP)", read: "Judged against themselves: a 2.0/gm scorer has to move a full point, a 0.4/gm skater half of one." },
      { name: "Enough games", means: "When it refuses to call a direction.", formula: "3 games on each side of the split", read: "Under 6 games in the window it says so instead of publishing a number off one or two nights." },
      { name: "Inactive ⏸", means: "The window has closed.", formula: "last game > 45 days before the division’s most recent one", read: "Shown instead of a direction — the old stretch is over, so no claim is made." },
    ],
  },
  {
    title: "League Lowdown",
    note: "The two reading cards at the bottom of Overview. The week card is built from our own division's box scores, so it is game by game. The league card can only be season totals plus a stored weekly snapshot, because the league site publishes no game dates outside our division.",
    rows: [
      { name: "This week", means: "Which division games the week card covers.", formula: "the trailing 7 days; if that holds fewer than 3 games it reaches back over whole game dates until it does, stopping at 21", read: "The header says “last N division games” when it had to reach, so a quiet stretch is never dressed up as a busy week." },
      { name: "Final week", means: "An archived season's own last 7 days.", formula: "shown when the season's most recent game is more than 21 days old", read: "The card is history at that point, not a current read." },
      { name: "Movers", means: "Rank change across the week, and points banked.", formula: "the table replayed at the window's start against the table now, both ordered points → regulation wins → goal differential", read: "A team can drop without playing — someone below them banked points. Ties are ordered the dashboard's way, not the league site's, whose own tie order its published columns do not explain." },
      { name: "Spread", means: "How close a division's race is.", formula: "population standard deviation of points per game, teams with 3+ GP only", read: "Lower is tighter. Per game because games played inside one division currently range 2 to 6." },
      { name: "G/GM", means: "How much a division scores.", formula: "division goals ÷ division games played, per team", read: "Compare divisions, not teams." },
      { name: "Margin", means: "How lopsided the average game is.", formula: "mean of each team's |goal differential| ÷ GP", read: "A division of blowouts runs high even when the points look level." },
      { name: "Week-over-week", means: "What changed in another division since last week.", formula: "tonight's stored snapshot minus the stored one 5–10 days old", read: "Absent until a week of snapshots exists. A player below last week's top-25-per-division cap is skipped rather than credited with their whole season." },
      { name: "League leaders", means: "Scoring and hat-trick leaders across every division.", formula: "the site's top-100-per-division tables, 3+ GP to be crowned", read: "Counts like “hat tricks league-wide” use every row; only the leader needs the games floor, so one fill-in with 4 points can't top the league." },
    ],
  },
];

function metricRow(m) {
  return el("div", { class: "metric-row" }, [
    el("div", { class: "m-name" }, m.name),
    el("div", {}, [el("span", { class: "ml" }, "Means"), m.means]),
    el("div", { class: "m-formula" }, [el("span", { class: "ml" }, "Formula"), m.formula]),
    el("div", {}, [el("span", { class: "ml" }, "Read it as"), m.read]),
  ]);
}

function renderMetrics() {
  const view = document.getElementById("help-body");
  if (view.childElementCount) return;

  for (const group of METRIC_GROUPS) {
    const card = el("div", { class: "card" }, [
      el("div", { class: "sec" }, group.title),
      group.note ? el("p", { class: "muted small" }, group.note) : null,
      el("div", { class: "metric-row metric-head" }, [
        el("div", {}, "Metric"), el("div", {}, "Means"), el("div", {}, "Formula"), el("div", {}, "Read it as"),
      ]),
      ...group.rows.map(metricRow),
    ]);
    view.appendChild(card);
  }

  view.appendChild(
    el("div", { class: "card" }, [
      el("div", { class: "sec" }, "How the Data Works"),
      el("ul", { class: "keys-list", style: "margin-top:0.5rem" }, [
        el("li", {}, [strong("Source. "), "Every number starts as a scrape of the league's own scoresheets and standings, refreshed automatically each night. Nobody types anything in."]),
        el("li", {}, [strong("Two different ledgers. "), "Skater stats are rebuilt goal by goal from the scoresheets. Team records, PIM totals and goalie lines are shown exactly as the league's standings report them. The two can disagree — the league's table is the official one."]),
        el("li", {}, [strong("Corrections. "), "The scoresheets have mistakes in them: wrong scorer, missing assist. “Suggest a fix” on the Games tab files one, and it's applied as a layer on top of the raw scrape, which is never edited. That means every fix is reversible, and a corrected goal carries a ✎ marker with the reason."]),
        el("li", {}, [strong("Game film. "), "Videos come from our YouTube playlist, matched to games by the “Game #” tag in each description — so tagging a new upload is all it takes to make it show up here. The ▶ links on goals come from watching the scoreboard on the film: the score changing is the goal, so each link starts just before the change. The camera pans away from the board at times, so a link can be early by up to the length of that gap, never late."]),
        el("li", {}, [strong("Rink sessions. "), "Stick & Puck and adult pick-up on the Schedule calendar come from the rink's own booking system, filtered to just the skates you can actually show up to."]),
      ]),
    ])
  );
}

// ---------------------------------------------------------------------------
// Tab wiring
// ---------------------------------------------------------------------------

const renderers = {
  overview: renderOverview,
  scouting: renderScouting,
  players: renderPlayers,
  games: renderGames,
};

function activateTab(name) {
  for (const btn of document.querySelectorAll("nav.tabs button")) btn.classList.toggle("active", btn.dataset.view === name);
  for (const section of document.querySelectorAll("section.view")) section.classList.toggle("active", section.id === `view-${name}`);
  if (!state[name]) {
    // Lazy-build on first visit; keep the promise so a drill-in (goSpotlight) can await the build.
    state[name] = renderers[name]().catch((err) => {
      document.getElementById(`view-${name}`).innerHTML = `<div class="card empty-state">Couldn't load data: ${err.message}</div>`;
    });
  }
  return state[name];
}

// ---------------------------------------------------------------------------
// URL router: the hash IS the view, so a copied link lands someone on the same tab, with the same
// filters, spotlight or box score open. Forms: #players?scope=league&pos=D&team=X&now=0&sort=ppg&q=
// #player/1523 (spotlight) · #games?game=7718 (box score) · #leaderboards?scope=division&season=12
// Each renderer that has state registers state.routes[view] = { apply(params), params() }.
// ---------------------------------------------------------------------------
state.routes = {};
state.routing = false;  // true while applying a URL, so the views' own writes don't fight it

function parseHash() {
  const raw = location.hash.replace(/^#/, "");
  if (!raw) return { view: "overview", params: {} };
  const [path, query = ""] = raw.split("?");
  const params = Object.fromEntries(new URLSearchParams(query));
  const m = path.match(/^player\/(\d+)$/);
  if (m) return { view: "player", params: { id: m[1] } };
  return { view: renderers[path] ? path : "overview", params };
}

function writeHash(view, params = {}, { push = false } = {}) {
  if (state.routing) return;
  const clean = Object.entries(params).filter(([, v]) => v != null && v !== "" && v !== false);
  const q = new URLSearchParams(clean.map(([k, v]) => [k, v === true ? "1" : String(v)])).toString();
  const next = `#${view}${q ? "?" + q : ""}`;
  if (next === location.hash) return;
  (push ? history.pushState : history.replaceState).call(history, null, "", next);
}

// Views call this after any filter change; the hash tracks the live state of whichever tab is up.
function syncHash(view) {
  const r = state.routes[view];
  if (r && r.params) writeHash(view, r.params());
}

async function route() {
  const { view, params } = parseHash();
  state.routing = true;
  try {
    if (view === "player") {
      await goSpotlight(Number(params.id), state.spotlightFrom || "players");
    } else {
      leaveSpotlight(true);
      await activateTab(view);
      const r = state.routes[view];
      if (r && r.apply) await r.apply(params);
    }
  } finally {
    state.routing = false;
  }
}

document.getElementById("tabs").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-view]");
  if (!btn) return;
  leaveSpotlight(true);
  activateTab(btn.dataset.view);
  const r = state.routes[btn.dataset.view];
  writeHash(btn.dataset.view, r && r.params ? r.params() : {}, { push: true });
});
window.addEventListener("hashchange", route);

// "Copy link": the URL already describes the view, so sharing is one click.
const shareBtn = document.getElementById("share-link");
if (shareBtn) shareBtn.addEventListener("click", async () => {
  const url = location.href;
  try { await navigator.clipboard.writeText(url); } catch { window.prompt("Copy this link:", url); return; }
  const was = shareBtn.textContent;
  shareBtn.textContent = "Link copied ✓";
  shareBtn.classList.add("done");
  setTimeout(() => { shareBtn.textContent = was; shareBtn.classList.remove("done"); }, 1600);
});

initTooltipSystem();
document.getElementById("help-btn").addEventListener("click", () => { renderMetrics(); document.getElementById("help").showModal(); });
route();

loadJSON("meta.json")
  .then((m) => {
    const d = new Date(m.generated_at);
    document.getElementById("stamp").textContent = `Updated ${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  })
  .catch(() => {});
