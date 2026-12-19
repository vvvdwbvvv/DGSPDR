"use strict";

// attention: 0 = fine, 1 = worth a look, 2 = act on it.
const STATUS = {
  queued:    { label: "Queued",    tone: "pending", active: true,  attention: 0, actions: ["log", "cancel"] },
  running:   { label: "Running",   tone: "live",    active: true,  attention: 0, actions: ["log", "cancel"] },
  succeeded: { label: "Succeeded", tone: "good",    active: false, attention: 0, actions: ["log"] },
  failed:    { label: "Failed",    tone: "bad",     active: false, attention: 2, actions: ["log", "retry"] },
  cancelled: { label: "Cancelled", tone: "muted",   active: false, attention: 1, actions: ["log", "retry"] },
};
const NEVER_RUN = { label: "Never run", tone: "none", active: false, attention: 0, actions: [] };
const statusOf = (run) =>
  !run ? NEVER_RUN : STATUS[run.status] ?? { ...NEVER_RUN, label: String(run.status), tone: "muted", actions: ["log"] };

const enc = encodeURIComponent;
// startsRun: the backend allows one active run per job, so these actions are disabled while the job is busy.
const ACTIONS = {
  start:  { label: "Run",    busy: "Starting…",   failed: "Couldn't start the run",  style: "btn-run",   mutates: true,  startsRun: true,  perform: (id) => api(`/api/jobs/${enc(id)}/runs`, "POST") },
  cancel: { label: "Cancel", busy: "Cancelling…", failed: "Couldn't cancel the run", style: "btn-quiet", mutates: true,  startsRun: false, perform: (id) => api(`/api/runs/${enc(id)}/cancel`, "POST") },
  retry:  { label: "Retry",  busy: "Retrying…",   failed: "Couldn't retry the run",  style: "btn-quiet", mutates: true,  startsRun: true,  perform: (id) => api(`/api/runs/${enc(id)}/retry`, "POST") },
  log:    { label: "Log",    failed: "Couldn't open the log",   style: "btn-quiet", mutates: false, startsRun: false, perform: (id) => openLog(id) },
};

const svg = (body) => `<svg viewBox="0 0 16 16" aria-hidden="true">${body}</svg>`;
const TONE_ICON = {
  live: `<i class="pulse" aria-hidden="true"></i>`,
  pending: svg(`<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2 1.3"/>`),
  good: svg(`<path d="m4.4 8.3 2.4 2.4 4.8-5.2"/>`),
  bad: svg(`<path d="m5.2 5.2 5.6 5.6m0-5.6-5.6 5.6"/>`),
  muted: svg(`<circle cx="8" cy="8" r="5.5"/><path d="m4.3 11.7 7.4-7.4"/>`),
  none: svg(`<circle cx="8" cy="8" r="5.5" stroke-dasharray="2.2 2.2"/>`),
};
const PLAY = svg(`<path d="M5 3.5v9l7.5-4.5z" class="fill"/>`);

