/**
 * ============================================================================
 * SEAN AI — Express API Routes
 * ============================================================================
 * REST endpoints for the SEAN AI module. All routes are prefixed with
 * /api/sean and protected by authenticateToken + requireModule('sean').
 *
 * Endpoints:
 *   POST   /suggest         — Get allocation/question suggestion
 *   POST   /learn           — Learn from user correction
 *   POST   /chat            — General SEAN chat (intent classification)
 *   POST   /calculate       — SA tax/VAT calculations
 *   GET    /categories      — List allocation categories
 *   GET    /stats           — SEAN usage statistics
 *   GET    /codex           — List company codex entries
 *   POST   /codex/teach     — Teach SEAN new knowledge
 *   GET    /codex/search    — Search knowledge base
 *   GET    /transactions    — List bank transactions
 *   POST   /transactions    — Add bank transaction(s)
 *   PATCH  /transactions/:id — Update transaction allocation
 * ============================================================================
 */

const express = require('express');
const router = express.Router();
const { requireCompany } = require('../middleware/auth');

// Audit K1 (2026-11-27): every Sean route needs a selected company. /coaching has
// its own gate and is deliberately left untouched (Coaching is out of scope, F2).
router.use((req, res, next) => (req.path.startsWith('/coaching') ? next() : requireCompany(req, res, next)));

const SeanDecisionEngine = require('./decision-engine');
const SeanEncryption = require('./encryption');
const { ALLOCATION_CATEGORIES, suggestCategoryLocal, getAlternativeSuggestions, normalizeDescription } = require('./allocations');
const { processCalculation, parseCalculationRequest, formatZAR } = require('./calculations');
const { parseTeachMessage } = require('./knowledge-base');
const TeachPaytimeService  = require('./teach-paytime-service');

// ─── Data Store ─────────────────────────────────────────────────────────────

const { supabaseSeanStore } = require('./supabase-store');
const dataStore = supabaseSeanStore;

// Direct Supabase client — used by teach routes for store writes
const { supabase: supabaseDb } = require('../config/database');

// ─── Helper: Get Engine for Request ──────────────────────────────────────────

// No fallback to company 1 (audit K1): a token without a company (e.g. a user
// reached only through a practice invitation) used to read and write Sean data AS
// company 1 (Lorenco Ecosystem). requireCompany above guarantees req.companyId.
function getEngine(req) {
  const companyId = getCompanyId(req);
  const key = process.env.SEAN_DEFAULT_KEY || SeanEncryption.generateCompanyKey(String(companyId));
  return new SeanDecisionEngine(companyId, key, dataStore);
}

function getCompanyId(req) {
  if (!req.companyId) throw Object.assign(new Error('Company not selected'), { status: 400 });
  return req.companyId;
}

// ─── POST /suggest — Get Allocation Suggestion ──────────────────────────────

router.post('/suggest', async (req, res) => {
  try {
    const { description, amount, type, merchant } = req.body;

    if (!description) {
      return res.status(400).json({ error: 'description is required' });
    }

    const engine = getEngine(req);
    const context = {
      type: 'allocation',
      description: description,
      amount: amount || 0,
      transactionType: type || (amount < 0 ? 'debit' : 'credit'),
      merchant: merchant || description,
      question: null
    };

    const decision = await engine.makeDecision(context);

    // Add alternative suggestions for low confidence
    let alternatives = [];
    if (decision.confidence < 80) {
      alternatives = getAlternativeSuggestions(description, amount);
    }

    res.json({
      suggestion: decision.suggestion,
      confidence: decision.confidence,
      method: decision.method,
      reasoning: decision.reasoning,
      citations: decision.citations || [],
      alternatives: alternatives,
      requiresConfirmation: decision.confidence < 80,
      meta: {
        pipeline: decision.pipeline || [],
        processingTime: decision.processingTime
      }
    });
  } catch (err) {
    console.error('SEAN /suggest error:', err.message);
    res.status(500).json({ error: 'Failed to generate suggestion' });
  }
});

// ─── POST /learn — Learn from User Correction ──────────────────────────────

router.post('/learn', async (req, res) => {
  try {
    const { description, amount, category, merchant, wasCorrect, originalSuggestion } = req.body;

    if (!description || !category) {
      return res.status(400).json({ error: 'description and category are required' });
    }

    const engine = getEngine(req);
    const context = {
      type: 'allocation',
      description,
      amount: amount || 0,
      merchant: merchant || description
    };

    const userDecision = {
      category,
      originalSuggestion: originalSuggestion || null
    };

    await engine.learn(context, userDecision, wasCorrect !== false);

    res.json({
      success: true,
      message: `Learned: "${normalizeDescription(description)}" → ${category}`,
      note: 'SEAN will remember this for future transactions'
    });
  } catch (err) {
    console.error('SEAN /learn error:', err.message);
    res.status(500).json({ error: 'Failed to learn from correction' });
  }
});

// ─── POST /chat — General SEAN Chat ─────────────────────────────────────────

