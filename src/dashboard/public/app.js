/* ================================================================== */
/* Fulfillment Hub — SPA Client                                       */
/* ================================================================== */

// ---- Constants ---------------------------------------------------

const JOB_STATES = [
  'DISCOVERED', 'MARKETPLACE_UPDATED', 'DOC_REQUESTED', 'DOC_READY',
  'DOC_DOWNLOADED', 'ONEDRIVE_DONE', 'REPORTED', 'DONE',
  'FAILED_RETRYABLE', 'FAILED_MANUAL', 'SKIPPED',
  'SKIPPED_CANCELLED', 'SKIPPED_ALREADY_SHIPPED', 'SKIPPED_SHOP_DISABLED',
  'SKIPPED_PENDING_PAYMENT', 'SKIPPED_MANUAL'
];

const PIPELINE_STAGES = [
  'DISCOVERED', 'MARKETPLACE_UPDATED', 'DOC_REQUESTED', 'DOC_READY',
  'DOC_DOWNLOADED', 'ONEDRIVE_DONE', 'REPORTED', 'DONE'
];

// REPORTED is intentionally excluded because runner.js still treats it as a continuable pipeline state.
const TERMINAL_SUCCESS_STATES = new Set(['DONE']);

const STATE_LABELS = {
  DISCOVERED: 'Discovered', MARKETPLACE_UPDATED: 'Mkt Updated',
  DOC_REQUESTED: 'Doc Requested', DOC_READY: 'Doc Ready',
  DOC_DOWNLOADED: 'Downloaded', ONEDRIVE_DONE: 'OneDrive',
  REPORTED: 'Reported', DONE: 'Done',
  FAILED_RETRYABLE: 'Failed (Retry)', FAILED_MANUAL: 'Failed (Manual)',
  SKIPPED: 'Skipped',
  SKIPPED_CANCELLED: 'Cancelled',
  SKIPPED_ALREADY_SHIPPED: 'Already Shipped',
  SKIPPED_SHOP_DISABLED: 'Shop Disabled',
  SKIPPED_PENDING_PAYMENT: 'Pending Payment',
  SKIPPED_MANUAL: 'Manual Skip'
};

const SKIPPED_STATES = [
  'SKIPPED', 'SKIPPED_CANCELLED', 'SKIPPED_ALREADY_SHIPPED',
  'SKIPPED_SHOP_DISABLED', 'SKIPPED_PENDING_PAYMENT', 'SKIPPED_MANUAL'
];

const SCHEDULE_DAYS = [
  { value: 'sun', label: 'Sun' },
  { value: 'mon', label: 'Mon' },
  { value: 'tue', label: 'Tue' },
  { value: 'wed', label: 'Wed' },
  { value: 'thu', label: 'Thu' },
  { value: 'fri', label: 'Fri' },
  { value: 'sat', label: 'Sat' }
];

// ---- Chart management --------------------------------------------

let chartInstances = {};
function destroyCharts() {
  Object.values(chartInstances).forEach(c => { try { c.destroy(); } catch {} });
  chartInstances = {};
}

// ---- Utilities ---------------------------------------------------

const $ = (sel) => document.querySelector(sel);

async function api(path) {
  const url = new URL('/api' + path, window.location.origin);
  url.searchParams.set('_', String(Date.now()));
  const res = await fetch(url.toString(), { credentials: 'same-origin', cache: 'no-store' });
  if (res.status === 401) { window.location.href = '/login.html'; return null; }
  if (!res.ok) throw new Error('API ' + res.status);
  return res.json();
}

function esc(s) {
  if (s == null) return '';
  const d = document.createElement('div');
  d.textContent = String(s);
  return d.innerHTML;
}

function formatDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d)) return String(iso);
  const tzOpts = { timeZone: 'Asia/Kuala_Lumpur' };
  return d.toLocaleDateString('en-US', { ...tzOpts, month: 'short', day: 'numeric', year: 'numeric' })
    + ' ' + d.toLocaleTimeString('en-US', { ...tzOpts, hour: 'numeric', minute: '2-digit' });
}

function formatEpoch(sec) {
  if (!sec || !Number.isFinite(Number(sec)) || Number(sec) <= 0) return '—';
  return formatDate(new Date(Number(sec) * 1000).toISOString());
}

function relativeTime(iso) {
  if (!iso) return '—';
  const diff = Date.now() - new Date(iso).getTime();
  const abs = Math.abs(diff);
  const sign = diff < 0 ? 'in ' : '';
  const suffix = diff < 0 ? '' : ' ago';
  if (abs < 60000) return 'just now';
  if (abs < 3600000) { const m = Math.floor(abs / 60000); return sign + m + 'm' + suffix; }
  if (abs < 86400000) { const h = Math.floor(abs / 3600000); return sign + h + 'h' + suffix; }
  const d = Math.floor(abs / 86400000);
  return sign + d + 'd' + suffix;
}

function duration(start, end) {
  if (!start || !end) return '—';
  const ms = new Date(end) - new Date(start);
  if (isNaN(ms) || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60), rs = s % 60;
  if (m < 60) return m + 'm ' + rs + 's';
  const h = Math.floor(m / 60), rm = m % 60;
  return h + 'h ' + rm + 'm';
}

function stateBadge(state) {
  return `<span class="state-badge state-${esc(state)}">${esc(STATE_LABELS[state] || state)}</span>`;
}

function platformBadge(platform) {
  if (!platform) return '—';
  const cls = platform === 'shopee' ? 'badge-shopee' : 'badge-lazada';
  const label = platform.charAt(0).toUpperCase() + platform.slice(1);
  return `<span class="badge ${cls}">${esc(label)}</span>`;
}

function runBadge(status) {
  return `<span class="run-badge run-${esc(status)}">${esc(status)}</span>`;
}

function tokenStatusDot(status, label) {
  return `<span class="status-dot ${esc(status)}">${esc(label || status)}</span>`;
}

function partnerKeyDaysLeftText(daysLeft) {
  if (daysLeft === null || daysLeft === undefined) return '';
  if (daysLeft <= 0) return 'expires today';
  return daysLeft === 1 ? '1 day left' : daysLeft + ' days left';
}

function enabledDot(on) {
  return `<span class="enabled-dot ${on ? 'on' : 'off'}" title="${on ? 'Enabled' : 'Disabled'}"></span>`;
}

function emptyState(title, msg) {
  return `<div class="empty-state">
    <svg width="48" height="48" viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <rect x="6" y="16" width="36" height="26" rx="3"/><path d="M6 24h36"/>
      <path d="M19 24v18"/><path d="M29 24v18"/><path d="M15 16l9-10 9 10"/>
    </svg>
    <h3>${esc(title)}</h3>
    <p>${msg}</p>
  </div>`;
}

function truncate(s, len) {
  if (!s) return '';
  return s.length > len ? s.slice(0, len) + '...' : s;
}

function todayDateStr() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kuala_Lumpur',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

// ---- Router ------------------------------------------------------

function navigate() {
  const hash = location.hash.slice(1) || '/dashboard';
  destroyCharts();
  updateNav(hash);

  if (hash === '/dashboard') return renderDashboard();
  if (hash === '/shops') return renderShops();
  if (hash === '/jobs') return renderJobs();
  if (hash.startsWith('/jobs/')) return renderJobDetail(decodeURIComponent(hash.slice(6)));
  if (hash === '/documents') return renderDocuments();
  if (hash === '/runs') return renderRuns();
  if (hash === '/schedule') return renderSchedule();

  renderDashboard();
}

function updateNav(hash) {
  document.querySelectorAll('.sidebar-nav a').forEach(a => {
    const href = a.getAttribute('href').slice(1);
    a.classList.toggle('active', hash === href || hash.startsWith(href + '/'));
  });
}

window.addEventListener('hashchange', navigate);
window.addEventListener('DOMContentLoaded', async () => {
  // Skip auth check if already on login page
  if (window.location.pathname.includes('login.html') || window.location.href.includes('login.html')) {
    return; // Don't check auth on the login page itself
  }

  try {
    const res = await fetch('/api/me', { credentials: 'same-origin', cache: 'no-store' });
    const data = await res.json();
    if (!data.authenticated) {
      window.location.href = '/login.html';
      return;
    }
  } catch {
    window.location.href = '/login.html';
    return;
  }

  if (!location.hash) location.hash = '#/dashboard';
  navigate();
});

