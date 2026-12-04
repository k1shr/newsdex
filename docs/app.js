// newsdex — front end. Reads data/news.json (written by the GitHub Action).
// Everything personal (saved, votes, read, filters, theme) stays in this browser's localStorage.
// Headlines are untrusted: feed data is only ever written with textContent, never innerHTML.

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const THEMES = ["phosphor", "amber", "tokyo", "paper"];
const THEME_BG = { phosphor: "#050806", amber: "#080502", tokyo: "#13131c", paper: "#f1ede2" };
const GLYPH = { sec: "[!]", ctf: "flag{}", ai: "∇", linux: ">_", tech: "</>", stocks: "₹↗", chennai: "MAA", nellai: "TEN", world: "(@)", labs: "htb", geo: "GEO", chess: "♞", sci: "λ", dev: "{ }" };
const THREATS = ["low", "guarded", "elevated", "high", "severe"];
const THREAT_COL = ["var(--ok)", "var(--acc2)", "var(--warn)", "var(--crit)", "var(--crit)"];
const SWIPE_AT = 90;
const DAY = 86400000;
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

// ---------- storage (wrapped: can be blocked in private mode) ----------
const store = {
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem("newsdex." + key)) ?? fallback; } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem("newsdex." + key, JSON.stringify(value)); } catch {}
  },
};

const state = {
  data: { articles: [], topics: [] },
  topic: store.get("topic", "All"),
  min: store.get("min", 5),
  sort: store.get("sort", "latest"),
  hideRead: store.get("hideRead", false),
  homeAll: store.get("homeAll", false), // false = curated front page, true = every story
  compact: store.get("compact", false),
  crt: store.get("crt", true),
  theme: THEMES.includes(store.get("theme")) ? store.get("theme") : "phosphor",
  q: "",
  saved: store.get("saved", {}),   // id -> article
  votes: store.get("votes", {}),   // id -> {vote, title, summary, topic, score, source, tags, ts}
  read: store.get("read", {}),     // id -> timestamp (ms)
  lastSeen: store.get("lastSeen", null),
  hidden: store.get("hiddenTopics", []), // topic names this device doesn't want to see
  loadedAt: 0,
  view: "feed",
  kIndex: -1,
  sel: null, // id of the story open in the inspector
};

// ---------- helpers ----------
const since = (iso) => (ago(iso) === "now" ? "just now" : `${ago(iso)} ago`);
function ago(iso) {
  const s = (Date.now() - new Date(iso)) / 1000;
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

function dayLabel(iso) {
  const d = new Date(iso);
  const diff = Math.round((new Date(new Date().toDateString()) - new Date(d.toDateString())) / DAY);
  if (diff <= 0) return "today";
  if (diff === 1) return "yesterday";
  return d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" }).toLowerCase();
}

function topicMeta() {
  const d = state.data;
  if (Array.isArray(d.topicMeta) && d.topicMeta.length) return d.topicMeta;
  return d.topics.map((name) => ({ name, short: name.toLowerCase().split(/[^a-z]/)[0] || name }));
}
function topicIndex(name) { return topicMeta().findIndex((t) => t.name === name); }
function topicColor(name) {
  const i = topicIndex(name);
  return i === -1 ? "var(--mut)" : `var(--t${i % 14})`;
}
function shortName(name) {
  const t = topicMeta().find((t) => t.name === name);
  return t ? t.short : (name || "other").toLowerCase();
}
const isSec = (name) => shortName(name) === "sec" || /secur/i.test(name || "");

const scoreClass = (s) => (s >= 9 ? "s-crit" : s >= 7 ? "s-imp" : s >= 5 ? "s-mid" : "s-low");
function scoreBar(score, showNum = true) {
  const b = el("span", "bar " + scoreClass(score));
  b.title = `score ${score}/10`;
  b.append(el("span", "on", "█".repeat(score)), el("span", "off", "░".repeat(10 - score)));
  if (showNum) b.append(el("b", null, String(score)));
  return b;
}

// A summary that mostly repeats the headline wastes space: hide it.
function usefulSummary(a) {
  const words = (t) => new Set((t || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 2));
  const s = words(a.summary), t = words(a.title);
  if (!s.size) return "";
  let inTitle = 0;
  for (const w of s) if (t.has(w)) inTitle++;
  return inTitle / s.size >= 0.6 ? "" : a.summary;
}

const isNew = (a) => state.lastSeen && a.fetched > state.lastSeen;
const isRead = (a) => !!state.read[a.id];
const safeUrl = (u, httpsOnly = false) => (httpsOnly ? /^https:\/\//i : /^https?:\/\//i).test(u || "");
const aiMode = () => state.data.ai?.mode || (state.data.articles.some((a) => a.by === "ai") ? "llm" : "keywords");

let toastTimer;
function toast(msg, action) {
  const t = $("toast"), span = t.querySelector("span"), btn = t.querySelector("button");
  span.textContent = msg;
  btn.hidden = !action;
  if (action) {
    btn.textContent = action.label;
    btn.onclick = () => { action.fn(); t.classList.remove("show"); };
  }
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), action ? 4000 : 1800);
}

// ---------- theme / crt ----------
function applyTheme() {
  document.documentElement.dataset.theme = state.theme;
  document.documentElement.classList.toggle("no-crt", !state.crt);
  document.querySelector('meta[name="theme-color"]').content = THEME_BG[state.theme];
  document.querySelectorAll("#theme-list button").forEach((b) =>
    b.classList.toggle("on", b.dataset.theme === state.theme));
  $("crt").checked = state.crt;
}
document.querySelectorAll("#theme-list button").forEach((b) => {
  b.onclick = () => { state.theme = b.dataset.theme; store.set("theme", state.theme); applyTheme(); };
});
$("crt").onchange = (e) => { state.crt = e.target.checked; store.set("crt", state.crt); applyTheme(); };
function tickClock() {
  $("clock").textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}
tickClock();
setInterval(tickClock, 15000);

// ---------- data ----------
async function load() {
  $("refresh").classList.add("spin");
  if (!state.data.articles.length) boot();
  try {
    const res = await fetch("data/news.json", { cache: "no-store" });
    if (!res.ok) throw new Error(res.status);
    const data = await res.json();
    data.articles = (Array.isArray(data.articles) ? data.articles : []).filter((a) => !isVideo(a));
    data.topics = Array.isArray(data.topics) ? data.topics : [];
    state.data = data;
    state.loadedAt = Date.now();
    customLoaded = false; // re-read your feeds too (statuses may have changed)
  } catch {
    toast("offline — showing cached copy");
  }
  $("refresh").classList.remove("spin");
  pruneRead();
  renderAll();
  store.set("lastSeen", new Date().toISOString()); // next visit: newer stories get NEW
}

function pruneRead() {
  const cutoff = Date.now() - 10 * DAY;
  let changed = false;
  for (const [id, ts] of Object.entries(state.read)) {
    if (ts < cutoff) { delete state.read[id]; changed = true; }
  }
  if (changed) store.set("read", state.read);
}

const visibleTopic = (name) => !state.hidden.includes(name);

function matches(a) {
  if (!visibleTopic(a.topic)) return false;
  if (a.score < state.min) return false;
  if (state.hideRead && isRead(a)) return false;
  if (state.q) {
    const hay = `${a.title} ${a.summary || ""} ${a.why || ""} ${a.source} ${(a.tags || []).join(" ")}`.toLowerCase();
    if (!hay.includes(state.q)) return false;
  }
  return true;
}

// ---------- home: a curated front page ----------
// Each topic competes for a few slots (config.json -> topics[].home {min_score, max}).
// Topics marked `section` (World) never mix into the list; they get their own block.
const HOME_HOURS = 72;
const homeRule = (name) => topicMeta().find((t) => t.name === name)?.home || { min_score: 7, max: 3 };
const curated = () => state.topic === "All" && !state.q && !state.homeAll;

function topPerTopic(filter, hours) {
  const since = new Date(Date.now() - hours * 3600e3).toISOString();
  const byTopic = {};
  for (const a of state.data.articles) {
    if (a.published < since || a.topic === "Other" || !visibleTopic(a.topic)) continue;
    if ((state.hideRead && isRead(a)) || state.votes[a.id]?.vote === -1) continue;
    const r = homeRule(a.topic);
    if (!filter(r) || a.score < Math.max(r.min_score ?? 7, state.min)) continue;
    (byTopic[a.topic] ||= []).push(a);
  }
  const picked = [];
  for (const [t, list] of Object.entries(byTopic)) {
    list.sort((a, b) => b.score - a.score || b.published.localeCompare(a.published));
    let n = 0;
    for (const a of list) {
      if (n >= (homeRule(t).max ?? 3)) break;
      if (picked.some((p) => sameStory(p, a))) continue; // same event from another outlet
      picked.push(a);
      n++;
    }
  }
  return picked;
}