router.post('/chat', async (req, res) => {
  try {
    const { message, conversationContext } = req.body;

    if (!message) {
      return res.status(400).json({ error: 'message is required' });
    }

    const engine = getEngine(req);

    // Classify intent first
    const intent = engine.classifyIntent({ question: message, description: message });

    let context;
    switch (intent) {
      case 'CALCULATION':
        context = { type: 'question', question: message };
        break;
      case 'TEACH':
        context = { type: 'teach', question: message };
        break;
      case 'ALLOCATION':
        context = { type: 'allocation', description: message, amount: 0, merchant: message };
        break;
      default:
        context = { type: 'question', question: message };
    }

    const decision = await engine.makeDecision(context);

    // Build a human-readable answer string from the decision
    let answer;
    const sugg = decision.suggestion;
    if (typeof sugg === 'string' && sugg) {
      answer = sugg;
    } else if (sugg && typeof sugg === 'object') {
      // Format calculation result objects into readable text
      const fmt = (n) => typeof n === 'number' ? `R ${n.toFixed(2)}` : n;
      if (sugg.paye !== undefined) {
        // PAYE / income tax result
        answer = `PAYE: ${fmt(sugg.paye)}\nAnnual Tax: ${fmt(sugg.annualTax)}\nMonthly Tax: ${fmt(sugg.monthlyTax ?? sugg.paye)}\nUIF: ${fmt(sugg.uif ?? sugg.employeeUIF)}\nNet Pay: ${fmt(sugg.netPay ?? sugg.monthlyNet)}`;
      } else if (sugg.vat !== undefined && sugg.including !== undefined) {
        // VAT result
        answer = `Excl. VAT: ${fmt(sugg.excluding)}\nVAT (15%): ${fmt(sugg.vat)}\nIncl. VAT: ${fmt(sugg.including)}`;
      } else if (sugg.vatBack !== undefined) {
        // VAT back-calculation
        answer = `Incl. VAT: ${fmt(sugg.including)}\nVAT portion: ${fmt(sugg.vatBack ?? sugg.vat)}\nExcl. VAT: ${fmt(sugg.excluding)}`;
      } else {
        // Generic object — render as key: value lines
        answer = Object.entries(sugg)
          .filter(([, v]) => v !== null && v !== undefined)
          .map(([k, v]) => `${k.replace(/_/g,' ')}: ${typeof v === 'number' ? fmt(v) : v}`)
          .join('\n');
      }
    } else {
      answer = decision.reasoning || 'I\'m not sure about that. Can you teach me?';
    }

    res.json({
      intent,
      answer,
      rawResult: typeof sugg === 'object' ? sugg : null,
      confidence: decision.confidence,
      method: decision.method,
      citations: decision.citations || [],
      requiresAction: intent === 'TEACH' || (intent === 'ALLOCATION' && decision.confidence < 80),
      meta: {
        pipeline: decision.pipeline || [],
        detectedType: context.type
      }
    });
  } catch (err) {
    console.error('SEAN /chat error:', err.message);
    res.status(500).json({ error: 'Failed to process chat message' });
  }
});

// ─── POST /calculate — SA Tax/VAT Calculations ─────────────────────────────

router.post('/calculate', async (req, res) => {
  try {
    const { query, type, amount, params } = req.body;

    // If a natural language query is provided, parse it
    if (query) {
      const parsed = parseCalculationRequest(query);
      if (parsed) {
        const result = processCalculation(parsed);
        return res.json({
          success: true,
          query,
          parsed,
          result,
          formatted: typeof result === 'number' ? formatZAR(result) : result
        });
      }
      return res.status(400).json({ error: 'Could not parse calculation request', hint: 'Try: "VAT on R1000 excl" or "PAYE salary R25000 30 years old"' });
    }

    // Structured calculation
    if (type && amount !== undefined) {
      const parsed = { type, amount, ...params };
      const result = processCalculation(parsed);
      return res.json({
        success: true,
        type,
        amount,
        result,
        formatted: typeof result === 'number' ? formatZAR(result) : result
      });
    }

    res.status(400).json({ error: 'Provide query (natural language) or type + amount' });
  } catch (err) {
    console.error('SEAN /calculate error:', err.message);
    res.status(500).json({ error: 'Calculation failed' });
  }
});

// ─── GET /categories — List Allocation Categories ───────────────────────────

router.get('/categories', (req, res) => {
  const categories = ALLOCATION_CATEGORIES.map(cat => ({
    code: cat.code,
    label: cat.label,
    taxCategory: cat.taxCategory,
    vatClaimable: cat.vatClaimable,
    description: cat.description || null
  }));

  res.json({
    count: categories.length,
    categories
  });
});

// ─── GET /stats — SEAN Usage Statistics ─────────────────────────────────────

router.get('/stats', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const stats = dataStore.getSeanStats(companyId);

    res.json({
      companyId,
      ...stats,
      version: '1.0.0',
      mode: 'live'
    });
  } catch (err) {
    console.error('SEAN /stats error:', err.message);
    res.status(500).json({ error: 'Failed to retrieve stats' });
  }
});

// ─── GET /codex — List Company Codex Entries ────────────────────────────────

router.get('/codex', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const items = dataStore.getKnowledgeItems(companyId);

    res.json({
      count: items.length,
      items: items.map(item => ({
        id: item.id,
        title: item.title,
        domain: item.domain,
        layer: item.layer,
        contentType: item.content_type,
        citationId: item.citation_id,
        status: item.status,
        tags: item.tags || [],
        createdAt: item.created_at,
        updatedAt: item.updated_at
      }))
    });
  } catch (err) {
    console.error('SEAN /codex error:', err.message);
    res.status(500).json({ error: 'Failed to retrieve codex entries' });
  }
});

