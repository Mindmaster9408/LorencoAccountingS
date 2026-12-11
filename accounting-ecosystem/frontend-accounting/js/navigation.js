// Shared Navigation Component for Lorenco Accounting
// Leo-only access level (migration 217): keep the page hidden until
// applyLeoAccessLevel() knows whether this user is limited to customers &
// suppliers, so a restricted user never sees the full menu flash up.
(function () {
  try {
    if (localStorage.getItem('token') || localStorage.getItem('eco_token')) {
      document.documentElement.classList.add('leo-access-pending');
      const st = document.createElement('style');
      st.id = 'leo-access-pending-style';
      st.textContent = 'html.leo-access-pending body{visibility:hidden}';
      document.head.appendChild(st);
      // Even if the menu code fails, never leave the page blank for long.
      setTimeout(function () { document.documentElement.classList.remove('leo-access-pending'); }, 5000);
    }
  } catch (e) { /* storage blocked — nothing to hide */ }
})();
// Adapted for ECO Systum integration — all links prefixed with /accounting/
// Includes ECO Hub back-link and SSO token bridging

// ─── Inject API interceptor script ─────────────────────────────────────────
(function() {
  if (!document.getElementById('eco-api-interceptor')) {
    const script = document.createElement('script');
    script.id = 'eco-api-interceptor';
    script.src = '/accounting/js/eco-api-interceptor.js';
    document.head.appendChild(script);
  }
})();

// ─── Date hint on every date field (2026-12-10) ────────────────────────────
// Shows each date in words and flags a swapped day/month (US-language browsers
// make the native picker mm/dd/yyyy). See js/date-hint.js.
(function() {
  if (!document.getElementById('leo-date-hint-script')) {
    const script = document.createElement('script');
    script.id = 'leo-date-hint-script';
    script.src = '/accounting/js/date-hint.js?v=20261210a';
    document.head.appendChild(script);
  }
})();

// ─── Inject Sean AI chat widget (2026-08-30, super-admins only for now) ────
(function() {
  if (!document.getElementById('sean-chat-widget-script')) {
    const script = document.createElement('script');
    script.id = 'sean-chat-widget-script';
    script.src = '/accounting/js/sean-chat-widget.js';
    document.head.appendChild(script);
  }
})();

// ─── Inject Lenny, the Leo help assistant (SEVCO help chatbot, 2026-11-11) ─
// Same idea as Paytime's Pip: answers 'how do I … in Leo' from help articles a
// super user approved in SEVCO. Shared widget: /dashboard/js/app-help-chat.js.
// It stays hidden until at least one Leo article is approved.
(function() {
  if (document.getElementById('app-help-chat-script')) return;
  let isSuper = false;
  try { const u = JSON.parse(localStorage.getItem('user') || 'null'); isSuper = !!(u && u.isGlobalAdmin === true); } catch (e) { /* not signed in */ }
  window.APP_HELP_CHAT = {
    app: 'leo',
    tokenKey: 'token',
    icon: '/accounting/assets/branding/leo-bot.png',
    emoji: '🦁',
    accent: '#f5b335',
    accentSoft: 'rgba(245,179,53,.5)',
    // Super admins also have the Sean AI bubble bottom-right — sit above it.
    bottom: isSuper ? 92 : 20,
    // "Do it now" buttons under an answer (2026-12-07, Ruan): ask Lenny how to make an
    // invoice → one click opens the New Invoice form (invoices.html handles ?new=1).
    actions: {
      'kliente/faktuur':               { url: '/accounting/invoices.html?do=invoice', AF: "➕ Maak nou 'n faktuur", EN: '➕ Create an invoice now' },
      'kliente/kwotasie':              { url: '/accounting/quotes.html?do=quote', AF: "➕ Maak nou 'n kwotasie", EN: '➕ Create a quote now' },
      'kliente/kredietnota':           { url: '/accounting/credit-notes.html?do=credit-note', AF: "➕ Maak nou 'n kredietnota", EN: '➕ Create a credit note now' },
      'kliente/nuwe-klient':           { url: '/accounting/customer-list.html?do=customer', AF: "➕ Voeg nou 'n kliënt by", EN: '➕ Add a customer now' },
      'kliente/items':                 { url: '/accounting/products-services.html?do=item', AF: "➕ Voeg nou 'n item by", EN: '➕ Add an item now' },
      'kliente/betaling-ontvang':      { url: '/accounting/customer-receipts.html?do=receipt', AF: "➕ Teken nou 'n betaling aan", EN: '➕ Record a payment now' },
      'verskaffers/nuwe-verskaffer':   { url: '/accounting/suppliers.html?do=supplier', AF: "➕ Voeg nou 'n verskaffer by", EN: '➕ Add a supplier now' },
      'verskaffers/verskafferfaktuur': { url: '/accounting/suppliers.html?tab=invoices&do=supplier-invoice', AF: "➕ Teken nou 'n verskafferfaktuur aan", EN: '➕ Record a supplier invoice now' },
      'verskaffers/betaal-verskaffer': { url: '/accounting/suppliers.html?tab=payments&do=supplier-payment', AF: "➕ Betaal nou 'n verskaffer", EN: '➕ Pay a supplier now' },
      'verskaffers/bestelling':        { url: '/accounting/suppliers.html?tab=orders&do=purchase-order', AF: "➕ Maak nou 'n bestelling", EN: '➕ Create a purchase order now' },
      'verskaffers/kredietnota':       { url: '/accounting/supplier-credit-notes.html?do=supplier-credit-note', AF: "➕ Boek nou 'n verskafferkredietnota", EN: '➕ Enter a supplier credit note now' },
      'bank/bankreels':                { url: '/accounting/bank-rules.html?do=bank-rule', AF: "➕ Maak nou 'n bankreël", EN: '➕ Create a bank rule now' },
      'bank/bankrekening':             { url: '/accounting/bank.html?do=bank-account', AF: "➕ Voeg nou 'n bankrekening by", EN: '➕ Add a bank account now' },
      'rekeninge/joernaal':            { url: '/accounting/journals.html?do=journal', AF: "➕ Maak nou 'n joernaal", EN: '➕ Create a journal now' },
      'maatskappy/gebruikers':         { url: '/accounting/users-permissions.html?do=user', AF: "➕ Voeg nou 'n gebruiker by", EN: '➕ Add a user now' }
    },
    text: {
      AF: { title: 'LENNY — Ledger Leo se assistent', aria: 'Lenny, jou Ledger Leo-assistent',
            explaining: 'Lenny dink hoe om dit eenvoudiger te verduidelik…', disclaimer: 'Hulp met hoe Ledger Leo werk — nie BTW-, belasting- of rekeningkundige advies nie.',
            thinking: 'Lenny skryf ook \'n kort antwoord…', offline: 'Lenny se AI-helper is tans af — hier is die hulpartikel wat die beste pas.',
            hint: "Hallo! Ek is Lenny, jou Ledger Leo-assistent.\nVra my hoe om iets in Ledger Leo te doen, bv. \"Hoe maak ek 'n faktuur?\"",
            advice: "Dit klink na 'n BTW-, belasting- of rekeningkundige adviesvraag. Ek help met hoe Leo werk — waar om iets in te sit en watter knoppie om te druk.\nAdvies (bv. of iets BTW-pligtig is of na watter rekening iets moet gaan) is deel van die betaalde Sean AI-byvoeging, of vra jou rekenmeester." },
      EN: { title: "LENNY — Ledger Leo's assistant", aria: 'Lenny, your Ledger Leo assistant',
            explaining: 'Lenny is working out a simpler way to explain it…', disclaimer: 'Help with how Ledger Leo works — not VAT, tax or accounting advice.',
            thinking: 'Lenny is also writing a short answer…', offline: "Lenny's AI helper is offline right now — here is the help article that fits best.",
            hint: "Hi! I'm Lenny, your Ledger Leo assistant.\nAsk me how to do something in Ledger Leo, e.g. \"How do I create an invoice?\"\nJy kan ook in Afrikaans vra.",
            advice: "That sounds like a VAT, tax or accounting advice question. I help with how Leo works — where to enter something and which button to click.\nAdvice (e.g. whether something carries VAT or which account it belongs in) is part of the paid Sean AI add-on, or ask your accountant." }
    }
  };
  const script = document.createElement('script');
  script.id = 'app-help-chat-script';
  script.src = '/dashboard/js/app-help-chat.js?v=20261207b';
  document.head.appendChild(script);
})();

