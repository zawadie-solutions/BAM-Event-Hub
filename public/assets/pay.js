// Stripe's embedded payment form. The charge is made on the booked store's own Stripe account.
(async function () {
  const { api, money, fmtDate, fmtTime, qs, $, esc } = BAM;
  const t = qs('b');
  const fail = (message) => {
    $('#error').textContent = message;
    $('#error').hidden = false;
  };
  try {
    const [{ party }, pay] = await Promise.all([
      api('/public/party/' + t),
      api(`/public/party/${t}/checkout-form`),
    ]);
    $('#title').textContent = `${party.packageName} · ${party.storeName}`;
    $('#lines').innerHTML = `${esc(party.childName)}'s party · ${fmtDate(party.date)} at ${fmtTime(party.start)}<br><b style="color:var(--text);font-size:22px">${money(pay.amountCents)}</b> ${pay.isBalance ? 'remaining balance' : 'due now'}`;
    $('#cancel').href = pay.isBalance ? `/party.html?b=${t}` : `/book.html?store=${pay.storeId}&package=${pay.packageId}&cancelled=1`;

    const stripe = Stripe(pay.publishableKey, { stripeAccount: pay.stripeAccount });
    const appearance = {
      theme: 'stripe',
      labels: 'auto',
      inputs: 'spaced',
      variables: {
        borderRadius: '4px',
        colorBackground: '#ffffff',
        colorDanger: '#df1b41',
        colorPrimary: '#0570de',
        colorSuccess: '#00c853',
        colorText: '#30313d',
        fontFamily: 'default',
        fontSizeBase: '16px',
        spacingUnit: '4px',
      },
    };
    const checkout = stripe.initCheckoutFormSdk({ clientSecret: Promise.resolve(pay.clientSecret), appearance });
    const form = checkout.createForm({ layout: 'expanded' });
    form.mount('#checkout-form');

    const loaded = await checkout.loadActions();
    if (loaded.type !== 'success') return fail('The payment form could not load. Please refresh the page.');
    form.on('confirm', async (event) => {
      $('#error').hidden = true;
      try {
        const result = await loaded.actions.confirm({ formConfirmEvent: event });
        if (result && result.type === 'error') fail(result.error.message);
      } catch (error) {
        console.error('Payment confirmation error:', error);
        fail('The payment did not go through. Please try again.');
      }
    });
  } catch (e) {
    fail(e.message || 'The payment form could not load. Please refresh the page.');
  }
})();
