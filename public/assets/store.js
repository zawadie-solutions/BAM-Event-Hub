// A store's own landing page: /s/<slug> (or /store.html?s=<slug>).
(async function () {
  const { api, esc, money, $, $$, fmtTime } = BAM;
  const slug = (location.pathname.match(/^\/s\/([a-z0-9-]+)\/?$/) || [])[1] || BAM.qs('s');
  if (!slug) { location.href = '/'; return; }
  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  try {
    const s = await api('/public/stores/by-slug/' + encodeURIComponent(slug));
    // Parents choose a package here; the booking page then only asks for the date, time and details.
    const bookPkg = (p) => `/book.html?store=${s.id}&package=${p.id}`;
    const book = s.packages.length === 1 ? bookPkg(s.packages[0]) : '#packages';
    document.title = `Birthday Parties at ${s.name} · Bricks & Minifigs`;
    $$('.bookLink').forEach((a) => { a.href = book; });
    $('#eyebrow').textContent = `🎂 Birthday parties at ${s.name}`;
    $('#headline').textContent = s.headline || `Birthday parties at ${s.name}`;
    $('#intro').textContent = s.intro || "A LEGO® building party at your local store. Pick a real open time, lock it in online, then invite friends by text or email and watch the RSVPs roll in.";
    $('#floatName').textContent = s.name;
    $('#floatAddr').textContent = s.address || '';
    $('#addr').textContent = s.address || '';
    $('#phone').innerHTML = s.phone ? `📞 <a href="tel:${esc(s.phone)}">${esc(s.phone)}</a>` : '';
    $('#email').innerHTML = s.email ? `✉️ <a href="mailto:${esc(s.email)}">${esc(s.email)}</a>` : '';
    if (s.address) $('#mapLink').href = 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(`${s.name} ${s.address}`);
    else $('#mapLink').hidden = true;
    $('#hours').innerHTML = s.hours.length
      ? DAYS.map((d, i) => { const h = s.hours.find((x) => x.weekday === i); return `<div class="item"><span>${d}</span>${h ? `<b>${fmtTime(h.open_time)} – ${fmtTime(h.close_time)}</b>` : '<span class="faint">No parties</span>'}</div>`; }).join('')
      : '<p class="muted">Call the store for party times.</p>';
    $('#pkgList').innerHTML = s.packages.map((p) => `
      <a class="store-card" href="${bookPkg(p)}">
        <div class="top"><div>
          <h3>${esc(p.name)}</h3>
          <p>${esc(p.description || '')}</p>
          <p style="margin-top:6px">Includes ${p.included_guests} kids${p.extra_guest_cents ? ` · ${money(p.extra_guest_cents)} per extra kid` : ''} · up to ${p.max_guests}</p>
        </div></div>
        <div class="row"><span class="pkg-price">${money(p.price_cents)}</span><span class="btn">Book this package →</span></div>
      </a>`).join('') || '<div class="card empty" style="grid-column:1/-1">Packages are coming soon. Call the store to plan a party.</div>';
    if (!s.onlineBooking) {
      const n = $('#closedNote');
      n.hidden = false;
      n.innerHTML = `<div class="notice warn"><b>Online booking at ${esc(s.name)} isn't open yet.</b> ${s.phone ? `Please call <a href="tel:${esc(s.phone)}">${esc(s.phone)}</a> to book a party.` : 'Please contact the store to book a party.'}</div>`;
    }
  } catch (e) {
    $('#page').innerHTML = `<div class="container" style="padding:40px 0"><div class="notice error">${e.status === 404 ? 'We couldn\'t find that store. <a href="/">See all stores</a>.' : esc(e.message)}</div></div>`;
  }
})();