(function() {
  // "Create … now" buttons from the help bot land here with ?do=<key>: the shared
  // /dashboard/js/help-do.js clicks this page's own New button (2026-12-07).
  if (/[?&]do=/.test(window.location.search) && !document.getElementById('help-do-script')) {
      var helpDo = document.createElement('script');
      helpDo.id = 'help-do-script';
      helpDo.src = '/dashboard/js/help-do.js?v=20261207a';
      document.head.appendChild(helpDo);
  }
})();

function createNavigation() {
  // Strip /accounting/ prefix for current page detection
  const pathname = window.location.pathname.replace(/^\/accounting\/?/, '');
  const currentPage = pathname.split('/').pop() || 'dashboard.html';

  const navHTML = `
    <div class="top-bar">
      <div class="brand-section">
        <a href="/dashboard" class="eco-hub-link" title="Back to ECO Hub">
          <span class="eco-hub-arrow">&larr;</span>
          <span class="eco-hub-text">ECO Hub</span>
        </a>
        <div class="logo">
          <img src="/accounting/assets/branding/leo/leo-logo.png" alt="Ledger Leo" class="logo-icon-img">
        </div>
        <div class="company-selector" id="companySelectorBtn" onclick="toggleCompanyDropdown()">
          <span id="navCompanyName">Company</span>
          <span class="company-chevron" style="opacity:0.7;transition:transform 0.2s;">&#x2193;</span>
          <div class="company-dropdown" id="companyDropdown">
            <div class="company-dropdown-header">Switch Client</div>
            <div id="companyDropdownList">
              <div class="company-dropdown-loading">Click to load clients&hellip;</div>
            </div>
          </div>
        </div>
      </div>
      <div class="right-section">
        <button class="icon-btn" title="Quick Add">+</button>
        <button class="icon-btn" title="Search">&#x1F50D;</button>
        <button class="icon-btn notification-btn" title="Notifications">&#x1F514;</button>
        <button class="icon-btn" title="Help">?</button>
        <div class="user-menu" onclick="toggleUserDropdown()">
          <div class="user-avatar" id="navUserAvatar">D</div>
          <span class="user-name" id="navUserName">Demo User</span>
          <span style="opacity: 0.7; font-size: 11px;">&darr;</span>
          <div class="user-dropdown" id="userDropdown">
            <a href="/accounting/profile.html">My Profile</a>
            <a href="/accounting/settings.html">Settings</a>
            <hr>
            <a href="/dashboard">ECO Dashboard</a>
            <hr>
            <a href="#" onclick="logout(); return false;">Logout</a>
          </div>
        </div>
      </div>
    </div>

    <div class="demo-banner" id="demoBanner">
      &#x26A0; DEMO MODE - Database not connected. Install PostgreSQL to use full features.
    </div>

    <nav class="main-nav">
      <div class="nav-item ${currentPage === 'dashboard.html' ? 'active' : ''}">
        <a href="/accounting/dashboard.html">Home</a>
        <div class="dropdown">
          <a href="/accounting/dashboard.html">Dashboard Overview</a>
          <a href="/accounting/getting-started.html">Getting started</a>
        </div>
      </div>
      <!-- 2026-12-03 (Ruan): menu cleaned — every link opens a real screen. Links that
           went nowhere (href="#") were removed; ideas worth building later are on
           Leo's TODO list (docs/OUDIT_GIDS_* / SESSION_HANDOFF), not in the menu.
           "Quick View" was removed: all its working links are under Reports. -->

      <div class="nav-item ${currentPage.includes('customer') || currentPage === 'invoices.html' || currentPage === 'products-services.html' || currentPage === 'quotes.html' || currentPage === 'credit-notes.html' ? 'active' : ''}">
        <a href="/accounting/customer-list.html">Customers</a>
        <div class="dropdown">
          <div class="dropdown-header">Sales</div>
          <a href="/accounting/customer-list.html">Customer List</a>
          <a href="/accounting/invoices.html">Invoices</a>
          <a href="/accounting/quotes.html">Quotes</a>
          <a href="/accounting/products-services.html">Products &amp; Services</a>
          <a href="/accounting/credit-notes.html">Credit Notes</a>
          <div class="dropdown-header">Payments</div>
          <a href="/accounting/customer-receipts.html">Customer Receipts</a>
          <a href="/accounting/aged-debtors.html">Customer Aging</a>
        </div>
      </div>

      <div class="nav-item ${currentPage === 'suppliers.html' || currentPage === 'supplier-credit-notes.html' ? 'active' : ''}">
        <a href="/accounting/suppliers.html">Suppliers</a>
        <div class="dropdown">
          <div class="dropdown-header">Purchases</div>
          <a href="/accounting/suppliers.html">Supplier List</a>
          <a href="/accounting/suppliers.html?new=supplier">New Supplier</a>
          <a href="/accounting/suppliers.html?tab=orders">Purchase Orders</a>
          <a href="/accounting/suppliers.html?tab=invoices">Supplier Invoices</a>
          <a href="/accounting/supplier-credit-notes.html">Supplier Credit Notes</a>
          <div class="dropdown-header">Payments</div>
          <a href="/accounting/suppliers.html?tab=payments">Supplier Payments</a>
          <a href="/accounting/suppliers.html?tab=aging">Supplier Aging</a>
        </div>
      </div>


      <div class="nav-item ${currentPage.includes('bank') || currentPage === 'bank-staging.html' || currentPage === 'bot-review.html' ? 'active' : ''}">
        <a href="/accounting/bank.html">Banking</a>
        <div class="dropdown">
          <a href="/accounting/bank.html">Bank Transactions</a>
          <a href="/accounting/bank-reconciliation.html">Bank Reconciliation</a>
          <a href="/accounting/bank-rules.html">Bank Rules</a>
          <a href="/accounting/bank-staging.html">Import Review (Staging)</a>
          ${(() => { try { const u = JSON.parse(localStorage.getItem('user') || 'null'); return !!(u && u.isGlobalAdmin === true); } catch (e) { return false; } })()
            ? '<a href="/accounting/bot-review.html">Bot Review</a>' : '' /* super users only — clients never see bots (Ruan 2026-11-24) */}
        </div>
      </div>

      <div class="nav-item ${currentPage === 'accounts.html' || currentPage === 'journals.html' || currentPage === 'trial-balance.html' || currentPage === 'general-ledger.html' || currentPage === 'general-ledger-full.html' || currentPage === 'accounting-periods.html' || currentPage === 'year-end.html' ? 'active' : ''}">
        <a href="/accounting/accounts.html">Accounts</a>
        <div class="dropdown">
          <a href="/accounting/accounts.html">Chart of Accounts</a>
          <a href="/accounting/journals.html">Journal Entries</a>
          <a href="/accounting/general-ledger.html">General Ledger</a>
          <a href="/accounting/general-ledger-full.html">Full General Ledger</a>
          <a href="/accounting/trial-balance.html">Trial Balance</a>
          <a href="/accounting/accounting-periods.html">Period Management</a>
          <a href="/accounting/year-end.html">Year-End Close</a>
        </div>
      </div>

      <div class="nav-item ${currentPage === 'reports.html' || currentPage === 'balance-sheet.html' || currentPage === 'cashflow.html' || currentPage === 'division-pl.html' || currentPage === 'historical-comparatives.html' || currentPage === 'historical-comparatives-charts.html' || currentPage === 'control-account-reconciliation.html' || currentPage === 'opening-balances.html' || currentPage === 'historical-documents.html' ? 'active' : ''}">
        <a href="/accounting/reports.html">Reports</a>
        <div class="dropdown">
          <div class="dropdown-header">Financial</div>
          <a href="/accounting/reports.html">Profit & Loss</a>
          <a href="/accounting/division-pl.html">Division P&amp;L</a>
          <a href="/accounting/balance-sheet.html">Balance Sheet</a>
          <a href="/accounting/cashflow.html">Cash Flow Statement</a>
          <a href="/accounting/trial-balance.html">Trial Balance</a>
          <div class="dropdown-header">Analysis</div>
          <a href="/accounting/sales-analysis.html">Sales Analysis</a>
          <a href="/accounting/purchase-analysis.html">Purchase Analysis</a>
          <a href="/accounting/vat.html">VAT Reports</a>
          <a href="/accounting/aged-debtors.html">Aged Debtors</a>
          <a href="/accounting/aged-creditors.html">Aged Creditors</a>
          <a href="/accounting/control-account-reconciliation.html">Control Reconciliation</a>
          <div class="dropdown-header">Historical</div>
          <a href="/accounting/historical-comparatives.html">Historical Comparatives</a>
          <a href="/accounting/historical-comparatives-charts.html">Historical Charts</a>
          <a href="/accounting/opening-balances.html">Opening Balances</a>
          <a href="/accounting/historical-documents.html">Historical Customer &amp; Supplier Docs</a>
        </div>
      </div>

      <div class="nav-item ${currentPage.includes('paye') || currentPage.includes('vat') ? 'active' : ''}">
        <a href="/accounting/vat.html">Tax</a>
        <div class="dropdown">
          <!-- payeNavGroup: hidden for UK companies (applyJurisdictionToNav
               below) — PAYE Reconciliation specifically is built around SA's
               EMP201/EMP501 SARS forms (payeReconciliationService.js), which
               have no UK equivalent; PAYE Overview/Configuration hidden
               alongside it rather than left as two orphaned, SA-shaped links
               with no way to reconcile them. UK's own PAYE/NI reconciliation
               (HMRC RTI/FPS-based) is a real, separate feature to build
               later — not represented by hiding this, just not built yet. -->
          <span id="payeNavGroup">
            <div class="dropdown-header">PAYE</div>
            <a href="/accounting/paye.html">PAYE Overview</a>
            <a href="/accounting/paye-reconciliation.html">PAYE Reconciliation</a>
            <a href="/accounting/paye-config.html">PAYE Configuration</a>
          </span>
          <div class="dropdown-header">VAT</div>
          <a href="/accounting/vat.html">VAT Reports</a>
        </div>
      </div>

      <div class="nav-item">
        <a href="/accounting/company.html">Company</a>
        <div class="dropdown">
          <a href="/accounting/company.html">Company Profile</a>
          <a href="/accounting/settings.html">Company Settings</a>
          <a href="/accounting/contacts.html">Contacts</a>
          <a href="/accounting/users-permissions.html">Users &amp; Permissions</a>
          <a href="/accounting/company.html#tax-info">Tax &amp; Financial Year</a>
        </div>
      </div>

      <div class="nav-item ${currentPage === 'system-health.html' || currentPage === 'accounting-diagnostics.html' || currentPage === 'audit-log.html' || currentPage === 'audit-trail.html' || currentPage === 'pilot-smoke-tests.html' || currentPage === 'legacy-gl-import.html' ? 'active' : ''}">
        <a href="/accounting/audit-trail.html">Administration</a>
        <div class="dropdown">
          <div class="dropdown-header">Monitoring</div>
          <a href="/accounting/audit-trail.html">Audit Trail</a>
          <a href="/accounting/audit-log.html">Audit Log (Legacy)</a>
          <a href="/accounting/system-health.html">System Health</a>
          <a href="/accounting/accounting-diagnostics.html">Diagnostics &amp; Repair</a>
          <div class="dropdown-header">Data Management</div>
          <a href="/accounting/legacy-gl-import.html">Legacy GL Import</a>
          <div class="dropdown-header">QA</div>
          <a href="/accounting/pilot-smoke-tests.html">Pilot Smoke Tests</a>
        </div>
      </div>
      <!-- "Sean AI" menu removed 2026-12-03: none of its five links had a screen.
           Sean works inside the screens (Bank Transactions allocation, Bank Rules,
           supplier invoice scanning from Suppliers). -->
    </nav>
  `;

  // Insert navigation at the start of body
  document.body.insertAdjacentHTML('afterbegin', navHTML);

  // Add navigation styles if not already present
  if (!document.getElementById('shared-nav-styles')) {
    addNavigationStyles();
  }

  // Ledger Leo favicon — single injection point covers every accounting page
  if (!document.querySelector('link[rel="icon"]')) {
    const favicon = document.createElement('link');
    favicon.rel  = 'icon';
    favicon.type = 'image/png';
    favicon.href = '/accounting/assets/branding/leo/leo-logo.png';
    document.head.appendChild(favicon);
  }

  // Initialize user display
  initializeNavigation();

  // Leo-only access level (migration 217) — narrows the menu for restricted users
  applyLeoAccessLevel();
}