// Same event from two outlets? They must share a distinctive term (an AI tag like "cacti",
// or a token with digits like "gpt-6.2" / "27.04") AND overlap in other specific words.
// Tested on 322 real stories: 10/11 flagged pairs were true duplicates.
const STOP = new Set("the a an of to in on for and with by from at as is are was be new via how why what after over into its it this that can".split(" "));
const GENERIC = new Set("hacked hack stolen source code cloud driver support gains prices price stock stocks buy top best critical flaw flaws vulnerability vulnerabilities exploited exploit attack attacks attackers hackers hacker zero-day 0day rce cve patch patches security update updates malware ransomware breach data linux windows ai llm release released ctf india chennai stocks market".split(" "));
function words(t) {
  return new Set((t || "").toLowerCase().replace(/[^a-z0-9 .-]/g, " ").split(/\s+/)
    .map((w) => w.replace(/^[.-]+|[.-]+$/g, "")).filter((w) => w.length > 2 && !STOP.has(w)));
}
function distinct(a) {
  const d = new Set((a.tags || []).map((t) => t.toLowerCase()).filter((t) => !GENERIC.has(t)));
  for (const w of words(a.title)) if (/\d/.test(w) && !/^20\d\d$/.test(w)) d.add(w);
  return d;
}
function sameStory(a, b) {
  const da = distinct(a), db = distinct(b);
  const titleA = words(a.title), titleB = words(b.title);
  let key = false;
  for (const d of da) if (db.has(d) || titleB.has(d)) key = true;
  for (const d of db) if (titleA.has(d)) key = true;
  if (!key) return false;
  // Beyond the shared name, the headlines must overlap in specifics, not just "linux"/"hacked".
  let common = 0;
  for (const w of titleA) if (titleB.has(w) && !GENERIC.has(w)) common++;
  const size = (set) => [...set].filter((w) => !GENERIC.has(w)).length || 1;
  return common >= 3 || (common >= 2 && common / Math.min(size(titleA), size(titleB)) >= 0.25);
}
const homeList = () => topPerTopic((r) => !r.section, HOME_HOURS)
  .sort((a, b) => b.published.localeCompare(a.published));
const worldList = () => topPerTopic((r) => r.section, 48)
  .sort((a, b) => b.score - a.score || b.published.localeCompare(a.published));

const sorters = {
  top: (a, b) => b.score - a.score || b.published.localeCompare(a.published),
  wow: (a, b) => (b.wow || 0) - (a.wow || 0) || b.score - a.score,
};
function feedList() {
  if (curated()) {
    const list = homeList();
    if (sorters[state.sort]) list.sort(sorters[state.sort]);
    return list;
  }
  const list = state.data.articles.filter(
    (a) => (state.topic === "All" || a.topic === state.topic) && matches(a));
  if (sorters[state.sort]) list.sort(sorters[state.sort]);
  return list;
}

// The best unread story from the last ~36h, shown big at the top.
function pickHero(list) {
  if (state.q || state.sort !== "latest") return null;
  const since = new Date(Date.now() - 1.5 * DAY).toISOString();
  return list
    .filter((a) => a.score >= 7 && a.published >= since && !isRead(a) && state.votes[a.id]?.vote !== -1)
    .sort((a, b) => b.score - a.score || b.published.localeCompare(a.published))[0] || null;
}

// ---------- rendering ----------
function renderAll() {
  renderOwner();
  renderTopicToggles();
  renderStatus();
  renderTopics();
  renderFilterButton();
  renderSide();
  renderFeed();
  if (state.view === "saved") renderSaved();
  renderSavedBadge();
  renderSettings();
}

function renderCmd() {
  const parts = [];
  if (state.topic !== "All") parts.push(`--topic=${shortName(state.topic)}`);
  parts.push(`--min=${state.min}`);
  if (state.sort === "top") parts.push("--sort=score");
  if (state.hideRead) parts.push("--unread");
  if (state.topic === "All" && !state.homeAll && !state.q) parts.unshift("--wow");
  if (state.q) parts.push(`| grep -i "${state.q}"`);
  if (state.hidden.length) parts.push(`--hide=${state.hidden.map(shortName).join(",")}`);
  $("cmd-args").textContent = parts.join(" ") + " ";
}

function renderStatus() {
  renderCmd();
  const { updated, articles } = state.data;
  const s = $("status");
  s.textContent = "";
  if (!updated) {
    s.append(el("span", "warn", "[WARN]"), " no data yet — run the GitHub Action once");
    return;
  }
  const day = new Date(Date.now() - DAY).toISOString();
  const fresh = articles.filter(isNew).length;
  const crit = articles.filter((a) => a.score >= 9 && a.published >= day).length;
  const ai = aiMode() === "llm";
  s.append(el("span", ai ? "ok" : "warn", ai ? "[ OK ]" : "[WARN]"), ` ${articles.length} stories`);
  if (fresh) s.append(" · ", el("span", "hi", `${fresh} new`));
  if (crit) s.append(" · ", el("span", "warn", `${crit} critical`));
  const mode = aiMode();
  s.append(" · ", el("span", ai ? null : "warn",
    ai ? `ai: ${state.data.ai?.model || "llm"}` : mode === "error" ? "ai: error" : "ai: offline"));
  s.append(el("span", "dim", ` · synced ${since(updated)}`));
}

function renderTopics() {
  const box = $("topics");
  box.textContent = "";
  const names = ["All", ...state.data.topics.filter(visibleTopic), "Other"];
  if (!names.includes(state.topic)) state.topic = "All";
  names.forEach((name, i) => {
    const n = name === "All" && !state.homeAll && !state.q ? wowFeed().length
      : state.data.articles.filter((a) => (name === "All" || a.topic === name) && matches(a)).length;
    if (name === "Other" && !n) return;
    const b = el("button");
    b.setAttribute("role", "tab");
    b.setAttribute("aria-selected", name === state.topic);
    b.title = name;
    if (name !== "All") b.style.setProperty("--tc", topicColor(name));
    b.append(el("span", "n", `${i}:`), name === "All" ? (state.homeAll ? "all" : "home") : shortName(name), el("span", "c", n));
    b.classList.toggle("on", name === state.topic);
    b.onclick = () => setTopic(name);
    box.append(b);
  });
  box.querySelector(".on")?.scrollIntoView({ inline: "center", block: "nearest" });
  renderCmd();
}

function setTopic(name) {
  state.topic = name;
  store.set("topic", name);
  const swap = () => { renderTopics(); renderFeed(); };
  if (document.startViewTransition && !reducedMotion) document.startViewTransition(swap); else swap();
  const bar = document.querySelector(".tmux");
  if (scrollY > bar.offsetTop) scrollTo({ top: bar.offsetTop, behavior: "smooth" });
}

function renderFilterButton() {
  const custom = state.min !== 5 || state.sort !== "latest" || state.hideRead || state.homeAll;
  $("filter-btn").classList.toggle("active", custom);
  $("filter-label").textContent = `≥${state.min}${state.sort === "top" ? " ↓score" : state.sort === "wow" ? " ↓wow" : ""}${state.hideRead ? " unread" : ""}${state.homeAll ? " all" : ""}`;
}

function renderOwner() {
  const owner = String(state.data.app?.owner || "you").slice(0, 24);
  document.querySelectorAll(".who").forEach((w) => (w.textContent = owner));
}

function renderTopicToggles() {
  const box = $("topic-toggles");
  box.textContent = "";
  topicMeta().forEach((t) => {
    const lab = el("label", "toggle");
    lab.style.setProperty("--tc", topicColor(t.name));
    const cb = el("input");
    cb.type = "checkbox";
    cb.checked = visibleTopic(t.name);
    cb.onchange = () => {
      state.hidden = cb.checked ? state.hidden.filter((h) => h !== t.name) : [...state.hidden, t.name];
      store.set("hiddenTopics", state.hidden);
      renderTopics();
      renderRadar();
      renderFeed();
      renderCmd();
    };
    const n = state.data.articles.filter((a) => a.topic === t.name).length;
    lab.append(cb, el("span", "nm", t.short), el("span", "ct", `${t.name} · ${n}`));
    box.append(lab);
  });
}

// Where friends can fork this: derived from the GitHub Pages URL (user.github.io/repo/).
function repoUrl() {
  const m = location.hostname.match(/^([^.]+)\.github\.io$/);
  const repo = location.pathname.split("/").filter(Boolean)[0];
  return m && repo ? `https://github.com/${m[1]}/${repo}#make-your-own-newsdex` : null;
}
$("share-app").onclick = async () => {
  const url = location.origin + location.pathname;
  const text = "newsdex — AI-filtered niche news (security, linux, AI…). Hide topics you don't need in config.";
  try {
    if (navigator.share) await navigator.share({ title: "newsdex", text, url });
    else { await navigator.clipboard.writeText(url); toast("link copied"); }
  } catch {}
};
if (repoUrl()) $("howto").href = repoUrl(); else $("howto").hidden = true;

// ---------- story inspector ----------
// Desktop: lives in the right column (like a mail client); phones: slides up as a sheet.
const wide = () => matchMedia("(min-width: 1040px)").matches;

