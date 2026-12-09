// Shared browser helpers (no framework, no build step).
(function () {
  async function api(path, { method = 'GET', body } = {}) {
    const res = await fetch('/api' + path, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(data.error || 'Request failed'); e.status = res.status; e.code = data.code; throw e; }
    return data;
  }

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = (cents) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format((cents || 0) / 100);
  const money0 = (cents) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format((cents || 0) / 100);
  const dateObj = (d) => new Date(d + 'T12:00:00Z');
  const fmtDate = (d, opts) => dateObj(d).toLocaleDateString('en-US', { timeZone: 'UTC', ...(opts || { weekday: 'long', month: 'long', day: 'numeric' }) });
  const fmtShort = (d) => fmtDate(d, { month: 'short', day: 'numeric', year: 'numeric' });
  const fmtTime = (t) => { const [h, m] = String(t).split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
  const fmtTimeShort = (t) => { const [h, m] = String(t).split(':').map(Number); return `${((h + 11) % 12) + 1}${m ? ':' + String(m).padStart(2, '0') : ''}${h < 12 ? 'am' : 'pm'}`; };
  const ago = (iso) => {
    if (!iso) return '';
    const s = (Date.now() - new Date(iso).getTime()) / 1000;
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + ' min ago';
    if (s < 86400) return Math.floor(s / 3600) + ' h ago';
    return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  };
  // Local calendar date (not UTC) - avoids showing 'tomorrow' in US evenings.
  const todayLocal = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const qs = (k) => new URLSearchParams(location.search).get(k);
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  let toastTimer;
  function toast(msg, kind) {
    let el = document.getElementById('toast');
    if (!el) { el = document.createElement('div'); el.id = 'toast'; el.setAttribute('role', 'status'); document.body.appendChild(el); }
    el.className = 'toast' + (kind === 'error' ? ' error' : '');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
  }

  const STATUS = {
    confirmed: ['Confirmed', 'green'], completed: ['Completed', 'plain'], hold: ['On hold', 'amber'], pending_payment: ['Awaiting payment', 'amber'],
    cancelled: ['Cancelled', 'red'], expired: ['Expired', 'plain'],
    accepted: ['Coming', 'green'], declined: ["Can't come", 'red'], invited: ['Invited', 'blue'], not_sent: ['Not sent', 'plain'],
    paid: ['Paid', 'green'], deposit_paid: ['Deposit paid', 'blue'], unpaid: ['Unpaid', 'amber'], pending: ['Pending', 'amber'], failed: ['Failed', 'red'],
    refunded: ['Refunded', 'plain'], partially_refunded: ['Part refunded', 'plain'],
    synced: ['In OneShop', 'purple'], not_eligible: ['No opt-in', 'plain'],
  };
  const chip = (s) => { const [t, c] = STATUS[s] || [s, 'plain']; return `<span class="chip ${c}">${esc(t)}</span>`; };
  const initials = (n) => String(n || '?').split(/\s+/).map((x) => x[0]).join('').slice(0, 2).toUpperCase();

  function busy(btn, on, label) {
    if (!btn) return;
    if (on) { btn.dataset.label = btn.innerHTML; btn.disabled = true; btn.innerHTML = `<span class="spinner"></span>${label ? ' ' + esc(label) : ''}`; }
    else { btn.disabled = false; if (btn.dataset.label) btn.innerHTML = btn.dataset.label; }
  }

  window.BAM = { todayLocal, api, esc, money, money0, fmtDate, fmtShort, fmtTime, fmtTimeShort, ago, qs, $, $$, toast, chip, initials, busy };
})();