function addNavigationStyles() {
  const styles = `
    <style id="shared-nav-styles">
      /* ============================================
         SHARED NAVIGATION STYLES
         ============================================ */

      /* Top Bar */
      .top-bar {
        background: linear-gradient(135deg, #0066cc 0%, #0099ff 100%);
        color: white;
        padding: 0;
        display: flex;
        justify-content: space-between;
        align-items: center;
        height: 60px;
        box-shadow: 0 2px 8px rgba(0,102,204,0.2);
      }

      .brand-section {
        display: flex;
        align-items: center;
        height: 100%;
        gap: 20px;
        padding: 0 25px;
      }

      /* ECO Hub back-link */
      .eco-hub-link {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 8px 14px;
        background: rgba(255,255,255,0.2);
        border-radius: 8px;
        color: white;
        text-decoration: none;
        font-size: 13px;
        font-weight: 600;
        transition: all 0.2s;
        border: 1px solid rgba(255,255,255,0.3);
      }

      .eco-hub-link:hover {
        background: rgba(255,255,255,0.35);
        transform: translateX(-2px);
      }

      .eco-hub-arrow {
        font-size: 16px;
        line-height: 1;
      }

      .logo {
        display: flex;
        align-items: center;
        gap: 10px;
        font-weight: 700;
        font-size: 20px;
        letter-spacing: -0.5px;
      }

      .logo-icon {
        width: 32px;
        height: 32px;
        background: linear-gradient(135deg, #ffffff 0%, #e6f3ff 100%);
        border-radius: 8px;
        display: flex;
        align-items: center;
        justify-content: center;
        font-weight: bold;
        color: #0066cc;
        font-size: 18px;
      }

      .logo-icon-img {
        height: 34px;
        width: auto;
        object-fit: contain;
        border-radius: 6px;
      }

      .company-selector {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 8px 15px;
        background: rgba(255,255,255,0.15);
        border-radius: 8px;
        cursor: pointer;
        transition: all 0.2s;
        font-size: 13px;
        position: relative;
        user-select: none;
      }

      .company-selector:hover {
        background: rgba(255,255,255,0.25);
      }

      /* ── Client switcher dropdown ───────────────────────────────────────── */
      .company-dropdown {
        display: none;
        position: absolute;
        top: calc(100% + 8px);
        left: 0;
        min-width: 260px;
        max-height: 360px;
        overflow-y: auto;
        background: #1a1740;
        border: 1px solid rgba(255,255,255,0.12);
        border-radius: 10px;
        box-shadow: 0 12px 40px rgba(0,0,0,0.5);
        z-index: 9999;
        cursor: default;
      }

      .company-dropdown.show { display: block; }

      .company-selector.open .company-chevron { transform: rotate(180deg); }

      .company-dropdown-header {
        padding: 10px 16px 8px;
        font-size: 10px;
        font-weight: 700;
        letter-spacing: 0.8px;
        text-transform: uppercase;
        color: rgba(255,255,255,0.4);
        border-bottom: 1px solid rgba(255,255,255,0.08);
      }

      .company-dropdown-item {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 12px 16px;
        font-size: 13px;
        color: rgba(255,255,255,0.9);
        cursor: pointer;
        transition: background 0.15s;
        border-bottom: 1px solid rgba(255,255,255,0.04);
      }

      .company-dropdown-item:last-child { border-bottom: none; }

      .company-dropdown-item:hover { background: rgba(255,255,255,0.08); }

      .company-dropdown-item.active {
        background: rgba(245,158,11,0.15);
        color: #f59e0b;
        font-weight: 600;
      }

      .company-dropdown-item .client-badge {
        margin-left: auto;
        font-size: 10px;
        padding: 2px 7px;
        border-radius: 10px;
        background: rgba(255,255,255,0.1);
        color: rgba(255,255,255,0.5);
        flex-shrink: 0;
      }

      .company-dropdown-item.active .client-badge { background: rgba(245,158,11,0.2); color: #f59e0b; }

      .company-dropdown-loading,
      .company-dropdown-error {
        padding: 16px;
        font-size: 12px;
        text-align: center;
        color: rgba(255,255,255,0.4);
      }

      .company-dropdown-error { color: #fca5a5; }

      .company-dropdown-switching {
        padding: 12px 16px;
        font-size: 12px;
        color: #f59e0b;
        text-align: center;
      }

      .right-section {
        display: flex;
        align-items: center;
        gap: 15px;
        padding: 0 25px;
      }

      .icon-btn {
        width: 36px;
        height: 36px;
        border-radius: 8px;
        display: flex;
        align-items: center;
        justify-content: center;
        background: rgba(255,255,255,0.15);
        cursor: pointer;
        transition: all 0.2s;
        border: none;
        color: white;
        font-size: 16px;
      }

      .icon-btn:hover {
        background: rgba(255,255,255,0.25);
        transform: translateY(-1px);
      }

      .user-menu {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 8px 15px;
        background: rgba(255,255,255,0.15);
        border-radius: 8px;
        cursor: pointer;
        transition: all 0.2s;
        position: relative;
      }

      .user-menu:hover {
        background: rgba(255,255,255,0.25);
      }

      .user-avatar {
        width: 28px;
        height: 28px;
        border-radius: 50%;
        background: linear-gradient(135deg, #ff9800 0%, #ffc107 100%);
        color: white;
        display: flex;
        align-items: center;
        justify-content: center;
        font-weight: 600;
        font-size: 12px;
      }

      .user-name {
        font-size: 13px;
        font-weight: 500;
        color: white;
      }

      .user-dropdown {
        display: none;
        position: absolute;
        top: 100%;
        right: 0;
        background: white;
        min-width: 150px;
        box-shadow: 0 4px 12px rgba(0,0,0,0.15);
        border-radius: 8px;
        margin-top: 8px;
        overflow: hidden;
        z-index: 1001;
      }

      .user-dropdown.show {
        display: block;
      }

      .user-dropdown a {
        display: block;
        padding: 10px 15px;
        color: #333;
        text-decoration: none;
        font-size: 13px;
        transition: all 0.15s;
      }

      .user-dropdown a:hover {
        background: #f0f8ff;
        color: #0066cc;
      }

      .user-dropdown hr {
        border: none;
        border-top: 1px solid #e8eaed;
        margin: 0;
      }

      /* Demo Banner */
      .demo-banner {
        background: linear-gradient(135deg, #ff9800 0%, #ffc107 100%);
        color: white;
        padding: 10px 25px;
        text-align: center;
        font-weight: 600;
        font-size: 13px;
        display: none;
      }

      .demo-banner.show {
        display: block;
      }

      /* Main Navigation */
      .main-nav {
        background: white;
        border-bottom: 1px solid #e8eaed;
        display: flex;
        align-items: center;
        padding: 0 25px;
        height: 56px;
        gap: 8px;
        box-shadow: 0 1px 3px rgba(0,0,0,0.06);
      }

      .main-nav .nav-item {
        position: relative;
        height: 100%;
        display: flex;
        align-items: center;
      }

      .main-nav .nav-item > a {
        padding: 0 18px;
        color: #5f6368;
        text-decoration: none;
        transition: all 0.2s;
        font-size: 14px;
        font-weight: 500;
        position: relative;
        display: flex;
        align-items: center;
        height: 100%;
        gap: 6px;
        letter-spacing: 0.2px;
      }

      .main-nav .nav-item > a::after {
        content: '\\25BC';
        font-size: 8px;
        opacity: 0.5;
        transition: all 0.2s;
      }

      .main-nav .nav-item:hover > a {
        color: #0066cc;
        background: linear-gradient(to bottom, transparent 0%, #e6f3ff 100%);
      }

      .main-nav .nav-item:hover > a::after {
        transform: rotate(-180deg);
      }

      .main-nav .nav-item.active > a {
        color: #0066cc;
        font-weight: 600;
      }

      .main-nav .nav-item.active > a::before {
        content: '';
        position: absolute;
        bottom: 0;
        left: 0;
        right: 0;
        height: 3px;
        background: linear-gradient(90deg, #0066cc 0%, #0099ff 100%);
        border-radius: 3px 3px 0 0;
      }

      .main-nav .nav-item-ai > a {
        color: #7c3aed !important;
      }

      .main-nav .nav-item-ai:hover > a,
      .main-nav .nav-item-ai.active > a {
        color: #6d28d9 !important;
      }

      .main-nav .nav-item-ai.active > a::before {
        background: linear-gradient(90deg, #7c3aed 0%, #a78bfa 100%);
      }

      /* Dropdowns */
      .main-nav .dropdown {
        display: none;
        position: absolute;
        top: 100%;
        left: 0;
        background: white;
        min-width: 260px;
        box-shadow: 0 8px 24px rgba(0,0,0,0.12);
        border: 1px solid #e8eaed;
        border-radius: 0 0 12px 12px;
        z-index: 1000;
        overflow: hidden;
        animation: slideDown 0.2s ease-out;
      }

      @keyframes slideDown {
        from {
          opacity: 0;
          transform: translateY(-10px);
        }
        to {
          opacity: 1;
          transform: translateY(0);
        }
      }

      .main-nav .nav-item:hover .dropdown {
        display: block;
      }

      .main-nav .dropdown a {
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 12px 20px;
        color: #5f6368;
        text-decoration: none;
        font-size: 13px;
        border-bottom: 1px solid #f5f5f5;
        transition: all 0.15s;
      }

      .main-nav .dropdown a::before {
        content: '\\2192';
        opacity: 0;
        transform: translateX(-5px);
        transition: all 0.2s;
        color: #0066cc;
      }

      .main-nav .dropdown a:last-child {
        border-bottom: none;
      }

      .main-nav .dropdown a:hover {
        background: linear-gradient(90deg, #e6f3ff 0%, #ffffff 100%);
        color: #0066cc;
        padding-left: 25px;
      }

      .main-nav .dropdown a:hover::before {
        opacity: 1;
        transform: translateX(0);
      }

      .main-nav .dropdown-header {
        padding: 10px 20px 6px;
        font-size: 11px;
        color: #9aa0a6;
        font-weight: 700;
        text-transform: uppercase;
        background: #fafbfc;
        letter-spacing: 0.5px;
      }

      .main-nav .dropdown-header::before {
        display: none;
      }

      /* Page Content Wrapper - add margin for sticky nav */
      body {
        margin: 0;
        padding: 0;
      }
    </style>
  `;

  document.head.insertAdjacentHTML('beforeend', styles);
}