// ---- Page: Dashboard ---------------------------------------------

async function renderDashboard() {
  const app = $('#app');
  app.innerHTML = '<div class="loading">Loading</div>';

  try {
    const [dash, stats, runsData] = await Promise.all([
      api('/dashboard'),
      api('/stats/daily?days=7'),
      api('/runs?limit=10')
    ]);

    let html = '<div class="page-header"><h1>Dashboard</h1><p>Overview of shipping operations</p></div>';

    // Summary cards
    const lastRunStatus = dash.lastRun ? runBadge(dash.lastRun.status) : '<span class="text-muted">—</span>';
    const lastRunTime = dash.lastRun ? relativeTime(dash.lastRun.started_at) : 'Never';

    const todayDone = (dash.todayByState && dash.todayByState.DONE) || 0;
    const todayAlreadyShipped = (dash.todayByState && dash.todayByState.SKIPPED_ALREADY_SHIPPED) || 0;
    const todayFailed = ((dash.todayByState && dash.todayByState.FAILED_RETRYABLE) || 0)
      + ((dash.todayByState && dash.todayByState.FAILED_MANUAL) || 0);
    const todayProcessedTotal = todayDone + todayAlreadyShipped + todayFailed;

    html += `<div class="summary-row">
      <div class="summary-card">
        <div class="summary-icon blue">
          <svg width="22" height="22" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 7l1.5-4h11L17 7"/><rect x="3" y="7" width="14" height="10" rx="1"/><path d="M8 17v-5h4v5"/></svg>
        </div>
        <div class="summary-info">
          <div class="summary-label">Active Shops</div>
          <div class="summary-value">${dash.shops.enabled} <span style="font-size:0.85rem;font-weight:500;color:var(--text-muted)">/ ${dash.shops.total}</span></div>
          <div class="summary-detail">${platformBadge('lazada')} ${dash.shops.lazada} &nbsp;${platformBadge('shopee')} ${dash.shops.shopee}</div>
        </div>
      </div>
      <div class="summary-card">
        <div class="summary-icon amber">
          <svg width="22" height="22" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="4" width="14" height="4" rx="1"/><rect x="3" y="9" width="14" height="4" rx="1"/><rect x="3" y="14" width="14" height="4" rx="1"/></svg>
        </div>
        <div class="summary-info">
          <div class="summary-label">Today New</div>
          <div class="summary-value">${dash.todayNew}</div>
          <div class="summary-detail">${Object.entries(dash.todayByPlatform || {}).map(([p,c]) => platformBadge(p) + ' ' + c).join(' &nbsp;') || 'No data'}</div>
        </div>
      </div>
      <div class="summary-card">
        <div class="summary-icon green">
          <svg width="22" height="22" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><polyline points="16 6 8 14 4 10"/></svg>
        </div>
        <div class="summary-info">
          <div class="summary-label">Today Processed</div>
          <div class="summary-value">${todayProcessedTotal}</div>
          <div class="summary-detail">
            <div style="color:var(--green-text)">${todayDone} done (worker auto)</div>
            <div style="color:var(--blue-text)">${todayAlreadyShipped} already shipped (manual via marketplace)</div>
            <div style="color:var(--red-text)">${todayFailed} failed</div>
          </div>
        </div>
      </div>
      <div class="summary-card">
        <div class="summary-icon ${dash.lastRun && dash.lastRun.status === 'FAILED' ? 'red' : 'blue'}">
          <svg width="22" height="22" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="10" cy="10" r="8"/><polyline points="10 5 10 10 13 12"/></svg>
        </div>
        <div class="summary-info">
          <div class="summary-label">Last Run</div>
          <div class="summary-value" style="font-size:1.1rem">${lastRunStatus}</div>
          <div class="summary-detail">${lastRunTime}</div>
        </div>
      </div>
    </div>`;

    // Auth warnings
    if (dash.authWarnings && dash.authWarnings.length > 0) {
      for (const w of dash.authWarnings) {
        const isDanger = w.warnings.some(m => m.includes('expired'));
        html += `<div class="warning-banner ${isDanger ? 'danger' : ''}">
          <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M10 2l8.66 15H1.34L10 2z"/><line x1="10" y1="8" x2="10" y2="11"/><circle cx="10" cy="14" r="0.5" fill="currentColor"/></svg>
          <div class="warning-text"><strong>${esc(w.shopName)}</strong> (${platformBadge(w.platform)}): ${esc(w.warnings.join(', '))}${w.refreshExpiryIso ? ' — expires ' + formatDate(w.refreshExpiryIso) : ''}${w.partnerKeyExpiredAt ? ' — since ' + formatDate(w.partnerKeyExpiredAt) + '. Orders are not being processed: reset the Live API Partner Key in Shopee Open Platform Console, then update partnerKey under Shops.' : ''}</div>
        </div>`;
      }
    }

    for (const k of (dash.shopeePartnerKeyExpiry || [])) {
      if (!['warning', 'critical', 'expired'].includes(k.status)) continue;
      const when = k.status === 'expired' ? 'expired on ' : 'expires on ';
      const left = k.status === 'expired' ? '' : partnerKeyDaysLeftText(k.daysLeft);
      const source = k.source === 'console' ? '' : ' (estimated — confirm the date under Shops)';
      html += `<div class="warning-banner ${k.status === 'warning' ? '' : 'danger'}">
          <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M10 2l8.66 15H1.34L10 2z"/><line x1="10" y1="8" x2="10" y2="11"/><circle cx="10" cy="14" r="0.5" fill="currentColor"/></svg>
          <div class="warning-text"><strong>Shopee Live API Partner Key</strong> (partner ${esc(k.partnerId)}) ${when}${esc(k.expiresAtDisplay)}${left ? ' — ' + esc(left) : ''}${esc(source)}. Reset it in Shopee Open Platform Console before then, and update partnerKey under Shops.</div>
        </div>`;
    }

    const oneDriveHealth = dash.oneDriveTokenHealth || {
      status: 'missing',
      hasRefreshToken: false,
      lastSuccessAt: null,
      lastError: null
    };
    if (oneDriveHealth.status === 'error') {
      const lastSuccess = oneDriveHealth.lastSuccessAt
        ? ` Last successful refresh: ${formatDate(oneDriveHealth.lastSuccessAt)}.`
        : '';
      html += `<div class="warning-banner danger">
        <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M10 2l8.66 15H1.34L10 2z"/><line x1="10" y1="8" x2="10" y2="11"/><circle cx="10" cy="14" r="0.5" fill="currentColor"/></svg>
        <div class="warning-text"><strong>OneDrive refresh failed:</strong> ${esc(oneDriveHealth.lastError || 'Unknown error')}.${esc(lastSuccess)} See <code>docs/onedrive-reauth.md</code>.</div>
      </div>`;
    } else {
      const statusClass = {
        healthy: 'valid',
        pending: 'warning',
        missing: 'unknown'
      }[oneDriveHealth.status] || 'unknown';
      const statusLabel = {
        healthy: 'Healthy',
        pending: 'Waiting for first refresh',
        missing: 'Refresh token not persisted'
      }[oneDriveHealth.status] || 'Unknown';
      const refreshed = oneDriveHealth.lastSuccessAt
        ? `Last refreshed ${relativeTime(oneDriveHealth.lastSuccessAt)}`
        : 'SQLite token health';
      html += `<div class="card" style="margin-bottom:1rem">
        <div class="card-body" style="display:flex;align-items:center;justify-content:space-between;gap:1rem;padding:0.85rem 1.15rem">
          <div><strong>OneDrive token</strong><div class="text-muted" style="font-size:0.8rem;margin-top:0.15rem">${esc(refreshed)}</div></div>
          ${tokenStatusDot(statusClass, statusLabel)}
        </div>
      </div>`;
    }

    // Charts
    html += `<div class="charts-row">
      <div class="chart-card"><h3>Daily Jobs — Last 7 Days</h3><div class="chart-wrap bar"><canvas id="dailyChart"></canvas></div></div>
      <div class="chart-card"><h3>Status Distribution</h3><div class="chart-wrap donut"><canvas id="statusChart"></canvas></div></div>
    </div>`;

    // Recent runs table
    html += `<div class="card"><div class="card-body">
      <div class="card-title">Recent Runs</div>`;

    const runs = (runsData && runsData.runs) || [];
    if (runs.length === 0) {
      html += emptyState('No runs yet', 'Run <code>npm run run:once</code> to start the worker.');
    } else {
      html += `<div class="table-wrap"><table class="data-table">
        <thead><tr><th>Started</th><th>Duration</th><th>Status</th><th class="text-right">Discovered</th><th class="text-right">Done</th><th class="text-right">Failed</th></tr></thead><tbody>`;
      for (const r of runs) {
        const s = r.summary || {};
        html += `<tr>
          <td class="nowrap">${formatDate(r.started_at)}</td>
          <td class="nowrap">${duration(r.started_at, r.finished_at)}</td>
          <td>${runBadge(r.status)}</td>
          <td class="text-right">${s.discovered != null ? s.discovered : '—'}</td>
          <td class="text-right">${s.done != null ? s.done : '—'}</td>
          <td class="text-right">${(s.failedRetryable || 0) + (s.failedManual || 0)}</td>
        </tr>`;
      }
      html += '</tbody></table></div>';
    }
    html += '</div></div>';

    app.innerHTML = html;

    // Build charts
    buildDailyChart(stats);
    buildStatusChart(dash.todayNewByState || {});

  } catch (e) {
    app.innerHTML = emptyState('Error loading dashboard', 'Could not fetch data. ' + esc(e.message));
  }
}

