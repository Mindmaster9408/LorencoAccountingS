/**
 * Insights report pack → PDF (Phase 2, 2026-12-01)
 *
 * Renders ONLY the frozen snapshot + the accountant's text of a published (or
 * withdrawn) pack — never live figures — so the PDF always matches what the
 * owner sees on screen. Standard Helvetica (WinAnsi): no ▲/▼ glyphs, use +/−.
 */

const PDFDocument = require('pdfkit');

const ACCENT = '#4f46e5';
const TEXT = '#111827';
const MUTED = '#6b7280';
const LINE = '#e5e7eb';
const RED = '#b91c1c';

const SECTION_TITLES = {
  finance: 'Financial performance (Ledger Leo)',
  sales: 'Till sales (Checkout Charlie)',
  people: 'People & payroll (Paytime + HR)',
  fleet: 'Fleet & equipment (Assets)',
};

function money(v) {
  if (v == null || isNaN(v)) return '—';
  const n = Math.round(Number(v));
  const s = Math.abs(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return (n < 0 ? '-R ' : 'R ') + s;
}
function num(v) { return v == null ? '—' : Number(v).toLocaleString('en-ZA'); }
function pct(v) { return v == null ? '—' : (v > 0 ? '+' : v < 0 ? '-' : '') + Math.abs(v).toFixed(1) + '%'; }
function pts(v) { return v == null ? '—' : (v > 0 ? '+' : v < 0 ? '-' : '') + Math.abs(v).toFixed(1) + ' pts'; }
function kpiValue(v, unit) {
  if (v == null || isNaN(v)) return '—';
  const n = Number(v);
  switch (unit) {
    case 'pct': return n.toFixed(1) + '%';
    case 'days': return Math.round(n) + ' days';
    case 'months': return n.toFixed(1) + ' months';
    case 'ratio': return n.toFixed(2);
    case 'times': return n.toFixed(1) + 'x';
    case 'money': return money(n);
    default: return n.toLocaleString('en-ZA');
  }
}
function niceDate(s) {
  if (!s) return '';
  const d = new Date(String(s).length <= 10 ? s + 'T00:00:00' : s);
  return d.toLocaleDateString('en-ZA', { day: 'numeric', month: 'long', year: 'numeric' });
}
function monthLabel(key) {
  const [y, m] = String(key).split('-');
  return new Date(+y, +m - 1, 1).toLocaleDateString('en-ZA', { month: 'short', year: 'numeric' });
}

/**
 * Shared writing helpers for the pack PDFs (company and group packs).
 * table(rows, headers, widths?) — widths as fractions of the page width.
 */
function createWriter(doc, L, W, ensure) {
  const heading = t => {
    ensure(60);
    doc.font('Helvetica-Bold').fontSize(13).fillColor(ACCENT).text(t, L, doc.y, { width: W });
    doc.moveDown(0.4);
  };
  const paragraph = t => {
    if (!t) return;
    doc.font('Helvetica').fontSize(10).fillColor(TEXT).text(t, L, doc.y, { width: W, lineGap: 2 });
    doc.moveDown(0.6);
  };
  const table = (rows, headers, fractions) => {
    const cols = headers.length;
    const widths = fractions ? fractions.map(x => W * x) : (cols === 3 ? [W * 0.5, W * 0.25, W * 0.25] : Array(cols).fill(W / cols));
    const rowH = 18;
    const drawRow = (cells, bold, fill) => {
      ensure(rowH);
      const y = doc.y;
      if (fill) doc.rect(L, y, W, rowH).fill(fill);
      let x = L;
      cells.forEach((c, i) => {
        doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9).fillColor(bold ? MUTED : TEXT)
          .text(String(c == null ? '' : c), x + 4, y + 5, { width: widths[i] - 8, align: i === 0 ? 'left' : 'right', lineBreak: false, ellipsis: true });
        x += widths[i];
      });
      doc.y = y + rowH;
      doc.moveTo(L, doc.y).lineTo(L + W, doc.y).strokeColor(LINE).stroke();
    };
    drawRow(headers, true, '#f9fafb');
    rows.forEach(r => (r && r.__strong ? drawRow(r.cells, true, '#f3f4f6') : drawRow(r, false)));
    doc.moveDown(0.8);
  };
  const subheading = t => {
    ensure(40);
    doc.font('Helvetica-Bold').fontSize(10).fillColor(TEXT).text(t, L, doc.y, { width: W });
    doc.moveDown(0.3);
  };
  return { heading, paragraph, table, subheading };
}

