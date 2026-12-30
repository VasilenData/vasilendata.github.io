// Live revert monitor. Reads Wikimedia's public event streams in the browser and runs the pipeline's
// revert join (revertjoin.mjs, a pinned copy of web/revertjoin.mjs in wiki-stream-lakehouse) on them.
// No server, no cookies, no analytics. Usernames are dropped before anything is stored or shown.
import { RevertJoin, slimEdit, slimRevert, editorType } from "./revertjoin.mjs";

// Revert tags come from mediawiki.revision_tags_change.v1; Wikimedia deprecated mediawiki.revision-tags-change
// on 30 November 2026 (see docs/SCHEMA_CONTRACT.md in wiki-stream-lakehouse).
const STREAM = "https://stream.wikimedia.org/v2/stream/recentchange,mediawiki.revision_tags_change.v1";
const WINDOW = 1800; // seconds, as in job.py
const SESSION_CAP_MS = 40 * 60 * 1000;
const HIDDEN_PAUSE_MS = 60 * 1000;
const RESUME_WINDOW_MS = 10 * 60 * 1000;
const SHOW_ROWS = 40;
const BUCKETS = [
  [60, "Under 1 min"],
  [120, "1 to 2 min"],
  [300, "2 to 5 min"],
  [600, "5 to 10 min"],
  [1200, "10 to 20 min"],
  [1800, "20 to 30 min"],
];
const WIKI_HOST = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.(wikipedia|wikidata|wikimedia|wiktionary|wikibooks|wikinews|wikiquote|wikisource|wikiversity|wikivoyage|mediawiki|wikifunctions)\.org$/;

const $ = (id) => document.getElementById(id);
const num = (n) => n.toLocaleString("en-US");
const MINUS = "\u2212";

let es = null;
let s = null; // session
let pausedAt = null;
let pauseReason = null;
let hiddenTimer = null;
let dirty = true;
let lastRendered = 0;

function newSession() {
  s = {
    wiki: $("wiki").value,
    backMin: Number($("from").value) || 0,
    openedSec: Math.floor(Date.now() / 1000) - (Number($("from").value) || 0) * 60, // session start, event time
    catchingUp: false,
    activeMs: 0,
    capBase: 0, // active time when the 40-minute allowance last started
    segmentStart: null,
    bytes: 0,
    reconnects: 0,
    lastDt: null,
    matches: [],
    seconds: [],
    buckets: BUCKETS.map(() => 0),
    tags: { total: 0, older: 0, beforeOpen: 0 },
    closed: { human: 0, humanMatched: 0, bot: 0, botMatched: 0 },
  };
  s.join = new RevertJoin({ windowSeconds: WINDOW, onMatch, onEditClosed });
  dirty = true;
}

function onMatch(m) {
  s.seconds.push(m.seconds_to_revert);
  const b = BUCKETS.findIndex(([max]) => m.seconds_to_revert < max);
  s.buckets[b === -1 ? BUCKETS.length - 1 : b]++;
  s.matches.push({
    wiki: m.wiki,
    rev_id: m.rev_id,
    title: m.title,
    editor: m.extra.editor,
    site: m.extra.site,
    diff: m.extra.server ? `${m.extra.server}/index.php?diff=prev&oldid=${m.rev_id}` : "",
    bytes_delta: m.bytes_delta,
    event_ts: m.event_ts,
    tagged_ts: m.tagged_ts,
    seconds_to_revert: m.seconds_to_revert,
    shownAt: 0,
  });
  dirty = true;
}

function onEditClosed(e) {
  const c = s.closed;
  if (e.bot) {
    c.bot++;
    if (e.matched) c.botMatched++;
  } else {
    c.human++;
    if (e.matched) c.humanMatched++;
  }
}

function serverOf(raw) {
  const base = typeof raw.server_url === "string" ? raw.server_url : "";
  const path = typeof raw.server_script_path === "string" ? raw.server_script_path : "/w";
  return WIKI_HOST.test(base) && /^\/[a-z]*$/.test(path) ? base + path : "";
}

