/**
 * ============================================================================
 * POS Sales Routes - Checkout Charlie Module
 * ============================================================================
 * Sales processing, void handling, and payment recording.
 *
 * Key design decisions:
 *   - Frontend sends items as [{ productId, quantity }] — backend looks up
 *     unit_price and product_name from the products table so prices cannot
 *     be spoofed from the client.
 *   - Stock is pre-checked before the sale is created; insufficient stock
 *     returns 422 with which items are short.
 *   - sale_number is auto-generated (required NOT NULL UNIQUE in schema).
 *   - Both user_id and cashier_id are written so the column exists regardless
 *     of whether the DB already had cashier_id (added by pos-schema.js).
 *   - sale_items uses only columns defined in the schema.
 * ============================================================================
 */

const express = require('express');
const { randomUUID } = require('crypto');
const { supabase } = require('../../../config/database');
const { authenticateToken, requireCompany, requirePermission } = require('../../../middleware/auth');
const { auditFromReq } = require('../../../middleware/audit');
const { posAuditFromReq, POS_EVENTS } = require('../services/posAuditLogger');
const { getStockPolicy } = require('../services/stockPolicyCache');
const { hasPermission, MANAGEMENT_ROLES } = require('../../../config/permissions');
const { syncAccountSaleToLinkedBuyerPO } = require('../services/accountSaleToPOSync');
const { getBusinessDayBounds, activeDiscountOrFilter } = require('../services/discountWindow');
const { consumeManagerAuthorization } = require('../services/managerAuthConsumer');
const { voidBlockReason } = require('../services/voidRules');

const router = express.Router();

router.use(authenticateToken);
router.use(requireCompany);

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Generate a unique sale number: SAL-<timestamp>-<4 random chars> */
function generateSaleNumber() {
  const rand = Math.random().toString(36).substr(2, 4).toUpperCase();
  return `SAL-${Date.now()}-${rand}`;
}

/**
 * Company's own configured tax rate (company_settings.vat_rate), used only
 * as the fallback when an individual product record has no vat_rate of its
 * own. International rollout (2026-09-12): replaces a hardcoded South
 * African 15% literal that every product should already override via its
 * own vat_rate — this only matters for the rare product missing one, and
 * for those it should fall back to THIS company's configured rate, not a
 * different country's. Read-only, safe to run in parallel with anything.
 */
async function getCompanyDefaultVatRate(companyId) {
  const { data } = await supabase
    .from('company_settings')
    .select('vat_rate')
    .eq('company_id', companyId)
    .maybeSingle();
  return parseFloat(data?.vat_rate) || 15;
}

/**
 * Fetch the two discount sources resolveEffectivePrices()/computeEffectivePrices()
 * needs — split out (checkout-speed audit, 2026-08-30) so these two
 * independent, read-only queries (they need only companyId/productIds/
 * customerId — never productMap) can run in Promise.all alongside the
 * products lookup and customer-discount lookup in POST / below, instead of
 * being sequenced after the products lookup for no real dependency reason.
 * Each ~200ms round-trip that used to run in series now overlaps instead.
 *
 * @returns {Promise<{dailyDiscountByProduct: Map, customerProductDiscountByProduct: Map}>}
 */
async function fetchDiscountData({ companyId, productIds, customerId }) {
  if (productIds.length === 0) {
    return { dailyDiscountByProduct: new Map(), customerProductDiscountByProduct: new Map() };
  }

  // Store-wide Daily Discount — same query/window as GET /api/pos/products
  // (products.js) and discounts.js's default GET, shared via discountWindow.js
  // so the three routes can't drift out of sync on what "active today" means.
  const window = getBusinessDayBounds();
  const dailyDiscountsPromise = supabase
    .from('pos_daily_discounts')
    .select('product_id, discount_type, discount_value')
    .eq('company_id', companyId)
    .eq('is_active', true)
    .in('product_id', productIds)
    .or(`valid_from.is.null,valid_from.lte.${window.day}`)
    .or(activeDiscountOrFilter(window));

  // This customer's product-specific overrides (customer_product_discounts)
  const customerProductDiscountsPromise = customerId
    ? supabase
        .from('customer_product_discounts')
        .select('product_id, discount_type, discount_value')
        .eq('company_id', companyId)
        .eq('customer_id', customerId)
        .eq('is_active', true)
        .in('product_id', productIds)
    : Promise.resolve({ data: null });

  const [{ data: dailyDiscounts }, { data: customerProductDiscountRows }] = await Promise.all([
    dailyDiscountsPromise,
    customerProductDiscountsPromise,
  ]);

  return {
    dailyDiscountByProduct: new Map((dailyDiscounts || []).map(d => [d.product_id, d])),
    customerProductDiscountByProduct: new Map((customerProductDiscountRows || []).map(d => [d.product_id, d])),
  };
}

/**
 * Resolve the actual price to charge for each product in a sale, reconciling
 * three independent discount sources (customer-discount feature,
 * 2026-07-31 — see that session's handoff for the confirmed precedence):
 *   - a store-wide Daily Discount (pos_daily_discounts, applies to any
 *     customer) — BUG FIX: previously attached to GET /products for on-screen
 *     display only; sales.js never read it, so the amount actually charged
 *     ignored any active promotion entirely. Now authoritative here too.
 *   - this customer's override for that exact product (wins over their
 *     blanket rate for that line — never stacks with it)
 *   - this customer's blanket discount_percentage (only when no
 *     product-specific override exists for that product)
 * Whichever applicable candidate is LOWEST wins — a customer is never worse
 * off than the public Daily Discount promotion.
 *
 * Pure/synchronous (checkout-speed audit, 2026-08-30) — takes the two maps
 * fetchDiscountData() above already fetched, instead of fetching them
 * itself, so this can run immediately after Promise.all resolves with no
 * further DB round-trip.
 *
 * @returns {Map<number, number>} product_id -> effective unit price
 */
function computeEffectivePrices({ productIds, productMap, customerDiscountPercent, dailyDiscountByProduct, customerProductDiscountByProduct }) {
  const effectivePriceByProduct = new Map();

  for (const productId of productIds) {
    const prod = productMap[productId];
    if (!prod) continue;
    const original = parseFloat(prod.unit_price) || 0;
    const candidates = [original];

    const daily = dailyDiscountByProduct.get(productId);
    if (daily) {
      const value = parseFloat(daily.discount_value) || 0;
      candidates.push(daily.discount_type === 'percent' ? original * (1 - value / 100) : original - value);
    }

    const customerOverride = customerProductDiscountByProduct.get(productId);
    if (customerOverride) {
      const value = parseFloat(customerOverride.discount_value) || 0;
      candidates.push(customerOverride.discount_type === 'percent' ? original * (1 - value / 100) : original - value);
    } else if (customerDiscountPercent > 0) {
      candidates.push(original * (1 - customerDiscountPercent / 100));
    }

    effectivePriceByProduct.set(productId, Math.max(0, Math.round(Math.min(...candidates) * 100) / 100));
  }

  return effectivePriceByProduct;
}

/**
 * Backward-compatible combined async wrapper — the "place order" route
 * below still calls this exact original shape (fetch-then-compute in one
 * step). Kept as a thin wrapper over fetchDiscountData()/
 * computeEffectivePrices() (checkout-speed audit, 2026-08-30) rather than
 * changing that route too — its own checkout-speed characteristics are out
 * of scope for this fix.
 *
 * @returns {Promise<Map<number, number>>} product_id -> effective unit price
 */
async function resolveEffectivePrices({ companyId, productIds, productMap, customerId, customerDiscountPercent }) {
  if (productIds.length === 0) return new Map();
  const { dailyDiscountByProduct, customerProductDiscountByProduct } = await fetchDiscountData({ companyId, productIds, customerId });
  return computeEffectivePrices({ productIds, productMap, customerDiscountPercent, dailyDiscountByProduct, customerProductDiscountByProduct });
}

/**
 * Release up to `quantity` 'sold' serials tied to this exact sale_item_id
 * back to 'in_stock' — the return/cancel-order counterpart to migration
 * 074's consumption at sale time (which sets sale_id/sale_item_id/sold_at
 * on the specific serials it consumes). No-op for non-serial-tracked
 * products — the query simply matches zero rows, same guarantee this
 * feature keeps everywhere else. Picks any `quantity` matching serials,
 * not a specific one the customer names — matches the granularity the
 * return flow already operates at (quantity, not per-unit serial choice).
 * Matched by sale_item_id (not just product_id) so a serial sold on a
 * DIFFERENT sale of the same product can never be picked up by mistake.
 */
async function releaseSerialsForReturn({ companyId, productId, saleItemId, quantity }) {
  if (!saleItemId || !quantity) return;
  const { data: soldSerials } = await supabase
    .from('pos_product_serials')
    .select('id')
    .eq('company_id', companyId)
    .eq('product_id', productId)
    .eq('sale_item_id', saleItemId)
    .eq('status', 'sold')
    .limit(quantity);
  if (!soldSerials || soldSerials.length === 0) return;
  await supabase
    .from('pos_product_serials')
    .update({ status: 'in_stock', sale_id: null, sale_item_id: null, sold_at: null })
    .in('id', soldSerials.map(s => s.id));
}

/**
 * Verify (and consume) authorization for a manual, discretionary checkout
 * discount — the one the manager-PIN-authorization feature added (2026-07-31,
 * same day as resolveEffectivePrices above, but a distinct concept: this is
 * a whole-sale percentage a manager grants at their own discretion, not a
 * pricing-tier rule). A management-tier requester self-authorizes (they ARE
 * the manager); anyone else needs a matching unused, unexpired
 * pos_manager_authorizations row created by POST /manager-auth/verify.
 *
 * Charlie Proof scoping (2026-09-13): a management-tier requester still
 * self-authorizes with no second person involved — hard-blocking that
 * outright would leave a legitimately single-manager shift unable to apply
 * any discount at all, which is a bigger operational risk than the audit
 * gap it would close. Instead, `selfAuthorized: true` is returned so the
 * caller can log it as its own distinct, reviewable event — real "Proof"
 * value (a self-approved discount is now visible and reportable) without
 * breaking a till that only has one manager on shift.
 *
 * @returns {Promise<{ok:true, selfAuthorized:boolean}|{ok:false, error:string}>}
 */
async function authorizeManualDiscount({ companyId, tillSessionId, requesterRole, discountPercent }) {
  if (!discountPercent) return { ok: true, selfAuthorized: false }; // nothing requested — nothing to authorize
  if (MANAGEMENT_ROLES.includes(requesterRole)) return { ok: true, selfAuthorized: true }; // manager giving it directly

  const result = await consumeManagerAuthorization({ companyId, tillSessionId, actionType: 'discount', discountPercent });
  if (!result.ok) return { ok: false, error: 'This discount requires manager PIN authorization' };
  return { ok: true, selfAuthorized: false };
}

/**
 * Apply a signed delta to a customer's live balance + append one ledger row.
 * Shared core for every customer-account write (charge, reversal, and —
 * potential future callers — manual adjustments) so the CAS balance-update
 * pattern exists in exactly one place.
 *
 * BUG FIX (found live, Workstream 90): create_sale_atomic (the opaque RPC —
 * source not in this repo, never modified) does NOT post anything to
 * customer_account_transactions or customers.current_balance for an ACCOUNT
 * sale — confirmed empirically. This function is the fix: called immediately
 * after the RPC succeeds, before the HTTP response is sent.
 *
 * True same-transaction atomicity with create_sale_atomic isn't achievable
 * without changing that RPC (out of scope). The balance update instead uses
 * compare-and-swap (read, then UPDATE ... WHERE current_balance = <value
 * read>) with a bounded retry loop — the same pattern established for stock
 * in stockCAS.js — so a concurrent charge/payment/reversal against the same
 * customer cannot silently overwrite another. If every retry loses the
 * race, or the write fails outright, this returns { ok:false } rather than
 * throwing — callers must not roll back an already-completed sale/void for
 * a ledger-side failure; they log a CRITICAL audit event instead so the gap
 * is loudly discoverable, never silent.
 *
 * idempotencyGuard (optional): a set of exact-match column/value pairs
 * (e.g. { sale_id, type } for a full-sale reversal, keyed on the whole sale
 * — Workstream 91; or { reference } for a partial-return reversal, keyed on
 * the specific pos_returns row — Workstream 93, since a single sale can
 * have many returns and each needs its own independent reversal row). If a
 * ledger row already matches every provided pair, it is returned unchanged
 * (wasDuplicate: true) instead of applying the delta again.
 *
 * @returns {Promise<{ok:true, transaction, newBalance, wasDuplicate?:boolean}|{ok:false, error}>}
 */