// International rollout (2026-09-13) — set before the async company fetch
// below even starts, so any page's own currency-formatting function that
// runs before that fetch resolves still gets today's exact South African
// behaviour instead of `undefined`. Overwritten with the real per-company
// values once GET /api/accounting/company/:id resolves (see the fetch
// inside initializeNavigation() below).
window.CURRENCY_SYMBOL = window.CURRENCY_SYMBOL || 'R';
window.CURRENCY_CODE   = window.CURRENCY_CODE   || 'ZAR';
window.TAX_LABEL       = window.TAX_LABEL       || 'VAT';
window.TAX_AUTHORITY   = window.TAX_AUTHORITY   || 'SARS';
window.JURISDICTION    = window.JURISDICTION    || 'ZA';
window.APP_LOCALE      = window.APP_LOCALE      || 'en-ZA';

// Hides the PAYE nav group (Overview/Reconciliation/Configuration) for a UK
// company — see the payeNavGroup comment above in createNavigation() for
// why. Called once the real jurisdiction is known; does nothing (leaves
// PAYE visible) for every jurisdiction except UK, so this is a no-op for
// every existing South African company regardless of when/whether it runs.
function applyJurisdictionToNav(jurisdiction) {
  const payeGroup = document.getElementById('payeNavGroup');
  if (payeGroup) payeGroup.style.display = jurisdiction === 'UK' ? 'none' : '';
}