/**
 * Phase 5: frozen forecast (13-week cash + 3-way year) — shared by company and group packs.
 * w = createWriter(); fc = snapshot.forecast
 */
function writeForecast(w, fc, note) {
  if (!fc || !fc.available) return;
  const c = fc.cash13;
  if (c && c.available) {
    w.heading(`13-week cash forecast (from ${niceDate(c.asOf)}, ${(c.scenario && c.scenario.label) || 'Base'})`);
    w.paragraph(note);
    const rows = c.weeks.map(x => [`Week of ${niceDate(x.start)}`, money(x.totalIn), money(x.totalOut), money(x.closing)]);
    rows.unshift({ __strong: true, cells: ['Cash in the bank now', '', '', money(c.openingCash)] });
    w.table(rows, ['', 'Money in', 'Money out', 'Closing cash'], [0.4, 0.2, 0.2, 0.2]);
    const pts = [`Lowest point: ${money(c.lowest.closing)} in the week of ${niceDate(c.lowest.start)}.`];
    if (c.minCash != null) pts.push(c.belowMin.length ? `Below the minimum of ${money(c.minCash)} in ${c.belowMin.length} of the 13 weeks.` : `Stays above the minimum of ${money(c.minCash)}.`);
    w.paragraph(pts.concat(c.notes || []).join(' '));
  }
  const t = fc.threeWay;
  if (t && t.available) {
    w.heading(`12-month forecast — profit, cash and balance sheet (${(t.scenario && t.scenario.label) || 'Base'})`);
    const rows = t.months.map(m => [m.label, money(m.pl.operatingIncome), money(m.pl.netProfit), money(m.cashFlow.closingCash), m.basisLabel]);
    rows.push({ __strong: true, cells: ['Year', money(t.year.revenue), money(t.year.netProfit), money(t.year.closingCash), ''] });
    w.table(rows, ['Month', 'Revenue', 'Net profit', 'Closing cash', 'Based on'], [0.16, 0.2, 0.2, 0.2, 0.24]);
    const last = t.months[t.months.length - 1];
    if (last) w.paragraph(`Balance sheet at the end of ${last.label}: assets ${money(last.totals.assets)}, liabilities ${money(last.totals.liabilities)}, equity ${money(last.totals.equity)}. Debtor days ${t.ratios.debtorDays == null ? '—' : t.ratios.debtorDays}, creditor days ${t.ratios.creditorDays == null ? '—' : t.ratios.creditorDays}. ${(t.notes || []).join(' ')}`);
  }
}

function writeFooter(doc, L, W, text) {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const savedBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0; // writing in the margin must not start a new page
    const y = doc.page.height - savedBottom + 10;
    doc.font('Helvetica').fontSize(7.5).fillColor(MUTED)
      .text(text, L, y, { width: W - 60, lineBreak: false })
      .text(`Page ${i - range.start + 1} of ${range.count}`, L + W - 60, y, { width: 60, align: 'right', lineBreak: false });
    doc.page.margins.bottom = savedBottom;
  }
}