async function adjustCustomerAccountLedger({ companyId, customerId, saleId, amount, type, reference, notes, userId, idempotencyGuard }) {
  if (idempotencyGuard) {
    let guardQuery = supabase.from('customer_account_transactions').select('*').eq('company_id', companyId);
    for (const [col, val] of Object.entries(idempotencyGuard)) guardQuery = guardQuery.eq(col, val);
    const { data: existing } = await guardQuery.maybeSingle();
    if (existing) return { ok: true, transaction: existing, newBalance: existing.balance_after, wasDuplicate: true };
  }

  const MAX_ATTEMPTS = 5;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const { data: customer, error: custErr } = await supabase
      .from('customers').select('id, current_balance')
      .eq('id', customerId).eq('company_id', companyId).eq('is_active', true).single();
    if (custErr || !customer) return { ok: false, error: custErr ? custErr.message : 'Customer not found' };

    const oldBalance = parseFloat(customer.current_balance || 0);
    const newBalance = Math.round((oldBalance + amount) * 100) / 100;

    const { data: updated, error: updErr } = await supabase
      .from('customers')
      .update({ current_balance: newBalance, updated_at: new Date().toISOString() })
      .eq('id', customerId).eq('company_id', companyId).eq('current_balance', oldBalance)
      .select().maybeSingle();
    if (updErr) return { ok: false, error: updErr.message };
    if (!updated) continue; // lost the race — another write changed current_balance; retry

    const { data: tx, error: txErr } = await supabase
      .from('customer_account_transactions')
      .insert({
        company_id: companyId, customer_id: customerId, sale_id: saleId, type,
        amount, balance_after: newBalance, reference,
        notes, created_by: userId,
      })
      .select().single();
    if (txErr) return { ok: false, error: txErr.message };

    return { ok: true, transaction: tx, newBalance };
  }
  return { ok: false, error: `Balance update lost the compare-and-swap race ${MAX_ATTEMPTS} times in a row` };
}

/** Thin wrapper — posts a 'charge' row for a new account-tender sale. */
async function postAccountCharge({ companyId, customerId, saleId, saleNumber, amount, userId }) {
  return adjustCustomerAccountLedger({
    companyId, customerId, saleId, amount, type: 'charge',
    reference: saleNumber, notes: 'Account sale charge', userId,
  });
}

/**
 * Real per-customer draft invoice in Leo for an account-tender sale
 * (2026-08-29). Until now, an "Account" sale only ever updated
 * customers.current_balance + customer_account_transactions — a POS-only
 * ledger that never created a real customer_invoice, never posted to the
 * GL, and never appeared on Leo's own aging report (see
 * docs/charlie-leo-customer-account-integration.md for the full prior
 * audit). This closes that gap the same way OCR uploads and the
 * company-link feature already do it: arrives as a DRAFT, changes nothing
 * in the GL until a bookkeeper reviews and explicitly posts it via the
 * exact same POST /customer-invoices/:id/post route every other invoice
 * uses.
 *
 * GL account is deliberately left unmapped (null) on every line — which
 * revenue account this hits is Leo's own chart-of-accounts decision, not
 * something POS should guess at by reaching into another module's
 * account-provisioning logic. The existing "Checkout Charlie - Sales"
 * daily till-invoice generator (pos-bridge.js) now excludes
 * payment_method='account' sales from its own aggregate for exactly this
 * reason — see that file's matching comment — so this is the one and only
 * place an account sale's revenue is ever recognised, never double-counted.
 *
 * customer_invoices.sale_id (confirmed unused by any currently-live code —
 * only the retired modules/accounting/index.js.bak ever wrote it) is the
 * idempotency key: a second call for the same sale (retry, replay) finds
 * the existing draft and does nothing, rather than creating a duplicate.
 *
 * Best-effort and non-fatal by design, same as postAccountCharge's own
 * caller — a failure here must never roll back or fail the already-
 * completed sale.
 *
 * accountAmount may be LESS than the sale's full total on a split
 * cash+account payment — only that portion belongs to the customer's
 * account, so only that portion is invoiced. A full-account sale (the
 * common case) gets one line per product, straight from the sale's own
 * already-computed line totals; a split payment gets one lump-sum line for
 * the account-funded share, since there's no correct way to attribute a
 * partial payment to specific line items after the fact.
 */
async function createDraftAccountInvoice({ companyId, saleId, saleNumber, customerId, accountAmount, totalAmount, vatTotal, enrichedItems, userId }) {
  const { data: existing } = await supabase
    .from('customer_invoices').select('id')
    .eq('company_id', companyId).eq('sale_id', saleId).maybeSingle();
  if (existing) return; // already created (retry/replay) — idempotent no-op

  const isFullAccountSale = Math.abs(accountAmount - totalAmount) < 0.01;

  let lines;
  let subtotal, vatAmount;
  if (isFullAccountSale) {
    lines = (enrichedItems || []).map(item => ({
      description: item.product?.product_name || 'Item',
      account_id:  null,
      line_type:   'account_sale',
      quantity:    item.quantity,
      unit_price:  item.effective_price,
      vat_rate:    item.product?.vat_rate || 0,
      line_total:  item.line_total,
    }));
    subtotal  = Math.round((totalAmount - vatTotal) * 100) / 100;
    vatAmount = vatTotal;
  } else {
    // Split payment — proportional VAT allocation for the account-funded
    // share only. Approximate by construction; noted on the line itself so
    // it's never mistaken for an exact per-item figure.
    subtotal  = Math.round((accountAmount - (vatTotal * (accountAmount / totalAmount))) * 100) / 100;
    vatAmount = Math.round((vatTotal * (accountAmount / totalAmount)) * 100) / 100;
    lines = [{
      description: `Account-funded portion of sale ${saleNumber} (split payment — approximate VAT allocation)`,
      account_id:  null,
      line_type:   'account_sale',
      quantity:    1,
      unit_price:  subtotal,
      vat_rate:    totalAmount > 0 ? Math.round((vatTotal / (totalAmount - vatTotal)) * 10000) / 100 : 0,
      line_total:  subtotal,
    }];
  }

  const { data: invoice, error: invErr } = await supabase
    .from('customer_invoices')
    .insert({
      company_id: companyId,
      customer_id: customerId,
      sale_id: saleId,
      invoice_number: saleNumber,
      date: new Date().toISOString().substring(0, 10),
      status: 'draft',
      vat_mode: 'inclusive',
      subtotal,
      vat_amount: vatAmount,
      total_amount: accountAmount,
      amount_paid: 0,
      balance_due: accountAmount,
      notes: 'Auto-created from Checkout Charlie account sale — map a GL account on each line, then review and post.',
      created_by: userId,
    })
    .select('id').single();
  if (invErr) throw new Error(invErr.message);

  const lineRows = lines.map(l => ({ invoice_id: invoice.id, ...l }));
  const { error: lineErr } = await supabase.from('customer_invoice_lines').insert(lineRows);
  if (lineErr) throw new Error(lineErr.message);
}

/**
 * Reverse a previously-posted account charge when its sale is voided
 * (Workstream 91). Never edits the original 'charge' row — appends an
 * offsetting 'charge_reversal' row instead, so financial history is never
 * rewritten, only added to. idempotencyGuard on { saleId, type:
 * 'charge_reversal' } means voiding an already-voided sale, or retrying the
 * same void request, can never reverse the same charge twice — the second
 * call finds the reversal row already there and returns it unchanged.
 */
async function reverseAccountCharge({ companyId, customerId, saleId, saleNumber, amount, reason, userId }) {
  return adjustCustomerAccountLedger({
    companyId, customerId, saleId, amount: -amount, type: 'charge_reversal',
    reference: `Reversal of charge for voided sale ${saleNumber}`,
    notes: reason || 'Account sale voided',
    userId,
    idempotencyGuard: { sale_id: saleId, type: 'charge_reversal' },
  });
}

/**
 * Reverse the account-funded portion of a partial (or full-value) return
 * against an account-tender sale (Workstream 93). Unlike a full-sale void
 * reversal, a single sale can have MANY returns over time (Scenario C: 1000
 * -> return 200 -> return 300 -> balance 500) — so this is keyed on the
 * specific pos_returns row via `reference`, not on the sale as a whole, and
 * a second call for the SAME return (retry, or an accidental duplicate
 * request) finds that exact reversal already posted and returns it
 * unchanged rather than reversing the same return twice.
 *
 * amount here must already be the ACCOUNT-funded share of the refund, not
 * the full refund amount — split-payment allocation happens in the caller
 * (POST /:id/return), proportional to that sale's cash-vs-account tender
 * mix, so a cash-funded return never touches the customer's balance.
 */
async function reverseAccountChargeForReturn({ companyId, customerId, saleId, returnId, saleNumber, amount, reason, userId }) {
  return adjustCustomerAccountLedger({
    companyId, customerId, saleId, amount: -amount, type: 'return_reversal',
    reference: `RETURN-${returnId}`,
    notes: reason || `Partial return against sale ${saleNumber}`,
    userId,
    idempotencyGuard: { reference: `RETURN-${returnId}` },
  });
}

/** Normalise camelCase or snake_case field names from the request body. */
function normaliseSaleBody(body) {
  // CRITICAL FIX (found live, Workstream 96): the real POS checkout UI sends
  // payment method names in UPPERCASE ('CASH', 'CARD', 'ACCOUNT', 'EFT',
  // 'SNAPSCAN', 'ZAPPER' — see selectPayment() button onclick handlers in
  // frontend-pos/index.html), but every account-charge detection check in
  // this file, and reports.js's ACCOUNT_PAYMENT_METHOD constant, compare
  // against lowercase 'account'. 'ACCOUNT' === 'account' is false in
  // JavaScript, so a real cashier selecting Account payment in the browser
  // has never posted a ledger charge or balance update — the Workstream
  // 90/91/93 fixes are correct but were only ever live-verified via direct
  // API calls using lowercase, never through the actual checkout screen.
  // Normalised once, here, at the single choke point both the regular sale
  // route and the /orders route parse their body through — the safe,
  // defensive place, since client-supplied casing should never be trusted.
  const rawMethod = body.payment_method ?? body.paymentMethod ?? 'cash';
  const rawPayments = body.payments ?? null;
  return {
    items:           body.items || [],
    // Accept either camelCase (frontend) or snake_case
    till_session_id: body.till_session_id ?? body.tillSessionId ?? null,
    customer_id:     body.customer_id     ?? body.customerId     ?? null,
    discount_amount: body.discount_amount ?? body.discountAmount ?? 0,
    discount_percent:body.discount_percent?? body.discountPercent?? 0,
    notes:           body.notes           ?? null,
    // Frontend sends a single string paymentMethod; also accept payments array
    payment_method:  typeof rawMethod === 'string' ? rawMethod.toLowerCase() : rawMethod,
    payments:        Array.isArray(rawPayments)
      ? rawPayments.map(p => ({
          ...p,
          payment_method: typeof (p.payment_method ?? p.method) === 'string'
            ? (p.payment_method ?? p.method).toLowerCase()
            : (p.payment_method ?? p.method),
        }))
      : rawPayments,
    // Accept camelCase (frontend) or snake_case; fallback generated server-side
    idempotency_key: body.idempotency_key ?? body.idempotencyKey ?? null,
    // 'offline_sync' when sent by syncOfflineSales(); 'online' for real-time checkout
    source:          body.source || 'online',
    // Amount received for a cash sale (till slip Tendered/Change) — optional,
    // the cash-tendered box on the till is not mandatory. See POST / below,
    // where this drives a follow-up UPDATE on the cash sale_payments row.
    cash_tendered:   body.cash_tendered  ?? body.cashTendered ?? null,
  };
}

// ── Routes ───────────────────────────────────────────────────────────────────

/**
 * GET /api/pos/sales
 */
