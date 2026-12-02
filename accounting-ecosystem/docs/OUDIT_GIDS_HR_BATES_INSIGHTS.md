# Oudit-gids — HR, Bates (Assets) en Insights (metrieke, verslagpakke, begrotings, KPI's, groepe)

> **Doel:** hierdie dokument maak 'n latere oudit vinnig. Dit sê wat gebou is, waar dit sit, watter reëls dit moet nakom, hoe om elke reël te toets (lees-alleen SQL plus E2E-skripte), wat Ruan besluit het, en wat nog oop is.
> **Begin:** 2026-12-01. **Hou dit by:** voeg by elke nuwe fase of regstelling 'n reël by onder "Wysigingslog" (onderaan) en werk "Nog oop" by.
> Toetsmaatskappy vir alles: **51 (Infinite Legacy — TEST)** (CLAUDE.md Part H).

---

## 1. Stand van sake

| Deel | Status | Commit | Migrasies |
|---|---|---|---|
| HR Fase 1 | Live | `45cca7c` | 192 (gelaai) |
| Bates Fase 1 | Live | `45cca7c` | 193 (gelaai) |
| Insights: People, Fleet, Group | Live | `45cca7c` | geen |
| Bates Fase 2 (Leo-waardevermindering + afskrywing, herinnerings, Paytime-motor, Stockton-onderdele) | Live | `52beb3d` | 194 + 195 (gelaai 2026-12-01) |
| Insights Fase 2 (verslagpakke, kommentaar, PDF, e-pos; lees-alleen eienaar-rol `owner_viewer`) | Live | `cbffc3a` | 196 (gelaai 2026-12-01) |
| Insights Fase 3 (begrotings: begroting teenoor werklik op die dashboard, in pakke en per begroting) | Live | `8e4087f` | 197 (gelaai 2026-12-01) |
| Insights Fase 8 (eienaar-ervaring: drill-down na Leo-transaksies, outomatiese maandelikse konsep-pak, eienaar-e-pos sonder syfers, foonvriendelik) | **Gebou + getoets, nog nie gecommit nie** | — | 206 (**gelaai 2026-12-02**, idempotent herloop) |
| Insights Fase 7 (groepe klaar: groepbegroting = som van lede, groepteikens + maandelikse e-pos, groep-lae-kontant-e-pos, groep-3-rigting, groep-kommentaar, vinniger konsolidasie) | **Gebou + getoets, nog nie gecommit nie** | — | 205 (**gelaai 2026-12-02**, idempotent herloop) |
| Insights Fase 6 (verkoopbaar-blokkeerders: vinniger dashboard, "Getting started"-kontrolelys, Wolfie die hulp-bot + 22 artikels) | **Gebou + getoets, nog nie gecommit nie** | — | geen migrasie; 22 artikels as DRAFT gelaai 2026-12-02 (wag op goedkeuring in SEVCO) |
| Insights Fase 5 (13-week kontantvooruitskatting + 12-maande 3-rigting, eie lyne + scenario's, lae-kontant-e-pos, groepvooruitskatting, "What changed"-kommentaar) | Live | `e43ec74` | 201 (gelaai 2026-12-01) |
| Insights Fase 4 (gestoorde groepe, konsolidasie met eliminasies + minderheidslyn, groep-dashboard, groeppakke) | Live | `5d6f89c` | 199 (gelaai 2026-12-01) |
| Insights Fase 3b (KPI-biblioteek: 19 sleutelverhoudings, teikens groen/oranje/rooi, maandelikse "in die rooi"-e-pos) | Live | `d84b8de` | 198 (**gelaai 2026-12-01**, idempotent herloop) |

Oorhandigings: `SESSION_HANDOFF_2026-12-01-hr.md`, `-assets.md`, `-insights-metrics.md` (repo-wortel).

---

## 2. Kaart — waar wat sit

### HR (`hr`)
- API: `backend/modules/hr/index.js` → `/api/hr`
- Rolle + aandaglys (gedeel met Insights): `modules/hr/services/summaryService.js`
- Validasie: `modules/hr/validation.js` (enjin: `shared/utils/fieldSpec.js`)
- Lêers: private bucket `hr-files` via `shared/services/privateFileStore.js`
- Frontend: `backend/frontend-hr/`
- Tabelle: `hr_employee_profiles`, `hr_documents`, `hr_contracts`, `hr_disciplinary`, `hr_training`
- Lees van Paytime (net lees): `employees` (sonder salaris-, bank- en belastingvelde), `leave_records`, `leave_balances`

### Bates (`assets`)
- API: `modules/assets/index.js` en `modules/assets/phase2Routes.js` → `/api/assets`
- Suiwer logika:
  - `services/fleetService.js`: diens-sperdatums, metrieke, L/100 km
  - `services/depreciationCalc.js`: reguitlyn of verminderende saldo, SARS-standaarde, afskrywingslyne
- DB-logika:
  - `services/overviewService.js`: rolle, oorsig, lopende koste
  - `services/depreciationRunner.js`: runs, Leo-pos, skeduleerder
  - `services/reminderService.js`: e-posse en skeduleerder
  - `services/partsService.js`: Stockton
  - `services/paytimeLink.js`: maatskappymotor, net lees
- Frontend: `backend/frontend-assets/`
- Tabelle:
  - Fase 1: `assets`, `asset_renewals`, `asset_service_schedules`, `asset_service_logs`, `asset_meter_readings`, `asset_fuel_logs`, `asset_documents`, view `asset_current_meter`
  - Fase 2: `asset_settings`, `asset_depreciation_runs`, `asset_depreciation_entries`, `asset_service_parts`, `expiry_reminder_log`
- Skeduleerders (`server.js` 4j):
  - waardevermindering en afskrywings elk uur (`ASSET_DEPRECIATION_SCHEDULER=off` skakel dit af);
  - herinnerings elk uur vanaf 07:00 SAST (`EXPIRY_REMINDER_SCHEDULER=off`).

### Insights
- `modules/insights/services/peopleFleetSections.js`: People (Paytime-loon) en Fleet
- `modules/insights/services/groupService.js`: `/api/insights/group`
- `modules/insights/services/overviewService.js`: `buildOverview` voeg people en fleet by, met foutisolasie per afdeling
- **Fase 2 (verslagpakke):**
  - migrasie `196_insights_report_packs.sql`: `insights_report_packs`, `insights_pack_comments`, `insights_pack_notifications` + DB-snellers wat gepubliseerde pakke vries en kommentaar onveranderlik maak
  - `modules/insights/packRoutes.js`: `/api/insights/packs…`
  - `modules/insights/services/packService.js` (konsep → publiseer met gevriesde syfers → onttrek; kommentaar; e-pos), `packPdf.js` (PDF uit die snapshot), `packAccess.js` (wie mag lees/bou/kommentaar lewer)
  - frontend: `frontend-insights/` "Report packs"-oortjie (lys, konsep-redigeerder, voorskou, publiseer-dialoog, onttrek, PDF, kommentaar)
- **Fase 3 (begrotings):**
  - migrasie `197_insights_budgets.sql`: `insights_budgets` (een per maatskappy + boekjaar + segment), `insights_budget_lines` (bedrag per rekening per maand), `insights_budget_changes` (veranderingslog, onveranderlik) + snellers
  - `modules/insights/budgetRoutes.js`: `/api/insights/budgets…`
  - `modules/insights/services/budgetService.js`: vaslegging, "verlede jaar + %", begroting teenoor werklik, `budgetForPeriod` vir die dashboard (deeltydse maande pro rata per dag)
  - `overviewService.js` `financeSection`: `finance.budget` (null sonder begroting) — daarom vries pakke dit outomaties in hul snapshot; `packPdf.js` druk 'n "Budget vs actual"-tabel
  - `packAccess.js`: `canViewBudgets` (volg `GL_REPORTS.VIEW`) en `canManageBudgets` (`INSIGHTS_BUDGETS.MANAGE` op die regte rol)
  - frontend: "Budgets"-oortjie (lys, rooster met subtotale, invul uit verlede jaar, teenoor werklik met grafiek, veranderingslog); begrotingslyn op die Revenue-, Gross profit- en Net profit-kaarte en stippellyne op die neiginggrafiek
- **Fase 3b (sleutelverhoudings / KPI's):**
  - migrasie `198_insights_kpis.sql`: `insights_kpi_settings` (afgeskakelde KPI's, waarskuwing-instellings), `insights_kpi_targets` (teiken + waarskuwingsvlak per KPI per boekjaar), `insights_kpi_changes` (log, onveranderlik), `insights_kpi_alert_log`
  - `modules/insights/services/kpiLibrary.js`: die **vaste biblioteek** (19 KPI's: algemeen + kleinhandel), suiwer berekeninge en groen/oranje/rooi-reëls
  - `modules/insights/services/kpiService.js`: instellings/teikens stoor (een transaksie, gelog), die "Key ratios"-afdeling bou uit die ander afdelings se syfers, `filterForSections` vir pakke
  - `modules/insights/services/kpiAlertService.js`: opt-in maandelikse e-pos (uurlikse skeduleerder in `server.js` stap 4k; `INSIGHTS_KPI_ALERT_SCHEDULER=off` skakel af)
  - `modules/insights/kpiRoutes.js`: `/api/insights/kpis/config|changes|alerts/preview`
  - `overviewService.js`: `balancesAt` gee nou ook voorraad, bedryfsbates en -laste + maandeinde-reeks (dieselfde navraag); `financeSection` deel sy rou P&L-totale; `buildOverview` gee `kpis`
  - `packService.buildSnapshot` vries die KPI's van die gekose afdelings; `packPdf.js` druk "Key ratios"
  - frontend: afdeling "Key ratios" (kaarte met verkeerslig + 12-maande-lyntjie) en oortjie "Targets"
- **Fase 4 (groepe + konsolidasie):**
  - migrasie `199_insights_groups.sql`: `insights_groups`, `insights_group_members` (eienaarskap-%), `insights_group_eliminations` + `…_lines` (handmatige eliminasies: gebalanseer by COMMIT, net kanselleer), `insights_group_changes` (log), en `insights_report_packs.group_id` (groeppakke; die pak-sneller vries ook group_id)
  - `modules/insights/services/groupAccess.js`: wie 'n groep sien/bestuur — direkte lidmaatskap **of deur 'n praktyk** (`clientAccess.js`) + Insights-hekke, vir **elke** lid
  - `modules/insights/services/consolidationService.js`: die enjin (elke maatskappy deur Leo se eie kode; outomatiese eliminasie uit fakture, kredietnotas en betalings tussen groepmaatskappye — P&L-lyne én die debiteure/krediteure-beheerlyne uit die **grootboek**; handmatige eliminasies; minderheidsbelang; groep-KPI's)
  - `modules/insights/services/groupAdminService.js`: groepe, lede, eliminasies, log
  - `modules/insights/groupRoutes.js`: `/api/insights/groups…` (ook groeppakke)
  - `packService.js`: opsionele `groupId` — maatskappypakke filter op `group_id IS NULL`; `packPdf.js`: gedeelde `createWriter`/`writeFooter` + `renderGroupPackPdf`
  - frontend: "Group"-aansig kry 'n keuselys (ad-hoc som of gestoorde groep), gekonsolideerde dashboard/P&L/balansstaat/onderlinge tabel/verhoudings, groep-redigeerder, eliminasie-paneel, groeppakke
- **Lees-alleen eienaar (`owner_viewer`):**
  - `config/permissions.js`: rol `owner_viewer` (vlak 10, in geen rolgroep nie), `INSIGHTS_PACKS`-toestemmings, `canManageRole`-reël (net rolle wat finansies mag sien, mag die rol toeken)
  - `shared/services/restrictedRoles.js`: die **harde gewitlys** van API's vir die rol (standaard WEIER)
  - `middleware/auth.js` `authenticateToken`: roep die gewitlys **voor** enige roete of DB-kontrole
  - `shared/routes/auth.js` `sso-launch`: `owner_viewer` kan net Insights oopmaak
  - `frontend-ecosystem/dashboard.html`: net die Insights-teël vir `owner_viewer`; rol in die keuselys

### Gedeelde kode (moenie dupliseer nie)
- `shared/utils/expiry.js` (datums, urgency, `addMonths`, `todaySA`)
- `shared/utils/fieldSpec.js` (gewitlyste, getikte velde)
- `shared/services/privateFileStore.js` (private bucket en ondertekende URL's)
- `payroll/services/fetchAllRows` (paginasie verby die 1000-ry-limiet; net ingevoer)

### Ander apps wat net **geroep** word (nie verander nie)
- Leo: `JournalService.createDraftJournal` en `postJournal`
- Stockton: `stockMutationService.adjustStockTx`
- Paytime: `payroll/services/companyCar.js` (`appliesTo`, `monthlyValue`, `taxablePercentage`)

---

## 3. Ruan se besluite (die bron van waarheid)

| Datum | Besluit |
|---|---|
| 2026-12-01 | Volgorde: HR → bate-enjin → Insights-metrieke. Die hotel-onderhoudsprogram bly 'n **aparte** app. |
| 2026-12-01 | HR sit **langs** Paytime: lees werknemers en verlof, en skryf nooit payroll-tabelle nie (Paytime-stabiliteitslot). |
| 2026-12-01 | Bates Fase 2: waardevermindering word **outomaties gepos** (nie as konsep nie). |
| 2026-12-01 | Pos **net waardevermindering + afskrywing**. Aankope en lopende koste kom reeds via bank en verskaffer-fakture; dit weer pos sou dit dubbel tel. |
| 2026-12-01 | **Reguitlyn**, met SARS-slytasie-tydperke as wysigbare voorstelle; verminderende saldo is per bate kiesbaar. |
| 2026-12-01 | Ook gebou: herinnerings-e-posse, die Paytime-maatskappymotor (net lees) en Stockton-onderdele. |

| 2026-12-01 | Insights Fase 2 = verslagpakke. **Nuwe lees-alleen rol** vir eienaars (`owner_viewer`). **Net die rekenmeester/praktyk** bou en publiseer pakke; eienaars lees en lewer kommentaar. Ook: e-pos aan eienaars by publiseer, PDF-aflaai, kommentaar/vrae. |

| 2026-12-01 | Insights Fase 3 = begrotings eerste (KPI-biblioteek en bedryfspakke later). Die **rekenmeester/praktyk én die kliënt se eie besigheidseienaar** lê begrotings vas; `owner_viewer` lees net. Bedrag **per rekening per maand**. Vaslegging in 'n **rooster in die app** en "**begin by verlede jaar + %**" (Excel-invoer nie gekies nie). |

| 2026-12-01 | Insights Fase 3b: **vaste standaard KPI-biblioteek** (rekenmeester skakel KPI's per maatskappy af); **teiken + waarskuwingsvlak** per boekjaar (groen/oranje/rooi), gestel deur dieselfde mense as begrotings; pakke **algemeen + kleinhandel** (hotel wag vir die PMS); KPI's op die dashboard, **gevries in pakke + PDF**, en 'n **e-pos as KPI's rooi is**. |

| 2026-12-01 | Insights Fase 4: **gestoorde groepe** (rekenmeester/praktyk of super admin skep: moeder + lede + eienaarskap-%; wie toegang tot ALLE lede het, sien dit; ad-hoc-aansig bly); **volle konsolidasie + minderheidslyn**; eliminasies **outomaties (Leo-fakture tussen groepmaatskappye) + handmatig**; uitsette: **gekonsolideerde P&L + balansstaat, groep-dashboard, groeppakke**. |
| 2026-12-01 | Ruan (vaste reël, CLAUDE.md Deel J): elke app-verslag eindig met **"Gereed vir kliënte?"** (ja/nee/amper + korste lys blokkeerders); bou na **verkoopbaar** so vinnig moontlik. |
| 2026-12-01 | Ruan: **pryse gaan nie in kode nie** — leë `app-pricing.js` is nooit 'n blokkeerder nie. |
| 2026-12-02 | Insights Fase 8 = **eienaar-ervaring**: outomatiese **konsep**-pak vir die rekenmeester (nooit outomaties gepubliseer nie); **drill-down** van syfer → rekeninge → Leo-transaksies, **ook vir owner_viewer**; **foonvriendelike** aansig; maandelikse eienaar-e-pos **sonder syfers** (opskrifte + skakel). Uitvoer na Excel/CSV nie gekies nie. |
| 2026-12-02 | Insights Fase 7 = **groepe klaar**: groepbegroting = **som van die lede se eie begrotings** (geen ekstra invoer); groep-verhoudings kry **eie teikens + maandelikse "in die rooi"-e-pos**; groep-lae-kontant-e-pos: ontvangers = **eie lys, of die moeder se rekenmeesters/administrateurs/eienaars**. |
| 2026-12-02 | Insights Fase 6 = **verkoopbaar-blokkeerders**: hulp-bot **Wolfie** (Ruan: "pack leader"), spoed meet + regmaak (Ruan het **net-lees tydmeting op die grootste regte maatskappy** goedgekeur — net tye, geen syfers, niks gestoor nie), kontrolelys vir 'n nuwe kliënt. |
| 2026-12-01 | Insights Fase 5: **albei vooruitskattings** (13-week kontant eerste, dan 12-maande 3-rigting); rekenmeester/praktyk + besigheidseienaar (dieselfde mense as begrotings) pas aan met **eie lyne + scenario's (best/base/worst)**; kommentaar = **reëls maak die feite + plaaslike Ollama skryf dit mooier oor**; uitsette: **Forecast-oortjie, bevrore in pakke + PDF, opt-in lae-kontant-e-pos, groepvooruitskatting**. |

Keuses wat Claude self gemaak het (bevestig by 'n oudit):
- Fase 7 — groepbegroting word vergelyk met die begrote maatskappye se **eie** syfers **voor** eliminasies (begrotings sluit onderlinge verkope in); maatskappye sonder begroting word uitgelaat en genoem. Groepteikens volg die **moeder** se finansiële jaar; net finansies-verhoudings; omsetgroei met die vorige tydperk se konsolidasie. Groep-3-rigting = lede se eie vooruitskattings (groep-scenario + -basis, lede se eie lyne) teen 100% plus groeplyne; onderlinge debiteur/krediteur by die begin uitgehaal en konstant gehou; toekomstige onderlinge handel nie geëlimineer nie (bladsy sê so). Groep-e-posse loop binne die bestaande uurlikse KPI- en lae-kontant-lopers (geen ekstra timer nie).
- Fase 5 — 13 weke = 7-dag-blokke vanaf die dag ná vandag. Kontant nou = dieselfde netto bankposisie as die dashboard. Klante: oop (geposte, onbetaalde) fakture op hul vervaldatum; agterstallig ≤ 90 dae oor weke 1–4 versprei; > 90 dae **nie** getel nie (gewys as twyfelagtig). Verskaffers: op vervaldatum, agterstallig in week 1. Alles anders wat die afgelope 6 volle maande deur die bank is, per grootboekrekening, op sy eie ritme (weekliks / maandeliks op sy gewone dag / elke 2de maand); debiteure-/krediteurebeheerlyne uitgesluit (dit is die fakture); rekeninge in ≤ 2 van 6 maande = eenmalig (gelys, nie herhaal nie). Verskil tussen Leo se debiteure/krediteure en die oop fakture word **gewys**.
- Fase 5 — scenario's: base = syfers soos hulle is (nie veranderbaar nie); best: ander inkomste +5%; worst: ander inkomste −10%, 85% van oop klantfakture ingevorder, 2 weke later. Best/worst per maatskappy (of groep) veranderbaar.
- Fase 5 — 3-rigting: opening = balansstaat aan die einde van verlede maand (Leo se manier, balanseer); 12 maande vanaf hierdie maand; P&L per rekening uit begroting → dieselfde maand verlede jaar → 3-maande-gemiddeld (of die gekose basis); debiteure/krediteure volg vandag se debiteure-/krediteuredae; PPE met aankope, verkope en waardevermindering; lenings en ekwiteit met eie lyne; kontant = wat die kontantvloeistaat oorlaat — elke maand balanseer (gekontroleer). Voorraad, BTW, PAYE, toevallings bly konstant; inkomstebelasting word nie voorspel nie.
- Fase 5 — eie lyne word nooit uitgevee nie (net "removed", gelog). Groep: alle lede teen 100% (kontant word nie volgens eienaarskap verdeel nie); oop fakture tussen groepmaatskappye uitgelaat; geen lae-kontant-e-pos of 3-rigting vir 'n groep nie (TODO).
- Fase 5 — kommentaar (Engels, soos die app): reëls uit die dashboard se eie syfers (omset, bruto marge + grootste koste-van-verkope-beweging, uitgawes wat die meeste beweeg het, netto wins, begroting, kontant, debiteure, KPI's in die rooi). Oorskrywing deur Ollama net as `LOCAL_AI_WORKER_TOKEN` gestel is, een keer per maatskappy + periode + presiese feite; gewys **net** as elke getal in die oorskrywing ook in die feite staan. Kliëntsyfers gaan net na Lorenco se eie rekenaar deur die bestaande tou (soos slips).
- Groepe: bestuur = 'n pak-bou-rol in **elke** lid (of praktyk-eienaar deur die praktyk); 'n kliënt se eie besigheidseienaar lees net. Die moeder kan nie verander nie (skep 'n nuwe groep). Lede moet Insights aan hê. Maks 25 maatskappye.
- Outomatiese P&L-eliminasie keer die **presiese grootboeklyne** van onderlinge fakture/kredietnotas om (plus hul omkeringsjoernale); balansstaat: onderlinge saldo's op die einddatum uit die **grootboek-beheerlyne** van daardie fakture, kredietnotas en betalings (+ omkerings). **Nie** uit Leo se staat-kode nie: die E2E het gewys dat die staat 'n nietige faktuur heeltemal weglaat, ook as die nietigverklaring eers in 'n latere maand gepos is — dan sou November se grootboek-debiteur onge-elimineer bly. Die grootboek-weg stem altyd met die maatskappy se eie debiteure/krediteure ooreen. Verskille tussen verkoper- en koperkant word **gewys** (waarskuwing + eie lyn "Intercompany difference — investigate"), nooit weggesteek nie.
- Minderheidsbelang = (100% − eienaarskap) × filiaal se **eie** wins / netto bates. Geen ongerealiseerde wins of klandisiewaarde nie; die belegging van die moeder in filiale word **nie** outomaties geëlimineer nie (waarskuwing tot daar 'n handmatige balansstaat-eliminasie is).
- Handmatige eliminasies: 'pl' = een maand; 'bs' = staande vanaf 'n maand (opsioneel tot 'n maand). Gebalanseer, net kanselleer. Eie kapitaal in die balansstaat = rekeninge + kumulatiewe P&L (soos Leo s'n), so elke maatskappy balanseer.
- Groeppakke: dieselfde tabel en vriesreëls as maatskappypakke (`group_id`, maatskappy = moeder); e-pos aan eienaars van lede wat die hele groep kan sien.
- Groep-KPI's: net die finansies-verhoudings, sonder teikens (teikens is per maatskappy).
- KPI's word nooit gestoor nie: altyd regstreeks bereken uit die dashboard se eie syfers (Leo, Paytime, Assets, Charlie). Net 'n gepubliseerde pak vries hulle.
- 'n KPI word net gewys as die gebruiker die bron-afdeling mag sien (bv. loon-% net met payroll-toegang); KPI's wat nie eerlik bereken kan word nie (geen omset, geen voorraad, onvolledige payroll-maande) wys "—", nooit 'n valse 0.
- Debiteurdae gebruik debiteure (insl. BTW) teenoor omset (eksl. BTW) — lees effens hoog; die info-ikoon sê dit. Krediteurdae teen koste van verkope + bedryfsuitgawes (dienste-besighede het dikwels geen koste van verkope nie).
- Bedryfsbates/-laste volg Leo se `reporting_group` op rekeninge; 'n bankoortrekking tel as bedryfslas, maar "kontant" bly die netto bankposisie.
- Charlie stoor geen kosprys per verkoopreël nie, dus is daar **geen tilmarge-KPI** nie; voorraadomset/-dae kom uit Leo.
- Teikens geld vir die boekjaar wat die tydperk se einddatum bevat.
- Die waarskuwing-e-pos bevat **geen syfers nie** (net KPI-name + skakel), een e-pos per ontvanger; standaard-ontvangers = direkte rekenmeesters, praktykbestuurders, administrateurs en eienaars. Elke maand word een keer geëvalueer vanaf die maatskappy se "alert day" (standaard die 5de, 07:00 SAST).
- Begrotings: een begroting per maatskappy per boekjaar vir die hele maatskappy, plus opsioneel een per Leo-segment (tak/departement). Die dashboard en pakke vergelyk net met die **hele-maatskappy**-begroting; segmentbegrotings word op hul eie "Budget vs actual"-oortjie teen net daardie segment se inskrywings vergelyk.
- 'n Begroting begin altyd in die maatskappy se boekjaar-beginmaand (`companies.financial_year_end`), en word benoem volgens die **eindjaar** (FY2027 = Mrt 2026 – Feb 2027).
- Deel van 'n maand op die dashboard (bv. "maand tot datum") = die maand se begroting **pro rata per kalenderdag**. Die kaart se info-ikoon sê dit, en ook as die begroting net 'n deel van die tydperk dek.
- Teken soos Leo se P&L: inkomste en uitgawes albei positief in hul normale rigting; totale gaan deur Leo se eie `buildProfitLossTotals`. "Gunstig" = meer inkomste/wins of minder uitgawes as begroot.
- "Begin by verlede jaar + %" vul net die rooster in die blaaier se geheue; niks word gestoor tot op Save nie. Verstek: net rekeninge wat nog leeg is.
- 'n Begroting kan uitgevee word (die veranderingslog bly). Gepubliseerde pakke hou hul gevriesde begrotingsyfers.
- Verslagpakke: by publiseer word die syfers **gevries** (snapshot); 'n gepubliseerde pak kan net **onttrek** word (met rede), nooit verander of uitgevee nie. Regstelling = onttrek + nuwe pak.
- Die publiseer-e-pos bevat **geen syfers nie**, net 'n skakel; een e-pos per eienaar (hulle sien nie mekaar se adresse nie); ontvangers moet direkte `owner_viewer`/`business_owner`-lede van die maatskappy met 'n e-posadres wees.
- 'n Kliënt se eie `business_owner` (direk) lees pakke maar bou dit nie. 'n Praktyk-eienaar wat 'n kliënt **deur die praktyk** oopmaak (ook rol `business_owner`), mag bou.
- `owner_viewer` sien dieselfde Insights-afdelings as 'n besigheidseienaar (finansies, verkope, loontotale, HR, vloot), **behalwe dissiplinêre rekords**.
- `owner_viewer` mag die eie profiel en wagwoord verander (`PUT /api/users/me`) en 2FA instel.
- Kommentaar is een vlak diep (antwoord op 'n antwoord bly in dieselfde draad) en kan nie verander of uitgevee word nie.
- Herinnerings-e-posse is **opt-in per maatskappy**, sodat kliënte nie onverwags e-posse kry nie.
- Groep-aansig: net die gebruiker se **eie** lidmaatskappe (nooit 'n praktyk se kliënte nie), en gewone somme sonder intermaatskappy-eliminasie.
- Waardevermindering: 'n volle maand in die beginmaand, en geen waardevermindering in die maand van afskrywing nie.
- Dissiplinêre rekords word nooit ge-e-pos nie, en nooit uitgevee nie (net onttrek).

---

## 4. Reëls om te oudit (en hoe)

Elke reël het 'n "hoe om te toets". SQL is **net lees**: `node scripts/run-sql.js query "…"` vanuit `accounting-ecosystem/backend`.

### 4.1 Multi-tenant en toegang
| Reël | Toets |
|---|---|
| Elke HR- en Bates-ry hoort by een maatskappy, en die API kontroleer dat die werknemer, bate of dokument aan `req.companyId` behoort. | E2E: "other company → 404" in `hr_e2e`, `assets_e2e`, `assets_p2_e2e`. |
| HR stuur nooit salaris-, bank- of belastingvelde nie. | E2E `hr_e2e`: "no salary/bank/tax fields leak". |
| Dissiplinêre data is net vir `DISCIPLINARY_ROLES` (owner/admin). | E2E: accountant kry `disciplinary: null` en 403 op POST. |
| Leo-velde op bates, waardevermindering-runs en afskrywings vereis `JOURNALS.POST`. | E2E `assets_p2_e2e`: store_manager kry 403. |
| Payroll-syfers in Insights en die maatskappymotor vereis `PAYROLL.VIEW`. | E2E: store_manager sien geen people/payroll en geen motor nie. |
| RLS is aan op alle nuwe tabelle, sonder beleide. | SQL hieronder. |

```sql
-- RLS aan op alle HR/Bates-tabelle (moet 0 rye gee)
SELECT relname FROM pg_class
WHERE relkind='r' AND (relname LIKE 'hr\_%' OR relname='assets' OR relname LIKE 'asset\_%' OR relname='expiry_reminder_log')
  AND NOT relrowsecurity;
-- Die meter-view lek nie na anon nie (moet false wees)
SELECT has_table_privilege('anon','asset_current_meter','SELECT');
```

### 4.2 Lêers (POPIA)
| Reël | Toets |
|---|---|
| Buckets `hr-files` en `asset-files` is **privaat**; lêers maak net oop met 'n ondertekende URL van 5 minute. | E2E: "bucket … private", "signed URL serves original". |
| 'n Gestoorde lêer (pad, sha256, eienaar) kan nooit verander nie (DB-trigger). | E2E: "stored file path immutable". |
| Verwyder is net 'n sagte verwydering (`status='removed'`). | SQL: `SELECT status, count(*) FROM hr_documents GROUP BY 1;` |

### 4.3 Bates: meter, dienste en koste
| Reël | Toets |
|---|---|
| `asset_meter_readings` is die enigste bron van waarheid; brandstof- en diens-lesings word gekoppel (`source`, `source_id`). | SQL hieronder (geen weeslesings nie). |
| 'n Lesing mag nie terugloop nie en nie in die toekoms wees nie. | E2E `assets_e2e`. |
| 'n Diens met Stockton-onderdele kan nie uitgevee word nie. | E2E `assets_p2_e2e`. |
| Lopende koste = brandstof + dienste (insluitend onderdele) + hernuwings. Die aankoopprys tel nie. | `overviewService.fetchCostRows`. |

```sql
-- Gekoppelde lesings sonder hul brandstof-/diens-ry (moet 0 wees)
SELECT r.id FROM asset_meter_readings r
LEFT JOIN asset_fuel_logs f ON r.source='fuel' AND f.id=r.source_id
LEFT JOIN asset_service_logs s ON r.source='service' AND s.id=r.source_id
WHERE r.source IN ('fuel','service') AND f.id IS NULL AND s.id IS NULL;
```

### 4.4 Waardevermindering en afskrywing in Leo (die belangrikste)
| Reël | Toets |
|---|---|
| Hoogstens **een lewende inskrywing per bate per maand** (unieke indeks). | SQL A |
| Elke geposte inskrywing sit in 'n **geposte** Leo-joernaal, en die run-totaal = die som van sy inskrywings = die joernaal se debiete. | SQL B |
| Maande word die oudste eerste gepos; hoogstens een oop run (`running`/`failed`) per maatskappy. Aanvullende runs vir 'n reeds geposte maand mag (bate later bygevoeg; verwysing `DEP-YYYY-MM-2`). | E2E en indeks `uq_asset_dep_runs_one_open` |
| 'n Joernaal wat in Leo omgekeer is, maak sy inskrywings `reversed`, en die maand kan weer gepos word. | E2E "reversed October detected" |
| Opgehoopte waardevermindering ≤ koste − reswaarde. | SQL C |
| Afskrywingsjoernaal balanseer: Dt opgehoop + Dt clearing (opbrengs) = Kt koste ± wins/verlies. | SQL D |
| Ná 'n geposte afskrywing is die bate gesluit totdat die joernaal in Leo omgekeer word. | E2E "asset frozen while disposal is posted" |
| Begindatum, openingsaldo en bate-/opgehoopte rekening is gesluit sodra iets gepos is. | E2E "accumulated account frozen after posting" |

```sql
-- A: dubbele lewende inskrywings (moet 0 wees)
SELECT asset_id, period_key, count(*) FROM asset_depreciation_entries
WHERE status IN ('pending','posted') GROUP BY 1,2 HAVING count(*) > 1;

-- B: run vs inskrywings vs Leo-joernaal (moet 0 rye gee)
SELECT r.id, r.period_key, r.total, sum(e.amount) entries, j.status,
       (SELECT sum(debit) FROM journal_lines WHERE journal_id = r.journal_id) journal_debits
FROM asset_depreciation_runs r
JOIN asset_depreciation_entries e ON e.run_id = r.id AND e.status = 'posted'
LEFT JOIN journals j ON j.id = r.journal_id
WHERE r.status = 'posted'
GROUP BY r.id, j.status
HAVING j.status IS DISTINCT FROM 'posted' OR abs(r.total - sum(e.amount)) > 0.005
    OR abs(sum(e.amount) - (SELECT sum(debit) FROM journal_lines WHERE journal_id = r.journal_id)) > 0.005;

-- C: oor-gedepresieer (moet 0 wees)
SELECT a.id, a.purchase_cost, a.residual_value,
       a.opening_accumulated_depreciation + coalesce(sum(e.amount),0) accumulated
FROM assets a LEFT JOIN asset_depreciation_entries e ON e.asset_id = a.id AND e.status = 'posted'
GROUP BY a.id
HAVING a.opening_accumulated_depreciation + coalesce(sum(e.amount),0) > a.purchase_cost - a.residual_value + 0.005;

-- D: afskrywingsjoernale wat nie balanseer nie (moet 0 wees)
SELECT a.id, sum(l.debit) - sum(l.credit) diff FROM assets a
JOIN journal_lines l ON l.journal_id = a.disposal_journal_id
WHERE a.disposal_status = 'posted' GROUP BY a.id HAVING abs(sum(l.debit) - sum(l.credit)) > 0.005;

-- E: vasgevalle runs (moet 0 wees; "running" ouer as 30 min word deur die runner opgeruim)
SELECT id, company_id, period_key, status, error FROM asset_depreciation_runs
WHERE status IN ('running','failed');
```

### 4.5 Stockton-onderdele
| Reël | Toets |
|---|---|
| Voorraad beweeg net deur `adjustStockTx` (source `asset_service` / `asset_service_return`). | SQL hieronder |
| Uitgereikte onderdeel = een uitgang; teruggestuur = een terugkeer. | E2E "stock 100 → 99 … restored" |

```sql
-- Elke onderdeel het sy waardasie-beweging(s) (moet 0 rye gee)
SELECT p.id, p.status,
  (SELECT count(*) FROM stock_valuation_movements v WHERE v.source_type='asset_service' AND v.source_id=p.id::text) issued,
  (SELECT count(*) FROM stock_valuation_movements v WHERE v.source_type='asset_service_return' AND v.source_id=p.id::text) returned
FROM asset_service_parts p
WHERE (SELECT count(*) FROM stock_valuation_movements v WHERE v.source_type='asset_service' AND v.source_id=p.id::text) <> 1
   OR (p.status='returned') <> ((SELECT count(*) FROM stock_valuation_movements v WHERE v.source_type='asset_service_return' AND v.source_id=p.id::text) = 1);
```

### 4.6 Insights
| Reël | Toets |
|---|---|
| Die loonsyfers is **gelyk aan Paytime se eie 12-maande-verslag** (net gefinaliseerde snapshots; koste vir die maatskappy = bruto + UIF werkgewer + SDL). | `scripts/e2e/payroll_parity.js` (net lees; vergelyk elke maand tot op die sent). |
| Die groep sluit net die gebruiker se eie lidmaatskappe in; dieselfde 4 hekke as `requireModule('insights')`; elke syfer per maatskappy-rol. | E2E `insights_e2e` |
| As die people- of fleet-afdeling faal, bly finansies en verkope werk. | `overviewService.buildOverview` (`safe()`) |

### 4.6b Insights-verslagpakke en die lees-alleen eienaar
| Reël | Toets |
|---|---|
| `owner_viewer` bereik **net** die gewitlyste API's; alles anders gee 403 `READ_ONLY_ROLE`, nog voor die roete loop. | `tests/insights-packs.test.js` + E2E `insights_packs_e2e` (`/api/payroll/…` → 403) |
| `owner_viewer` kan net Insights via SSO oopmaak. | E2E (sso-launch payroll → 403, insights → 200) |
| `owner_viewer` is in geen ander toestemming nie. | Unit-toets loop deur die hele `PERMISSIONS`-kaart |
| Net `business_owner`/`practice_manager`/`administrator`/`accountant`/super admin mag `owner_viewer` toeken (anders kan bv. 'n winkelbestuurder so finansies lees). | Unit-toets `canManageRole` |
| Gepubliseerde pak = bevrore: geen wysiging of skrapping nie, net onttrek; onttrek is finaal. | DB-sneller `insights_report_packs_guard` (E2E toets dit verby die API) |
| Kommentaar kan nie verander of uitgevee word nie. | DB-sneller `insights_pack_comments_guard` |
| Gevriesde syfers = die regstreekse paneelbord vir dieselfde tydperk op die oomblik van publiseer. | E2E vergelyk die finansies-KPI's |
| Konsepte is net vir bouers sigbaar. | E2E (eienaar kry 404 op 'n konsep) |

```sql
-- Gepubliseerde/onttrekte pakke sonder snapshot (moet 0 wees)
SELECT id, company_id FROM insights_report_packs WHERE status <> 'draft' AND snapshot IS NULL;
-- Kommentaar op 'n pak van 'n ander maatskappy (moet 0 wees)
SELECT c.id FROM insights_pack_comments c JOIN insights_report_packs p ON p.id = c.pack_id WHERE p.company_id <> c.company_id;
-- Kommentaar op konsepte (moet 0 wees)
SELECT c.id FROM insights_pack_comments c JOIN insights_report_packs p ON p.id = c.pack_id WHERE p.status = 'draft';
-- Antwoorde wat na 'n ander pak wys (moet 0 wees)
SELECT c.id FROM insights_pack_comments c JOIN insights_pack_comments p ON p.id = c.parent_id WHERE p.pack_id <> c.pack_id;
-- owner_viewer-lidmaatskappe met app-beperkings anders as Insights (inligting; die bediener dwing in elk geval af)
SELECT user_id, company_id, apps_access FROM user_company_access WHERE role = 'owner_viewer' AND apps_access IS NOT NULL AND NOT (apps_access <@ ARRAY['insights']::text[]);
```

### 4.6c Insights-begrotings
| Reël | Toets |
|---|---|
| Net rekenmeester/praktyk/besigheidseienaar/super admin lê vas; `owner_viewer`, winkelbestuurder, payroll_admin, kassier nie. | `tests/insights-budgets.test.js` + E2E `insights_budgets_e2e` |
| Begrotings lees = `GL_REPORTS.VIEW`; `owner_viewer` lees soos 'n eienaar. | Unit-toets + E2E |
| "Werklik" = Leo se P&L vir dieselfde datums (geen eie berekening). | E2E vergelyk "actual to date" met die dashboard se Leo-syfers vir die boekjaar tot datum |
| Begrotingslyne net op inkomste-/uitgaweverekeninge van dieselfde maatskappy. | DB-sneller `insights_budget_lines_company_chk` + API-validering |
| Een begroting per maatskappy + boekjaar + segment. | Unieke indeks `uq_insights_budgets_year` |
| Elke verandering word gelog; die log kan nie verander of uitgevee word nie (oorleef 'n uitgeveede begroting). | DB-sneller `insights_budget_changes_guard` |
| Pakke vries die begroting; latere begrotingswysigings verander nie 'n gepubliseerde pak nie. | E2E |
| Deeltydse maande pro rata per dag. | Unit-toets `monthShare` + E2E (helfte van 'n maand) |

```sql
-- Begrotingslyne waarvan die maatskappy nie by die begroting pas nie (moet 0 wees)
SELECT l.id FROM insights_budget_lines l JOIN insights_budgets b ON b.id = l.budget_id WHERE b.company_id <> l.company_id;
-- Begrotingslyne op rekeninge van 'n ander maatskappy of wat nie inkomste/uitgawe is nie (moet 0 wees)
SELECT l.id FROM insights_budget_lines l JOIN accounts a ON a.id = l.account_id WHERE a.company_id <> l.company_id OR a.type NOT IN ('income','expense');
-- Segmentbegrotings op 'n segment van 'n ander maatskappy (moet 0 wees)
SELECT b.id FROM insights_budgets b JOIN coa_segment_values v ON v.id = b.segment_value_id JOIN coa_segments s ON s.id = v.segment_id WHERE s.company_id <> b.company_id;
-- Begrotings wat nie in die maatskappy se boekjaar-beginmaand begin nie (inligting; die API dwing dit by skep af)
SELECT b.id, b.company_id, b.fy_start, c.financial_year_end FROM insights_budgets b JOIN companies c ON c.id = b.company_id;
-- Lyne sonder 'n ooreenstemmende log-ry (inligting: elke gestoorde sel behoort 'n 'line'-ry te hê)
SELECT l.id FROM insights_budget_lines l WHERE NOT EXISTS (SELECT 1 FROM insights_budget_changes c WHERE c.budget_id = l.budget_id AND c.account_id = l.account_id AND c.month_index = l.month_index AND c.event = 'line');
```

### 4.6d Insights-sleutelverhoudings (KPI's)
| Reël | Toets |
|---|---|
| KPI-waardes = die dashboard se eie kaarte (bruto marge = kaart; debiteurdae = debiteure ÷ omset × dae). | E2E `insights_kpis_e2e` |
| Teikens stel: rekenmeester/praktyk/besigheidseienaar/super admin; `owner_viewer` lees net. | `tests/insights-kpis.test.js` + E2E |
| Waarskuwingsvlak aan die regte kant van die teiken (hoër-is-beter: ≤ teiken; laer-is-beter: ≥ teiken). | Unit-toets `validateTarget` + E2E |
| Afgeskakelde KPI's wys nêrens nie. | E2E |
| Die KPI-log kan nie verander of uitgevee word nie. | DB-sneller `insights_kpi_changes_guard` |
| Een geëvalueerde waarskuwing per maatskappy per maand; e-pos sonder syfers. | Unieke indeks `uq_insights_kpi_alert_sent` + unit-toets `renderAlert` + E2E (stub) |
| Pakke vries net KPI's van die gekose afdelings, met hul status op daardie oomblik. | Unit-toets `filterForSections` + E2E |

```sql
-- Teikens met 'n onbekende KPI-sleutel (vergelyk met kpiLibrary.js; inligting)
SELECT DISTINCT kpi_key FROM insights_kpi_targets ORDER BY 1;
-- Teikens wat nie in die maatskappy se boekjaar-beginmaand begin nie (inligting)
SELECT t.company_id, t.kpi_key, t.fy_start, c.financial_year_end FROM insights_kpi_targets t JOIN companies c ON c.id = t.company_id;
-- Maatskappye met waarskuwings aan, en aan wie (inligting: leeg = standaard-rolle)
SELECT company_id, alert_day, alert_recipients FROM insights_kpi_settings WHERE alerts_enabled;
-- Meer as een gestuurde waarskuwing per maatskappy per maand (moet 0 wees)
SELECT company_id, period_month, COUNT(*) FROM insights_kpi_alert_log WHERE status = 'sent' GROUP BY 1, 2 HAVING COUNT(*) > 1;
-- Mislukte waarskuwings die afgelope 60 dae (inligting)
SELECT company_id, period_month, error, created_at FROM insights_kpi_alert_log WHERE status = 'failed' AND created_at > NOW() - INTERVAL '60 days';
```

### 4.6e Insights-groepe en konsolidasie
| Reël | Toets |
|---|---|
| Elke maatskappykolom = daardie maatskappy se eie Leo-P&L. | E2E `insights_groups_e2e` (vs `/overview`) + unit-toets met gemockte Leo |
| Onderlinge verkope/aankope en saldo's word geëlimineer; die groep balanseer. | `tests/insights-groups.test.js` (A verkoop aan B: groepomset 8 000, netto 7 500, minderheid 800, balanseer) |
| Minderheid = (100% − %) × filiaal se eie wins / netto bates. | Unit-toets + E2E |
| Sien = toegang + Insights + finansies-rol in **elke** lid; bestuur = pak-bou-rol in elke lid. | Unit-toets + E2E (owner_viewer van een lid sien nie; met albei: lees-alleen) |
| Handmatige eliminasie gebalanseer, regte rekeningsoort, lede-maatskappye; nooit verander/uitgevee nie. | DB-snellers `insights_group_elims_guard`, `…_lines_guard`, `…_balanced` (by COMMIT) + E2E |
| Groeppakke verskyn nooit in 'n maatskappy se paklys nie (en omgekeerd); `group_id` is bevrore. | Unit-toets (scoped) + E2E + pak-sneller |

```sql
-- Handmatige eliminasies wat nie balanseer nie (moet 0 wees)
SELECT e.id FROM insights_group_eliminations e JOIN insights_group_elimination_lines l ON l.elimination_id = e.id GROUP BY e.id HAVING SUM(l.debit) <> SUM(l.credit) OR COUNT(*) < 2;
-- Eliminasielyne op 'n maatskappy wat nie (meer) in die groep is nie (inligting: word oorgeslaan met 'n waarskuwing)
SELECT l.id, e.group_id, l.company_id FROM insights_group_elimination_lines l JOIN insights_group_eliminations e ON e.id = l.elimination_id
 WHERE e.status = 'active' AND NOT EXISTS (SELECT 1 FROM insights_group_members m WHERE m.group_id = e.group_id AND m.company_id = l.company_id);
-- Groepe waarvan die moeder nie 'n lid op 100% is nie (moet 0 wees)
SELECT g.id FROM insights_groups g LEFT JOIN insights_group_members m ON m.group_id = g.id AND m.company_id = g.parent_company_id WHERE m.id IS NULL OR m.ownership_pct <> 100;
-- Groeppakke waarvan die maatskappy nie die groep se moeder is nie (moet 0 wees)
SELECT p.id FROM insights_report_packs p JOIN insights_groups g ON g.id = p.group_id WHERE p.company_id <> g.parent_company_id;
-- Lede met Insights af (inligting: die groep word dan vir nie-super-gebruikers onsigbaar)
SELECT m.group_id, m.company_id FROM insights_group_members m JOIN companies c ON c.id = m.company_id WHERE NOT ('insights' = ANY(c.modules_enabled));
```

### 4.6f Insights-vooruitskatting en kommentaar (Fase 5)
| Reël | Toets |
|---|---|
| Kontant nou = die dashboard se netto bankposisie; elke week: sluit = open + in − uit. | E2E `insights_forecast_e2e` + unit-toets |
| Klantontvangste + ná 13 weke + twyfelagtig = alle oop klantfakture; verskaffers net so. | E2E (teen SQL) + unit-toets |
| Ritme: maandeliks / weekliks / elke 2de maand / eenmalig word reg herken. | `tests/insights-forecast.test.js` |
| 3-rigting: opening en elke maand balanseer; kontantvloei-sluiting = balansstaat-kontant. | Unit-toets + E2E |
| Eie lyne net in hul scenario's; nooit uitgevee nie; log net-byvoeg. | DB-snellers `insights_forecast_lines_guard`, `insights_forecast_changes_guard` + E2E |
| Lae-kontant-e-pos: opt-in, een keer per week, geen bedrae nie. | Unit-toets + E2E (stub-sender) |
| Kommentaar-oorskrywing met 'n getal wat nie in die feite is nie, word geblokkeer. | Unit-toets + E2E |
| Pak vries die vooruitskatting (soos by publiseer, base) + kommentaar; groeppak vries die groep se 13 weke. | E2E |

```sql
-- Eie lyne met 'n onbekende soort / scenario of leë bedrag (moet 0 wees — CHECK-beperkings)
SELECT id FROM insights_forecast_lines WHERE amount <= 0 OR NOT (scenarios <@ ARRAY['base','best','worst']) OR cardinality(scenarios) = 0;
-- Lyne/instellings wat aan albei of geen van maatskappy en groep behoort (moet 0 wees)
SELECT id FROM insights_forecast_lines WHERE (company_id IS NULL) = (group_id IS NULL)
UNION ALL SELECT id FROM insights_forecast_settings WHERE (company_id IS NULL) = (group_id IS NULL);
-- Groepinstellings met 'n lae-kontant-e-pos (moet 0 wees)
SELECT id FROM insights_forecast_settings WHERE group_id IS NOT NULL AND (alerts_enabled OR min_cash IS NOT NULL);
-- Meer as een gestuurde lae-kontant-e-pos per maatskappy per week (moet 0 wees)
SELECT company_id, week_start FROM insights_forecast_alert_log WHERE status = 'sent' GROUP BY 1, 2 HAVING COUNT(*) > 1;
-- Kommentaar-oorskrywings wat gewys word maar 'n geblokkeerde merk het (moet 0 wees)
SELECT id FROM insights_commentary WHERE ai_status = 'done' AND ai_text LIKE '[blocked:%';
-- Opt-in lae-kontant-e-posse (inligting)
SELECT company_id, min_cash, alert_recipients FROM insights_forecast_settings WHERE alerts_enabled;
```

### 4.6g Insights Fase 6 — spoed, kontrolelys, Wolfie
| Reël | Toets |
|---|---|
| Die vinniger dashboard gee **presies** Leo se syfers (P&L, rekening-inskrywings, saldo's, maand-einde-reeks, tendens) — ook vir 'n tydperk middel in 'n maand en met 'n omkering. | `tests/insights-speed.test.js` (ou pad = nuwe pad) + E2E `insights_speed_e2e` (regte SQL teen `fetchAccountBalances` in 51 + 61) |
| Payroll-totale uit 6 velde = uit die hele payslip. | Unit-toets + E2E |
| Kontrolelys: 7 stappe, self afgemerk uit bestaande data, net vir opstellers (nie owner_viewer nie). | `tests/insights-phase6.test.js` + E2E |
| Wolfie se artikels noem net knoppies/opskrifte wat regtig op die Insights-bladsy is. | `tests/insights-phase6.test.js` |

Spoed (gemeet 2026-12-02 vanaf Ruan se rekenaar, ~185 ms per databasis-rondte; net-lees): maatskappy 7 (grootste regte grootboek, 1 943 lyne) dashboard **16–36 s → ~2 s**; vooruitskatting 1–3 s. Die databasis self loop die lyne-navraag in ~4 ms — die tyd was rondtes + elke lyn oordra. Nou: finansies = 3 versoeke (rekeninge + 2 SQL-somme) i.p.v. ~15; afdelings loop saam; People haal 6 payslip-velde i.p.v. die hele JSON.

```sql
-- Wolfie se artikels (inligting): hoeveel DRAFT / APPROVED per taal
SELECT status, language, COUNT(*) FROM sean_knowledge_items WHERE domain = 'INSIGHTS_HELP' AND layer = 'APP_HELP' GROUP BY 1, 2 ORDER BY 1, 2;
-- Vrae aan Wolfie sonder 'n artikel (om nuwe artikels te skryf)
SELECT question, language, created_at FROM sevco_help_questions WHERE app = 'insights' AND status = 'unmatched' ORDER BY created_at DESC LIMIT 50;
```

### 4.6h Insights Fase 7 — groepe klaar
| Reël | Toets |
|---|---|
| Elke lid se kolom = Leo se eie syfers (nou in die databasis opgetel). | E2E `insights_groups_p7_e2e` (teen ou elke-lyn-pad) + Fase 4-unit-toets (onveranderde groepsyfers) |
| Groepbegroting = som van die begrote lede, teen hul eie syfers; die res genoem. | `tests/insights-groups-p7.test.js` + E2E |
| Groepteikens: net finansies; status groen/oranje/rooi; nie-finansies-teiken geweier. | Unit-toets + E2E |
| Groep-3-rigting balanseer elke maand, ook met 'n ongelyke onderlinge paar. | Unit-toets + E2E |
| Groep-e-posse: opt-in, een keer per tydperk, geen bedrae. | E2E (stub-sender) |
| Groeppak vries verhoudings (met status), begroting, kommentaar en die 12-maande-vooruitskatting. | E2E |

```sql
-- Meer as een gestuurde groep-e-pos per groep + soort + tydperk (moet 0 wees)
SELECT group_id, kind, period_key FROM insights_group_alert_log WHERE status = 'sent' GROUP BY 1, 2, 3 HAVING COUNT(*) > 1;
-- Groepteikens vir 'n nie-finansies-verhouding (moet 0 wees — die app weier dit)
SELECT t.id, t.kpi_key FROM insights_group_kpi_targets t WHERE t.kpi_key NOT IN ('gross_margin_pct','net_margin_pct','opex_ratio_pct','revenue_growth_pct','debtor_days','creditor_days','stock_days','current_ratio','quick_ratio','cash_runway_months','interest_cover');
-- Opt-in groep-e-posse (inligting)
SELECT 'kpi' AS kind, group_id FROM insights_group_kpi_settings WHERE alerts_enabled
UNION ALL SELECT 'cash', group_id FROM insights_forecast_settings WHERE group_id IS NOT NULL AND alerts_enabled;
```

### 4.6i Insights Fase 8 — eienaar-ervaring
| Reël | Toets |
|---|---|
| Drill-down: die rekeninge tel op tot die kaart (Leo se P&L-groepering, bank netto met oortrokke rekening). | `tests/insights-phase8.test.js` + E2E `insights_phase8_e2e` (teen `/overview`) |
| Drill-down: owner_viewer mag; store_manager nie; 'n ander maatskappy se rekening = 404. | E2E |
| Net lewendige syfers word ingezoem; 'n bevrore pak nie. | frontend (`markDrillable(!notes)`) |
| Outomatiese pak is 'n **konsep**, gemerk `auto_drafted`, een per maand, nie as daar reeds 'n pak vir die maand is nie; die eienaar sien dit nie. | E2E |
| Eienaar-e-pos en "konsep gereed"-e-pos bevat geen bedrae nie. | Unit-toets + E2E |

```sql
-- Meer as een outomatiese konsep / eienaar-e-pos per maatskappy per maand (moet 0 wees)
SELECT company_id, kind, period_month FROM insights_pack_automation_log WHERE status IN ('created','sent') GROUP BY 1, 2, 3 HAVING COUNT(*) > 1;
-- Outomaties gemaakte pakke wat (sonder 'n mens) gepubliseer is — moet 0 wees: published_by moet 'n mens wees
SELECT id FROM insights_report_packs WHERE auto_drafted AND status <> 'draft' AND published_by_user_id IS NULL;
-- Opt-in outomatisering (inligting)
SELECT company_id, auto_draft_enabled, auto_draft_day, owner_summary_enabled, owner_summary_day FROM insights_pack_automation WHERE auto_draft_enabled OR owner_summary_enabled;
```

### 4.7 Herinnerings-e-posse
| Reël | Toets |
|---|---|
| Opt-in per maatskappy (`asset_settings.reminders_enabled`, standaard af). | `SELECT company_id FROM asset_settings WHERE reminders_enabled;` |
| Hoogstens een gestuurde e-pos per maatskappy per dag. | Unieke indeks `uq_expiry_reminder_once_a_day` |
| Geen dissiplinêre items nie. | `reminderService.collectItems` (`includeDisciplinary: false`) |

### 4.8 Algemene ecosysteemreëls (CLAUDE.md)
- Part D: geen besigheidsdata in blaaierberging nie. Die frontends lees net hul token (`hr_token`, `assets_token`, `insights_token`).
- Part E: geen Paytime-lêer verander nie; Paytime word net gelees.
- Part F: superusers sien alle teëls (`isSuperAdmin` deur `requireModule`); Coaching onaangeraak.
- Part H: elke nuwe app moet aan wees op maatskappy 51 (`hr` en `assets` is aan).

---

## 5. Toetse en E2E

Unit-toetse (`backend/tests/`):
- `hr-phase1.test.js`
- `assets-phase1.test.js`
- `assets-phase2.test.js`
- `insights-people-fleet-group.test.js`
- `insights-packs.test.js` (gewitlys, rol-opstelling, pak-validering, e-pos sonder syfers, PDF)
- `insights-budgets.test.js` (datums en boekjaar-etiket, pro rata, Leo-groepering, afwykings, selvalidering, toegang, dashboard-begroting met gemockte DB, PDF)
- `insights-phase8.test.js` (drill-down tel op tot elke kaart, rekeninge sonder sub-tipe, bank netto, outomatisering-validering, e-posse sonder bedrae)
- `insights-groups-p7.test.js` (groepbegroting, groepteikens + status, nie-finansies-teiken geweier, groepfeite, groep-3-rigting balanseer met ongelyke onderlinge paar)
- `insights-speed.test.js` (ou vyf-navraag-pad = nuwe SQL-som-pad vir 3 tydperke incl. middel-van-maand + omkering; payroll 6 velde = hele payslip)
- `insights-phase6.test.js` (kontrolelys, Wolfie-opstelling, artikels pas by die bladsy)
- `insights-forecast.test.js` (13-week-blokke, ritme-herkenning, fakture + scenario's, eie lyne, 13-week-ketting, groepsom, 3-rigting balanseer elke maand, validering, kommentaarfeite + getal-kontrole, lae-kontant-e-pos sonder bedrae, toegang, PDF's)
- `insights-groups.test.js` (volledige konsolidasie teen gemockte Leo: eliminasies, minderheid, balanseer; balansstaat-lyne, eliminasie-datums, lede- en eliminasie-validering, toegang, pakke gemeng nie, groep-PDF)
- `insights-kpis.test.js` (biblioteek volledig, elke formule, null-gevalle, groen/oranje/rooi, teikenvalidering, sigbaarheid per afdeling, pak-filter, balansgroepe + oortrekking, maandeinde-reeks, e-pos sonder syfers, toegang, PDF)

Volle suite: `npm test` (1959 het geslaag op 2026-12-02, ná Fase 8). Lint: `npm run lint` (0 foute).

E2E-skripte (`backend/scripts/e2e/`). Loop dit vanuit `accounting-ecosystem/backend`. Hulle bou 'n mini-Express-app met dieselfde middleware-ketting as `server.js`:

| Skrip | Skryf? | Laaste resultaat |
|---|---|---|
| `node scripts/e2e/hr_e2e.js` | ja, **net in 51** (tydelik word gebruiker 39 'n accountant; dit word herstel) | 29/29 |
| `node scripts/e2e/assets_e2e.js` | ja, net in 51 | 41/41 |
| `node scripts/e2e/assets_p2_e2e.js` | ja, net in 51: **pos en keer regte Leo-joernale om**, trek en besorg Stockton-voorraad terug, en sit tydelik 'n Paytime-motor-ry in (word verwyder) | 35/35 |
| `node scripts/e2e/insights_e2e.js` | nee (net lees; groep oor gebruiker 1 se maatskappye) | 18/18 |
| `node scripts/e2e/payroll_parity.js` | nee (net lees) | presies |
| `node scripts/e2e/insights_packs_e2e.js` | ja, net in 51: skep 'n toets-`owner_viewer` (fiktiewe e-pos; word aan die einde gedeaktiveer), publiseer en onttrek 'n toetspak (bly, want gepubliseerde pakke is onuitveebaar), stuur **geen** regte e-pos nie (stub) | **47/47 op 2026-12-01** (toetsgebruiker 47 gedeaktiveer; 3 onttrekte toetspakke bly in 51 — 2 van herlope terwyl die script self reggemaak is) |
| `node scripts/e2e/insights_groups_ic_e2e.js . 61` | ja, net in 51 + 61: gekoppelde kliënt (51→61) en verskaffer (61→51) — bly; pos 'n R1 000 + BTW onderlinge faktuur deur **Leo se eie roetes** aan albei kante, toets die outomatiese eliminasie, en verklaar albei dan deur Leo nietig (omkeringsjoernale bly, soos in die regte lewe) | **19/19 op 2026-12-01** (het 'n regte fout in die ontwerp gevind: saldo's moet uit die grootboek kom, nie die staat nie — reggemaak) |
| `node scripts/e2e/insights_phase8_e2e.js` | Ja, **net in 51** (weier as 51 reeds outomatisering of 'n pak vir verlede maand het): drill-down, outomatiese konsep (aan die einde uitgevee), eienaar-e-pos via stub; outomatisering-ry + log skoongemaak | **28/28** op 2026-12-02 (eerste lopie) |
| `node scripts/e2e/insights_groups_p7_e2e.js` | Ja, **net sandboxes 51 + 61**: toetsgroep (gedeaktiveer aan die einde), groepteikens/-instellings/-vooruitskattingsinstellings + alert-log skoongemaak, 1 onttrekte groeppak, log bly. E-pos = stub | **26/26** op 2026-12-02 (eerste lopie) |
| `node scripts/e2e/insights_speed_e2e.js` | **Net lees**, sandboxes 51 + 61: nuwe finansie-pad = Leo se eie pad vir 3 tydperke, payroll slank = vol, kontrolelys, tye. Skryf niks | **12/12** op 2026-12-02 |
| `node scripts/e2e/insights_forecast_e2e.js` | Ja, **net in sandboxes 51 + 61** (weier as 51 reeds vooruitskatting-instellings/-lyne het): toetslyne (verwyder, bly gelog), 1 onttrekte pak + 1 onttrekte groeppak, 1 gedeaktiveerde toetsgroep; 51 se instellings, lae-kontant-log en kommentaar-rye word skoongemaak. E-pos = stub | **56/56** op 2026-12-01 (eerste lopie) |
| `node scripts/e2e/insights_groups_e2e.js . <2de TEST-maatskappy> [--live-read]` | Deel A ja, **net in sandboxes** (51 + 'n tweede aktiewe maatskappy met "TEST" in die naam; weier anders): toetsgroep (gedeaktiveer aan die einde), eliminasies (gekanselleer), 1 onttrekte groeppak, log bly. Deel B (opsioneel) **net lees**: konsolideer maatskappye 1+2 in die geheue (regte gekoppelde paar), druk net slaag/druip | **50/50 op 2026-12-01** (met 61 = TEST 2; live-read: skakels tussen 1 en 2 gevind, maar geen geposte onderlinge fakture nie — dus 0 om te elimineer; konsolidasie balanseer; niks gestoor nie). Toetsgroepe 1–3 bly gedeaktiveer in 51+61 |
| `node scripts/e2e/insights_kpis_e2e.js` | ja, net in 51: stel teikens/instellings en herstel dit aan die einde (geen teikens, alle KPI's aan, waarskuwings af); weier as 51 reeds teikens het; waarskuwing-e-pos met 'n **stub** (geen regte e-pos), sy log-rye word verwyder; 1 onttrekte toetspak bly; die KPI-log bly (onveranderlik) | **33/33 op 2026-12-01** (eerste lopie; 51 herstel: 0 teikens, alle KPI's aan, waarskuwings af, 0 e-poslog-rye; 7 log-rye + 1 onttrekte toetspak bly; toetsgebruiker gedeaktiveer) |
| `node scripts/e2e/insights_budgets_e2e.js` | ja, net in 51: skep 'n begroting vir 51 se **huidige** boekjaar (weier as daar reeds een is), toets dit teen Leo, vries dit in 'n toetspak (onttrek; bly), en vee die begroting uit. Die veranderingslog bly (onveranderlik). Heraktiveer en deaktiveer weer die toets-`owner_viewer` | **37/37 op 2026-12-01** (eerste lopie; begroting uitgevee, 29 log-rye bly, 1 onttrekte toetspak bly in 51, toetsgebruiker gedeaktiveer) |

Let wel:
- Plaaslik wys `DATABASE_URL` na 'n ander databasis. Die skripte wat Leo se pg-pool nodig het, stel `ACCOUNTING_DATABASE_URL = SUPABASE_DB_URL` in hul eie proses. Render word nie geraak nie.
- `assets_p2_e2e` roep `runScheduled()`. Dit gaan oor **alle** maatskappye met gekoppelde bates. Op 2026-12-01 was dit net 51. Kontroleer dit eers by 'n regte oudit: `SELECT DISTINCT company_id FROM assets WHERE depreciation_method <> 'none';`

Toetsdata wat in 51 gelos is: bates 1–12 (sommige verkoop of ontkoppel), toets-clearing-rekening **9990** (id 1235), en waardevermindering- en afskrywingsjoernale in 51 se Leo (sommige omgekeer). Die skeduleerder sal elke maand voortgaan om die gekoppelde toetsbates in 51 te depresieer. Dit is so bedoel, maar skakel `auto_depreciation` in 51 se Settings af as dit pla.

---

## 6. Bekende bevindings (oop)

| # | Bevinding | Ernstigheid | Status |
|---|---|---|---|
| **L1** | **Leo `JournalService.getJournalWithLines` gee 0 lyne terug.** Die PostgREST-select embed `coa_segment_values!segment_value_id`, maar die vreemde sleutel `journal_lines.segment_value_id → coa_segment_values` **bestaan nie**; die navraag faal stil. Dit word gebruik deur `GET /api/accounting/journals/:id` en ander roetes in `journals.js` en `bank.js:2019`, so die joernaal-detail in Leo kan leeg wys. `segment_value_id` is tans orals NULL. | Hoog (Leo-skerm) | **REGGEMAAK 2026-12-01**: embed verwyder; segmentname word apart opgesoek; foute word nie meer ingesluk nie. Live bevestig op co 51 (joernale 3008–3010 gee hul lyne). Kontrole: `GET /api/accounting/journals/:id` moet lyne wys |
| P1 | Die Insights-loonsom is 'n **kopie** van Paytime se `reports.js`-reëls (daardie lêer is stabiliteit-gesluit). Pariteit is bewys, maar daar is twee kopieë. | Medium | Haal 'n gedeelde helper uit by die volgende goedgekeurde Paytime-taak |
| S1 | Stockton pos nie na Leo nie, dus pos onderdele ook nie (voorraad → herstelkoste). | Medium | Ontwerp saam met Stockton en Leo |
| A1 | Diensskedule: as die enigste gekoppelde diens uitgevee word, bly die skedule se "laaste diens" op daardie datum. | Laag | Stoor die handmatige basislyn apart as dit verwar |
| A2 | Die SARS-tydperke is voorstelle (vrag- en masjinerie-tydperke wissel, en artikel 12C-toelaes is anders). | Laag | 'n Accountant moet die waardes bevestig |
| F1 | `openForm()` is gekopieer in `frontend-hr/js/hr.js` en `frontend-assets/js/assets.js`. | Laag | Gedeelde frontend-lib wanneer 'n gedeelde statiese pad bestaan |
| G1 | Die groep-aansig elimineer nie intermaatskappy-transaksies nie (die bladsy sê dit). | Inligting | Wanneer 'n kliëntgroep gekonsolideerde state vra |

---

## 7. Nog oop (TODO)

1. **Commit Bates Fase 2** (migrasies 194 en 195 is reeds gelaai), plus die E2E-skripte in `scripts/e2e/` en hierdie gids.
2. ~~**L1 Leo-joernaallyne**~~: reggemaak 2026-12-01.
3. Visuele kontrole in die blaaier ná die deploy: HR, Assets (insluitend die Depreciation- en Settings-oortjies) en Insights (People, Fleet, Group).
4. **Desktop-app / installeer-banier** (Ruan 2026-12-01):
   - Die Paytime-banier (`frontend-payroll/company-dashboard.html` ~r.1056) het net "Later" en kom by elke laai op. Voeg "Moenie weer vra nie" by, plus "Installeer"-opsies in elke app se Settings.
   - Bou die offline desktop-app later op **alle** apps, ook Leo (sit dit op Leo se to-do), en laat dit sinkroniseer volgens **Checkout Charlie se offline-reëls**.
   - **Eers oudit:** Paytime se bestaande service worker ("offline changes synced") moet teen Part D getoets word (geen besigheidsdata in die blaaier of IndexedDB nie).
5. HR Fase 2:
   - self-diens vir werknemers (payslips, verlofaansoeke; `employees.user_id` bestaan);
   - verlof moet deur Paytime se eie verlof-logika gaan;
   - aanstelling-kontrolelyste.
6. Bates: Stockton → Leo-pos (S1); per tipe voorgestelde Leo-rekeninge.
7. Insights:
   - gedeelde payroll-helper (P1);
   - intermaatskappy-eliminasie (G1);
   - "Commander"-naam later, volgens die bestaande plan.
   - Pakke: kennisgewing aan die rekenmeester as 'n eienaar 'n vraag vra (nou net sigbaar in die pak se kommentaartelling);
   - pakke: "syfers het sedert publiseer verander"-waarskuwing (vergelyk snapshot met regstreeks);
   - pakke: Excel-uitvoer (nie gevra in Fase 2 nie);
   - ~~Insights Fase 3: begrotings~~ gebou 2026-12-01 (migrasie 197 gelaai, E2E 37/37).
   - ~~Fase 3b: KPI-biblioteek + algemeen/kleinhandel-pakke~~ gebou 2026-12-01 (migrasie 198 gelaai, E2E 33/33).
   - KPI's later: hotelpak (RevPAR/ADR/besetting) sodra die hotel-PMS bestaan; vervaardigingspak (Stockton-werkorders — eers die bekende voltooiings-fout); tilmarge as Charlie kospryse per reël stoor; eie formules (nie gekies nie); maandelikse teikens vir seisoensbesighede.
   - begrotings: Excel/CSV-invoer (nie gekies nie); segmentkeuse op die dashboard; 'n tweede "hersiene" begroting per jaar; begroting vir balansstaat/kontantvloei.
8. Die hotel-onderhoudsprogram bly apart; niks om te doen tensy Ruan dit vra nie.
9. Insights Fase 4 later: valuta-omskakeling (al 58 maatskappye is tans ZAR); ongerealiseerde wins op voorraad tussen groepmaatskappye; klandisiewaarde/verkrygingsdatum; groep-KPI-teikens; groepbegrotings; outomatiese eliminasie van onderlinge lenings (nou handmatig).
10. **Gereed vir kliënte (Deel J) — Insights: AMPER.** Blokkeerders (pryse is **nie** een nie: Ruan 2026-12-01, pryse gaan nie in kode nie): (b) visuele blaaier-kontrole van pakke, begrotings, KPI's en groepe ná deploy nooit gedoen nie; (c) help-artikels vir Insights (soos Pip/Lenny) bestaan nie; (d) spoed van die dashboard op 'n groot maatskappy nie gemeet nie; (e) hang af van Leo, wat self AMPER is (sien Leo se blokkeerders).
11. Insights Fase 5 later: 3-rigting + lae-kontant-e-pos vir groepe; kommentaar vir groepe; BTW-/PAYE-betaaldatums uit Leo se tydperke in plaas van die bank-ritme; inkomstebelasting in die 3-rigting; voorraad volgens voorraaddae; 'n "wat as"-skuif vir pryse/volumes.
12. Insights Fase 6 later: `financeAggregates()` na Leo se `glReportData.js` skuif sodra die ander sessie se Leo-werk daar gecommit is (sodat ander verslae dit ook gebruik); groepkonsolidasie haal nog per lid 3× `fetchAccountBalances` (stadig met baie lede) — dieselfde SQL-som-patroon; HR/Assets se `fetchAllRows` maak minstens 2 rondtes per tabel; Wolfie se ikoon (nou 🐺-emoji); spoed op Render self meet (nie net vanaf Ruan se rekenaar nie).
13. Insights Fase 7 later: groepbegroting met eie oorskrywing (Ruan het som-van-lede gekies); valuta-omskakeling; onderlinge handel in die vooruitskatting elimineer (nou net die beginsaldo's); minderheid in die groep-3-rigting.
14. Insights Fase 8 later: uitvoer na Excel/CSV (Ruan het dit nie nou gekies nie); drill-down in groepe (per lid); die praktyk-eienaar wat 'n kliënt deur die praktyk bereik, kry nie die "konsep gereed"-e-pos nie (net direkte toegang) — oorweeg; Wolfie se 4 nuwe artikels is gelaai (DRAFT) en moet nog goedgekeur word.

---

## 8. Wysigingslog

| Datum | Wat | Wie |
|---|---|---|
| 2026-12-01 | HR Fase 1, Bates Fase 1 en Insights-metrieke gebou, getoets en gepush (`45cca7c`) | Claude (Ruan het goedgekeur) |
| 2026-12-01 | Bates Fase 2 gebou; migrasie 194 gelaai; E2E het **'n ontwerpfout** gevind (een run per maand het later bygevoegde bates geblokkeer). Herstel met migrasie 195 (aanvullende runs; een oop run per maatskappy) en opruiming van onderbroke runs. E2E 35/35. | Claude |
| 2026-12-01 | Bevinding L1 (Leo-joernaallyne) gedokumenteer; nie verander nie | Claude |
| 2026-12-01 | L1 reggemaak in `journalService.getJournalWithLines` (geen DB-wysiging); Fase 2 + gids gecommit | Claude |
| 2026-12-01 | Desktop-app / offline-TODO van Ruan bygevoeg | Claude |
| 2026-12-01 | Insights Fase 2 gebou (verslagpakke, kommentaar, PDF, e-pos, `owner_viewer`-rol met harde gewitlys). Unit-toetse 17/17, volle suite 1770, lint 0 foute. Migrasie 196 en E2E wag op Ruan. | Claude |
| 2026-12-01 | Ruan het ja gesê: migrasie 196 gelaai (+ herloop: idempotent; 3 tabelle, RLS aan, 2 snellers). E2E 47/47 in 51. Drie scriptfoute reggemaak: `sso-launch` gee `appToken` (nie `token`), JSONB hou nie sleutelvolgorde nie (vergelyk gesorteer), herloop heraktiveer die toetsgebruiker. 4.6b SQL-kontroles: alles 0. | Claude |
| 2026-12-01 | Insights Fase 2 gecommit + gepush (`cbffc3a`). | Claude |
| 2026-12-01 | Insights Fase 3 (begrotings) gebou volgens Ruan se keuses. Unit-toetse 16/16, volle suite 1786, lint 0 foute. Migrasie 197 en E2E wag op Ruan. | Claude |
| 2026-12-01 | Insights Fase 3 gecommit + gepush (`8e4087f`). | Claude |
| 2026-12-01 | Insights Fase 3b (KPI's) gebou volgens Ruan se keuses. Unit-toetse 18/18, volle suite 1804, lint 0 foute. Migrasie 198 en E2E wag op Ruan. | Claude |
| 2026-12-01 | Insights Fase 3b gecommit + gepush (`d84b8de`). | Claude |
| 2026-12-01 | Insights Fase 4 (groepe + konsolidasie) gebou volgens Ruan se keuses. Unit-toetse 14/14 (insl. volledige konsolidasie teen gemockte Leo), volle suite 1818, lint 0 foute. Migrasie 199, 'n tweede sandbox en die E2E wag op Ruan. | Claude |
| 2026-12-01 | Ruan het ja gesê: migrasie 199 gelaai (+ herloop); **TEST 2 = maatskappy 61** geskep (`scripts/provision_sandbox_test2.js`; eco_client 64, CLT-8C6F8164; CLAUDE.md Deel H bygewerk). E2E 50/50 + live-read. Nuwe E2E met regte Leo-fakture 51↔61 het 'n **ontwerpfout** gevind (onderlinge saldo's uit die staat-kode het 'n faktuur wat in 'n latere maand nietig verklaar is, weggelaat); reggemaak: saldo's uit die grootboek-beheerlyne. 19/19. 4.6e SQL-kontroles: alles 0. | Claude |
| 2026-12-01 | Ruan het ja gesê: migrasie 198 gelaai (+ herloop: idempotent; 4 tabelle, RLS aan, 1 sneller). E2E 33/33 in 51 op die eerste lopie (KPI's = dashboard-kaarte). 4.6d SQL-kontroles: geen dubbele waarskuwings; 51 skoon herstel. | Claude |
| 2026-12-01 | Ruan het ja gesê: migrasie 197 gelaai (+ herloop: idempotent; 3 tabelle, RLS aan, 2 snellers). E2E 37/37 in 51 op die eerste lopie (insluitend pariteit met Leo se P&L). 4.6c SQL-kontroles: alles 0. | Claude |
| 2026-12-01 | Insights Fase 4 gecommit + gepush (`5d6f89c`; die frontend vir groepe was weens 'n fout in die patch-helper nog nie in die lêers nie — voor die push weer toegepas en nagegaan). | Claude |
| 2026-12-01 | Insights Fase 5 (vooruitskatting + kommentaar) gebou volgens Ruan se keuses. Unit-toetse 23/23, volle suite 1890, lint 0 foute. Migrasie 201 en E2E wag op Ruan. Plaaslike werker: nuwe taaksoort `insights_commentary` (config.env JOB_KINDS bygewerk; werker moet herbegin). | Claude |
| 2026-12-01 | Ruan het ja gesê: migrasie 201 gelaai (+ herloop: idempotent; 5 tabelle, RLS aan, 2 snellers, nuwe taaksoort). E2E 56/56 in 51 + 61 op die eerste lopie (kontant = dashboard, fakture = SQL, 3-rigting balanseer elke maand, pakke + groeppak vries die vooruitskatting). Plaaslike AI is in die toets-omgewing af, so die oorskryf-pad is net deur unit-toetse gedek. 4.6f SQL-kontroles: alles 0; geen rye buite 51/61 nie. | Claude |
| 2026-12-02 | Insights Fase 6 (verkoopbaar-blokkeerders) gebou: spoed (financeData.js SQL-somme, afdelings saam, slank payroll), kontrolelys (gettingStartedService.js), Wolfie (knowledge.js, SEVCO-keuse, widget, 22 artikels AF+EN). Net-lees tydmeting op maatskappy 7 met Ruan se OK. Unit-toetse 18 nuut, suite 1931, lint 0; E2E `insights_speed_e2e` 12/12 (net lees). Geen migrasie. Artikels wag op Ruan se ja om as DRAFT gelaai te word. | Claude |
| 2026-12-02 | Ruan het ja gesê: Wolfie se 22 artikels gelaai as DRAFT (44 rye, AF + EN, GLOBAL, domain INSIGHTS_HELP). Wolfie verskyn sodra Ruan minstens een in SEVCO → App Help (Insights) goedkeur. | Claude |
| 2026-12-02 | Insights Fase 7 (groepe klaar) gebou volgens Ruan se keuses: groupInsightsService (vergelyking, teikens, begroting, kommentaar), groupKpiService + groupKpiRoutes, groupAlertService (maandelikse KPI- + weeklikse kontant-e-pos binne bestaande lopers), forecastService groupThreeWay/sumThreeWay, consolidationService memberBooks via accountSums (vinniger), kpiService.cleanConfigBody gedeel, frontend groep-teikens/-begroting/-kommentaar + groep-instellings op Forecast. Unit-toetse 7 nuut, suite 1939, lint 0. Migrasie 205 + E2E wag op Ruan. | Claude |
| 2026-12-02 | Ruan het ja gesê: migrasie 205 gelaai (+ herloop; 3 tabelle met RLS, groep-log-gebeure, groep-lae-kontant toegelaat, insights_commentary.group_id). E2E 26/26 in 51 + 61 op die eerste lopie (lid-kolomme = Leo se eie syfers, groepteikens + rooi, groep-e-posse via stub, groep-3-rigting balanseer, groeppak vries alles). 51/61 het geen begroting nie, so die groepbegroting-pad is net deur unit-toetse gedek. 4.6h SQL-kontroles: alles 0. | Claude |
| 2026-12-02 | Insights Fase 8 (eienaar-ervaring) gebou: drillService + drillRoutes, packAutomationService (konsep + eienaar-e-pos binne die uurlikse loper), commentaryService.ownerHeadlines, migrasie 206, frontend drill-dialoog + outomatisering-paneel + foon-CSS, 4 nuwe Wolfie-artikels in die JSON. Unit-toetse 20 nuut, suite 1959, lint 0. Migrasie 206 + E2E + laai van die nuwe artikels wag op Ruan. | Claude |
| 2026-12-02 | Ruan het ja gesê: migrasie 206 gelaai (+ herloop; 2 tabelle met RLS + insights_report_packs.auto_drafted). E2E 28/28 in 51 op die eerste lopie (drill-down tel op tot elke kaart, owner_viewer mag / store_manager nie / geen kruis-maatskappy-lek, outomatiese konsep een per maand en onsigbaar vir die eienaar, eienaar-e-pos sonder bedrae). 51 het geen direkte pak-bouer met e-pos nie, so die "konsep gereed"-e-pos is net deur unit-toetse gedek. 4 nuwe Wolfie-artikels gelaai as DRAFT (nou 26 per taal). 4.6i SQL-kontroles: alles 0. | Claude |