function siteOf(raw) {
  const name = typeof raw.server_name === "string" ? raw.server_name : "";
  return name.replace(/^www\./, "").replace(/\.org$/, "") || raw.wiki || "";
}

function onMessage(ev) {
  s.bytes += ev.data.length;
  let raw;
  try {
    raw = JSON.parse(ev.data);
  } catch {
    return;
  }
  const stream = raw && raw.meta && typeof raw.meta.stream === "string" ? raw.meta.stream : "";
  if (raw.meta && typeof raw.meta.dt === "string") {
    s.lastDt = raw.meta.dt;
    if (s.catchingUp && Date.parse(raw.meta.dt) > Date.now() - 20000) {
      s.catchingUp = false;
      setStatus("live", "Live, caught up");
    }
  }
  if (stream.endsWith("recentchange")) {
    const rec = slimEdit(raw);
    if (!rec || (s.wiki && rec.wiki !== s.wiki)) return;
    rec.user = ""; // the join never uses it; drop it before it is held
    s.join.addEdit(rec, { editor: editorType(raw), server: serverOf(raw), site: siteOf(raw) });
  } else if (stream === "mediawiki.revision_tags_change.v1") {
    const rec = slimRevert(raw);
    if (!rec || (s.wiki && rec.wiki !== s.wiki)) return;
    if (s.join.addRevert(rec)) {
      s.tags.total++;
      if (rec.tagged_ts - rec.rev_ts > WINDOW) s.tags.older++;
      if (rec.rev_ts < s.openedSec) s.tags.beforeOpen++;
    }
  }
  dirty = true;
}

function setStatus(kind, text) {
  const el = $("status");
  el.dataset.kind = kind;
  $("status-text").textContent = text;
}

// A new session starts now, or `backMin` minutes back; Wikimedia replays from that time.
function connectFresh() {
  const back = s.backMin ? new Date(Date.now() - s.backMin * 60000).toISOString() : null;
  s.catchingUp = Boolean(back);
  connect(back);
}

function connect(since) {
  disconnect();
  const url = since ? `${STREAM}?since=${encodeURIComponent(since)}` : STREAM;
  setStatus("wait", since ? "Connecting and replaying from the chosen time" : "Connecting to Wikimedia");
  es = new EventSource(url);
  es.onopen = () => {
    if (s.catchingUp) setStatus("wait", `Catching up from ${s.backMin} minutes ago`);
    else setStatus("live", "Live");
    if (s.segmentStart === null) s.segmentStart = Date.now();
  };
  es.onerror = () => {
    if (!es) return;
    if (es.readyState === EventSource.CONNECTING) {
      s.reconnects++;
      setStatus("wait", "Connection dropped, reconnecting");
    } else {
      setStatus("error", "The stream is unavailable. Try Resume in a minute.");
      stopClock();
      pausedAt = Date.now();
      pauseReason = "error";
      $("toggle").textContent = "Resume";
      es = null;
    }
  };
  es.onmessage = onMessage;
  $("toggle").textContent = "Pause";
}

function disconnect() {
  if (es) {
    es.onerror = null;
    es.close();
    es = null;
  }
}

function stopClock() {
  if (s && s.segmentStart !== null) {
    s.activeMs += Date.now() - s.segmentStart;
    s.segmentStart = null;
  }
}

function pause(reason) {
  if (!es) return;
  disconnect();
  stopClock();
  pausedAt = Date.now();
  pauseReason = reason;
  const text = {
    user: "Paused",
    hidden: "Paused while this tab is in the background",
    cap: "Paused after 40 minutes to save data. Resume to keep going.",
  }[reason];
  setStatus("paused", text);
  $("toggle").textContent = "Resume";
  dirty = true;
}

function resume() {
  const recent = pausedAt !== null && Date.now() - pausedAt < RESUME_WINDOW_MS && s && s.lastDt;
  pausedAt = null;
  pauseReason = null;
  if (recent) {
    s.capBase = s.activeMs;
    connect(s.lastDt);
  } else {
    newSession();
    connectFresh();
  }
}