function openDetail(a) {
  state.sel = a.id;
  document.querySelectorAll(".card.selected, .wow-card.selected").forEach((c) => c.classList.remove("selected"));
  document.querySelectorAll(`.card[data-id="${a.id}"], .wow-card[data-id="${a.id}"]`).forEach((c) => c.classList.add("selected"));
  const box = $("detail");
  box.textContent = "";
  box.style.setProperty("--tc", topicColor(a.topic));

  const head = el("div", "pane-h");
  const left = el("span");
  left.append(el("span", "ps1", "❯"), el("b", null, `inspect ${a.id.slice(0, 7)}`));
  const close = el("button", "x-btn", "esc ✕");
  close.onclick = closeDetail;
  head.append(left, close);

  const body = el("div", "pane-b");
  const meta = el("div", "d-meta");
  meta.append(el("span", "topic", shortName(a.topic)), scoreBar(a.score));
  if ((a.wow || 0) >= 5) meta.append(el("span", "wow-badge", `⚡${a.wow}`));
  meta.append(el("span", "age", ago(a.published)));
  const media = el("div", "thumb d-thumb");
  if (safeUrl(a.image, true)) {
    const img = el("img");
    img.alt = "";
    img.referrerPolicy = "no-referrer";
    img.src = a.image;
    img.onerror = () => img.replaceWith(genThumb(a, true));
    media.append(img);
  } else media.append(genThumb(a, true));

  const title = el("a", "d-title", a.title);
  if (safeUrl(a.link)) { title.href = a.link; title.target = "_blank"; title.rel = "noopener noreferrer"; }

  body.append(meta, media, title);
  const sum = usefulSummary(a);
  if (sum) { const p = el("p", "d-sum"); p.append(el("span", "pfx", a.by === "ai" ? "ai›" : "rss›"), sum); body.append(p); }
  if (a.why) { const p = el("p", "d-why"); p.append(el("span", "pfx", "#"), a.why); body.append(p); }
  if (a.tags?.length) { const t = el("div", "tags"); a.tags.forEach((x) => t.append(tagButton(x))); body.append(t); }

  const src = el("p", "d-src");
  src.append("src: ", el("b", null, a.source), " · " + new Date(a.published).toLocaleString(undefined,
    { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }));
  body.append(src);

  const acts = el("div", "d-acts");
  const openBtn = el("a", "btn primary", "open article ↗");
  if (safeUrl(a.link)) { openBtn.href = a.link; openBtn.target = "_blank"; openBtn.rel = "noopener noreferrer"; }
  const markRead = () => { state.read[a.id] = Date.now(); store.set("read", state.read);
    document.querySelectorAll(`[data-id="${a.id}"]`).forEach((c) => c.classList.add("read")); };
  openBtn.addEventListener("click", markRead);
  title.addEventListener("click", markRead);
  const act = (label, fn) => { const b = el("button", "btn", label); b.onclick = () => { fn(); openDetail(a); }; return b; };
  const card = document.querySelector(`.card[data-id="${a.id}"], .wow-card[data-id="${a.id}"]`);
  const saved = !!state.saved[a.id], v = state.votes[a.id]?.vote;
  acts.append(openBtn,
    act(saved ? "★ saved" : "☆ save", () => card ? card._actions.save() : null),
    act(v === 1 ? "▲ useful" : "▲", () => card?._actions.up()),
    act(v === -1 ? "▼ noise" : "▼", () => card?._actions.down()));
  body.append(acts);

  // Same event from other outlets
  const related = state.data.articles.filter((b) => b.id !== a.id && sameStory(a, b));
  if (related.length) {
    body.append(el("h4", "d-h", `# also covered by (${related.length})`));
    const ul = el("ul", "d-list");
    for (const r of related.slice(0, 6)) {
      const li = el("li");
      const l = el("a", null, r.title);
      if (safeUrl(r.link)) { l.href = r.link; l.target = "_blank"; l.rel = "noopener noreferrer"; }
      li.append(el("span", "d-src2", r.source), l);
      ul.append(li);
    }
    body.append(ul);
  }

  // More from the same topic (click to inspect)
  const more = state.data.articles
    .filter((b) => b.topic === a.topic && b.id !== a.id && !related.includes(b) && b.score >= 5)
    .sort((x, y) => y.score - x.score || y.published.localeCompare(x.published)).slice(0, 4);
  if (more.length) {
    body.append(el("h4", "d-h", `# more in ${shortName(a.topic)}`));
    const ul = el("ul", "d-list");
    for (const m of more) {
      const li = el("li");
      const b = el("button", "d-more");
      b.append(scoreBar(m.score), el("span", null, m.title));
      b.onclick = () => openDetail(m);
      li.append(b);
      ul.append(li);
    }
    body.append(ul);
  }

  box.append(head, body);
  box.hidden = false;
  $("side").classList.add("has-detail");
  if (!wide()) { $("detail-backdrop").hidden = false; document.body.classList.add("sheet-open"); }
  box.scrollTop = 0;
  if (wide()) $("side").scrollTop = 0;
}

function closeDetail() {
  state.sel = null;
  $("detail").hidden = true;
  $("detail-backdrop").hidden = true;
  document.body.classList.remove("sheet-open");
  $("side").classList.remove("has-detail");
  document.querySelectorAll(".card.selected, .wow-card.selected").forEach((c) => c.classList.remove("selected"));
}
$("detail-backdrop").onclick = closeDetail;

// ---------- command palette (Ctrl+K) ----------
function paletteCommands() {
  const cmds = [{ label: "home", hint: "curated front page", run: () => { show("feed"); setTopic("All"); } }];
  for (const t of topicMeta()) cmds.push({ label: `go ${t.short}`, hint: t.name, run: () => { show("feed"); setTopic(t.name); } });
  cmds.push(
    { label: "saved", hint: "~/saved", run: () => show("saved") },
    { label: "config", hint: "settings", run: () => show("settings") },
    { label: "refresh", hint: "reload news.json", run: load },
    ...THEMES.map((th) => ({ label: `theme ${th}`, hint: "colorscheme", run: () => { state.theme = th; store.set("theme", th); applyTheme(); } })),
    { label: "toggle crt", hint: state.crt ? "on" : "off", run: () => { state.crt = !state.crt; store.set("crt", state.crt); applyTheme(); } },
    { label: "toggle compact", hint: state.compact ? "on" : "off", run: () => { state.compact = !state.compact; store.set("compact", state.compact); applyCompact(); renderFeed(); } },
    { label: "toggle everything", hint: state.homeAll ? "home shows all" : "home is curated", run: () => { state.homeAll = !state.homeAll; store.set("homeAll", state.homeAll); filtersChanged(); } },
    { label: "toggle unread-only", hint: state.hideRead ? "on" : "off", run: () => { state.hideRead = !state.hideRead; store.set("hideRead", state.hideRead); filtersChanged(); } },
    ...[0, 5, 7, 9].map((m) => ({ label: `min ${m}`, hint: "minimum score", run: () => setMin(m) })),
    { label: "sort latest", hint: "", run: () => { state.sort = "latest"; store.set("sort", "latest"); filtersChanged(); } },
    { label: "sort score", hint: "", run: () => { state.sort = "top"; store.set("sort", "top"); filtersChanged(); } },
    { label: "sort wow", hint: "most surprising first", run: () => { state.sort = "wow"; store.set("sort", "wow"); filtersChanged(); } },
  );
  return cmds;
}
const fuzzy = (q, text) => {
  let i = 0;
  for (const ch of text.toLowerCase()) if (ch === q[i]) i++;
  return i === q.length;
};
let palSel = 0, palItems = [];
function renderPalette() {
  const q = $("palette-q").value.trim().toLowerCase();
  const list = $("palette-list");
  list.textContent = "";
  palItems = q.startsWith("/")
    ? [{ label: `search "${q.slice(1)}"`, hint: "grep stories", run: () => setSearch(q.slice(1)) }]
    : paletteCommands().filter((c) => !q || fuzzy(q, c.label + " " + c.hint));
  palSel = Math.min(palSel, Math.max(0, palItems.length - 1));
  palItems.forEach((c, i) => {
    const li = el("li", i === palSel ? "sel" : null);
    li.setAttribute("role", "option");
    li.append(el("span", "pl", c.label), el("span", "ph", c.hint));
    li.onmouseenter = () => { palSel = i; renderPalette(); };
    li.onclick = () => runPalette(i);
    list.append(li);
  });
  if (!palItems.length) list.append(el("li", "none", "no match"));
}
function openPalette() {
  $("palette").hidden = false;
  $("palette-q").value = "";
  palSel = 0;
  renderPalette();
  $("palette-q").focus();
}
function closePalette() { $("palette").hidden = true; }
function runPalette(i) { const c = palItems[i]; closePalette(); c?.run(); }
$("palette-q").oninput = () => { palSel = 0; renderPalette(); };
$("palette-q").onkeydown = (e) => {
  if (e.key === "ArrowDown") { palSel = (palSel + 1) % Math.max(1, palItems.length); renderPalette(); e.preventDefault(); }
  else if (e.key === "ArrowUp") { palSel = (palSel - 1 + palItems.length) % Math.max(1, palItems.length); renderPalette(); e.preventDefault(); }
  else if (e.key === "Enter") runPalette(palSel);
  else if (e.key === "Escape") closePalette();
};
$("palette").querySelector("[data-pclose]").onclick = closePalette;
$("palette-btn").onclick = openPalette;
addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); $("palette").hidden ? openPalette() : closePalette(); }
});

// ---------- side panes: AI briefing + radar ----------
let typeTimer = null;
function renderSide() {
  renderBrief();
  renderRadar();
}

function threatLevel() {
  const b = state.data.briefing;
  if (b && THREATS.includes(b.threat)) return { i: THREATS.indexOf(b.threat), reason: b.threat_reason || "" };
  const day = new Date(Date.now() - DAY).toISOString();
  const sec = state.data.articles.filter((a) => isSec(a.topic) && a.published >= day && a.by === "ai");
  const max = Math.max(0, ...sec.map((a) => a.score));
  const i = max >= 10 ? 4 : max >= 9 ? 3 : max >= 8 ? 2 : max >= 6 ? 1 : 0;
  return { i, reason: sec.length ? `top security story today scored ${max}/10` : "needs AI scoring to assess" };
}

function threatBlock() {
  const { i, reason } = threatLevel();
  const box = el("div", "threat");
  box.dataset.level = i;
  box.style.setProperty("--tcol", THREAT_COL[i]);
  const r1 = el("div", "row1");
  r1.append(el("span", null, "threatcon"), el("span", "lvl", THREATS[i]));
  const g = el("div", "gauge");
  for (let k = 0; k < 5; k++) g.append(el("i", k <= i ? "on" : null));
  box.append(r1, g, el("p", null, reason));
  return box;
}

function paneHead(cmd, right) {
  const h = el("div", "pane-h");
  const l = el("span");
  l.append(el("span", "ps1", "❯"), el("b", null, cmd));
  h.append(l, el("span", null, right));
  return h;
}