// Escaping happens once, here: every interpolated value is text unless it is already Safe markup.
class Safe { constructor(markup) { this.markup = markup; } }
const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const toHtml = (value) =>
  value instanceof Safe ? value.markup
  : Array.isArray(value) ? value.map(toHtml).join("")
  : value == null || value === false ? ""
  : String(value).replace(/[&<>"']/g, (char) => ESCAPES[char]);
const html = (strings, ...values) => new Safe(strings.reduce((out, part, i) => out + toHtml(values[i - 1]) + part));
const trusted = (markup) => new Safe(markup);

const painted = new WeakMap();
function paint(element, view) {
  const markup = toHtml(view);
  if (painted.get(element) === markup) return;
  element.innerHTML = markup;
  painted.set(element, markup);
}

const NUMBER = new Intl.NumberFormat("en-US");
const CLOCK = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const STAMP = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const fmtCount = (n) => NUMBER.format(n);
const fmtStamp = (iso) => (iso ? STAMP.format(new Date(iso)) : "—");
const pad = (n) => String(n).padStart(2, "0");

function fmtDuration(seconds) {
  if (seconds == null || !Number.isFinite(Number(seconds))) return "—";
  const s = Math.max(0, Math.round(seconds));
  const m = Math.floor(s / 60), h = Math.floor(m / 60), d = Math.floor(h / 24);
  if (s < 60) return `${s}s`;
  if (m < 60) return `${m}m ${pad(s % 60)}s`;
  if (h < 24) return `${h}h ${pad(m % 60)}m`;
  return `${d}d ${h % 24}h`;
}

function fmtAgo(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60), h = Math.floor(m / 60);
  if (s < 10) return "just now";
  if (s < 60) return `${s}s ago`;
  if (m < 60) return `${m}m ago`;
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

const $ = (selector) => document.querySelector(selector);
const state = {
  overview: null,
  jobs: [],
  runs: [],
  tails: new Map(),
  pending: new Set(),
  error: null,
  sync: "connecting",
  syncedAt: null,
  skewMs: 0,
  loading: false,
  logRunId: null,
};

async function api(path, method = "GET") {
  const init = method === "GET" ? {} : { method, headers: { "Content-Type": "application/json" }, body: "{}" };
  const response = await fetch(path, init);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status})`);
  return body;
}

// The running run's server-side elapsed time anchors the client clock, so ticking timers match the server.
function clockSkew(runs) {
  const run = runs.find((r) => statusOf(r).active && r.started_at && r.duration_seconds != null);
  return run ? run.duration_seconds * 1000 - (Date.now() - Date.parse(run.started_at)) : state.skewMs;
}

async function loadTails() {
  const wanted = [
    ...state.runs.filter((run) => statusOf(run).active),
    ...state.jobs.map((job) => job.latest_run).filter((run) => statusOf(run).attention),
  ];
  const tails = new Map();
  await Promise.all(wanted.map(async (run) => {
    const cached = state.tails.get(run.run_id);
    if (cached && cached.status === run.status && !statusOf(run).active) return tails.set(run.run_id, cached);
    try {
      const detail = await api(`/api/runs/${enc(run.run_id)}`);
      tails.set(run.run_id, { status: run.status, log: detail.log || "" });
    } catch {
      if (cached) tails.set(run.run_id, cached);
    }
  }));
  state.tails = tails;
}

async function load() {
  state.loading = true;
  renderChrome();
  try {
    const [overview, jobs, runs] = await Promise.all([api("/api/overview"), api("/api/jobs"), api("/api/runs")]);
    Object.assign(state, { overview, jobs: jobs.jobs, runs: runs.runs });
    state.skewMs = clockSkew(state.runs);
    await loadTails();
    Object.assign(state, { sync: "live", syncedAt: new Date() });
    if (state.error?.source === "refresh") state.error = null;
    if (state.logRunId) await loadLog();
  } catch (error) {
    state.sync = "offline";
    state.error = { source: "refresh", message: `Couldn't refresh run state: ${error.message}` };
  } finally {
    state.loading = false;
    render();
  }
}

// Coalesces overlapping refreshes; a caller always waits for a load that started after its call.
let inFlight = null;
let queued = null;
function refresh() {
  if (!inFlight) {
    inFlight = load().finally(() => { inFlight = null; });
    return inFlight;
  }
  queued ??= inFlight.then(() => { queued = null; return refresh(); });
  return queued;
}

async function runAction(name, id) {
  const action = ACTIONS[name];
  if (!action.mutates) return action.perform(id);
  const key = `${name}:${id}`;
  if (state.pending.has(key)) return;
  state.pending.add(key);
  render();
  try {
    await action.perform(id);
    if (state.error?.source === "action") state.error = null;
  } catch (error) {
    state.error = { source: "action", message: `${action.failed}: ${error.message}` };
  }
  await refresh();
  state.pending.delete(key);
  render();
}