function buildDailyChart(stats) {
  const canvas = document.getElementById('dailyChart');
  if (!canvas || !stats || !stats.jobStats) return;

  const dates = [...new Set(stats.jobStats.map(r => r.date))].sort();
  if (dates.length === 0) return;

  const lazadaCounts = dates.map(d =>
    stats.jobStats.filter(r => r.date === d && r.platform === 'lazada').reduce((s, r) => s + r.count, 0)
  );
  const shopeeCounts = dates.map(d =>
    stats.jobStats.filter(r => r.date === d && r.platform === 'shopee').reduce((s, r) => s + r.count, 0)
  );

  const labels = dates.map(d => {
    const dt = new Date(`${d}T00:00:00+08:00`);
    return dt.toLocaleDateString('en-US', {
      timeZone: 'Asia/Kuala_Lumpur',
      month: 'short',
      day: 'numeric'
    });
  });

  chartInstances.daily = new Chart(canvas, {
    type: 'bar',
    data: {
      labels,
      datasets: [
        { label: 'Lazada', data: lazadaCounts, backgroundColor: '#0F146D', borderRadius: 4, barPercentage: 0.7 },
        { label: 'Shopee', data: shopeeCounts, backgroundColor: '#EE4D2D', borderRadius: 4, barPercentage: 0.7 }
      ]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: { legend: { position: 'bottom', labels: { boxWidth: 12, padding: 16, font: { family: "'Plus Jakarta Sans'", size: 12 } } } },
      scales: {
        x: { stacked: true, grid: { display: false }, ticks: { font: { family: "'Plus Jakarta Sans'", size: 11 } } },
        y: { stacked: true, beginAtZero: true, grid: { color: '#f1f5f9' }, ticks: { font: { family: "'Plus Jakarta Sans'", size: 11 }, stepSize: 1 } }
      }
    }
  });
}

function buildStatusChart(byState) {
  const canvas = document.getElementById('statusChart');
  if (!canvas) return;
  const entries = Object.entries(byState).filter(([, v]) => v > 0);
  if (entries.length === 0) return;

  const colorMap = {
    DONE: '#22c55e', FAILED_RETRYABLE: '#ef4444', FAILED_MANUAL: '#dc2626',
    SKIPPED: '#9ca3af', SKIPPED_CANCELLED: '#ef4444',
    SKIPPED_ALREADY_SHIPPED: '#3b82f6', SKIPPED_SHOP_DISABLED: '#f59e0b',
    SKIPPED_PENDING_PAYMENT: '#eab308', SKIPPED_MANUAL: '#6b7280',
    DISCOVERED: '#3b82f6', MARKETPLACE_UPDATED: '#f59e0b',
    DOC_REQUESTED: '#f59e0b', DOC_READY: '#f59e0b', DOC_DOWNLOADED: '#f59e0b',
    ONEDRIVE_DONE: '#f59e0b', REPORTED: '#f59e0b'
  };

  chartInstances.status = new Chart(canvas, {
    type: 'doughnut',
    data: {
      labels: entries.map(([k]) => STATE_LABELS[k] || k),
      datasets: [{ data: entries.map(([, v]) => v), backgroundColor: entries.map(([k]) => colorMap[k] || '#94a3b8'), borderWidth: 0 }]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      cutout: '65%',
      plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, padding: 10, font: { family: "'Plus Jakarta Sans'", size: 11 } } } }
    }
  });
}

// ---- Page: Shops -------------------------------------------------

