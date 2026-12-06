# Oudit-gids — Stockton (voorraad)

**Laas bygewerk:** 2026-12-04 · **Uitspraak:** Amper (sien onder)

## 1. Reëls wat nie mag breek nie

| # | Reël | Waar afgedwing |
|---|---|---|
| S1 | Elke voorraadverandering gaan deur `adjustStockTx` → RPC `adjust_inventory_stock` (beweging + waardasie + pakhuisry). Niks skryf `inventory_items.current_stock` direk nie. | `services/stockMutationService.js` |
| S2 | Beginvoorraad by item-skep en CSV-invoer = beweging `in`, `source_type 'opening_stock'`, teen die kosprys, in die gekose/verstek-pakhuis. Misluk dit, word die item weer verwyder. | `services/itemCreateService.js` |
| S3 | PO-ontvangs werk reël vir reël (voorraad → ontvangsreël → `received_qty`) en stop by die eerste fout. Wat geboek is, is volledig geboek; die res bly oop. Geen reël geboek nie = geen leë ontvangskop nie. | `routes/purchase-orders.js` POST `/:id/receive` |
| S4 | CSV-invoer: toets eers (`dry_run`, verstek), dan invoer. Bestaande SKU, of bestaande naam sonder SKU, word geweier — dieselfde lêer twee keer invoer dupliseer niks. Maks 2000 rye. | POST `/items/import` |
| S5 | Elke beweging kry 'n pakhuis: eksplisiet → item s'n → verstek → enigste. Onbekende eksplisiete id = 400. | `services/warehouseResolver.js` |
| S6 | PO-BTW word op die bediener bereken (per reël); `tax_amount` van die kliënt word geïgnoreer. | `services/poVat.js` |
| S7 | Leo-koppeling: net konsepjoernale, af per maatskappy tot aangeskakel; beginvoorraad ná aanskakeling = aanpassing (Dr Voorraad / Cr Voorraadaanpassings). | `services/leoLinkService.js` |

## 2. Leesalleen SQL-kontroles

```sql
-- S1: items waarvan die voorraad nie met die waardasie-grootboek klop nie
SELECT i.id, i.name, i.current_stock,
       COALESCE((SELECT running_qty FROM stock_valuation_movements v
                 WHERE v.item_id = i.id ORDER BY v.id DESC LIMIT 1), 0) AS ledger_qty
FROM inventory_items i
WHERE i.company_id = :co
  AND abs(i.current_stock - COALESCE((SELECT running_qty FROM stock_valuation_movements v
                 WHERE v.item_id = i.id ORDER BY v.id DESC LIMIT 1), 0)) > 0.0001;

-- S3: PO-reëls met received_qty sonder ooreenstemmende ontvangsreëls
SELECT poi.id, poi.received_qty, COALESCE(SUM(prl.qty_received), 0) AS lines_qty
FROM purchase_order_items poi
LEFT JOIN purchase_receipt_lines prl ON prl.po_item_id = poi.id
JOIN purchase_orders po ON po.id = poi.po_id AND po.company_id = :co
GROUP BY poi.id, poi.received_qty
HAVING abs(poi.received_qty - COALESCE(SUM(prl.qty_received), 0)) > 0.0001;

-- S5: voorraad per pakhuis tel op na item-totaal
SELECT i.id, i.name, i.current_stock, COALESCE(SUM(l.quantity_on_hand), 0) AS per_wh
FROM inventory_items i
LEFT JOIN inventory_stock_locations l ON l.item_id = i.id AND l.location_id IS NULL
WHERE i.company_id = :co
GROUP BY i.id, i.name, i.current_stock
HAVING abs(i.current_stock - COALESCE(SUM(l.quantity_on_hand), 0)) > 0.0001;
```

Let wel: items wat vóór 2026-12-04 met "Opening Stock" geskep is, het voorraad sonder beweging — die eerste kontrole wys hulle. Regstel slegs ná Ruan se "ja".

## 3. Toetse

| Wat | Lêer | Laaste uitslag |
|---|---|---|
| Volle siklus (PO, oordrag, telling, vervaardiging, BTW, pakhuis) | `scripts/e2e/stockton_cycle_e2e.js` | 63/63 co 51 |
| Leo-koppeling + WIP | `scripts/e2e/stockton_leo_link_e2e.js` | 41/41 co 51 |
| Beginvoorraad, CSV-invoer, gedeeltelike ontvangs, maatskappynaam | `scripts/e2e/stockton_sellable_e2e.js` | 26/26 co 51 |
| Kontrak / BTW / Leo / invoerreëls (jest) | `tests/stockton-contract`, `stockton-po-vat`, `stockton-leo-link`, `stockton-item-import` | groen |

## 4. Bevindinge en status

| Item | Status |
|---|---|
| QA 2026-09-01 #1–#11 | Reggemaak (15624b0, 8fb4423) |
| PO-ontvangs het voorraadfout geïgnoreer; herprobeer het dubbel getel | Reggemaak 2026-12-04 (S3) |
| "Opening Stock" by item-skep het grootboek omseil | Reggemaak 2026-12-04 (S2) |
| Geen manier om items in grootmaat te laai nie | CSV-invoer gebou 2026-12-04 (S4) |
| #13 Kosprys-veld onduidelik | Wenk op die vorm |
| #14 Maatskappykenteken wys "Company" | Wys nou die maatskappy se naam |
| #12 502 middel-in-toets | Infrastruktuur, nie herhaal nie |
| Kontrole op regte maatskappy 1 (2026-12-06, Ruan se OK) | S3 en S5 skoon. S1: 6 "Demo-…"-toetsitems van 2026-05-26 (≈R3 748) met voorraad sonder waardasie-rye. Al 8 Demo-items + hul WO's (WO-00001..4), BOM's, bewegings, pakhuis-rye en koslae GESKRAP ná Ruan se ja; rugsteun `C:/Users/ruanv/eco-backups/co1_stockton_demo_items_2026-12-06.json`. Net Meel bly (15 500 = grootboek = pakhuis). Geen Leo-joernale was betrokke nie. |

## 5. TODO

- Hulpbot Hazel 🐿️ GEBOU 2026-12-04 (sean/help/knowledge.js APPS.stockton, widget op frontend-inventory, SEVCO-opsie, 7 artikels AF+EN in docs/sevco/help/stockton-articles.json, tests/stockton-help-bot.test.js). Artikels nog NIE gesaai nie — `node scripts/seed-sevco-help.js stockton --write` ná Ruan se ja; bot bly onsigbaar tot een artikel goedgekeur is.
- Gelyktydige ontvangs van dieselfde PO deur twee mense kan oor-ontvang (kontrole en opdatering is nie atomies nie). Skaars; een ontvanger per PO.
- WO-00001 in co 51 staan nog oop (toetsdata, aspris gelaat).
- Stockton is net vir kliënte van maatskappy 1 / 38 (Part I) — besluit nodig voor dit aan ander praktyke verkoop word.
