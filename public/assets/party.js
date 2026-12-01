(function () {
  const { api, esc, money, fmtDate, fmtTime, qs, $, $$, toast, chip, initials, busy, ago } = BAM;
  const t = qs('b');
  if (!t) { location.href = '/'; return; }
  let party = null, guests = [], filter = 'all', pollTimer = null, lastLoaded = null;

  function rowHtml() {
    return `<div class="grid grid-3 guest-row" style="gap:8px;align-items:end">
      <div><label>Child's first name</label><input type="text" name="childName" maxlength="100" autocomplete="off"></div>
      <div><label>Parent's mobile</label><input type="tel" name="phone" placeholder="(555) 555-0123" autocomplete="off"></div>
      <div><label>Parent's email</label><input type="email" name="email" autocomplete="off"></div>
    </div>`;
  }
  function addRows(n) { for (let i = 0; i < n; i++) $('#rows').insertAdjacentHTML('beforeend', rowHtml()); }

  function renderBanner() {
    const b = $('#banner');
    if (party.status === 'confirmed') {
      if (!qs('paid')) b.innerHTML = '';
      else if (guests.length && party.paidCents >= party.totalCents) b.innerHTML = '<div class="notice ok"><b>Payment received.</b> Your party is paid in full.</div>';
      else b.innerHTML = '<div class="notice ok"><b>You\'re booked!</b> A confirmation is on its way. Next, invite your guests below.</div>';
    } else if (party.status === 'hold' || party.status === 'pending_payment') {
      b.innerHTML = `<div class="notice warn">We're waiting for payment confirmation. This usually takes a few seconds… <button class="btn sm" id="payAgain" style="margin-left:8px">Finish payment</button></div>`;
      $('#payAgain').addEventListener('click', async () => {
        try { const r = await api(`/public/party/${t}/pay`, { method: 'POST', body: {} }); location.href = r.url; } catch (e) { toast(e.message, 'error'); }
      });
    } else if (party.status === 'cancelled') b.innerHTML = '<div class="notice error">This party has been cancelled. Please contact the store with any questions.</div>';
    else if (party.status === 'expired') b.innerHTML = `<div class="notice error">This reservation expired before payment completed. <a href="/">Book again</a>.</div>`;
    else b.innerHTML = '';
  }

  function renderParty() {
    $('#ref').textContent = party.reference;
    $('#title').textContent = `${party.childName}'s Birthday${party.childAge ? ` · turning ${party.childAge}` : ''}`;
    $('#when').textContent = `${fmtDate(party.date)} · ${fmtTime(party.start)} – ${fmtTime(party.end)}`;
    $('#where').textContent = `${party.storeName}${party.storeAddress ? ' · ' + party.storeAddress : ''}`;
    $('#details').innerHTML = `
      <div class="list">
        <div class="item"><span class="muted">Package</span><b>${esc(party.packageName)}</b></div>
        <div class="item"><span class="muted">Kids planned</span><b>${party.expectedGuests}</b></div>
        <div class="item"><span class="muted">Payment</span><span>${chip(party.paymentStatus)} <b style="margin-left:6px">${money(party.paidCents)}</b> <span class="muted">of ${money(party.totalCents)}</span></span></div>
        ${party.status === 'confirmed' && party.totalCents > party.paidCents ? `<div class="item"><span class="muted">Balance due</span><span><b>${money(party.totalCents - party.paidCents)}</b> <button class="btn sm" id="payBalance" style="margin-left:8px">Pay balance now</button></span></div>` : ''}
        ${party.rsvpDeadline ? `<div class="item"><span class="muted">RSVP by</span><b>${fmtDate(party.rsvpDeadline)}</b></div>` : ''}
        ${party.storePhone ? `<div class="item"><span class="muted">Store phone</span><a href="tel:${esc(party.storePhone)}">${esc(party.storePhone)}</a></div>` : ''}
      </div>`;
    $$('#notify button').forEach((b) => b.classList.toggle('on', b.dataset.v === party.notifyChannel));
    if ($('#payBalance')) $('#payBalance').onclick = async (e) => {
      busy(e.currentTarget, true);
      try { const r = await api(`/public/party/${t}/pay`, { method: 'POST', body: {} }); location.href = r.url; }
      catch (er) { busy(e.currentTarget, false); toast(er.message, 'error'); }
    };
    const active = ['confirmed', 'hold', 'pending_payment'].includes(party.status);
    $('#addCard').hidden = !active;
    $('#addSubmit').textContent = party.status === 'confirmed' ? 'Add guests & send invitations' : 'Add guests (invitations go out once payment is confirmed)';
    renderBanner();
  }

  function renderCounts(c) {
    $('#cYes').textContent = c.accepted; $('#cNo').textContent = c.declined; $('#cWait').textContent = c.pending;
    $('#headcount').textContent = c.invited ? `${c.kidsComing} kid${c.kidsComing === 1 ? '' : 's'} and ${c.adultsComing} adult${c.adultsComing === 1 ? '' : 's'} coming · ${c.invited} invited` : 'No guests yet. Add them below.';
    $('#sendInvites').hidden = !(c.notSent > 0 && party.status === 'confirmed');
    $('#sendInvites').textContent = `Send ${c.notSent} invitation${c.notSent === 1 ? '' : 's'}`;
    $('#resend').hidden = !(party.status === 'confirmed' && guests.some((g) => g.status === 'invited'));
  }

  function renderGuests() {
    const list = guests.filter((g) => filter === 'all' || (filter === 'waiting' ? ['invited', 'not_sent'].includes(g.status) : g.status === filter));
    $('#guestList').innerHTML = list.length ? list.map((g) => `
      <div class="item">
        <div class="row" style="gap:10px;flex-wrap:nowrap;min-width:0">
          <span class="avatar">${esc(initials(g.child_name))}</span>
          <div style="min-width:0"><b>${esc(g.child_name)}</b>
            <div class="muted" style="font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(g.parent_name || g.phone || g.email || '')}${g.status === 'accepted' ? ` · ${g.kids_count} kid${g.kids_count === 1 ? '' : 's'}, ${g.adults_count} adult${g.adults_count === 1 ? '' : 's'}` : ''}${g.status === 'invited' && g.visited_at ? ' · opened invite' : ''}</div></div>
        </div>
        <div class="row" style="gap:6px;flex-wrap:nowrap">${chip(g.status)}${['not_sent', 'invited'].includes(g.status) && !g.responded_at ? `<button class="btn ghost sm" data-del="${g.id}" aria-label="Remove ${esc(g.child_name)}">✕</button>` : ''}</div>
      </div>`).join('') : `<div class="empty">${guests.length ? 'Nobody in this list yet.' : 'Your guest list is empty.'}</div>`;
  }

  async function load(initial) {
    try {
      const d = initial ? await api('/public/party/' + t) : await api(`/public/party/${t}/counts`);
      if (initial) party = d.party;
      else if (d.status !== party.status || d.paymentStatus !== party.paymentStatus) { const full = await api('/public/party/' + t); party = full.party; }
      guests = d.guests;
      lastLoaded = new Date();
      renderParty(); renderCounts(d.counts); renderGuests();
    } catch (e) {
      if (initial) document.querySelector('main').innerHTML = `<div class="notice error">${esc(e.message)}</div>`;
    }
  }

  // Live updates: poll (Hostinger shared hosting has no WebSockets). Faster while waiting for payment.
  function schedule() {
    clearTimeout(pollTimer);
    const waiting = party && ['hold', 'pending_payment'].includes(party.status);
    pollTimer = setTimeout(async () => { if (!document.hidden) await load(false); schedule(); }, waiting ? 3000 : 15000);
  }
  setInterval(() => { if (lastLoaded) $('#updated').textContent = 'Updated ' + ago(lastLoaded.toISOString()); }, 5000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(false); });

  $('#tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    filter = b.dataset.f; $$('#tabs button').forEach((x) => x.classList.toggle('on', x === b)); renderGuests();
  });
  $('#guestList').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-del]'); if (!b) return;
    await api(`/public/party/${t}/guests/${b.dataset.del}`, { method: 'DELETE', body: {} });
    load(false);
  });
  $('#addRow').addEventListener('click', () => addRows(1));

  // Paste a list (from a spreadsheet, notes app or contacts): "Name, phone and/or email" per line.
  function parseList(text) {
    return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
      const parts = line.split(/\t|,|;/).map((x) => x.trim()).filter(Boolean);
      const g = { childName: '', phone: '', email: '' };
      for (const p of parts) {
        if (!g.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p)) g.email = p;
        else if (!g.phone && (p.match(/\d/g) || []).length >= 10 && /^[\d\s()+.-]+$/.test(p)) g.phone = p;
        else if (!g.childName) g.childName = p;
      }
      return g;
    }).filter((g) => g.childName || g.phone || g.email);
  }
  $('#pasteToggle').addEventListener('click', () => { $('#pasteBox').hidden = !$('#pasteBox').hidden; if (!$('#pasteBox').hidden) $('#pasteText').focus(); });
  $('#pasteApply').addEventListener('click', () => {
    const list = parseList($('#pasteText').value);
    if (!list.length) { $('#pasteHint').textContent = 'Nothing to add yet.'; return; }
    // Fill empty rows first, then add rows as needed.
    const empty = $$('.guest-row').filter((r) => !$$('input', r).some((i) => i.value.trim()));
    list.forEach((g, i) => {
      let row = empty[i];
      if (!row) { addRows(1); row = $$('.guest-row').pop(); }
      row.querySelector('[name=childName]').value = g.childName;
      row.querySelector('[name=phone]').value = g.phone;
      row.querySelector('[name=email]').value = g.email;
    });
    const missing = list.filter((g) => !g.childName || (!g.phone && !g.email)).length;
    $('#pasteHint').textContent = `${list.length} guest${list.length === 1 ? '' : 's'} added below.${missing ? ` ${missing} need a name or contact - please check.` : ' Review, then send.'}`;
    $('#pasteText').value = '';
  });
  $('#addForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#addError'); err.hidden = true;
    const items = $$('.guest-row').map((r) => ({ childName: r.querySelector('[name=childName]').value.trim(), phone: r.querySelector('[name=phone]').value.trim(), email: r.querySelector('[name=email]').value.trim() }))
      .filter((g) => g.childName || g.phone || g.email);
    if (!items.length) { err.textContent = 'Add at least one guest.'; err.hidden = false; return; }
    const bad = items.find((g) => !g.childName || (!g.phone && !g.email));
    if (bad) { err.textContent = 'Each guest needs a first name and a mobile number or email.'; err.hidden = false; return; }
    busy($('#addSubmit'), true, 'Sending…');
    try {
      const r = await api(`/public/party/${t}/guests`, { method: 'POST', body: { guests: items, sendNow: true } });
      toast(r.sent ? `Invitations sent to ${r.sent} famil${r.sent === 1 ? 'y' : 'ies'}` : `${r.added} guest${r.added === 1 ? '' : 's'} added`);
      $('#rows').innerHTML = ''; addRows(3);
      await load(false);
    } catch (e2) { err.textContent = e2.message; err.hidden = false; }
    busy($('#addSubmit'), false);
  });
  $('#sendInvites').addEventListener('click', async (e) => {
    busy(e.currentTarget, true);
    try { const r = await api(`/public/party/${t}/invite`, { method: 'POST', body: {} }); toast(`Sending ${r.queued} invitation${r.queued === 1 ? '' : 's'}`); } catch (er) { toast(er.message, 'error'); }
    busy(e.currentTarget, false); setTimeout(() => load(false), 1500);
  });
  $('#resend').addEventListener('click', async (e) => {
    busy(e.currentTarget, true);
    try { const r = await api(`/public/party/${t}/invite`, { method: 'POST', body: { resend: true } }); toast(`Reminder sent to ${r.queued} famil${r.queued === 1 ? 'y' : 'ies'}`); } catch (er) { toast(er.message, 'error'); }
    busy(e.currentTarget, false);
  });
  $('#notify').addEventListener('click', async (e) => {
    const b = e.target.closest('button'); if (!b) return;
    try { await api(`/public/party/${t}`, { method: 'PATCH', body: { notifyChannel: b.dataset.v } }); party.notifyChannel = b.dataset.v; renderParty(); toast('Alert preference saved'); } catch (er) { toast(er.message, 'error'); }
  });

  addRows(3);
  load(true).then(schedule);
  if (location.hash === '#rsvps') setTimeout(() => $('#rsvps').scrollIntoView(), 300);
})();