function renderBrief() {
  const pane = $("brief");
  pane.textContent = "";
  clearTimeout(typeTimer);
  const b = state.data.briefing;
  const body = el("div", "pane-b");

  if (aiMode() === "error") {
    pane.append(paneHead("newsdex brief --24h", "ai: error"));
    const log = el("pre", "log");
    log.append(el("span", "err", "[ERR!]"), ` llm calls failing (${state.data.ai?.model || "?"})\n`,
      el("span", null, (state.data.ai?.error || "see the fetcher / Actions log") + "\n\n"),
      el("span", "cmt", "# usually: the model was retired.\n# set llm.model in config.json to one\n# listed at console.groq.com/docs/models"));
    body.append(log, threatBlock());
  } else if (aiMode() !== "llm") {
    pane.append(paneHead("newsdex brief --24h", "ai: offline"));
    const log = el("pre", "log");
    const line = (cls, text) => log.append(cls ? el("span", cls, text) : text);
    line("warn", "[WARN]"); line(null, " ai engine offline\n");
    line(null, "       LLM_API_KEY not set → keyword\n       fallback: no scores, summaries\n       or briefing\n\n");
    line("cmt", "# fix (Groq free tier, no card):\n");
    line("cmd", "$ echo LLM_API_KEY=gsk_... > .env\n$ python fetcher/main.py\n");
    line("cmt", "# GitHub: add it as a repo secret");
    body.append(log, threatBlock());
  } else if (!b || !b.points?.length) {
    pane.append(paneHead("newsdex brief --24h", "ai: online"));
    const log = el("pre", "log");
    log.append(el("span", "ok", "[ OK ]"), " ai online\n",
      el("span", "cmt", "# briefing is written on the next run\n# that brings new AI-scored stories"));
    body.append(log, threatBlock());
  } else {
    pane.append(paneHead("newsdex brief --24h", since(b.generated)));
    const head = el("p", "headline");
    const ol = el("ol");
    const queue = [[head, b.headline || "today's briefing", null]];
    const byId = Object.fromEntries(state.data.articles.map((a) => [a.id, a]));
    b.points.forEach((p, i) => {
      const li = el("li");
      const txt = el("span");
      li.append(el("span", "ix", String(i + 1).padStart(2, "0")), txt);
      let link = null;
      const art = p.id && byId[p.id];
      if (art && safeUrl(art.link)) {
        link = el("a", null, "↗");
        link.href = art.link;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.title = art.title;
      }
      ol.append(li);
      queue.push([txt, p.text, link]);
    });
    const meta = el("p", "brief-meta", `${b.model || "ai"} · from ${b.based_on || b.points.length} top stories`);
    body.append(head, ol, meta, threatBlock());
    typeOut(queue, b.generated);
  }

  // phones: headline + threatcon only, details on demand (desktop shows everything)
  const open = $("side").classList.contains("open");
  const more = el("button", "btn more-btn", open ? "less ▴" : "details ▾");
  more.onclick = () => {
    const now = $("side").classList.toggle("open");
    more.textContent = now ? "less ▴" : "details ▾";
  };
  body.append(more);
  pane.append(body);
}

// Typewriter the briefing once per new briefing; instant afterwards.
function typeOut(queue, generated) {
  const finish = (node, text, link) => { node.textContent = text; if (link) node.append(link); };
  if (reducedMotion || store.get("briefTyped") === generated) {
    queue.forEach(([node, text, link]) => finish(node, text, link));
    return;
  }
  let qi = 0, ci = 0;
  const step = () => {
    if (qi >= queue.length) { store.set("briefTyped", generated); return; }
    const [node, text, link] = queue[qi];
    node.classList.add("typing");
    ci = Math.min(text.length, ci + 2);
    node.textContent = text.slice(0, ci);
    if (ci >= text.length) {
      node.classList.remove("typing");
      finish(node, text, link);
      qi++; ci = 0;
      typeTimer = setTimeout(step, 120);
    } else {
      typeTimer = setTimeout(step, 14);
    }
  };
  step();
}

function renderRadar() {
  const pane = $("radar");
  pane.textContent = "";
  const day = new Date(Date.now() - DAY).toISOString();
  const recent = state.data.articles.filter((a) => a.published >= day);
  pane.append(paneHead("newsdex stats --24h", `${recent.length} stories`));
  const body = el("div", "pane-b");

  body.append(el("h4", null, "# volume by topic (score ≥5)"));
  const hist = el("div", "hist");
  const counts = state.data.topics.filter(visibleTopic).map((t) => [t, recent.filter((a) => a.topic === t && a.score >= 5).length]);
  const max = Math.max(1, ...counts.map((c) => c[1]));
  for (const [t, n] of counts) {
    const row = el("button");
    row.style.setProperty("--tc", topicColor(t));
    row.append(el("span", null, shortName(t)), el("span", "hb", "▇".repeat(Math.round((n / max) * 16)) || "·"),
      el("span", "hn", n));
    row.onclick = () => setTopic(t);
    hist.append(row);
  }
  body.append(hist);

  const ai = recent.filter((a) => a.by === "ai");
  if (ai.length) {
    const avg = ai.reduce((s, a) => s + a.score, 0) / ai.length;
    const hi = ai.filter((a) => a.score >= 7).length;
    body.append(el("h4", null, "# signal / noise"),
      el("p", "hint", `avg score ${avg.toFixed(1)} · ${Math.round((hi / ai.length) * 100)}% rated ≥7 · ${ai.length} scored by ai`));
  }

  const since = new Date(Date.now() - 2 * DAY).toISOString();
  const tagScore = {};
  for (const a of state.data.articles) {
    if (a.published < since || !visibleTopic(a.topic)) continue;
    for (const t of a.tags || []) tagScore[t] = (tagScore[t] || 0) + a.score;
  }
  const trending = Object.entries(tagScore).sort((a, b) => b[1] - a[1]).slice(0, 10);
  if (trending.length) {
    body.append(el("h4", null, "# trending tags (48h)"));
    const wrap = el("div", "trend");
    for (const [t] of trending) wrap.append(tagButton(t));
    body.append(wrap);
  }
  pane.append(body);
}

function tagButton(t) {
  const b = el("button", "tag", t);
  b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); setSearch(t); };
  return b;
}

// ---------- cards ----------
function hash32(s) {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
}

// Generated "hexdump" art for stories without an image (Google News never ships one).
function genThumb(a, hero) {
  const g = el("div", "gen");
  let x = hash32(a.id || a.title) || 1;
  const rnd = () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return x >>> 0; };
  const rows = [];
  for (let r = 0; r < (hero ? 14 : 11); r++) {
    const bytes = Array.from({ length: hero ? 32 : 6 }, () => (rnd() & 255).toString(16).padStart(2, "0"));
    rows.push(`${(r * 16).toString(16).padStart(4, "0")} ${bytes.join(" ")}`);
  }
  g.append(el("pre", null, rows.join("\n")), el("b", null, GLYPH[shortName(a.topic)] || "#"));
  return g;
}

function makeCard(a, { hero = false } = {}) {
  const node = $("card").content.firstElementChild.cloneNode(true);
  const card = node.querySelector(".card");
  if (hero) { node.classList.add("hero"); card.querySelector(".eyebrow").hidden = false; }
  card.style.setProperty("--tc", topicColor(a.topic));

  card.querySelector(".topic").textContent = shortName(a.topic);
  card.querySelector(".bar").replaceWith(scoreBar(a.score));
  card.querySelector(".new").hidden = !isNew(a);
  if ((a.wow || 0) >= 7) {
    const w = el("span", "wow-badge", `⚡${a.wow}`);
    w.title = `wow ${a.wow}/10 — surprising / impressive`;
    card.querySelector(".age").before(w);
  }
  card.querySelector(".age").textContent = ago(a.published);

  const link = card.querySelector(".title");
  link.textContent = a.title;
  if (safeUrl(a.link)) link.href = a.link;
  const markRead = () => {
    if (isRead(a)) return;
    state.read[a.id] = Date.now();
    store.set("read", state.read);
    card.classList.add("read");
  };
  link.addEventListener("click", markRead);
  link.addEventListener("auxclick", markRead);

  const summary = usefulSummary(a);
  card.querySelector(".summary .t").textContent = summary;
  card.querySelector(".summary .pfx").textContent = a.by === "ai" ? "ai›" : "rss›";
  card.querySelector(".summary").hidden = !summary;
  card.querySelector(".why .t").textContent = a.why || "";
  card.querySelector(".why").hidden = !a.why;
  const tags = card.querySelector(".tags");
  for (const t of a.tags || []) tags.append(tagButton(t));

  const thumb = card.querySelector(".thumb");
  if (state.compact) thumb.remove();
  else if (safeUrl(a.image, true)) {
    const img = el("img");
    img.alt = "";
    img.loading = hero ? "eager" : "lazy";
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    img.src = a.image;
    img.onerror = () => img.replaceWith(genThumb(a, hero));
    thumb.append(img);
  } else thumb.append(genThumb(a, hero));

  const src = card.querySelector(".src");
  src.append("src: ", el("b", null, a.source));
  if (a.by === "keywords") src.append(el("span", "kw", " · kw"));

  const up = card.querySelector(".up"), down = card.querySelector(".down");
  const save = card.querySelector(".save"), share = card.querySelector(".share");
  const paint = () => {
    const v = state.votes[a.id]?.vote;
    up.classList.toggle("on", v === 1);
    down.classList.toggle("on", v === -1);
    card.classList.toggle("voted-down", v === -1);
    card.classList.toggle("read", isRead(a));
    const s = !!state.saved[a.id];
    save.classList.toggle("on", s);
    save.setAttribute("aria-label", s ? "Unsave" : "Save");
  };
  paint();

  const vote = (v) => {
    const before = state.votes[a.id];
    if (before?.vote === v) delete state.votes[a.id];
    else state.votes[a.id] = { vote: v, title: a.title, summary: a.summary, topic: a.topic,
                               score: a.score, source: a.source, tags: a.tags || [], ts: new Date().toISOString() };
    store.set("votes", state.votes);
    paint();
    if (state.votes[a.id]) {
      toast(v === 1 ? "marked useful" : "marked noise", {
        label: "undo",
        fn: () => {
          if (before) state.votes[a.id] = before; else delete state.votes[a.id];
          store.set("votes", state.votes);
          paint();
        },
      });
    }
  };
  const toggleSave = () => {
    if (state.saved[a.id]) { delete state.saved[a.id]; toast("removed from ~/saved"); }
    else { state.saved[a.id] = a; toast("saved to ~/saved"); }
    store.set("saved", state.saved);
    paint();
    renderSavedBadge();
    if (state.view === "saved") renderSaved();
  };

  up.onclick = () => vote(1);
  down.onclick = () => vote(-1);
  save.onclick = toggleSave;
  share.onclick = async () => {
    try {
      if (navigator.share) await navigator.share({ title: a.title, url: a.link });
      else { await navigator.clipboard.writeText(a.link); toast("link copied"); }
    } catch {}
  };
  card._actions = { open: () => link.click(), save: toggleSave, up: () => vote(1), down: () => vote(-1),
                    inspect: () => openDetail(a) };
  card.dataset.id = a.id;
  card.classList.toggle("selected", state.sel === a.id);
  card.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.target.closest("a, button") || state.view !== "feed") return;
    openDetail(a);
  });

  enableSwipe(node, card, {
    right: { label: () => (state.saved[a.id] ? "unsave" : "save →"), fn: toggleSave },
    left: { label: () => (state.votes[a.id]?.vote === -1 ? "undo" : "← noise"), fn: () => vote(-1) },
  });
  return node;
}