function renderPackPdf({ pack, companyName }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48, bufferPages: true, info: { Title: pack.title, Author: 'Lorenco Ecosystem — Insights' } });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const L = doc.page.margins.left;
    const W = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const bottom = () => doc.page.height - doc.page.margins.bottom - 20;
    const ensure = h => { if (doc.y + h > bottom()) doc.addPage(); };

    const snap = pack.snapshot || {};
    const notes = pack.section_notes || {};

    // ── Header ──
    doc.font('Helvetica-Bold').fontSize(9).fillColor(MUTED).text(String(companyName || '').toUpperCase(), L, doc.y, { width: W });
    doc.moveDown(0.3);
    doc.font('Helvetica-Bold').fontSize(20).fillColor(TEXT).text(pack.title, { width: W });
    doc.moveDown(0.2);
    doc.font('Helvetica').fontSize(10).fillColor(MUTED)
      .text(`Period: ${niceDate(pack.period_from)} – ${niceDate(pack.period_to)}` +
        (snap.comparison ? `   ·   compared with ${niceDate(snap.comparison.from)} – ${niceDate(snap.comparison.to)}` : ''), { width: W });
    doc.text(`Published by ${pack.published_by_name || '—'} on ${niceDate(pack.published_at)}. Figures as at publishing.`, { width: W });
    doc.moveDown(0.6);

    if (pack.status === 'withdrawn') {
      const y = doc.y;
      doc.rect(L, y, W, 38).fill('#fef2f2');
      doc.font('Helvetica-Bold').fontSize(10).fillColor(RED).text(`WITHDRAWN on ${niceDate(pack.withdrawn_at)}`, L + 10, y + 7, { width: W - 20 });
      doc.font('Helvetica').fontSize(9).fillColor(RED).text(`Reason: ${pack.withdraw_reason || ''}`, L + 10, y + 21, { width: W - 20, height: 14, ellipsis: true });
      doc.y = y + 48;
    }

    doc.moveTo(L, doc.y).lineTo(L + W, doc.y).strokeColor(LINE).stroke();
    doc.moveDown(0.8);

    const { heading, paragraph, table, subheading } = createWriter(doc, L, W, ensure);

    if (pack.summary) {
      heading('Summary');
      paragraph(pack.summary);
    }

    // ── Phase 5: what changed (rules facts, or the checked local-AI rewrite) ──
    const cm = snap.commentary;
    if (cm && cm.available) {
      heading('What changed');
      paragraph(cm.rewrite ? cm.rewrite.text : cm.facts.map(x => x.text).join(' '));
    }

    // ── Finance ──
    const f = snap.finance;
    if (f && f.available) {
      heading(SECTION_TITLES.finance);
      paragraph(notes.finance);
      const k = f.kpis;
      table([
        ['Revenue (excl. VAT)', money(k.revenue.value), pct(k.revenue.changePct)],
        ['Gross profit', money(k.grossProfit.value), pct(k.grossProfit.changePct)],
        ['Gross margin', k.grossMarginPct.value == null ? '—' : k.grossMarginPct.value.toFixed(1) + '%', pts(k.grossMarginPct.changePts)],
        ['Net profit', money(k.netProfit.value), pct(k.netProfit.changePct)],
        ['Cash in bank (period end)', money(k.cash.value), pct(k.cash.changePct)],
        ['Debtors — owed to you', money(k.debtors.value), pct(k.debtors.changePct)],
        ['Creditors — you owe', money(k.creditors.value), pct(k.creditors.changePct)],
      ], ['Measure', 'Value', 'Change']);
      // Phase 3: whole-company budget vs actual, frozen with the pack
      const bv = f.budget;
      if (bv) {
        subheading('Budget vs actual');
        const varCell = v => `${v.variance >= 0 ? '+' : '-'}${money(Math.abs(v.variance)).replace('-', '')}${v.variancePct == null ? '' : ' (' + pct(v.variancePct) + ')'}`;
        table([
          ['Revenue', money(bv.revenue.budget), money(bv.revenue.actual), varCell(bv.revenue)],
          ['Gross profit', money(bv.grossProfit.budget), money(bv.grossProfit.actual), varCell(bv.grossProfit)],
          ['Operating expenses', money(bv.operatingExpenses.budget), money(bv.operatingExpenses.actual), varCell(bv.operatingExpenses)],
          ['Net profit', money(bv.netProfit.budget), money(bv.netProfit.actual), varCell(bv.netProfit)],
        ], ['Measure', 'Budget', 'Actual', 'Actual vs budget']);
        const notesB = [];
        if (bv.prorated) notesB.push('Part-months are pro-rated by calendar days.');
        if (bv.coverage < 1) notesB.push(`The budget covers ${Math.round(bv.coverage * 100)}% of this period.`);
        if (notesB.length) {
          doc.font('Helvetica').fontSize(8).fillColor(MUTED).text(notesB.join(' '), L, doc.y, { width: W });
          doc.moveDown(0.8);
        }
      }
      const ds = (f.trend && f.trend.datasets) || [];
      const find = label => (ds.find(d => d.label === label) || { data: [] }).data;
      const rev = find('Revenue'), np = find('Net Profit');
      if (f.trend && f.trend.months && f.trend.months.length) {
        subheading('Last 12 months');
        table(f.trend.months.map((m, i) => [monthLabel(m), money(rev[i]), money(np[i])]), ['Month', 'Revenue', 'Net profit']);
      }
    }

    // ── Sales ──
    const s = snap.sales;
    if (s && s.available) {
      heading(SECTION_TITLES.sales);
      paragraph(notes.sales);
      const k = s.kpis;
      table([
        ['Till sales (incl. VAT)', money(k.sales.value), pct(k.sales.changePct)],
        ['Orders', num(k.orders.value), pct(k.orders.changePct)],
        ['Average order value', money(k.avgOrderValue.value), pct(k.avgOrderValue.changePct)],
        ['Returns / refunds', money(s.returns && s.returns.amount), `${num(s.returns && s.returns.count)} refunds`],
      ], ['Measure', 'Value', 'Change']);
      if (s.topProducts && s.topProducts.length) {
        subheading('Top products');
        table(s.topProducts.slice(0, 10).map(p => [p.productName, num(p.quantity), money(p.revenue)]), ['Product', 'Qty', 'Sales']);
      }
      if (s.byStore && s.byStore.length) {
        subheading('Sales by store / till');
        table(s.byStore.slice(0, 15).map(x => [x.label, '', money(x.amount)]), ['Store / till', '', 'Sales']);
      }
    }

    // ── People ──
    const p = snap.people;
    if (p && p.available) {
      heading(SECTION_TITLES.people);
      paragraph(notes.people);
      const rows = [['Employees (active)', num(p.headcount), `${num(p.starters && p.starters.value)} joined · ${num(p.leavers && p.leavers.value)} left`]];
      if (p.payroll) {
        const py = p.payroll;
        rows.push(['Payroll cost to company', money(py.costToCompany.value), pct(py.costToCompany.changePct)]);
        rows.push(['Gross pay', money(py.gross.value), pct(py.gross.changePct)]);
        rows.push(['Net pay', money(py.net.value), pct(py.net.changePct)]);
        rows.push(['PAYE', money(py.paye.value), pct(py.paye.changePct)]);
      }
      if (p.hr) rows.push(['HR items expired', num(p.hr.counts.expired), `${num(p.hr.counts.due)} due within 14 days`]);
      table(rows, ['Measure', 'Value', 'Change']);
      if (p.payroll) {
        doc.font('Helvetica').fontSize(8).fillColor(MUTED)
          .text(`Payroll figures are from finalized Paytime payroll only (${p.payroll.finalizedMonths} of ${p.payroll.months.length} month(s) finalized).`, L, doc.y, { width: W });
        doc.moveDown(0.8);
      }
    }

    // ── Fleet ──
    const fl = snap.fleet;
    if (fl && fl.available) {
      heading(SECTION_TITLES.fleet);
      paragraph(notes.fleet);
      const b = fl.breakdown || {};
      table([
        ['Running costs', money(fl.runningCosts.value), pct(fl.runningCosts.changePct)],
        ['  Fuel', money(b.fuel), ''],
        ['  Services & repairs', money(b.service), ''],
        ['  Renewals', money(b.renewal), ''],
        ['Assets in use', num(fl.counts.live), `${num(fl.counts.vehicles)} vehicles`],
        ['Expired / overdue', num(fl.counts.expired), `${num(fl.counts.due)} due within 14 days`],
      ], ['Measure', 'Value', 'Change']);
      if (fl.items && fl.items.length) {
        subheading('Needs attention');
        table(fl.items.slice(0, 10).map(i => [`${i.assetName || ''} — ${String(i.title || '').replace(/_/g, ' ')}`, i.urgency, i.date ? niceDate(i.date) : '']), ['Item', 'Status', 'Date']);
      }
    }

    // ── Key ratios (Phase 3b) ──
    const kp = snap.kpis;
    if (kp && kp.available && kp.items && kp.items.length) {
      heading(`Key ratios (targets ${kp.fyLabel || ''})`);
      const STATUS = { green: 'On target', amber: 'Warning', red: 'Off target', none: 'No target', na: '—' };
      table(kp.items.map(i => [i.label, kpiValue(i.value, i.unit), i.target == null ? '—' : kpiValue(i.target, i.unit), STATUS[i.status] || '']),
        ['Ratio', 'Value', 'Target', 'Status']);
    }

    // ── Forecast (Phase 5) ──
    writeForecast({ heading, paragraph, table, subheading }, snap.forecast, notes.forecast);

    // ── Footer on every page ──
    writeFooter(doc, L, W, `${companyName} · ${pack.title} · Lorenco Ecosystem Insights — figures frozen when published`);
    doc.end();
  });
}


