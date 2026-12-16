// PDF report: parties, party fees, RSVPs, rewards opt-ins and in-store spending (OneShop)
// for a date range and a set of stores. Built with pdfkit (pure JavaScript, no browser needed).
const path = require('path');
const PDFDocument = require('pdfkit');
const config = require('../config');

const C = {
  navy: '#00395f', ink: '#222222', muted: '#5f6b7a', faint: '#9aa4b1', line: '#e3e8ef',
  band: '#f1fafe', blue: '#00a0dd', yellow: '#ffce02', green: '#1f8a4c',
};
const LOGO = path.join(__dirname, '..', '..', 'public', 'assets', 'logo.png');
const M = 42; // page margin

const money = (cents) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(Number(cents || 0) / 100);
const money2 = (cents) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(Number(cents || 0) / 100);
const longDate = (d) => new Date(String(d).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' });
const shortDate = (d) => new Date(String(d).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
const monthName = (m) => new Date(m + '-15T00:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' });
const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : '–');

/**
 * data: { scope, from, to, generatedBy, summary: { byStore, byMonth }, attribution: { mode, totals, parties, lastImport } }
 * Returns a Promise<Buffer>.
 */
function build(data) {
  const doc = new PDFDocument({ size: 'LETTER', margins: { top: M, bottom: M + 14, left: M, right: M }, bufferPages: true,
    info: { Title: `${config.brandName} report`, Author: config.brandName, Subject: `Parties report ${data.from} to ${data.to}` } });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
  const W = doc.page.width - 2 * M;

  const tot = data.summary.byStore.reduce((a, r) => {
    for (const k of ['parties', 'completed', 'cancelled', 'fees_cents', 'invited', 'responded', 'accepted', 'contacts', 'rewards_opt_ins']) a[k] = (a[k] || 0) + Number(r[k] || 0);
    return a;
  }, {});
  const at = data.attribution;

  // ---------------------------------------------------------------- header
  doc.rect(0, 0, doc.page.width, 6).fill(C.blue);
  doc.rect(0, 6, doc.page.width, 3).fill(C.yellow);
  try { doc.image(LOGO, M, 26, { height: 34 }); } catch (_) { /* logo is optional */ }
  doc.fillColor(C.muted).font('Helvetica').fontSize(9)
    .text(`Generated ${new Date().toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Chicago' })} CT`, M, 30, { width: W, align: 'right' })
    .text(`by ${data.generatedBy}`, M, 42, { width: W, align: 'right' });
  doc.moveTo(M, 74).lineTo(M + W, 74).lineWidth(1).strokeColor(C.line).stroke();

  doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(22).text('Parties & Revenue Report', M, 88);
  doc.fillColor(C.ink).font('Helvetica').fontSize(11)
    .text(`${data.scope}  ·  ${longDate(data.from)} to ${longDate(data.to)}`, M, doc.y + 4);
  doc.moveDown(1.2);

  // ---------------------------------------------------------------- summary tiles
  sectionTitle(doc, 'Summary');
  const tiles = [
    ['Parties booked', String(tot.parties || 0), `${tot.completed || 0} completed · ${tot.cancelled || 0} cancelled`],
    ['Party fees collected', money(tot.fees_cents), 'Paid to the stores'],
    ['RSVP response rate', pct(tot.responded, tot.invited), `${tot.accepted || 0} yes of ${tot.invited || 0} invited`],
    ['Rewards opt-ins', String(tot.rewards_opt_ins || 0), `${pct(tot.rewards_opt_ins, tot.contacts)} of ${tot.contacts || 0} families`],
    ['In-store spend, 90 days', money(at.totals.d90), 'After the party day, from OneShop'],
    ['In-store spend, total', money(at.totals.all), `${at.totals.matched_customers || 0} families found in OneShop`],
  ];
  const tw = (W - 2 * 10) / 3, th = 62;
  let ty = doc.y;
  tiles.forEach((t, i) => {
    const x = M + (i % 3) * (tw + 10);
    if (i && i % 3 === 0) ty += th + 10;
    const hi = i === 1 || i === 5;
    doc.roundedRect(x, ty, tw, th, 6).fill(hi ? C.navy : C.band);
    doc.fillColor(hi ? '#cfe0ee' : C.muted).font('Helvetica').fontSize(8.5).text(t[0].toUpperCase(), x + 12, ty + 10, { width: tw - 24, characterSpacing: 0.4 });
    doc.fillColor(hi ? '#ffffff' : C.navy).font('Helvetica-Bold').fontSize(18).text(t[1], x + 12, ty + 23, { width: tw - 24 });
    doc.fillColor(hi ? '#cfe0ee' : C.muted).font('Helvetica').fontSize(8).text(t[2], x + 12, ty + 45, { width: tw - 24, ellipsis: true, lineBreak: false });
  });
  doc.y = ty + th + 14;
  doc.x = M;

  if (at.mode !== 'live') {
    note(doc, W, at.mode === 'mock'
      ? 'In-store spending figures are SAMPLE DATA: OneShop is in test (mock) mode until BAM provides API access.'
      : 'OneShop is not connected yet, so in-store spending shows $0. Contacts and rewards opt-ins are collected and will sync once access is provided.');
  }

  // ---------------------------------------------------------------- by store
  sectionTitle(doc, 'Results by store');
  table(doc, W, [
    { h: 'Store', w: 3.2, v: (r) => r.name, bold: true },
    { h: 'Parties', w: 1, v: (r) => r.parties || 0, num: true },
    { h: 'Cancelled', w: 1.1, v: (r) => r.cancelled || 0, num: true },
    { h: 'Party fees', w: 1.4, v: (r) => money(r.fees_cents), num: true },
    { h: 'Invited', w: 1, v: (r) => r.invited || 0, num: true },
    { h: 'RSVP yes', w: 1.1, v: (r) => r.accepted || 0, num: true },
    { h: 'Opt-ins', w: 1, v: (r) => r.rewards_opt_ins || 0, num: true },
  ], data.summary.byStore, {
    total: { name: 'Total', parties: tot.parties || 0, cancelled: tot.cancelled || 0, fees_cents: tot.fees_cents || 0, invited: tot.invited || 0, accepted: tot.accepted || 0, rewards_opt_ins: tot.rewards_opt_ins || 0 },
    empty: 'No stores in this report.',
  });

  // ---------------------------------------------------------------- by month
  sectionTitle(doc, 'Parties per month');
  const maxM = Math.max(1, ...data.summary.byMonth.map((m) => Number(m.parties || 0)));
  table(doc, W, [
    { h: 'Month', w: 2, v: (r) => monthName(r.month), bold: true },
    { h: 'Parties', w: 1, v: (r) => r.parties || 0, num: true },
    { h: 'Cancelled', w: 1, v: (r) => r.cancelled || 0, num: true },
    { h: '', w: 4, bar: (r) => Number(r.parties || 0) / maxM },
  ], data.summary.byMonth, { empty: 'No parties in this period.' });

  // ---------------------------------------------------------------- party detail
  sectionTitle(doc, 'Party detail');
  doc.fillColor(C.muted).font('Helvetica').fontSize(8.5)
    .text('Families = parents whose details were collected (host and guests who replied). Spend columns are in-store purchases by those families after the party; party fees are not included, and each window includes the ones before it.', M, doc.y, { width: W });
  doc.moveDown(0.5);
  const multi = new Set(at.parties.map((p) => p.store_name)).size > 1;
  table(doc, W, [
    { h: 'Date', w: 1.35, v: (r) => shortDate(r.party_date) },
    { h: 'Party', w: 1.55, v: (r) => `${r.child_name}`, sub: (r) => r.reference, bold: true },
    ...(multi ? [{ h: 'Store', w: 1.6, v: (r) => String(r.store_name).replace(/^Bricks & Minifigs /, '') }] : []),
    { h: 'Fees', w: 1, v: (r) => money(r.paid_cents), num: true },
    { h: 'Families', w: 0.95, v: (r) => r.contacts_total, num: true },
    { h: 'Opt-ins', w: 0.85, v: (r) => r.rewards_opt_ins, num: true },
    { h: 'Party day', w: 1.3, v: (r) => money(r.party_day), num: true },
    { h: '30 days', w: 1, v: (r) => money(r.d30), num: true },
    { h: 'Total', w: 1, v: (r) => money(r.all), num: true, bold: true },
  ], at.parties, { empty: 'No parties in this period.' });

  // ---------------------------------------------------------------- footer on every page
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    // Writing below the bottom margin would make pdfkit start a new page, so lift the margin here.
    doc.page.margins.bottom = 0;
    const y = doc.page.height - M + 4;
    doc.moveTo(M, y - 6).lineTo(M + W, y - 6).lineWidth(0.5).strokeColor(C.line).stroke();
    doc.fillColor(C.faint).font('Helvetica').fontSize(8)
      .text(`${config.brandName} · Confidential: for BAM and store owners`, M, y, { width: W / 2, lineBreak: false })
      .text(`Page ${i + 1} of ${range.count}`, M + W / 2, y, { width: W / 2, align: 'right', lineBreak: false });
  }
  doc.end();
  return done;
}

