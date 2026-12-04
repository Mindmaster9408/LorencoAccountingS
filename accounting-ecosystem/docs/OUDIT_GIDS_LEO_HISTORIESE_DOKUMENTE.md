# Oudit-gids — Ledger Leo: historiese klante- en verskaffersdokumente

> **Doel:** hierdie dokument maak 'n latere oudit vinnig. Dit sê wat gebou is, waar dit sit, watter reëls dit moet nakom, hoe om elke reël te toets (lees-alleen SQL plus die E2E-skrip), wat Ruan besluit het, en wat nog oop is.
> **Begin:** 2026-12-04. **Hou dit by:** voeg by elke wysiging 'n reël by onder "Wysigingslog" en werk "Nog oop" by.
> Toetsmaatskappy: **51** (61 net vir isolasie), CLAUDE.md Part H.

---

## 1. Wat dit is (Ruan se besluit, 2026-12-04)

'n Kliënt wat na Leo skuif, bring die laaste finansiële jaar se TB as opening in (Opening Balances → een journal). Die debiteure- en krediteure-kontrolerekeninge dra dan die **totaal**, maar daar is geen detail per klant of verskaffer nie. Hierdie funksie bring die ou fakture, ontvangstes, kredietnotas en aanpassings per klant en verskaffer in, sodat 'n staat jare terug kan gaan, **sonder dat die TB geraak word**.

- **Geen journal, geen GL-lyn, ooit nie.** Die TB-opening dra reeds die bedrag.
- Die data gaan na die **staat, Aged Debtors/Creditors en die kontrolerekening-rekonsiliasie**, en nêrens anders nie.
- Ruan het opsie **(a)** gekies: historiese oop fakture verskyn in die ouderdomsanalise. 'n Ontvangste ná die oorgang wat nie aan 'n Leo-faktuur toegewys is nie, word outomaties teen die oudste historiese oop faktuur afgetrek (FIFO).

## 2. Stand van sake

| Deel | Status | Commit | Migrasie |
|---|---|---|---|
| Fase 1 (invoer, voorskou, bevestig, terugrol, staat, aging, recon, sjabloon) | **Gebou, 20 eenheidstoetse + volle suite (2043) groen, E2E 57/57 (co 51 + 61), nog nie gecommit nie** | — | 209 (**gelaai 2026-12-04**) |

E2E: `node scripts/e2e/historical_party_docs_e2e.js` — co 51; isolasie met gebruiker 1 in co 61 (gebruiker 36 het geen toegang tot 61 nie → 403 by die deur). Ruim self op: batches teruggerol (bly bewaar), betaling gevoid, fiktiewe partye gedeaktiveer.

## 3. Kaart — waar wat sit

| Wat | Waar |
|---|---|
| Tabelle + DB-reëls | `backend/config/migrations/209_historical_party_documents.sql` → `historical_party_batches`, `historical_party_documents` |
| Logika (parse, valideer, FIFO, voorskou/bevestig/terugrol, sjabloon) | `backend/modules/accounting/services/historicalPartyDocs.js` |
| API | `backend/modules/accounting/routes/historicalPartyDocs.js` → `/api/accounting/historical-party-documents` |
| Staat | `services/partyStatement.js` (`loadActiveDocs`, lyne gemerk `historical: true`) |
| Aged Debtors | `routes/customer-invoices.js` → `computeAgedDebtors` |
| Aged Creditors | `routes/suppliers.js` → `computeAgedCreditors` |
| Recon | `routes/reports.js` → `addHistoricalToRecon` (AR + AP) |
| Staat-PDF etiket | `services/invoicePdfService.js` ("Adjustment") |
| Bladsy | `frontend-accounting/historical-documents.html` (Reports → Historical; skakel op Opening Balances) |
| Staat-skerms | `customer-transactions.html`, `supplier-transactions.html` (kentekens "Adjustment" + "Historical") |
| Toetse | `backend/tests/historical-party-docs.test.js`, `backend/scripts/e2e/historical_party_docs_e2e.js` |

## 4. Reëls en hoe om elkeen te toets

