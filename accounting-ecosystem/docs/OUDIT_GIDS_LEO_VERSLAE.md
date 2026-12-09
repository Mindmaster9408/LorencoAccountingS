# Oudit-gids — Ledger Leo verslae (datums, periodes, vergelykings)

> Opgestel 2026-12-09 op Ruan se versoek. Hierdie lêer is die **bron van waarheid** vir hoe Leo se verslae
> moet werk. As 'n verslag anders optree as wat hier staan, is dit 'n fout.

## 1. Wat Ruan gevind het (2026-12-09)

- Turkstra (maatskappy 7): salarisse vir November het ±R500 000 gewys, wat onmoontlik is. Dit was eintlik
  Oktober + November saam, want die verslag het nog 1 Jan – 31 Des gewys. Na hy die datums na 1–30 Nov verander
  het, het die syfers nie verander nie. Dieselfde in die Trial Balance en in **al** die verslae.
- **Oorsaak (bevestig):** die bediener en die databasis is reg. Die P&L vir 1–30 Nov 2026 gee salarisse
  R285 483,12 (6000/001 R8 054 + 6000/003 R277 429,12); Oktober R309 673,43; die hele jaar R595 156,55.
  Die fout was op die blad: om 'n datum te verander het **niks** gedoen nie. Die verslag het eers verander
  as jy weer op "Generate Report" gedruk het, so die ou (hele jaar) syfers het op die skerm bly staan sonder
  enige waarskuwing. Geld vir al 12 verslagblaaie.

## 2. Reëls vir ALLE verslae

| # | Reël |
|---|------|
| V1 | 'n Datum verander → die verslag laai **self** weer met die nuwe datums. Ou syfers mag nooit op die skerm bly staan onder nuwe datums nie. |
| V2 | Terwyl dit herlaai, wys die verslag "Besig om op te dateer…" — nie die ou syfers asof hulle reg is nie. |
| V3 | "Van" ná "Tot" → geen verslag nie, wys 'n duidelike boodskap. |
| V4 | Die verslag se opskrif wys altyd presies die periode wat gewys word (bv. "1 Nov 2026 – 30 Nov 2026"). |
| V5 | Vinnige periodes (waar 'n verslag 'n reeks het): **Hierdie maand, Verlede maand, Hierdie kwartaal, Verlede kwartaal, Hierdie finansiële jaar, Verlede finansiële jaar, Jaar tot datum, Eie datums**. Die finansiële jaar volg die maatskappy se jaareinde (bv. Turkstra: Maart – Februarie). |
| V6 | "Eie datums" = enige reeks, bv. 01/10/2025 – 12/12/2025. Die verslag wys al die transaksies in daardie reeks (bedrae klik deur na die grootboek vir presies dieselfde datums). |
| V7 | Verslae "op 'n datum" (Balance Sheet, Aged Debtors/Creditors) het een datum; om dit te verander laai die verslag ook self weer (V1). |

## 3. Profit & Loss — vergelykings

| # | Reël |
|---|------|
| P1 | Kies die periode: maand, kwartaal, jaar (V5) of eie datums (V6). |
| P2 | Merk **"Vergelyk"** → 'n keuselys verskyn: **Verlede jaar, 2 jaar, 3, 4, 5, 6, 7 jaar terug**. |
| P3 | Dan wys die P&L 'n kolom vir die gekose periode **plus dieselfde periode in elk van die vorige jare** (bv. Nov 2026, Nov 2025, Nov 2024 …). Werk vir maand, kwartaal, jaar én eie datums. |
| P4 | Elke rekening is een ry met 'n bedrag in elke kolom; totale (bruto wins, bedryfswins, netto wins) ook per kolom. Rekeninge wat net in een jaar bedrae het, wys steeds (0 in die ander kolomme). |
| P5 | Die kolomopskrif wys die presiese datums van daardie kolom. |
| P6 | Elke bedrag klik deur na die grootboek vir daardie rekening en daardie kolom se datums. |
| P7 | CSV-uitvoer bevat al die kolomme. |
| P8 | Syfers kom uit presies dieselfde berekening as die gewone P&L (een bron van waarheid) — 'n kolom vir 'n periode moet gelyk wees aan die P&L wat jy vir daardie periode alleen sou trek. |

## 3b. Balance Sheet (2026-12-09, Ruan: "kyk net mooi na hom")

**Wat verkeerd was:**

- Die blad het "Year Start (P&L from)" gevra, verstek 1 Jan van VERLEDE jaar. "Current Year Earnings" was dus die P&L van daardie datum af — soms twee jaar saam, en wins van vroeër wat nog nie met 'n jaareinde-afsluiting na behoue inkomste geskuif is nie, het net weggeval. Dan balanseer die blad nie.
- Bedrae is met `Math.abs` gewys: 'n verlies, 'n oortrekte bank of opgehoopte waardevermindering het as 'n positiewe syfer gewys (co 51 se verlies van R36 241 en negatiewe bates van R61 393 het as plus gewys).
- JSON en PDF het elk hul eie kopie van die berekening gehad.