// Touch-only horizontal swipe. Vertical scrolling stays native (touch-action: pan-y).
function enableSwipe(wrap, card, { right, left }) {
  let sx = 0, sy = 0, dx = 0, mode = null, pid = null, swiped = false;
  const saveLbl = wrap.querySelector(".under-save span"), downLbl = wrap.querySelector(".under-down span");

  card.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" || e.target.closest(".actions, .tag")) return;
    sx = e.clientX; sy = e.clientY; dx = 0; mode = "pending"; pid = e.pointerId;
    saveLbl.textContent = right.label();
    downLbl.textContent = left.label();
  });
  card.addEventListener("pointermove", (e) => {
    if (e.pointerId !== pid || !mode) return;
    const x = e.clientX - sx, y = e.clientY - sy;
    if (mode === "pending") {
      if (Math.abs(y) > 10 && Math.abs(y) > Math.abs(x)) { mode = null; return; }
      if (Math.abs(x) < 12 || Math.abs(x) < Math.abs(y) * 1.4) return;
      mode = "drag";
      try { card.setPointerCapture(pid); } catch {}
      card.classList.add("dragging");
    }
    dx = x;
    const mag = Math.abs(dx), eased = mag < 130 ? mag : 130 + (mag - 130) * 0.3;
    card.style.transform = `translateX(${Math.sign(dx) * eased}px)`;
    wrap.dataset.dir = dx > 0 ? "right" : "left";
    const armed = mag > SWIPE_AT;
    if (armed !== wrap.classList.contains("armed")) {
      wrap.classList.toggle("armed", armed);
      if (armed) navigator.vibrate?.(8);
    }
  });
  const end = (e) => {
    if (e.pointerId !== pid) return;
    if (mode === "drag") {
      swiped = true;
      setTimeout(() => (swiped = false), 350);
      card.classList.remove("dragging");
      card.style.transform = "";
      if (Math.abs(dx) > SWIPE_AT && e.type === "pointerup") (dx > 0 ? right : left).fn();
      setTimeout(() => { delete wrap.dataset.dir; }, 300);
    }
    wrap.classList.remove("armed");
    mode = null; pid = null;
  };
  card.addEventListener("pointerup", end);
  card.addEventListener("pointercancel", end);
  // a swipe must never also open the link
  card.addEventListener("click", (e) => { if (swiped) { e.preventDefault(); e.stopPropagation(); } }, true);
}

function emptyState(art, title, text, button) {
  const box = el("div", "empty");
  box.append(el("pre", null, art), el("b", null, title), text);
  if (button) {
    const btn = el("button", "btn", button.label);
    btn.onclick = button.fn;
    box.append(el("br"), btn);
  }
  return box;
}

function renderList(container, list, empty, { group = true, hero = null } = {}) {
  container.textContent = "";
  state.kIndex = -1;
  if (hero) container.append(makeCard(hero, { hero: true }));
  if (!list.length && !hero) { container.append(empty); return; }
  let lastDay = "";
  for (const a of list) {
    if (group) {
      const day = dayLabel(a.published);
      if (day !== lastDay) { container.append(el("div", "day", day)); lastDay = day; }
    }
    container.append(makeCard(a));
  }
}

function renderFeed() {
  if (curated() && state.data.articles.length) { renderHome(); return; }
  const list = feedList();
  const hero = pickHero(list);
  const rest = hero ? list.filter((a) => a !== hero) : list;
  let empty;
  if (!state.data.articles.length) {
    empty = emptyState("$ ls ~/feed\ntotal 0", "no stories yet",
      state.data.updated ? "nothing matched your topics this week." : "run the GitHub Action once to fill the feed.");
  } else if (state.q) {
    empty = emptyState(`$ grep -i "${state.q}"\n(exit 1)`, "no matches", "nothing for that pattern with the current filters.");
  } else {
    empty = emptyState(`$ newsdex --min=${state.min}\n(no output)`, "all quiet", "nothing at this score level.",
      state.min > 0 ? { label: "--min=0", fn: () => setMin(0) } : null);
  }
  renderList($("feed"), rest, empty, { group: state.sort === "latest", hero });
}

// ---------- home = the WOW feed ----------
// Niche, surprising, impressive stories — the reason this app exists. No death / violence / tragedy.
// Thresholds come from config.json -> "wow" (written into news.json); these are fallbacks.
const wowCfg = () => ({ min: state.data.wow?.min_score ?? 5, hours: state.data.wow?.hours ?? 120 });
const isVideo = (a) => /(youtube\.com|youtu\.be|vimeo\.com|tiktok\.com)/i.test(a.link || "") || /^youtube$/i.test(a.source || "");
// Human-harm wording only — "remote code execution", "kill switch", "dead code", "zip bomb" must NOT match.
const GRIM = /\b(killed|killings?|kills (at least )?\d+(?![\d-])|deaths?|died|murder\w*|suicide|massacre|shootings?|shot dead|found dead|stabb\w*|starv(ed|ation)|corpses?|funerals?|rape\w*|genocide|bombings?|airstrikes?|casualt\w*|fatalit\w*|slain|hostages?|famine|injured|\d+ dead|dead (after|in|as|and))\b/i;
const grim = (a) => GRIM.test(`${a.title} ${a.summary || ""}`);

function wowFeed() {
  const { min, hours } = wowCfg();
  const since = new Date(Date.now() - hours * 3600e3).toISOString();
  const pool = state.data.articles
    .filter((a) => (a.wow || 0) >= min && a.published >= since && !isVideo(a) && visibleTopic(a.topic) && !grim(a)
      && !homeRule(a.topic).section && state.votes[a.id]?.vote !== -1 && !(state.hideRead && isRead(a)))
    .sort(sorters.wow);
  const picked = [];
  for (const a of pool) if (!picked.some((p) => sameStory(p, a))) picked.push(a);
  return picked;
}

// Critical practical stuff (Arch manual intervention, exploited bugs) must never get lost.
// Only topics with home.must_know (sec, linux, chennai, nellai) qualify; skip what the wow feed already shows.
function mustKnow(exclude) {
  const since = new Date(Date.now() - HOME_HOURS * 3600e3).toISOString();
  const ids = new Set(exclude.map((a) => a.id));
  const out = [];
  for (const a of state.data.articles
    .filter((a) => a.score >= 9 && a.published >= since && !ids.has(a.id) && homeRule(a.topic).must_know
      && visibleTopic(a.topic) && !grim(a) && !(state.hideRead && isRead(a)))
    .sort(sorters.top)) {
    if (out.length < 3 && ![...out, ...exclude].some((p) => sameStory(p, a))) out.push(a);
  }
  return out;
}

function toggleSaveA(a) {
  if (state.saved[a.id]) { delete state.saved[a.id]; toast("removed from ~/saved"); }
  else { state.saved[a.id] = a; toast("saved to ~/saved"); }
  store.set("saved", state.saved);
  renderSavedBadge();
}
function voteA(a, v) {
  if (state.votes[a.id]?.vote === v) delete state.votes[a.id];
  else state.votes[a.id] = { vote: v, title: a.title, summary: a.summary, topic: a.topic, score: a.score,
                             wow: a.wow, source: a.source, tags: a.tags || [], ts: new Date().toISOString() };
  store.set("votes", state.votes);
  if (state.votes[a.id]) toast(v === 1 ? "marked useful" : "marked noise");
}

function wowCard(a, big = false) {
  const c = el("article", "wow-card" + (big ? " big" : ""));
  c.tabIndex = 0;
  c.dataset.id = a.id;
  c.style.setProperty("--tc", topicColor(a.topic));
  if (isRead(a)) c.classList.add("read");
  if (state.sel === a.id) c.classList.add("selected");
  const media = el("div", "thumb wow-img");
  if (!state.compact && safeUrl(a.image, true)) {
    const img = el("img");
    img.alt = "";
    img.loading = big ? "eager" : "lazy";
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    img.src = a.image;
    img.onerror = () => img.replaceWith(genThumb(a, big));
    media.append(img);
  } else media.append(genThumb(a, big));
  const meta = el("div", "wow-meta");
  meta.append(el("span", "wow-badge", `⚡${a.wow}`), el("span", "topic", shortName(a.topic)));
  if (isNew(a)) meta.append(el("span", "new", "new"));
  meta.append(el("span", "age", ago(a.published)));
  const title = el("a", "wow-title", a.title);
  if (safeUrl(a.link)) { title.href = a.link; title.target = "_blank"; title.rel = "noopener noreferrer"; }
  const markRead = () => { state.read[a.id] = Date.now(); store.set("read", state.read); c.classList.add("read"); };
  title.addEventListener("click", markRead);
  c.append(media, meta, title);
  const sum = usefulSummary(a);
  if (sum) c.append(el("p", "wow-sum", sum));
  c.append(el("p", "wow-src", a.source));
  c._actions = {
    open: () => title.click(), inspect: () => openDetail(a),
    save: () => toggleSaveA(a), up: () => voteA(a, 1), down: () => { voteA(a, -1); renderFeed(); },
  };
  c.addEventListener("click", (e) => { if (!e.target.closest("a, button")) openDetail(a); });
  c.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target === c) openDetail(a); });
  return c;
}