function initializeNavigation() {
  // Get user info from localStorage — try ECO SSO user first, then Lorenco user
  let user = {};
  const ssoSource = localStorage.getItem('sso_source');

  if (ssoSource === 'ecosystem') {
    // ECO SSO — try eco_user first
    try {
      const ecoUser = JSON.parse(localStorage.getItem('eco_user') || '{}');
      user = {
        firstName: ecoUser.fullName ? ecoUser.fullName.split(' ')[0] : (ecoUser.firstName || ''),
        lastName: ecoUser.fullName ? ecoUser.fullName.split(' ').slice(1).join(' ') : (ecoUser.lastName || ''),
        email: ecoUser.email || ecoUser.username || '',
        companyName: localStorage.getItem('eco_company_name') || ''
      };
    } catch (e) {
      // Fall through to Lorenco user
    }
  }

  // Fallback to Lorenco's localStorage user
  if (!user.email) {
    try {
      user = JSON.parse(localStorage.getItem('user') || '{}');
    } catch (e) {
      user = {};
    }
  }

  const demoMode = localStorage.getItem('demoMode') === 'true';

  // Update user display
  const fullName = `${user.firstName || ''} ${user.lastName || ''}`.trim();
  const userNameEl = document.getElementById('navUserName');
  if (userNameEl) {
    userNameEl.textContent = fullName || user.email || 'User';
  }

  // Set user avatar initial
  const avatarEl = document.getElementById('navUserAvatar');
  if (avatarEl) {
    const initial = (user.firstName?.[0] || user.email?.[0] || 'U').toUpperCase();
    avatarEl.textContent = initial;
  }

  // Update company name — use accounting_company_name (client-scoped) if set,
  // otherwise fall back to eco_company_name (practice name). Then async-refresh
  // from the API so the correct client name always wins after the JWT is available.
  const companyNameEl = document.getElementById('navCompanyName');
  if (companyNameEl) {
    const storedClientName = localStorage.getItem('accounting_company_name') || localStorage.getItem('eco_company_name') || '';
    companyNameEl.textContent = storedClientName || 'Company';
    // Async refresh: decode accounting JWT → fetch real company name from API
    const acctToken = localStorage.getItem('token');
    if (acctToken) {
      try {
        const payload = JSON.parse(atob(acctToken.split('.')[1]));
        const cid = payload.companyId;
        if (cid) {
          fetch('/api/accounting/company/' + cid, {
            headers: { 'Authorization': 'Bearer ' + acctToken }
          }).then(r => r.ok ? r.json() : null).then(d => {
            if (d && d.name) {
              companyNameEl.textContent = d.name;
              localStorage.setItem('accounting_company_name', d.name);
            }
            // International rollout (2026-09-13) — same response already
            // carries currency_symbol/tax_label/tax_authority/jurisdiction
            // (see company.js's buildDisplayConfig() merge). Exposed as
            // globals here, once, since navigation.js already runs on every
            // accounting page — each page's own currency-formatting
            // function reads these instead of hardcoding 'R'/'VAT'/'SARS'.
            // Defaults below (set before this fetch even starts, further
            // down in this file) match today's exact South African
            // behaviour, so a slow/failed fetch changes nothing for any
            // existing company.
            if (d) {
              if (d.currency_symbol) window.CURRENCY_SYMBOL = d.currency_symbol;
              if (d.currency_code)   window.CURRENCY_CODE   = d.currency_code;
              if (d.tax_label)       window.TAX_LABEL       = d.tax_label;
              if (d.tax_authority)   window.TAX_AUTHORITY   = d.tax_authority;
              if (d.jurisdiction)    window.JURISDICTION    = d.jurisdiction;
              if (d.locale)          window.APP_LOCALE      = d.locale;
              document.dispatchEvent(new CustomEvent('eco:display-config-ready', { detail: d }));
              applyJurisdictionToNav(d.jurisdiction);
            }
          }).catch(() => {});
        }
      } catch (_) {}
    }
  }

  // Show demo banner if in demo mode
  const demoBanner = document.getElementById('demoBanner');
  if (demoBanner && (demoMode || !localStorage.getItem('token'))) {
    demoBanner.classList.add('show');
  }
}

