// Store owner + corporate dashboard (hash-routed, no build step).
(function () {
  const { api, esc, money, money0, fmtDate, fmtShort, fmtTime, fmtTimeShort, $, $$, toast, chip, initials, busy, ago } = BAM;
  let me = null, stores = [], ctx = { oneshopMode: 'disabled', googleEnabled: false };
  const today = BAM.todayLocal();
  const isCorp = () => me && me.role === 'corporate_admin';
  const isViewer = () => me && me.role === 'viewer';
  const ROLE_LABEL = { corporate_admin: 'Super admin (Zawadie)', store_user: 'Store owner / staff', viewer: 'Viewer (read-only)' };
  const ROLE_CHIP = { corporate_admin: '<span class="chip purple">Super admin</span>', store_user: '<span class="chip blue">Store</span>', viewer: '<span class="chip plain">Viewer</span>' };
  // Viewers see what the super admin sees but can't change anything: every input, select and
  // button in the page is switched off unless it sits inside [data-viewer-ok] (filters, date ranges,
  // downloads, calendar paging). The server refuses changes from viewers as well.
  function lockForViewer(root) {
    if (!isViewer() || !root) return;
    $$('input, select, textarea, button', root).forEach((el) => {
      if (el.closest('[data-viewer-ok]')) return;
      el.disabled = true;
      if (el.matches('button.danger, button[type=submit]')) el.hidden = true;
    });
    $$('a.btn[href="#/new"]', root).forEach((a) => { a.hidden = true; });
  }
  const storeParam = () => ($('#storeSel').value ? `storeId=${$('#storeSel').value}` : '');
  const withStore = (path) => path + (path.includes('?') ? '&' : '?') + storeParam();
  const addDays = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const storeColor = (id) => 's' + ((stores.findIndex((s) => s.id === id) + 5) % 5);

  // ------------------------------------------------------------------ auth
  async function boot() {
    try {
      const r = await api('/auth/me');
      me = r.user; stores = r.stores; ctx = r;
      $('#login').hidden = true; $('#app').hidden = false;
      $('#me').textContent = initials(me.name); $('#me').title = `${me.name} (${me.email}) · Your account`;
      $$('[data-corp]').forEach((a) => { a.hidden = !(isCorp() || (isViewer() && a.dataset.corp === 'view')); });
      $$('[data-edit]').forEach((a) => { a.hidden = isViewer(); });
      $('#roBanner').hidden = !isViewer();
      $('#storeLbl').textContent = stores.length > 1 ? (isCorp() || isViewer() ? 'Store' : `Your stores (${stores.length})`) : 'Store';
      const sel = $('#storeSel');
      const saved = (() => { try { return localStorage.getItem('bam.store'); } catch (_) { return null; } })();
      sel.innerHTML = (stores.length > 1 ? `<option value="">All ${isCorp() || isViewer() ? '' : 'my '}stores</option>` : '') + stores.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('');
      if (saved !== null && [...sel.options].some((o) => o.value === saved)) sel.value = saved;
      route();
    } catch (e) {
      $('#app').hidden = true; $('#login').hidden = false; $('#email').focus();
    }
  }
  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#loginErr').hidden = true;
    busy($('#loginBtn'), true, 'Signing in…');
    try { await api('/auth/login', { method: 'POST', body: { email: $('#email').value, password: $('#password').value } }); $('#password').value = ''; await boot(); }
    catch (er) { $('#loginErr').textContent = er.message; $('#loginErr').hidden = false; }
    busy($('#loginBtn'), false);
  });
  $('#forgotLink').addEventListener('click', (e) => { e.preventDefault(); $('#loginForm').hidden = true; $('#forgotForm').hidden = false; $('#fEmail').value = $('#email').value; $('#fEmail').focus(); });
  $('#backLogin').addEventListener('click', (e) => { e.preventDefault(); $('#forgotForm').hidden = true; $('#loginForm').hidden = false; });
  $('#forgotForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    busy($('#forgotBtn'), true, 'Sending…');
    try {
      await api('/auth/forgot', { method: 'POST', body: { email: $('#fEmail').value } });
      $('#forgotMsg').className = 'notice ok';
      $('#forgotMsg').textContent = 'If that email belongs to an active account, a reset link is on its way. It expires in 60 minutes.';
    } catch (er) { $('#forgotMsg').className = 'notice error'; $('#forgotMsg').textContent = er.message; }
    $('#forgotMsg').hidden = false;
    busy($('#forgotBtn'), false);
  });
  $('#logout').addEventListener('click', async () => { await api('/auth/logout', { method: 'POST', body: {} }); location.hash = ''; location.reload(); });
  $('#storeSel').addEventListener('change', () => { try { localStorage.setItem('bam.store', $('#storeSel').value); } catch (_) { /* ignore */ } route(); });

  // ------------------------------------------------------------------ router
  const routes = { dashboard, bookings: bookingsView, new: newBooking, reports, settings, users, system, account };
  function route() {
    if (!me) return;
    const [path, query] = (location.hash.replace(/^#\/?/, '') || 'dashboard').split('?');
    let [name, arg] = path.split('/');
    // Signed in with a temporary password: choosing their own comes before anything else.
    $('#nav').hidden = !!me.mustChangePassword;
    if (me.mustChangePassword) name = 'account';
    const qStore = new URLSearchParams(query || '').get('store');
    if (qStore && [...$('#storeSel').options].some((o) => o.value === qStore)) $('#storeSel').value = qStore;
    $('#view').onclick = null;
    const fn = routes[name] || dashboard;
    $$('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.r === (routes[name] ? name : 'dashboard')));
    $('#storeSel').parentElement.hidden = ['users', 'system', 'account'].includes(name);
    if (isViewer() && name === 'new') { location.hash = '#/dashboard'; return; }
    $('#view').innerHTML = '<div class="loading">Loading…</div>';
    closeDrawer();
    Promise.resolve(fn(arg)).then(() => lockForViewer($('#view'))).catch((e) => {
      if (e.status === 401 || e.code === 'password_change_required') return boot();
      $('#view').innerHTML = `<div class="notice error">${esc(e.message)}</div>`;
    });
  }
  window.addEventListener('hashchange', route);

  // ------------------------------------------------------------------ dashboard
  let calMonth = today.slice(0, 7);
  async function dashboard() {
    $('#pageTitle').textContent = 'Overview';
    const monthStart = calMonth + '-01';
    const gridStart = addDays(monthStart, -new Date(monthStart + 'T00:00:00Z').getUTCDay());
    const gridEnd = addDays(gridStart, 41);
    const [d, list, upcoming] = await Promise.all([
      api(withStore('/admin/dashboard')),
      api(withStore(`/admin/bookings?from=${gridStart}&to=${gridEnd}&status=active`)),
      api(withStore(`/admin/bookings?from=${today}&to=${addDays(today, 30)}&status=active`)),
    ]);
    const k = d.kpis;
    const oneshopNote = d.oneshopMode === 'disabled' ? 'Connect OneShop to track' : d.oneshopMode === 'mock' ? 'Sample data (OneShop mock mode)' : `${k.matchedCustomers} matched customers`;
    $('#view').innerHTML = `
      <div class="grid grid-4">
        ${kpi('Upcoming parties', k.upcoming, `${k.bookedLast7} booked in the last 7 days`, '🎈', 'var(--yellow-50)')}
        ${kpi('Parties this month', k.thisMonth, `${k.cancelled30} cancelled in the last 30 days`, '📅', 'var(--sky-50)')}
        ${kpi('Kids RSVP\'d yes', k.upcomingKids, `${k.upcomingAccepted} of ${k.upcomingInvited} families replied yes`, '✅', 'var(--green-50)')}
        <div class="kpi highlight"><div class="label">Tracked attendee spend · 90 days <span class="icon" style="background:rgba(255,255,255,.15)">💲</span></div>
          <div class="value">${money0(k.trackedRevenue90Cents)}</div><div class="sub">${esc(oneshopNote)}</div></div>
      </div>
      <div class="split" style="margin-top:16px">
        <section class="card flush">
          <div class="card-head" style="padding-bottom:12px">
            <div><h2>Calendar</h2><p class="muted" style="font-size:13px" id="calLbl"></p></div>
            <div class="row" style="gap:6px" data-viewer-ok>
              <button class="btn ghost sm" id="cPrev" aria-label="Previous month">‹</button>
              <button class="btn ghost sm" id="cToday">Today</button>
              <button class="btn ghost sm" id="cNext" aria-label="Next month">›</button>
              <a class="btn secondary sm" href="#/new">+ New booking</a>
            </div>
          </div>
          <div class="mcal" id="mcal"></div>
        </section>
        <section class="card">
          <div class="card-head"><h2>Next 30 days</h2><a href="#/bookings" style="font-size:13.5px">See all</a></div>
          <div class="list">${upcoming.slice(0, 8).map((b) => `
            <div class="item clickable" data-open="${b.id}" style="cursor:pointer">
              <div style="min-width:0"><b>${esc(b.child_name)}'s party</b>
                <div class="muted" style="font-size:12.5px">${fmtShort(b.party_date)} · ${fmtTime(b.start_time)}${stores.length > 1 && !$('#storeSel').value ? ' · ' + esc(b.store_name) : ''}</div></div>
              <div style="text-align:right"><div style="font-weight:700">${b.kids_coming}<span class="faint" style="font-weight:500">/${b.expected_guests}</span></div><div class="faint" style="font-size:11.5px">kids yes</div></div>
            </div>`).join('') || '<div class="empty">No parties in the next 30 days.</div>'}</div>
        </section>
      </div>`;
    renderMonth(list, gridStart);
    $('#cPrev').onclick = () => { calMonth = shiftMonth(calMonth, -1); dashboard(); };
    $('#cNext').onclick = () => { calMonth = shiftMonth(calMonth, 1); dashboard(); };
    $('#cToday').onclick = () => { calMonth = today.slice(0, 7); dashboard(); };
    $('#view').onclick = openFromClick;
  }
  const shiftMonth = (m, n) => { const [y, mo] = m.split('-').map(Number); return new Date(Date.UTC(y, mo - 1 + n, 1)).toISOString().slice(0, 7); };
  function kpi(label, value, sub, icon, bg) {
    return `<div class="kpi"><div class="label">${esc(label)} <span class="icon" style="background:${bg}">${icon}</span></div><div class="value">${esc(value)}</div><div class="sub">${esc(sub)}</div></div>`;
  }
  function renderMonth(list, gridStart) {
    const [y, m] = calMonth.split('-').map(Number);
    $('#calLbl').textContent = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    const by = {};
    list.forEach((b) => { (by[b.party_date] = by[b.party_date] || []).push(b); });
    let html = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => `<div class="h">${d}</div>`).join('');
    for (let i = 0; i < 42; i++) {
      const d = addDays(gridStart, i);
      const evs = (by[d] || []).map((b) => `<button class="ev ${['hold', 'pending_payment'].includes(b.status) ? 'hold' : storeColor(b.store_id)}" data-open="${b.id}" title="${esc(b.child_name)} · ${fmtTime(b.start_time)} · ${esc(b.store_name)}">${fmtTimeShort(b.start_time)} ${esc(b.child_name)}</button>`).join('');
      html += `<div class="c${d.slice(0, 7) !== calMonth ? ' out' : ''}${d === today ? ' today' : ''}"><div class="d">${Number(d.slice(8))}</div>${evs}</div>`;
    }
    $('#mcal').innerHTML = html;
  }
  function openFromClick(e) {
    const el = e.target.closest('[data-open]');
    if (el) openBooking(Number(el.dataset.open));
  }

  // ------------------------------------------------------------------ bookings list
  let bFilter = { status: 'active', from: today, to: '', q: '' };
  async function bookingsView(id) {
    $('#pageTitle').textContent = 'Parties';
    $('#view').innerHTML = `
      <div class="card" style="margin-bottom:16px">
        <form class="row" id="bf" data-viewer-ok>
          <select name="status" style="width:auto"><option value="active">Booked & on hold</option><option value="confirmed">Confirmed</option><option value="completed">Completed</option><option value="cancelled">Cancelled</option><option value="expired">Expired holds</option><option value="all">All</option></select>
          <input type="date" name="from" style="width:auto" aria-label="From">
          <input type="date" name="to" style="width:auto" aria-label="To">
          <input type="search" name="q" placeholder="Search name, phone, email, ref…" style="flex:1;min-width:200px">
          <button class="btn" type="submit">Filter</button>
        </form>
      </div>
      <div class="card flush"><div class="table-wrap" id="bt"><div class="loading">Loading…</div></div></div>`;
    const f = $('#bf');
    f.status.value = bFilter.status; f.from.value = bFilter.from; f.to.value = bFilter.to; f.q.value = bFilter.q;
    f.addEventListener('submit', (e) => { e.preventDefault(); bFilter = { status: f.status.value, from: f.from.value, to: f.to.value, q: f.q.value.trim() }; loadTable(); });
    await loadTable();
    if (id) openBooking(Number(id));
  }
  async function loadTable() {
    const p = new URLSearchParams({ status: bFilter.status });
    if (bFilter.from) p.set('from', bFilter.from);
    if (bFilter.to) p.set('to', bFilter.to);
    if (bFilter.q) p.set('q', bFilter.q);
    const rows = await api(withStore('/admin/bookings?' + p));
    $('#bt').innerHTML = rows.length ? `<table>
      <thead><tr><th>Date</th><th>Party</th>${stores.length > 1 ? '<th>Store</th>' : ''}<th>Organizer</th><th>Package</th><th class="num">RSVP yes</th><th>Payment</th><th>Status</th></tr></thead>
      <tbody>${rows.map((b) => `<tr class="clickable" data-open="${b.id}">
        <td><b>${fmtShort(b.party_date)}</b><div class="muted" style="font-size:12.5px">${fmtTime(b.start_time)}–${fmtTime(b.end_time)}</div></td>
        <td><b>${esc(b.child_name)}</b>${b.child_age ? ` <span class="muted">(${b.child_age})</span>` : ''}<div class="faint" style="font-size:12px">${esc(b.reference)}</div></td>
        ${stores.length > 1 ? `<td>${esc(b.store_name)}</td>` : ''}
        <td>${esc(b.organizer_name || '')}<div class="muted" style="font-size:12.5px">${esc(b.organizer_phone || '')}</div></td>
        <td>${esc(b.package_name)}</td>
        <td class="num"><b>${b.kids_coming}</b> <span class="faint">kids · ${b.accepted}/${b.invited} families</span></td>
        <td>${chip(b.payment_status)}<div class="muted" style="font-size:12px">${money(b.paid_cents)} / ${money(b.total_cents)}</div></td>
        <td>${chip(b.status)}</td></tr>`).join('')}</tbody></table>` : '<div class="empty">No parties match these filters.</div>';
    $('#bt').onclick = openFromClick;
  }

  // ------------------------------------------------------------------ booking drawer
  function closeDrawer() { $('#drawer').hidden = true; $('#drawerBg').hidden = true; }
  $('#drawerBg').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });

  async function openBooking(id) {
    const dr = $('#drawer');
    dr.hidden = false; $('#drawerBg').hidden = false;
    dr.innerHTML = '<div class="loading">Loading…</div>';
    const d = await api('/admin/bookings/' + id);
    const b = d.booking, c = d.counts;
    const active = ['confirmed', 'hold', 'pending_payment'].includes(b.status);
    dr.innerHTML = `
      <div class="row between" style="margin-bottom:14px"><span class="chip plain">${esc(b.reference)}</span><span data-viewer-ok><button class="btn ghost sm" id="dClose">Close</button></span></div>
      <div class="stack">
        <div class="card">
          <div class="row between" style="align-items:flex-start">
            <div><h2 style="font-size:21px">${esc(b.child_name)}'s party${b.child_age ? ` · turning ${b.child_age}` : ''}</h2>
              <p class="muted">${fmtDate(b.party_date)} · ${fmtTime(b.start_time)}–${fmtTime(b.end_time)}</p>
              <p class="muted" style="font-size:13.5px">${esc(b.store_name)} · ${esc(b.package_name)}</p></div>
            <div class="stack-sm" style="text-align:right">${chip(b.status)}<div>${chip(b.payment_status)}</div><div class="muted" style="font-size:12.5px">${money(b.paid_cents)} of ${money(b.total_cents)} paid</div></div>
          </div>
          <div class="counts" style="margin-top:14px">
            <div class="count yes"><div class="n">${c.accepted}</div><div class="t">Families yes</div></div>
            <div class="count no"><div class="n">${c.declined}</div><div class="t">No</div></div>
            <div class="count wait"><div class="n">${c.pending}</div><div class="t">Waiting</div></div>
          </div>
        </div>

        <div class="card stack-sm">
          <h3>Organizer</h3>
          <div class="row"><span class="avatar">${esc(initials(b.organizer_name))}</span><div><b>${esc(b.organizer_name || '')}</b>
            <div class="muted" style="font-size:13.5px"><a href="tel:${esc(b.organizer_phone)}">${esc(b.organizer_phone || '')}</a> · <a href="mailto:${esc(b.organizer_email)}">${esc(b.organizer_email || '')}</a></div>
            ${b.organizer_birthday ? `<div class="muted" style="font-size:13px">🎂 Birthday: ${fmtDate(b.organizer_birthday, { month: 'long', day: 'numeric', year: 'numeric' })}</div>` : ''}</div>
            <span style="margin-left:auto">${b.organizer_rewards ? '<span class="chip purple">Rewards opt-in</span>' : ''}</span></div>
          ${b.notes ? `<div class="notice" style="margin-top:6px"><b>Parent notes:</b> ${esc(b.notes)}</div>` : ''}
          <div class="row" style="margin-top:6px"><button class="btn ghost sm" id="copyLink">Copy parent's party link</button>${d.shareLink ? '<button class="btn ghost sm" id="copyShare">Copy guest RSVP link</button>' : ''}</div>
        </div>

        <div class="card flush">
          <div class="card-head"><h3>Guests (${d.guests.length})</h3></div>
          <div class="table-wrap" style="margin-top:10px">${d.guests.length ? `<table><thead><tr><th>Child</th><th>Parent</th><th>RSVP</th><th>Rewards</th><th>Attended</th></tr></thead><tbody>
            ${d.guests.map((g) => `<tr><td><b>${esc(g.child_name)}</b></td>
              <td>${esc(g.parent_name || '')}<div class="muted" style="font-size:12px">${esc(g.phone || g.email || '')}</div></td>
              <td>${chip(g.status)}${g.status === 'accepted' ? `<div class="faint" style="font-size:12px;white-space:nowrap">${g.kids_count} kid${g.kids_count === 1 ? '' : 's'}, ${g.adults_count} adult${g.adults_count === 1 ? '' : 's'}</div>` : ''}${g.status === 'invited' && g.visited_at ? '<div class="faint" style="font-size:11.5px">opened</div>' : ''}</td>
              <td>${g.rewards_opt_in ? chip(g.oneshop_status === 'synced' ? 'synced' : 'pending').replace('Pending', 'Opted in') : '<span class="faint">–</span>'}</td>
              <td><select data-att="${g.id}" style="min-height:32px;padding:4px 8px;width:auto"><option value="">–</option><option value="1"${g.attended === 1 ? ' selected' : ''}>Yes</option><option value="0"${g.attended === 0 ? ' selected' : ''}>No</option></select></td></tr>`).join('')}
            </tbody></table>` : '<div class="empty">The organizer has not added guests yet.</div>'}</div>
        </div>

        ${active ? `<div class="card stack-sm">
          <h3>Change booking</h3>
          <div class="row"><input type="date" id="rsDate" style="width:auto" min="${today}" value="${b.party_date}"><select id="rsTime" style="width:auto"><option value="">Pick a date</option></select><button class="btn secondary" id="rsBtn">Move party</button></div>
          <div class="row" style="margin-top:8px"><button class="btn danger" id="cancelB">Cancel party</button></div>
          <p class="hint">Refunds are issued from the Stripe dashboard; the booking updates automatically.</p>
        </div>` : ''}

        <details class="card fold"${b.staff_notes ? ' open' : ''}>
          <summary>Staff notes</summary>
          <p class="hint">Only people who sign in to this dashboard see these. They are never sent to the parent or guests.</p>
          <textarea id="sn" aria-label="Staff notes" style="margin:8px 0">${esc(b.staff_notes || '')}</textarea>
          <button class="btn sm" id="saveB">Save notes</button>
        </details>

        <details class="card fold" id="msgFold">
          <summary>Messages sent (${d.messages.length})</summary>
          ${d.messages.length ? `<div class="list">${d.messages.map(messageRow).join('')}</div>
          <button class="btn danger sm" id="msgDel" style="margin-top:12px">Delete message history</button>` : '<p class="muted" style="margin-top:8px">None yet.</p>'}
        </details>
      </div>`;
    lockForViewer(dr);
    $('#dClose').onclick = closeDrawer;
    $('#copyLink').onclick = async () => { try { await navigator.clipboard.writeText(d.partyLink); toast('Link copied'); } catch (_) { prompt('Organizer link', d.partyLink); } };
    if ($('#copyShare')) $('#copyShare').onclick = async () => { try { await navigator.clipboard.writeText(d.shareLink); toast('RSVP link copied'); } catch (_) { prompt('Party RSVP link', d.shareLink); } };
    $$('[data-att]', dr).forEach((s) => s.addEventListener('change', async () => {
      await api(`/admin/guests/${s.dataset.att}/attendance`, { method: 'PATCH', body: { attended: s.value === '' ? null : s.value === '1' } }); toast('Attendance saved');
    }));
    $('#saveB').onclick = async (e) => {
      const btn = e.currentTarget; busy(btn, true);
      try {
        await api('/admin/bookings/' + b.id, { method: 'PATCH', body: { staff_notes: $('#sn').value } }); toast('Notes saved');
      } catch (er) { toast(er.message, 'error'); }
      busy(btn, false);
    };
    if ($('#msgDel')) $('#msgDel').onclick = async (e) => {
      if (!confirm(`Delete the message history for ${b.child_name}'s party?\n\nThis only clears the list here. Messages already sent stay with the people who got them. It can't be undone.`)) return;
      const btn = e.currentTarget; busy(btn, true);
      try { await api(`/admin/bookings/${b.id}/messages`, { method: 'DELETE', body: {} }); toast('Message history deleted'); await openBooking(b.id); }
      catch (er) { toast(er.message, 'error'); busy(btn, false); }
    };
    if (active) {
      const loadTimes = async () => {
        const r = await api(`/admin/slots?storeId=${b.store_id}&date=${$('#rsDate').value}`);
        $('#rsTime').innerHTML = r.reason ? `<option value="">${esc(r.reason)}</option>` : r.slots.map((s) => `<option value="${s.start}" ${s.remaining ? '' : 'disabled'}>${fmtTime(s.start)} · ${s.remaining}/${s.capacity} free</option>`).join('');
      };
      $('#rsDate').onchange = loadTimes; loadTimes();
      $('#rsBtn').onclick = async (e) => {
        if (!$('#rsTime').value) return;
        if ($('#rsDate').value === b.party_date && $('#rsTime').value === b.start_time) return toast('That is already the party\'s date and time', 'error');
        if (b.status === 'confirmed' && !confirm(`Move ${b.child_name}'s party to ${fmtDate($('#rsDate').value)} at ${fmtTime($('#rsTime').value)}?\n\nThe parent and invited guests will be told.`)) return;
        const btn = e.currentTarget; busy(btn, true);
        try { await api(`/admin/bookings/${b.id}/reschedule`, { method: 'POST', body: { date: $('#rsDate').value, start: $('#rsTime').value } }); toast('Party moved'); openBooking(b.id); refreshBehind(); }
        catch (er) { toast(er.message, 'error'); busy(btn, false); }
      };
      $('#cancelB').onclick = async () => {
        const reason = prompt(`Cancel ${b.child_name}'s party? This frees the slot, removes it from Google Calendar, and tells the parent and invited guests.\n\nReason (optional):`);
        if (reason === null) return;
        try { await api(`/admin/bookings/${b.id}/cancel`, { method: 'POST', body: { reason } }); toast('Party cancelled'); openBooking(b.id); refreshBehind(); }
        catch (er) { toast(er.message, 'error'); }
      };
    }
  }
  const MSG_PURPOSE = { confirmation: 'Booking confirmation', invite: 'Invitation', rsvp_notice: 'RSVP alert to parent', reminder: 'Party reminder', thank_you: 'Thank-you', party_moved: 'New date notice', party_cancelled: 'Cancellation notice', staff_alert: 'Alert to store', password_reset: 'Password reset', account_setup: 'Account set-up' };
  const MSG_STATUS = {
    sent: ['green', 'Sent'], delivered: ['green', 'Delivered'], failed: ['red', 'Failed'], queued: ['amber', 'Sending'],
    logged: ['plain', 'Not sent (texting not set up)'],
  };
  function messageRow(m) {
    const [cls, label] = MSG_STATUS[m.status] || ['plain', m.status];
    const shown = m.status === 'logged' && m.channel === 'email' ? 'Not sent (email not set up)' : label;
    return `<div class="item" style="font-size:13.5px;align-items:flex-start">
      <span style="min-width:0">${m.channel === 'sms' ? '💬 Text' : '✉️ Email'} · <b>${esc(MSG_PURPOSE[m.purpose] || m.purpose)}</b>
        <div class="muted" style="font-size:12.5px;overflow:hidden;text-overflow:ellipsis">to ${esc(m.recipient)}</div>
        ${m.status === 'failed' && m.error ? `<div style="font-size:12px;color:var(--red, #c0392b)">${esc(m.error)}</div>` : ''}</span>
      <span style="text-align:right;white-space:nowrap"><span class="chip ${cls}">${esc(shown)}</span><div class="faint" style="font-size:11.5px">${ago(m.created_at)}</div></span></div>`;
  }

  function refreshBehind() {
    const name = (location.hash.replace(/^#\/?/, '') || 'dashboard').split(/[/?]/)[0];
    if (name === 'bookings') loadTable(); else if (name === 'dashboard') dashboard();
  }

  // ------------------------------------------------------------------ staff booking
  async function newBooking() {
    $('#pageTitle').textContent = 'New booking';
    if (!$('#storeSel').value && stores.length > 1) {
      $('#view').innerHTML = `<div class="card stack-sm" style="max-width:560px"><h2>Which store is this party at?</h2>
        <p class="muted" style="font-size:14px">You manage ${stores.length} stores. Pick one to book the party there.</p>
        <div class="stack-sm">${stores.map((x) => `<button class="option" data-pick="${x.id}"><h3>${esc(x.name)}</h3></button>`).join('')}</div></div>`;
      $('#view').onclick = (e) => { const b = e.target.closest('[data-pick]'); if (!b) return; $('#storeSel').value = b.dataset.pick; try { localStorage.setItem('bam.store', b.dataset.pick); } catch (_) { /* ignore */ } route(); };
      return;
    }
    const sid = $('#storeSel').value || (stores[0] && stores[0].id);
    const store = await api('/public/stores/' + sid);
    $('#view').innerHTML = `
      <div class="split">
        <form class="card stack-sm" id="nb" novalidate>
          <p class="muted" style="font-size:14px">For phone and walk-in bookings at <b>${esc(store.name)}</b>. The party is confirmed right away. The parent gets a message with their party link, where they pay online and invite guests.</p>
          <div class="grid grid-2">
            <div class="field"><label>Package</label><select name="packageId">${store.packages.map((p) => `<option value="${p.id}">${esc(p.name)} · ${money(p.price_cents)}</option>`).join('')}</select></div>
            <div class="field"><label>Kids planned</label><input name="expectedGuests" type="number" min="1" value="${store.packages[0] ? store.packages[0].included_guests : 10}"></div>
            <div class="field"><label>Date</label><input name="date" type="date" min="${today}" value="${today}"></div>
            <div class="field"><label>Time</label><select name="start"></select></div>
            <div class="field"><label>Birthday child's first name</label><input name="childName" type="text"></div>
            <div class="field"><label>Turning (age)</label><input name="childAge" type="number" min="1" placeholder="Any age"></div>
            <div class="field"><label>Parent name</label><input name="organizerName" type="text"></div>
            <div class="field"><label>Parent mobile</label><input name="organizerPhone" type="tel"></div>
          </div>
          <div class="grid grid-2">
            <div class="field"><label>Parent email</label><input name="organizerEmail" type="email"></div>
            <div class="field"><label>Parent's birthday <span class="faint">(optional)</span></label><input name="organizerBirthday" type="date" min="1900-01-01" max="${today}"></div>
          </div>
          <div class="field"><label>Notes</label><textarea name="notes"></textarea></div>
          <label class="check strong"><input type="checkbox" name="rewardsOptIn"><span>Parent agreed to join BAM Rewards (read them the notice: “${esc(store.notices.rewards)}”)</span></label>
          <div id="nbErr" class="notice error" hidden></div>
          <button class="btn lg" type="submit" id="nbBtn">Create booking</button>
        </form>
        <div class="card"><h3>Capacity on this day</h3><p class="muted" style="font-size:13.5px;margin:4px 0 10px">Party spaces booked at each start time (set the number of spaces in Settings).</p><div id="cap" class="list"></div></div>
      </div>`;
    const f = $('#nb');
    const loadSlots = async () => {
      const r = await api(`/admin/slots?storeId=${sid}&date=${f.date.value}`);
      f.start.innerHTML = r.reason ? `<option value="">${esc(r.reason)}</option>` : r.slots.map((s) => `<option value="${s.start}" ${s.remaining ? '' : 'disabled'}>${fmtTime(s.start)}${s.remaining ? '' : ' (full)'}</option>`).join('');
      $('#cap').innerHTML = r.reason ? `<div class="empty">${esc(r.reason)}</div>` : r.slots.map((s) => `<div class="item"><span>${fmtTime(s.start)}–${fmtTime(s.end)}</span><span style="width:45%"><div class="meter"><i style="width:${100 * (s.capacity - s.remaining) / s.capacity}%"></i></div><div class="faint" style="font-size:12px;text-align:right">${s.capacity - s.remaining}/${s.capacity} spaces booked</div></span></div>`).join('');
    };
    f.date.onchange = loadSlots; loadSlots();
    f.addEventListener('submit', async (e) => {
      e.preventDefault(); $('#nbErr').hidden = true; busy($('#nbBtn'), true, 'Creating…');
      try {
        const body = Object.fromEntries(new FormData(f).entries());
        body.storeId = Number(sid); body.packageId = Number(body.packageId); body.rewardsOptIn = f.rewardsOptIn.checked;
        const r = await api('/admin/bookings', { method: 'POST', body });
        toast(`Booked ${r.reference}`); location.hash = '#/bookings/' + r.id;
      } catch (er) { $('#nbErr').textContent = er.message; $('#nbErr').hidden = false; busy($('#nbBtn'), false); }
    });
  }

  // ------------------------------------------------------------------ reports
  let rRange = { from: addDays(today, -90), to: addDays(today, 60) };
  async function reports() {
    $('#pageTitle').textContent = 'Reports';
    const q = `from=${rRange.from}&to=${rRange.to}`;
    const [s, a] = await Promise.all([api(withStore('/admin/reports/summary?' + q)), api(withStore('/admin/reports/attribution?' + q))]);
    const tot = s.byStore.reduce((acc, r) => { for (const k of ['parties', 'completed', 'cancelled', 'fees_cents', 'invited', 'responded', 'accepted', 'contacts', 'rewards_opt_ins']) acc[k] = (acc[k] || 0) + Number(r[k] || 0); return acc; }, {});
    const maxM = Math.max(1, ...s.byMonth.map((m) => m.parties));
    const pct = (n, d) => (d ? Math.round((100 * n) / d) + '%' : '–');
    const modeNote = a.mode === 'disabled' ? '<div class="notice warn">OneShop is not connected yet. Contacts and rewards opt-ins are being collected and will sync automatically once BAM provides API access.</div>'
      : a.mode === 'mock' ? '<div class="notice warn"><b>Sample data.</b> OneShop is in mock mode until BAM provides API access. Figures below are simulated to show how the report will work.</div>' : '';
    $('#view').innerHTML = `
      <div class="card" style="margin-bottom:16px"><form class="row" id="rf" data-viewer-ok>
        <label style="margin:0">From</label><input type="date" name="from" value="${rRange.from}" style="width:auto">
        <label style="margin:0">To</label><input type="date" name="to" value="${rRange.to}" style="width:auto">
        <button class="btn" type="submit">Update</button>
        <a class="btn" style="margin-left:auto" id="dlPdf" href="/api${withStore('/admin/reports/report.pdf?' + q)}">⬇ Download PDF report</a>
        <a class="btn ghost" id="dlCsv" href="/api${withStore('/admin/reports/parties.csv?' + q)}">CSV</a>
        <p class="hint" id="rfHint" hidden style="flex-basis:100%;margin:0">The figures below are still for the previous dates. Downloads use the dates in the boxes; click Update to see them on screen too.</p>
      </form></div>
      <div class="grid grid-4">
        ${kpi('Parties booked', tot.parties || 0, `${tot.completed || 0} completed · ${tot.cancelled || 0} cancelled`, '🎈', 'var(--yellow-50)')}
        ${kpi('Party fees collected', money0(tot.fees_cents), 'Paid to the stores', '💳', 'var(--green-50)')}
        ${kpi('RSVP response rate', pct(tot.responded, tot.invited), `${tot.accepted || 0} yes of ${tot.invited || 0} invited`, '✉️', 'var(--amber-50)')}
        ${kpi('Rewards opt-ins', tot.rewards_opt_ins || 0, `${pct(tot.rewards_opt_ins, tot.contacts)} of ${tot.contacts || 0} contacts collected`, '⭐', 'var(--purple-50)')}
      </div>
      <div class="split" style="margin-top:16px">
        <section class="card flush"><div class="card-head"><h2>Parties by store</h2></div>
          <div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>Store</th><th class="num">Parties</th><th class="num">Cancelled</th><th class="num">Fees</th><th class="num">Invited</th><th class="num">Yes</th><th class="num">Opt-ins</th></tr></thead>
          <tbody>${s.byStore.map((r) => `<tr><td><b>${esc(r.name)}</b></td><td class="num">${r.parties || 0}</td><td class="num">${r.cancelled || 0}</td><td class="num">${money0(r.fees_cents)}</td><td class="num">${r.invited}</td><td class="num">${r.accepted}</td><td class="num">${r.rewards_opt_ins}</td></tr>`).join('')}</tbody></table></div></section>
        <section class="card"><h2>Parties per month</h2>
          <div class="bars">${s.byMonth.map((m) => `<div class="b"><span class="val">${m.parties}</span><div class="bar" style="height:${(85 * m.parties) / maxM}%"></div><span class="lbl">${new Date(m.month + '-15T00:00:00Z').toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' })}</span></div>`).join('') || '<div class="empty" style="width:100%">No data</div>'}</div></section>
      </div>
      <section class="card flush" style="margin-top:16px">
        <div class="card-head"><div><h2>In-store spending after parties</h2><p class="muted" style="font-size:13px">What party families bought in the store on the party day and later, from OneShop. Party fees are not included. ${a.lastImport ? 'Last import ' + ago(a.lastImport) + '.' : ''}</p></div></div>
        <div style="padding:12px 20px 0">${modeNote}</div>
        <div class="grid grid-4" style="padding:16px 20px">
          ${kpi('Spent on the party day', money0(a.totals.party_day), 'In-store purchases', '🎉', 'var(--pink-50)')}
          ${kpi('Spent within 30 days', money0(a.totals.d30), 'Including party day', '📈', 'var(--primary-50)')}
          ${kpi('Spent within 90 days', money0(a.totals.d90), 'Including party day', '📈', 'var(--primary-50)')}
          <div class="kpi highlight"><div class="label">Total spent so far</div><div class="value">${money0(a.totals.all)}</div><div class="sub">${a.totals.matched_customers || 0} families found in OneShop · ${a.totals.parties} parties</div></div>
        </div>
        <details class="fold" style="padding:0 20px 14px"><summary>What do the columns mean?</summary>
          <dl class="legend">
            <dt>Families</dt><dd>Parents whose details we have: the host and everyone who replied to the invitation.</dd>
            <dt>Joined rewards</dt><dd>How many of them ticked the box to join BAM Rewards.</dd>
            <dt>In OneShop</dt><dd>How many of those are now linked to a customer in OneShop. We can only see purchases for these families.</dd>
            <dt>Party fees</dt><dd>What was paid for the party itself, into the store's own Stripe account (less any refunds). Stripe's card fees come out of this.</dd>
            <dt>Spent party day</dt><dd>What the linked families bought in the store on the day of the party.</dd>
            <dt>In 30 days / In 90 days</dt><dd>What they bought from the party day up to 30 or 90 days later. Each figure includes the one before it, so don't add them together.</dd>
            <dt>Total so far</dt><dd>Everything they have bought since the party day, with no time limit.</dd>
          </dl>
          <p class="hint">A family that went to two parties shows beside both, but the totals above count each purchase once.</p>
        </details>
        <div class="table-wrap"><table class="nowrap"><thead><tr><th>Party</th>${stores.length > 1 ? '<th>Store</th>' : ''}<th class="num">Families</th><th class="num">Joined rewards</th><th class="num">In OneShop</th><th class="num">Party fees</th><th class="num">Spent party day</th><th class="num">In 30 days</th><th class="num">In 90 days</th><th class="num">Total so far</th></tr></thead>
          <tbody>${a.parties.map((p) => `<tr class="clickable" data-open="${p.id}"><td><b>${esc(p.child_name)}</b><div class="muted" style="font-size:12px">${fmtShort(p.party_date)}</div></td>${stores.length > 1 ? `<td>${esc(p.store_name)}</td>` : ''}
            <td class="num">${p.contacts_total}</td><td class="num">${p.rewards_opt_ins}</td><td class="num">${p.matched_customers}</td><td class="num">${money0(p.paid_cents)}</td>
            <td class="num">${money0(p.party_day)}</td><td class="num">${money0(p.d30)}</td><td class="num">${money0(p.d90)}</td><td class="num"><b>${money0(p.all)}</b></td></tr>`).join('') || `<tr><td colspan="10" class="empty">No parties in this range.</td></tr>`}</tbody></table></div>
      </section>`;
    $('#rf').addEventListener('submit', (e) => { e.preventDefault(); rRange = { from: e.target.from.value, to: e.target.to.value }; reports(); });
    // Downloads always use the dates currently in the boxes, even before Update is clicked.
    const rf = $('#rf');
    const dlQuery = () => new URLSearchParams(Object.entries({ from: rf.from.value, to: rf.to.value }).filter(([, v]) => v)).toString();
    const syncDownloads = () => {
      const dq = dlQuery();
      $('#dlPdf').href = '/api' + withStore('/admin/reports/report.pdf?' + dq);
      $('#dlCsv').href = '/api' + withStore('/admin/reports/parties.csv?' + dq);
      $('#rfHint').hidden = rf.from.value === rRange.from && rf.to.value === rRange.to;
    };
    rf.from.addEventListener('input', syncDownloads);
    rf.to.addEventListener('input', syncDownloads);
    rf.from.addEventListener('change', syncDownloads);
    rf.to.addEventListener('change', syncDownloads);
    const checkRange = (e) => {
      if (rf.from.value && rf.to.value && rf.from.value > rf.to.value) { e.preventDefault(); toast('The From date is after the To date', 'error'); }
    };
    $('#dlPdf').addEventListener('click', checkRange);
    $('#dlCsv').addEventListener('click', checkRange);
    $('#view').onclick = openFromClick;
  }

  // ------------------------------------------------------------------ settings
  async function settings() {
    $('#pageTitle').textContent = 'Store settings';
    const sid = $('#storeSel').value || (stores[0] && stores[0].id);
    if (!sid) { $('#view').innerHTML = '<div class="empty card">No stores assigned.</div>'; return; }
    const s = await api('/admin/stores/' + sid);
    const params = new URLSearchParams(location.hash.split('?')[1] || '');
    if (params.get('google') || params.get('created') || params.get('payments')) history.replaceState(null, '', '#/settings');
    const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const hours = Object.fromEntries(s.hours.map((h) => [h.weekday, h]));
    $('#view').innerHTML = `
      ${params.get('google') === 'connected' ? '<div class="notice ok" style="margin-bottom:16px">Google Calendar connected.</div>' : ''}
      ${params.get('google') === 'error' ? `<div class="notice error" style="margin-bottom:16px"><b>Google Calendar was not connected.</b> ${esc(params.get('msg') || 'Please try again.')}</div>` : ''}
      ${params.get('payments') === 'connected' ? '<div class="notice ok" style="margin-bottom:16px"><b>Stripe payouts are connected.</b> Parents can book and pay online, and their payments go to this store\'s Stripe account.</div>' : ''}
      ${params.get('payments') === 'pending' ? '<div class="notice warn" style="margin-bottom:16px"><b>Stripe isn\'t finished yet.</b> Stripe may still be checking the details, or something is missing. See Payouts below.</div>' : ''}
      ${params.get('payments') === 'error' ? `<div class="notice error" style="margin-bottom:16px"><b>Stripe payouts were not set up.</b> ${esc(params.get('msg') || 'Please try again.')}</div>` : ''}
      ${params.get('created') ? `<div class="notice ok" style="margin-bottom:16px"><b>${esc(s.name)} was added.</b> Check its party hours, add packages, then tick "Store is taking online bookings" and save to show it to parents.</div>` : ''}
      ${!$('#storeSel').value && stores.length > 1 ? `<div class="notice" style="margin-bottom:16px">Showing <b>${esc(s.name)}</b>. Pick a store at the top right to edit another.</div>` : ''}
      ${isCorp() ? `<div class="row between" style="margin-bottom:16px"><span class="muted" style="font-size:14px">Editing <b style="color:var(--text)">${esc(s.name)}</b>${s.is_active ? '' : ' <span class="chip amber">Hidden from parents</span>'}</span><button class="btn secondary sm" id="storeAdd">+ Add a store</button></div>
        <form class="card stack-sm" id="newStore" hidden style="margin-bottom:16px">
          <h2>Add a store</h2>
          <p class="muted" style="font-size:13.5px">The store starts hidden from parents with Friday 3–8pm and weekend 10am–6pm party hours. Set it up, then switch it on.</p>
          <div class="grid grid-2">
            <div class="field"><label>Store name</label><input name="name" placeholder="Bricks & Minifigs Plano" required></div>
            <div class="field"><label>Address</label><input name="address"></div>
            <div class="field"><label>Phone</label><input name="phone" type="tel"></div>
            <div class="field"><label>Store email (alerts)</label><input name="email" type="email"></div>
            <div class="field"><label>Timezone</label><select name="timezone">${[['America/New_York', 'Eastern'], ['America/Chicago', 'Central'], ['America/Denver', 'Mountain'], ['America/Phoenix', 'Arizona'], ['America/Los_Angeles', 'Pacific'], ['America/Anchorage', 'Alaska'], ['Pacific/Honolulu', 'Hawaii']].map(([v, l]) => `<option value="${v}"${v === s.timezone ? ' selected' : ''}>${l} (${v})</option>`).join('')}</select></div>
            <div class="field"><label>Parties at the same time</label><select name="max_concurrent"><option value="1">1 party</option><option value="2">2 parties side by side</option><option value="3">3 parties side by side</option></select></div>
          </div>
          <div class="row"><button class="btn" type="submit">Create store</button><button class="btn ghost" type="button" id="newStoreCancel">Cancel</button></div>
        </form>` : ''}
      <div class="grid grid-2" style="align-items:start">
        <form class="card stack-sm" id="sf">
          <h2>Store &amp; capacity</h2>
          <div class="field"><label>Store name</label><input name="name" value="${esc(s.name)}"></div>
          <div class="field"><label>Address</label><input name="address" value="${esc(s.address || '')}"></div>
          <div class="grid grid-2"><div class="field"><label>Phone</label><input name="phone" value="${esc(s.phone || '')}"></div><div class="field"><label>Store email (alerts)</label><input name="email" type="email" value="${esc(s.email || '')}"></div></div>
          <div class="field"><label>Parties at the same time</label><select name="max_concurrent">${[1, 2, 3].map((n) => `<option value="${n}"${s.max_concurrent === n ? ' selected' : ''}>${n} ${n === 1 ? 'party (one party space)' : 'parties side by side'}</option>`).join('')}</select><div class="hint">How many separate party spaces this store has.</div></div>
          <div class="grid grid-3">
            <div class="field"><label>Party length (min)</label><input name="party_minutes" type="number" value="${s.party_minutes}"><div class="hint">How long each party lasts.</div></div>
            <div class="field"><label>Cleanup buffer (min)</label><input name="buffer_minutes" type="number" value="${s.buffer_minutes}"><div class="hint">Gap after a party to reset the room.</div></div>
            <div class="field"><label>Start every (min)</label><input name="slot_interval_min" type="number" value="${s.slot_interval_min}"><div class="hint">Gap between start times parents can pick. 60 = 10:00, 11:00, 12:00…</div></div>
            <div class="field"><label>Min. notice (hours)</label><input name="min_notice_hours" type="number" value="${s.min_notice_hours}"><div class="hint">How far ahead parents must book. 48 = no bookings for the next 2 days.</div></div>
            <div class="field"><label>Book up to (days)</label><input name="max_advance_days" type="number" value="${s.max_advance_days}"><div class="hint">How far into the future parents can book.</div></div>
            <div class="field"><label>Online payment</label><select name="payment_mode"><option value="deposit"${s.payment_mode === 'deposit' ? ' selected' : ''}>Deposit</option><option value="full"${s.payment_mode === 'full' ? ' selected' : ''}>Full amount</option></select><div class="hint">What parents pay when booking online. Deposit uses each package's deposit; the rest is paid later.</div></div>
          </div>
          <div class="field"><label>Timezone</label><input name="timezone" value="${esc(s.timezone)}"></div>
          <label class="check"><input type="checkbox" name="one_party_per_day"${s.one_party_per_day ? ' checked' : ''}><span>One party per party space per day: once a date is booked it disappears from the booking page (it comes back if the party is cancelled)</span></label>
          <label class="check"><input type="checkbox" name="gcal_busy_blocks"${s.gcal_busy_blocks ? ' checked' : ''}><span>Block party times when the store's Google Calendar shows the store as busy</span></label>
          ${isCorp() ? `<label class="check"><input type="checkbox" name="is_active"${s.is_active ? ' checked' : ''}><span>Store is taking online bookings</span></label>` : ''}
          <button class="btn" type="submit">Save store settings</button>
        </form>
        <div class="stack">
          <form class="card stack-sm" id="hf">
            <h2>Party hours</h2><p class="muted" style="font-size:13.5px">Leave a day blank if the store doesn't host parties that day.</p>
            ${days.map((d, i) => `<div class="row" style="gap:8px"><span style="width:96px;font-weight:550">${d}</span><input type="time" data-o="${i}" value="${hours[i] ? hours[i].open_time : ''}" style="width:auto;flex:1"><span class="faint">to</span><input type="time" data-c="${i}" value="${hours[i] ? hours[i].close_time : ''}" style="width:auto;flex:1"></div>`).join('')}
            <button class="btn" type="submit">Save hours</button>
          </form>
          <div class="card stack-sm">
            <h2>Closed dates</h2>
            <div class="list">${s.blackouts.map((b) => `<div class="item"><span><b>${fmtShort(b.date)}</b> <span class="muted">${esc(b.reason || '')}</span></span><button class="btn ghost sm" data-bo="${b.id}">Remove</button></div>`).join('') || '<p class="muted">None.</p>'}</div>
            <form class="row" id="bof"><input type="date" name="date" min="${today}" style="width:auto"><input name="reason" placeholder="Reason (optional)" style="flex:1;min-width:140px"><button class="btn secondary" type="submit">Add</button></form>
          </div>
          <div class="card stack-sm">
            <h2>Google Calendar</h2>
            ${!ctx.googleEnabled ? '<div class="notice warn">Google Calendar is not configured on the server yet (needs a Google OAuth client).</div>' : s.gcal_connected
              ? `<p>Connected as <b>${esc(s.gcal_connected_email || 'Google account')}</b></p>
                 <div class="row"><select id="calSel" style="flex:1"><option>${esc(s.gcal_calendar_id || 'primary')}</option></select><button class="btn secondary sm" id="calSave">Use this calendar</button></div>
                 <div class="row"><button class="btn ghost sm" id="gSync">Sync busy times now</button><button class="btn danger sm" id="gDisc">Disconnect</button></div>`
              : '<p class="muted" style="font-size:14px">Connect the store\'s Google Calendar so confirmed parties appear there automatically and busy times block bookings.</p><button class="btn" id="gConn">Connect Google Calendar</button>'}
          </div>
          ${payoutsCard(s)}
        </div>
      </div>
      <form class="card stack-sm" id="lpf" style="margin-top:16px">
        <div class="row between"><h2>Your store's party page</h2>${s.is_active ? '' : '<span class="chip amber">Goes live when the store takes online bookings</span>'}</div>
        <p class="muted" style="font-size:13.5px">Parents who click <b>${esc(s.name)}</b> on the home page land here. Share it on your website, social media or in-store QR codes. It shows your packages, party hours and a Book button.</p>
        <div class="share-box" data-viewer-ok><input id="lpUrl" type="text" readonly value="${esc(s.landing_url)}" aria-label="Store page link"><button type="button" class="btn secondary" id="lpCopy">Copy link</button><a class="btn ghost" href="${esc(s.landing_url)}" target="_blank" rel="noopener">Open</a></div>
        <div class="field"><label>Headline</label><input name="landing_headline" maxlength="150" value="${esc(s.landing_headline || '')}" placeholder="Birthday parties at ${esc(s.name)}"></div>
        <div class="field"><label>Welcome text</label><textarea name="landing_intro" maxlength="2000" placeholder="A LEGO® building party at your local store. Pick a real open time, lock it in online, then invite friends by text or email.">${esc(s.landing_intro || '')}</textarea><div class="hint">Leave blank to use the standard wording shown in grey.</div></div>
        <div class="row"><button class="btn" type="submit">Save page text</button></div>
      </form>
      <section class="card stack-sm" style="margin-top:16px">
        <div class="row between"><h2>Party packages</h2><button class="btn secondary sm" id="pkgAdd">+ Add package</button></div>
        <div id="pkgs" class="stack-sm">${s.packages.map(pkgForm).join('')}</div>
      </section>`;

    if ($('#storeAdd')) {
      const ns = $('#newStore');
      $('#storeAdd').onclick = () => { ns.hidden = false; ns.name.focus(); };
      $('#newStoreCancel').onclick = () => { ns.hidden = true; };
      ns.addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = ns.querySelector('[type=submit]');
        busy(btn, true, 'Creating…');
        try {
          const r = await api('/admin/stores', { method: 'POST', body: Object.fromEntries(new FormData(ns).entries()) });
          try { localStorage.setItem('bam.store', String(r.id)); } catch (_) { /* ignore */ }
          history.replaceState(null, '', `#/settings?store=${r.id}&created=1`);
          toast('Store added');
          await boot(); // reloads the store list so the new store appears in the picker
        } catch (er) { toast(er.message, 'error'); busy(btn, false); }
      });
    }

    $('#lpCopy').onclick = async () => { try { await navigator.clipboard.writeText(s.landing_url); toast('Store page link copied'); } catch (_) { $('#lpUrl').select(); toast('Press Ctrl+C to copy'); } };
    $('#lpf').addEventListener('submit', async (e) => {
      e.preventDefault();
      try { await api(`/admin/stores/${sid}/landing`, { method: 'PUT', body: { landing_headline: e.target.landing_headline.value, landing_intro: e.target.landing_intro.value } }); toast('Store page saved'); }
      catch (er) { toast(er.message, 'error'); }
    });
    const sf = $('#sf');
    sf.addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = Object.fromEntries(new FormData(sf).entries());
      body.gcal_busy_blocks = sf.gcal_busy_blocks.checked;
      body.one_party_per_day = sf.one_party_per_day.checked;
      if (sf.is_active) body.is_active = sf.is_active.checked;
      try { await api('/admin/stores/' + sid, { method: 'PUT', body }); toast('Store settings saved'); } catch (er) { toast(er.message, 'error'); }
    });
    $('#hf').addEventListener('submit', async (e) => {
      e.preventDefault();
      const hrs = days.map((_, i) => ({ weekday: i, open_time: $(`[data-o="${i}"]`).value, close_time: $(`[data-c="${i}"]`).value })).filter((h) => h.open_time && h.close_time);
      try { await api(`/admin/stores/${sid}/hours`, { method: 'PUT', body: { hours: hrs } }); toast('Hours saved'); } catch (er) { toast(er.message, 'error'); }
    });
    $('#bof').addEventListener('submit', async (e) => {
      e.preventDefault();
      try { await api(`/admin/stores/${sid}/blackouts`, { method: 'POST', body: { date: e.target.date.value, reason: e.target.reason.value } }); settings(); } catch (er) { toast(er.message, 'error'); }
    });
    $$('[data-bo]').forEach((b) => b.addEventListener('click', async () => { await api(`/admin/stores/${sid}/blackouts/${b.dataset.bo}`, { method: 'DELETE', body: {} }); settings(); }));
    if ($('#gConn')) $('#gConn').onclick = async () => { try { const r = await api(`/admin/stores/${sid}/google/connect`, { method: 'POST', body: {} }); location.href = r.url; } catch (er) { toast(er.message, 'error'); } };
    if ($('#gDisc')) $('#gDisc').onclick = async () => { if (!confirm('Disconnect Google Calendar for this store?')) return; await api(`/admin/stores/${sid}/google/disconnect`, { method: 'POST', body: {} }); settings(); };
    if ($('#gSync')) $('#gSync').onclick = async (e) => { const btn = e.currentTarget; busy(btn, true); try { const r = await api(`/admin/stores/${sid}/google/sync`, { method: 'POST', body: {} }); toast(`Synced ${r.busyBlocks} busy blocks`); } catch (er) { toast(er.message, 'error'); } busy(btn, false); };
    if ($('#calSel')) {
      api(`/admin/stores/${sid}/google/calendars`).then((cals) => {
        $('#calSel').innerHTML = cals.map((c) => `<option value="${esc(c.id)}"${c.id === s.gcal_calendar_id || (c.primary && s.gcal_calendar_id === 'primary') ? ' selected' : ''}>${esc(c.name)}${c.primary ? ' (primary)' : ''}</option>`).join('');
      }).catch(() => {});
      $('#calSave').onclick = async () => { await api(`/admin/stores/${sid}/google/calendar`, { method: 'PUT', body: { calendarId: $('#calSel').value } }); toast('Calendar saved'); };
    }
    const pay = (path) => api(`/admin/stores/${sid}/payments/${path}`, { method: 'POST', body: {} });
    if ($('#payConn')) $('#payConn').onclick = async (e) => { busy(e.currentTarget, true, 'Opening Stripe…'); try { location.href = (await pay('connect')).url; } catch (er) { toast(er.message, 'error'); busy(e.currentTarget, false); } };
    if ($('#payCheck')) $('#payCheck').onclick = async (e) => { busy(e.currentTarget, true); try { const r = await pay('refresh'); toast(r.ready ? 'Payments are switched on' : 'Stripe has not switched on payments yet'); settings(); } catch (er) { toast(er.message, 'error'); busy(e.currentTarget, false); } };
    if ($('#payUnlink')) $('#payUnlink').onclick = async () => {
      if (!confirm(`Unlink ${s.name}'s Stripe account? Parents won't be able to book online until a Stripe account is connected again. The Stripe account itself, and money already paid into it, stay with the store owner.`)) return;
      try { await pay('unlink'); toast('Stripe account unlinked'); settings(); } catch (er) { toast(er.message, 'error'); }
    };
    $('#pkgAdd').onclick = () => { $('#pkgs').insertAdjacentHTML('beforeend', pkgForm({ id: '', name: '', description: '', price_cents: 0, deposit_cents: 0, included_guests: 10, extra_guest_cents: 0, max_guests: 20, is_active: 1, sort_order: 0 })); };
    $('#pkgs').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      const d = (n) => Math.round(Number(f[n].value || 0) * 100);
      const body = { name: f.name.value, description: f.description.value, price_cents: d('price'), deposit_cents: d('deposit'), extra_guest_cents: d('extra'), included_guests: Number(f.included_guests.value), max_guests: Number(f.max_guests.value), is_active: f.is_active.checked, sort_order: Number(f.sort_order.value || 0) };
      try {
        if (f.dataset.id) await api(`/admin/stores/${sid}/packages/${f.dataset.id}`, { method: 'PUT', body });
        else await api(`/admin/stores/${sid}/packages`, { method: 'POST', body });
        toast('Package saved'); settings();
      } catch (er) { toast(er.message, 'error'); }
    });
    $('#pkgs').addEventListener('click', async (e) => {
      const b = e.target.closest('[data-pkgdel]'); if (!b) return;
      const f = b.closest('form');
      if (!b.dataset.pkgdel) { f.remove(); return; } // new package that was never saved
      const name = f.name.value || 'this package';
      if (!confirm(`Delete "${name}"? Parents will no longer see it. Parties already booked with it are not affected.`)) return;
      try { await api(`/admin/stores/${sid}/packages/${b.dataset.pkgdel}`, { method: 'DELETE', body: {} }); toast('Package deleted'); settings(); }
      catch (er) { toast(er.message, 'error'); }
    });
  }
  // Stripe Connect: each franchise store is paid into its own Stripe account.
  function payoutsCard(s) {
    const mock = s.payments_mode === 'mock' ? '<div class="notice warn">Test mode: no real Stripe account is used.</div>' : '';
    let body;
    if (s.payments_ready) {
      body = `<p><span class="chip green">Connected</span> Parents' payments go straight to this store's Stripe account.</p>
        ${s.stripe_payouts_enabled ? '' : '<div class="notice warn">Stripe hasn\'t switched on payouts to the bank yet. Payments are kept in Stripe until it does. Check the account in Stripe.</div>'}
        <p class="muted" style="font-size:13px">Refunds, payouts and disputes are handled in the store's own <a href="https://dashboard.stripe.com" target="_blank" rel="noopener">Stripe dashboard</a>. Refunds made there update the party here automatically.</p>
        <div class="row"><button class="btn ghost sm" id="payCheck">Check status</button>${isCorp() ? '<button class="btn danger sm" id="payUnlink">Unlink</button>' : ''}</div>`;
    } else if (s.stripe_account_id) {
      body = `<p><span class="chip amber">Not finished</span> ${s.stripe_details_submitted ? 'Stripe is checking the details. This is usually quick but can take a day or two.' : 'The Stripe sign-up was started but not finished.'}</p>
        <p class="muted" style="font-size:13px">Parents can't book online until Stripe switches on payments for this store.</p>
        <div class="row"><button class="btn" id="payConn">${s.stripe_details_submitted ? 'Update details in Stripe' : 'Continue Stripe sign-up'}</button><button class="btn ghost sm" id="payCheck">Check again</button>${isCorp() ? '<button class="btn danger sm" id="payUnlink">Unlink</button>' : ''}</div>`;
    } else {
      body = `<p class="muted" style="font-size:14px">Connect this store's own Stripe account so parents' payments go straight to the store. <b>Parents can't book online until this is done.</b></p>
        <p class="hint">The store owner should do this with the franchise's own business and bank details. It takes about 10 minutes on Stripe's pages.</p>
        <button class="btn" id="payConn">Set up payouts with Stripe</button>`;
    }
    return `<div class="card stack-sm"><h2>Payouts (Stripe)</h2>${mock}${body}</div>`;
  }

  function pkgForm(p) {
    const $d = (c) => (Number(c || 0) / 100).toFixed(2);
    return `<form class="card" style="background:var(--surface-2);box-shadow:none" data-id="${p.id}">
      <div class="grid grid-4" style="gap:10px">
        <div class="field" style="grid-column:span 2"><label>Name</label><input name="name" value="${esc(p.name)}"></div>
        <div class="field"><label>Price ($)</label><input name="price" type="number" step="0.01" value="${$d(p.price_cents)}"></div>
        <div class="field"><label>Deposit ($)</label><input name="deposit" type="number" step="0.01" value="${$d(p.deposit_cents)}"></div>
        <div class="field" style="grid-column:span 2"><label>Description</label><input name="description" value="${esc(p.description || '')}"></div>
        <div class="field"><label>Kids included</label><input name="included_guests" type="number" value="${p.included_guests}"></div>
        <div class="field"><label>Extra kid ($)</label><input name="extra" type="number" step="0.01" value="${$d(p.extra_guest_cents)}"></div>
        <div class="field"><label>Max kids</label><input name="max_guests" type="number" value="${p.max_guests}"></div>
        <div class="field"><label>Sort order</label><input name="sort_order" type="number" value="${p.sort_order || 0}"></div>
      </div>
      <div class="row between"><label class="check" style="padding:8px 12px"><input type="checkbox" name="is_active"${p.is_active ? ' checked' : ''}><span>Available to book</span></label>
        <div class="row" style="gap:8px"><button class="btn danger sm" type="button" data-pkgdel="${p.id}">Delete</button><button class="btn sm" type="submit">Save package</button></div></div>
    </form>`;
  }

  // ------------------------------------------------------------------ users (corporate)
  // created: { name, email, emailStatus, emailError, password } right after "Create user". A password
  // comes back only when the set-up email did not go out, so the admin can pass it on instead.
  async function users(created) {
    $('#pageTitle').textContent = 'Users';
    const list = await api('/admin/users');
    const sName = (id) => (stores.find((s) => s.id === id) || {}).name || id;
    $('#view').innerHTML = `
      <div class="split">
        <section class="card flush"><div class="table-wrap"><table><thead><tr><th>Name</th><th>Role</th><th>Stores</th><th>Last sign-in</th><th></th></tr></thead><tbody>
          ${list.map((x) => `<tr><td><b>${esc(x.name)}</b><div class="muted" style="font-size:12.5px">${esc(x.email)}</div></td><td>${ROLE_CHIP[x.role] || esc(x.role)}</td>
            <td style="font-size:13px">${x.role !== 'store_user' ? (x.role === 'viewer' ? 'All (view only)' : 'All') : x.storeIds.map((i) => esc(sName(i))).join(', ') || '<span class="faint">None</span>'}</td>
            <td class="muted" style="font-size:13px">${x.last_login_at ? ago(x.last_login_at) : 'Never'}</td>
            <td>${x.id === me.id ? '' : `<div style="display:flex;flex-direction:column;gap:6px;align-items:stretch"><button class="btn secondary sm" data-edit-user="${x.id}">Edit access</button>${x.is_active && !x.last_login_at ? `<button class="btn ghost sm" data-invite="${x.id}">Resend set-up email</button>` : ''}${x.is_active ? `<button class="btn ghost sm" data-deact="${x.id}">Deactivate</button>` : `<button class="btn ghost sm" data-act="${x.id}">Reactivate</button>`}<button class="btn danger sm" data-del="${x.id}">Delete</button></div>`}</td></tr>`).join('')}
        </tbody></table></div></section>
        <div class="stack-sm">
        ${created && created.emailStatus === 'sent' ? `<section class="card stack-sm" id="newUser">
          <h2>User created</h2>
          <p class="muted" style="font-size:14px">We emailed <b style="color:var(--text)">${esc(created.name)}</b> at <b style="color:var(--text)">${esc(created.email)}</b> a link to choose their password. The link works for 72 hours. If they don't get it, use <b style="color:var(--text)">Resend set-up email</b> next to their name.</p>
        </section>` : ''}
        ${created && created.emailStatus !== 'sent' ? `<section class="card stack-sm" id="newPw">
          <h2>User created, but the email was not sent</h2>
          <p class="muted" style="font-size:14px">${created.emailStatus === 'failed' ? `The set-up email could not be sent (${esc(created.emailError || 'unknown error')}).` : 'Email sending is not set up yet.'} Give <b style="color:var(--text)">${esc(created.name)}</b> this temporary password with their email, <b style="color:var(--text)">${esc(created.email)}</b>. It is shown only now. When they first sign in, they will be asked to choose their own password.</p>
          <div class="row" style="gap:8px;flex-wrap:nowrap"><input id="newPwValue" readonly value="${esc(created.password)}" style="font-family:ui-monospace,Consolas,monospace;font-size:16px;letter-spacing:.5px"><button class="btn" type="button" id="newPwCopy">Copy</button></div>
        </section>` : ''}
        <form class="card stack-sm" id="uf">
          <h2>Add a user</h2>
          <div class="field"><label>Name</label><input name="name"></div>
          <div class="field"><label>Email</label><input name="email" type="email"></div>
          <p class="muted" style="font-size:13px;margin:0">We email them a link to choose their own password.</p>
          ${roleAndStoresFields('store_user', [])}
          <button class="btn" type="submit">Create user</button>
        </form>
        <form class="card stack-sm" id="ef" hidden>
          <h2 id="efTitle">Edit access</h2>
          <div id="efBody"></div>
          <div class="row"><button class="btn" type="submit">Save access</button><button class="btn ghost" type="button" id="efCancel">Cancel</button></div>
        </form>
        </div>
      </div>`;
    if (created && created.password) {
      $('#newPwCopy').onclick = async () => {
        try { await navigator.clipboard.writeText(created.password); toast('Password copied'); }
        catch (_) {
          // Older browsers or a refused clipboard: copy the selected text instead.
          $('#newPwValue').select();
          let ok = false;
          try { ok = document.execCommand('copy'); } catch (__) { /* fall through */ }
          toast(ok ? 'Password copied' : 'Press Ctrl+C to copy the selected password');
        }
      };
    }
    wireRoleFields($('#uf'));
    const ef = $('#ef');
    $('#efCancel').onclick = () => { ef.hidden = true; };
    ef.addEventListener('submit', async (e) => {
      e.preventDefault();
      const role = ef.role.value;
      try {
        await api('/admin/users/' + ef.dataset.id, { method: 'PUT', body: { role, storeIds: role === 'store_user' ? $$('[name=store]:checked', ef).map((c) => Number(c.value)) : [] } });
        toast('Access saved'); users();
      } catch (er) { toast(er.message, 'error'); }
    });
    $('#uf').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      try {
        const name = f.name.value.trim();
        const res = await api('/admin/users', { method: 'POST', body: { name, email: f.email.value, role: f.role.value, storeIds: $$('[name=store]:checked', f).map((c) => Number(c.value)) } });
        toast(res.emailStatus === 'sent' ? 'User created and set-up email sent' : 'User created');
        users({ name, email: res.email, emailStatus: res.emailStatus, emailError: res.emailError, password: res.password });
      } catch (er) { toast(er.message, 'error'); }
    });
    $('#view').onclick = async (e) => {
      const ed = e.target.closest('[data-edit-user]');
      if (ed) {
        const x = list.find((v) => v.id === Number(ed.dataset.editUser));
        ef.dataset.id = x.id;
        $('#efTitle').textContent = `Edit access: ${x.name}`;
        $('#efBody').innerHTML = roleAndStoresFields(x.role, x.storeIds);
        wireRoleFields(ef);
        ef.hidden = false; ef.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
      }
      const inv = e.target.closest('[data-invite]');
      if (inv) {
        const x = list.find((v) => v.id === Number(inv.dataset.invite));
        busy(inv, true, 'Sending…');
        try {
          const out = await api(`/admin/users/${x.id}/invite`, { method: 'POST', body: {} });
          toast(out.status === 'sent' ? `Set-up email sent to ${out.deliveredTo}` : 'Email sending is not set up yet, so nothing was sent');
        } catch (er) { toast(er.message, 'error'); }
        busy(inv, false);
        return;
      }
      const del = e.target.closest('[data-del]');
      if (del) {
        const x = list.find((v) => v.id === Number(del.dataset.del));
        if (!confirm(`Delete ${x.name} (${x.email}) for good?\n\nThey won't be able to sign in, and this can't be undone. Parties at their store are not affected.\n\nTo block them for now and keep the option to bring them back, choose Deactivate instead.`)) return;
        try { await api('/admin/users/' + x.id, { method: 'DELETE', body: {} }); toast('User deleted'); users(); }
        catch (er) { toast(er.message, 'error'); }
        return;
      }
      const b = e.target.closest('[data-deact],[data-act]'); if (!b) return;
      const id = b.dataset.deact || b.dataset.act;
      await api('/admin/users/' + id, { method: 'PUT', body: { is_active: !!b.dataset.act } }); users();
    };
  }

  // Role picker plus the stores a store owner manages (an owner can have one store or several).
  function roleAndStoresFields(role, storeIds) {
    return `<div class="field"><label>Role</label><select name="role">${['store_user', 'viewer', 'corporate_admin'].map((r) => `<option value="${r}"${r === role ? ' selected' : ''}>${ROLE_LABEL[r]}</option>`).join('')}</select>
        <div class="hint" data-role-hint></div></div>
      <div class="field" data-stores><label>Stores this person manages</label>${stores.map((s) => `<label class="check" style="margin-bottom:6px;padding:8px 12px"><input type="checkbox" name="store" value="${s.id}"${storeIds.includes(s.id) ? ' checked' : ''}><span>${esc(s.name)}</span></label>`).join('')}
        <div class="hint">Tick every store they own. With more than one, they can switch between them, or see all of them together, from the store picker at the top of the page.</div></div>`;
  }
  const ROLE_HINT = {
    store_user: 'Runs the stores ticked below: parties, settings and reports for those stores only.',
    viewer: 'Sees every store\'s parties, financial figures and reports, exactly as the super admin does, but cannot change anything.',
    corporate_admin: 'Full access to every store, users and system settings. Keep this for the Zawadie team.',
  };
  function wireRoleFields(form) {
    const sync = () => { $('[data-stores]', form).hidden = form.role.value !== 'store_user'; $('[data-role-hint]', form).textContent = ROLE_HINT[form.role.value]; };
    form.role.onchange = sync; sync();
  }

  // ------------------------------------------------------------------ your account
  async function account() {
    const forced = !!me.mustChangePassword;
    $('#pageTitle').textContent = forced ? 'Choose your password' : 'Your account';
    $('#view').innerHTML = `
      <div style="max-width:480px">
        ${forced ? `<div class="notice" style="margin-bottom:16px">Welcome, ${esc(me.name)}. You signed in with a temporary password. Choose your own password to continue.</div>`
          : `<section class="card stack-sm" style="margin-bottom:16px"><h2>${esc(me.name)}</h2><p class="muted" style="font-size:14px;margin:0">${esc(me.email)} · ${ROLE_LABEL[me.role] || me.role}</p></section>`}
        <form class="card stack-sm" id="pwf">
          <h2>${forced ? 'Your new password' : 'Change password'}</h2>
          <div class="field"><label for="pwCur">${forced ? 'Temporary password' : 'Current password'}</label><input id="pwCur" type="password" autocomplete="current-password" required></div>
          <div class="field"><label for="pwNew">New password (10+ characters)</label><input id="pwNew" type="password" autocomplete="new-password" minlength="10" required></div>
          <div class="field"><label for="pwNew2">Type the new password again</label><input id="pwNew2" type="password" autocomplete="new-password" minlength="10" required></div>
          <div id="pwErr" class="notice error" hidden></div>
          <button class="btn" type="submit" id="pwBtn">${forced ? 'Save and continue' : 'Change password'}</button>
          ${forced ? '' : '<p class="muted" style="font-size:13px;margin:0">Your other devices will be signed out.</p>'}
        </form>
      </div>`;
    $('#pwCur').focus();
    $('#pwf').addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = (m) => { $('#pwErr').textContent = m; $('#pwErr').hidden = !m; };
      err('');
      if ($('#pwNew').value !== $('#pwNew2').value) return err('The two new passwords do not match.');
      busy($('#pwBtn'), true, 'Saving…');
      try {
        await api('/auth/change-password', { method: 'POST', body: { currentPassword: $('#pwCur').value, newPassword: $('#pwNew').value } });
        toast('Password changed');
        if (!forced) return account();
        me.mustChangePassword = false;
        if (location.hash === '#/dashboard') route(); else location.hash = '#/dashboard';
      } catch (er) { err(er.message); busy($('#pwBtn'), false); }
    });
  }

  // ------------------------------------------------------------------ system (corporate)
  async function system() {
    $('#pageTitle').textContent = 'Integrations & health';
    const s = await api('/admin/integrations');
    const ok = (v, label) => `<div class="item"><span>${label}</span>${v ? '<span class="chip green">Connected</span>' : '<span class="chip amber">Not configured</span>'}</div>`;
    $('#view').innerHTML = `
      <div class="grid grid-2" style="align-items:start">
        <section class="card"><h2 style="margin-bottom:8px">Services</h2><div class="list">
          <div class="item"><span>Payments</span><span class="chip ${s.payments === 'stripe' ? 'green' : 'amber'}">${s.payments === 'stripe' ? 'Stripe Connect' : 'Test mode (mock)'}</span></div>
          ${s.payments === 'stripe' ? ok(s.publishableKey, 'Stripe publishable key (payment form)') : ''}
          ${s.payments === 'stripe' ? ok(s.connectWebhook, 'Stripe store webhook (connected accounts)') : ''}
          ${ok(s.email, 'Email (' + (s.emailProvider === 'resend' ? 'Resend' : 'SMTP') + ')')}${ok(s.sms, 'SMS (Twilio)')}${ok(s.google, 'Google Calendar app')}
          <div class="item"><span>OneShop</span><span class="chip ${s.oneshop === 'live' ? 'green' : 'amber'}">${s.oneshop}</span></div>
        </div>
          <form id="testEmail" class="stack-sm" style="margin-top:14px">
            <label class="field"><span>Send a test email to</span><input type="email" id="testTo" required value="${esc(me.email)}"></label>
            <div class="row"><button class="btn secondary sm" id="testBtn">Send test email</button></div>
            <div id="testMsg" class="notice" hidden></div>
          </form>
          <form id="testSms" class="stack-sm" style="margin-top:14px">
            <label class="field"><span>Send a test text to</span><input type="tel" id="testPhone" required placeholder="+1 555 123 4567"></label>
            <div class="row"><button class="btn secondary sm" id="testSmsBtn">Send test text</button></div>
            <div id="testSmsMsg" class="notice" hidden></div>
          </form>
        </section>
        <section class="card"><h2 style="margin-bottom:8px">OneShop contact sync</h2><div class="list">
          ${s.oneshopContacts.map((r) => `<div class="item"><span>${chip(r.oneshop_status)}</span><b>${r.n}</b></div>`).join('') || '<p class="muted">No contacts yet.</p>'}
        </div></section>
        <section class="card"><h2 style="margin-bottom:8px">Store calendars</h2><div class="list">
          ${s.stores.map((x) => `<div class="item"><span>${esc(x.name)}</span>${x.gcal_connected_email ? `<span class="chip green">${esc(x.gcal_connected_email)}</span>` : '<span class="chip plain">Not connected</span>'}</div>`).join('')}
        </div></section>
        <section class="card"><h2 style="margin-bottom:8px">Store payouts (Stripe)</h2><div class="list">
          ${s.stores.map((x) => `<div class="item"><span>${esc(x.name)}</span>${!x.stripe_linked ? '<span class="chip plain">Not connected</span>' : x.stripe_charges_enabled ? (x.stripe_payouts_enabled ? '<span class="chip green">Taking payments</span>' : '<span class="chip amber">Payouts off</span>') : '<span class="chip amber">Sign-up not finished</span>'}</div>`).join('')}
        </div></section>
        <section class="card"><h2 style="margin-bottom:8px">Background jobs (7 days)</h2><div class="list">
          ${s.jobs.map((j) => `<div class="item" style="font-size:13.5px"><span>${esc(j.type)}</span><span>${chip(j.status === 'done' ? 'paid' : j.status === 'failed' ? 'failed' : 'pending').replace(/Paid|Failed|Pending/, j.status)} <b>${j.n}</b></span></div>`).join('') || '<p class="muted">No jobs yet.</p>'}
        </div></section>
      </div>
      <section class="card" style="margin-top:16px">
        <div class="row between"><h2>Failures needing attention</h2><button class="btn secondary sm" id="retry">Retry all failed</button></div>
        <div class="list" style="margin-top:8px">
          ${s.failedJobs.map((j) => `<div class="item" style="font-size:13.5px"><span><b>${esc(j.type)}</b> #${j.id} · ${j.attempts} attempts<div class="muted">${esc(j.last_error || '')}</div></span><span class="faint">${ago(j.created_at)}</span></div>`).join('')}
          ${s.webhookErrors.map((w) => `<div class="item" style="font-size:13.5px"><span><b>${esc(w.provider)} webhook</b> ${esc(w.event_type)}<div class="muted">${esc(w.error)}</div></span><span class="faint">${ago(w.created_at)}</span></div>`).join('')}
          ${!s.failedJobs.length && !s.webhookErrors.length ? '<p class="muted">Nothing failing. 🎉</p>' : ''}
        </div>
      </section>`;
    $('#testEmail').onsubmit = async (e) => {
      e.preventDefault();
      const out = $('#testMsg');
      busy($('#testBtn'), true, 'Sending…');
      try {
        const r = await api('/admin/integrations/test-email', { method: 'POST', body: { to: $('#testTo').value } });
        out.className = 'notice ok';
        out.textContent = r.status === 'logged'
          ? 'Email is not set up, so the message was only written to the server log.'
          : `Sent to ${r.deliveredTo}${r.deliveredTo !== $('#testTo').value ? ' (test redirect is on)' : ''}. Check that inbox, including spam.`;
      } catch (er) { out.className = 'notice error'; out.textContent = er.message; }
      out.hidden = false;
      busy($('#testBtn'), false);
    };
    $('#testSms').onsubmit = async (e) => {
      e.preventDefault();
      const out = $('#testSmsMsg');
      busy($('#testSmsBtn'), true, 'Sending…');
      try {
        const r = await api('/admin/integrations/test-sms', { method: 'POST', body: { to: $('#testPhone').value } });
        out.className = r.status === 'failed' ? 'notice error' : 'notice ok';
        out.textContent = r.status === 'failed' ? `Twilio refused the text: ${r.error}`
          : r.status === 'logged' ? 'SMS is not set up, so the text was only written to the server log.'
          : `Sent to ${r.deliveredTo}${r.deliveredTo !== $('#testPhone').value ? ' (test redirect is on)' : ''}. It should arrive within a minute.`;
      } catch (er) { out.className = 'notice error'; out.textContent = er.message; }
      out.hidden = false;
      busy($('#testSmsBtn'), false);
    };
    $('#retry').onclick = async () => { const r = await api('/admin/integrations/retry-failed', { method: 'POST', body: {} }); toast(`Retrying ${r.jobs} jobs and ${r.contacts} contacts`); system(); };
  }

  boot();
})();