// ─── POST /codex/teach — Teach SEAN New Knowledge ───────────────────────────

router.post('/codex/teach', async (req, res) => {
  try {
    const { message, domain, title } = req.body;

    if (!message) {
      return res.status(400).json({ error: 'message is required. Format: "LEER: ..." or "TEACH: ..." or "SAVE TO CODEX: ..."' });
    }

    const companyId = getCompanyId(req);
    const engine = getEngine(req);

    // Use the teach handler
    const context = { type: 'teach', question: message };
    const decision = await engine.makeDecision(context);

    if (decision.method === 'codex_teach' || decision.method === 'teach') {
      res.json({
        success: true,
        message: decision.suggestion || 'Knowledge saved to codex',
        citation: decision.citations?.[0] || null,
        meta: {
          domain: domain || decision.domain || 'OTHER',
          method: decision.method
        }
      });
    } else {
      res.json({
        success: false,
        message: 'Could not parse as teach command. Use format: "LEER: [title] | [content]" or "TEACH: [knowledge]"',
        hint: decision.reasoning
      });
    }
  } catch (err) {
    console.error('SEAN /codex/teach error:', err.message);
    res.status(500).json({ error: 'Failed to teach SEAN' });
  }
});

// ─── GET /codex/search — Search Knowledge Base ──────────────────────────────

router.get('/codex/search', async (req, res) => {
  try {
    const { q, domain } = req.query;

    if (!q) {
      return res.status(400).json({ error: 'q (query) parameter is required' });
    }

    const companyId = getCompanyId(req);
    const results = dataStore.searchKnowledgeItems(q, domain);

    res.json({
      query: q,
      domain: domain || 'all',
      count: results.length,
      items: results.map(item => ({
        id: item.id,
        title: item.title,
        domain: item.domain,
        contentType: item.content_type,
        citationId: item.citation_id,
        tags: item.tags || []
      }))
    });
  } catch (err) {
    console.error('SEAN /codex/search error:', err.message);
    res.status(500).json({ error: 'Failed to search knowledge base' });
  }
});

// ─── GET /transactions — List Bank Transactions ─────────────────────────────

router.get('/transactions', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const { unallocated, category, limit } = req.query;

    const filters = {};
    if (unallocated === 'true') filters.unallocated = true;
    if (category) filters.category = category;

    let txns = await dataStore.getBankTransactions(companyId, filters);
    if (limit) txns = txns.slice(0, parseInt(limit));

    res.json({
      count: txns.length,
      transactions: txns.map(t => ({
        id: t.id,
        date: t.date,
        description: t.description,
        amount: t.amount,
        type: t.type,
        merchant: t.merchant,
        suggestedCategory: t.suggested_category,
        confirmedCategory: t.confirmed_category,
        confidence: t.confidence,
        matchType: t.match_type,
        allocatedBy: t.allocated_by
      }))
    });
  } catch (err) {
    console.error('SEAN /transactions error:', err.message);
    res.status(500).json({ error: 'Failed to retrieve transactions' });
  }
});

// ─── POST /transactions — Add Bank Transaction(s) ──────────────────────────

router.post('/transactions', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const transactions = Array.isArray(req.body) ? req.body : [req.body];
    const engine = getEngine(req);

    const results = [];

    for (const txn of transactions) {
      if (!txn.description || txn.amount === undefined) {
        results.push({ error: 'description and amount are required', input: txn });
        continue;
      }

      // Auto-suggest category for each transaction
      const context = {
        type: 'allocation',
        description: txn.description,
        amount: txn.amount,
        merchant: txn.merchant || txn.description,
        transactionType: txn.type || (txn.amount < 0 ? 'debit' : 'credit')
      };

      const decision = await engine.makeDecision(context);

      const saved = dataStore.addBankTransaction({
        company_id: companyId,
        date: txn.date || new Date().toISOString().split('T')[0],
        description: txn.description,
        amount: txn.amount,
        type: txn.type || (txn.amount < 0 ? 'debit' : 'credit'),
        merchant: txn.merchant || null,
        suggested_category: decision.suggestion?.category || decision.suggestion || null,
        confirmed_category: decision.confidence >= 95 ? (decision.suggestion?.category || decision.suggestion) : null,
        confidence: decision.confidence,
        match_type: decision.method,
        allocated_by: decision.confidence >= 95 ? 'sean' : null
      });

      results.push({
        id: saved.id,
        description: txn.description,
        amount: txn.amount,
        suggestedCategory: decision.suggestion?.category || decision.suggestion,
        confidence: decision.confidence,
        autoAllocated: decision.confidence >= 95,
        reasoning: decision.reasoning,
        method: decision.method
      });
    }

    res.json({
      processed: results.length,
      autoAllocated: results.filter(r => r.autoAllocated).length,
      needsReview: results.filter(r => !r.autoAllocated && !r.error).length,
      results
    });
  } catch (err) {
    console.error('SEAN /transactions error:', err.message);
    res.status(500).json({ error: 'Failed to process transactions' });
  }
});

// ─── PATCH /transactions/:id — Update Transaction Allocation ────────────────