const jobsNeedingAttention = () =>
  state.jobs
    .filter((job) => statusOf(job.latest_run).attention)
    .sort((a, b) =>
      statusOf(b.latest_run).attention - statusOf(a.latest_run).attention ||
      Date.parse(b.latest_run.created_at) - Date.parse(a.latest_run.created_at));

const activeRuns = () => state.runs.filter((run) => statusOf(run).active);

function progressOf(log) {
  if (!log) return null;
  const stats = [...log.matchAll(/Crawled (\d+) pages \(at (\d+) pages\/min\), scraped (\d+) items/g)].at(-1);
  const last = log.split("\n").map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
  return {
    pages: stats ? Number(stats[1]) : null,
    perMinute: stats ? Number(stats[2]) : null,
    items: stats ? Number(stats[3]) : null,
    last: last.replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\s*/, ""),
  };
}

function causeOf(run) {
  const lines = (state.tails.get(run.run_id)?.log ?? "").split("\n");
  const exception = lines.findLast((line) => /^[\w.]+(Error|Exception)\b/.test(line));
  const logged = lines.findLast((line) => /\] (ERROR|CRITICAL):/.test(line));
  return exception || logged?.replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\s*/, "") || run.error || null;
}

// ---- view pieces -----------------------------------------------------------

const since = (iso) => (iso ? html`<time data-since="${iso}" datetime="${iso}" title="${fmtStamp(iso)}"></time>` : "—");
const elapsed = (run) => (run.started_at ? html`<span data-elapsed="${run.started_at}"></span>` : "waiting");

function badge(run) {
  const s = statusOf(run);
  return html`<span class="badge" data-tone="${s.tone}">${trusted(TONE_ICON[s.tone])}${s.label}</span>`;
}

const jobIsBusy = (jobId) => statusOf(state.jobs.find((job) => job.id === jobId)?.latest_run).active;

function actionButton(name, id, { jobId, context }) {
  const action = ACTIONS[name];
  const busy = state.pending.has(`${name}:${id}`);
  const blocked = action.startsRun && jobIsBusy(jobId);
  const flags = busy ? trusted(' disabled aria-busy="true"') : blocked ? trusted(' disabled title="This job already has an active run"') : "";
  return html`<button type="button" class="btn ${action.style}" data-action="${name}" data-id="${id}" aria-label="${action.label} ${context}"${flags}>${name === "start" && !busy ? trusted(PLAY) : ""}${busy ? action.busy : action.label}</button>`;
}

const runActions = (run) => statusOf(run).actions.map((name) =>
  actionButton(name, run.run_id, { jobId: run.job_id, context: `${run.job_label} run ${run.run_id}` }));

function stageGraph(stages, tone = "none") {
  return html`<ol class="stages" data-tone="${tone}" aria-label="Stages: ${stages.join(" then ")}">${stages.map((name, i) =>
    html`<li class="stage"><span class="stage-box"><span class="stage-i">${i + 1}</span>${name}</span></li>`)}</ol>`;
}

const empty = (title, body, tone = "none") =>
  html`<div class="empty" data-tone="${tone}">${trusted(TONE_ICON[tone])}<div><strong>${title}</strong><p>${body}</p></div></div>`;

// ---- sections --------------------------------------------------------------