router.get('/', requirePermission('SALES.VIEW'), async (req, res) => {
  try {
    const { from, to, status, cashier_id, page = 1, limit = 50 } = req.query;
    const offset = (page - 1) * limit;

    // customers(name) join — needed so the Orders (pickup) list can show
    // whose order it is for a registered account customer, alongside the
    // free-text "Customer: <name>" convention stored in `notes` for walk-in
    // customers placed via POST /orders without an account.
    let query = supabase
      .from('sales')
      .select('*, sale_items(*), sale_payments(*), customers:customer_id(name)', { count: 'exact' })
      .eq('company_id', req.companyId)
      .order('created_at', { ascending: false })
      .range(offset, offset + parseInt(limit) - 1);

    if (from)        query = query.gte('created_at', from);
    // Bare "YYYY-MM-DD" (e.g. from an HTML date input) is midnight at the
    // START of that day — .lte() against that excludes every sale made
    // later that same day. Same fix already applied a few lines below (see
    // the sqlQuery.lte('created_at', `${to}T23:59:59.999Z`) case) and
    // throughout reports.js's endOfDay() helper.
    if (to)          query = query.lte('created_at', /^\d{4}-\d{2}-\d{2}$/.test(to) ? `${to}T23:59:59.999` : to);
    if (status)      query = query.eq('status', status);
    if (cashier_id)  query = query.eq('cashier_id', cashier_id);

    const { data, error, count } = await query;
    if (error) return res.status(500).json({ error: error.message });

    res.json({
      sales:      data || [],
      total:      count,
      page:       parseInt(page),
      totalPages: Math.ceil((count || 0) / parseInt(limit))
    });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/pos/sales/search
 * Till-screen "Search Sale / Reprint" lookup — used when a customer has
 * lost their slip. MUST be registered before GET /:id below, or Express
 * would treat "search" as an :id value and this route would never match.
 *
 * This endpoint did not exist at all until now — the frontend button, modal,
 * and searchSales()/viewSaleDetail()/reprintReceipt() functions were fully
 * built (frontend-pos/index.html) calling a URL with no matching backend
 * route, so every click of "Search" 404'd. Same class of bug as the Daily
 * Discounts feature found earlier in this ecosystem's audit — a completed-
 * looking feature that was never actually connected end to end.
 *
 * Query params (all optional, but at least one is required):
 *   query          — matches sale_number, receipt_number (partial), exact
 *                    total_amount if numeric, or customer name (partial)
 *   date           — single day (YYYY-MM-DD) — convenience for the till's
 *                    date picker; equivalent to date_from = date_to = date
 *   date_from/to   — explicit range, takes priority over `date` if both given
 *   cashier        — partial match against the cashier's username/full_name
 *   payment_method — exact match (cash/card/eft/account/snapscan/split)
 *   min_amount/max_amount — total_amount range
 *
 * Returns both completed AND voided sales (voided ones are visually flagged
 * by the existing viewSaleDetail() using sale.voided_at) — a cashier must be
 * able to find a voided sale too, not just successfully-completed ones.
 *
 * Capped at 200 results rather than paginated — this is an interactive
 * till-side lookup, not a report export; a search that wide should be
 * narrowed, not paged through one till-screen result card at a time.
 */
router.get('/search', requirePermission('SALES.VIEW'), async (req, res) => {
  try {
    const { query, date, date_from, date_to, cashier, payment_method, min_amount, max_amount } = req.query;

    const from = date_from || date;
    const to   = date_to   || date;

    if (!query && !from && !cashier && !payment_method && !min_amount && !max_amount) {
      return res.status(400).json({ error: 'At least one search field is required' });
    }

    // Free-text query against customer name is resolved first — sales has no
    // customer name column itself, only customer_id — same pattern used by
    // reports.js's sales-by-customer search.
    let matchingCustomerIds = null;
    if (query) {
      const { data: customers } = await supabase
        .from('customers')
        .select('id')
        .eq('company_id', req.companyId)
        .ilike('name', `%${query}%`);
      matchingCustomerIds = (customers || []).map(c => c.id);
    }

    let sqlQuery = supabase
      .from('sales')
      .select('id, sale_number, receipt_number, created_at, total_amount, payment_method, status, voided_at, user_id, customer_id, users:user_id(username, full_name), customers:customer_id(name)')
      .eq('company_id', req.companyId)
      .order('created_at', { ascending: false })
      .limit(200);

    if (from) sqlQuery = sqlQuery.gte('created_at', `${from}T00:00:00.000Z`);
    if (to)   sqlQuery = sqlQuery.lte('created_at', `${to}T23:59:59.999Z`);
    if (payment_method) sqlQuery = sqlQuery.eq('payment_method', payment_method);
    if (min_amount) sqlQuery = sqlQuery.gte('total_amount', parseFloat(min_amount));
    if (max_amount) sqlQuery = sqlQuery.lte('total_amount', parseFloat(max_amount));

    if (query) {
      const isNumeric = /^\d+(\.\d+)?$/.test(query.trim());
      const orParts = [
        `sale_number.ilike.%${query}%`,
        `receipt_number.ilike.%${query}%`,
      ];
      if (isNumeric) orParts.push(`total_amount.eq.${parseFloat(query)}`);
      if (matchingCustomerIds && matchingCustomerIds.length > 0) {
        orParts.push(`customer_id.in.(${matchingCustomerIds.join(',')})`);
      }
      sqlQuery = sqlQuery.or(orParts.join(','));
    }

    const { data, error } = await sqlQuery;
    if (error) return res.status(500).json({ error: error.message });

    let results = data || [];

    // Cashier name filter applied in JS (post-join) — PostgREST can't easily
    // ilike-filter on a joined column's field in the same query builder call
    // used above alongside the OR block.
    if (cashier) {
      const term = cashier.toLowerCase();
      results = results.filter(s =>
        (s.users?.full_name || '').toLowerCase().includes(term) ||
        (s.users?.username || '').toLowerCase().includes(term)
      );
    }

    res.json({
      sales: results.map(s => ({
        id: s.id,
        sale_number: s.sale_number,
        receipt_number: s.receipt_number,
        created_at: s.created_at,
        total_amount: s.total_amount,
        payment_method: s.payment_method,
        status: s.status,
        voided_at: s.voided_at,
        cashier_name: s.users?.full_name || s.users?.username || 'Unknown',
        customer_name: s.customers?.name || null,
      })),
    });
  } catch (err) {
    console.error('[sales] search:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/pos/sales/:id
 */
router.get('/:id', requirePermission('SALES.VIEW'), async (req, res) => {
  try {
    // users:user_id join added so the Search Sale / Reprint detail view can
    // show who rang up the sale — sales has no cashier_name column itself
    // (confirmed live: querying it directly 42703s), same reason the
    // /search route above already joins this. Was previously omitted here,
    // so the detail modal always showed "Cashier: undefined".
    const { data, error } = await supabase
      .from('sales')
      .select('*, sale_items(*, products(product_name, barcode)), sale_payments(*), users:user_id(username, full_name)')
      .eq('id', req.params.id)
      .eq('company_id', req.companyId)
      .single();

    if (error || !data) return res.status(404).json({ error: 'Sale not found' });
    data.cashier_name = data.users?.full_name || data.users?.username || 'Unknown';
    res.json({ sale: data });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/pos/sales
 * Create a new sale.
 *
 * Request body:
 *   items           — array of { productId, quantity } (camelCase from frontend)
 *                     OR { product_id, quantity, unit_price } (snake_case)
 *   paymentMethod   — 'cash' | 'card' | 'account' (single method)
 *   payments        — array of { payment_method, amount } (split payment)
 *   tillSessionId   — open session ID (camelCase from frontend)
 *   customerId      — optional customer FK
 *   discount_amount — flat discount
 *   discount_percent— % discount
 *   notes           — optional notes
 */
router.post('/', requirePermission('SALES.CREATE'), async (req, res) => {
  try {
    const {
      items,
      till_session_id,
      customer_id,
      // discount_amount kept as an optional flat manual override — see
      // resolveEffectivePrices()'s comment. discount_percent, unlike this
      // morning's version, IS read here again — but only as a manager-
      // authorized DISCRETIONARY discount on top of everything else
      // (resolveEffectivePrices/authorizeManualDiscount below), never as a
      // way to spoof a customer's own discount rate (that's still always
      // server-derived from the customers table, ignoring this field).
      discount_amount: discountAmt,
      discount_percent: manualDiscountPercent,
      notes,
      payment_method,
      payments: paymentsFromBody,
      idempotency_key: clientIdempotencyKey,
      source,
      cash_tendered,
    } = normaliseSaleBody(req.body);

    // Use client-supplied key (online checkout or offline sync replay) or
    // generate a server-side key so every sale is idempotency-protected.
    const idempotencyKey = clientIdempotencyKey || randomUUID();

    if (!items || items.length === 0) {
      return res.status(400).json({ error: 'At least one item is required' });
    }

    // Audit R3 (2026-12-04): a live sale may not land in a till session that is
    // already closed / cashed up (e.g. a second tab or device still showing the
    // old session) — it would change counted, signed-off figures. Offline-sync
    // replays are exempt: those sales really happened while the session was
    // open. A retry of a sale that was already committed (same idempotency key)
    // is let through so the atomic RPC can replay it instead of erroring.
    if (till_session_id && source !== 'offline_sync') {
      const { data: sess, error: sessErr } = await supabase
        .from('till_sessions').select('status')
        .eq('id', till_session_id).eq('company_id', req.companyId)
        .maybeSingle();
      if (sessErr) return res.status(500).json({ error: 'Could not check the till session' });
      if (!sess) return res.status(400).json({ error: 'Till session not found for this company' });
      if (sess.status !== 'open') {
        let alreadyCommitted = false;
        if (clientIdempotencyKey) {
          const { data: prior } = await supabase
            .from('sales').select('id')
            .eq('company_id', req.companyId).eq('idempotency_key', clientIdempotencyKey)
            .maybeSingle();
          alreadyCommitted = !!prior;
        }
        if (!alreadyCommitted) {
          return res.status(409).json({
            code: 'SESSION_CLOSED',
            error: 'This till session is already closed or cashed up. Open a new till session before selling.',
          });
        }
      }
    }

    // ── 1. Collect product IDs and look up prices from DB ─────────────────
    // Normalise camelCase productId → product_id
    const normItems = items.map(item => ({
      product_id: item.product_id ?? item.productId,
      quantity:   item.quantity,
      // Serial Number Tracking — optional, only present when the till collected
      // specific serials for a serial-tracked product. Absent for every other item.
      serial_numbers: Array.isArray(item.serial_numbers) ? item.serial_numbers : undefined,
      // Per-line manager-authorized override (2026-08-21) — a discretionary
      // discount on just THIS item, distinct from the whole-cart
      // discount_percent above. See the authorization block below (after
      // resolveEffectivePrices) for how this is verified before being applied.
      line_override_percent: item.line_override_percent ?? item.lineOverridePercent ?? undefined,
    }));

    const productIds = [...new Set(normItems.map(i => i.product_id).filter(Boolean))];
    if (productIds.length === 0) {
      return res.status(400).json({ error: 'Items must include valid product IDs' });
    }

    // ── 1a-2a. Four independent, read-only lookups — fired together ────────
    // (checkout-speed audit, 2026-08-30) None of these four depend on each
    // other's results — they only need productIds/customerId/companyId,
    // all already known from the request body. Previously sequenced one
    // after another (products → customer discount → stock policy →
    // fetchDiscountData's two queries) purely by call order, costing one
    // full network round-trip per step (~200ms each on this connection) for
    // no real reason. Running them concurrently collapses that to roughly
    // one round-trip's worth of wall-clock time. All read-only, so there's
    // no harm in having fetched them even if the sale is later rejected by
    // the stock check below.
    //
    // Deliberately NOT filtered by is_active on products — a deactivated
    // product must still be distinguishable from one that was never found
    // at all. Found live (2026-07-22): a product got deactivated by an
    // unrelated price edit, and every checkout attempt against it came back
    // as "Product 5051 not found" bucketed under "Stock check failed" —
    // cashier and manager both read that as a stock problem (with 5000
    // units showing in the UI) when the real, fixable cause was "this
    // product is inactive".
    const [
      { data: productRows, error: prodErr },
      { data: custRow },
      allowNegativeStock,
      { dailyDiscountByProduct, customerProductDiscountByProduct },
      companyDefaultVatRate,
    ] = await Promise.all([
      supabase
        .from('products')
        .select('id, product_name, unit_price, vat_rate, requires_vat, stock_quantity, is_active')
        .in('id', productIds)
        .eq('company_id', req.companyId),
      // Customer standard discount — server-derived, not client-trusted.
      // discount_percent (below) has always been accepted verbatim from the
      // request body with no validation against anything; a customer's own
      // discount_percentage is looked up here instead so a cashier/client
      // can't apply an arbitrary discount by tampering with the request.
      // Wins over any client-supplied discount_percent when the customer
      // actually has one.
      customer_id
        ? supabase.from('customers').select('discount_percentage').eq('id', customer_id).eq('company_id', req.companyId).maybeSingle()
        : Promise.resolve({ data: null }),
      // Company stock policy — 60-second server-side cache. DB remains
      // authoritative; cache refreshes on every TTL expiry or miss.
      getStockPolicy(req.companyId, supabase),
      fetchDiscountData({ companyId: req.companyId, productIds, customerId: customer_id }),
      getCompanyDefaultVatRate(req.companyId),
    ]);

    if (prodErr) return res.status(500).json({ error: prodErr.message });

    const productMap = {};
    for (const p of (productRows || [])) productMap[p.id] = p;

    const customerDiscountPercent = parseFloat(custRow?.discount_percentage) || 0;

    // ── 2b. Stock pre-check ────────────────────────────────────────────────
    // Strict mode (allowNegativeStock = false): any insufficient item → 422.
    // Negative-stock mode (allowNegativeStock = true): insufficient items are
    // audited as warnings but the sale continues. The RPC enforces the same
    // flag atomically so the application layer cannot override the DB logic.
    const stockErrors = [];
    const negativeStockItems = [];

    for (const item of normItems) {
      const prod = productMap[item.product_id];
      if (!prod) {
        stockErrors.push(`Product ${item.product_id} not found`);
      } else if (!prod.is_active) {
        stockErrors.push(`"${prod.product_name}" is inactive and cannot be sold — reactivate it in Stock Management first`);
      } else if (prod.stock_quantity < item.quantity) {
        if (!allowNegativeStock) {
          stockErrors.push(
            `Insufficient stock for "${prod.product_name}": have ${prod.stock_quantity}, need ${item.quantity}`
          );
        } else {
          // Will go negative — track for audit; sale is allowed.
          negativeStockItems.push({
            product_id:   prod.id,
            product_name: prod.product_name,
            current_stock: prod.stock_quantity,
            requested:    item.quantity,
            will_reach:   prod.stock_quantity - item.quantity,
          });
        }
      }
    }

    if (stockErrors.length > 0) {
      posAuditFromReq(req, POS_EVENTS.SALE_STOCK_FAILED, {
        tillSessionId: till_session_id,
        source,
        metadata: { stock_errors: stockErrors, item_count: normItems.length },
      });
      return res.status(422).json({ error: 'Stock check failed', details: stockErrors });
    }

    // Log each item that will drive stock negative before proceeding.
    for (const neg of negativeStockItems) {
      posAuditFromReq(req, POS_EVENTS.NEGATIVE_STOCK_SALE_ALLOWED, {
        productId:     neg.product_id,
        tillSessionId: till_session_id,
        source,
        metadata: {
          product_name:  neg.product_name,
          current_stock: neg.current_stock,
          quantity_sold: neg.requested,
          projected_stock: neg.will_reach,
        },
      });
    }

    // ── 1c. Resolve effective per-line prices ──────────────────────────────
    // Reconciles Daily Discount, this customer's product-specific override,
    // and their blanket discount_percentage per line — see
    // computeEffectivePrices() above for the precedence rules. Synchronous —
    // the two discount maps were already fetched in the Promise.all above.
    const effectivePriceByProduct = computeEffectivePrices({
      productIds,
      productMap,
      customerDiscountPercent,
      dailyDiscountByProduct,
      customerProductDiscountByProduct,
    });

    // ── 1d. Per-line manager-authorized override (2026-08-21) ─────────────
    // A discretionary discount on just ONE cart line (typed as a new price,
    // or a % via long-press on that item — see requestManagerPinAuth() /
    // promptLineOverridePrice() / promptLineDiscountPercent() in the
    // frontend) — requested live: a cashier had a customer wanting one
    // specific item cheaper and working out the % for the whole-cart
    // discount field was too fiddly for a single line. Distinct from
    // resolveEffectivePrices() above (Daily Discount / customer pricing,
    // never needs a manager) and from the whole-cart manualDiscountPercent
    // below (authorized once for the entire sale) — this is authorized and
    // applied per product line, and is the FINAL word for that line: it
    // replaces whatever resolveEffectivePrices() computed rather than
    // stacking with it, same "manager override wins outright" precedent the
    // whole-cart discount already sets.
    for (const item of normItems) {
      if (!item.line_override_percent) continue;
      const pct = Math.round(parseFloat(item.line_override_percent) * 100) / 100;
      if (isNaN(pct) || pct <= 0 || pct > 100) {
        return res.status(400).json({ error: 'line_override_percent must be a number greater than 0 and up to 100' });
      }
      const prod = productMap[item.product_id];
      if (!prod) continue; // already reported as a stock error above

      if (!MANAGEMENT_ROLES.includes(req.user.role)) {
        const authResult = await consumeManagerAuthorization({
          companyId: req.companyId,
          tillSessionId: till_session_id,
          actionType: 'line_discount',
          discountPercent: pct,
        });
        if (!authResult.ok) {
          return res.status(403).json({ error: `"${prod.product_name}" price change requires manager PIN authorization` });
        }
      } else {
        // Charlie Proof scoping (2026-09-13): same self-authorization flag as
        // the whole-cart discount above — allowed (a lone manager can still
        // work), but logged as its own distinct, reviewable event.
        posAuditFromReq(req, POS_EVENTS.MANAGER_OVERRIDE, {
          tillSessionId: till_session_id,
          source,
          metadata: { action_type: 'line_discount', discount_percent: pct, product_id: item.product_id, self_authorized: true, authorized_by: req.user.userId },
        });
      }

      const base = effectivePriceByProduct.get(item.product_id) ?? (parseFloat(prod.unit_price) || 0);
      effectivePriceByProduct.set(item.product_id, Math.max(0, Math.round(base * (1 - pct / 100) * 100) / 100));
    }

    // ── 3. Calculate totals from effective (already-discounted) prices ────
    // grossSubtotal is the pre-discount reference total (what it would have
    // cost with zero discounts) — used only to derive the "Discount" figure
    // shown/stored. netSubtotal (→ total_amount) and vat_total are both
    // computed directly from what's actually charged per line, so no
    // proportional post-hoc VAT scaling is needed — this replaces this
    // morning's whole-cart-percentage approach, which couldn't express a
    // line being exempt from the blanket rate because it has its own
    // customer-specific override.
    let grossSubtotal = 0;
    let netSubtotal   = 0;
    let vat_total     = 0;

    const enrichedItems = normItems.map(item => {
      const prod           = productMap[item.product_id];
      const originalPrice  = parseFloat(prod.unit_price) || 0;
      const effectivePrice = effectivePriceByProduct.get(item.product_id) ?? originalPrice;
      const lineOriginal   = originalPrice * item.quantity;
      const lineEffective  = effectivePrice * item.quantity;
      grossSubtotal += lineOriginal;
      netSubtotal   += lineEffective;
      if (prod.requires_vat && prod.vat_rate) {
        // VAT is inclusive in unit_price — extract it from the EFFECTIVE
        // (already-discounted) line price, so it always matches what the
        // customer is actually being charged for this line.
        vat_total += lineEffective * (prod.vat_rate / (100 + prod.vat_rate));
      }
      return {
        ...item,
        product:         prod,
        original_price:  originalPrice,
        effective_price: effectivePrice,
        line_total:      Math.round(lineEffective * 100) / 100,
        line_discount:   Math.max(0, Math.round((lineOriginal - lineEffective) * 100) / 100),
      };
    });

    // discountAmt (client-supplied flat amount) has never had a real caller
    // (no frontend UI sends it — confirmed this morning) but is kept as an
    // optional manual override ON TOP of the per-line calculation above,
    // for backward compatibility with that dormant field.
    let total_amount = Math.max(0, Math.round(((discountAmt ? netSubtotal - discountAmt : netSubtotal)) * 100) / 100);
    let vat_total_for_rpc = Math.round(vat_total * 100) / 100;

    // ── 3c. Manual, manager-authorized discretionary discount ──────────────
    // A whole-sale percentage on top of everything above — distinct from
    // resolveEffectivePrices' per-line pricing rules. Requires either the
    // requester themselves being management-tier, or a matching manager-PIN
    // authorization (POST /manager-auth/verify) for this exact till session
    // and percentage.
    if (manualDiscountPercent) {
      const authResult = await authorizeManualDiscount({
        companyId: req.companyId,
        tillSessionId: till_session_id,
        requesterRole: req.user.role,
        discountPercent: manualDiscountPercent,
      });
      if (!authResult.ok) {
        return res.status(403).json({ error: authResult.error });
      }
      if (authResult.selfAuthorized) {
        posAuditFromReq(req, POS_EVENTS.MANAGER_OVERRIDE, {
          tillSessionId: till_session_id,
          source,
          metadata: { action_type: 'discount', discount_percent: manualDiscountPercent, self_authorized: true, authorized_by: req.user.userId },
        });
      }
      const preManualTotal = total_amount;
      total_amount = Math.max(0, Math.round(preManualTotal * (1 - manualDiscountPercent / 100) * 100) / 100);
      // Same proportional VAT scaling as this morning's whole-cart approach —
      // appropriate HERE because this discount really is a flat percentage
      // off everything, unlike the per-line pricing above.
      vat_total_for_rpc = preManualTotal > 0 ? Math.round(vat_total_for_rpc * (total_amount / preManualTotal) * 100) / 100 : vat_total_for_rpc;
    }

    const discount = Math.max(0, Math.round((grossSubtotal - total_amount) * 100) / 100);

    // ── 3b. Validate split payment total if provided ──────────────────────
    if (paymentsFromBody && paymentsFromBody.length > 0) {
      const paymentsTotal = paymentsFromBody.reduce((s, p) => s + (parseFloat(p.amount) || 0), 0);
      if (paymentsTotal < total_amount - 0.01) {   // 1-cent tolerance for rounding
        return res.status(400).json({
          error:    'Payment total is less than the sale total',
          required: total_amount,
          received: paymentsTotal,
        });
      }
    }

    const saleNumber   = generateSaleNumber();
    const receiptNumber = saleNumber.replace('SAL-', 'RC-');

    // ── 4. Build payments array for RPC ──────────────────────────────────
    let payments;
    if (paymentsFromBody && paymentsFromBody.length > 0) {
      payments = paymentsFromBody.map(p => ({
        payment_method: p.payment_method || p.method || 'cash',
        amount:         p.amount,
        reference:      p.reference || null,
      }));
    } else {
      payments = [{
        payment_method: payment_method || 'cash',
        amount:         total_amount,
        reference:      null,
      }];
    }

    // ── 5. Atomic sale creation via Supabase RPC ──────────────────────────
    // create_sale_atomic runs INSERT sales + INSERT sale_items +
    // INSERT sale_payments + PERFORM decrement_stock_v2 in one plpgsql
    // transaction. Any failure (including P0001 on insufficient stock)
    // rolls back all writes. No orphaned sale records possible.
    const { data: rpcResult, error: rpcError } = await supabase.rpc('create_sale_atomic', {
      p_company_id:           req.companyId,
      p_user_id:              req.user.userId,
      p_sale_number:          saleNumber,
      p_receipt_number:       receiptNumber,
      p_till_session_id:      till_session_id || null,
      p_customer_id:          customer_id || null,
      p_payment_method:       payment_method || 'cash',
      p_notes:                notes || null,
      p_subtotal:             grossSubtotal,
      p_discount_amount:      discount,
      p_vat_amount:           vat_total_for_rpc,
      p_total_amount:         total_amount,
      p_idempotency_key:      idempotencyKey,
      p_allow_negative_stock: allowNegativeStock,
      p_items:    enrichedItems.map(item => ({
        product_id:      item.product_id,
        product_name:    item.product.product_name,
        quantity:        item.quantity,
        unit_price:      item.original_price,
        vat_rate:        item.product.vat_rate || companyDefaultVatRate,
        line_total:      item.line_total,
        discount_amount: item.line_discount,
        // Serial Number Tracking — key omitted entirely (not sent as null) when
        // absent, since create_sale_atomic checks key EXISTENCE (`v_item ?
        // 'serial_numbers'`), not truthiness, to stay backward compatible.
        ...(item.serial_numbers && item.serial_numbers.length > 0 ? { serial_numbers: item.serial_numbers } : {}),
      })),
      p_payments: payments,
    });

    if (rpcError) {
      const msg = (rpcError.message || '').toLowerCase();
      if (msg.includes('insufficient stock')) {
        posAuditFromReq(req, POS_EVENTS.SALE_STOCK_FAILED, {
          tillSessionId: till_session_id,
          source,
          metadata: { rpc_error: rpcError.message, stage: 'atomic_rpc' },
        });
        return res.status(422).json({ error: 'Stock check failed', details: [rpcError.message] });
      }
      if (msg.includes('serial number')) {
        posAuditFromReq(req, POS_EVENTS.SALE_STOCK_FAILED, {
          tillSessionId: till_session_id,
          source,
          metadata: { rpc_error: rpcError.message, stage: 'atomic_rpc_serial' },
        });
        return res.status(422).json({ error: 'Serial number check failed', details: [rpcError.message] });
      }
      posAuditFromReq(req, POS_EVENTS.SALE_RPC_FAILED, {
        tillSessionId: till_session_id,
        source,
        metadata: { rpc_error: rpcError.message },
      });
      console.error('[Sales] create_sale_atomic failed:', rpcError);
      return res.status(500).json({ error: 'Sale creation failed', details: rpcError.message });
    }

    // Cash tendered/change for the till slip. create_sale_atomic (above) has no
    // parameter for this, so it's a plain follow-up UPDATE on the cash leg's
    // sale_payments row rather than a change to that RPC. Only runs for a plain
    // cash sale where the cashier actually used the tendered-amount box —
    // harmless no-op otherwise (payment_method !== 'cash' or no value given).
    if (payment_method === 'cash' && cash_tendered != null && !isNaN(parseFloat(cash_tendered))) {
      const tenderedNum = parseFloat(cash_tendered);
      const changeGiven = Math.round((tenderedNum - total_amount) * 100) / 100;
      const { error: tenderUpdateErr } = await supabase
        .from('sale_payments')
        .update({ tendered_amount: tenderedNum, change_given: changeGiven })
        .eq('sale_id', rpcResult.sale_id)
        .eq('payment_method', 'cash');
      if (tenderUpdateErr) {
        // Non-fatal — the sale itself already succeeded; the slip just won't
        // show tendered/change for this one sale. Log for visibility only.
        console.warn('[Sales] Could not store cash tendered/change:', tenderUpdateErr.message);
      }
    }

    // ── 6. Audit + response ───────────────────────────────────────────────
    if (rpcResult.was_duplicate) {
      console.log('[Sales] Duplicate sale blocked by idempotency key — returning existing sale:', rpcResult.sale_id);
      posAuditFromReq(req, POS_EVENTS.SALE_REPLAYED, {
        saleId:        rpcResult.sale_id,
        tillSessionId: till_session_id,
        source,
        afterSnapshot: { sale_id: rpcResult.sale_id, sale_number: rpcResult.sale_number },
        metadata:      { idempotency_key: idempotencyKey },
      });
    }

    // Audit only for new sales; replayed duplicates already have an audit record.
    if (!rpcResult.was_duplicate) {
      // Fire-and-forget (found live 2026-08-21, checkout-speed audit): this was
      // the only `await`ed logging call in the whole post-RPC section — every
      // posAuditFromReq() call right below it is already fire-and-forget, and
      // logAudit() (middleware/audit.js) already swallows its own errors
      // internally and never throws, so awaiting it here bought no safety,
      // only one extra sequential DB round-trip added to every single sale's
      // response time, on top of the products lookup, discount lookup, the
      // create_sale_atomic RPC itself, and (for cash sales) the tendered-
      // amount update. The Print/Done modal only appears once this whole
      // chain resolves, so cutting one full round-trip off it is a direct,
      // safe win — the audit row still gets written, just without blocking
      // the cashier-facing response on it.
      auditFromReq(req, 'CREATE', 'sale', rpcResult.sale_id, {
        module:   'pos',
        newValue: { saleNumber, total_amount, items: enrichedItems.length },
      });
      posAuditFromReq(req, POS_EVENTS.SALE_CREATED, {
        saleId:        rpcResult.sale_id,
        tillSessionId: till_session_id,
        source,
        afterSnapshot: {
          sale_id:        rpcResult.sale_id,
          sale_number:    saleNumber,
          receipt_number: receiptNumber,
          total_amount,
          item_count:     enrichedItems.length,
          payment_method: payment_method || 'cash',
        },
      });

      // Charlie Proof scoping (2026-09-13): sale-driven stock decrements were
      // the one gap in an otherwise-complete stock-movement ledger — manual
      // adjustments, stock takes, transfers, and supplier receives/returns
      // all write a before/after inventory_adjustments row, but a normal
      // sale's decrement happened only inside the opaque create_sale_atomic
      // RPC (source not in this repo, never modified) with no equivalent
      // record. Rather than touching that RPC, this writes the same
      // before/after row afterward from data already known to this
      // handler — productMap was queried BEFORE the RPC ran, so
      // product.stock_quantity here is genuinely the pre-sale figure, not a
      // guess. Fire-and-forget, same as every other post-RPC audit call in
      // this block — must never add latency to the checkout-speed path.
      for (const line of enrichedItems) {
        const before = line.product?.stock_quantity;
        if (before == null) continue;
        const after = before - line.quantity;
        supabase.from('inventory_adjustments').insert({
          company_id:      req.companyId,
          product_id:      line.product_id,
          adjusted_by:     req.user.userId,
          quantity_before: before,
          quantity_change: -line.quantity,
          quantity_after:  after,
          reason:          'sale',
          notes:           `Sale ${saleNumber}`,
        }).then(() => {}).catch(err => console.error('[Sales] inventory_adjustments ledger write failed:', err.message));
      }

      // Log NEGATIVE_STOCK_CREATED for each item whose stock went below zero.
      // negativeStockItems were identified in the pre-check; will_reach is the
      // projected post-sale stock level. Fire-and-forget.
      for (const neg of negativeStockItems) {
        posAuditFromReq(req, POS_EVENTS.NEGATIVE_STOCK_CREATED, {
          saleId:        rpcResult.sale_id,
          productId:     neg.product_id,
          tillSessionId: till_session_id,
          source,
          metadata: {
            product_name:  neg.product_name,
            stock_before:  neg.current_stock,
            quantity_sold: neg.requested,
            stock_after:   neg.will_reach,
            sale_number:   saleNumber,
          },
        });
      }

      // Post the account-tender portion (if any) to the customer's ledger +
      // live balance. Only the ACCOUNT-tender amount is charged — a split
      // payment with cash+account only charges the account leg. Gated on
      // !was_duplicate so a retried/replayed sale never double-charges.
      const accountAmount = Math.round(payments
        .filter(p => p.payment_method === 'account')
        .reduce((s, p) => s + (parseFloat(p.amount) || 0), 0) * 100) / 100;

      if (accountAmount > 0 && customer_id) {
        const chargeResult = await postAccountCharge({
          companyId: req.companyId, customerId: customer_id, saleId: rpcResult.sale_id,
          saleNumber, amount: accountAmount, userId: req.user.userId,
        });
        if (chargeResult.ok) {
          posAuditFromReq(req, POS_EVENTS.CUSTOMER_ACCOUNT_CHARGE_POSTED, {
            saleId: rpcResult.sale_id, tillSessionId: till_session_id, source,
            afterSnapshot: { customer_id, amount: accountAmount, new_balance: chargeResult.newBalance },
            metadata: { sale_number: saleNumber, transaction_id: chargeResult.transaction.id },
          });

          // Workstream 99: if this customer record is linked to another
          // platform company, sync the sale onto that company's Purchase
          // Order (attach as a delivery, or auto-create one). Best-effort —
          // awaited so the response reflects final state, but a failure here
          // never rolls back or fails the already-completed sale.
          try {
            await syncAccountSaleToLinkedBuyerPO({
              companyId: req.companyId, customerId: customer_id, saleId: rpcResult.sale_id, saleNumber,
              saleItems: enrichedItems.map(i => ({ product_id: i.product_id, quantity: i.quantity })),
              userId: req.user.userId,
            });
          } catch (syncErr) {
            console.error('[Sales] syncAccountSaleToLinkedBuyerPO threw:', syncErr.message);
          }

          // Real draft customer_invoice in Leo for this account sale
          // (2026-08-29) — see createDraftAccountInvoice() above for the
          // full explanation. Best-effort, same reasoning as the sync call
          // right above it: never rolls back or fails an already-completed
          // sale.
          try {
            await createDraftAccountInvoice({
              companyId: req.companyId, saleId: rpcResult.sale_id, saleNumber,
              customerId: customer_id, accountAmount, totalAmount: total_amount,
              vatTotal: vat_total_for_rpc, enrichedItems, userId: req.user.userId,
            });
          } catch (draftErr) {
            console.error('[Sales] createDraftAccountInvoice failed (non-fatal):', draftErr.message);
          }
        } else {
          // CRITICAL: the sale already succeeded and stock already moved —
          // this must never throw and roll back a completed sale. Logged
          // loudly instead of silently, per the ticket's atomicity requirement.
          console.error('[Sales] CRITICAL: account charge posting failed after sale succeeded:', rpcResult.sale_id, chargeResult.error);
          posAuditFromReq(req, POS_EVENTS.CUSTOMER_ACCOUNT_CHARGE_FAILED, {
            saleId: rpcResult.sale_id, tillSessionId: till_session_id, source,
            metadata: { sale_number: saleNumber, customer_id, amount: accountAmount, error: chargeResult.error },
          });
        }
      }
    }

    res.status(201).json({
      sale: {
        id:              rpcResult.sale_id,
        sale_number:     rpcResult.sale_number,
        receipt_number:  rpcResult.receipt_number,
        total_amount:    rpcResult.total_amount,
        // BUG FIX (found live, 2026-07-31, active incident): this referenced
        // the old `subtotal` variable, removed this morning when the pricing
        // engine was rewritten to grossSubtotal/netSubtotal per-line totals.
        // That left a ReferenceError thrown AFTER create_sale_atomic had
        // already committed — every normal checkout crashed while building
        // this response, so the cashier saw "Server error" instead of the
        // receipt/print modal even though the sale had genuinely gone
        // through, and kept pressing Complete Sale, creating real duplicate
        // sales (confirmed live: three identical R271 Card sales ~15s apart).
        subtotal:        grossSubtotal,
        // vat_total_for_rpc (not raw vat_total) — matches what was actually
        // stored via the RPC, including the manual-discount VAT scaling above.
        vat_amount:      vat_total_for_rpc,
        discount_amount: discount,
        payment_method,
        status:          'completed',
      },
      saleId:       rpcResult.sale_id,
      saleNumber:   rpcResult.sale_number,
      totalAmount:  rpcResult.total_amount,
      wasDuplicate: rpcResult.was_duplicate || false,
    });
  } catch (err) {
    console.error('[Sales] Create sale error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/pos/sales/orders
 * Place an ORDER — a customer buys now, collects later. Stock is reserved
 * immediately (decremented via the same create_sale_atomic RPC as a normal
 * sale, so a reserved item cannot be sold to someone else while the
 * customer waits) but the sale is NOT marked 'completed' — it sits in a new
 * 'on_order' status until POST /:id/fulfill (pickup) or
 * POST /:id/cancel-order (never collected) resolves it.
 *
 * Deliberately a SEPARATE endpoint rather than a flag on POST / (create
 * sale): the regular sale path is a heavily-audited, live-verified, correct
 * flow (Workstreams 89-93) — branching new "maybe-partial-payment,
 * maybe-different-terminal-status" logic into it risks regressing a proven
 * path. Reusing create_sale_atomic + postAccountCharge unchanged keeps all
 * the proven stock/idempotency machinery; only what happens to the
 * resulting row after the RPC returns is new.
 *
 * Body: same shape as POST / (items, till_session_id, customer_id, notes,
 * idempotency_key), plus:
 *   deposit_amount — optional, defaults to 0. 0 <= deposit_amount <= total.
 *   payment_method — how the deposit (if any) was paid ('cash'|'card'|'account').
 */
router.post('/orders', requirePermission('SALES.CREATE'), async (req, res) => {
  try {
    // discount_percent not read here — see the identical note in POST / above.
    const {
      items, till_session_id, customer_id, discount_amount: discountAmt,
      notes, payment_method, idempotency_key: clientIdempotencyKey, source,
    } = normaliseSaleBody(req.body);
    const depositAmount = Math.round((parseFloat(req.body.deposit_amount ?? req.body.depositAmount ?? 0) || 0) * 100) / 100;

    const idempotencyKey = clientIdempotencyKey || randomUUID();

    if (!items || items.length === 0) {
      return res.status(400).json({ error: 'At least one item is required' });
    }
    if (depositAmount < 0) {
      return res.status(400).json({ error: 'deposit_amount cannot be negative' });
    }

    const normItems = items.map(item => ({
      product_id: item.product_id ?? item.productId,
      quantity:   item.quantity,
      // Serial Number Tracking — optional, only present when the till collected
      // specific serials for a serial-tracked product. Absent for every other item.
      serial_numbers: Array.isArray(item.serial_numbers) ? item.serial_numbers : undefined,
    }));

    const productIds = [...new Set(normItems.map(i => i.product_id).filter(Boolean))];
    if (productIds.length === 0) {
      return res.status(400).json({ error: 'Items must include valid product IDs' });
    }

    // Not filtered by is_active — see the identical comment in POST / above;
    // same "inactive read as a stock error" incident applies to placed orders too.
    const [{ data: productRows, error: prodErr }, companyDefaultVatRate] = await Promise.all([
      supabase
        .from('products')
        .select('id, product_name, unit_price, vat_rate, requires_vat, stock_quantity, is_active')
        .in('id', productIds)
        .eq('company_id', req.companyId),
      getCompanyDefaultVatRate(req.companyId),
    ]);

    if (prodErr) return res.status(500).json({ error: prodErr.message });

    const productMap = {};
    for (const p of (productRows || [])) productMap[p.id] = p;

    // Customer standard discount — same server-derived pattern as POST /
    // above (never trust a client-supplied discount_percent for this).
    let customerDiscountPercent = 0;
    if (customer_id) {
      const { data: custRow } = await supabase
        .from('customers')
        .select('discount_percentage')
        .eq('id', customer_id)
        .eq('company_id', req.companyId)
        .maybeSingle();
      customerDiscountPercent = parseFloat(custRow?.discount_percentage) || 0;
    }

    const allowNegativeStock = await getStockPolicy(req.companyId, supabase);

    const stockErrors = [];
    for (const item of normItems) {
      const prod = productMap[item.product_id];
      if (!prod) {
        stockErrors.push(`Product ${item.product_id} not found`);
      } else if (!prod.is_active) {
        stockErrors.push(`"${prod.product_name}" is inactive and cannot be sold — reactivate it in Stock Management first`);
      } else if (prod.stock_quantity < item.quantity && !allowNegativeStock) {
        stockErrors.push(`Insufficient stock for "${prod.product_name}": have ${prod.stock_quantity}, need ${item.quantity}`);
      }
    }
    if (stockErrors.length > 0) {
      return res.status(422).json({ error: 'Stock check failed', details: stockErrors });
    }

    // Resolve effective per-line prices — same precedence rules as POST /
    // above (resolveEffectivePrices doc comment).
    const effectivePriceByProduct = await resolveEffectivePrices({
      companyId: req.companyId,
      productIds,
      productMap,
      customerId: customer_id,
      customerDiscountPercent,
    });

    let grossSubtotal = 0;
    let netSubtotal   = 0;
    let vat_total     = 0;

    const enrichedItems = normItems.map(item => {
      const prod           = productMap[item.product_id];
      const originalPrice  = parseFloat(prod.unit_price) || 0;
      const effectivePrice = effectivePriceByProduct.get(item.product_id) ?? originalPrice;
      const lineOriginal   = originalPrice * item.quantity;
      const lineEffective  = effectivePrice * item.quantity;
      grossSubtotal += lineOriginal;
      netSubtotal   += lineEffective;
      if (prod.requires_vat && prod.vat_rate) {
        vat_total += lineEffective * (prod.vat_rate / (100 + prod.vat_rate));
      }
      return {
        ...item,
        product:         prod,
        original_price:  originalPrice,
        effective_price: effectivePrice,
        line_total:      Math.round(lineEffective * 100) / 100,
        line_discount:   Math.max(0, Math.round((lineOriginal - lineEffective) * 100) / 100),
      };
    });

    // Same handling as POST / above: discountAmt (dormant, no real caller)
    // kept as an optional manual override on top of the per-line calc.
    const total_amount = Math.max(0, Math.round(((discountAmt ? netSubtotal - discountAmt : netSubtotal)) * 100) / 100);
    const discount      = Math.max(0, Math.round((grossSubtotal - total_amount) * 100) / 100);
    const vat_total_for_rpc = Math.round(vat_total * 100) / 100;

    if (depositAmount > total_amount + 0.01) {
      return res.status(400).json({ error: 'deposit_amount cannot exceed the order total', total_amount, depositAmount });
    }

    const saleNumber = generateSaleNumber();
    const receiptNumber = saleNumber.replace('SAL-', 'ORD-');

    // Same atomic RPC as a normal sale — reserves stock the identical way.
    // A zero-amount payment leg is passed when there's no deposit, rather
    // than omitting p_payments, since the RPC's existing fallback behaviour
    // (used by the regular sale path) is only proven for a non-empty array.
    const { data: rpcResult, error: rpcError } = await supabase.rpc('create_sale_atomic', {
      p_company_id:           req.companyId,
      p_user_id:              req.user.userId,
      p_sale_number:          saleNumber,
      p_receipt_number:       receiptNumber,
      p_till_session_id:      till_session_id || null,
      p_customer_id:          customer_id || null,
      p_payment_method:       payment_method || 'cash',
      p_notes:                notes || null,
      p_subtotal:             grossSubtotal,
      p_discount_amount:      discount,
      p_vat_amount:           vat_total_for_rpc,
      p_total_amount:         total_amount,
      p_idempotency_key:      idempotencyKey,
      p_allow_negative_stock: allowNegativeStock,
      p_items: enrichedItems.map(item => ({
        product_id:      item.product_id,
        product_name:    item.product.product_name,
        quantity:        item.quantity,
        unit_price:      item.original_price,
        vat_rate:        item.product.vat_rate || companyDefaultVatRate,
        line_total:      item.line_total,
        discount_amount: item.line_discount,
        ...(item.serial_numbers && item.serial_numbers.length > 0 ? { serial_numbers: item.serial_numbers } : {}),
      })),
      p_payments: [{ payment_method: payment_method || 'cash', amount: depositAmount, reference: null }],
    });

    if (rpcError) {
      const msg = (rpcError.message || '').toLowerCase();
      if (msg.includes('insufficient stock')) {
        return res.status(422).json({ error: 'Stock check failed', details: [rpcError.message] });
      }
      if (msg.includes('serial number')) {
        return res.status(422).json({ error: 'Serial number check failed', details: [rpcError.message] });
      }
      console.error('[Sales] create_sale_atomic (order) failed:', rpcError);
      return res.status(500).json({ error: 'Order creation failed', details: rpcError.message });
    }

    if (rpcResult.was_duplicate) {
      const { data: existingOrder } = await supabase.from('sales').select('*, sale_items(*), sale_payments(*)').eq('id', rpcResult.sale_id).single();
      posAuditFromReq(req, POS_EVENTS.ORDER_REPLAYED, {
        saleId: rpcResult.sale_id, tillSessionId: till_session_id, source,
        metadata: { idempotency_key: idempotencyKey },
      });
      return res.status(200).json({ order: existingOrder, wasDuplicate: true });
    }

    // The RPC always creates the row as status='completed' (its own internal
    // default — its source is not in this repo and is never modified, per
    // the postAccountCharge note above). Immediately flip it to 'on_order'
    // before anything else can observe it as a finished sale.
    const paymentStatus = depositAmount <= 0 ? 'unpaid' : (depositAmount >= total_amount - 0.01 ? 'completed' : 'partial');
    const { data: orderRow, error: statusErr } = await supabase
      .from('sales')
      .update({ status: 'on_order', payment_status: paymentStatus })
      .eq('id', rpcResult.sale_id)
      .eq('company_id', req.companyId)
      .select('*, sale_items(*), sale_payments(*)')
      .single();

    if (statusErr) {
      // CRITICAL: stock is already reserved and the row exists as
      // 'completed' — logged loudly rather than silently left wrong,
      // matching the existing postAccountCharge/reverseAccountCharge
      // failure-handling convention in this file.
      console.error('[Sales] CRITICAL: order created but status flip to on_order failed:', rpcResult.sale_id, statusErr.message);
    }

    await auditFromReq(req, 'CREATE', 'sale', rpcResult.sale_id, {
      module: 'pos',
      newValue: { saleNumber, total_amount, deposit_amount: depositAmount, status: 'on_order' },
    });
    posAuditFromReq(req, POS_EVENTS.ORDER_CREATED, {
      saleId: rpcResult.sale_id, tillSessionId: till_session_id, source,
      afterSnapshot: {
        sale_id: rpcResult.sale_id, sale_number: saleNumber, receipt_number: receiptNumber,
        total_amount, deposit_amount: depositAmount, payment_status: paymentStatus,
      },
    });

    // Deposit paid on account — charge the customer's ledger for exactly
    // the deposit amount, same function used by regular account sales.
    if (depositAmount > 0 && (payment_method || 'cash') === 'account' && customer_id) {
      const chargeResult = await postAccountCharge({
        companyId: req.companyId, customerId: customer_id, saleId: rpcResult.sale_id,
        saleNumber, amount: depositAmount, userId: req.user.userId,
      });
      if (chargeResult.ok) {
        posAuditFromReq(req, POS_EVENTS.CUSTOMER_ACCOUNT_CHARGE_POSTED, {
          saleId: rpcResult.sale_id, tillSessionId: till_session_id, source,
          afterSnapshot: { customer_id, amount: depositAmount, new_balance: chargeResult.newBalance },
          metadata: { sale_number: saleNumber, transaction_id: chargeResult.transaction.id, order_deposit: true },
        });
      } else {
        console.error('[Sales] CRITICAL: order deposit account charge failed after order created:', rpcResult.sale_id, chargeResult.error);
        posAuditFromReq(req, POS_EVENTS.CUSTOMER_ACCOUNT_CHARGE_FAILED, {
          saleId: rpcResult.sale_id, tillSessionId: till_session_id, source,
          metadata: { sale_number: saleNumber, customer_id, amount: depositAmount, error: chargeResult.error },
        });
      }
    }

    res.status(201).json({
      order: orderRow || {
        id: rpcResult.sale_id, sale_number: saleNumber, receipt_number: receiptNumber,
        total_amount, deposit_amount: depositAmount, status: 'on_order', payment_status: paymentStatus,
      },
      wasDuplicate: false,
    });
  } catch (err) {
    console.error('[Sales] Create order error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/pos/sales/:id/void
 * Void a sale — CRITICAL audit event.
 *
 * BUG FIX (found + closed live, Workstream 91): voiding an account sale
 * previously only flipped sales.status — the customer's ledger and live
 * balance were never touched, confirmed live in Workstream 90 (balance
 * unchanged before/after voiding a sale that had charged it). This route
 * now reverses the account-tender portion of the sale (split payments only
 * reverse their ACCOUNT leg — the cash/card legs are untouched, matching
 * the ticket's explicit split-payment rule) via reverseAccountCharge(),
 * which appends an offsetting 'charge_reversal' ledger row rather than
 * editing the original 'charge' row — financial history is only ever
 * added to, never rewritten.
 *
 * Manager-tier gate: voiding a plain cash/card sale still only requires
 * SALES.VOID (supervisor), unchanged. Voiding a sale that has a real
 * account-tender component to reverse additionally requires SALES.REFUND
 * (management) — reusing the existing permission tier rather than adding a
 * new one, since reversing money owed by a customer is exactly what that
 * tier already gates. If the caller only has SALES.VOID, the request is
 * rejected before anything is written, rather than voiding the sale and
 * silently skipping the reversal (which would recreate the exact bug this
 * workstream closes).
 *
 * Double-void / retry safety: the status update itself is CAS-guarded
 * (WHERE status = <value just read>), so two concurrent void requests can
 * never both succeed. reverseAccountCharge()'s own idempotency guard
 * (existing 'charge_reversal' row for this sale_id) is a second, independent
 * safety net — even if the CAS window is somehow crossed, or the same void
 * request is retried after a network hiccup, the reversal is applied once.
 */
// Void — found live 2026-08-01 (site-wide permission sweep) with a hard
// requirePermission('SALES.VOID') gate and no PIN-fallback at all, unlike
// /:id/return right below, which already lets a non-supervisor proceed via
// a consumed manager-PIN authorization. Restructured to match that exact
// pattern — a cashier is no longer just silently 403'd, they get the same
// requestManagerPinAuth() prompt Return and the manual discount already use.
router.post('/:id/void', async (req, res) => {
  try {
    const { reason, till_session_id } = req.body;
    if (!reason) return res.status(400).json({ error: 'Void reason is required' });

    const { data: old } = await supabase
      .from('sales')
      .select('*, sale_payments(*), sale_items(*)')
      .eq('id', req.params.id)
      .eq('company_id', req.companyId)
      .single();

    if (!old) return res.status(404).json({ error: 'Sale not found' });
    if (old.status === 'voided') return res.status(400).json({ error: 'Sale is already voided' });

    // Audit R3 + R2 guard (2026-12-04) — see services/voidRules.js. Checked
    // before the permission gate so a refused void never consumes a manager PIN.
    let sessionStatus = null;
    if (old.till_session_id) {
      const { data: sess, error: sessErr } = await supabase
        .from('till_sessions').select('status')
        .eq('id', old.till_session_id).eq('company_id', req.companyId)
        .maybeSingle();
      if (sessErr) return res.status(500).json({ error: 'Could not check the till session' });
      sessionStatus = sess ? sess.status : null;
    }
    const { count: returnsCount, error: retErr } = await supabase
      .from('pos_returns').select('id', { count: 'exact', head: true })
      .eq('company_id', req.companyId).eq('original_sale_id', old.id);
    if (retErr) return res.status(500).json({ error: 'Could not check returns on this sale' });
    const blocked = voidBlockReason({ saleStatus: old.status, sessionStatus, returnsCount });
    if (blocked) return res.status(409).json({ error: blocked.error, code: blocked.code });

    const accountAmount = Math.round((old.sale_payments || [])
      .filter(p => p.payment_method === 'account')
      .reduce((s, p) => s + (parseFloat(p.amount) || 0), 0) * 100) / 100;

    // Manager-tier gate — checked BEFORE any write, so a non-supervisor
    // caller cannot partially void (sale flips to voided, reversal skipped).
    // Same shape as /:id/return: a balance-reversing void needs SALES.REFUND
    // (management), a plain one only needs SALES.VOID (supervisor); either
    // bar can be met by already having the role, or by a consumed
    // manager-PIN authorization (POST /manager-auth/verify, action_type='void').
    const requiredPermission = accountAmount > 0 ? 'REFUND' : 'VOID';
    if (!hasPermission(req.user.role, 'SALES', requiredPermission)) {
      const authResult = await consumeManagerAuthorization({
        companyId: req.companyId, tillSessionId: till_session_id, actionType: 'void',
      });
      if (!authResult.ok) {
        return res.status(403).json({
          error: accountAmount > 0
            ? 'Voiding an account sale reverses a customer\'s owed balance and requires management approval (SALES.REFUND) or manager PIN authorization'
            : 'Voiding a sale requires manager PIN authorization',
        });
      }
    } else {
      // Charlie Proof scoping (2026-09-13): self-authorized void — allowed
      // (role already grants it), flagged as its own reviewable event rather
      // than passing through with no distinct record at all.
      posAuditFromReq(req, POS_EVENTS.MANAGER_OVERRIDE, {
        saleId: req.params.id, tillSessionId: till_session_id,
        metadata: { action_type: 'void', self_authorized: true, authorized_by: req.user.userId },
      });
    }

    // CAS-guarded status update — a concurrent second void request finds
    // zero rows updated (old.status has already changed underneath it) and
    // is told the sale is already voided, rather than both requests racing
    // into the reversal logic below.
    const { data, error } = await supabase
      .from('sales')
      .update({
        status:     'voided',
        void_reason: reason,
        voided_by:  req.user.userId,
        voided_at:  new Date().toISOString(),
      })
      .eq('id', req.params.id)
      .eq('company_id', req.companyId)
      .eq('status', old.status)
      .select()
      .maybeSingle();

    if (error) return res.status(500).json({ error: error.message });
    if (!data) return res.status(400).json({ error: 'Sale is already voided' });

    // Audit R2 (2026-12-04): a void used to flip the status only — the items
    // stayed deducted from stock forever. Put every line back, write the
    // stock ledger row and free any serials, exactly like a full return
    // (same RPC + ledger shape as POST /:id/return and /:id/cancel-order).
    // Runs after the CAS update, so a second concurrent void never gets here.
    const stockRestore = await restoreStockForVoid({
      companyId: req.companyId, userId: req.user.userId, sale: old,
    });

    await auditFromReq(req, 'VOID', 'sale', req.params.id, {
      module:   'pos',
      oldValue: { status: old.status, total_amount: old.total_amount },
      newValue: { status: 'voided', void_reason: reason },
      metadata: {
        receipt_number:  old.receipt_number,
        original_amount: old.total_amount,
        reason,
      },
    });
    posAuditFromReq(req, POS_EVENTS.SALE_VOIDED, {
      saleId:         req.params.id,
      tillSessionId:  old.till_session_id || null,
      beforeSnapshot: { status: old.status, total_amount: old.total_amount, receipt_number: old.receipt_number },
      afterSnapshot:  { status: 'voided', void_reason: reason },
      metadata:       { reason, stock_restored: stockRestore.restored, stock_restore_failed: stockRestore.failed },
    });

    let reversal = null;
    if (accountAmount > 0 && old.customer_id) {
      posAuditFromReq(req, POS_EVENTS.CUSTOMER_ACCOUNT_REVERSAL_MANAGER_APPROVED, {
        saleId: req.params.id,
        metadata: { customer_id: old.customer_id, amount: accountAmount, approved_by_role: req.user.role },
      });

      const reversalResult = await reverseAccountCharge({
        companyId: req.companyId, customerId: old.customer_id, saleId: parseInt(req.params.id),
        saleNumber: old.sale_number, amount: accountAmount, reason, userId: req.user.userId,
      });

      if (reversalResult.ok) {
        reversal = reversalResult.transaction;
        posAuditFromReq(req, reversalResult.wasDuplicate ? POS_EVENTS.CUSTOMER_ACCOUNT_REVERSAL_REPLAYED : POS_EVENTS.CUSTOMER_ACCOUNT_CHARGE_REVERSED, {
          saleId: req.params.id,
          afterSnapshot: { customer_id: old.customer_id, amount: accountAmount, new_balance: reversalResult.newBalance },
          metadata: { sale_number: old.sale_number, transaction_id: reversalResult.transaction.id, reason },
        });
      } else {
        // CRITICAL: the sale is already voided — this must never throw and
        // roll that back. Logged loudly, per the same rule as postAccountCharge.
        console.error('[Sales] CRITICAL: account charge reversal failed after void succeeded:', req.params.id, reversalResult.error);
        posAuditFromReq(req, POS_EVENTS.CUSTOMER_ACCOUNT_REVERSAL_FAILED, {
          saleId: req.params.id,
          metadata: { sale_number: old.sale_number, customer_id: old.customer_id, amount: accountAmount, error: reversalResult.error },
        });
      }
    }

    res.json({ sale: data, reversal, stock_restored: stockRestore.restored, stock_restore_failed: stockRestore.failed });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * Audit R2 (2026-12-04) — put a voided sale's items back into stock.
 * Never throws: the sale is already voided when this runs, so a stock failure
 * is logged + counted (and surfaced in the response / POS audit event) rather
 * than rolling the void back.
 */
async function restoreStockForVoid({ companyId, userId, sale }) {
  let restored = 0, failed = 0;
  for (const item of (sale.sale_items || [])) {
    if (!item.product_id || !item.quantity) continue;
    try {
      const { error: stockErr } = await supabase.rpc('restore_stock_for_return', {
        p_product_id: item.product_id, p_quantity: item.quantity, p_company_id: companyId,
      });
      if (stockErr) {
        failed++;
        console.error('[Sales] void stock restore failed:', stockErr.message, '| sale:', sale.id, '| product_id:', item.product_id);
        continue;
      }
      restored++;
      const { data: prod } = await supabase
        .from('products').select('stock_quantity').eq('id', item.product_id).eq('company_id', companyId).maybeSingle();
      if (prod) {
        const after = prod.stock_quantity;
        const { error: ledgerErr } = await supabase.from('inventory_adjustments').insert({
          company_id:      companyId,
          product_id:      item.product_id,
          adjusted_by:     userId,
          quantity_before: after - item.quantity,
          quantity_change: item.quantity,
          quantity_after:  after,
          reason:          'sale_void',
          notes:           `Void of sale #${sale.id}${sale.sale_number ? ' (' + sale.sale_number + ')' : ''}`,
        });
        if (ledgerErr) console.error('[Sales] void stock ledger write failed:', ledgerErr.message, '| sale:', sale.id);
      }
      await releaseSerialsForReturn({
        companyId, productId: item.product_id, saleItemId: item.id, quantity: item.quantity,
      });
    } catch (err) {
      failed++;
      console.error('[Sales] void stock restore threw:', err.message, '| sale:', sale.id, '| product_id:', item.product_id);
    }
  }
  return { restored, failed };
}

/**
 * POST /api/pos/sales/:id/return
 * Process a return/refund for a completed sale.
 * Reverses stock for returned items and records in pos_returns.
 *
 * BUG FIX (found + closed live, Workstream 93): a partial (or full-value)
 * return against an account-tender sale previously never touched the
 * customer's ledger or live balance at all — confirmed live in Workstream
 * 91's investigation (`refund_method` defaulted to 'cash' regardless of the
 * original sale's payment method, and `sale.customer_id` was never read).
 * This route now reverses the ACCOUNT-FUNDED SHARE of the refund only —
 * for a split-payment sale (e.g. cash 300 + account 700), the reversal is
 * `refundAmount * (accountTenderTotal / saleTotal)`, proportional
 * allocation being the only fair rule available without per-item tender
 * tracking (which does not exist in this schema and is out of scope to
 * add — "do not redesign returns"). A 100%-account sale's returns are
 * simply `refundAmount * 1.0`, the ticket's primary worked example.
 *
 * Multiple partial returns against the same sale are each reversed
 * independently (Scenario C: 1000 -> return 200 -> return 300 -> balance
 * 500) — the idempotency key for reverseAccountChargeForReturn is the
 * specific pos_returns row, not the sale, so a second, third, Nth return
 * against one sale each get their own ledger entry, while retrying the
 * SAME return request is still blocked (see idempotency_key below).
 *
 * Manager-tier gate: mirrors Workstream 91 exactly — a return with no
 * account-funded portion (pure cash/card sale) still only requires
 * SALES.VOID (supervisor), unchanged. A return that reverses a real amount
 * off a customer's balance additionally requires SALES.REFUND (management),
 * checked before any write.
 *
 * BUG FIX (found live, 2026-07-31): this route used to gate on
 * requirePermission('SALES.VOID') alone — a plain cashier (below
 * SUPERVISOR_ROLES) could never even reach this handler, making the
 * frontend's "cashier initiates, manager approves by PIN" flow impossible
 * end-to-end (compounded by that flow's PIN-verification endpoint not
 * existing at all — also fixed today). The route-level gate is now removed;
 * SALES.VOID/SALES.REFUND are still enforced below, just with a manager-PIN
 * authorization (POST /manager-auth/verify) as a working alternative to
 * already having the role — not a weaker check, a functioning one.
 *
 * idempotency_key (optional): protects the whole operation — retrying the
 * same request returns the original pos_returns row unchanged rather than
 * creating a second return (which would double-restore stock and
 * double-reverse the ledger).
 */
router.post('/:id/return', async (req, res) => {
  try {
    const { reason, refund_method, items: returnItems, idempotency_key: idempotencyKey, till_session_id } = req.body;

    // General return capability — SALES.VOID (supervisor-tier) self-
    // authorizes; anyone else needs a consumed manager-PIN authorization for
    // this exact till session. The actual check happens further below, once
    // accountPortionOfReturn is known — a plain return only needs SALES.VOID
    // (supervisor), a balance-reversing one needs the stricter SALES.REFUND
    // (management); either way it's ONE role-or-PIN check against whichever
    // bar actually applies, consuming at most one authorization row (was a
    // bug in an earlier version of this fix: checking VOID and REFUND
    // separately could try to consume two rows for one approval).

    if (!reason) return res.status(400).json({ error: 'Return reason is required' });

    if (idempotencyKey) {
      const { data: existingReturn } = await supabase
        .from('pos_returns').select('*')
        .eq('company_id', req.companyId).eq('idempotency_key', idempotencyKey).maybeSingle();
      if (existingReturn) {
        posAuditFromReq(req, POS_EVENTS.RETURN_REPLAYED, {
          saleId: req.params.id, metadata: { return_id: existingReturn.id, idempotency_key: idempotencyKey },
        });
        return res.status(200).json({ return: existingReturn, wasDuplicate: true, reversal: null });
      }
    }

    const { data: sale } = await supabase
      .from('sales')
      .select('*, sale_items(*), sale_payments(*)')
      .eq('id', req.params.id)
      .eq('company_id', req.companyId)
      .single();

    if (!sale) return res.status(404).json({ error: 'Sale not found' });
    if (sale.status === 'voided') return res.status(400).json({ error: 'Cannot return a voided sale' });

    // Determine which items are being returned (all if not specified)
    const itemsToReturn = returnItems && returnItems.length > 0
      ? returnItems
      : sale.sale_items.map(i => ({ product_id: i.product_id, quantity: i.quantity }));

    const refundAmount = itemsToReturn.reduce((sum, ri) => {
      const orig = sale.sale_items.find(si => si.product_id === ri.product_id);
      if (!orig) return sum;
      return sum + (orig.unit_price * ri.quantity);
    }, 0);

    // Proportional account-share allocation — see fix note above.
    const saleTotal = parseFloat(sale.total_amount || 0);
    const accountTenderTotal = (sale.sale_payments || [])
      .filter(p => p.payment_method === 'account')
      .reduce((s, p) => s + (parseFloat(p.amount) || 0), 0);
    const accountShareRatio = saleTotal > 0 ? (accountTenderTotal / saleTotal) : 0;
    const accountPortionOfReturn = Math.round(refundAmount * accountShareRatio * 100) / 100;

    // Manager-tier gate — checked BEFORE any write, same rule as Workstream 91's
    // void gate. A balance-reversing return needs SALES.REFUND (management);
    // a plain one only needs SALES.VOID (supervisor). Either bar can be met
    // by already having the role, OR by a consumed manager-PIN authorization
    // (POST /manager-auth/verify) — the working replacement for the
    // previously-nonexistent /auth/verify-manager flow (found live 2026-07-31).
    const requiredPermission = accountPortionOfReturn > 0 ? 'REFUND' : 'VOID';
    if (!hasPermission(req.user.role, 'SALES', requiredPermission)) {
      const authResult = await consumeManagerAuthorization({
        companyId: req.companyId, tillSessionId: till_session_id, actionType: 'return',
      });
      if (!authResult.ok) {
        return res.status(403).json({
          error: accountPortionOfReturn > 0
            ? 'This return reverses a customer\'s owed balance and requires management approval (SALES.REFUND) or manager PIN authorization'
            : 'Returns require manager PIN authorization',
        });
      }
    } else {
      // Charlie Proof scoping (2026-09-13): same self-authorization flag as
      // void above.
      posAuditFromReq(req, POS_EVENTS.MANAGER_OVERRIDE, {
        saleId: sale.id, tillSessionId: till_session_id,
        metadata: { action_type: 'return', self_authorized: true, authorized_by: req.user.userId },
      });
    }

    // Record in pos_returns
    const { data: ret, error: retErr } = await supabase
      .from('pos_returns')
      .insert({
        company_id:       req.companyId,
        original_sale_id: sale.id,
        refund_amount:    refundAmount,
        refund_method:    refund_method || 'cash',
        reason,
        items_json:       itemsToReturn,
        status:           'completed',
        processed_by:     req.user.userId,
        idempotency_key:  idempotencyKey || null,
      })
      .select()
      .single();

    if (retErr) {
      if (idempotencyKey && retErr.code === '23505') {
        const { data: winner } = await supabase.from('pos_returns').select('*').eq('company_id', req.companyId).eq('idempotency_key', idempotencyKey).maybeSingle();
        if (winner) return res.status(200).json({ return: winner, wasDuplicate: true, reversal: null });
      }
      return res.status(500).json({ error: retErr.message });
    }

    // Reverse stock for returned items — atomic per-item UPDATE via RPC.
    // restore_stock_for_return uses stock_quantity = stock_quantity + qty at DB level:
    // no read required, no race window under concurrent returns of the same product.
    for (const ri of itemsToReturn) {
      if (!ri.product_id || !ri.quantity) continue;
      const { error: stockErr } = await supabase.rpc('restore_stock_for_return', {
        p_product_id: ri.product_id,
        p_quantity:   ri.quantity,
        p_company_id: req.companyId,
      });
      if (stockErr) {
        // Non-fatal: pos_returns record is already committed. Log for investigation.
        console.warn('[Sales] restore_stock_for_return non-fatal error:',
          stockErr.message, '| product_id:', ri.product_id);
      } else {
        // Charlie Proof scoping (2026-09-13): same ledger-completeness fix as
        // the sale-side decrement above — restore_stock_for_return is a
        // no-read atomic RPC (+qty at the DB level, deliberately no race
        // window), so there's no pre-fetched "before" figure the way the
        // sale-creation path has. Read stock once, after the RPC, and derive
        // before/after algebraically from the known delta — fire-and-forget,
        // this is an audit record, not something the return itself depends on.
        supabase
          .from('products').select('stock_quantity').eq('id', ri.product_id).eq('company_id', req.companyId).single()
          .then(({ data: prod }) => {
            if (!prod) return;
            const after = prod.stock_quantity;
            const before = after - ri.quantity;
            return supabase.from('inventory_adjustments').insert({
              company_id:      req.companyId,
              product_id:      ri.product_id,
              adjusted_by:     req.user.userId,
              quantity_before: before,
              quantity_change: ri.quantity,
              quantity_after:  after,
              reason:          'sale_return',
              notes:           `Return of sale #${sale.id}${sale.sale_number ? ' (' + sale.sale_number + ')' : ''}`,
            });
          })
          .catch(err => console.error('[Sales] inventory_adjustments return ledger write failed:', err.message));
      }

      // Serial Number Tracking (2026-07-31) — release the returned unit's
      // serial back to 'in_stock' so it can be sold again. No-op for
      // non-serial-tracked products. Same orig lookup refundAmount already
      // does above (sale.sale_items row for this product on this sale).
      const orig = sale.sale_items.find(si => si.product_id === ri.product_id);
      await releaseSerialsForReturn({
        companyId: req.companyId, productId: ri.product_id, saleItemId: orig?.id, quantity: ri.quantity,
      });
    }

    await auditFromReq(req, 'RETURN', 'sale', sale.id, {
      module:   'pos',
      metadata: { refund_amount: refundAmount, refund_method, reason },
    });
    posAuditFromReq(req, POS_EVENTS.SALE_RETURNED, {
      saleId:         sale.id,
      tillSessionId:  sale.till_session_id || null,
      beforeSnapshot: { status: sale.status, total_amount: sale.total_amount },
      afterSnapshot:  { refund_amount: refundAmount, refund_method, items_returned: itemsToReturn.length },
      metadata:       { reason, return_id: ret.id },
    });

    let reversal = null;
    if (accountPortionOfReturn > 0 && sale.customer_id) {
      posAuditFromReq(req, POS_EVENTS.CUSTOMER_ACCOUNT_RETURN_MANAGER_APPROVED, {
        saleId: sale.id,
        metadata: { customer_id: sale.customer_id, amount: accountPortionOfReturn, return_id: ret.id, approved_by_role: req.user.role },
      });

      const reversalResult = await reverseAccountChargeForReturn({
        companyId: req.companyId, customerId: sale.customer_id, saleId: sale.id, returnId: ret.id,
        saleNumber: sale.sale_number, amount: accountPortionOfReturn, reason, userId: req.user.userId,
      });

      if (reversalResult.ok) {
        reversal = reversalResult.transaction;
        posAuditFromReq(req, reversalResult.wasDuplicate ? POS_EVENTS.CUSTOMER_ACCOUNT_RETURN_REVERSAL_REPLAYED : POS_EVENTS.CUSTOMER_ACCOUNT_RETURN_REVERSED, {
          saleId: sale.id,
          afterSnapshot: { customer_id: sale.customer_id, amount: accountPortionOfReturn, new_balance: reversalResult.newBalance },
          metadata: { return_id: ret.id, transaction_id: reversalResult.transaction.id, reason },
        });
      } else {
        // CRITICAL: the return is already recorded and stock already restored —
        // this must never throw and roll that back. Logged loudly, matching
        // the same rule as postAccountCharge / reverseAccountCharge.
        console.error('[Sales] CRITICAL: return account-reversal failed after return succeeded:', ret.id, reversalResult.error);
        posAuditFromReq(req, POS_EVENTS.CUSTOMER_ACCOUNT_RETURN_REVERSAL_FAILED, {
          saleId: sale.id,
          metadata: { return_id: ret.id, customer_id: sale.customer_id, amount: accountPortionOfReturn, error: reversalResult.error },
        });
      }
    }

    res.status(201).json({ return: ret, reversal });
  } catch (err) {
    console.error('[Sales] Return error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/pos/sales/:id/fulfill
 * Customer collects an order (status 'on_order') and settles whatever
 * balance is still owed.
 *
 * CAS-guarded: the status UPDATE only succeeds `WHERE status = 'on_order'`,
 * so a retried/double-tapped fulfill request finds zero rows updated on
 * the second attempt and gets a clean "not an open order" response instead
 * of double-charging the remaining balance — the same protection pattern
 * as /void's double-void guard, no separate idempotency_key needed because
 * (unlike returns) fulfillment is a one-time terminal transition per order.
 *
 * Body: { payment_method } — required only if a balance remains; ignored
 * (no-op) if the order was already paid in full at order time.
 */
router.post('/:id/fulfill', requirePermission('SALES.CREATE'), async (req, res) => {
  try {
    const { payment_method } = req.body;

    const { data: order } = await supabase
      .from('sales')
      .select('*, sale_payments(*)')
      .eq('id', req.params.id)
      .eq('company_id', req.companyId)
      .single();

    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.status !== 'on_order') {
      return res.status(400).json({ error: `This sale is not an open order (status: ${order.status})` });
    }

    const amountPaid = (order.sale_payments || []).reduce((s, p) => s + (parseFloat(p.amount) || 0), 0);
    const amountOwed = Math.round((parseFloat(order.total_amount || 0) - amountPaid) * 100) / 100;

    if (amountOwed > 0.01 && !payment_method) {
      return res.status(400).json({ error: 'payment_method is required to settle the remaining balance', amount_owed: amountOwed });
    }

    let finalPayment = null;
    if (amountOwed > 0.01) {
      const { data: paymentRow, error: paymentErr } = await supabase
        .from('sale_payments')
        .insert({
          company_id: req.companyId, sale_id: order.id, payment_method,
          amount: amountOwed, status: 'completed', processed_by: req.user.userId,
          processed_at: new Date().toISOString(),
        })
        .select().single();
      if (paymentErr) return res.status(500).json({ error: paymentErr.message });
      finalPayment = paymentRow;
    }

    // CAS-guarded — see doc comment above.
    const { data: fulfilled, error: fulfillErr } = await supabase
      .from('sales')
      .update({ status: 'completed', payment_status: 'completed' })
      .eq('id', order.id)
      .eq('company_id', req.companyId)
      .eq('status', 'on_order')
      .select('*, sale_items(*), sale_payments(*)')
      .maybeSingle();

    if (fulfillErr) return res.status(500).json({ error: fulfillErr.message });
    if (!fulfilled) return res.status(400).json({ error: 'This order was already fulfilled or cancelled' });

    await auditFromReq(req, 'UPDATE', 'sale', order.id, {
      module: 'pos',
      oldValue: { status: 'on_order' },
      newValue: { status: 'completed', amount_settled: amountOwed },
    });
    posAuditFromReq(req, POS_EVENTS.ORDER_FULFILLED, {
      saleId: order.id, tillSessionId: order.till_session_id || null,
      beforeSnapshot: { status: 'on_order', amount_paid: amountPaid },
      afterSnapshot: { status: 'completed', amount_settled: amountOwed },
      metadata: { sale_number: order.sale_number },
    });

    let reversal = null;
    if (amountOwed > 0.01 && payment_method === 'account' && order.customer_id) {
      const chargeResult = await postAccountCharge({
        companyId: req.companyId, customerId: order.customer_id, saleId: order.id,
        saleNumber: order.sale_number, amount: amountOwed, userId: req.user.userId,
      });
      if (chargeResult.ok) {
        reversal = chargeResult.transaction;
        posAuditFromReq(req, POS_EVENTS.CUSTOMER_ACCOUNT_CHARGE_POSTED, {
          saleId: order.id, tillSessionId: order.till_session_id || null,
          afterSnapshot: { customer_id: order.customer_id, amount: amountOwed, new_balance: chargeResult.newBalance },
          metadata: { sale_number: order.sale_number, transaction_id: chargeResult.transaction.id, order_final_settlement: true },
        });
      } else {
        console.error('[Sales] CRITICAL: order final-settlement account charge failed after fulfill succeeded:', order.id, chargeResult.error);
        posAuditFromReq(req, POS_EVENTS.CUSTOMER_ACCOUNT_CHARGE_FAILED, {
          saleId: order.id, tillSessionId: order.till_session_id || null,
          metadata: { sale_number: order.sale_number, customer_id: order.customer_id, amount: amountOwed, error: chargeResult.error },
        });
      }
    }

    // Workstream 99: fulfillment is the real "goods received" moment for an
    // Order (not order-creation/deposit time, when nothing has actually been
    // picked up yet) — sync here, using the account tender across BOTH the
    // deposit and the final settlement (either leg qualifies), not just this
    // request's own payment_method.
    const anyAccountTender = (fulfilled.sale_payments || []).some(p => p.payment_method === 'account');
    if (anyAccountTender && order.customer_id) {
      try {
        await syncAccountSaleToLinkedBuyerPO({
          companyId: req.companyId, customerId: order.customer_id, saleId: order.id, saleNumber: order.sale_number,
          saleItems: (fulfilled.sale_items || []).map(i => ({ product_id: i.product_id, quantity: i.quantity })),
          userId: req.user.userId,
        });
      } catch (syncErr) {
        console.error('[Sales] syncAccountSaleToLinkedBuyerPO threw (fulfill):', syncErr.message);
      }
    }

    res.json({ sale: fulfilled, final_payment: finalPayment, reversal });
  } catch (err) {
    console.error('[Sales] Fulfill order error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/pos/sales/:id/cancel-order
 * Order never collected — restore the reserved stock and reverse any
 * deposit paid on account. Reuses the exact same building blocks as
 * /void (account-reversal, manager-tier gate) and /return (stock
 * restoration via restore_stock_for_return), rather than duplicating
 * either. Terminal status is 'voided' — the same status a regular void
 * uses — so every existing report/query that already distinguishes
 * completed vs voided sales handles a cancelled order correctly with zero
 * additional changes.
 *
 * Manager-tier gate mirrors /void exactly: only escalates to SALES.REFUND
 * when there's a real account-funded deposit to reverse.
 */
router.post('/:id/cancel-order', requirePermission('SALES.VOID'), async (req, res) => {
  try {
    const { reason } = req.body;
    if (!reason) return res.status(400).json({ error: 'Cancellation reason is required' });

    const { data: order } = await supabase
      .from('sales')
      .select('*, sale_items(*), sale_payments(*)')
      .eq('id', req.params.id)
      .eq('company_id', req.companyId)
      .single();

    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.status !== 'on_order') {
      return res.status(400).json({ error: `This sale is not an open order (status: ${order.status})` });
    }

    const depositAccountAmount = Math.round((order.sale_payments || [])
      .filter(p => p.payment_method === 'account')
      .reduce((s, p) => s + (parseFloat(p.amount) || 0), 0) * 100) / 100;

    if (depositAccountAmount > 0 && !hasPermission(req.user.role, 'SALES', 'REFUND')) {
      return res.status(403).json({
        error: 'Cancelling this order reverses a customer\'s owed balance and requires management approval (SALES.REFUND)',
      });
    }

    // CAS-guarded status update — same double-cancel protection as /void.
    const { data: cancelled, error: cancelErr } = await supabase
      .from('sales')
      .update({ status: 'voided', void_reason: reason, voided_by: req.user.userId, voided_at: new Date().toISOString() })
      .eq('id', order.id)
      .eq('company_id', req.companyId)
      .eq('status', 'on_order')
      .select()
      .maybeSingle();

    if (cancelErr) return res.status(500).json({ error: cancelErr.message });
    if (!cancelled) return res.status(400).json({ error: 'This order was already fulfilled or cancelled' });

    // Restore stock for every reserved item — same RPC /return uses.
    for (const item of (order.sale_items || [])) {
      if (!item.product_id || !item.quantity) continue;
      const { error: stockErr } = await supabase.rpc('restore_stock_for_return', {
        p_product_id: item.product_id,
        p_quantity:   item.quantity,
        p_company_id: req.companyId,
      });
      if (stockErr) {
        console.warn('[Sales] restore_stock_for_return (cancel-order) non-fatal error:', stockErr.message, '| product_id:', item.product_id);
      }

      // Serial Number Tracking (2026-07-31) — same release as /return above.
      // item here already IS the sale_item row, so item.id is the
      // sale_item_id directly, no extra lookup needed.
      await releaseSerialsForReturn({
        companyId: req.companyId, productId: item.product_id, saleItemId: item.id, quantity: item.quantity,
      });
    }

    await auditFromReq(req, 'VOID', 'sale', order.id, {
      module: 'pos',
      oldValue: { status: 'on_order' },
      newValue: { status: 'voided', void_reason: reason },
      metadata: { sale_number: order.sale_number, reason },
    });
    posAuditFromReq(req, POS_EVENTS.ORDER_CANCELLED, {
      saleId: order.id, tillSessionId: order.till_session_id || null,
      beforeSnapshot: { status: 'on_order' },
      afterSnapshot: { status: 'voided', void_reason: reason },
      metadata: { reason, items_restored: (order.sale_items || []).length },
    });

    let reversal = null;
    if (depositAccountAmount > 0 && order.customer_id) {
      posAuditFromReq(req, POS_EVENTS.CUSTOMER_ACCOUNT_REVERSAL_MANAGER_APPROVED, {
        saleId: order.id,
        metadata: { customer_id: order.customer_id, amount: depositAccountAmount, approved_by_role: req.user.role },
      });

      const reversalResult = await reverseAccountCharge({
        companyId: req.companyId, customerId: order.customer_id, saleId: order.id,
        saleNumber: order.sale_number, amount: depositAccountAmount, reason, userId: req.user.userId,
      });

      if (reversalResult.ok) {
        reversal = reversalResult.transaction;
        posAuditFromReq(req, reversalResult.wasDuplicate ? POS_EVENTS.CUSTOMER_ACCOUNT_REVERSAL_REPLAYED : POS_EVENTS.CUSTOMER_ACCOUNT_CHARGE_REVERSED, {
          saleId: order.id,
          afterSnapshot: { customer_id: order.customer_id, amount: depositAccountAmount, new_balance: reversalResult.newBalance },
          metadata: { sale_number: order.sale_number, transaction_id: reversalResult.transaction.id, reason },
        });
      } else {
        console.error('[Sales] CRITICAL: order deposit reversal failed after cancel-order succeeded:', order.id, reversalResult.error);
        posAuditFromReq(req, POS_EVENTS.CUSTOMER_ACCOUNT_REVERSAL_FAILED, {
          saleId: order.id,
          metadata: { sale_number: order.sale_number, customer_id: order.customer_id, amount: depositAccountAmount, error: reversalResult.error },
        });
      }
    }

    res.json({ sale: cancelled, reversal });
  } catch (err) {
    console.error('[Sales] Cancel order error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
// Additive named exports alongside the router — reused by
// purchase-orders.js's createAccountSaleFromPO() (Workstream 87 invoicing
// rework) so a PO-generated account sale uses the exact same sale-number
// format and customer-ledger-charge logic a manually-rung till sale does,
// rather than duplicating either. Zero change to router behaviour.
module.exports.generateSaleNumber = generateSaleNumber;
module.exports.adjustCustomerAccountLedger = adjustCustomerAccountLedger;