router.patch('/transactions/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { category, learn } = req.body;
    const companyId = getCompanyId(req);

    if (!category) {
      return res.status(400).json({ error: 'category is required' });
    }

    const txn = dataStore.updateBankTransaction(parseInt(id), companyId, {
      confirmed_category: category,
      allocated_by: 'user'
    });

    if (!txn) {
      return res.status(404).json({ error: 'Transaction not found' });
    }

    // Optionally learn from this correction
    if (learn !== false) {
      const engine = getEngine(req);
      const wasCorrect = txn.suggested_category === category;
      await engine.learn(
        { type: 'allocation', description: txn.description, amount: txn.amount, merchant: txn.merchant },
        { category, originalSuggestion: txn.suggested_category },
        wasCorrect
      );
    }

    res.json({
      success: true,
      transaction: {
        id: txn.id,
        description: txn.description,
        confirmedCategory: txn.confirmed_category,
        learned: learn !== false
      }
    });
  } catch (err) {
    console.error('SEAN /transactions/:id error:', err.message);
    res.status(500).json({ error: 'Failed to update transaction' });
  }
});

// ─── GET /learning-log — View Learning History ──────────────────────────────

router.get('/learning-log', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const limit = parseInt(req.query.limit) || 50;
    const logs = dataStore.getLearningLog(companyId, limit);

    res.json({
      count: logs.length,
      logs: logs.map(l => ({
        id: l.id,
        type: l.interaction_type,
        input: l.input_context,
        response: l.response_given,
        wasCorrect: l.was_correct,
        createdAt: l.created_at
      }))
    });
  } catch (err) {
    console.error('SEAN /learning-log error:', err.message);
    res.status(500).json({ error: 'Failed to retrieve learning log' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// UNIVERSAL CASH BOOK IMPORTER ENDPOINTS
// ═══════════════════════════════════════════════════════════════════════════

const multer = require('multer');
const path = require('path');
const fs = require('fs');
const UniversalImporter = require('./universal-importer/index');

// Multer config — store in memory for processing, limit to 20MB
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowedExt = ['.xlsx', '.xls', '.csv', '.xlsm', '.xlsb'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowedExt.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error(`Unsupported file type: ${ext}. Allowed: ${allowedExt.join(', ')}`));
    }
  }
});

// ─── POST /import/upload — Upload & Import Cash Book ────────────────────────

router.post('/import/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded. Send as multipart/form-data with field name "file".' });
    }

    const companyId = getCompanyId(req);
    const engine = getEngine(req);
    const options = {
      companyId,
      decisionEngine: engine,
      dataStore,
      autoConfirmThreshold: parseInt(req.body.threshold) || 85,
      extractVAT: req.body.extractVAT !== 'false',
      createJournals: req.body.createJournals !== 'false',
      checkDuplicates: req.body.checkDuplicates !== 'false'
    };

    const importer = new UniversalImporter(options);
    const result = await importer.import(req.file.buffer, req.file.originalname);

    const statusCode = result.success ? 200 : 422;
    res.status(statusCode).json(result);
  } catch (err) {
    console.error('SEAN /import/upload error:', err.message);
    if (err.message.includes('Unsupported file type')) {
      return res.status(400).json({ error: err.message });
    }
    res.status(500).json({ error: 'Import failed: ' + err.message });
  }
});

// ─── POST /import/preview — Preview file without importing ──────────────────

router.post('/import/preview', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded.' });
    }

    const companyId = getCompanyId(req);
    const importer = new UniversalImporter({ companyId, dataStore });
    const preview = await importer.preview(req.file.buffer, req.file.originalname);

    res.json(preview);
  } catch (err) {
    console.error('SEAN /import/preview error:', err.message);
    res.status(500).json({ error: 'Preview failed: ' + err.message });
  }
});

// ─── POST /import/confirm — Confirm user allocations for review items ───────

router.post('/import/confirm', async (req, res) => {
  try {
    const { importId, transactions } = req.body;

    if (!importId || !transactions || !Array.isArray(transactions)) {
      return res.status(400).json({ error: 'importId and transactions array required' });
    }

    const companyId = getCompanyId(req);
    const engine = getEngine(req);
    const importer = new UniversalImporter({
      companyId,
      decisionEngine: engine,
      dataStore,
      extractVAT: true,
      createJournals: true
    });

    const result = await importer.confirmAllocations(importId, transactions);
    res.json(result);
  } catch (err) {
    console.error('SEAN /import/confirm error:', err.message);
    res.status(500).json({ error: 'Confirmation failed: ' + err.message });
  }
});

// ─── GET /import/history — Import history ───────────────────────────────────

router.get('/import/history', async (req, res) => {
  try {
    const companyId = getCompanyId(req);

    if (dataStore && dataStore.getImportLogs) {
      const logs = dataStore.getImportLogs(companyId);
      res.json({ count: logs.length, imports: logs });
    } else {
      res.json({ count: 0, imports: [] });
    }
  } catch (err) {
    console.error('SEAN /import/history error:', err.message);
    res.status(500).json({ error: 'Failed to retrieve import history' });
  }
});

// ─── GET /import/:importId — Get specific import details ────────────────────

