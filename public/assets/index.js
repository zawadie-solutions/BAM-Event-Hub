(async function () {
  const { api, esc, $ } = BAM;
  const el = $('#storeList');
  const pin = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 22s7-6.2 7-12a7 7 0 1 0-14 0c0 5.8 7 12 7 12Z" fill="#e61c3d"/><circle cx="12" cy="10" r="2.6" fill="#fff"/></svg>';
  try {
    const stores = await api('/public/stores');
    el.innerHTML = stores.length ? stores.map((s) => `
      <a class="store-card" href="/s/${encodeURIComponent(s.slug)}">
        <div class="top">
          <span class="pin">${pin}</span>
          <div><h3>${esc(s.name)}</h3><p>${esc(s.address || '')}</p>${s.phone ? `<p>${esc(s.phone)}</p>` : ''}</div>
        </div>
        <span class="btn block">Visit store page →</span>
      </a>`).join('') : '<div class="card empty" style="grid-column:1/-1">No stores are taking bookings right now. Please check back soon.</div>';
  } catch (e) {
    el.innerHTML = `<div class="notice error" style="grid-column:1/-1">${esc(e.message)}</div>`;
  }
})();