function renderHome() {
  const feed = $("feed");
  feed.textContent = "";
  state.kIndex = -1;
  const wows = wowFeed();
  if (worldList().length) feed.append(worldBlock()); // only when something history-book happened
  const must = mustKnow(wows);
  if (must.length) {
    const box = el("section", "must");
    const h = el("div", "must-h");
    h.append(el("span", "ps1", "❯"), el("b", null, " must-know"), el("span", null, " critical for you, not wow"));
    box.append(h);
    for (const a of must) {
      const row = el("button", "must-row");
      row.dataset.id = a.id;
      row.style.setProperty("--tc", topicColor(a.topic));
      row.append(scoreBar(a.score), el("span", "topic", shortName(a.topic)), el("span", "must-t", a.title));
      row.onclick = () => openDetail(a);
      box.append(row);
    }
    feed.append(box);
  }
  const head = el("div", "wow-h");
  const l = el("span");
  l.append(el("span", "ps1", "❯"), el("b", null, " newsdex wow"), el("span", "dim", ` --${wowCfg().hours}h · ${wows.length} stories`));
  head.append(l, el("span", null, "surprising · impressive · niche"));
  feed.append(head);
  if (!wows.length) {
    feed.append(emptyState("$ newsdex wow\n(no output)", "nothing jaw-dropping right now",
      `no niche story scored ⚡${wowCfg().min}+ lately. check back later — the topic tabs still have everything.`));
    return;
  }
  const grid = el("div", "wow-grid");
  wows.forEach((a, i) => grid.append(wowCard(a, i === 0)));
  feed.append(grid);
  const total = state.data.articles.filter((a) => visibleTopic(a.topic)).length;
  feed.append(el("p", "home-foot", `── ${wows.length} wow stories from ${total} · tabs have everything else ──`));
}

// Separate block for big global events. Usually empty — that's the point.
function worldBlock() {
  const items = worldList();
  const box = el("section", "pane world");
  const t = topicMeta().find((t) => t.home?.section);
  box.style.setProperty("--tc", t ? topicColor(t.name) : "var(--acc2)");
  box.append(paneHead("newsdex world --major --48h", items.length ? `${items.length} event${items.length > 1 ? "s" : ""}` : "quiet"));
  const body = el("div", "pane-b");
  if (!items.length) {
    body.append(el("p", "hint", "no major global events. (only history-book news shows up here)"));
  }
  for (const a of items) {
    const row = el("div", "w-row");
    const link = el("a", "w-title", a.title);
    if (safeUrl(a.link)) { link.href = a.link; link.target = "_blank"; link.rel = "noopener noreferrer"; }
    link.addEventListener("click", () => { state.read[a.id] = Date.now(); store.set("read", state.read); });
    const meta = el("div", "w-meta");
    meta.append(scoreBar(a.score), el("span", null, `${a.source} · ${ago(a.published)}`));
    row.append(meta, link);
    if (a.summary) row.append(el("p", "w-sum", a.summary));
    body.append(row);
  }
  box.append(body);
  return box;
}

function renderSaved() {
  const list = Object.values(state.saved).sort((a, b) => b.published.localeCompare(a.published));
  $("saved-count").textContent = `total ${list.length}`;
  renderList($("saved"), list,
    emptyState("$ ls ~/saved\ntotal 0", "nothing saved yet", "press s, tap the bookmark, or swipe a story right."));
}

function renderSavedBadge() {
  const n = Object.keys(state.saved).length;
  $("saved-badge").hidden = !n;
  $("saved-badge").textContent = n;
}

function boot() {
  const f = $("feed");
  f.textContent = "";
  const log = el("pre", "boot");
  const lines = [["ok", "[  OK  ]", " reached target network.target"],
                 ["ok", "[  OK  ]", " started newsdex-fetcher.service"],
                 ["wait", "[ WAIT ]", " loading news.json …"]];
  for (const [c, tag, text] of lines) log.append(el("span", c, tag), text + "\n");
  f.append(log);
}

// ---------- navigation ----------
function show(view) {
  if (state.sel) closeDetail();
  state.view = view;
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === "view-" + view));
  document.querySelectorAll(".dock button").forEach((b) => b.classList.toggle("on", b.dataset.view === view));
  if (view === "saved") renderSaved();
  if (view === "settings") renderSettings();
  if (view === "feed") renderFeed();
  scrollTo(0, 0);
}
document.querySelectorAll(".dock button").forEach((b) => {
  b.onclick = () => (b.dataset.view === state.view ? scrollTo({ top: 0, behavior: "smooth" }) : show(b.dataset.view));
});

// ---------- search ----------
function openSearch() {
  if (state.view !== "feed") show("feed");
  $("searchbar").hidden = false;
  $("search").focus();
}
function closeSearch() {
  $("searchbar").hidden = true;
  $("search").value = "";
  if (state.q) { state.q = ""; renderTopics(); renderFeed(); }
}
function setSearch(q) {
  if (state.view !== "feed") show("feed");
  $("searchbar").hidden = false;
  $("search").value = q;
  state.q = q.toLowerCase();
  renderTopics();
  renderFeed();
  scrollTo({ top: 0, behavior: "smooth" });
}
$("search-btn").onclick = () => ($("searchbar").hidden ? openSearch() : closeSearch());
$("search-close").onclick = closeSearch;
let searchTimer;
$("search").oninput = (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.q = e.target.value.trim().toLowerCase();
    renderTopics();
    renderFeed();
  }, 120);
};
$("search").onkeydown = (e) => {
  if (e.key === "Escape") { closeSearch(); e.target.blur(); }
  if (e.key === "Enter") e.target.blur();
};
$("refresh").onclick = load;

// ---------- filter sheet ----------
const sheet = $("sheet");
function openSheet() {
  paintSheet();
  sheet.hidden = false;
  sheet.classList.remove("closing");
  sheet.querySelector("#scores button.on")?.focus();
}
function closeSheet() {
  sheet.classList.add("closing");
  setTimeout(() => { sheet.hidden = true; sheet.classList.remove("closing"); }, 200);
}
function paintSheet() {
  document.querySelectorAll("#scores button").forEach((b) => b.classList.toggle("on", Number(b.dataset.min) === state.min));
  document.querySelectorAll("#sort-seg button").forEach((b) => b.classList.toggle("on", b.dataset.sort === state.sort));
  $("hide-read").checked = state.hideRead;
  $("home-all").checked = state.homeAll;
}
function filtersChanged() {
  paintSheet();
  renderFilterButton();
  renderTopics();
  renderFeed();
}
function setMin(min) { state.min = min; store.set("min", min); filtersChanged(); }
document.querySelectorAll("#scores button").forEach((b) => {
  b.querySelector(".lv").replaceWith(scoreBar(Math.max(1, Number(b.dataset.min)), false));
  b.onclick = () => setMin(Number(b.dataset.min));
});
document.querySelectorAll("#sort-seg button").forEach((b) => {
  b.onclick = () => { state.sort = b.dataset.sort; store.set("sort", state.sort); filtersChanged(); };
});
$("hide-read").onchange = (e) => { state.hideRead = e.target.checked; store.set("hideRead", state.hideRead); filtersChanged(); };
$("home-all").onchange = (e) => { state.homeAll = e.target.checked; store.set("homeAll", state.homeAll); filtersChanged(); };
$("filter-btn").onclick = openSheet;
sheet.querySelectorAll("[data-close]").forEach((x) => (x.onclick = closeSheet));

function applyCompact() { document.body.classList.toggle("compact", state.compact); $("compact").checked = state.compact; }
$("compact").onchange = (e) => {
  state.compact = e.target.checked;
  store.set("compact", state.compact);
  applyCompact();
  renderFeed();
};

// ---------- keyboard (vim-ish) ----------
function cards() { return [...document.querySelectorAll(".view.active .card, .view.active .wow-card")]; }
function focusCard(i) {
  const list = cards();
  if (!list.length) return;
  state.kIndex = Math.max(0, Math.min(list.length - 1, i));
  list.forEach((c, k) => c.classList.toggle("kfocus", k === state.kIndex));
  list[state.kIndex].scrollIntoView({ block: "center", behavior: reducedMotion ? "auto" : "smooth" });
  if (state.sel && wide()) list[state.kIndex]._actions.inspect(); // inspector follows j/k
}
addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName)) return;
  if (!$("palette").hidden) return;
  if (!sheet.hidden) { if (e.key === "Escape") closeSheet(); return; }
  const cur = cards()[state.kIndex];
  const k = e.key;
  if (k === "j") focusCard(state.kIndex + 1);
  else if (k === "k") focusCard(state.kIndex - 1);
  else if ((k === "o" || k === "Enter") && cur) cur._actions.open();
  else if ((k === "i" || k === " ") && cur) state.sel === cur.dataset.id ? closeDetail() : cur._actions.inspect();
  else if (k === "Escape" && state.sel) closeDetail();
  else if (k === "s" && cur) cur._actions.save();
  else if ((k === "+" || k === "=") && cur) cur._actions.up();
  else if (k === "-" && cur) cur._actions.down();
  else if (k === "/") openSearch();
  else if (k === "f" && state.view === "feed") openSheet();
  else if (k === "r") load();
  else if (k === "g") { scrollTo({ top: 0 }); state.kIndex = -1; }
  else if (k === "F") show("feed");
  else if (k === "S") show("saved");
  else if (k === ":") show("settings");
  else if (k === "Escape") closeSearch();
  else if (/^[0-9]$/.test(k) && state.view === "feed") $("topics").querySelectorAll("button")[Number(k)]?.click();
  else return;
  e.preventDefault();
});

