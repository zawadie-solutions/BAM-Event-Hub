(function () {
  const { api, qs, $, busy } = BAM;
  const t = qs('t');
  // Remove the token from the address bar / history once read.
  if (t) history.replaceState(null, '', location.pathname);
  const msg = (text) => { $('#msg').textContent = text; $('#msg').hidden = !text; };
  if (!t) msg('This reset link is incomplete. Please request a new one from the sign-in page.');

  $('#resetForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    msg('');
    const p1 = $('#pw1').value, p2 = $('#pw2').value;
    if (p1.length < 10) return msg('Password must be at least 10 characters.');
    if (p1 !== p2) return msg('The two passwords do not match.');
    busy($('#resetBtn'), true, 'Saving…');
    try {
      await api('/auth/reset', { method: 'POST', body: { token: t, password: p1 } });
      $('#resetForm').hidden = true; $('#done').hidden = false;
    } catch (er) { msg(er.message); busy($('#resetBtn'), false); }
  });
})();