function activeMs() {
  return s.activeMs + (s.segmentStart !== null ? Date.now() - s.segmentStart : 0);
}

function median(values) {
  if (!values.length) return null;
  const v = [...values].sort((a, b) => a - b);
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

function duration(sec) {
  sec = Math.round(sec);
  if (sec < 60) return `${sec} s`;
  const m = Math.floor(sec / 60);
  const r = sec % 60;
  return r ? `${m} min ${r} s` : `${m} min`;
}

function clock(ms) {
  const t = Math.floor(ms / 1000);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

const utc = (sec) => new Date(sec * 1000).toISOString().slice(11, 19);
const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(2)}%` : "n/a");
const signed = (n) => (n > 0 ? `+${num(n)}` : n < 0 ? `${MINUS}${num(-n)}` : "0");

function renderRows() {
  const tbody = $("rows");
  const shown = [...s.matches].sort((x, y) => y.tagged_ts - x.tagged_ts || y.event_ts - x.event_ts).slice(0, SHOW_ROWS);
  if (!shown.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 6;
    td.className = "empty";
    td.textContent =
      s.join.stats.reverts > 0
        ? "Revert tags are arriving. A row appears here when one undoes an edit made during this session, within 30 minutes of it."
        : "Waiting for the first revert tags.";
    tr.append(td);
    tbody.replaceChildren(tr);
    return;
  }
  const now = Date.now();
  tbody.replaceChildren(
    ...shown.map((m) => {
      const tr = document.createElement("tr");
      if (!m.shownAt) m.shownAt = now;
      if (now - m.shownAt < 3000) tr.className = "new";
      const cell = (text, cls) => {
        const td = document.createElement("td");
        td.textContent = text;
        if (cls) td.className = cls;
        return td;
      };
      const page = document.createElement("td");
      page.className = "page";
      if (m.diff) {
        const a = document.createElement("a");
        a.href = m.diff;
        a.textContent = m.title || `revision ${m.rev_id}`;
        a.rel = "noopener noreferrer";
        a.target = "_blank";
        page.append(a);
      } else {
        page.textContent = m.title || `revision ${m.rev_id}`;
      }
      tr.append(
        cell(utc(m.event_ts), "num"),
        cell(m.site),
        page,
        cell(m.editor),
        cell(signed(m.bytes_delta), "num"),
        cell(duration(m.seconds_to_revert), "num"),
      );
      return tr;
    }),
  );
}

function renderBars() {
  const total = s.buckets.reduce((a, b) => a + b, 0);
  const max = Math.max(1, ...s.buckets);
  s.buckets.forEach((count, i) => {
    $(`bar-${i}`).style.setProperty("--w", `${(100 * count) / max}%`);
    $(`bar-n-${i}`).textContent = total ? `${num(count)} (${Math.round((100 * count) / total)}%)` : "0";
  });
}

function render() {
  if (!s) return;
  const st = s.join.stats;
  $("elapsed").textContent = clock(activeMs());
  $("downloaded").textContent = `${(s.bytes / 1e6).toFixed(1)} MB`;
  if (!dirty) return;
  dirty = false;
  $("n-edits").textContent = num(st.edits_with_revision);
  $("n-tags").textContent = num(st.reverts);
  $("n-matched").textContent = num(st.matched);
  const med = median(s.seconds);
  $("n-median").textContent = med === null ? "\u2013" : duration(med);

  const c = s.closed;
  if (st.edits_window_closed > 0) {
    $("rate").textContent = pct(st.matched_window_closed, st.edits_window_closed);
    $("rate").classList.remove("pending");
    $("rate-note").textContent =
      `of ${num(st.edits_window_closed)} edits whose 30-minute window has closed. ` +
      `Human ${pct(c.humanMatched, c.human)}, bot ${pct(c.botMatched, c.bot)}.`;
  } else {
    $("rate").textContent = "Settles 32 minutes into the session";
    $("rate").classList.add("pending");
    $("rate-note").textContent =
      `An edit counts once its 30-minute window and the 2-minute late allowance have passed. ` +
      `So far ${num(st.matched)} of ${num(st.edits_with_revision)} edits are reverted, but most of their windows are still open.`;
  }

  const t = s.tags;
  $("old-share").textContent = t.total ? `${Math.round((100 * t.older) / t.total)}%` : "\u2013";
  $("old-note").textContent = t.total
    ? `of ${num(t.total)} revert tags undid an edit more than 30 minutes old, so a 30-minute stream window can never match them. ` +
      `${Math.round((100 * t.beforeOpen) / t.total)}% undid an edit made before this session's start, so it had no edit to match.`
    : "Waiting for revert tags.";

  const state = s.join.stateSize;
  $("h-state").textContent = `${num(state.edits)} edits, ${num(state.reverts)} tags`;
  const wm = s.join.watermark;
  $("h-watermark").textContent = Number.isFinite(wm) ? `${utc(wm)} UTC` : "waiting for both streams";
  $("h-late").textContent = num(st.late_edits + st.late_reverts);
  $("h-dupes").textContent = num(st.duplicate_edits + st.duplicate_reverts);
  $("h-reconnects").textContent = num(s.reconnects);

  renderBars();
  renderRows();
  $("csv").disabled = s.matches.length === 0;
}