function toggleUserDropdown() {
  const dropdown = document.getElementById('userDropdown');
  if (dropdown) {
    dropdown.classList.toggle('show');
  }
}

// Close dropdowns when clicking outside
document.addEventListener('click', function(e) {
  // User dropdown
  const userMenu = document.querySelector('.user-menu');
  const userDropdown = document.getElementById('userDropdown');
  if (userDropdown && userMenu && !userMenu.contains(e.target)) {
    userDropdown.classList.remove('show');
  }
  // Company dropdown
  const companyBtn = document.getElementById('companySelectorBtn');
  const companyDropdown = document.getElementById('companyDropdown');
  if (companyDropdown && companyBtn && !companyBtn.contains(e.target)) {
    companyDropdown.classList.remove('show');
    companyBtn.classList.remove('open');
  }
});

// ── Company / Client Switcher ────────────────────────────────────────────────

let _clientsLoaded = false;

function toggleCompanyDropdown() {
  const btn      = document.getElementById('companySelectorBtn');
  const dropdown = document.getElementById('companyDropdown');
  if (!btn || !dropdown) return;

  const isOpen = dropdown.classList.contains('show');

  // Close user dropdown if open
  document.getElementById('userDropdown')?.classList.remove('show');

  if (isOpen) {
    dropdown.classList.remove('show');
    btn.classList.remove('open');
  } else {
    dropdown.classList.add('show');
    btn.classList.add('open');
    if (!_clientsLoaded) loadAccountingClients();
  }
}