router.get('/import/:importId', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const { importId } = req.params;

    if (dataStore && dataStore.getImportLog) {
      const log = dataStore.getImportLog(companyId, importId);
      if (!log) {
        return res.status(404).json({ error: 'Import not found' });
      }

      // Get transactions from this import
      const allTxns = dataStore.getBankTransactions(companyId);
      const importTxns = allTxns.filter(t => t.import_id === importId);

      res.json({
        import: log,
        transactions: importTxns.map(t => ({
          id: t.id,
          date: t.date,
          description: t.description,
          amount: t.amount,
          type: t.type,
          suggestedCategory: t.suggested_category,
          confirmedCategory: t.confirmed_category,
          confidence: t.confidence,
          allocatedBy: t.allocated_by
        }))
      });
    } else {
      res.status(404).json({ error: 'Import not found' });
    }
  } catch (err) {
    console.error('SEAN /import/:importId error:', err.message);
    res.status(500).json({ error: 'Failed to retrieve import details' });
  }
});

// ─── Mount Paytime IRP5 Learning Routes ─────────────────────────────────────
// All routes prefixed with /paytime (so full path: /api/sean/paytime/...)
const irp5Routes = require('./irp5-routes');
router.use('/paytime', irp5Routes);

// ─── Mount SEAN Transaction Store (Generic Approval Engine) ──────────────────
// All routes prefixed with /store (so full path: /api/sean/store/...)
const transactionStoreRoutes = require('./transaction-store-routes');
router.use('/store', transactionStoreRoutes);

// ─── Mount SEAN Coaching Routes ───────────────────────────────────────────────
// Company-scoped coaching case store + rule-based pattern engine.
// Full path: /api/sean/coaching/...
// Migration: backend/config/migrations/023_sean_coaching_cases.sql
const coachingRoutes = require('./coaching-routes');
router.use('/coaching', coachingRoutes);

// ═══════════════════════════════════════════════════════════════════════════
// BANK LEARNING API — Ecosystem apps registry + allocation learning
// ═══════════════════════════════════════════════════════════════════════════

const { supabase: seanSupabase } = require('../config/database');
const bankLearning = require('./bank-learning');
const { requireSuperAdmin } = require('../middleware/auth');

// ─── GET /ecosystem-apps ─────────────────────────────────────────────────────
// List all registered ecosystem apps (SEAN reads dynamically — no code change
// needed when new apps are added to the ecosystem_apps table).

router.get('/ecosystem-apps', async (req, res) => {
  try {
    const { data, error } = await seanSupabase
      .from('ecosystem_apps')
      .select('id, name, slug, description, icon, color, is_active, sort_order')
      .eq('is_active', true)
      .order('sort_order', { ascending: true });

    if (error) throw new Error(error.message);

    res.json({ apps: data || [] });
  } catch (err) {
    console.error('SEAN /ecosystem-apps error:', err.message);
    res.status(500).json({ error: 'Failed to retrieve ecosystem apps' });
  }
});

// ─── GET /bank-learning/stats ────────────────────────────────────────────────

router.get('/bank-learning/stats', async (req, res) => {
  try {
    const stats = await bankLearning.getStats();
    res.json(stats);
  } catch (err) {
    console.error('SEAN /bank-learning/stats error:', err.message);
    res.status(500).json({ error: 'Failed to retrieve learning stats' });
  }
});

// ─── POST /bank-learning/analyze ─────────────────────────────────────────────
// Manually re-run pattern analysis on demand (SEVCO "Analyze Now" button).
// Normally fires automatically after each trusted-source allocation — this
// just lets a Super Admin force it without waiting for the next transaction.

router.post('/bank-learning/analyze', requireSuperAdmin, async (req, res) => {
  try {
    await bankLearning.analyzePatterns();
    res.json({ success: true });
  } catch (err) {
    console.error('SEAN /bank-learning/analyze error:', err.message);
    res.status(500).json({ error: 'Failed to run pattern analysis' });
  }
});

// ─── GET /bank-learning/suggest ──────────────────────────────────────────────
// Used by bank.html Sean button to get an allocation suggestion with
// Codex-backed explanation.

router.get('/bank-learning/suggest', async (req, res) => {
  try {
    const { description, bankName } = req.query;

    if (!description) {
      return res.status(400).json({ error: 'description query parameter is required' });
    }

    const suggestion = await bankLearning.suggestAllocation(description, bankName);

    if (!suggestion) {
      return res.json({ suggestion: null, message: 'No pattern found for this description' });
    }

    res.json({ suggestion });
  } catch (err) {
    console.error('SEAN /bank-learning/suggest error:', err.message);
    res.status(500).json({ error: 'Failed to generate suggestion' });
  }
});

// ─── GET /bank-learning/patterns ─────────────────────────────────────────────
// List learning patterns (Super Admin review panel).
// Query params: status (candidate|proposed|approved|rejected), minConfidence

router.get('/bank-learning/patterns', requireSuperAdmin, async (req, res) => {
  try {
    const { status, minConfidence } = req.query;
    const patterns = await bankLearning.getPatterns({
      status: status || undefined,
      minConfidence: minConfidence ? Number(minConfidence) : undefined
    });
    res.json({ count: patterns.length, patterns });
  } catch (err) {
    console.error('SEAN /bank-learning/patterns error:', err.message);
    res.status(500).json({ error: 'Failed to retrieve patterns' });
  }
});

// ─── GET /bank-learning/proposals ────────────────────────────────────────────
// List pending proposals for Super Admin review.