async function renderShops() {
  const app = $('#app');
  app.innerHTML = '<div class="loading">Loading</div>';
  try {
    const data = await api('/shops');
    const shops = (data && data.shops) || [];
    const partnerKeys = (data && data.shopeePartnerKeys) || [];

    let html = `<div class="page-header">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap;">
        <div><h1>Shops</h1><p>Marketplace shop configurations and token status</p></div>
        <button class="btn btn-primary" id="btnAddShop" type="button">+ Add Shop</button>
      </div>
    </div>`;

    if (partnerKeys.length > 0) {
      html += `<div class="card"><div class="card-body">
        <div class="card-title">Shopee Live API Partner Key</div>
        <p class="text-muted">Each key is valid 180 days from its reset in Shopee Open Platform Console. The worker emails SMTP_REAUTH_TO once a day from 7 days before expiry. Saving a new partnerKey here records an estimated date; confirm it with the "Live API Partner Key Expire Time" shown in Console.</p>
        <div class="table-wrap"><table class="data-table">
        <thead><tr><th>Partner ID</th><th>Shops</th><th>Expires</th><th>Status</th><th>Source</th><th>Actions</th></tr></thead><tbody>`;
      for (const k of partnerKeys) {
        const dotStatus = { ok: 'valid', warning: 'warning', critical: 'expired', expired: 'expired' }[k.status] || 'unknown';
        const label = k.status === 'unknown'
          ? 'Not recorded yet'
          : k.status === 'expired' ? 'Expired' : partnerKeyDaysLeftText(k.daysLeft);
        const source = k.source === 'console' ? 'Confirmed (Console)' : k.source === 'estimated' ? 'Estimated' : '—';
        html += `<tr>
          <td class="mono">${esc(k.partnerId)}</td>
          <td>${esc((k.enabledShopIds.length ? k.enabledShopIds : k.shopIds).join(', '))}</td>
          <td class="nowrap">${k.expiresAtDisplay ? esc(k.expiresAtDisplay) : '—'}</td>
          <td>${tokenStatusDot(dotStatus, label)}</td>
          <td>${esc(source)}</td>
          <td class="nowrap"><button class="btn btn-secondary btn-confirm-partner-key" data-partner-id="${esc(k.partnerId)}" type="button">Confirm from Console</button></td>
        </tr>`;
      }
      html += '</tbody></table></div></div></div>';
    }

    if (shops.length === 0) {
      html += '<div class="card"><div class="card-body">' + emptyState('No shops configured', 'Click "Add Shop" to create your first shop config.') + '</div></div>';
    } else {
      html += `<div class="card${partnerKeys.length ? ' mt-1' : ''}"><div class="card-body"><div class="table-wrap"><table class="data-table">
        <thead><tr><th>Platform</th><th>Shop Name</th><th>ID</th><th class="text-center">Enabled</th><th>Access Token</th><th>Refresh Token</th><th>Reauth</th><th>Updated</th><th>Actions</th></tr></thead><tbody>`;

      for (const s of shops) {
        const ts = s.tokenStatus || {};
        const cfg = s.config || {};

        let accessLabel = ts.accessStatus;
        if (ts.accessStatus === 'valid' && ts.tokenExpiryIso) accessLabel = 'Valid · ' + relativeTime(ts.tokenExpiryIso);
        else if (ts.accessStatus === 'warning' && ts.tokenExpiryIso) accessLabel = 'Expiring · ' + relativeTime(ts.tokenExpiryIso);
        else if (ts.accessStatus === 'expired') accessLabel = 'Expired';

        let refreshLabel = ts.refreshStatus;
        if (s.platform === 'shopee' && ts.refreshStatus === 'unknown') refreshLabel = 'N/A';
        else if (ts.refreshStatus === 'valid' && ts.refreshExpiryIso) refreshLabel = 'Valid · ' + relativeTime(ts.refreshExpiryIso);
        else if (ts.refreshStatus === 'warning' && ts.refreshExpiryIso) refreshLabel = 'Expiring · ' + relativeTime(ts.refreshExpiryIso);
        else if (ts.refreshStatus === 'expired') refreshLabel = 'Expired';

        const reauthBadge = cfg.reauthStatus
          ? `<span class="state-badge state-${cfg.reauthStatus === 'completed' ? 'DONE' : 'DISCOVERED'}">${esc(cfg.reauthStatus)}</span>`
          : '—';

        html += `<tr>
          <td>${platformBadge(s.platform)}</td>
          <td><strong>${esc(s.shop_name)}</strong></td>
          <td class="mono">${esc(s.id)}</td>
          <td class="text-center">${enabledDot(s.enabled)}</td>
          <td>${s.config.hasAccessToken ? tokenStatusDot(ts.accessStatus, accessLabel) : tokenStatusDot('unknown', 'Not set')}</td>
          <td>${s.config.hasRefreshToken ? tokenStatusDot(ts.refreshStatus, refreshLabel) : tokenStatusDot('unknown', s.platform === 'shopee' ? 'N/A' : 'Not set')}</td>
          <td>${reauthBadge}</td>
          <td class="nowrap">${relativeTime(s.updated_at)}</td>
          <td class="nowrap shop-actions">
            <button class="btn-icon btn-connect-shop" data-id="${esc(s.id)}" data-platform="${esc(s.platform)}" title="Connect / Authorize" aria-label="Connect ${esc(s.shop_name)}" type="button">&#128279;</button>
            <button class="btn-icon btn-edit-shop" data-id="${esc(s.id)}" title="Edit" aria-label="Edit ${esc(s.shop_name)}" type="button">&#9998;</button>
            <button class="btn-icon btn-delete-shop" data-id="${esc(s.id)}" data-name="${esc(s.shop_name)}" title="Delete" aria-label="Delete ${esc(s.shop_name)}" type="button">&#128465;</button>
          </td>
        </tr>`;
      }

      html += '</tbody></table></div></div></div>';
    }

    html += renderShopModal();
    app.innerHTML = html;

    document.getElementById('btnAddShop').addEventListener('click', () => openShopModal('add'));
    document.querySelectorAll('.btn-confirm-partner-key').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const partnerId = btn.dataset.partnerId;
        const expiresOn = prompt(`Enter the "Live API Partner Key Expire Time" date shown in Shopee Open Platform Console for partner ${partnerId} (YYYY-MM-DD, e.g. 2027-03-24):`);
        if (expiresOn === null) return;
        try {
          const res = await fetch('/api/shopee/partner-key-expiry/' + encodeURIComponent(partnerId), {
            method: 'PUT',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ expiresOn: expiresOn.trim() })
          });
          const result = await res.json();
          if (!res.ok) return alert('Error: ' + (result.error || 'Unknown'));
          renderShops();
        } catch (err) {
          alert('Save failed: ' + err.message);
        }
      });
    });
    document.querySelectorAll('.btn-edit-shop').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openShopModal('edit', btn.dataset.id);
      });
    });
    document.querySelectorAll('.btn-connect-shop').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.dataset.id;
        const platform = btn.dataset.platform;
        const displayName = platform === 'lazada' ? 'Lazada' : platform === 'shopee' ? 'Shopee' : 'Marketplace';

        if (!confirm(`Open ${displayName} authorization for shop "${id}"?\n\nYou will be redirected to ${displayName} to log in with the seller account for this shop.`)) return;

        // Open the tab before awaiting fetch so browsers treat it as user-initiated.
        const authWindow = window.open('about:blank', '_blank');
        if (!authWindow) {
          alert('Popup blocked. Allow popups for this site and try again.');
          return;
        }

        try {
          authWindow.opener = null;
          authWindow.document.write('<!doctype html><title>Connecting...</title><p style="font-family:sans-serif;margin:24px;">Opening authorization page...</p>');
          authWindow.document.close();
        } catch {}

        try {
          const res = await fetch('/api/shops/config/' + encodeURIComponent(id) + '/auth-url', {
            credentials: 'same-origin',
            cache: 'no-store'
          });

          if (res.status === 401) {
            if (!authWindow.closed) authWindow.close();
            window.location.href = '/login.html';
            return;
          }

          let result = {};
          try {
            result = await res.json();
          } catch {
            result = {};
          }

          if (!res.ok) {
            throw new Error(result.error || ('API ' + res.status));
          }
          if (!result.authorizeUrl) {
            throw new Error('Missing authorizeUrl in response');
          }

          authWindow.location.replace(result.authorizeUrl);
        } catch (err) {
          if (!authWindow.closed) authWindow.close();
          alert('Failed to generate auth URL: ' + err.message);
        }
      });
    });
    document.querySelectorAll('.btn-delete-shop').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.dataset.id;
        const name = btn.dataset.name;
        if (!confirm(`Delete shop "${name}" (${id})? This will remove it from shops.json and restart the worker.`)) return;
        try {
          const res = await fetch('/api/shops/config/' + encodeURIComponent(id), {
            method: 'DELETE',
            credentials: 'same-origin'
          });
          const result = await res.json();
          if (!res.ok) return alert('Error: ' + (result.error || 'Unknown'));
          if (result.restart && !result.restart.restarted) {
            alert('Shop deleted but worker restart failed: ' + (result.restart.error || 'unknown'));
          }
          renderShops();
        } catch (err) {
          alert('Delete failed: ' + err.message);
        }
      });
    });
  } catch (e) {
    app.innerHTML = emptyState('Error loading shops', esc(e.message));
  }
}

function renderShopModal() {
  return `
  <div id="shopModal" class="modal-overlay" style="display:none;">
    <div class="modal-content">
      <div class="modal-header">
        <h2 id="shopModalTitle">Add Shop</h2>
        <button class="modal-close" id="shopModalClose" type="button">&times;</button>
      </div>
      <div class="modal-body">
        <div class="form-group">
          <label>Platform</label>
          <select id="sf_platform">
            <option value="lazada">Lazada</option>
            <option value="shopee">Shopee</option>
          </select>
        </div>
        <div class="form-group">
          <label>Shop ID <span class="text-muted">(lowercase, e.g. lz_myshop)</span></label>
          <input type="text" id="sf_id" placeholder="lz_myshop">
        </div>
        <div class="form-group">
          <label>Shop Name</label>
          <input type="text" id="sf_shopName" placeholder="My Shop Name">
        </div>
        <div class="form-group">
          <label>Enabled</label>
          <select id="sf_enabled">
            <option value="false">No - disabled (discovery only after auth)</option>
            <option value="true">Yes - enabled</option>
          </select>
          <p id="sf_enabledHint" class="text-muted" style="display:none;margin-top:6px;font-size:12px;">Automatically enabled after authorization.</p>
        </div>

        <div id="lazadaFields">
          <div class="form-group">
            <label>App Key</label>
            <input type="text" id="sf_appKey" placeholder="">
          </div>
          <div class="form-group">
            <label>App Secret</label>
            <input type="text" id="sf_appSecret" placeholder="">
          </div>
          <div class="form-group">
            <label>Seller ID</label>
            <input type="text" id="sf_sellerId" placeholder="">
          </div>
          <div class="form-group">
            <label>Short Code</label>
            <input type="text" id="sf_shortCode" placeholder="">
          </div>
          <div class="form-group">
            <label>Region</label>
            <select id="sf_region">
              <option value="my">Malaysia (my)</option>
              <option value="sg">Singapore (sg)</option>
              <option value="th">Thailand (th)</option>
              <option value="ph">Philippines (ph)</option>
              <option value="id">Indonesia (id)</option>
              <option value="vn">Vietnam (vn)</option>
            </select>
          </div>
          <div class="form-group">
            <label>API Host</label>
            <input type="text" id="sf_lz_apiHost" value="https://api.lazada.com.my">
          </div>
          <div class="form-group">
            <label>AWB Doc Type</label>
            <select id="sf_awbDocType">
              <option value="PDF">PDF</option>
              <option value="IMAGE">IMAGE</option>
            </select>
          </div>
          <div class="form-group">
            <label>Status Filter</label>
            <input type="text" id="sf_lz_statusFilter" value="toship">
          </div>
        </div>

        <div id="shopeeFields" style="display:none;">
          <div class="form-group">
            <label>Partner ID</label>
            <input type="text" id="sf_partnerId" placeholder="1234567">
          </div>
          <div class="form-group">
            <label>Partner Key</label>
            <input type="text" id="sf_partnerKey" placeholder="">
          </div>
          <div class="form-group">
            <label>Shop ID <span class="text-muted">(filled after OAuth)</span></label>
            <input type="text" id="sf_shopId" placeholder="Leave blank - filled after auth">
          </div>
          <div class="form-group">
            <label>API Host</label>
            <input type="text" id="sf_sp_apiHost" value="https://partner.shopeemobile.com">
          </div>
          <div class="form-group">
            <label>Status Filter</label>
            <input type="text" id="sf_sp_statusFilter" value="READY_TO_SHIP">
          </div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" id="shopModalCancel" type="button">Cancel</button>
        <button class="btn btn-primary" id="shopModalSave" type="button">Save</button>
      </div>
    </div>
  </div>`;
}