| # | Reël | Afgedwing deur | Toets |
|---|---|---|---|
| R1 | Raak nooit die GL nie | Geen journal-kode in die diens nie | E2E "GL untouched"; SQL A |
| R2 | Dokumente dateer **op of voor** die oorgangsdatum | `validateRows` + DB-trigger `historical_party_document_check` | E2E "after the cutover is refused" |
| R3 | Onveranderlik: dokumente word nooit gewysig of uitgevee nie, en 'n batch kan net terugrol | Triggers `..._immutable`, `..._batch_guard` | E2E DB-blok; SQL C |
| R4 | Een aktiewe batch per maatskappy per tipe | Unieke gedeeltelike indeks `uq_historical_party_batches_active` + advisory lock | E2E "second import → 422" |
| R5 | Tenant: party en batch behoort aan dieselfde maatskappy | Trigger + `company_id` op elke navraag | E2E co 61-isolasie |
| R6 | Geen dubbeltelling: 'n party met Leo-dokumente gedateer ≤ oorgang word geblok | `liveDocsSql` in die voorskou | (handmatig; sien Nog oop) |
| R7 | Totaal teenoor kontrolerekening op die oorgangsdatum; 'n verskil moet uitdruklik aanvaar word en word op die batch gestoor | `analysePartyType` + `confirm` | E2E "difference not acknowledged → 409" |
| R8 | Bevestig net die lêer wat in die voorskou was | sha256 in die voorskou → `expectedSha256` | E2E "another file fingerprint → 409" |
| R9 | Oudit-spoor: wie, wanneer, lêer + sha256 op die batch; invoer en terugrol in `accounting_audit_log` | `confirm`, `rollback` | E2E "audit log has import + rollback" |
| R10 | Sonder geskiedenis bly die staat, aging en recon presies dieselfde | Vroeë leë `Map` / `[]`; veilig as die tabel nog nie bestaan nie | Eenheidstoets "no history → identical"; volle suite |
| R11 | Permissies: bekyk = `opening_balance.view`; invoer = `.finalize`; terugrol = `.archive` | Route | E2E bookkeeper 403 |
| R12 | Tekens: + verhoog saldo, − verlaag; faktuur > 0, ontvangste/kredietnota < 0 | Parser + DB CHECK | Eenheidstoetse |

### Lees-alleen SQL-kontroles (`node scripts/run-sql.js query "…"`)

```sql
-- A. Geen journal verwys na historiese data nie (moet 0 wees)
SELECT COUNT(*) FROM journals WHERE source_type ILIKE '%historical_party%';

-- B. Aktiewe batches en hul kontrole-verskil
SELECT company_id, party_type, cutover_date, document_count, total_balance, control_balance_at_cutover,
       control_difference, difference_acknowledged FROM historical_party_batches WHERE status = 'active';

-- C. Batch-totaal = som van sy dokumente (moet 0 rye gee)
SELECT b.id FROM historical_party_batches b JOIN historical_party_documents d ON d.batch_id = b.id
GROUP BY b.id, b.total_balance, b.document_count
HAVING ROUND(SUM(d.amount), 2) <> b.total_balance OR COUNT(*) <> b.document_count;

-- D. Geen dokument ná die oorgang nie (moet 0 wees)
SELECT COUNT(*) FROM historical_party_documents d JOIN historical_party_batches b ON b.id = d.batch_id
WHERE d.doc_date > b.cutover_date;
```

## 5. Ontwerpbesluite (waarom so)

- **Aparte tabelle, nie 'n vlag op `customer_invoices` nie.** Daardie tabel word op ten minste 10 plekke gelees (VAT, verkope, Insights, dashboard …). 'n Vlag sou oral uitgefiltreer moet word, vir altyd.
- **FIFO word elke keer bereken, nie gestoor nie.** So is daar een waarheid. 'n Toewysing aan 'n lewendige faktuur laat die geskiedenis uit, soos die gebruiker bedoel het.
- **Voorskou skryf niks nie.** Bevestig ontleed dieselfde lêer weer (sha256) en skryf alles in een transaksie.
- **Terugrol vee niks uit nie.** Die batch kry status `rolled_back` met wie, wanneer en hoekom.

## 6. Nog oop (TODO)

1. ~~Migrasie 209 laai + E2E draai~~ — gedoen 2026-12-04 (57/57). **Ruan se eie toets in co 51** staan nog oop.
2. **Bestaande gaping (nie deur hierdie werk veroorsaak nie):** Aged Debtors/Creditors en die recon trek *ontoegewysde* lewendige ontvangstes glad nie af nie, terwyl die staat en GL dit wel doen. Hierdie werk trek dit nou net af teen historiese oop items. Die res bly soos voorheen. Aanbeveling: wys ontoegewysde ontvangstes as 'n negatiewe "current" bedrag, soos onaangewende kredietnotas (R8).
3. **Insights-kontantvooruitskatting** (`insights/services/forecastService.js`) lees net lewendige oop fakture. Historiese oop items word nie as verwagte ontvangstes gewys nie.
4. **Lewendige dokumente gedateer vóór die oorgang**, wat ná die invoer bygevoeg word, word nie geblok nie. Aanbeveling: sluit die Leo-periodes tot by die oorgangsdatum.
5. ~~Lenny-hulpartikel~~ — `rekeninge/historiese-dokumente` in docs/sevco/help/leo-articles.json, as DRAFT gelaai 2026-12-04 (ids 344 AF / 345 EN). **Ruan keur goed in SEVCO → App Help (Ledger Leo).**
6. Aged Creditors het nog geen "as at"-datum nie (bestaande); historiese items word op vandag verouder.

## 7. Wysigingslog

| Datum | Wat |
|---|---|
| 2026-12-04 | Lenny-artikel rekeninge/historiese-dokumente as DRAFT gelaai (344/345). |
| 2026-12-04 | Migrasie 209 GELAAI (Ruan "ja"); E2E 57/57; SQL-kontroles A, C, D = 0. |
| 2026-12-04 | Fase 1 gebou: migrasie 209, diens, API, bladsy, staat/aging/recon, sjabloon, 20 eenheidstoetse, E2E-skrip. Droë lopie van 209 OK (twee keer, teruggerol). |