function csvCell(v) {
  let text = v === null || v === undefined ? "" : String(v);
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`; // keep spreadsheets from running it
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function downloadCsv() {
  const head = ["wiki", "rev_id", "title", "editor_type", "bytes_delta", "edit_time_utc", "tag_time_utc", "seconds_to_revert", "diff_url"];
  const iso = (sec) => new Date(sec * 1000).toISOString().replace(".000Z", "Z");
  const lines = [head.join(",")].concat(
    s.matches.map((m) =>
      [m.wiki, m.rev_id, m.title, m.editor, m.bytes_delta, iso(m.event_ts), iso(m.tagged_ts), m.seconds_to_revert, m.diff]
        .map(csvCell)
        .join(","),
    ),
  );
  const blob = new Blob([lines.join("\n") + "\n"], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `wikipedia-reverts-${new Date().toISOString().slice(0, 16).replace(":", "")}.csv`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function init() {
  if (!("EventSource" in window)) {
    setStatus("error", "This browser cannot read event streams.");
    return;
  }
  const params = new URLSearchParams(location.search);
  for (const key of ["wiki", "from"]) {
    const wanted = params.get(key);
    if (wanted && [...$(key).options].some((o) => o.value === wanted)) $(key).value = wanted;
  }

  $("toggle").addEventListener("click", () => (es ? pause("user") : resume()));
  const restart = () => {
    const url = new URL(location.href);
    for (const key of ["wiki", "from"]) {
      const v = $(key).value;
      if (v && v !== "0") url.searchParams.set(key, v);
      else url.searchParams.delete(key);
    }
    history.replaceState(null, "", url);
    const live = es !== null || pausedAt === null;
    disconnect();
    stopClock();
    newSession();
    pausedAt = null;
    if (live) connectFresh();
    else setStatus("paused", "Paused. Resume starts a new session with these settings.");
  };
  $("wiki").addEventListener("change", restart);
  $("from").addEventListener("change", restart);
  $("csv").addEventListener("click", downloadCsv);

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (es) hiddenTimer = setTimeout(() => pause("hidden"), HIDDEN_PAUSE_MS);
    } else {
      clearTimeout(hiddenTimer);
      if (pauseReason === "hidden") resume();
    }
  });

  newSession();
  const saveData = navigator.connection && navigator.connection.saveData;
  if (saveData) {
    pausedAt = Date.now();
    pauseReason = "user";
    setStatus("paused", "Data saver is on, so the stream has not started. Press Start.");
    $("toggle").textContent = "Start";
  } else {
    connectFresh();
  }

  setInterval(() => {
    if (s && s.segmentStart !== null && activeMs() - s.capBase > SESSION_CAP_MS && es) pause("cap");
    const now = performance.now();
    if (now - lastRendered >= 900) {
      lastRendered = now;
      render();
    }
  }, 250);
  render();
}

init();