// Decode companyId from the current accounting JWT (no external deps)
function _currentCompanyId() {
  try {
    const tok = localStorage.getItem('token') || '';
    const payload = JSON.parse(atob(tok.split('.')[1]));
    return payload.companyId || null;
  } catch (_) { return null; }
}

// Decode companyId from eco_token (practice/firm JWT — NOT the client-scoped accounting token)
function _ecoCompanyId() {
  try {
    const tok = localStorage.getItem('eco_token') || '';
    const payload = JSON.parse(atob(tok.split('.')[1]));
    return payload.companyId || null;
  } catch (_) { return null; }
}

async function loadAccountingClients() {
  const listEl = document.getElementById('companyDropdownList');
  if (!listEl) return;

  listEl.innerHTML = '<div class="company-dropdown-loading">Loading clients&hellip;</div>';

  // Use eco_token to call the shared ECO api (scoped to the practice company)
  const ecoToken = localStorage.getItem('eco_token') || localStorage.getItem('token') || '';
  if (!ecoToken) {
    listEl.innerHTML = '<div class="company-dropdown-error">Not authenticated</div>';
    return;
  }

  try {
    // Always pass company_id so super admins are scoped to their practice, not all practices
    const practiceId = _ecoCompanyId();
    const url = '/api/eco-clients?app=accounting' + (practiceId ? `&company_id=${practiceId}` : '');
    const res = await fetch(url, {
      headers: { 'Authorization': 'Bearer ' + ecoToken }
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to load clients');
    }

    const data    = await res.json();
    const clients = (data.clients || []).filter(c => c.client_company_id);

    if (clients.length === 0) {
      listEl.innerHTML = '<div class="company-dropdown-loading">No accounting clients found</div>';
      return;
    }

    const activeCid = _currentCompanyId();

    listEl.innerHTML = clients.map(c => {
      const cid      = c.client_company_id;
      const isActive = String(cid) === String(activeCid);
      const badge    = c.shared_access
        ? '<span class="client-badge">Shared</span>'
        : (isActive ? '<span class="client-badge" style="background:rgba(245,158,11,0.25);color:#f59e0b;">Active</span>' : '');
      return `<div class="company-dropdown-item${isActive ? ' active' : ''}"
                   onclick="switchToClient(${cid}, event)"
                   data-name="${c.name.replace(/"/g, '&quot;')}">
                <span>${c.name}</span>${badge}
              </div>`;
    }).join('');

    _clientsLoaded = true;

  } catch (err) {
    console.error('[CompanyDropdown] loadAccountingClients:', err.message);
    listEl.innerHTML = `<div class="company-dropdown-error">Error: ${err.message}</div>`;
  }
}

async function switchToClient(companyId, event) {
  if (event) event.stopPropagation();
  if (!companyId) return;

  const itemEl = event && event.currentTarget;
  const clientName = itemEl ? itemEl.getAttribute('data-name') : 'Client';

  const listEl = document.getElementById('companyDropdownList');
  if (listEl) listEl.innerHTML = `<div class="company-dropdown-switching">Switching to ${clientName}&hellip;</div>`;

  const ecoToken = localStorage.getItem('eco_token') || localStorage.getItem('token') || '';

  try {
    const res = await fetch('/api/auth/select-company', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + ecoToken
      },
      body: JSON.stringify({ companyId })
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Switch failed');
    }

    const data = await res.json();

    // Update accounting token and company name, then reload.
    // accounting_company_name is the client-scoped name shown in the nav bar;
    // eco_company_name stays as the practice name for ecosystem pages.
    localStorage.setItem('token', data.token);
    localStorage.setItem('accounting_company_name', clientName);

    window.location.reload();

  } catch (err) {
    console.error('[CompanyDropdown] switchToClient:', err.message);
    alert('Could not switch to ' + clientName + ': ' + err.message);
    // Reload client list on failure
    _clientsLoaded = false;
    loadAccountingClients();
  }
}

