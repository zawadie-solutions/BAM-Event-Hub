(async function () {
  const { api, money, fmtDate, fmtTime, qs, $, esc, busy, toast } = BAM;
  const t = qs('b');
  const ref = qs('p');
  const [{ party }, pay] = await Promise.all([
    api('/public/party/' + t),
    api(`/public/party/${t}/mock-pay?p=${encodeURIComponent(ref || '')}`),
  ]);
  $('#title').textContent = `${party.packageName} · ${party.storeName}`;
  $('#lines').innerHTML = `${esc(party.childName)}'s party · ${fmtDate(party.date)} at ${fmtTime(party.start)}<br><b style="color:var(--text);font-size:22px">${money(pay.amountCents)}</b> ${pay.isBalance ? 'remaining balance' : 'due now'}`;
  $('#cancel').href = pay.isBalance ? `/party.html?b=${t}` : '/';
  $('#pay').disabled = pay.status !== 'pending';
  $('#pay').addEventListener('click', async () => {
    busy($('#pay'), true, 'Processing…');
    try {
      await api(`/public/party/${t}/mock-pay`, { method: 'POST', body: { ref } });
      location.href = `/party.html?b=${t}&paid=1`;
    } catch (e) { busy($('#pay'), false); toast(e.message, 'error'); }
  });
})();
