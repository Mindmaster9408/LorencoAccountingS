# Plan — Collector word 'n Firmflow-add-on ("Kliëntportaal")

**Status (2026-12-04):** Fase 1–3 GEBOU. Migrasie 214 gedraai, E2E 34/34 in co 51 (scripts/e2e/firmflow_client_portal_e2e.js), jest 12 (tests/firmflow-client-portal.test.js). Nie gecommit nie. Verstekke gekies omdat die vrae oop gelaat is: naam "Client Portal" (sleutel client_portal), net Firmflow, bucket collector-documents hergebruik, 7 jaar bewaring, maandelikse outo-kontrolelyste later (fase 5). Fase 4 (Collector verwyder) wag op Ruan se hand-toets + "ja". Ook reggemaak: Documents-bladsy het sedert 41210c6 gecrash (onbestaande PracticeAuth).
**Datum:** 2026-12-04
**Rede:** Firmflow het reeds dokumentversoeke en kontrolelyste; Collector het die oplaai-portaal en berging.
Twee aparte stelle kliënte en kontrolelyste vir dieselfde praktyk is dubbel werk en raak uit pas.
Collector het **0 kliënte en 0 dokumente** (nagegaan 2026-12-04) — daar is niks om oor te dra nie.

---

## 1. Wat bestaan nou

| | Firmflow `document-requests` | Collector (aparte module, AF) |
|---|---|---|
| Kliënte | `practice_clients` (gekoppel aan `eco_clients`) | eie `collector_clients` (opsionele `practice_client_id`) |
| Kontrolelys | `practice_document_checklists` + items, "apply" skep versoeke vir 'n kliënt | `collector_requirement_templates` → `collector_periods` + `collector_period_items` |
| Versoek-status | requested / reminder_sent / partially_received / received / waived / cancelled; agterstallig bereken | outstanding / submitted / needs_review / accepted / waived |
| Herinneringe | telling + datum (met die hand gemerk) | e-pos met skakel |
| **Kliënt laai self op** | ❌ | ✅ publieke bladsy `/collect/:token`, geen inteken, eie tempo-beperking, 404 op alles verkeerd |
| **Lêerberging** | ❌ ("NOT file storage" in die kode) | ✅ private Supabase-bucket, getekende skakels |
| **Nasien deur personeel** | ❌ | ✅ aanvaar / verwerp, koppel aan lyn |
| AI-klassifikasie | ❌ | kolomme bestaan, ongebruik |
| Skerm | `frontend-practice/document-requests.html` | `frontend-collector/` + `frontend-collector-public/` + eie teël |

## 2. Die besluit in een sin

Firmflow se dokumentversoeke bly die **enigste** kontrolelys en status. Collector se drie unieke stukke
(**oplaaiskakel, berging, nasien**) word 'n laag bo-op daardie versoeke, aan/af per praktyk as die add-on
**"Kliëntportaal"**. Die aparte Collector-module, -tabelle en -teël verdwyn.

## 3. Wat behou word (oorgeskuif na Firmflow)

| Stuk | Van | Na |
|---|---|---|
| Publieke oplaaibladsy | `frontend-collector-public/` | bly 'n aparte publieke bladsy (bv. `/portal/:token`) — moet buite Firmflow se inteken bly |
| Token-logika (gehashte, herbruikbare skakel ~45 dae, roteer by elke stuur) | `collector/services/tokenService.js` | `practice/client-portal/tokenService.js` — token per **kliënt**, nie per periode nie |
| Publieke roetes + tempo-beperking + anti-enumerasie | `collector/routes/public-portal.js` | `practice/client-portal/public.js` |
| Berging + getekende skakels | `collector/services/storageService.js` | hergebruik as is |
| E-pos-sjabloon | `collector/services/emailTemplates.js` | hergebruik; stuur via die gedeelde `shared/services/email.js` (SMTP/Zoho werk reeds) |
| Nasien-skerm | `frontend-collector/` | nuwe paneel op `document-requests.html` |

## 4. Wat weggaan

- Tabelle `collector_clients`, `collector_requirement_templates`, `collector_periods`, `collector_period_items`
  (Firmflow se kliënte + kontrolelyste + versoeke doen dit reeds).
- `collector_documents` en `collector_upload_tokens` word vervang deur twee nuwe Firmflow-tabelle (§5).
- `modules/collector/` (staff-roetes), `frontend-collector/`, die Collector-teël, `MODULE_COLLECTOR_ENABLED`.
- Verwydering gebeur **eers nadat** die nuwe pad in maatskappy 51 getoets is; die tabelle is leeg, so dit is
  'n skoon `DROP` in 'n latere migrasie (Ruan se "ja" nodig).

## 5. Nuwe datamodel (een migrasie)

```
practice_portal_tokens
  id, company_id (praktyk), client_id → practice_clients, token_hash UNIQUE,
  expires_at, revoked_at, last_used_at, created_by, created_at

practice_document_files
  id, company_id, client_id → practice_clients,
  request_id → practice_document_requests NULL   -- NULL = kliënt het iets gestuur wat nie op die lys is nie
  status: uploaded | accepted | rejected
  original_filename, mime, size_bytes, storage_bucket, storage_path,
  uploaded_via: portal | staff, uploaded_at,
  reviewed_by, reviewed_at, reviewer_notes, reject_reason
  (AI-kolomme van collector_documents oorgeneem, ongebruik — dieselfde vorm as vandag)
```