router.get('/bank-learning/proposals', requireSuperAdmin, async (req, res) => {
  try {
    const proposals = await bankLearning.getProposals();
    res.json({ count: proposals.length, proposals });
  } catch (err) {
    console.error('SEAN /bank-learning/proposals error:', err.message);
    res.status(500).json({ error: 'Failed to retrieve proposals' });
  }
});

// ─── POST /bank-learning/proposals/:id/authorize ─────────────────────────────
// Authorize a learning proposal → pattern promoted to 'approved' and eligible
// for global suggestion. Super Admin only (Rule B2 / CLAUDE.md).

router.post('/bank-learning/proposals/:id/authorize', requireSuperAdmin, async (req, res) => {
  try {
    const proposalId = parseInt(req.params.id);
    const userId = req.user?.userId;

    if (!userId) return res.status(401).json({ error: 'User identity required' });

    const result = await bankLearning.authorizeProposal(proposalId, userId);
    res.json(result);
  } catch (err) {
    console.error('SEAN /bank-learning/proposals/:id/authorize error:', err.message);
    res.status(400).json({ error: err.message || 'Failed to authorize proposal' });
  }
});

// ─── POST /bank-learning/proposals/:id/reject ────────────────────────────────
// Reject a learning proposal. Pattern reverts to 'candidate'. Super Admin only.

router.post('/bank-learning/proposals/:id/reject', requireSuperAdmin, async (req, res) => {
  try {
    const proposalId = parseInt(req.params.id);
    const userId = req.user?.userId;
    const { reason } = req.body;

    if (!userId) return res.status(401).json({ error: 'User identity required' });

    const result = await bankLearning.rejectProposal(proposalId, userId, reason);
    res.json(result);
  } catch (err) {
    console.error('SEAN /bank-learning/proposals/:id/reject error:', err.message);
    res.status(400).json({ error: err.message || 'Failed to reject proposal' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// BANK STATEMENT FORMATS — learned by Sean / local AI (migration 183)
// A format is usable in the company it was learned in at once; for every
// company only after a super user approves it here (Rule B2). Recipes hold
// format only (no transactions or client details).
// ═══════════════════════════════════════════════════════════════════════════

const bankFormatStore = require('./bank-format/formatStore');

router.get('/bank-formats', requireSuperAdmin, async (req, res) => {
  try {
    const formats = await bankFormatStore.listForReview();
    res.json({ count: formats.length, formats });
  } catch (err) {
    console.error('SEAN /bank-formats error:', err.message);
    res.status(500).json({ error: 'Failed to retrieve bank formats' });
  }
});

router.post('/bank-formats/:id/approve', requireSuperAdmin, async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'User identity required' });
    res.json(await bankFormatStore.decide(parseInt(req.params.id), userId, true));
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to approve format' });
  }
});

router.post('/bank-formats/:id/reject', requireSuperAdmin, async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'User identity required' });
    res.json(await bankFormatStore.decide(parseInt(req.params.id), userId, false, req.body?.reason));
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to reject format' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// SLIP LAYOUT LEARNING — what supplier slips look like (migration 182)
// Global, anonymised patterns; usable across companies only after a super
// user approves (Rule B2). Every route is Super Admin only: patterns and
// proposals summarise what several companies confirmed.
// ═══════════════════════════════════════════════════════════════════════════

const slipLayoutLearning = require('./slip-layout-learning');

router.get('/slip-layout-learning/stats', requireSuperAdmin, async (req, res) => {
  try {
    res.json(await slipLayoutLearning.getStats());
  } catch (err) {
    console.error('SEAN /slip-layout-learning/stats error:', err.message);
    res.status(500).json({ error: 'Failed to retrieve slip layout stats' });
  }
});

router.post('/slip-layout-learning/analyze', requireSuperAdmin, async (req, res) => {
  try {
    res.json(await slipLayoutLearning.analyzePatterns());
  } catch (err) {
    console.error('SEAN /slip-layout-learning/analyze error:', err.message);
    res.status(500).json({ error: 'Failed to analyze slip layouts' });
  }
});

router.get('/slip-layout-learning/patterns', requireSuperAdmin, async (req, res) => {
  try {
    const patterns = await slipLayoutLearning.getPatterns({ status: req.query.status || null });
    res.json({ count: patterns.length, patterns });
  } catch (err) {
    console.error('SEAN /slip-layout-learning/patterns error:', err.message);
    res.status(500).json({ error: 'Failed to retrieve slip layout patterns' });
  }
});

router.get('/slip-layout-learning/proposals', requireSuperAdmin, async (req, res) => {
  try {
    const proposals = await slipLayoutLearning.getProposals();
    res.json({ count: proposals.length, proposals });
  } catch (err) {
    console.error('SEAN /slip-layout-learning/proposals error:', err.message);
    res.status(500).json({ error: 'Failed to retrieve slip layout proposals' });
  }
});

router.post('/slip-layout-learning/proposals/:id/authorize', requireSuperAdmin, async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'User identity required' });
    res.json(await slipLayoutLearning.authorizeProposal(parseInt(req.params.id), userId));
  } catch (err) {
    console.error('SEAN /slip-layout-learning/proposals/:id/authorize error:', err.message);
    res.status(400).json({ error: err.message || 'Failed to authorize proposal' });
  }
});