| # | Reël |
|---|---|
| B1 | Bates / laste / ekwiteit = alles gepos tot die "As at"-datum, ná-afsluiting-aansig (jaareinde-afsluitings ingesluit). |
| B2 | Current Year Earnings = P&L van die begin van die finansiële jaar wat die datum bevat (maatskappy se jaareinde) tot die datum. |
| B3 | Wins/verlies van vroeër jare wat nog nie afgesluit is nie = eie lyn "Retained Earnings — prior years not yet closed". Die blad balanseer dus ALTYD, ongeag datums. Afgeslote jare tel nie dubbel nie. |
| B4 | Negatiewe bedrae in hakies, nooit as positief nie. |
| B5 | Vergelyk: blokkie + "Last year"…"Last 7 years" → een kolom per jaar vir dieselfde datum (maand-einde bly maand-einde); elke kolom = die enkel-BS vir daardie datum; elke kolom moet self balanseer. |
| B6 | Een bouer vir JSON + PDF + Grok-bot: `backend/modules/accounting/services/balanceSheetService.js`. "Current year from" (opsioneel) skuif net die verdeling tussen B2 en B3, nooit wat ingesluit word nie. |

## 3c. Trial Balance — vergelyk

| # | Reël |
|---|---|
| T1 | Blokkie + "Last year"…"Last 7 years" → dieselfde periode in vroeër jare, een kolom elk. |
| T2 | Vergelyk-aansig: een saldo-kolom per periode ("R x Dr" / "R x Cr"), met TOTAL DEBIT en TOTAL CREDIT per kolom — elke kolom moet self balanseer. Sonder vergelyk bly die gewone Debit/Credit-uitleg. |
| T3 | Elke bedrag skakel na die Grootboek vir daardie kolom se datums; CSV voer al die kolomme uit (Dr +, Cr −). |

## 4. Hoe om te toets (maatskappy 51 / 61, of lees-alleen op 'n regte maatskappy met Ruan se OK)

1. P&L: kies 1–30 Nov → salarisse = net November. Verander na 1–31 Okt → syfers verander dadelik sonder om 'n knoppie te druk.
2. Trial Balance, Cash Flow, Division P&L, Sales/Purchase Analysis, General Ledger: dieselfde toets.
3. Balance Sheet / Aged: verander die datum → verslag laai self weer.
4. P&L "Vergelyk 3 jaar" vir 'n maand → 4 kolomme; elke kolom = die enkel-P&L vir daardie maand.
5. Kies "Verlede finansiële jaar" by Turkstra → 1 Mrt 2025 – 28 Feb 2026.
6. Balance Sheet: "Total Assets" = "Total Liabilities + Equity" vir enige datum; 'n verlies wys in hakies; met vergelyk 2 jaar → 3 kolomme wat elk balanseer.
7. Trial Balance vergelyk 2 jaar → 3 kolomme; Total Debit = Total Credit in elke kolom.

## 5. Status

| Item | Status |
|---|---|
| V1–V7 (alle verslae) | GEBOU 2026-12-09 — `frontend-accounting/js/report-periods.js`, ingeskakel op 11 blaaie |
| P1–P8 (P&L vergelyk) | GEBOU 2026-12-09 — `reports.html` |
| B1–B6 (Balance Sheet) | GEBOU 2026-12-09 — `balanceSheetService.js`, `balance-sheet.html`, BS-PDF; jest `tests/balance-sheet-service.test.js` 10 |
| T1–T3 (TB vergelyk) | GEBOU 2026-12-09 — `trial-balance.html` |
| Toetse | E2E `backend/scripts/e2e/leo_report_periods_e2e.js` 31/31 (co 51, P&L + BS + TB vergelyk); jest 2307 groen; lint 0 errors |
| Robuustheid | Vergelyk stuur een versoek per kolom; 'n enkele 5xx/netwerk-fout word een keer herprobeer, en by 'n fout word die ou vergelyk-opskrif skoongemaak (was 1× in 7 lopies 'n plaaslike DB-hik) |
| VAT-blad | Nie aangeraak nie (sy datums is vorms vir BTW-periodes, nie 'n verslag-reeks nie) |

## 6. TODO / later

- PDF-uitvoer van die vergelykende P&L / TB / BS (CSV werk; PDF wys nog net die enkel periode).
- Die regte Turkstra/Penny BS (lees-alleen) nagaan sodra die historiese bondels gepos is — verwag 'n "prior years not yet closed"-lyn as daar nog nie jaareinde-afsluitings is nie.
