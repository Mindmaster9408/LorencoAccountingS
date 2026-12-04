-- 211 — Stockton: allow the movement types the code already writes (2026-12-04)
--
-- stock_movements.movement_type only allowed in/out/adjustment/return, but:
--   * warehouse transfers write 'transfer' (warehouseTransferService ship + receive)
--   * stock-count variances write 'count_adjustment_in' / 'count_adjustment_out'
--     (stockCountService.applyApprovedVariance)
-- so EVERY transfer shipment and EVERY stock-count apply failed on this check —
-- transfers could never leave 'approved' and counts never changed stock.
-- Found by scripts/e2e/stockton_cycle_e2e.js. Widening only: every existing row
-- already satisfies the new list, nothing is rewritten.

ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS stock_movements_movement_type_check;

ALTER TABLE stock_movements
  ADD CONSTRAINT stock_movements_movement_type_check
  CHECK (movement_type = ANY (ARRAY[
    'in', 'out', 'adjustment', 'return',
    'transfer', 'count_adjustment_in', 'count_adjustment_out'
  ]));
