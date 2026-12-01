(async function () {
  const { api, money, fmtDate, fmtTime, qs, $, esc, busy, toast } = BAM;
  const t = qs('b');
  const { party } = await api('/public/party/' + t);
  $('#title').textContent = `${party.packageName} · ${party.storeName}`;
  $('#lines').innerHTML = `${esc(party.childName)}'s party · ${fmtDate(party.date)} at ${fmtTime(party.start)}<br><b style="color:var(--text);font-size:22px">${money(party.dueNowCents)}</b> due now`;
  $('#cancel').href = '/';
  $('#pay').disabled = false;
  $('#pay').addEventListener('click', async () => {
    busy($('#pay'), true, 'Processing…');
    try {
      await api(`/public/party/${t}/mock-pay`, { method: 'POST', body: {} });
      location.href = `/party.html?b=${t}&paid=1`;
    } catch (e) { busy($('#pay'), false); toast(e.message, 'error'); }
  });
})();
