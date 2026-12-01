(async function () {
  const { api, esc, fmtDate, fmtTime, qs, $, $$, busy } = BAM;
  const t = qs('t');
  let data, response = null;

  function setResponse(r) {
    response = r;
    $$('.big-choice button').forEach((b) => { const on = b.dataset.r === r; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
    $('#counts').hidden = r !== 'accepted';
  }

  function showDone(r) {
    const p = data.party;
    $('#done').hidden = false;
    $('#done').innerHTML = r === 'accepted'
      ? `<div class="card stack-sm" style="text-align:center"><p style="font-size:40px">🎉</p><h2>See you at the party!</h2><p class="muted">We've let ${esc(p.hostName || 'the host')} know. ${fmtDate(p.date)} at ${fmtTime(p.start)}, ${esc(p.storeName)}.</p>
         ${p.storeAddress ? `<p class="muted" style="font-size:14px">${esc(p.storeAddress)}</p>` : ''}<button class="btn ghost" id="change">Change my answer</button></div>`
      : `<div class="card stack-sm" style="text-align:center"><h2>Thanks for letting us know</h2><p class="muted">We've told ${esc(p.hostName || 'the host')} you can't make it.</p><button class="btn ghost" id="change">Change my answer</button></div>`;
    $('#form').hidden = true;
    $('#change').addEventListener('click', () => { $('#done').hidden = true; $('#form').hidden = false; });
  }

  try {
    data = await api('/public/rsvp/' + t);
  } catch (e) {
    $('#title').textContent = 'Invitation not found';
    $('#when').textContent = 'Please check the link in your message.';
    return;
  }
  const { guest, party, notices } = data;
  document.title = `${party.birthdayChild}'s Birthday Party`;
  $('#to').textContent = `${guest.childName} is invited to`;
  $('#title').textContent = `${party.birthdayChild}'s Birthday Party${party.age ? ` 🎂 ${party.age}` : ''}`;
  $('#when').textContent = `${fmtDate(party.date)} · ${fmtTime(party.start)} – ${fmtTime(party.end)}`;
  $('#where').textContent = `${party.storeName}${party.storeAddress ? ' · ' + party.storeAddress : ''}`;
  $('#q').textContent = `Can ${guest.childName} come?`;
  $('#deadline').textContent = party.rsvpDeadline ? `Please reply by ${fmtDate(party.rsvpDeadline)}.` : '';
  $('#rewardsText').textContent = notices.rewards;
  $('#marketingText').textContent = notices.marketing;
  $('#parentName').value = guest.parentName || '';
  $('#phone').value = guest.phone || '';
  $('#email').value = guest.email || '';
  if (guest.kidsCount) $('#kids').value = String(Math.min(4, guest.kidsCount));
  if (guest.status === 'accepted' || guest.status === 'declined') $('#adults').value = String(Math.min(3, guest.adultsCount));

  if (!party.open) {
    $('#done').hidden = false;
    $('#done').innerHTML = '<div class="notice warn">This party is no longer taking RSVPs. Please contact the host.</div>';
    return;
  }
  if (guest.status === 'accepted' || guest.status === 'declined') { setResponse(guest.status); showDone(guest.status); }
  else $('#form').hidden = false;

  $('.big-choice').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setResponse(b.dataset.r); });

  $('#form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#err'); err.hidden = true;
    const val = (id) => $('#' + id).value.trim();
    if (!response) { err.textContent = 'Please choose Yes or No.'; err.hidden = false; return; }
    if (!val('parentName')) { err.textContent = 'Please add your name.'; err.hidden = false; $('#parentName').focus(); return; }
    if (!val('phone') && !val('email')) { err.textContent = 'Please add a mobile number or email.'; err.hidden = false; return; }
    busy($('#submit'), true, 'Sending…');
    try {
      await api('/public/rsvp/' + t, { method: 'POST', body: {
        response, parentName: val('parentName'), phone: val('phone'), email: val('email'),
        kidsCount: Number($('#kids').value), adultsCount: Number($('#adults').value),
        rewardsOptIn: $('#rewards').checked, marketingOptIn: $('#marketing').checked,
      } });
      showDone(response);
    } catch (e2) { err.textContent = e2.message; err.hidden = false; }
    busy($('#submit'), false);
  });
})();
