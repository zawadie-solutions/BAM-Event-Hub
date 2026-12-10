(function () {
  const { api, qs, $, busy } = BAM;
  const t = qs('t');
  // welcome=1: the link came from the "Set up your account" email, not a password reset.
  const welcome = qs('welcome') === '1';
  // Remove the token from the address bar / history once read.
  if (t) history.replaceState(null, '', location.pathname);
  const msg = (text) => { $('#msg').textContent = text; $('#msg').hidden = !text; };
  if (welcome) {
    document.title = 'Set Up Your Account · BAM Events Hub';
    $('#heading').textContent = 'Set up your account';
    $('#intro').textContent = 'Choose a password with at least 10 characters. You will use it with your email address to sign in.';
    $('#resetBtn').textContent = 'Save my password';
    $('#doneHeading').textContent = 'Your account is ready';
  }
  const expired = welcome
    ? 'This set-up link is invalid or has expired. Ask your BAM administrator to send a new one.'
    : 'This reset link is invalid or has expired. Please request a new one from the sign-in page.';
  if (!t) msg(welcome ? expired : 'This reset link is incomplete. Please request a new one from the sign-in page.');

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
    } catch (er) { msg(/invalid or has expired/.test(er.message) ? expired : er.message); busy($('#resetBtn'), false); }
  });
})();