async function openShopModal(mode, shopId) {
  const modal = document.getElementById('shopModal');
  const title = document.getElementById('shopModalTitle');
  const idInput = document.getElementById('sf_id');
  const platformSelect = document.getElementById('sf_platform');

  title.textContent = mode === 'add' ? 'Add Shop' : 'Edit Shop';
  idInput.disabled = mode === 'edit';
  platformSelect.disabled = mode === 'edit';

  document.getElementById('sf_id').value = '';
  document.getElementById('sf_shopName').value = '';
  document.getElementById('sf_enabled').value = 'false';
  document.getElementById('sf_platform').value = 'lazada';
  document.getElementById('sf_appKey').value = '';
  document.getElementById('sf_appSecret').value = '';
  document.getElementById('sf_sellerId').value = '';
  document.getElementById('sf_shortCode').value = '';
  document.getElementById('sf_region').value = 'my';
  document.getElementById('sf_lz_apiHost').value = 'https://api.lazada.com.my';
  document.getElementById('sf_awbDocType').value = 'PDF';
  document.getElementById('sf_lz_statusFilter').value = 'toship';
  document.getElementById('sf_partnerId').value = '';
  document.getElementById('sf_partnerKey').value = '';
  document.getElementById('sf_shopId').value = '';
  document.getElementById('sf_sp_apiHost').value = 'https://partner.shopeemobile.com';
  document.getElementById('sf_sp_statusFilter').value = 'READY_TO_SHIP';

  if (mode === 'edit' && shopId) {
    try {
      const data = await api('/shops/config');
      const shop = (data.shops || []).find((entry) => entry.id === shopId);
      if (!shop) {
        alert('Shop not found in config: ' + shopId);
        return;
      }
      platformSelect.value = shop.platform;
      idInput.value = shop.id;
      document.getElementById('sf_shopName').value = shop.shopName || '';
      document.getElementById('sf_enabled').value = String(Boolean(shop.enabled));
      if (shop.platform === 'lazada') {
        document.getElementById('sf_appKey').value = shop.appKey || '';
        document.getElementById('sf_appSecret').value = shop.appSecret || '';
        document.getElementById('sf_sellerId').value = shop.sellerId || '';
        document.getElementById('sf_shortCode').value = shop.shortCode || '';
        document.getElementById('sf_region').value = shop.region || 'my';
        document.getElementById('sf_lz_apiHost').value = shop.apiHost || 'https://api.lazada.com.my';
        document.getElementById('sf_awbDocType').value = shop.awbDocType || 'PDF';
        document.getElementById('sf_lz_statusFilter').value = shop.statusFilter || 'toship';
      } else {
        document.getElementById('sf_partnerId').value = shop.partnerId || '';
        document.getElementById('sf_partnerKey').value = shop.partnerKey || '';
        document.getElementById('sf_shopId').value = shop.shopId || '';
        document.getElementById('sf_sp_apiHost').value = shop.apiHost || 'https://partner.shopeemobile.com';
        document.getElementById('sf_sp_statusFilter').value = shop.statusFilter || 'READY_TO_SHIP';
      }
    } catch (err) {
      alert('Failed to load shop details: ' + err.message);
      return;
    }
  }

  const enabledSelect = document.getElementById('sf_enabled');
  const enabledHint = document.getElementById('sf_enabledHint');
  if (mode === 'add') {
    enabledSelect.value = 'false';
    enabledSelect.disabled = true;
    enabledHint.style.display = '';
  } else {
    enabledSelect.disabled = false;
    enabledHint.style.display = 'none';
  }

  togglePlatformFields(platformSelect.value);
  platformSelect.onchange = () => togglePlatformFields(platformSelect.value);
  modal.style.display = 'flex';

  document.getElementById('shopModalClose').onclick = () => { modal.style.display = 'none'; };
  document.getElementById('shopModalCancel').onclick = () => { modal.style.display = 'none'; };
  modal.onclick = (e) => { if (e.target === modal) modal.style.display = 'none'; };

  document.getElementById('shopModalSave').onclick = async () => {
    const platform = platformSelect.value;
    const payload = {
      id: document.getElementById('sf_id').value.trim(),
      platform,
      shopName: document.getElementById('sf_shopName').value.trim(),
      enabled: mode === 'add' ? false : document.getElementById('sf_enabled').value === 'true',
    };

    if (platform === 'lazada') {
      payload.appKey = document.getElementById('sf_appKey').value.trim();
      payload.appSecret = document.getElementById('sf_appSecret').value.trim();
      payload.sellerId = document.getElementById('sf_sellerId').value.trim();
      payload.shortCode = document.getElementById('sf_shortCode').value.trim();
      payload.region = document.getElementById('sf_region').value;
      payload.apiHost = document.getElementById('sf_lz_apiHost').value.trim();
      payload.awbDocType = document.getElementById('sf_awbDocType').value;
      payload.statusFilter = document.getElementById('sf_lz_statusFilter').value.trim();
    } else {
      payload.partnerId = document.getElementById('sf_partnerId').value.trim();
      payload.partnerKey = document.getElementById('sf_partnerKey').value.trim();
      payload.shopId = document.getElementById('sf_shopId').value.trim();
      payload.apiHost = document.getElementById('sf_sp_apiHost').value.trim();
      payload.statusFilter = document.getElementById('sf_sp_statusFilter').value.trim();
    }

    try {
      let res;
      if (mode === 'add') {
        res = await fetch('/api/shops/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(payload),
        });
      } else {
        res = await fetch('/api/shops/config/' + encodeURIComponent(payload.id), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(payload),
        });
      }
      const result = await res.json();
      if (!res.ok) return alert('Error: ' + (result.error || 'Unknown'));
      modal.style.display = 'none';
      if (result.restart && !result.restart.restarted) {
        alert('Shop saved but worker restart failed: ' + (result.restart.error || 'unknown'));
      }
      renderShops();
    } catch (err) {
      alert('Save failed: ' + err.message);
    }
  };
}

function togglePlatformFields(platform) {
  document.getElementById('lazadaFields').style.display = platform === 'lazada' ? 'block' : 'none';
  document.getElementById('shopeeFields').style.display = platform === 'shopee' ? 'block' : 'none';
}

// ---- Page: Jobs --------------------------------------------------

let jobFilters = { platform: '', status: '', shop_id: '', date: '', search: '', offset: 0 };

