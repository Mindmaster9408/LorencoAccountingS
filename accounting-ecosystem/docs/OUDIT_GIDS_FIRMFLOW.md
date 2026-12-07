# Oudit-gids — Firmflow (hele app)

**Laas bygewerk:** 2026-12-07 · **Uitspraak:** Amper (sien §5)
Belasting-spesifiek: sien `OUDIT_GIDS_FIRMFLOW_INDIVIDUELE_BELASTING.md`.

## 1. Reëls wat nie mag breek nie

| # | Reël | Waar afgedwing |
|---|---|---|
| F1 | Elke Firmflow-bladsy kry die kieslys van `js/layout.js`; die kieslys moet oopmaak en klikbaar wees. | `_wireNav` is idempotent (`data-lp-wired`); `#app-nav.lp-nav{overflow:visible}` wen van enige bladsy se `#app-nav{overflow-x:auto}` |
| F2 | `LAYOUT.init` net een keer per bladsy (inline **of** bladsy-JS, nie albei nie). | Sweep-kontrole "NAV BROKEN" |
| F3 | `PracticeAPI.fetch()` gee 'n rou Response — lees nooit velde direk daarvan nie; gebruik `PracticeAPI.json()` of `res.json()`. | `js/api.js`-kommentaar; sweep vang leë bladsye |
| F4 | Bladsye laai `js/polyfills.js`, `js/auth.js`, `js/api.js`, `js/layout.js` (daar is **geen** `practice-api.js` nie). | Sweep: 404 op skrips |
| F5 | Token kom van `PracticeAPI.getToken()` (Eco-login stoor `token`); nooit net `practice_token` nie. | communications.js, reminders.js |
| F6 | Super-admins slaag elke bestuurder-hek, ook as hulle op 'n rooster as `staff` staan (CLAUDE.md F1). | `lib/team-access.js` `markSuper` + `isManager`; `tests/practice-team-access.test.js` |
| F7 | Skryf-knoppies moet 'n bestaande roete + metode tref. | Sweep blokkeer skryf-versoeke en lys hulle; nagaan teen die roeteerder |

## 2. Hoe om te toets (voor elke Firmflow-push)

```bash
cd accounting-ecosystem/backend
node scripts/e2e/firmflow_ui_sweep_seeded.js          # alle 72 bladsye, ±25 min, maatskappy 51
node scripts/e2e/firmflow_ui_sweep.js tasks.html,clients.html   # net sekere bladsye, sonder saad
```

- Plaaslike Express (statiese `/practice`, `/api/auth`, `/api/help`, `/api/practice`) + headless Chrome.
- Token: plaaslik geteken vir maatskappy **51** (net plaaslik, soos die E2E's).
- **Alle POST/PUT/DELETE word in die blaaier onderskep en nie gestuur nie** — niks word geskryf nie.
- Per bladsy: JS-foute, HTTP ≥ 400, kieslys werk (voor en ná al die klikke), elke `onclick` wys na 'n bestaande
  funksie, elke sigbare knoppie gedruk, elke venster moet sigbaar + bo-op wees en met sy close/cancel-knoppie toe gaan,
  knoppies binne vensters gedruk (behalwe delete/remove/archive).
- `_seeded` skep eers 'n fiktiewe kliënt + belastingprofiel + ITR12 (met inkomste, voertuig, berekening) in 51 sodat
  ry-knoppies en die opgaaf-oortjies ook getoets word, en vee alles daarna uit (ook `practice_entity_lifecycle_*`).
- Verslag: `<tmp>/firmflow_ui_sweep_report.json`.
- E2E's: `firmflow_individual_tax_e2e` (38), `firmflow_client_portal_e2e` (34), `practice_dividends_e2e` (33),
  `practice_dividends_leo_e2e` (20).

**Laaste lopie 2026-12-07:** 72/72 bladsye skoon · 437 knoppies + 156 binne vensters · 129 vensters · 25 unieke
skryf-roetes, almal bestaan · jest 2196 geslaag · E2E 125/125.

## 3. Bevindinge en status (2026-12-07 sweep)

| Bevinding | Gevolg vir die gebruiker | Status |
|---|---|---|
| Individual Tax + Tax Configs: `LAYOUT.init` twee keer → kieslys gaan oop en dadelik toe | Kon nie na Dashboard/ander bladsye gaan nie | Reggemaak (ddb34ff) |
| SARS Recon, Tax Reports, Tax Bulk Operations: `#app-nav{overflow-x:auto}` sny die kieslys af | Kieslys-skakels onbereikbaar | Reggemaak (sentrale CSS-reël) |
| Communications + Reminders: soek globale `getToken()` wat nie bestaan nie → val terug op `practice_token` | Bladsy stuur almal na die aanmeldbladsy — het nooit gewerk nie | Reggemaak |
| Tax Completion + Tax Configs laai `practice-api.js` (bestaan nie) | Bladsy laai geen data nie | Reggemaak |
| Tax Bulk Operations lees velde van die rou Response (9 plekke) | Lys, voorskou, uitvoer altyd leeg | Reggemaak (`_api()`-helper) |
| Taxpayer Profiles: lees `data.profile`, API stuur `taxpayer_profile`; naam uit `practice_clients.name` | Profielvenster heeltemal stukkend (Overview/Income/Deductions/Readiness), "Unknown Client" | Reggemaak |
| Client Detail: `_currentClientId` bestaan nie | Individuele + maatskappy-belasting-afdelings en "+ New Return" op kliëntbladsy breek | Reggemaak (`clientId`) |
| Engagement Periods: lys-roete op `/` i.p.v. `/engagement-periods`; dooie `clients/0`-oproep | Lys altyd 404 | Reggemaak |
| `/api/practice/users` kies `first_name/last_name` (bestaan nie) | Profile "default assignee" + Team "link to login" leeg (500) | Reggemaak |
| Planning Board + Resource Forecast 403 vir super-admin op rooster as `staff` | Ruan geblokkeer | Reggemaak (F6) |
| My Work: embed `practice_clients:linked_client_id` sonder FK | Risiko's het stil uit My Work verdwyn | Reggemaak in kode (aparte opsoek) |

## 4. Nie gedek / TODO

- Ry-knoppies op bladsye waar maatskappy 51 geen data het nie (bv. Company Tax-opgawes, Secretarial-sake,
  Disputes) is net so ver getoets as wat die leë bladsy wys. Volgende stap: brei die saad uit (company tax return,
  taak, dispuut) — of Ruan toets hulle met die hand.
- Skryf-paaie self (wat gebeur ná Save op die bediener) word deur die sweep geblokkeer; dit dek net die E2E's.
- **Migrasie-voorstel (wag vir Ruan se ja):** FK `practice_risks.linked_client_id → practice_clients(id)`, dan kan
  die embed terug. Nie nodig vir korrektheid nie — die kode-oplossing werk.
- Felix-hulp: 6 artikels APPROVED (FIRMFLOW_HELP) — nagegaan 2026-12-07.
- Mobiele uitleg is nie in hierdie sweep getoets nie (1440×900).

## 5. Gereed vir kliënte?

**Amper.** Alle bekende "knoppie doen niks / bladsy breek"-foute is reggemaak en die hele app slaag die sweep.
Blokkers:
1. Push + Ruan se handtoets in maatskappy 51 (Dashboard-navigasie, New Return, opgaaf-oortjies, Taxpayer Profile-venster,
   Communications, Reminders, Tax Bulk Operations).
2. Saad uitbrei vir Company Tax / Secretarial ry-aksies, óf dit met die hand toets.