router.post('/slip-layout-learning/proposals/:id/reject', requireSuperAdmin, async (req, res) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'User identity required' });
    res.json(await slipLayoutLearning.rejectProposal(parseInt(req.params.id), userId, req.body?.reason));
  } catch (err) {
    console.error('SEAN /slip-layout-learning/proposals/:id/reject error:', err.message);
    res.status(400).json({ error: err.message || 'Failed to reject proposal' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// PAYTIME MODULE — Aggregation endpoints for the Sean Paytime UI
//
// These are lightweight company-scoped read endpoints that feed the
// Paytime module's Pending Review, Approved Knowledge, and Audit sections.
// No governance logic lives here — this is data aggregation only.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GET /api/sean/paytime/pending-review
 * All Paytime-sourced items from sean_transaction_store for the current company.
 * No super-admin required — scoped to the authenticated company.
 *
 * Query params:
 *   status     — 'pending' | 'approved' | 'discarded' | (blank = all)
 *   entityType — 'payroll_item' | 'paytime_learning' | (blank = all Paytime)
 *   limit      — max rows (default 100, max 500)
 */
router.get('/paytime/pending-review', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const { status, entityType, limit } = req.query;
    const maxLimit = Math.min(parseInt(limit) || 100, 500);

    let q = supabaseDb
      .from('sean_transaction_store')
      .select('*')
      .eq('company_id', companyId)
      .eq('source_app', 'paytime')
      .order('submitted_at', { ascending: false })
      .limit(maxLimit);

    if (status)     q = q.eq('status', status);
    if (entityType) q = q.eq('entity_type', entityType);

    const { data, error } = await q;
    if (error) throw new Error(error.message);

    res.json({ count: data?.length || 0, items: data || [] });
  } catch (err) {
    console.error('[SEAN paytime/pending-review] Error:', err.message);
    res.status(500).json({ error: 'Failed to load Paytime pending review: ' + err.message });
  }
});

/**
 * GET /api/sean/paytime/approved-knowledge
 * Approved global library entries for Paytime entity types.
 * Returns all entity types: payroll_item, paytime_learning.
 * No super-admin required — library is read-only global data.
 */
router.get('/paytime/approved-knowledge', async (req, res) => {
  try {
    const { data, error } = await supabaseDb
      .from('sean_global_library')
      .select('*')
      .in('entity_type', ['payroll_item', 'paytime_learning'])
      .order('item_name');

    if (error) throw new Error(error.message);
    res.json({ count: data?.length || 0, items: data || [] });
  } catch (err) {
    console.error('[SEAN paytime/approved-knowledge] Error:', err.message);
    res.status(500).json({ error: 'Failed to load approved knowledge: ' + err.message });
  }
});

/**
 * GET /api/sean/paytime/audit
 * Sync log entries scoped to the current company, ordered newest first.
 * Read-only. No super-admin required for company's own audit trail.
 *
 * Query params:
 *   limit — max rows (default 100, max 500)
 */
router.get('/paytime/audit', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const maxLimit  = Math.min(parseInt(req.query.limit) || 100, 500);

    const { data, error } = await supabaseDb
      .from('sean_sync_log')
      .select('id, target_company_id, action, field_written, value_written, previous_value, authorized_by, notes, created_at')
      .eq('target_company_id', companyId)
      .order('created_at', { ascending: false })
      .limit(maxLimit);

    if (error) throw new Error(error.message);
    res.json({ count: data?.length || 0, log: data || [] });
  } catch (err) {
    console.error('[SEAN paytime/audit] Error:', err.message);
    res.status(500).json({ error: 'Failed to load audit history: ' + err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// TEACH SEAN — Paytime Learning Proposals
//
// GOVERNANCE (CLAUDE.md Part B — Rules B1–B9):
//   - /parse  : pure text parsing, NO database writes
//   - /proposals : creates PENDING proposals in sean_transaction_store ONLY
//   - Creating proposals does NOT approve, does NOT sync, does NOT modify Paytime
//   - Approval and sync are separate super-admin actions via /api/sean/store/:id/approve
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/sean/teach/paytime/parse
 * Parse raw text and return a structured preview of Paytime learning items.
 * NO database writes — user must confirm via /proposals to persist.
 *
 * Body: { text: "..." }
 * Response: { success, format, importBatchId, items, warnings, duplicatesInBatch }
 */
router.post('/teach/paytime/parse', async (req, res) => {
  try {
    const { text } = req.body;
    if (!text || !String(text).trim()) {
      return res.status(400).json({ error: 'text is required' });
    }

    const result = TeachPaytimeService.parseInput(text);
    if (!result.success) {
      return res.status(422).json({ error: result.error });
    }

    // Audit the parse event (non-blocking)
    const companyId = getCompanyId(req);
    supabaseDb?.from('sean_sync_log').insert({
      action:            'teach_sean_parsed',
      target_company_id: companyId,
      field_written:     'n/a',
      value_written:     JSON.stringify({
        format:     result.format,
        item_count: result.items.length,
        batch_id:   result.importBatchId,
      }).slice(0, 255),
      authorized_by: req.user?.email || 'authenticated_user',
      notes: `Teach Sean parse: ${result.items.length} item(s) extracted (format: ${result.format})`,
    }).then(() => {}).catch(() => {});

    return res.json(result);
  } catch (err) {
    console.error('[SEAN teach/paytime/parse] Error:', err.message);
    res.status(500).json({ error: 'Failed to parse Paytime knowledge: ' + err.message });
  }
});

/**
 * POST /api/sean/teach/paytime/proposals
 * Confirm a parsed preview and create pending Paytime learning proposals
 * in sean_transaction_store. Does NOT approve. Does NOT sync to Paytime.
 *
 * Body: { items: [...], importBatchId: "uuid", sourceText: "original text" }
 * Response: { success, created, skipped, skippedDetails, batchId }
 */
router.post('/teach/paytime/proposals', async (req, res) => {
  try {
    const { items, importBatchId, sourceText } = req.body;
    const companyId = getCompanyId(req);

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'items array is required and must not be empty' });
    }
    if (items.length > 200) {
      return res.status(400).json({ error: 'Maximum 200 items per batch' });
    }

    // Check existing pending proposals to skip real duplicates
    const existingKeys = await TeachPaytimeService.checkExistingProposals(supabaseDb, companyId);

    const created       = [];
    const skippedDetails = [];

    for (const item of items) {
      const itemName = String(item.item_name || '').trim();
      if (!itemName) {
        skippedDetails.push({ item_name: '', reason: 'Empty item name — skipped' });
        continue;
      }

      const itemKey  = TeachPaytimeService.normalizeKey(itemName);
      const irp5Code = item.irp5_code ? String(item.irp5_code).trim() : null;
      const batchKey = `${itemKey}|${irp5Code || ''}`;

      // Skip cross-batch duplicates (already pending in DB for this company)
      if (existingKeys.has(batchKey)) {
        skippedDetails.push({
          item_name: itemName,
          reason:    'Already exists as a pending proposal — skipped to avoid duplicate',
        });
        continue;
      }

      const payload = {
        item_name:           itemName,
        irp5_code:           irp5Code,
        taxable:             item.taxable    ?? null,
        affects_uif:         item.affects_uif ?? null,
        affects_sdl:         item.affects_sdl ?? null,
        notes:               item.notes       || null,
        source_text:         item.source_text || null,
        confidence:          item.confidence  ?? null,
        import_batch_id:     importBatchId    || null,
        extracted_by:        'teach_sean',
        review_status:       'pending_review',
        source_app:          'paytime',
        created_by:          req.user?.email || null,
      };

      const { data: row, error: insertErr } = await supabaseDb
        .from('sean_transaction_store')
        .insert({
          entity_type:    'paytime_learning',
          source_app:     'paytime',
          company_id:     companyId,
          item_name:      itemName,
          item_key:       itemKey,
          payload,
          proposed_field: irp5Code ? 'irp5_code' : null,
          proposed_value: irp5Code,
          previous_value: null,
          change_type:    'suggested_mapping',
          submitted_by:   req.user?.email || null,
          status:         'pending',
          source_channel: 'teach_sean',
          confidence:     item.confidence ?? null,
          import_batch_id: importBatchId ? importBatchId : null,
        })
        .select()
        .single();

      if (insertErr) {
        skippedDetails.push({ item_name: itemName, reason: 'Insert failed: ' + insertErr.message });
        console.error('[SEAN teach/paytime/proposals] Insert error for', itemName, insertErr.message);
        continue;
      }

      created.push(row);
      existingKeys.add(batchKey); // prevent within-request duplicates
    }

    // Audit log
    supabaseDb.from('sean_sync_log').insert({
      action:            'teach_sean_proposals_created',
      target_company_id: companyId,
      field_written:     'entity_type',
      value_written:     'paytime_learning',
      authorized_by:     req.user?.email || 'authenticated_user',
      notes: JSON.stringify({
        created:        created.length,
        skipped:        skippedDetails.length,
        import_batch_id: importBatchId || null,
      }).slice(0, 255),
    }).then(() => {}).catch(() => {});

    return res.status(201).json({
      success:        true,
      created:        created.length,
      skipped:        skippedDetails.length,
      skippedDetails,
      batchId:        importBatchId || null,
      message: `${created.length} learning proposal(s) created as pending. ${skippedDetails.length > 0 ? skippedDetails.length + ' skipped.' : ''}`,
    });
  } catch (err) {
    console.error('[SEAN teach/paytime/proposals] Error:', err.message);
    res.status(500).json({ error: 'Failed to create Paytime learning proposals: ' + err.message });
  }
});

/**
 * GET /api/sean/teach/paytime/proposals
 * List pending Paytime learning proposals for the current company.
 * Filters to entity_type='paytime_learning' for the authenticated company only.
 */
router.get('/teach/paytime/proposals', async (req, res) => {
  try {
    const companyId = getCompanyId(req);
    const { status, batchId, limit } = req.query;
    const maxLimit = Math.min(parseInt(limit) || 100, 500);

    let q = supabaseDb
      .from('sean_transaction_store')
      .select('*')
      .eq('entity_type', 'paytime_learning')
      .eq('company_id', companyId)
      .order('submitted_at', { ascending: false })
      .limit(maxLimit);

    if (status)  q = q.eq('status', status);
    if (batchId) q = q.eq('import_batch_id', batchId);

    const { data, error } = await q;
    if (error) throw new Error(error.message);

    res.json({ count: data?.length || 0, items: data || [] });
  } catch (err) {
    console.error('[SEAN teach/paytime/proposals GET] Error:', err.message);
    res.status(500).json({ error: 'Failed to fetch Paytime learning proposals: ' + err.message });
  }
});

module.exports = router;