RLS aan op albei (Collector se `collector_documents` het RLS af gehad — nie herhaal nie).

Versoek-status word **afgelei**, nie met die hand gestel nie:
- eerste lêer opgelaai → `partially_received` (as dit nog `requested`/`reminder_sent` was)
- personeel aanvaar → `received` (en `received_at` gestempel)
- alle lêers verwerp → terug na vorige oop status
- `waived` / `cancelled` bly met die hand

## 6. Hoe die kliënt dit ervaar

1. Personeel klik **"Stuur portaalskakel"** by 'n kliënt (of by 'n kontrolelys wat toegepas is).
2. Kliënt kry 'n e-pos: *"Lorenco het hierdie dokumente nodig: … Laai hier op."*
3. Bladsy wys **net daardie kliënt se oop versoeke** (titel, beskrywing, sperdatum). Per versoek: laai op.
   Plus "Iets anders stuur" vir lêers wat nie op die lys is nie.
4. Geen inteken, geen blaaierberging (Part D), maks. lêergrootte + tipes beperk.

## 7. Hoe die praktyk dit ervaar

- Op `document-requests.html`: by elke versoek 'n 📎-telling; klik → sien lêers (getekende skakel), **Aanvaar / Verwerp (rede)**.
- Nuwe filter: **"Wag op nasien"** (opgelaai, nog nie aanvaar nie).
- Herinnering stuur = dieselfde skakel weer (roteer token), `reminder_count` +1 — vervang die huidige "merk as herinnering gestuur" met 'n regte e-pos waar die add-on aan is.
- Sonder die add-on: Firmflow werk presies soos vandag (geen portaal-knoppies, geen lêers).

## 8. Add-on aan/af

- Sleutel: **`client_portal`** in `eco_clients.addons` van die **praktyk se eie** eco_client-ry, gespieël na
  `companies.modules_enabled` — dieselfde patroon as `serial_tracking` (`shared/routes/eco-clients.js`).
- Backend: elke portaal-roete (personeel én publiek) kontroleer dat die praktyk die add-on het. Add-on af →
  publieke skakels gee 404, bestaande lêers bly gestoor en sigbaar vir personeel (leesalleen).
- Super users sien dit altyd (Part F). Sandbox 51 **en 61** kry dit by verstek (Part H2).
- Prys: `config/app-pricing.js` is nog leeg — Ruan stel dit wanneer prysgewing klaar is; die bestaande
  app-versoek/goedkeuring-vloei (/admin) dek add-ons as dit daar bygevoeg word.

## 9. Bou-volgorde (fases)

| Fase | Wat | Klaar wanneer |
|---|---|---|
| 1 | Migrasie (§5) + add-on-sleutel + aan op 51/61 | migrasie gedraai na "ja" |
| 2 | Backend: token, publieke roetes, oplaai na berging, nasien-roetes, afgeleide status | jest + E2E in co 51 (stuur → oplaai → aanvaar → versoek `received`; add-on af → 404; ander praktyk se token → 404) |
| 3 | Publieke bladsy + paneel op `document-requests.html` | inline-skrifte kompileer, donker tema, hand-toets deur Ruan |
| 4 | Collector afskakel: teël weg, module weg, `DROP` leë tabelle | Ruan se "ja" ná fase 3-toets |
| 5 (later) | Maandelikse outomatiese toepassing van kontrolelyste + outomatiese herinneringe; AI-klassifikasie | aparte besluit |

Skatting: fase 1–3 is een stewige sessie; fase 4 is klein.

## 10. Risiko's

- **Publieke endpoint = aanvalsoppervlak.** Collector se bestaande beskerming (gehashte tokens, tempo-beperking,
  generiese 404, kliënt/praktyk altyd uit die token afgelei) word oorgeneem, nie herskryf nie.
- **Geen virus-skandering** — dieselfde gaping as oral in die ekosisteem; bly 'n getrekte opvolg.
- **Bucket** moet een keer met die hand in Supabase geskep word (privaat). Kan die bestaande naam
  `collector-documents` hergebruik of 'n nuwe `practice-documents` — sien vraag 3.
- **Kliënte sonder e-posadres** in `practice_clients` kan nie 'n skakel kry nie → skerm moet dit duidelik sê.

## 11. Oop vrae vir Ruan

1. **Naam van die add-on:** "Kliëntportaal", "Dokument-insameling", of iets anders?
2. **Moet die portaal net vir rekenmeesterspraktyke wees** (Firmflow), of ook later vir ander besighede wat
   dokumente by húlle kliënte insamel? (Vir nou: net Firmflow.)
3. **Bucket:** hergebruik `collector-documents` of skep nuwe `practice-documents`?
4. **Hoe lank word lêers gehou?** (Slips hou 7 jaar; vir praktykdokumente stel ek dieselfde voor.)
5. **Maandelikse outomatiese kontrolelyste** (Collector se "monthly" frekwensie): nou in fase 2, of later (fase 5)?
