// READ-ONLY parity: Insights payrollTotals vs Paytime's own /annual-analysis, per month.
const B = process.argv[2] || require('path').join(__dirname, '..', '..'); process.chdir(B);
require('dotenv').config({ path: B + '/.env' });
const express = require('express'), jwt = require('jsonwebtoken');
const app = express();
app.use('/api/payroll/reports', require(B + '/modules/payroll/routes/reports'));
const { payrollTotals } = require(B + '/modules/insights/services/peopleFleetSections');
(async () => {
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}`;
  let bad = 0;
  for (const co of [7, 2]) {
    const t = jwt.sign({ userId: 1, companyId: co, role: 'super_admin', isSuperAdmin: true }, process.env.JWT_SECRET, { expiresIn: '5m' });
    const r = await fetch(`${base}/api/payroll/reports/annual-analysis?taxYear=2026/2027`, { headers: { Authorization: 'Bearer ' + t } });
    const rep = await r.json();
    if (!r.ok) { console.log('co', co, 'report error', r.status, rep); bad++; continue; }
    const mine = await payrollTotals(co, '2026-03-01', '2027-02-28');
    const st = rep.summary.totals;
    let months = 0;
    for (const p of rep.periods) {
      const m = mine.months.get(p) || { gross: 0, costToCompany: 0, net: 0 };
      const ok = Math.abs((st.grossPay.periods[p] || 0) - m.gross) < 0.01 && Math.abs((st.costToCompany.periods[p] || 0) - m.costToCompany) < 0.01 && Math.abs((st.nettPay.periods[p] || 0) - m.net) < 0.01;
      if (!ok) { bad++; console.log(`  ✘ co ${co} ${p}: paytime gross ${st.grossPay.periods[p]} ctc ${st.costToCompany.periods[p]} | insights gross ${m.gross} ctc ${m.costToCompany}`); }
      if (st.grossPay.periods[p]) months++;
    }
    const tOk = Math.abs(st.costToCompany.total - mine.totals.costToCompany) < 0.01;
    if (!tOk) bad++;
    console.log(`co ${co}: ${months} finalized months, cost to company Paytime R${st.costToCompany.total} vs Insights R${mine.totals.costToCompany} ${tOk ? '✔' : '✘'}; gross R${st.grossPay.total} vs R${mine.totals.gross}`);
  }
  console.log(bad ? `PARITY FAILED (${bad})` : 'PARITY OK — every month identical to the cent');
  srv.close(); process.exit(bad ? 1 : 0);
})();
