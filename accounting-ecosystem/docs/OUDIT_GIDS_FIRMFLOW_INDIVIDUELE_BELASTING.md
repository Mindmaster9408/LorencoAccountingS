# Oudit-gids — Firmflow: individuele belastingopgawes (ITR12)

**Laas bygewerk:** 2026-12-07 · **Uitspraak:** Amper (sien §5)

## 1. Reëls wat nie mag breek nie

| # | Reël | Waar afgedwing |
|---|---|---|
| T1 | Jaarsleutel = die jaar se EINDjaar (2026 = 1 Mrt 2025 – 28 Feb 2026). | `modules/practice/individual-tax-constants.js` |
| T2 | 'n Jaar wat nie in die tabel is nie, word GEWEIER (422 `TAX_YEAR_UNSUPPORTED`). Nooit stilweg 'n ander jaar se syfers nie. | `individual-tax-calculations.js` run-draft |
| T3 | Skale: belasting = basis + koers × (inkomste − "above"-syfer), presies soos SARS dit druk. | `computeTaxFromBrackets` |
| T4 | Volgorde: inkomste → vrystellings (plaaslike dividende; SA-rente tot R23 800 / R34 500 op 65+) → ander aftrekkings → aftreebydraes (s11F: min(eis, 27,5% × maks(vergoeding, A), plafon, A)) → + belasbare kapitaalwins (40% × (wins − uitsluiting)) → s18A-donasies (maks 10%) → skale → kortings (ouderdom op die laaste dag van Feb) → s6A + s6B mediese krediete (nie terugbetaalbaar nie) → − PAYE − voorlopige belasting. | `individual-tax-engine.js` |
| T5 | Ouderdom: gevangde geboortedatum, anders uit die profiel se SA ID-nommer (Luhn-kontrole). Onbekend = net primêre korting + waarskuwing. | `dobFromSaId`, `ageAtYearEnd` |
| T6 | Mediese skemafooie, maande, afhanklikes, gestremdheid, voorlopige belasting en oordragte = "Tax inputs" op die bediener (`practice_individual_tax_returns.settings.tax_inputs`). Niks in die blaaier nie (Part D). Elke verandering word gelog met die vorige waardes. | `PUT /individual-tax/:id/tax-inputs` |
| T7 | "Medical"-aftrekkings = uit-die-sak mediese uitgawes (s6B); skemafooie gaan by Tax inputs. | engine + UI-etikette |
| T8 | Elke berekening is 'n nuwe weergawe; vorige weergawes bly. | run-draft |
| T9 | Reistoelae (fase 2): inkomstesoort `travel_allowance` (IRP5 3701) + logboek in Tax inputs (`tax_inputs.travel`, een voertuig). SARS-kostetabel: koers/km = vaste koste × dae/365 ÷ totale km + brandstof (net as self betaal) + onderhoud (net as self betaal, geen onderhoudsplan); eis = koers × besigheids-km. Werklike koste: koste × besigheids-km ÷ totale km. Aftrekking nooit meer as die toelaag nie. Geen logboek = geen aftrekking. Vir s11F tel 80% van die toelaag as vergoeding (20% by ≥80% besigheid). | `travelDeduction` |
| T10 | Kostetabel net vir 2026 en 2027 gelaai (SARS PDF's). 2023–2025: kostetabel-metode geweier met waarskuwing — gebruik werklike koste. | constants `travel_cost_scale` |
| T11 | Meer voertuie (tot 5): `tax_inputs.vehicles[]`, elk met eie logboek en metode; eise word opgetel, totaal nooit meer as vaste + vergoedende toelae nie; besigheidsdeel oor alle voertuie saam. Ou `tax_inputs.travel` (een voertuig) word steeds gelees. | `vehicleClaim`, `travelDeduction` |
| T12 | Vereenvoudigde koers (Skedule §1.4): net vir 'n vergoedende toelaag (`reimbursive_travel`, IRP5 3702) as daar GEEN ander vergoeding is nie (geen vaste toelaag, geen ander terugbetaling behalwe parkering/tol). Aftrekking = besigheids-km × 476c (2026) / 495c (2027), maks die toelaag. Anders: waarskuwing en die voertuig-logboek word gebruik. Die bedrag bo die koers tel as vergoeding vir s11F. Nie-belasbare deel (3703) word nie as inkomste gevang nie. | `travelDeduction` |

## 2. Syfers en bronne (nagegaan 2026-12-07)

| Jaar | Primêr / sekondêr / tersiêr | Mediese krediet p.m. | Aftreeplafon | KWB-uitsluiting |
|---|---|---|---|---|
| 2023 | 16 425 / 9 000 / 2 997 | 347 / 234 | 350 000 | 40 000 |
| 2024–2026 | 17 235 / 9 444 / 3 145 | 364 / 246 | 350 000 | 40 000 |
| 2027 | 17 820 / 9 765 / 3 249 | 376 / 254 | **430 000** | **50 000** |

Bronne: SARS "Rates of Tax for Individuals", "Medical Tax Credit Rates", "Interest and dividends", "Capital Gains Tax", SARS Budget 2026 Tax Guide.
Nuwe jaar: kopieer die vorige blok, werk elke syfer by, voeg 'n goue toets by.

**Reis: kosteskaal + vereenvoudigde koers per belastingjaar** (bron = Staatskoerant "Fixing of rate per kilometre in respect of motor vehicles", s8(1)(b)(ii)+(iii)):

| Belastingjaar | Kennisgewing | Bande | Vereenvoudig |
|---|---|---|---|
| 2023 | GN 1848, GG 46015 (8 Mrt 2022) | R95 000-stappe, laaste "bo R665 000" | 418c |
| 2024 | Notice 3112, GG 48162 (3 Mrt 2023) | R100 000-stappe tot R800 000 | 464c |
| 2025 | Notice 4456, GG 50243 (1 Mrt 2024) | R100 000-stappe tot R800 000 | 484c |
| 2026 | PAYE-GEN-01-G03-A01 rev 18 (1 Mrt 2025) | R100 000-stappe tot R800 000 | 476c |
| 2027 | PAYE-GEN-01-G03-A01 rev 19 (1 Mrt 2026) | R115 000-stappe tot R920 000 | 495c |

Let wel: SARS se 2024-25 eLogbook druk 464c vir 2025 — verouderd; Staatskoerant + skedule rev 17 sê 484c. Ons volg die Staatskoerant.

## 3. Toetse

| Wat | Lêer | Laaste uitslag |
|---|---|---|
| Goue gevalle met die hand uitgewerk (skale, grense, drempels, ouderdom, rente, mediese 25%/33,3%, s11F, s18A, KWB, voorlopig, reis-logboek: kostetabel, deeljaar, onderhoudsplan, plafon = toelaag, werklike koste, 2025 sonder tabel) | `tests/individual-tax-engine.test.js` | 33/33 (incl. twee voertuie + vereenvoudigde koers) |
| E2E: skep opgawe → inkomste → inputs → berekening (R15 000 terugbetaling) → reistoelae + logboek (R86 557,20) → 2028 geweier → ander maatskappy geblok → gekanselleer gesluit → hersieningspak → oudit | `scripts/e2e/firmflow_individual_tax_e2e.js` | 38/38 co 51 (incl. twee voertuie R96 557,20 + 2027 vereenvoudig R24 750) |

## 4. Bevindinge en status

| Item | Status |
|---|---|
| "+ New Return" het niks gedoen nie (venster het `.show` nodig gehad; bladsy het net `hidden` verwyder) — 12 Firmflow-bladsye, 42 vensters | Reggemaak 2026-12-07: `.modal-toggle`-merker + CSS; ook ontbrekende `.modal-box`/`.modal-footer`/`.btn-secondary`-style |
| Berekening was 'n geraamte (geen ouderdom, mediese krediete, rente, KWB, plafonne) | Herbou 2026-12-07 (T4) |
| 2023-kortings was 2022-syfers | Reggemaak |
| Onbekende jaar → stilweg 2026 | Reggemaak (T2) |
| Skale een rand af (237 101 i.p.v. 237 100) | Reggemaak (T3) |
| Geen toetse | 18 jest + 28 E2E |
| Kon nie van Individual Tax (of Tax Configs) na Dashboard/ander bladsye navigeer nie: `LAYOUT.init` is twee keer geroep (inline `<script>` + bladsy-JS) → twee kliek-luisteraars, kieslys gaan oop en dadelik toe | Reggemaak 2026-12-07: `_wireNav` idempotent (`data-lp-wired`), dubbele inline-oproep verwyder; headless Chrome-toets bevestig. Alle `*.html` geskandeer: geen ander dubbele init |
| Tax Configs het `js/practice-api.js` gelaai (bestaan nie) → `PracticeAPI is not defined`, bladsy het nooit data gelaai nie | Reggemaak 2026-12-07: polyfills/auth/api.js soos ander bladsye; geen ander ontbrekende skrips in Firmflow nie |

## 5. TODO / nie gemodelleer nie

- Reis-logboek GEBOU 2026-12-07 (T9/T10). Vereenvoudigde koers + meer voertuie GEBOU 2026-12-07 (T11/T12). Kostetabelle + vereenvoudigde koerse 2023–2025 GELAAI 2026-12-07 uit die Staatskoerant (sien §2) — alle jare 2023–2027 het nou skale.
- Kliënt-keuselys het "Client #26" gewys (las `display_name`, tabel het `name`) — reggemaak op individuele belasting, voorlopige belasting en belastingbetalerprofiele.
- Buitelandse belastingkrediete (s6quat), buitelandse dividend-vrystelling, berekende verliese oorgedra, enkelbedrae, kapitaalverliese oorgedra.
- Commander (`frontend-commander`, `modules/commander`) is 'n kopie — NIE bygewerk nie (Ruan: moenie aanraak tot die naamskuif nie).
- Ou DB-tabelle (`practice_tax_year_configs`) is leeg; 'n AKTIEWE DB-config oorskryf skale/kortings/plafonne indien iemand een aanskakel.