// ---------- pull to refresh (feed, at top of page) ----------
(() => {
  const ptr = $("ptr");
  let y0 = null, dist = 0;
  const reset = () => {
    ptr.classList.add("back");
    ptr.style.transform = "";
    ptr.style.opacity = "";
    setTimeout(() => ptr.classList.remove("back"), 300);
  };
  addEventListener("touchstart", (e) => {
    y0 = state.view === "feed" && scrollY <= 0 && sheet.hidden && e.touches.length === 1 ? e.touches[0].clientY : null;
    dist = 0;
  }, { passive: true });
  addEventListener("touchmove", (e) => {
    if (y0 === null) return;
    dist = Math.min(Math.max(0, (e.touches[0].clientY - y0) * 0.5), 100);
    if (scrollY > 0) dist = 0;
    ptr.style.transform = `translateY(${dist}px) rotate(${dist * 3.6}deg)`;
    ptr.style.opacity = Math.min(1, dist / 60);
    ptr.classList.toggle("ready", dist >= 70);
  }, { passive: true });
  addEventListener("touchend", () => {
    if (y0 === null) return;
    if (dist >= 70) { navigator.vibrate?.(10); load(); }
    y0 = null;
    reset();
  });
})();

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && Date.now() - state.loadedAt > 5 * 60 * 1000) load();
});

// ---------- service worker + install ----------
let swReg = null;
let installEvent = null;
const isStandalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").then((r) => { swReg = r; renderSettings(); }).catch(() => {});
}
addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvent = e; renderSettings(); });
$("install-btn").onclick = async () => {
  if (!installEvent) return;
  installEvent.prompt();
  await installEvent.userChoice;
  installEvent = null;
  renderSettings();
};

// ---------- push notifications ----------
function urlB64ToUint8Array(b64) {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
async function currentSubscription() {
  if (!swReg || !("PushManager" in window)) return null;
  return swReg.pushManager.getSubscription();
}
$("push-enable").onclick = async () => {
  const key = state.data.vapidPublicKey;
  if (!key) { toast("add VAPID keys to GitHub secrets first"); return; }
  try {
    const perm = await Notification.requestPermission();
    if (perm !== "granted") { toast("permission denied"); renderSettings(); return; }
    const reg = await navigator.serviceWorker.ready;
    await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8Array(key) });
    toast("subscribed — now copy it to GitHub");
  } catch (e) {
    toast("couldn't subscribe: " + e.message);
  }
  renderSettings();
};
$("push-test").onclick = async () => {
  const reg = await navigator.serviceWorker.ready;
  reg.showNotification("newsdex · test", { body: "notifications work on this device", icon: "icons/icon-192.png", badge: "icons/badge-96.png" });
};
$("push-copy").onclick = async () => {
  const txt = $("push-json").value;
  try { await navigator.clipboard.writeText(txt); toast("copied"); }
  catch { $("push-json").select(); toast("long-press to copy"); }
};

// ---------- sources: add your own RSS feeds (config → # sources) ----------
// Feeds live in data/custom_feeds.json in the repo. The page is static, so saving goes through
// the GitHub contents API with a fine-grained token (this repo only, Contents: read+write) kept in
// this browser. A commit to that file triggers the fetch workflow (on.push.paths in fetch.yml).
const CUSTOM_PATH = "docs/data/custom_feeds.json";
const VIDEO_URL = /(youtube\.com|youtu\.be|vimeo\.com|tiktok\.com)/i;
const guessRepo = () => {
  const m = location.hostname.match(/^([^.]+)\.github\.io$/);
  const repo = location.pathname.split("/").filter(Boolean)[0];
  return m && repo ? `${m[1]}/${repo}` : "";
};
const gh = { repo: store.get("ghRepo", "") || guessRepo(), token: store.get("ghToken", ""), ok: false };
let myFeeds = { topics: [], feeds: [] }; // last known custom_feeds.json
let customLoaded = false;
const normUrl = (u) => String(u || "").trim().replace(/\/+$/, "").toLowerCase();

const b64encode = (str) => {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
const b64decode = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, "")), (c) => c.charCodeAt(0)));

function cleanCustom(d) {
  return {
    topics: Array.isArray(d?.topics) ? d.topics.filter((t) => t && typeof t.name === "string") : [],
    feeds: Array.isArray(d?.feeds) ? d.feeds.filter((f) => f && safeUrl(f.url)) : [],
  };
}