async function renderJobs() {
  const app = $('#app');
  app.innerHTML = '<div class="loading">Loading</div>';
  try {
    const [shopsData] = await Promise.all([api('/shops')]);
    const shops = (shopsData && shopsData.shops) || [];

    let html = '<div class="page-header"><h1>Jobs</h1><p>Shipment processing pipeline</p></div>';

    // Filter bar
    html += `<div class="filter-bar">
      <div class="filter-group"><label>Platform</label>
        <select id="fPlatform"><option value="">All</option><option value="lazada" ${jobFilters.platform==='lazada'?'selected':''}>Lazada</option><option value="shopee" ${jobFilters.platform==='shopee'?'selected':''}>Shopee</option></select>
      </div>
      <div class="filter-group"><label>Status</label>
        <select id="fStatus"><option value="">All</option>${JOB_STATES.map(s => `<option value="${s}" ${jobFilters.status===s?'selected':''}>${STATE_LABELS[s] || s}</option>`).join('')}</select>
      </div>
      <div class="filter-group"><label>Shop</label>
        <select id="fShop"><option value="">All</option>${shops.map(s => `<option value="${esc(s.id)}" ${jobFilters.shop_id===s.id?'selected':''}>${esc(s.shop_name)}</option>`).join('')}</select>
      </div>
      <div class="filter-group"><label>Date</label>
        <input type="date" id="fDate" value="${esc(jobFilters.date)}">
      </div>
      <div class="filter-group"><label>Search</label>
        <input type="text" id="fSearch" placeholder="Job key, order, tracking..." value="${esc(jobFilters.search)}">
      </div>
      <button class="filter-btn" id="filterApply">Filter</button>
      <button class="filter-btn secondary" id="filterReset">Reset</button>
    </div>`;

    app.innerHTML = html + '<div id="jobsTable"><div class="loading">Loading</div></div>';

    $('#filterApply').addEventListener('click', () => {
      jobFilters.platform = $('#fPlatform').value;
      jobFilters.status = $('#fStatus').value;
      jobFilters.shop_id = $('#fShop').value;
      jobFilters.date = $('#fDate').value;
      jobFilters.search = $('#fSearch').value;
      jobFilters.offset = 0;
      loadJobsTable();
    });

    $('#filterReset').addEventListener('click', () => {
      jobFilters = { platform: '', status: '', shop_id: '', date: '', search: '', offset: 0 };
      renderJobs();
    });

    // Enter key in search
    $('#fSearch').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') $('#filterApply').click();
    });

    loadJobsTable();
  } catch (e) {
    app.innerHTML = emptyState('Error loading jobs', esc(e.message));
  }
}

async function loadJobsTable() {
  const container = document.getElementById('jobsTable');
  if (!container) return;
  container.innerHTML = '<div class="loading">Loading</div>';

  try {
    const params = new URLSearchParams();
    if (jobFilters.platform) params.set('platform', jobFilters.platform);
    if (jobFilters.status) params.set('status', jobFilters.status);
    if (jobFilters.shop_id) params.set('shop_id', jobFilters.shop_id);
    if (jobFilters.date) params.set('date', jobFilters.date);
    if (jobFilters.search) params.set('search', jobFilters.search);
    params.set('limit', '50');
    params.set('offset', String(jobFilters.offset));

    const data = await api('/jobs?' + params.toString());
    const jobs = (data && data.jobs) || [];
    const total = data.total || 0;

    if (jobs.length === 0 && jobFilters.offset === 0) {
      container.innerHTML = '<div class="card"><div class="card-body">' + emptyState('No jobs found', 'Try adjusting your filters or run <code>npm run run:once</code> to discover shipments.') + '</div></div>';
      return;
    }

    let html = `<div class="card"><div class="card-body"><div class="table-wrap"><table class="data-table">
      <thead><tr><th>Job Key</th><th>Platform</th><th>Shop</th><th>Order ID</th><th>Tracking</th><th>State</th><th>Courier</th><th>Buyer</th><th>Retries</th><th>Last Error</th><th>Updated</th></tr></thead><tbody>`;

    for (const j of jobs) {
      html += `<tr class="clickable-row" data-job="${esc(j.job_key)}">
        <td class="mono truncate" title="${esc(j.job_key)}">${esc(truncate(j.job_key, 28))}</td>
        <td>${platformBadge(j.platform)}</td>
        <td>${esc(j.shop_name || j.shop_id)}</td>
        <td class="mono">${esc(j.order_id)}</td>
        <td class="mono">${esc(j.tracking_number || '—')}</td>
        <td>${stateBadge(j.state)}</td>
        <td>${esc(j.courier || '—')}</td>
        <td>${esc(j.buyer_name || '—')}</td>
        <td class="text-center">${j.retry_count > 0 ? j.retry_count : ''}</td>
        <td class="error-cell${TERMINAL_SUCCESS_STATES.has(j.state) ? ' historical' : ''}" title="${esc(j.last_error || '')}">${esc(truncate(j.last_error, 40))}</td>
        <td class="nowrap">${formatDate(j.updated_at)}</td>
      </tr>`;
    }

    html += '</tbody></table></div>';

    // Pagination
    const page = Math.floor(jobFilters.offset / 50) + 1;
    const totalPages = Math.ceil(total / 50);
    html += `<div class="pagination">
      <div class="pagination-info">Showing ${jobFilters.offset + 1}–${Math.min(jobFilters.offset + 50, total)} of ${total}</div>
      <div class="pagination-btns">
        <button id="prevPage" ${page <= 1 ? 'disabled' : ''}>Previous</button>
        <button id="nextPage" ${page >= totalPages ? 'disabled' : ''}>Next</button>
      </div>
    </div>`;

    html += '</div></div>';
    container.innerHTML = html;

    // Row click
    container.querySelectorAll('.clickable-row').forEach(row => {
      row.addEventListener('click', () => {
        location.hash = '#/jobs/' + encodeURIComponent(row.dataset.job);
      });
    });

    // Pagination buttons
    const prev = document.getElementById('prevPage');
    const next = document.getElementById('nextPage');
    if (prev) prev.addEventListener('click', () => { jobFilters.offset = Math.max(0, jobFilters.offset - 50); loadJobsTable(); });
    if (next) next.addEventListener('click', () => { jobFilters.offset += 50; loadJobsTable(); });

  } catch (e) {
    container.innerHTML = emptyState('Error loading jobs', esc(e.message));
  }
}

// ---- Page: Job Detail --------------------------------------------

async function renderJobDetail(jobKey) {
  const app = $('#app');
  app.innerHTML = '<div class="loading">Loading</div>';
  try {
    const data = await api('/jobs/' + encodeURIComponent(jobKey));
    if (!data || !data.job) {
      app.innerHTML = emptyState('Job not found', 'The job <code>' + esc(jobKey) + '</code> was not found.');
      return;
    }

    const j = data.job;
    const docs = data.documents || [];

    let html = `<a class="detail-back" href="#/jobs">&larr; Back to Jobs</a>`;
    html += `<div class="page-header"><h1>${platformBadge(j.platform)} Job Detail</h1><p class="mono">${esc(j.job_key)}</p></div>`;

    // State stepper
    html += buildStepper(j.state);

    // Detail card
    html += `<div class="card mb-1"><div class="card-body"><div class="detail-grid">
      <div class="detail-field"><div class="label">State</div><div class="value">${stateBadge(j.state)}</div></div>
      <div class="detail-field"><div class="label">Platform</div><div class="value">${platformBadge(j.platform)}</div></div>
      <div class="detail-field"><div class="label">Shop</div><div class="value">${esc(j.shop_name || j.shop_id)}</div></div>
      <div class="detail-field"><div class="label">Order ID</div><div class="value mono">${esc(j.order_id)}</div></div>
      <div class="detail-field"><div class="label">Package Key</div><div class="value mono">${esc(j.package_key)}</div></div>
      <div class="detail-field"><div class="label">Tracking Number</div><div class="value mono">${esc(j.tracking_number || '—')}</div></div>
      <div class="detail-field"><div class="label">Courier</div><div class="value">${esc(j.courier || '—')}</div></div>
      <div class="detail-field"><div class="label">Buyer</div><div class="value">${esc(j.buyer_name || '—')}</div></div>
      <div class="detail-field"><div class="label">Status Before</div><div class="value">${esc(j.marketplace_status_before || '—')}</div></div>
      <div class="detail-field"><div class="label">Status After</div><div class="value">${esc(j.marketplace_status_after || '—')}</div></div>
      <div class="detail-field"><div class="label">Retry Count</div><div class="value">${j.retry_count}</div></div>
      <div class="detail-field"><div class="label">Next Retry</div><div class="value">${j.next_retry_at ? formatDate(j.next_retry_at) : '—'}</div></div>
      <div class="detail-field"><div class="label">Created</div><div class="value">${formatDate(j.created_at)}</div></div>
      <div class="detail-field"><div class="label">Updated</div><div class="value">${formatDate(j.updated_at)}</div></div>
    </div>`;

    if (j.last_error) {
      if (TERMINAL_SUCCESS_STATES.has(j.state)) {
        const retryCount = Number(j.retry_count) || 0;
        const retryLabel = retryCount === 1 ? 'retry' : 'retries';
        html += `<div class="detail-error historical"><div class="detail-error-heading">Resolved — job completed after ${retryCount} ${retryLabel}. Last recorded error:</div><div class="detail-error-text">${esc(j.last_error)}</div></div>`;
      } else {
        html += `<div class="detail-error">${esc(j.last_error)}</div>`;
      }
    }
    html += '</div></div>';

    // Documents
    html += '<div class="card"><div class="card-body"><div class="card-title">Documents</div>';
    if (docs.length === 0) {
      html += emptyState('No documents', 'No shipping documents have been generated for this job yet.');
    } else {
      html += `<div class="table-wrap"><table class="data-table">
        <thead><tr><th>Doc Key</th><th>Type</th><th>Status</th><th>OneDrive Path</th><th>Created</th></tr></thead><tbody>`;
      for (const d of docs) {
        html += `<tr>
          <td class="mono truncate" title="${esc(d.doc_key)}">${esc(truncate(d.doc_key, 30))}</td>
          <td>${esc(d.doc_type)}</td>
          <td>${esc(d.status)}</td>
          <td class="truncate" title="${esc(d.onedrive_path || '')}">${esc(d.onedrive_path || '—')}</td>
          <td class="nowrap">${formatDate(d.created_at)}</td>
        </tr>`;
      }
      html += '</tbody></table></div>';
    }
    html += '</div></div>';

    app.innerHTML = html;
  } catch (e) {
    app.innerHTML = emptyState('Error loading job', esc(e.message));
  }
}