// ── Leo-only user access level (migration 217, 2026-12-10) ─────────────────
// A Leo admin can narrow a user to "customers & suppliers only" (Company →
// Users & Permissions → Leo access). The SERVER enforces it
// (backend/modules/accounting/services/leoUserAccess.js); this only tidies the
// screen so they are not shown menus that would answer "not allowed".
const LEO_CS_PAGES = ['customer-list.html', 'customers.html', 'invoices.html', 'quotes.html',
  'products-services.html', 'credit-notes.html', 'customer-receipts.html', 'aged-debtors.html',
  'customer-transactions.html', 'suppliers.html', 'supplier-credit-notes.html',
  'supplier-transactions.html', 'supplier-invoice-ocr-review.html', 'aged-creditors.html', 'profile.html'];

function applyLeoAccessLevel() {
  const token = localStorage.getItem('token') || localStorage.getItem('eco_token');
  const reveal = () => document.documentElement.classList.remove('leo-access-pending');
  if (!token) { reveal(); return; }
  // Safety net: never leave the page blank if the check is slow — the server
  // enforces the restriction regardless of what the screen shows.
  const safety = setTimeout(reveal, 4000);
  fetch('/api/accounting/user-access/me', { headers: { 'Authorization': 'Bearer ' + token }, cache: 'no-store' })
    .then(r => (r.ok ? r.json() : null))
    .then(d => {
      const level = (d && d.level) || null;
      window.LEO_ACCESS_LEVEL = level;
      if (level !== 'customers_suppliers') return;
      const page = (window.location.pathname.split('/').pop() || '').toLowerCase();
      if (!LEO_CS_PAGES.includes(page)) {
        clearTimeout(safety);
        window.location.replace('/accounting/customer-list.html');
        return;   // stay hidden while the browser moves on
      }
      // Main menu: only Customers and Suppliers (no Home/Dashboard, Banking,
      // Accounts, Reports, Tax, Company, Administration).
      document.querySelectorAll('.main-nav > .nav-item').forEach(item => {
        const first = item.querySelector(':scope > a');
        const href = first ? first.getAttribute('href') || '' : '';
        const keep = href === '/accounting/customer-list.html' || href === '/accounting/suppliers.html';
        if (!keep) item.remove();
      });
      // Top bar: no Quick Add / Search / Notifications / Help shortcuts, no Settings.
      document.querySelectorAll('.top-bar .right-section > .icon-btn').forEach(b => b.remove());
      document.querySelectorAll('#userDropdown a[href="/accounting/settings.html"]').forEach(a => a.remove());
      document.documentElement.classList.add('leo-access-customers-suppliers');
      document.dispatchEvent(new CustomEvent('leo:access-level', { detail: { level } }));
    })
    .catch(() => {})
    .finally(() => {
      if (window.LEO_ACCESS_LEVEL === 'customers_suppliers'
          && !LEO_CS_PAGES.includes((window.location.pathname.split('/').pop() || '').toLowerCase())) return;
      clearTimeout(safety);
      reveal();
    });
}

function logout() {
  localStorage.removeItem('token');
  localStorage.removeItem('user');
  localStorage.removeItem('demoMode');
  localStorage.removeItem('sso_source');
  localStorage.removeItem('eco_token');
  localStorage.removeItem('eco_user');
  localStorage.removeItem('eco_companies');
  localStorage.removeItem('eco_super_admin');
  localStorage.removeItem('eco_company_name');
  localStorage.removeItem('accounting_company_name');
  // Redirect to ECO ecosystem login
  window.location.href = '/';
}

// Auto-initialize when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', createNavigation);
} else {
  createNavigation();
}