function summaryView() {
  const active = activeRuns();
  const attention = jobsNeedingAttention();
  const idle = state.jobs.filter((job) => !statusOf(job.latest_run).active);
  const order = Object.keys(STATUS);
  const rank = (status) => (order.includes(status) ? order.indexOf(status) : order.length);
  const history = Object.entries(state.overview.run_counts || {})
    .filter(([, n]) => n > 0)
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([status, n]) => ({ n, s: statusOf({ status }) }));
  const total = history.reduce((sum, h) => sum + h.n, 0);
  const worst = attention[0] ? statusOf(attention[0].latest_run) : null;
  const calm = state.runs.length ? "good" : "none";
  const tally = (runs) => {
    const counts = new Map();
    for (const label of runs.map((run) => statusOf(run).label.toLowerCase())) counts.set(label, (counts.get(label) ?? 0) + 1);
    return [...counts].map(([label, n]) => `${n} ${label}`).join(" · ");
  };

  return html`
    <a class="stat" href="#live" data-tone="${active.length ? "live" : "none"}">
      <span class="stat-label">${trusted(TONE_ICON[active.length ? "live" : "none"])}Running</span>
      <span class="stat-value">${state.overview.active_runs ?? active.length}</span>
      <span class="stat-sub">${active.length ? active.map((run) => run.job_label).join(", ") : "Nothing in flight"}</span>
    </a>
    <a class="stat" href="#attention" data-tone="${worst ? worst.tone : calm}">
      <span class="stat-label">${trusted(TONE_ICON[worst ? worst.tone : calm])}Needs attention</span>
      <span class="stat-value">${attention.length}<small>${attention.length === 1 ? " job" : " jobs"}</small></span>
      <span class="stat-sub">${attention.length ? tally(attention.map((job) => job.latest_run)) : state.runs.length ? "Every latest run finished cleanly" : "Nothing has run yet"}</span>
    </a>
    <a class="stat" href="#jobs" data-tone="none">
      <span class="stat-label">${trusted(PLAY)}Ready to start</span>
      <span class="stat-value">${idle.length}<small> / ${state.jobs.length} jobs</small></span>
      <span class="stat-sub">${idle.length === state.jobs.length ? "All jobs idle" : `${state.jobs.length - idle.length} busy with an active run`}</span>
    </a>
    <a class="stat stat-history" href="#runs" data-tone="none">
      <span class="stat-label">Run history</span>
      <span class="stat-value">${fmtCount(total)}<small> runs recorded</small></span>
      ${total
        ? html`<span class="segbar" role="img" aria-label="${history.map((h) => `${h.n} ${h.s.label.toLowerCase()}`).join(", ")}">${history.map((h) =>
            html`<i data-tone="${h.s.tone}" style="flex-grow:${h.n}" title="${h.s.label}: ${h.n}"></i>`)}</span>
          <span class="legend">${history.map((h) => html`<span data-tone="${h.s.tone}"><i></i>${h.n} ${h.s.label.toLowerCase()}</span>`)}</span>`
        : html`<span class="stat-sub">No runs yet</span>`}
    </a>`;
}

function liveCard(run) {
  const s = statusOf(run);
  const job = state.jobs.find((j) => j.id === run.job_id);
  const progress = progressOf(state.tails.get(run.run_id)?.log);
  const figure = (label, value) => html`<div><dt>${label}</dt><dd>${value}</dd></div>`;
  return html`
    <article class="live-card" data-tone="${s.tone}">
      <div class="live-head">
        ${badge(run)}
        <h3>${run.job_label}</h3>
        <code class="run-id">${run.run_id}</code>
        <div class="live-actions">${runActions(run)}</div>
      </div>
      <dl class="live-figures">
        ${figure("Elapsed", elapsed(run))}
        ${figure("Pages", progress?.pages != null ? fmtCount(progress.pages) : "—")}
        ${figure("Items", progress?.items != null ? fmtCount(progress.items) : "—")}
        ${figure("Rate", progress?.perMinute != null ? `${fmtCount(progress.perMinute)}/min` : "—")}
      </dl>
      ${job ? stageGraph(job.stages, s.tone) : ""}
      <p class="live-tail" title="${progress?.last}">${progress?.last || "No output yet"}</p>
    </article>`;
}