function buildStepper(currentState) {
  const isFailed = currentState === 'FAILED_RETRYABLE' || currentState === 'FAILED_MANUAL';
  const isSkipped = SKIPPED_STATES.includes(currentState);
  const stageIndex = PIPELINE_STAGES.indexOf(currentState);

  let html = '<div class="stepper">';
  for (let i = 0; i < PIPELINE_STAGES.length; i++) {
    const stage = PIPELINE_STAGES[i];
    let cls = '';
    if (isFailed || isSkipped) {
      if (i < stageIndex || (stageIndex === -1 && i === 0)) cls = 'completed';
      else if (i === stageIndex || (stageIndex === -1 && i === 0)) cls = 'failed';
    } else {
      if (i < stageIndex) cls = 'completed';
      else if (i === stageIndex) cls = 'active';
    }

    html += `<div class="stepper-step ${cls}">
      <div class="stepper-dot"></div>
      <div class="stepper-label">${STATE_LABELS[stage] || stage}</div>
    </div>`;
  }

  if (isFailed) {
    html += `<div class="stepper-step failed">
      <div class="stepper-dot"></div>
      <div class="stepper-label">${STATE_LABELS[currentState]}</div>
    </div>`;
  } else if (isSkipped) {
    html += `<div class="stepper-step failed">
      <div class="stepper-dot"></div>
      <div class="stepper-label">${STATE_LABELS[currentState] || 'Skipped'}</div>
    </div>`;
  }

  html += '</div>';
  return html;
}

// ---- Page: Documents ---------------------------------------------

let docOffset = 0;

async function renderDocuments() {
  const app = $('#app');
  app.innerHTML = '<div class="loading">Loading</div>';
  try {
    const data = await api('/documents?limit=50&offset=' + docOffset);
    const docs = (data && data.documents) || [];
    const total = data.total || 0;

    let html = '<div class="page-header"><h1>Documents</h1><p>Shipping documents (AWBs, labels)</p></div>';

    if (docs.length === 0 && docOffset === 0) {
      html += '<div class="card"><div class="card-body">' + emptyState('No documents', 'Documents will appear after the worker processes shipments.') + '</div></div>';
      app.innerHTML = html;
      return;
    }

    html += `<div class="card"><div class="card-body"><div class="table-wrap"><table class="data-table">
      <thead><tr><th>Doc Key</th><th>Job Key</th><th>Platform</th><th>Shop</th><th>Type</th><th>Status</th><th>OneDrive Path</th><th>Created</th></tr></thead><tbody>`;

    for (const d of docs) {
      html += `<tr>
        <td class="mono truncate" title="${esc(d.doc_key)}">${esc(truncate(d.doc_key, 24))}</td>
        <td><a href="#/jobs/${encodeURIComponent(d.job_key)}" class="mono">${esc(truncate(d.job_key, 24))}</a></td>
        <td>${platformBadge(d.platform)}</td>
        <td>${esc(d.shop_name || '—')}</td>
        <td>${esc(d.doc_type)}</td>
        <td>${esc(d.status)}</td>
        <td class="truncate" title="${esc(d.onedrive_path || '')}">${esc(d.onedrive_path || '—')}</td>
        <td class="nowrap">${formatDate(d.created_at)}</td>
      </tr>`;
    }

    html += '</tbody></table></div>';

    // Pagination
    const page = Math.floor(docOffset / 50) + 1;
    const totalPages = Math.ceil(total / 50);
    html += `<div class="pagination">
      <div class="pagination-info">Showing ${docOffset + 1}–${Math.min(docOffset + 50, total)} of ${total}</div>
      <div class="pagination-btns">
        <button id="docPrev" ${page <= 1 ? 'disabled' : ''}>Previous</button>
        <button id="docNext" ${page >= totalPages ? 'disabled' : ''}>Next</button>
      </div>
    </div>`;

    html += '</div></div>';
    app.innerHTML = html;

    const prev = document.getElementById('docPrev');
    const next = document.getElementById('docNext');
    if (prev) prev.addEventListener('click', () => { docOffset = Math.max(0, docOffset - 50); renderDocuments(); });
    if (next) next.addEventListener('click', () => { docOffset += 50; renderDocuments(); });

  } catch (e) {
    app.innerHTML = emptyState('Error loading documents', esc(e.message));
  }
}

// ---- Page: Run Logs ----------------------------------------------

let runOffset = 0;
let expandedRuns = new Set();

async function renderRuns() {
  const app = $('#app');
  app.innerHTML = '<div class="loading">Loading</div>';
  try {
    const data = await api('/runs?limit=20&offset=' + runOffset);
    const runs = (data && data.runs) || [];
    const total = data.total || 0;

    let html = '<div class="page-header"><h1>Run Logs</h1><p>Worker execution history</p></div>';

    if (runs.length === 0 && runOffset === 0) {
      html += '<div class="card"><div class="card-body">' + emptyState('No runs recorded', 'Run <code>npm run run:once</code> to start the worker.') + '</div></div>';
      app.innerHTML = html;
      return;
    }

    html += `<div class="card"><div class="card-body"><div class="table-wrap"><table class="data-table">
      <thead><tr><th>Run ID</th><th>Started</th><th>Finished</th><th>Duration</th><th>Status</th><th class="text-right">Discovered</th><th class="text-right">Processed</th><th class="text-right">Done</th><th class="text-right">Failed</th></tr></thead><tbody>`;

    for (const r of runs) {
      const s = r.summary || {};
      const isExpanded = expandedRuns.has(r.run_id);

      html += `<tr class="clickable-row" data-run="${esc(r.run_id)}" style="cursor:pointer">
        <td class="mono">${esc(truncate(r.run_id, 18))}</td>
        <td class="nowrap">${formatDate(r.started_at)}</td>
        <td class="nowrap">${r.finished_at ? formatDate(r.finished_at) : '—'}</td>
        <td class="nowrap">${duration(r.started_at, r.finished_at)}</td>
        <td>${runBadge(r.status)}</td>
        <td class="text-right">${s.discovered != null ? s.discovered : '—'}</td>
        <td class="text-right">${s.processed != null ? s.processed : '—'}</td>
        <td class="text-right">${s.done != null ? s.done : '—'}</td>
        <td class="text-right">${(s.failedRetryable || 0) + (s.failedManual || 0)}</td>
      </tr>`;

      // Expandable detail row
      html += `<tr class="expand-row" data-expand="${esc(r.run_id)}" style="display:${isExpanded ? 'table-row' : 'none'}">
        <td colspan="9"><div class="expand-content">`;
      if (r.error_text) {
        html += `<div style="margin-bottom:0.75rem"><strong style="color:var(--red-text)">Error:</strong> <span style="color:var(--red-text)">${esc(r.error_text)}</span></div>`;
      }
      html += `<strong>Summary:</strong><pre>${esc(JSON.stringify(s, null, 2))}</pre>`;
      html += '</div></td></tr>';
    }

    html += '</tbody></table></div>';

    // Pagination
    const page = Math.floor(runOffset / 20) + 1;
    const totalPages = Math.ceil(total / 20);
    html += `<div class="pagination">
      <div class="pagination-info">Showing ${runOffset + 1}–${Math.min(runOffset + 20, total)} of ${total}</div>
      <div class="pagination-btns">
        <button id="runPrev" ${page <= 1 ? 'disabled' : ''}>Previous</button>
        <button id="runNext" ${page >= totalPages ? 'disabled' : ''}>Next</button>
      </div>
    </div>`;

    html += '</div></div>';
    app.innerHTML = html;

    // Toggle expand
    app.querySelectorAll('tr.clickable-row[data-run]').forEach(row => {
      row.addEventListener('click', () => {
        const runId = row.dataset.run;
        const expandRow = app.querySelector(`tr.expand-row[data-expand="${runId}"]`);
        if (!expandRow) return;
        const visible = expandRow.style.display !== 'none';
        expandRow.style.display = visible ? 'none' : 'table-row';
        if (visible) expandedRuns.delete(runId); else expandedRuns.add(runId);
      });
    });

    // Pagination
    const prev = document.getElementById('runPrev');
    const next = document.getElementById('runNext');
    if (prev) prev.addEventListener('click', () => { runOffset = Math.max(0, runOffset - 20); renderRuns(); });
    if (next) next.addEventListener('click', () => { runOffset += 20; renderRuns(); });

  } catch (e) {
    app.innerHTML = emptyState('Error loading runs', esc(e.message));
  }
}