/**
 * Group report pack (Phase 4): the frozen consolidation (snapshot_format 2).
 * Columns: companies together | eliminations | group, plus the minority lines.
 */
function renderGroupPackPdf({ pack, groupName }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48, bufferPages: true, info: { Title: pack.title, Author: 'Lorenco Ecosystem — Insights' } });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const L = doc.page.margins.left;
    const W = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const bottom = () => doc.page.height - doc.page.margins.bottom - 20;
    const ensure = h => { if (doc.y + h > bottom()) doc.addPage(); };
    const { heading, paragraph, table, subheading } = createWriter(doc, L, W, ensure);
    const c = pack.snapshot || {};
    const notes = pack.section_notes || {};

    doc.font('Helvetica-Bold').fontSize(9).fillColor(MUTED).text(`GROUP · ${String(groupName || '').toUpperCase()}`, L, doc.y, { width: W });
    doc.moveDown(0.3);
    doc.font('Helvetica-Bold').fontSize(20).fillColor(TEXT).text(pack.title, { width: W });
    doc.moveDown(0.2);
    doc.font('Helvetica').fontSize(10).fillColor(MUTED)
      .text(`Consolidated · period ${niceDate(pack.period_from)} – ${niceDate(pack.period_to)} · balance sheet at ${niceDate(pack.period_to)}`, { width: W });
    doc.text(`Published by ${pack.published_by_name || '—'} on ${niceDate(pack.published_at)}. Figures as at publishing.`, { width: W });
    if (c.members) doc.text('Companies: ' + c.members.map(m => `${m.name}${m.isParent ? ' (parent)' : ` (${m.ownershipPct}%)`}`).join(', '), { width: W });
    doc.moveDown(0.6);
    if (pack.status === 'withdrawn') {
      const y = doc.y;
      doc.rect(L, y, W, 38).fill('#fef2f2');
      doc.font('Helvetica-Bold').fontSize(10).fillColor(RED).text(`WITHDRAWN on ${niceDate(pack.withdrawn_at)}`, L + 10, y + 7, { width: W - 20 });
      doc.font('Helvetica').fontSize(9).fillColor(RED).text(`Reason: ${pack.withdraw_reason || ''}`, L + 10, y + 21, { width: W - 20, height: 14, ellipsis: true });
      doc.y = y + 48;
    }
    doc.moveTo(L, doc.y).lineTo(L + W, doc.y).strokeColor(LINE).stroke();
    doc.moveDown(0.8);

    if (pack.summary) { heading('Summary'); paragraph(pack.summary); }
    // Phase 7: what changed (group rules facts or the checked rewrite)
    if (c.commentary && c.commentary.available) {
      heading('What changed');
      paragraph(c.commentary.rewrite ? c.commentary.rewrite.text : c.commentary.facts.map(x => x.text).join(' '));
    }
    const fr = [0.46, 0.18, 0.18, 0.18];
    if (c.pl) {
      heading('Consolidated profit & loss');
      paragraph(notes.finance);
      const rows = c.pl.lines.map(l => (l.strong ? { __strong: true, cells: [l.label, money(l.own), money(l.elim), money(l.group)] } : [l.label, money(l.own), money(l.elim), money(l.group)]));
      rows.push(['  of which: owners of the parent', '', '', money(c.pl.parentShare)]);
      rows.push(['  of which: minority shareholders', '', '', money(c.pl.nci)]);
      table(rows, ['', 'Companies', 'Eliminations', 'Group'], fr);
    }
    if (c.bs) {
      heading(`Consolidated balance sheet at ${niceDate(pack.period_to)}`);
      const rows = [];
      for (const sec of c.bs.sections) {
        for (const l of sec.lines) rows.push([l.label, money(l.own), money(l.elim), money(l.group)]);
        rows.push({ __strong: true, cells: [`Total ${sec.label.toLowerCase()}`, money(sec.total.own), money(sec.total.elim), money(sec.total.group)] });
      }
      rows.push(['  Equity: owners of the parent', '', '', money(c.bs.parentEquity)]);
      rows.push(['  Equity: minority shareholders', '', '', money(c.bs.nciEquity)]);
      table(rows, ['', 'Companies', 'Eliminations', 'Group'], fr);
      if (!c.bs.balanced) paragraph('Note: the consolidated balance sheet does not balance — see the points below.');
    }
    // Phase 7: group budget (sum of the companies' budgets) and key ratios with the group's targets
    if (c.budget) {
      subheading('Budget vs actual (sum of the companies’ own budgets, before eliminations)');
      const vrow = (label, v) => [label, money(v.budget), money(v.actual), money(v.variance) + (v.variancePct != null ? ` (${pct(v.variancePct)})` : '')];
      table([vrow('Revenue', c.budget.revenue), vrow('Gross profit', c.budget.grossProfit), vrow('Operating expenses', c.budget.operatingExpenses), vrow('Net profit', c.budget.netProfit)],
        ['', 'Budget', 'Actual', 'Actual vs budget'], [0.4, 0.2, 0.2, 0.2]);
      if (c.budget.missing && c.budget.missing.length) paragraph(`No budget yet for: ${c.budget.missing.join(', ')} (left out of this comparison).`);
    }
    if (c.ratios && c.ratios.length) {
      subheading(`Group key ratios${c.ratiosMeta ? ` (targets ${c.ratiosMeta.fyLabel})` : ''}`);
      const STATUS = { green: 'On target', amber: 'Warning', red: 'Off target', none: 'No target', na: '—' };
      table(c.ratios.map(r => [r.label, kpiValue(r.value, r.unit), r.target == null ? '—' : kpiValue(r.target, r.unit), STATUS[r.status] || '']),
        ['Ratio', 'Value', 'Target', 'Status']);
    }
    if (c.intercompany && c.intercompany.pairs && c.intercompany.pairs.length) {
      subheading('Intercompany (eliminated)');
      table(c.intercompany.pairs.map(p => [`${p.sellerName} → ${p.buyerName}`, money(p.sellerPl), money(p.buyerPl), money(p.receivable), money(p.payable)]),
        ['Seller → buyer', 'Sales', 'Purchases', 'Receivable', 'Payable'], [0.36, 0.16, 0.16, 0.16, 0.16]);
    }
    const pts = [...(c.warnings || []), ...(c.notes || [])];
    if (pts.length) {
      subheading('Points to note');
      doc.font('Helvetica').fontSize(8.5).fillColor(TEXT);
      for (const p of pts) { ensure(24); doc.text('• ' + p, L, doc.y, { width: W }); doc.moveDown(0.2); }
    }
    writeForecast({ heading, paragraph, table, subheading }, c.forecast, notes.forecast);
    writeFooter(doc, L, W, `${groupName} · ${pack.title} · Lorenco Ecosystem Insights — consolidated figures frozen when published`);
    doc.end();
  });
}

module.exports = { renderPackPdf, renderGroupPackPdf, _internal: { money, pct, pts, kpiValue } };
