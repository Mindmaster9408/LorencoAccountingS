-- ============================================================================
-- 213 — Stockton: PO VAT, stock per warehouse, WIP account (2026-12-04, Ruan "doen al 3")
-- ============================================================================
-- A. VAT on purchase orders: each PO line gets a VAT rate + amount; the server
--    computes the PO's VAT and total incl. VAT (prices are entered EXCL. VAT;
--    stock is always valued excl. VAT).
-- B. Stock per warehouse: adjust_inventory_stock (the ONE stock function) now
--    resolves a warehouse for every movement (explicit → item's → default → only)
--    and keeps inventory_stock_locations up to date. Before, only transfers wrote
--    that table, so per-warehouse stock was always empty. The function body is the
--    previous one unchanged plus these additions. Backfill: an item with stock and
--    no location row yet gets one row = its current stock in its resolved warehouse.
-- C. WIP: optional account role 'inventory_wip' (standard 1210). When set, the
--    Stockton → Leo journal books production through Work in Progress and closes a
--    finished/cancelled work order's remaining WIP balance to cost of sales.
-- Safe to re-run.
-- ============================================================================

-- A. PO line VAT
ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS vat_rate   NUMERIC(6,3)  NOT NULL DEFAULT 0;
ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS vat_amount NUMERIC(14,2) NOT NULL DEFAULT 0;

-- C. WIP role + close-out bookkeeping
ALTER TABLE account_roles DROP CONSTRAINT IF EXISTS account_roles_role_check;
ALTER TABLE account_roles ADD CONSTRAINT account_roles_role_check CHECK (role IN (
  'ar_control', 'ap_control', 'vat_input', 'vat_output', 'retained_earnings',
  'dividends_payable', 'dividends_tax_payable',
  'inventory', 'grni', 'cogs', 'stock_adjustment', 'inventory_wip'
));
ALTER TABLE inventory_gl_postings ADD COLUMN IF NOT EXISTS wo_ref     TEXT;
ALTER TABLE inventory_gl_postings ADD COLUMN IF NOT EXISTS wip_amount NUMERIC(18,2);  -- + = into WIP (issue), − = out (completion)
CREATE TABLE IF NOT EXISTS inventory_gl_wip_closeouts (
  id         SERIAL PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  wo_ref     TEXT    NOT NULL,
  run_id     INTEGER NOT NULL REFERENCES inventory_gl_runs(id) ON DELETE CASCADE,
  amount     NUMERIC(18,2) NOT NULL,   -- + = Dr cost of sales / Cr WIP
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_wip_closeouts_company ON inventory_gl_wip_closeouts (company_id, wo_ref) WHERE status = 'active';

-- B. The stock function (previous body + warehouse resolution + location ledger)
CREATE OR REPLACE FUNCTION public.adjust_inventory_stock(p_company_id integer, p_item_id integer, p_delta numeric, p_movement_type character varying, p_warehouse_id integer DEFAULT NULL::integer, p_reference character varying DEFAULT NULL::character varying, p_notes text DEFAULT NULL::text, p_cost_price numeric DEFAULT NULL::numeric, p_created_by integer DEFAULT NULL::integer, p_source_type character varying DEFAULT NULL::character varying, p_source_id character varying DEFAULT NULL::character varying)
 RETURNS jsonb
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_old_stock   NUMERIC;
  v_old_avg     NUMERIC;
  v_new_stock   NUMERIC;
  v_new_avg     NUMERIC;
  v_movement_id BIGINT;
  v_item_wh     INTEGER;
  v_wh          INTEGER;
BEGIN
  -- Lock the item row for the duration of this transaction.
  -- Prevents concurrent receives from computing stale weighted averages.
  SELECT current_stock, COALESCE(average_cost, 0), warehouse_id
  INTO v_old_stock, v_old_avg, v_item_wh
  FROM inventory_items
  WHERE id = p_item_id AND company_id = p_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Item not found');
  END IF;

  -- ─── Warehouse (migration 213, 2026-12-04) ─────────────────────────────────
  -- explicit → the item's own warehouse → the company default → the only one.
  -- Every movement gets a location and the per-warehouse ledger stays complete.
  v_wh := p_warehouse_id;
  IF v_wh IS NULL AND v_item_wh IS NOT NULL THEN
    SELECT id INTO v_wh FROM warehouses WHERE id = v_item_wh AND company_id = p_company_id AND is_active IS NOT FALSE;
  END IF;
  IF v_wh IS NULL THEN
    SELECT id INTO v_wh FROM warehouses WHERE company_id = p_company_id AND is_default = true AND is_active IS NOT FALSE ORDER BY id LIMIT 1;
  END IF;
  IF v_wh IS NULL AND (SELECT COUNT(*) FROM warehouses WHERE company_id = p_company_id AND is_active IS NOT FALSE) = 1 THEN
    SELECT id INTO v_wh FROM warehouses WHERE company_id = p_company_id AND is_active IS NOT FALSE;
  END IF;

  -- Guard: prevent negative stock for outbound movements
  IF p_delta < 0 AND (v_old_stock + p_delta) < 0 THEN
    RETURN jsonb_build_object(
      'success',   false,
      'error',     'Insufficient stock',
      'available', v_old_stock
    );
  END IF;

  -- ─── Weighted average cost ─────────────────────────────────────────────────
  -- Only computed for inbound movements (p_delta > 0) with a known cost.
  -- Formula: newAvg = ((oldQty * oldAvg) + (inQty * inCost)) / (oldQty + inQty)
  -- Edge case: if current stock is zero or negative, new avg = incoming cost.
  v_new_avg := v_old_avg;
  IF p_delta > 0 AND p_cost_price IS NOT NULL THEN
    IF v_old_stock <= 0 THEN
      v_new_avg := p_cost_price;
    ELSE
      v_new_avg := ROUND(
        ((v_old_stock * v_old_avg) + (p_delta * p_cost_price)) / (v_old_stock + p_delta),
        6
      );
    END IF;
  END IF;

  -- ─── Atomic inventory update ───────────────────────────────────────────────
  UPDATE inventory_items
  SET
    current_stock      = current_stock + p_delta,
    average_cost       = v_new_avg,
    last_purchase_cost = CASE
                           WHEN p_source_type = 'po_receive' AND p_cost_price IS NOT NULL
                           THEN p_cost_price
                           ELSE last_purchase_cost
                         END,
    cost_updated_at    = CASE
                           WHEN p_cost_price IS NOT NULL THEN NOW()
                           ELSE cost_updated_at
                         END,
    cost_source        = COALESCE(p_source_type, cost_source),
    updated_at         = NOW()
  WHERE id         = p_item_id
    AND company_id = p_company_id
  RETURNING current_stock INTO v_new_stock;

  -- ─── Stock movement record ─────────────────────────────────────────────────
  INSERT INTO stock_movements (
    company_id, item_id, warehouse_id, movement_type, quantity,
    reference, notes, unit_cost, created_by, created_at
  ) VALUES (
    p_company_id, p_item_id, v_wh, p_movement_type, ABS(p_delta),
    p_reference, p_notes, p_cost_price, p_created_by, NOW()
  ) RETURNING id INTO v_movement_id;

  -- ─── Per-warehouse ledger (migration 213) ──────────────────────────────────
  -- Warehouse level only (location_id NULL); bin locations are a follow-up.
  -- May go below zero for one warehouse when stock was booked to another —
  -- that is shown, not hidden (the company total above can never go negative).
  IF v_wh IS NOT NULL THEN
    INSERT INTO inventory_stock_locations (company_id, item_id, warehouse_id, location_id, quantity_on_hand, quantity_reserved, updated_at)
    VALUES (p_company_id, p_item_id, v_wh, NULL, p_delta, 0, NOW())
    ON CONFLICT ON CONSTRAINT isl_unique_slot
    DO UPDATE SET quantity_on_hand = inventory_stock_locations.quantity_on_hand + EXCLUDED.quantity_on_hand,
                  updated_at = NOW();
  END IF;

  -- ─── Immutable valuation ledger ────────────────────────────────────────────
  -- CODEBOX 02: now includes previous_average_cost and previous_stock
  -- so every row is fully self-describing (before/after pair explicit).
  INSERT INTO stock_valuation_movements (
    company_id, item_id, movement_type, qty,
    unit_cost, total_cost,
    previous_average_cost, previous_stock,
    running_avg_cost, running_qty,
    reference, source_type, source_id, movement_id,
    created_at, created_by
  ) VALUES (
    p_company_id, p_item_id, p_movement_type, ABS(p_delta),
    COALESCE(p_cost_price, v_old_avg),
    ABS(p_delta) * COALESCE(p_cost_price, v_old_avg),
    v_old_avg, v_old_stock,
    v_new_avg, v_new_stock,
    p_reference, p_source_type, p_source_id, v_movement_id,
    NOW(), p_created_by
  );

  -- ─── FIFO cost layer (stock-in with known cost only) ──────────────────────
  IF p_delta > 0 AND p_cost_price IS NOT NULL THEN
    INSERT INTO inventory_cost_layers (
      company_id, item_id,
      received_qty, remaining_qty, unit_cost,
      source_type, source_id, received_at, created_by
    ) VALUES (
      p_company_id, p_item_id,
      p_delta, p_delta, p_cost_price,
      p_source_type, p_source_id, NOW(), p_created_by
    );
  END IF;

  -- ─── Cost history (only when average_cost changed) ────────────────────────
  IF v_new_avg IS DISTINCT FROM v_old_avg THEN
    INSERT INTO item_cost_history (
      company_id, item_id,
      previous_cost, new_cost, cost_type,
      change_source, source_reference,
      changed_at, changed_by
    ) VALUES (
      p_company_id, p_item_id,
      v_old_avg, v_new_avg, 'average_cost',
      COALESCE(p_source_type, p_movement_type), p_reference,
      NOW(), p_created_by
    );
  END IF;

  RETURN jsonb_build_object(
    'success',      true,
    'new_stock',    v_new_stock,
    'new_avg_cost', v_new_avg,
    'warehouse_id', v_wh
  );
END;
$function$
;

-- B. Backfill: one location row per item that has stock but no location row yet.
INSERT INTO inventory_stock_locations (company_id, item_id, warehouse_id, location_id, quantity_on_hand, quantity_reserved, updated_at)
SELECT i.company_id, i.id,
       COALESCE(
         (SELECT w.id FROM warehouses w WHERE w.id = i.warehouse_id AND w.company_id = i.company_id AND w.is_active IS NOT FALSE),
         (SELECT w.id FROM warehouses w WHERE w.company_id = i.company_id AND w.is_default = true AND w.is_active IS NOT FALSE ORDER BY w.id LIMIT 1),
         (SELECT MIN(w.id) FROM warehouses w WHERE w.company_id = i.company_id AND w.is_active IS NOT FALSE
            HAVING COUNT(*) = 1)
       ),
       NULL, i.current_stock, 0, NOW()
  FROM inventory_items i
 WHERE i.current_stock <> 0
   AND NOT EXISTS (SELECT 1 FROM inventory_stock_locations l WHERE l.company_id = i.company_id AND l.item_id = i.id)
   AND COALESCE(
         (SELECT w.id FROM warehouses w WHERE w.id = i.warehouse_id AND w.company_id = i.company_id AND w.is_active IS NOT FALSE),
         (SELECT w.id FROM warehouses w WHERE w.company_id = i.company_id AND w.is_default = true AND w.is_active IS NOT FALSE ORDER BY w.id LIMIT 1),
         (SELECT MIN(w.id) FROM warehouses w WHERE w.company_id = i.company_id AND w.is_active IS NOT FALSE HAVING COUNT(*) = 1)
       ) IS NOT NULL;