function attentionItem(job) {
  const run = job.latest_run;
  const s = statusOf(run);
  const cause = causeOf(run);
  return html`
    <li class="attn" data-tone="${s.tone}">
      <div class="attn-body">
        <div class="attn-title">${badge(run)}<strong>${job.label}</strong>${since(run.finished_at || run.created_at)}</div>
        ${cause ? html`<p class="attn-cause" title="${cause}">${cause}</p>` : ""}
        <p class="attn-meta">exit ${run.exit_code ?? "—"} · ran ${fmtDuration(run.duration_seconds)} · <code class="run-id">${run.run_id}</code></p>
      </div>
      <div class="attn-actions">${runActions(run)}</div>
    </li>`;
}

function jobRow(job) {
  const run = job.latest_run;
  const s = statusOf(run);
  const action = actionButton("start", job.id, { jobId: job.id, context: job.label });
  const last = run
    ? html`${badge(run)}<span class="last-meta">${since(s.active ? run.started_at || run.created_at : run.finished_at || run.created_at)}${s.active ? "" : html` · ${fmtDuration(run.duration_seconds)}`}</span>`
    : html`<span class="never">Never run</span>`;
  return html`
    <tr data-tone="${s.tone}">
      <td class="c-job"><span class="job-label">${job.label}</span><span class="job-desc">${job.description}</span></td>
      <td class="c-stages">${stageGraph(job.stages, s.active ? s.tone : "none")}</td>
      <td class="c-last">${last}</td>
      <td class="c-action">${action}</td>
    </tr>`;
}

function runRow(run) {
  const s = statusOf(run);
  const exitTone = run.exit_code == null ? "none" : run.exit_code === 0 ? "good" : "bad";
  return html`
    <tr data-tone="${s.tone}">
      <td class="c-status">${badge(run)}</td>
      <td class="c-job"><span class="job-label">${run.job_label}</span><code class="run-id">${run.run_id}</code></td>
      <td class="c-start"><span>${fmtStamp(run.started_at || run.created_at)}</span>${since(run.started_at || run.created_at)}</td>
      <td class="c-dur num" data-label="Duration">${s.active ? elapsed(run) : fmtDuration(run.duration_seconds)}</td>
      <td class="c-exit num" data-label="Exit" data-exit="${exitTone}">${run.exit_code ?? "—"}</td>
      <td class="c-actions">${runActions(run)}</td>
    </tr>`;
}

function dataView(data) {
  if (!data.available) {
    return html`
      <div class="db-down">
        ${trusted(svg(`<path d="M8 1.8 15 14H1z"/><path d="M8 6.2v3.6M8 11.6v.4"/>`))}
        <div>
          <strong>Crawler database unavailable</strong>
          <p>${data.error || "The crawler database could not be read."}</p>
          <p class="hint">Jobs can still be started, cancelled and inspected. Row counts come back once the database is readable.</p>
          <code class="path">${data.path}</code>
        </div>
      </div>`;
  }
  const entries = Object.entries(data.tables || {});
  if (!entries.length) return empty("No known tables", "The database is readable but holds none of the crawler tables.");
  const max = Math.max(...entries.map(([, n]) => n), 1);
  const total = entries.reduce((sum, [, n]) => sum + n, 0);
  return html`
    <p class="db-total"><strong>${fmtCount(total)}</strong> rows across ${entries.length} tables <code class="path" title="${data.path}">${data.path}</code></p>
    <ul class="db-grid">${entries.map(([name, n]) => html`
      <li${n ? "" : trusted(' class="is-empty"')}>
        <code>${name}</code>
        <span class="db-count">${n ? fmtCount(n) : "empty"}</span>
        <span class="db-bar" aria-hidden="true"><i style="width:${n ? Math.max(2, (n / max) * 100).toFixed(1) : 0}%"></i></span>
      </li>`)}</ul>`;
}

// ---- render ----------------------------------------------------------------

