(function () {
  const { api, esc, money, fmtDate, fmtTime, qs, $, $$, toast, chip, initials, busy, ago } = BAM;
  const t = qs('b');
  if (!t) { location.href = '/'; return; }
  let party = null, guests = [], filter = 'all', pollTimer = null, lastLoaded = null;

  // "(555) 010-2201" or "ava@example.com" -> { phone } / { email }
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  function splitContact(v) {
    const s = String(v || '').trim();
    if (EMAIL_RE.test(s)) return { email: s, phone: '' };
    if ((s.match(/\d/g) || []).length >= 10 && /^[\d\s()+.-]+$/.test(s)) return { phone: s, email: '' };
    return null;
  }

  function renderBanner() {
    const b = $('#banner');
    if (party.status === 'confirmed') {
      if (!qs('paid')) b.innerHTML = '';
      else if (guests.length && party.paidCents >= party.totalCents) b.innerHTML = '<div class="notice ok"><b>Payment received.</b> Your party is paid in full.</div>';
      else b.innerHTML = '<div class="notice ok"><b>You\'re booked!</b> A confirmation is on its way. Next, share your RSVP link below with your guests.</div>';
    } else if (party.status === 'hold' || party.status === 'pending_payment') {
      b.innerHTML = `<div class="notice warn">We're waiting for payment confirmation. This usually takes a few seconds… <button class="btn sm" id="payAgain" style="margin-left:8px">Finish payment</button></div>`;
      $('#payAgain').addEventListener('click', async () => {
        try { const r = await api(`/public/party/${t}/pay`, { method: 'POST', body: {} }); location.href = r.url; } catch (e) { toast(e.message, 'error'); }
      });
    } else if (party.status === 'cancelled') b.innerHTML = '<div class="notice error">This party has been cancelled. Please contact the store with any questions.</div>';
    else if (party.status === 'expired') b.innerHTML = `<div class="notice error">This reservation expired before payment completed. <a href="/">Book again</a>.</div>`;
    else b.innerHTML = '';
  }

  function shareText() {
    return `You're invited to ${party.childName}'s birthday party at ${party.storeName} on ${fmtDate(party.date)} at ${fmtTime(party.start)}! Please RSVP here: ${party.shareLink}`;
  }

  // ---- ready-made invitation templates, filled in with this party's details
  const ordinal = (n) => { const v = n % 100; return n + (['th', 'st', 'nd', 'rd'][(v - 20) % 10] || ['th', 'st', 'nd', 'rd'][v] || 'th'); };
  const TEMPLATES = {
    sms: () => ({
      body: `🎉 You're invited! Join us for ${party.childName}'s ${party.childAge ? ordinal(party.childAge) + ' ' : ''}birthday LEGO® building party at ${party.storeName} on ${fmtDate(party.date)} at ${fmtTime(party.start)}.${party.rsvpDeadline ? ` Please RSVP by ${fmtDate(party.rsvpDeadline, { month: 'short', day: 'numeric' })}` : ' Please RSVP'} here: ${party.shareLink}${party.organizerName ? ` - ${party.organizerName.split(' ')[0]}` : ''}`,
    }),
    email: () => ({
      subject: `You're invited to ${party.childName}'s birthday party! 🎈`,
      body: [
        'Hi there!',
        '',
        `${party.childName} is ${party.childAge ? `turning ${party.childAge}` : 'having a birthday'} and we'd love for your family to celebrate with us at a LEGO® building party!`,
        '',
        `📅 When: ${fmtDate(party.date)}, ${fmtTime(party.start)} – ${fmtTime(party.end)}`,
        `📍 Where: ${party.storeName}${party.storeAddress ? `, ${party.storeAddress}` : ''}`,
        '',
        `Please let us know if you can make it${party.rsvpDeadline ? ` by ${fmtDate(party.rsvpDeadline)}` : ''}. It only takes a moment: open the link, add your child's name and tap yes or no.`,
        '',
        `RSVP here: ${party.shareLink}`,
        '',
        'We hope to see you there!',
        party.organizerName || '',
      ].join('\n').trim(),
    }),
  };
  let tpl = null; // 'sms' | 'email' | null
  function showTemplate(kind, { reset = false } = {}) {
    tpl = kind;
    $$('#tplPick button').forEach((b) => b.classList.toggle('on', b.dataset.tpl === kind));
    $('#tplBox').hidden = !kind;
    if (!kind) return;
    const t = TEMPLATES[kind]();
    $('#tplSubjectRow').hidden = kind !== 'email';
    $('#tplBodyLbl').textContent = kind === 'email' ? 'Email message' : 'Text message';
    if (reset || $('#tplBody').dataset.kind !== kind) { $('#tplBody').value = t.body; $('#tplSubject').value = t.subject || ''; $('#tplBody').dataset.kind = kind; }
    $('#tplBody').rows = kind === 'email' ? 13 : 5;
    $('#tplSend').textContent = kind === 'email' ? 'Open in my email app' : 'Open in Messages';
    updateTemplateLink();
  }
  function updateTemplateLink() {
    if (!tpl) return;
    const body = $('#tplBody').value;
    $('#tplSend').href = tpl === 'email'
      ? `mailto:?subject=${encodeURIComponent($('#tplSubject').value)}&body=${encodeURIComponent(body)}`
      : `sms:?&body=${encodeURIComponent(body)}`;
    $('#tplHint').textContent = tpl === 'sms'
      ? `${body.length} characters${body.length > 160 ? ' (may arrive as more than one text)' : ''}. Choose who gets it in your messaging app.`
      : "Add your guests' email addresses in your email app. Tip: put them in BCC to keep addresses private.";
  }

  function renderShare() {
    const ready = party.status === 'confirmed' && party.shareLink;
    $('#shareWait').hidden = ready || !['hold', 'pending_payment'].includes(party.status);
    $('#shareUrl').value = party.shareLink || '';
    $$('#addCard .share-box button, #addCard .share-row a, #addCard .share-row button, #tplPick button').forEach((el) => { el.classList.toggle('disabled', !ready); el.setAttribute('aria-disabled', String(!ready)); });
    if (!ready) { showTemplate(null); return; }
    $('#shareWa').href = `https://wa.me/?text=${encodeURIComponent(shareText())}`;
    $('#nativeShare').hidden = !navigator.share;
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
        ${['confirmed', 'completed'].includes(party.status) && ['unpaid', 'deposit_paid'].includes(party.paymentStatus) && party.totalCents > party.paidCents ? `<div class="item"><span class="muted">Balance due</span><span><b>${money(party.totalCents - party.paidCents)}</b> <button class="btn sm" id="payBalance" style="margin-left:8px">Pay online now</button></span></div>` : ''}
        ${party.rsvpDeadline ? `<div class="item"><span class="muted">RSVP by</span><b>${fmtDate(party.rsvpDeadline)}</b></div>` : ''}
        ${party.storePhone ? `<div class="item"><span class="muted">Store phone</span><a href="tel:${esc(party.storePhone)}">${esc(party.storePhone)}</a></div>` : ''}
      </div>`;
    $$('#notify button').forEach((b) => b.classList.toggle('on', b.dataset.v === party.notifyChannel));
    if ($('#payBalance')) $('#payBalance').onclick = async (e) => {
      const btn = e.currentTarget; busy(btn, true);
      try { const r = await api(`/public/party/${t}/pay`, { method: 'POST', body: {} }); location.href = r.url; }
      catch (er) { busy(btn, false); toast(er.message, 'error'); }
    };
    const active = ['confirmed', 'hold', 'pending_payment'].includes(party.status);
    $('#addCard').hidden = !active;
    $('#addSubmit').textContent = party.status === 'confirmed' ? 'Send invite' : 'Add guest';
    renderShare();
    renderBanner();
  }

  function renderCounts(c) {
    $('#cYes').textContent = c.accepted; $('#cNo').textContent = c.declined; $('#cWait').textContent = c.pending;
    $('#headcount').textContent = c.invited ? `${c.kidsComing} kid${c.kidsComing === 1 ? '' : 's'} and ${c.adultsComing} adult${c.adultsComing === 1 ? '' : 's'} coming · ${c.invited} on your list` : 'Nobody yet. Share your RSVP link above and replies will appear here.';
    $('#sendInvites').hidden = !(c.notSent > 0 && party.status === 'confirmed');
    $('#sendInvites').textContent = `Send ${c.notSent} invitation${c.notSent === 1 ? '' : 's'}`;
    $('#resend').hidden = !(party.status === 'confirmed' && guests.some((g) => g.status === 'invited' && !g.via_link));
  }

  function renderGuests() {
    const list = guests.filter((g) => filter === 'all' || (filter === 'waiting' ? ['invited', 'not_sent'].includes(g.status) : g.status === filter));
    $('#guestList').innerHTML = list.length ? list.map((g) => `
      <div class="item">
        <div class="row" style="gap:10px;flex-wrap:nowrap;min-width:0">
          <span class="avatar">${esc(initials(g.child_name))}</span>
          <div style="min-width:0"><b>${esc(g.child_name)}</b>${g.via_link ? ' <span class="via-link">via RSVP link</span>' : ''}
            <div class="muted" style="font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(g.parent_name || g.phone || g.email || '')}${g.status === 'accepted' ? ` · ${g.kids_count} kid${g.kids_count === 1 ? '' : 's'}, ${g.adults_count} adult${g.adults_count === 1 ? '' : 's'}` : ''}${g.status === 'invited' && g.visited_at && !g.via_link ? ' · opened invite' : ''}</div></div>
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

  // ---- share the party RSVP link
  const shareReady = () => party && party.status === 'confirmed' && party.shareLink;
  $('#copyShare').addEventListener('click', async () => {
    if (!shareReady()) return;
    try { await navigator.clipboard.writeText(party.shareLink); toast('Link copied. Paste it into your group chat, a text or an email.'); }
    catch (_) { $('#shareUrl').select(); toast('Press Ctrl+C (or ⌘C) to copy'); }
  });
  $('#shareUrl').addEventListener('focus', (e) => e.target.select());
  $('#nativeShare').addEventListener('click', async () => {
    if (!shareReady()) return;
    try { await navigator.share({ title: `${party.childName}'s birthday party`, text: shareText().replace(party.shareLink, '').trim(), url: party.shareLink }); } catch (_) { /* cancelled */ }
  });
  $$('#addCard .share-row a').forEach((a) => a.addEventListener('click', (e) => { if (!shareReady()) e.preventDefault(); }));
  $('#tplPick').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tpl]'); if (!b || !shareReady()) return;
    showTemplate(tpl === b.dataset.tpl ? null : b.dataset.tpl);
  });
  $('#tplBody').addEventListener('input', updateTemplateLink);
  $('#tplSubject').addEventListener('input', updateTemplateLink);
  $('#tplReset').addEventListener('click', () => showTemplate(tpl, { reset: true }));
  $('#tplCopy').addEventListener('click', async () => {
    const text = tpl === 'email' ? `${$('#tplSubject').value}\n\n${$('#tplBody').value}` : $('#tplBody').value;
    try { await navigator.clipboard.writeText(text); toast('Message copied. Paste it into a text, chat or email.'); }
    catch (_) { $('#tplBody').select(); toast('Press Ctrl+C (or ⌘C) to copy'); }
  });

  // ---- guest list
  $('#tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    filter = b.dataset.f; $$('#tabs button').forEach((x) => x.classList.toggle('on', x === b)); renderGuests();
  });
  $('#guestList').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-del]'); if (!b) return;
    await api(`/public/party/${t}/guests/${b.dataset.del}`, { method: 'DELETE', body: {} });
    load(false);
  });

  // Families with only a mobile number can't be invited until texting is set up: say so plainly.
  function inviteToast(r, doneText) {
    if (r.noText) toast(`${r.sent || r.queued ? doneText + '. ' : ''}${r.noText} famil${r.noText === 1 ? 'y has' : 'ies have'} only a mobile number and texting isn't available yet. Send them your RSVP link instead.`, 'error');
    else toast(doneText);
  }

  async function addGuests(items) {
    const r = await api(`/public/party/${t}/guests`, { method: 'POST', body: { guests: items, sendNow: party.status === 'confirmed' } });
    inviteToast(r, r.sent ? `Sending invitations to ${r.sent} famil${r.sent === 1 ? 'y' : 'ies'}` : `${r.added} guest${r.added === 1 ? '' : 's'} added`);
    await load(false);
    return r;
  }

  // ---- one family at a time
  $('#addForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target, err = $('#addError'); err.hidden = true;
    const childName = f.childName.value.trim();
    const parentName = f.parentName.value.trim();
    const contact = splitContact(f.contact.value);
    if (!childName) { err.textContent = "Add the child's first name."; err.hidden = false; f.childName.focus(); return; }
    if (!contact) { err.textContent = "Add the parent's mobile number (10 digits) or email."; err.hidden = false; f.contact.focus(); return; }
    busy($('#addSubmit'), true, 'Sending…');
    try { await addGuests([{ childName, parentName, ...contact }]); f.reset(); f.childName.focus(); }
    catch (e2) { err.textContent = e2.message; err.hidden = false; }
    busy($('#addSubmit'), false);
  });

  // ---- paste a list (from a spreadsheet, notes app or contacts): "Name, phone and/or email" per line
  function parseList(text) {
    return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
      const parts = line.split(/\t|,|;/).map((x) => x.trim()).filter(Boolean);
      const g = { childName: '', phone: '', email: '' };
      for (const p of parts) {
        const c = splitContact(p);
        if (c && c.email && !g.email) g.email = c.email;
        else if (c && c.phone && !g.phone) g.phone = c.phone;
        else if (!g.childName) g.childName = p;
      }
      return g;
    }).filter((g) => g.childName || g.phone || g.email);
  }
  $('#pasteToggle').addEventListener('click', () => { $('#pasteBox').hidden = !$('#pasteBox').hidden; if (!$('#pasteBox').hidden) $('#pasteText').focus(); });
  $('#pasteApply').addEventListener('click', async (e) => {
    const list = parseList($('#pasteText').value);
    if (!list.length) { $('#pasteHint').textContent = 'Nothing to add yet.'; return; }
    const bad = list.filter((g) => !g.childName || (!g.phone && !g.email));
    if (bad.length) { $('#pasteHint').textContent = `${bad.length} line${bad.length === 1 ? ' needs' : 's need'} a name and a mobile or email: ${bad.map((g) => g.childName || g.phone || g.email).join(', ')}`; return; }
    const btn = e.currentTarget; busy(btn, true, 'Sending…');
    try { await addGuests(list); $('#pasteText').value = ''; $('#pasteHint').textContent = ''; $('#pasteBox').hidden = true; }
    catch (er) { $('#pasteHint').textContent = er.message; }
    busy(btn, false);
  });

  $('#sendInvites').addEventListener('click', async (e) => {
    const btn = e.currentTarget; busy(btn, true);
    try { const r = await api(`/public/party/${t}/invite`, { method: 'POST', body: {} }); inviteToast(r, `Sending ${r.queued} invitation${r.queued === 1 ? '' : 's'}`); } catch (er) { toast(er.message, 'error'); }
    busy(btn, false); setTimeout(() => load(false), 1500);
  });
  $('#resend').addEventListener('click', async (e) => {
    const btn = e.currentTarget; busy(btn, true);
    try { const r = await api(`/public/party/${t}/invite`, { method: 'POST', body: { resend: true } }); inviteToast(r, `Sending a reminder to ${r.queued} famil${r.queued === 1 ? 'y' : 'ies'}`); } catch (er) { toast(er.message, 'error'); }
    busy(btn, false);
  });
  $('#notify').addEventListener('click', async (e) => {
    const b = e.target.closest('button'); if (!b) return;
    try { await api(`/public/party/${t}`, { method: 'PATCH', body: { notifyChannel: b.dataset.v } }); party.notifyChannel = b.dataset.v; renderParty(); toast('Alert preference saved'); } catch (er) { toast(er.message, 'error'); }
  });

  load(true).then(schedule);
  if (location.hash === '#rsvps') setTimeout(() => $('#rsvps').scrollIntoView(), 300);
})();
