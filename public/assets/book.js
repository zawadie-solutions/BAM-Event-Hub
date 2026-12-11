(function () {
  const { api, esc, money, fmtDate, fmtTime, qs, $, $$, busy } = BAM;
  const storeId = qs('store');
  if (!storeId) { location.href = '/'; return; }
  if (qs('cancelled')) $('#cancelled').hidden = false;

  const state = { store: null, pkg: null, guests: null, month: null, date: null, slot: null, monthData: [] };

  function price() {
    if (!state.pkg) return null;
    const p = state.pkg;
    const guests = state.guests || p.included_guests;
    const extra = Math.max(0, guests - p.included_guests);
    const total = p.price_cents + extra * p.extra_guest_cents;
    const dueNow = state.store.paymentMode === 'deposit' && p.deposit_cents > 0 ? Math.min(p.deposit_cents, total) : total;
    return { extra, total, dueNow };
  }

  function renderSummary() {
    const p = price();
    $('#sumPkg').textContent = state.pkg ? state.pkg.name : 'Your party';
    $('#sumWhen').textContent = state.date && state.slot ? `${fmtDate(state.date)} · ${fmtTime(state.slot.start)}–${fmtTime(state.slot.end)}` : (state.date ? fmtDate(state.date) + ' · choose a time' : 'Pick a package and time');
    if (!p) { $('#sumLines').innerHTML = ''; } else {
      $('#sumLines').innerHTML = `
        <div class="line"><span>${esc(state.pkg.name)} <span class="faint">(${state.pkg.included_guests} kids)</span></span><span>${money(state.pkg.price_cents)}</span></div>
        ${p.extra ? `<div class="line"><span>Additional kids × ${p.extra}</span><span>${money(p.extra * state.pkg.extra_guest_cents)}</span></div>` : ''}
        <div class="line total"><span>Party total</span><span>${money(p.total)}</span></div>
        ${p.dueNow < p.total ? `<div class="line" style="color:var(--primary);font-weight:700"><span>Deposit due today</span><span>${money(p.dueNow)}</span></div>
          <div class="line muted" style="font-size:13px"><span>Balance, paid online later</span><span>${money(p.total - p.dueNow)}</span></div>` : ''}`;
    }
    const ready = state.pkg && state.slot;
    $('#checkout').disabled = !ready;
    $('#checkout').textContent = ready ? `Pay ${money(p.dueNow)} & book` : 'Continue to payment';
    const step = !state.pkg ? 1 : !state.slot ? 2 : 3;
    $$('#steps span').forEach((s) => { const n = Number(s.dataset.s); s.className = n < step ? 'done' : n === step ? 'on' : ''; });
  }

  // The package is chosen on the store's own page (/s/<slug>); here we only show it, with a way back.
  function renderPackages() {
    const p = state.pkg;
    const back = state.store.slug ? `/s/${encodeURIComponent(state.store.slug)}#packages` : '/';
    $('#packages').innerHTML = `
      <div style="flex:1;min-width:200px"><h3>${esc(p.name)}</h3><p class="muted" style="font-size:14px">${esc(p.description || '')}</p>
        <p class="faint" style="font-size:13px;margin-top:4px">Includes ${p.included_guests} kids${p.extra_guest_cents ? ` · ${money(p.extra_guest_cents)} per extra kid` : ''} · up to ${p.max_guests}</p></div>
      <div style="text-align:right"><div class="price">${money(p.price_cents)}</div>${state.store.packages.length > 1 ? `<a href="${back}" style="font-size:13.5px;font-weight:600">Change package</a>` : ''}</div>`;
    const g = $('#guests');
    g.max = p.max_guests;
    $('#guestHint').textContent = `Up to ${p.max_guests} kids. ${p.included_guests} included.`;
  }
  $('#guests').addEventListener('input', (e) => {
    const n = parseInt(e.target.value, 10);
    state.guests = Number.isFinite(n) && n > 0 ? Math.min(n, state.pkg ? state.pkg.max_guests : n) : null;
    renderSummary();
  });

  // ---------------- calendar ----------------
  function ym(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; }
  async function loadMonth() {
    const [y, m] = state.month.split('-').map(Number);
    $('#monthLabel').textContent = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    $('#calendar').innerHTML = '<div class="loading" style="grid-column:1/-1">Checking availability…</div>';
    state.monthData = await api(`/public/stores/${storeId}/month?m=${state.month}`);
    renderCalendar();
  }
  function renderCalendar() {
    const [y, m] = state.month.split('-').map(Number);
    const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
    const today = BAM.todayLocal();
    let html = ['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((d) => `<div class="dow">${d}</div>`).join('');
    for (let i = 0; i < first; i++) html += '<div></div>';
    for (const d of state.monthData) {
      const cls = ['day', d.available ? 'open' : '', d.date === state.date ? 'sel' : '', d.date === today ? 'today' : ''].join(' ');
      html += `<button type="button" class="${cls}" data-date="${d.date}" ${d.available ? '' : 'disabled aria-disabled="true"'} aria-label="${fmtDate(d.date)}${d.available ? ', available' : ', unavailable'}">${Number(d.date.slice(8))}</button>`;
    }
    $('#calendar').innerHTML = html;
    const thisMonth = ym(new Date());
    $('#prev').disabled = state.month <= thisMonth;
  }
  $('#calendar').addEventListener('click', async (e) => {
    const b = e.target.closest('.day.open'); if (!b) return;
    state.date = b.dataset.date; state.slot = null;
    renderCalendar(); renderSummary();
    await loadSlots();
  });
  function shiftMonth(n) {
    const [y, m] = state.month.split('-').map(Number);
    state.month = ym(new Date(y, m - 1 + n, 1));
    loadMonth();
  }
  $('#prev').addEventListener('click', () => shiftMonth(-1));
  $('#next').addEventListener('click', () => shiftMonth(1));

  async function loadSlots() {
    $('#dayLabel').textContent = fmtDate(state.date);
    $('#slots').innerHTML = '<div class="muted">Loading times…</div>';
    const day = await api(`/public/stores/${storeId}/slots?date=${state.date}`);
    $('#dayHint').textContent = day.slots.length ? `Parties last ${Math.round(state.store.partyMinutes / 6) / 10} hours.` : (day.reason || 'No times left on this date.');
    $('#slots').innerHTML = day.slots.map((s) => `<button type="button" class="slot${state.slot && state.slot.start === s.start ? ' on' : ''}" data-start="${s.start}" data-end="${s.end}">${fmtTime(s.start)}</button>`).join('');
  }
  $('#slots').addEventListener('click', (e) => {
    const b = e.target.closest('.slot'); if (!b) return;
    state.slot = { start: b.dataset.start, end: b.dataset.end };
    $$('.slot').forEach((x) => x.classList.toggle('on', x === b));
    renderSummary();
    if (window.innerWidth < 900) $('#detailsForm').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  // ---------------- submit ----------------
  $('#checkout').addEventListener('click', async () => {
    const err = $('#formError');
    err.hidden = true;
    const val = (id) => $('#' + id).value.trim();
    const missing = [['childName', "birthday child's name"], ['orgName', 'your name'], ['orgPhone', 'mobile phone'], ['orgEmail', 'email'], ['bdMonth', 'your birthday month'], ['bdDay', 'your birthday day'], ['bdYear', 'your birthday year']].filter(([id]) => !val(id));
    if (missing.length) {
      err.textContent = 'Please add ' + missing.map((m) => m[1]).join(', ') + '.';
      err.hidden = false; $('#' + missing[0][0]).focus(); return;
    }
    const btn = $('#checkout');
    busy(btn, true, 'Holding your time…');
    try {
      const r = await api('/public/bookings', { method: 'POST', body: {
        storeId: Number(storeId), packageId: state.pkg.id, date: state.date, start: state.slot.start,
        expectedGuests: state.guests || state.pkg.included_guests,
        childName: val('childName'), childAge: val('childAge') || null,
        organizerName: val('orgName'), organizerPhone: val('orgPhone'), organizerEmail: val('orgEmail'), organizerBirthday: `${val('bdYear')}-${val('bdMonth')}-${val('bdDay')}`, notes: val('notes'),
        rewardsOptIn: $('#rewards').checked, marketingOptIn: $('#marketing').checked,
      } });
      location.href = r.checkoutUrl;
    } catch (e) {
      busy(btn, false);
      err.textContent = e.message; err.hidden = false;
      err.scrollIntoView({ behavior: 'smooth', block: 'center' });
      if (e.status === 409 && state.date) { state.slot = null; renderSummary(); loadSlots(); loadMonth(); }
    }
  });

  // ---------------- parent's birthday: month / day / year pickers ----------------
  function fillBirthdaySelects() {
    const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    $('#bdMonth').insertAdjacentHTML('beforeend', months.map((m, i) => `<option value="${String(i + 1).padStart(2, '0')}">${m}</option>`).join(''));
    const thisYear = new Date().getFullYear();
    const years = [];
    for (let y = thisYear - 13; y >= thisYear - 100; y--) years.push(y);
    $('#bdYear').insertAdjacentHTML('beforeend', years.map((y) => `<option value="${y}">${y}</option>`).join(''));
    const fillDays = () => {
      const keep = $('#bdDay').value;
      const n = new Date(Number($('#bdYear').value) || 2000, Number($('#bdMonth').value) || 1, 0).getDate();
      $('#bdDay').innerHTML = '<option value="">Day</option>' + Array.from({ length: n }, (_, i) => `<option value="${String(i + 1).padStart(2, '0')}">${i + 1}</option>`).join('');
      if (keep && Number(keep) <= n) $('#bdDay').value = keep;
    };
    $('#bdMonth').addEventListener('change', fillDays);
    $('#bdYear').addEventListener('change', fillDays);
    fillDays();
  }

  // ---------------- init ----------------
  (async () => {
    try {
      state.store = await api(`/public/stores/${storeId}`);
      document.title = `Book a Party · ${state.store.name}`;
      $('#storeName').textContent = `Book a party at ${state.store.name}`;
      $('#storeAddr').textContent = state.store.address || '';
      if (!state.store.onlineBooking) {
        // The store hasn't connected its Stripe account yet, so it can't take payments online.
        document.querySelector('.split').innerHTML = `<div class="notice warn"><b>Online booking at ${esc(state.store.name)} isn't open yet.</b>
          ${state.store.phone ? `Please call the store at <a href="tel:${esc(state.store.phone)}">${esc(state.store.phone)}</a> to book a party.` : 'Please contact the store to book a party.'}</div>`;
        return;
      }
      fillBirthdaySelects();
      $('#rewardsText').textContent = state.store.notices.rewards;
      $('#marketingText').textContent = state.store.notices.marketing;
      state.pkg = state.store.packages.find((p) => p.id === Number(qs('package'))) || (state.store.packages.length === 1 ? state.store.packages[0] : null);
      if (!state.pkg) {
        // No package chosen yet: packages are picked on the store's page.
        if (state.store.slug && state.store.packages.length) { location.replace(`/s/${encodeURIComponent(state.store.slug)}#packages`); return; }
        document.querySelector('.split').innerHTML = '<div class="notice warn">This store has no party packages yet. Please contact the store to book a party.</div>';
        return;
      }
      state.guests = state.pkg.included_guests; $('#guests').value = state.guests;
      renderPackages(); renderSummary();
      state.month = ym(new Date());
      await loadMonth();
      // jump to next month if nothing is open this month
      if (!state.monthData.some((d) => d.available)) shiftMonth(1);
    } catch (e) {
      document.querySelector('.split').innerHTML = `<div class="notice error">${esc(e.message)}</div>`;
    }
  })();
})();