function renderChrome() {
  const sync = $("#sync");
  sync.dataset.state = state.sync;
  $("#last-updated").textContent =
    state.sync === "live" ? `Updated ${CLOCK.format(state.syncedAt)}`
    : state.sync === "offline" ? (state.syncedAt ? `Offline · last ${CLOCK.format(state.syncedAt)}` : "Offline")
    : "Connecting…";
  $("#refresh-button").setAttribute("aria-busy", String(state.loading));
  $("#error-banner").hidden = !state.error;
  $("#error-text").textContent = state.error?.message ?? "";
  const data = state.overview?.data;
  const chip = $("#db-chip");
  chip.hidden = !data;
  if (data) {
    chip.dataset.tone = data.available ? "good" : "pending";
    chip.textContent = data.available ? "Crawler DB online" : "Crawler DB unavailable";
  }
}

function render() {
  renderChrome();
  if (!state.overview) return;
  const active = activeRuns();
  const attention = jobsNeedingAttention();
  paint($("#overview"), summaryView());
  paint($("#live-list"), active.length
    ? active.map(liveCard)
    : empty("Nothing running", "Start a job from the list below. It shows up here with live progress while it runs."));
  paint($("#attention-list"), attention.length
    ? html`<ul class="attn-list">${attention.map(attentionItem)}</ul>`
    : state.runs.length
      ? empty("All clear", "Every job's latest run succeeded, or is still running.", "good")
      : empty("Nothing has run yet", "Failed and cancelled runs show up here with their cause."));
  paint($("#jobs-body"), state.jobs.map(jobRow));
  paint($("#runs-body"), state.runs.length
    ? state.runs.map(runRow)
    : html`<tr class="row-empty"><td colspan="6">${empty("No runs recorded", "Runs appear here as soon as a job starts.")}</td></tr>`);
  const data = state.overview.data;
  const status = $("#data-status");
  status.dataset.tone = data.available ? "good" : "pending";
  status.textContent = data.available ? "Available" : "Unavailable";
  paint($("#data-body"), dataView(data));
  tick();
}

function tick() {
  const now = Date.now() + state.skewMs;
  for (const el of document.querySelectorAll("[data-since]")) el.textContent = fmtAgo(now - Date.parse(el.dataset.since));
  for (const el of document.querySelectorAll("[data-elapsed]")) el.textContent = fmtDuration((now - Date.parse(el.dataset.elapsed)) / 1000);
}

// ---- log drawer --------------------------------------------------------------

const LOG_LINE = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\s+(\[[^\]]*\])\s+([A-Z]+):\s?(.*)$/;
const TRACE_LINE = /^(Traceback|\s+\S|[\w.]+(Error|Exception)\b)/;

function logView(log) {
  if (!log) return html`<span class="ln-dim">No output captured for this run.</span>`;
  return log.replace(/\n$/, "").split("\n").map((line) => {
    const m = LOG_LINE.exec(line);
    if (m) return html`<span class="ln" data-level="${m[3]}"><span class="ln-dim">${m[1]}</span> <span class="ln-src">${m[2]}</span> <span class="ln-lvl">${m[3]}</span> ${m[4]}</span>\n`;
    return html`<span class="ln"${TRACE_LINE.test(line) ? trusted(' data-level="TRACE"') : ""}>${line}</span>\n`;
  });
}

async function openLog(runId) {
  const dialog = $("#log-dialog");
  state.logRunId = runId;
  $("#log-title").textContent = "Loading log…";
  paint($("#log-meta"), "");
  paint($("#run-log"), "");
  $("#log-error").hidden = true;
  if (!dialog.open) dialog.showModal();
  await loadLog(true);
}