function ensureSpace(doc, h) {
  if (doc.y + h > doc.page.height - doc.page.margins.bottom) { doc.addPage(); doc.y = M; }
}

function sectionTitle(doc, title) {
  ensureSpace(doc, 70);
  doc.moveDown(0.6);
  const y = doc.y;
  doc.rect(M, y + 2, 4, 14).fill(C.blue);
  doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(13).text(title, M + 12, y, { lineBreak: false });
  doc.y = y + 24; doc.x = M;
}

function note(doc, W, text) {
  ensureSpace(doc, 40);
  doc.font('Helvetica').fontSize(9);
  const h = doc.heightOfString(text, { width: W - 24 }) + 16;
  doc.roundedRect(M, doc.y, W, h, 5).fill('#fff6d6');
  doc.fillColor('#6b5200').text(text, M + 12, doc.y + 8, { width: W - 24 });
  doc.y += 10; doc.x = M;
}

// Simple paginating table: column widths are relative weights; header row repeats on new pages.
function table(doc, W, cols, rows, { total = null, empty = 'No data.' } = {}) {
  const sum = cols.reduce((a, c) => a + c.w, 0);
  const widths = cols.map((c) => (c.w / sum) * W);
  const pad = 6;
  const header = () => {
    ensureSpace(doc, 40);
    const y = doc.y;
    doc.rect(M, y, W, 20).fill(C.navy);
    let x = M;
    cols.forEach((c, i) => {
      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(8.5).text(c.h, x + pad, y + 6, { width: widths[i] - 2 * pad, height: 10, align: c.num ? 'right' : 'left', ellipsis: true });
      x += widths[i];
    });
    doc.y = y + 20;
  };
  header();
  if (!rows.length) {
    doc.fillColor(C.muted).font('Helvetica-Oblique').fontSize(9.5).text(empty, M + pad, doc.y + 8, { width: W });
    doc.y += 8; doc.x = M;
    return;
  }
  const drawRow = (r, idx, isTotal) => {
    const h = cols.some((c) => c.sub) ? 28 : 20;
    if (doc.y + h > doc.page.height - doc.page.margins.bottom) { doc.addPage(); doc.y = M; header(); }
    const y = doc.y;
    if (isTotal) doc.rect(M, y, W, h).fill('#e8eef5');
    else if (idx % 2) doc.rect(M, y, W, h).fill(C.band);
    let x = M;
    cols.forEach((c, i) => {
      const w = widths[i] - 2 * pad;
      if (c.bar) {
        if (!isTotal) {
          const f = Math.max(0, Math.min(1, c.bar(r)));
          doc.roundedRect(x + pad, y + 6, w, 8, 4).fill('#e3e8ef');
          if (f > 0) doc.roundedRect(x + pad, y + 6, Math.max(8, w * f), 8, 4).fill(C.blue);
        }
      } else {
        doc.fillColor(C.ink).font(isTotal || c.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9)
          .text(String(c.v(r) ?? ''), x + pad, y + 6, { width: w, height: 11, align: c.num ? 'right' : 'left', ellipsis: true });
        if (c.sub && !isTotal) doc.fillColor(C.faint).font('Helvetica').fontSize(7.5).text(String(c.sub(r) || ''), x + pad, y + 17, { width: w, height: 9, ellipsis: true });
      }
      x += widths[i];
    });
    doc.moveTo(M, y + h).lineTo(M + W, y + h).lineWidth(0.5).strokeColor(C.line).stroke();
    doc.y = y + h; doc.x = M;
  };
  rows.forEach((r, i) => drawRow(r, i, false));
  if (total) drawRow(total, 0, true);
  doc.moveDown(0.4);
}

module.exports = { build, money2 };