// ---- Page: Schedule ----------------------------------------------

function scheduleDayOptions(selected) {
  return SCHEDULE_DAYS.map(day =>
    `<option value="${day.value}" ${selected === day.value ? 'selected' : ''}>${day.label}</option>`
  ).join('');
}

function scheduleDayFromIndex(index) {
  const day = SCHEDULE_DAYS[Number(index)];
  return day ? day.value : 'mon';
}

function scheduleTimeFromEntry(entry) {
  const hour = String(entry && entry.hour != null ? entry.hour : 9).padStart(2, '0');
  const minute = String(entry && entry.minute != null ? entry.minute : 0).padStart(2, '0');
  return hour + ':' + minute;
}

function scheduleEntryToRow(entry) {
  const days = Array.isArray(entry && entry.days) && entry.days.length ? entry.days : [1, 6];
  return {
    startDay: scheduleDayFromIndex(days[0]),
    endDay: scheduleDayFromIndex(days[days.length - 1]),
    time: scheduleTimeFromEntry(entry)
  };
}

function renderScheduleRow(row) {
  return `<div class="schedule-row">
    <div class="filter-group">
      <label>From</label>
      <select class="schedule-start-day">${scheduleDayOptions(row.startDay)}</select>
    </div>
    <div class="filter-group">
      <label>To</label>
      <select class="schedule-end-day">${scheduleDayOptions(row.endDay)}</select>
    </div>
    <div class="filter-group">
      <label>Time</label>
      <input type="time" class="schedule-time" value="${esc(row.time || '09:00')}" required>
    </div>
    <button class="btn btn-secondary schedule-remove" type="button">Remove</button>
  </div>`;
}

function collectScheduleRows() {
  return Array.from(document.querySelectorAll('.schedule-row')).map((row) => ({
    startDay: row.querySelector('.schedule-start-day').value,
    endDay: row.querySelector('.schedule-end-day').value,
    time: row.querySelector('.schedule-time').value
  }));
}

function buildScheduleStringFromRows(rows) {
  return rows
    .filter((row) => row.time)
    .map((row) => {
      const dayPart = row.startDay === row.endDay ? row.startDay : row.startDay + '-' + row.endDay;
      return dayPart + ':' + row.time;
    })
    .join(',');
}

function setScheduleStatus(message, isError) {
  const el = document.getElementById('scheduleStatus');
  if (!el) return;
  el.textContent = message || '';
  el.className = isError ? 'schedule-status error' : 'schedule-status success';
}

async function renderSchedule() {
  const app = $('#app');
  app.innerHTML = '<div class="loading">Loading</div>';

  try {
    const data = await api('/schedule');
    const paused = Boolean(data && data.paused);
    const parsedSchedule = (data && data.parsedSchedule) || [];
    const rows = parsedSchedule.map(scheduleEntryToRow);
    const lastUpdated = data && data.updatedAt
      ? 'Last updated: ' + formatDate(data.updatedAt) + ' by ' + esc(data.updatedBy || 'unknown')
      : 'Last updated: —';

    let html = `<div class="page-header"><h1>Schedule</h1><p>Control when the worker runs</p></div>`;

    html += `<div id="schedulePausedBanner" class="warning-banner danger" style="display:${paused ? 'flex' : 'none'}">
      <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="10" cy="10" r="8"/><line x1="7" y1="7" x2="13" y2="13"/><line x1="13" y1="7" x2="7" y2="13"/></svg>
      <div class="warning-text"><strong>Worker is paused.</strong> Scheduled windows and webhook-triggered work will be skipped until this is turned off.</div>
    </div>`;

    html += `<div class="card"><div class="card-body">
      <div class="schedule-topline">
        <div>
          <div class="card-title">Worker Pause</div>
          <p class="text-muted">Pause skips discovery, shipping, AWB generation, reports, and run logs. It does not restart PM2.</p>
        </div>
        <label class="toggle">
          <input type="checkbox" id="schedulePaused" ${paused ? 'checked' : ''}>
          <span class="toggle-slider"></span>
          <span class="toggle-label" id="schedulePausedLabel">${paused ? 'ON' : 'OFF'}</span>
        </label>
      </div>
    </div></div>`;

    html += `<div class="card mt-1"><div class="card-body">
      <div class="schedule-section-header">
        <div>
          <div class="card-title">Run Windows</div>
          <p class="text-muted">Times use Malaysia time. Add one row per scheduled run.</p>
        </div>
        <button class="btn btn-secondary" id="scheduleAdd" type="button">+ Add Window</button>
      </div>
      <div id="scheduleRows" class="schedule-rows">
        ${rows.map(renderScheduleRow).join('') || '<div class="schedule-empty">No run windows configured.</div>'}
      </div>
      <div class="schedule-meta">${lastUpdated}</div>
      <div id="scheduleStatus" class="schedule-status"></div>
      <div class="schedule-actions">
        <button class="btn btn-primary" id="scheduleSave" type="button">Save Schedule</button>
      </div>
    </div></div>`;

    app.innerHTML = html;

    const pausedInput = document.getElementById('schedulePaused');
    const pausedLabel = document.getElementById('schedulePausedLabel');
    const pausedBanner = document.getElementById('schedulePausedBanner');
    const rowsContainer = document.getElementById('scheduleRows');

    function syncPausedUi() {
      const isPaused = pausedInput.checked;
      pausedLabel.textContent = isPaused ? 'ON' : 'OFF';
      pausedBanner.style.display = isPaused ? 'flex' : 'none';
    }

    function wireRemoveButtons() {
      rowsContainer.querySelectorAll('.schedule-remove').forEach((btn) => {
        btn.onclick = () => {
          btn.closest('.schedule-row').remove();
          if (!rowsContainer.querySelector('.schedule-row')) {
            rowsContainer.innerHTML = '<div class="schedule-empty">No run windows configured.</div>';
          }
        };
      });
    }

    pausedInput.addEventListener('change', syncPausedUi);
    wireRemoveButtons();

    document.getElementById('scheduleAdd').addEventListener('click', () => {
      const empty = rowsContainer.querySelector('.schedule-empty');
      if (empty) empty.remove();
      rowsContainer.insertAdjacentHTML('beforeend', renderScheduleRow({
        startDay: 'mon',
        endDay: 'sat',
        time: '09:00'
      }));
      wireRemoveButtons();
    });

    document.getElementById('scheduleSave').addEventListener('click', async () => {
      setScheduleStatus('', false);
      const payload = {
        scheduleStr: buildScheduleStringFromRows(collectScheduleRows()),
        paused: pausedInput.checked
      };

      try {
        const res = await fetch('/api/schedule', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(payload)
        });
        const result = await res.json();
        if (!res.ok) {
          setScheduleStatus(result.error || 'Failed to save schedule', true);
          return;
        }
        await renderSchedule();
        setScheduleStatus('Schedule saved.', false);
      } catch (error) {
        setScheduleStatus('Save failed: ' + error.message, true);
      }
    });
  } catch (e) {
    app.innerHTML = emptyState('Error loading schedule', esc(e.message));
  }
}
