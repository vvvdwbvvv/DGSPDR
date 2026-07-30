const state = { jobs: [], runs: [], overview: null };

const $ = (selector) => document.querySelector(selector);
const escapeHtml = (value) => String(value ?? "").replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[char]));
const formatDate = (value) => value ? new Date(value).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";
const formatDuration = (seconds) => seconds == null ? "—" : `${Number(seconds).toFixed(1)}s`;

async function request(path, options = {}) {
  const response = await fetch(path, { headers: { "Content-Type": "application/json" }, ...options });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status})`);
  return body;
}

function setError(error) {
  const banner = $("#error-banner");
  if (!error) { banner.classList.add("hidden"); banner.textContent = ""; return; }
  banner.textContent = error.message || String(error);
  banner.classList.remove("hidden");
}

function renderOverview() {
  const counts = state.overview?.run_counts || {};
  $("#metric-active").textContent = state.overview?.active_runs ?? 0;
  $("#metric-succeeded").textContent = counts.succeeded ?? 0;
  $("#metric-failed").textContent = counts.failed ?? 0;
  $("#metric-courses").textContent = state.overview?.data?.tables?.course ?? "—";
  $("#active-count").textContent = state.overview?.active_runs ?? 0;
  const data = state.overview?.data;
  const status = $("#data-status");
  status.textContent = data?.available ? "available" : "unavailable";
  status.className = `status-chip ${data?.available ? "good" : "bad"}`;
  const dataGrid = $("#data-grid");
  if (!data?.available) {
    dataGrid.innerHTML = `<div class="loading-state">${escapeHtml(data?.error || "Data store unavailable")}</div>`;
  } else {
    const entries = Object.entries(data.tables || {});
    dataGrid.innerHTML = entries.length ? entries.map(([name, count]) => `<div class="data-item"><strong>${Number(count).toLocaleString()}</strong><span>${escapeHtml(name)}</span></div>`).join("") : `<div class="loading-state">No known tables found</div>`;
  }
}

function renderActiveRuns() {
  const active = state.runs.filter((run) => ["queued", "running"].includes(run.status));
  $("#active-runs").innerHTML = active.length ? active.map((run) => `<div class="active-run"><div><strong>${escapeHtml(run.job_label)}</strong><small>${escapeHtml(run.run_id)} · ${escapeHtml(run.status)}</small></div><button class="action-button secondary" data-cancel="${escapeHtml(run.run_id)}">Cancel</button></div>`).join("") : `<div class="empty-state">No active runs</div>`;
  document.querySelectorAll("[data-cancel]").forEach((button) => button.addEventListener("click", () => cancelRun(button.dataset.cancel)));
}

function renderJobs() {
  $("#jobs-grid").innerHTML = state.jobs.map((job) => {
    const latest = job.latest_run;
    const latestText = latest ? `${latest.status} · ${formatDate(latest.created_at)}` : "No runs yet";
    return `<article class="job-card"><div><h3>${escapeHtml(job.label)}</h3><p>${escapeHtml(job.description)}</p></div><div class="job-meta"><span class="job-latest">${escapeHtml(latestText)}</span><button class="job-runner" data-start="${escapeHtml(job.id)}">Run</button></div></article>`;
  }).join("");
  document.querySelectorAll("[data-start]").forEach((button) => button.addEventListener("click", () => startJob(button.dataset.start, button)));
}

function renderRuns() {
  const rows = state.runs;
  $("#runs-table").innerHTML = rows.length ? rows.map((run) => {
    const terminal = ["succeeded", "failed", "cancelled"].includes(run.status);
    const lifecycleAction = terminal && run.status !== "succeeded" ? `<button class="action-button secondary" data-retry="${escapeHtml(run.run_id)}">Retry</button>` : run.status === "running" || run.status === "queued" ? `<button class="action-button secondary" data-cancel="${escapeHtml(run.run_id)}">Cancel</button>` : "";
    const actions = `<button class="action-button secondary" data-log="${escapeHtml(run.run_id)}">Log</button>${lifecycleAction}`;
    return `<tr><td><strong>${escapeHtml(run.job_label)}</strong><span class="run-id">${escapeHtml(run.run_id)}</span></td><td><span class="state state-${escapeHtml(run.status)}">${escapeHtml(run.status)}</span></td><td>${formatDate(run.started_at || run.created_at)}</td><td>${formatDuration(run.duration_seconds)}</td><td>${run.exit_code ?? "—"}</td><td>${actions}</td></tr>`;
  }).join("") : `<tr><td colspan="6" class="empty-state">No runs yet</td></tr>`;
  document.querySelectorAll("[data-retry]").forEach((button) => button.addEventListener("click", () => retryRun(button.dataset.retry)));
  document.querySelectorAll("#runs-table [data-cancel]").forEach((button) => button.addEventListener("click", () => cancelRun(button.dataset.cancel)));
  document.querySelectorAll("[data-log]").forEach((button) => button.addEventListener("click", () => showLog(button.dataset.log)));
}

async function refresh() {
  try {
    const [overview, jobs, runs] = await Promise.all([request("/api/overview"), request("/api/jobs"), request("/api/runs")]);
    state.overview = overview; state.jobs = jobs.jobs; state.runs = runs.runs;
    renderOverview(); renderActiveRuns(); renderJobs(); renderRuns();
    $("#last-updated").textContent = `Updated ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
    setError(null);
  } catch (error) { setError(error); $("#last-updated").textContent = "Update failed"; }
}

async function startJob(jobId, button) {
  button.disabled = true; button.textContent = "Starting…";
  try { await request(`/api/jobs/${encodeURIComponent(jobId)}/runs`, { method: "POST", body: "{}" }); await refresh(); }
  catch (error) { setError(error); }
  finally { button.disabled = false; button.textContent = "Run"; }
}

async function cancelRun(runId) {
  try { await request(`/api/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST", body: "{}" }); await refresh(); }
  catch (error) { setError(error); }
}

async function retryRun(runId) {
  try { await request(`/api/runs/${encodeURIComponent(runId)}/retry`, { method: "POST", body: "{}" }); await refresh(); }
  catch (error) { setError(error); }
}

async function showLog(runId) {
  try {
    const run = await request(`/api/runs/${encodeURIComponent(runId)}`);
    $("#log-title").textContent = `${run.job_label} · ${run.run_id}`;
    const output = run.log || "No output captured for this run.";
    $("#run-log").textContent = run.error ? `${output}\n\nError: ${run.error}` : output;
    $("#log-viewer").classList.remove("hidden");
  } catch (error) { setError(error); }
}

$("#refresh-button").addEventListener("click", refresh);
$("#close-log").addEventListener("click", () => $("#log-viewer").classList.add("hidden"));
refresh();
setInterval(refresh, 5000);
