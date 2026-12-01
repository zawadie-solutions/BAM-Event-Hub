(async function () {
  const { api, esc, $ } = BAM;
  const el = $('#stores');
  try {
    const stores = await api('/public/stores');
    el.innerHTML = stores.length ? stores.map((s) => `
      <a class="option" href="/book.html?store=${s.id}" style="text-decoration:none">
        <div class="row between">
          <div><h3>${esc(s.name)}</h3><p class="muted" style="font-size:14px">${esc(s.address || '')}</p></div>
          <span class="btn secondary sm">Choose →</span>
        </div>
      </a>`).join('') : '<div class="card empty">No stores are taking bookings right now.</div>';
  } catch (e) {
    el.innerHTML = `<div class="notice error">${esc(e.message)}</div>`;
  }
})();