async function ghFetch(path, opts = {}) {
  const res = await fetch(`https://api.github.com/repos/${gh.repo}${path}`, {
    ...opts,
    cache: "no-store",
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${gh.token}`,
               "X-GitHub-Api-Version": "2022-11-28", ...(opts.headers || {}) },
  });
  if (res.ok || res.status === 404) return res;
  const why = { 401: "token rejected (expired or wrong?)", 403: "token can't write here: needs Contents: read and write",
                409: "conflict", 422: "conflict" }[res.status] || `GitHub said ${res.status}`;
  const err = new Error(why);
  err.status = res.status;
  throw err;
}

// Latest custom_feeds.json: from the GitHub API when connected (fresh + gives the sha
// needed to save), otherwise from the site (may lag a minute behind while Pages rebuilds).
async function readCustom() {
  if (gh.token && gh.repo) {
    const res = await ghFetch(`/contents/${CUSTOM_PATH}`);
    if (res.status === 404) return { data: { topics: [], feeds: [] }, sha: null };
    const j = await res.json();
    return { data: cleanCustom(JSON.parse(b64decode(j.content))), sha: j.sha };
  }
  const res = await fetch("data/custom_feeds.json", { cache: "no-store" });
  return { data: res.ok ? cleanCustom(await res.json()) : { topics: [], feeds: [] }, sha: null };
}

let customLoading = false;
async function loadCustom() {
  if (customLoading) return;
  customLoading = true;
  try {
    myFeeds = (await readCustom()).data;
  } catch (e) {
    toast("couldn't read your feeds: " + e.message);
  }
  customLoaded = true; // one attempt per visit; refresh / connect loads again
  customLoading = false;
  renderSources();
}

// Read-modify-write with one retry: the bot commits news.json often, and you may have
// two devices open — a stale sha gets a 409, so re-read and apply the change again.
async function changeCustom(mutate, message) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { data, sha } = await readCustom();
    const next = mutate(structuredClone(data));
    if (!next) return null;
    const body = { message, content: b64encode(JSON.stringify(next, null, 1) + "\n"), ...(sha ? { sha } : {}) };
    try {
      await ghFetch(`/contents/${CUSTOM_PATH}`, { method: "PUT", body: JSON.stringify(body) });
      myFeeds = next;
      return next;
    } catch (e) {
      if (!(e.status === 409 || e.status === 422) || attempt) throw e;
    }
  }
}

// Every topic you can file a feed under: the ones in news.json + new ones not fetched yet.
function allTopics() {
  const list = topicMeta().map((t) => ({ name: t.name, short: t.short }));
  for (const t of myFeeds.topics) {
    if (!list.some((x) => x.name.toLowerCase() === t.name.toLowerCase())) list.push({ name: t.name, short: t.name });
  }
  return list;
}
const builtinFeeds = () => topicMeta().flatMap((t) => (t.feeds || []).filter((f) => !f.custom).map((f) => ({ ...f, topic: t.name })));

function feedState(f) {
  const st = state.data.feedStatus?.[f.url];
  if (!st) return { cls: "wait", text: "waiting for the next fetch run" };
  if (st.ok) return { cls: "ok", text: `✓ working · ${st.items} item${st.items === 1 ? "" : "s"} in feed` };
  return { cls: "bad", text: `✗ ${st.error}` };
}

function renderSources() {
  // topic picker (keep the current choice across re-renders)
  const sel = $("src-topic"), prev = sel.value;
  sel.textContent = "";
  for (const t of allTopics()) {
    const o = el("option", null, `${t.short} — ${t.name}`);
    o.value = t.name;
    sel.append(o);
  }
  const nw = el("option", null, "+ new topic…");
  nw.value = "__new";
  sel.append(nw);
  if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
  $("src-newtopic").hidden = sel.value !== "__new";

  // your feeds
  const list = $("src-list");
  list.textContent = "";
  $("src-count").textContent = myFeeds.feeds.length;
  if (!myFeeds.feeds.length) {
    const li = el("li");
    li.append(el("span", "src-empty", customLoaded ? "none yet: add one above" : "loading…"));
    list.append(li);
  }
  for (const f of myFeeds.feeds) {
    const li = el("li");
    const st = feedState(f);
    const meta = [f.topic, f.max_age_hours ? "slow" : "", f.keywords?.length ? `only: ${f.keywords.join(", ")}` : "", f.url]
      .filter(Boolean).join(" · ");
    const rm = el("button", "btn danger", "rm");
    rm.type = "button";
    rm.onclick = () => removeFeed(f, rm);
    li.append(el("span", "nm", f.name || f.url), rm, el("span", "meta", meta), el("span", "st " + st.cls, st.text));
    list.append(li);
  }

  // built-in feeds, grouped by topic (read-only: they live in config.json)
  const box = $("src-builtin");
  box.textContent = "";
  let n = 0;
  for (const t of topicMeta()) {
    const names = (t.feeds || []).filter((f) => !f.custom).map((f) => f.name);
    if (!names.length) continue;
    n += names.length;
    box.append(el("h4", null, `${t.short} — ${t.name}`), el("p", null, names.join(" · ")));
  }
  $("src-builtin-n").textContent = n;

  // github connection
  const connected = !!(gh.token && gh.repo);
  $("gh-form").hidden = connected;
  $("gh-connected").hidden = !connected;
  if (!$("gh-repo").value) $("gh-repo").value = gh.repo; // never wipe what you typed after a failed connect
  const pill = $("gh-status");
  pill.className = "pill" + (connected ? " ok" : "");
  pill.textContent = connected ? gh.repo.split("/")[1] || "on" : "off";
  $("src-add").textContent = connected ? "add feed" : "add feed (connect github below first)";
  const name = encodeURIComponent("newsdex feeds");
  const desc = encodeURIComponent(`Lets the newsdex app edit custom_feeds.json in ${gh.repo || "your repo"}`);
  $("gh-token-link").href = `https://github.com/settings/personal-access-tokens/new?name=${name}&description=${desc}&contents=write`
    + (gh.repo ? `&target_name=${encodeURIComponent(gh.repo.split("/")[0])}` : "");
}

$("src-topic").onchange = () => {
  $("src-newtopic").hidden = $("src-topic").value !== "__new";
  if (!$("src-newtopic").hidden) $("src-tname").focus();
};

function invalid(input, msg) {
  input.setAttribute("aria-invalid", "true");
  input.focus();
  toast(msg);
  input.addEventListener("input", () => input.removeAttribute("aria-invalid"), { once: true });
  return false;
}

$("src-form").onsubmit = async (e) => {
  e.preventDefault();
  if (!gh.token || !gh.repo) {
    toast("connect github first (below), so the feed can be saved to your repo");
    $("gh-token").focus();
    return;
  }
  const urlIn = $("src-url"), url = urlIn.value.trim();
  if (!/^https?:\/\/[^\s/$.?#][^\s]*$/i.test(url)) return invalid(urlIn, "that doesn't look like a feed URL (http/https)");
  if (VIDEO_URL.test(url)) return invalid(urlIn, "articles only: video feeds aren't allowed");
  const dupe = [...builtinFeeds(), ...myFeeds.feeds].find((f) => normUrl(f.url) === normUrl(url));
  if (dupe) return invalid(urlIn, `already here: ${dupe.name} (${dupe.topic})`);

  let topic = $("src-topic").value, newTopic = null;
  if (topic === "__new") {
    const nameIn = $("src-tname"), descIn = $("src-tdesc");
    topic = nameIn.value.trim();
    if (!topic) return invalid(nameIn, "name the new topic");
    if (allTopics().some((t) => t.name.toLowerCase() === topic.toLowerCase())) return invalid(nameIn, "that topic already exists — pick it from the list");
    if (descIn.value.trim().length < 8) return invalid(descIn, "describe what you want from this topic: the AI scores stories against it");
    newTopic = { name: topic, describe: descIn.value.trim() };
  }
  let host = url;
  try { host = new URL(url).hostname.replace(/^www\./, ""); } catch {}
  const feed = {
    name: $("src-name").value.trim() || host,
    url,
    topic,
    added: new Date().toISOString().slice(0, 19) + "Z",
  };
  if ($("src-slow").checked) feed.max_age_hours = 168;
  const only = $("src-only").value.split(",").map((w) => w.trim().toLowerCase()).filter(Boolean);
  if (only.length) feed.keywords = only;

  const btn = $("src-add");
  btn.disabled = true;
  btn.textContent = "saving…";
  try {
    await changeCustom((d) => {
      if (d.feeds.some((f) => normUrl(f.url) === normUrl(url))) return d; // added from another device meanwhile
      if (newTopic && !d.topics.some((t) => t.name.toLowerCase() === newTopic.name.toLowerCase())) d.topics.push(newTopic);
      d.feeds.push(feed);
      return d;
    }, `feeds: add ${feed.name} (${topic})`);
    $("src-form").reset();
    $("src-newtopic").hidden = true;
    toast(`added ${feed.name}: fetching now, stories in ~2 min`);
  } catch (err) {
    toast("not saved: " + err.message);
  }
  btn.disabled = false;
  renderSources();
};

async function removeFeed(f, btn) {
  if (btn.dataset.armed !== "1") { // two taps instead of a blocking confirm()
    btn.dataset.armed = "1";
    btn.textContent = "sure?";
    setTimeout(() => { if (btn.isConnected) { btn.dataset.armed = ""; btn.textContent = "rm"; } }, 3000);
    return;
  }
  if (!gh.token || !gh.repo) { toast("connect github first (below)"); return; }
  btn.disabled = true;
  try {
    await changeCustom((d) => {
      d.feeds = d.feeds.filter((x) => normUrl(x.url) !== normUrl(f.url));
      const used = new Set(d.feeds.map((x) => String(x.topic).toLowerCase())); // drop new topics nothing uses
      d.topics = d.topics.filter((t) => used.has(t.name.toLowerCase()));
      return d;
    }, `feeds: remove ${f.name || f.url}`);
    toast(`removed ${f.name || f.url}`);
  } catch (err) {
    toast("not removed: " + err.message);
  }
  renderSources();
}

$("gh-connect").onclick = async () => {
  const repo = $("gh-repo").value.trim().replace(/^https:\/\/github\.com\//, "").replace(/\/+$/, "");
  const token = $("gh-token").value.trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return invalid($("gh-repo"), "repo looks like owner/name");
  if (!token) return invalid($("gh-token"), "paste the token");
  const btn = $("gh-connect");
  btn.disabled = true;
  btn.textContent = "checking…";
  const old = { repo: gh.repo, token: gh.token };
  Object.assign(gh, { repo, token });
  try {
    const res = await ghFetch("");
    if (res.status === 404) throw new Error("repo not found, or the token can't see it");
    const info = await res.json();
    if (info.permissions && !info.permissions.push) throw new Error("this account can't write to that repo");
    store.set("ghRepo", repo);
    store.set("ghToken", token);
    $("gh-token").value = "";
    toast("connected: you can add feeds now");
    await loadCustom();
  } catch (err) {
    Object.assign(gh, old);
    toast("not connected: " + err.message);
  }
  btn.disabled = false;
  btn.textContent = "connect";
  renderSources();
};
$("gh-disconnect").onclick = () => {
  gh.token = "";
  store.set("ghToken", "");
  toast("token removed from this device");
  renderSources();
};

// ---------- settings ----------
async function renderSettings() {
  renderSources();
  if (state.view === "settings" && !customLoaded) loadCustom();
  const status = $("push-status"), help = $("push-help");
  const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const sub = supported ? await currentSubscription().catch(() => null) : null;
  $("push-sub").hidden = !sub;
  $("push-test").hidden = !(supported && Notification.permission === "granted");
  $("push-enable").hidden = !!sub;
  status.className = "pill";
  if (!supported) {
    status.textContent = "n/a";
    status.classList.add("bad");
    help.textContent = isIOS && !isStandalone() ? "On iPhone, add newsdex to your Home Screen first." : "This browser doesn't support web push.";
    $("push-enable").hidden = true;
  } else if (Notification.permission === "denied") {
    status.textContent = "blocked";
    status.classList.add("bad");
    help.textContent = "Allow notifications in site settings.";
    $("push-enable").hidden = true;
  } else if (sub) {
    status.textContent = "on";
    status.classList.add("ok");
    help.textContent = `Push for AI-rated stories ≥${state.data.notifyMinScore ?? 8}.`;
    $("push-json").value = JSON.stringify([sub.toJSON()]);
  } else {
    status.textContent = "off";
    help.textContent = state.data.vapidPublicKey ? "Get pinged when something critical lands." : "Server keys missing: add the VAPID secrets.";
  }

  const ist = $("install-status"), ihelp = $("install-help");
  ist.className = "pill";
  $("install-row").hidden = !installEvent;
  if (isStandalone()) { ist.textContent = "installed"; ist.classList.add("ok"); ihelp.textContent = "Running as an app."; }
  else if (installEvent) { ist.textContent = "ready"; ihelp.textContent = "Add newsdex to your home screen."; }
  else if (isIOS) { ist.textContent = "manual"; ihelp.textContent = "Safari: Share → Add to Home Screen."; }
  else { ist.textContent = "manual"; ihelp.textContent = "Browser menu (⋮) → Install app."; }

  const votes = Object.values(state.votes);
  $("fb-up").textContent = votes.filter((v) => v.vote === 1).length;
  $("fb-down").textContent = votes.filter((v) => v.vote === -1).length;
  $("fb-saved").textContent = Object.keys(state.saved).length;
  $("fb-read").textContent = Object.keys(state.read).length;

  const d = state.data;
  $("about").textContent =
    `${d.articles.length} stories (7 days) from direct RSS feeds · topics: ${topicMeta().map((t) => t.short).join(", ") || "—"} · ` +
    `ai: ${aiMode() === "llm" ? d.ai?.model || "llm" : "offline (keyword mode)"} · synced ${d.updated ? since(d.updated) : "never"}.`;
}

$("fb-export").onclick = () => {
  const rows = Object.entries(state.votes).map(([id, v]) => ({ id, ...v, read: isRead({ id }) }));
  const blob = new Blob([JSON.stringify(rows, null, 2)], { type: "application/json" });
  const a = el("a");
  a.href = URL.createObjectURL(blob);
  a.download = `newsdex-feedback-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
$("fb-clear").onclick = () => {
  if (!confirm("Clear all votes on this device?")) return;
  state.votes = {};
  store.set("votes", {});
  renderSettings();
  toast("votes cleared");
};
$("read-clear").onclick = () => {
  state.read = {};
  store.set("read", {});
  renderSettings();
  toast("read history cleared");
};

// ---------- start ----------

applyTheme();
applyCompact();
renderFilterButton();
renderCmd();
renderSavedBadge();
const startView = new URLSearchParams(location.search).get("view");
if (["saved", "settings"].includes(startView)) show(startView);
load();
