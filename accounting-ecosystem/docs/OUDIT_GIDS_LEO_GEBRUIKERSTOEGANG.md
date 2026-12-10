# Oudit-gids — Leo gebruikerstoegang ("Net kliënte & verskaffers")

Gebou 2026-12-10 op Ruan se versoek: 'n kliënt se personeel werk in Ledger Leo
**net** op kliënte en verskaffers en mag vaslê. Lorenco bly die rekenmeester. Dit geld **net in Leo**: die
ECO-rol, die ECO Hub, Charlie en Paytime bly onaangeraak.

## Reëls

| # | Reël | Waar |
|---|---|---|
| R1 | Beperking leef in Leo se eie tabel `accounting_user_access` (migrasie 217), nie in die ECO-rol nie. Geen ry = gewone Leo-toegang. | `config/migrations/217_leo_user_access.sql` |
| R2 | Bediener-toelaatlys, verstek **WEIER**. 'n Nuwe Leo-roete is toe vir beperkte gebruikers tot dit doelbewus bygevoeg word. | `modules/accounting/services/leoUserAccess.js` `ROUTES` |
| R3 | Beperkte gebruiker = Leo-rol `arap_clerk`: kliënte, kwotasies, fakture, kredietnotas, kwitansies, verskaffers, verskafferfakture, betalings, aankoopbestellings, produkte. Mag **vaslê en post/stuur**. | `modules/accounting/middleware/auth.js` `PERMISSIONS` |
| R4 | `arap_clerk` mag **nie** kanselleer/omkeer (void) nie, nie PO's goedkeur nie, geen bank, joernale, rekeningkaart-wysigings, verslae, BTW, PAYE, instellings of oudit nie. | idem |
| R5 | Verskaffer-bankbesonderhede: beperkte gebruiker mag dit nie stel of verander nie (bedrogroete). Dieselfde waardes terugstuur (vorm stoor) is OK. | `routes/suppliers.js` `SUPPLIER_BANK_LOCKED` |
| R6 | Super users en die business owner word nooit beperk nie; niemand kan sy eie toegang verander nie. | `routes/userAccess.js` |
| R7 | Faal **geslote**: as die opsoek-DB faal → 503 (Leo werk in elk geval nie sonder DB nie). | `leoAccessGuard` |
| R8 | Elke verandering in `accounting_audit_log` (`LEO_USER_ACCESS`). Werk dadelik (kas word skoongemaak). | `routes/userAccess.js` |
| R9 | Bankrekening-kieser vir beperkte gebruikers wys geen openingsaldo nie, rekeningnommer gemasker (`****1234`), geen takkode. | `routes/bank.js` GET /accounts |
| R10 | Skerm (2026-12-10): bladsy bly versteek tot die toegang bekend is; beperk = net Customers + Suppliers in die kieslys, geen Quick Add/Soek/Kennisgewings/Help-ikone, geen Settings; enige ander Leo-bladsy (dashboard, bank, verslae, company …) stuur na die kliëntelys. | `frontend-accounting/js/navigation.js` |
| R11 | Leo se JS/CSS word by elke laai herbevestig (ETag/304), soos Charlie — ná 'n deploy kry almal dadelik die nuwe kieslys (die ou 1-uur cache het die beperking laat lyk of dit nie werk nie). | `server.js` /accounting static |

## Hoe om dit te gebruik

Leo → Company → **Users & Permissions** → kolom **Leo access** → "Customers & suppliers only".
Net 'n Leo-admin (owner/practice manager/administrator/super user) sien die keuselys.
Die gebruiker moet direk lid van daardie maatskappy wees (`user_company_access`).

## Lees-net SQL-kontroles

```sql
-- Wie is beperk, waar?
select a.company_id, c.company_name, a.user_id, u.full_name, a.access_level, a.updated_at
from accounting_user_access a join companies c on c.id=a.company_id join users u on u.id=a.user_id;

-- Geskiedenis van veranderinge
select company_id, actor_id, entity_id as user_id, before_json, after_json, created_at
from accounting_audit_log where entity_type='LEO_USER_ACCESS' order by created_at desc;
```

## Toetse

- `backend/tests/leo-user-access.test.js` — toelaatlys, rol, permissies, wag, kas, geslote faal.
- `backend/scripts/e2e/leo_user_access_e2e.js` — maatskappy 51, toetsgebruikers 36 (owner) + 37 (store manager): **36/36** (2026-12-10).
- `backend/scripts/e2e/leo_user_access_ui_e2e.js` — headless Chrome, maatskappy 51: kieslys, aanstuur, ikone, eienaar onaangeraak: **15/15** (2026-12-10).

## Bekende grense / TODO

- Praktyk-personeel wat via uitnodiging by 'n kliënt kom (geen `user_company_access`-ry nie) verskyn nie in die lys nie, en kan dus nie so beperk word nie. Nie nou nodig nie.
- Die bediener is die werklike hek; die skerm is net netheid.
- **Bestaande gaping (nie deur hierdie werk veroorsaak nie):** ECO-rolle wat Leo nie ken nie (district_manager, receiving_clerk, store_manager, …) word in Leo "viewer", en 'n viewer kan **die hele boeke lees**. Enigiemand met so 'n rol en Leo in hul apps kan dus alles sien. Opvolg: verstek-koppeling hersien.