async function loadLog(scrollToEnd = false) {
  const runId = state.logRunId;
  const pre = $("#run-log");
  try {
    const run = await api(`/api/runs/${enc(runId)}`);
    if (state.logRunId !== runId) return;
    const pinned = scrollToEnd || pre.scrollHeight - pre.scrollTop - pre.clientHeight < 32;
    $("#log-title").textContent = run.job_label;
    paint($("#log-meta"), html`${badge(run)}<code class="run-id">${run.run_id}</code><span>Started ${fmtStamp(run.started_at || run.created_at)}</span><span>${statusOf(run).active ? elapsed(run) : fmtDuration(run.duration_seconds)}</span><span>exit ${run.exit_code ?? "—"}</span>`);
    paint(pre, logView(run.log));
    $("#log-error").hidden = !run.error;
    $("#log-error").textContent = run.error ?? "";
    if (pinned) pre.scrollTop = pre.scrollHeight;
    tick();
  } catch (error) {
    state.error = { source: "action", message: `${ACTIONS.log.failed}: ${error.message}` };
    renderChrome();
  }
}

// ---- theme ---------------------------------------------------------------------

// "system" sets no attribute so CSS follows the OS.
const THEME_KEY = "dgspdr-theme";
const THEMES = {
  system: { label: "System", next: "light",  icon: svg(`<rect x="1.8" y="2.6" width="12.4" height="8.4" rx="1.4"/><path d="M5.6 13.6h4.8M8 11v2.6"/>`) },
  light:  { label: "Light",  next: "dark",   icon: svg(`<circle cx="8" cy="8" r="2.8"/><path d="M8 1.6v1.5M8 12.9v1.5M1.6 8h1.5M12.9 8h1.5M3.5 3.5l1 1M11.5 11.5l1 1M12.5 3.5l-1 1M4.5 11.5l-1 1"/>`) },
  dark:   { label: "Dark",   next: "system", icon: svg(`<path d="M13.4 9.6A5.7 5.7 0 0 1 6.4 2.6a5.7 5.7 0 1 0 7 7Z"/>`) },
};
const storage = {
  read() { try { return localStorage.getItem(THEME_KEY); } catch { return null; } },
  write(value) { try { localStorage.setItem(THEME_KEY, value); } catch {} },
};
const storedTheme = storage.read();
let theme = Object.hasOwn(THEMES, storedTheme) ? storedTheme : "system";

function applyTheme(next) {
  theme = next;
  document.documentElement.removeAttribute("data-theme");
  if (theme !== "system") document.documentElement.dataset.theme = theme;
  storage.write(theme);
  const button = $("#theme-button");
  const label = `Theme: ${THEMES[theme].label}. Switch to ${THEMES[THEMES[theme].next].label}`;
  button.setAttribute("aria-label", label);
  button.title = label;
  button.innerHTML = THEMES[theme].icon;
}

// ---- wiring --------------------------------------------------------------------

function spy() {
  const links = [...document.querySelectorAll(".nav a")];
  const line = $(".topbar").offsetHeight + 24;
  const atBottom = window.scrollY > 0 && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
  let current = links[0];
  for (const link of links) {
    if (document.querySelector(link.hash)?.getBoundingClientRect().top <= line) current = link;
  }
  if (atBottom) current = links.at(-1);
  for (const link of links) link.toggleAttribute("aria-current", link === current);
}

document.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-action]");
  if (button && !button.disabled) runAction(button.dataset.action, button.dataset.id);
});
$("#refresh-button").addEventListener("click", () => refresh());
$("#theme-button").addEventListener("click", () => applyTheme(THEMES[theme].next));
$("#error-dismiss").addEventListener("click", () => { state.error = null; renderChrome(); });
$("#close-log").addEventListener("click", () => $("#log-dialog").close());
$("#log-dialog").addEventListener("click", (event) => { if (event.target === event.currentTarget) event.currentTarget.close(); });
$("#log-dialog").addEventListener("close", () => { state.logRunId = null; });
window.addEventListener("scroll", () => requestAnimationFrame(spy), { passive: true });

applyTheme(theme);
spy();
refresh();
setInterval(refresh, 5000);
setInterval(tick, 1000);
