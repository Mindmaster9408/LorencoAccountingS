/**
 * Bot access to clients (2026-12-04): a person invites the bot user to a client while
 * the bot's company list is still cached — the bot's next call must work at once, and a
 * real refusal must tell the bot what to do. Fictional ids; fetch is mocked.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-that-is-long-enough-abcdefghij';
process.env.MCP_LOOPBACK_URL = 'http://loopback.test';

const { createClient, noAccessMessage } = require('../modules/mcp/lorencoApi');

const ctx = { user: { id: 9001, username: 'bot', email: 'bot@example.com', full_name: 'Test Bot' }, tokenId: 1 };
let companies, selectStatus, calls;

beforeEach(() => {
  companies = [{ id: 100, company_name: 'Practice' }];
  selectStatus = 200;
  calls = [];
  global.fetch = jest.fn(async (url, opts) => {
    const path = url.replace('http://loopback.test', '');
    calls.push(opts.method + ' ' + path);
    const json = d => ({ status: 200, ok: true, json: async () => d });
    if (path.startsWith('/api/auth/companies')) return json({ companies });
    if (path === '/api/auth/select-company') {
      return selectStatus === 200 ? json({ token: 'company-token' })
        : { status: selectStatus, ok: false, json: async () => ({ error: 'You have not been invited to this client' }) };
    }
    return json({});
  });
});

test('invited a moment ago: a cached list without the client is checked again, and it works', async () => {
  const api = createClient();
  await api.listCompanies(ctx);                         // cached: practice only
  companies.push({ id: 200, company_name: 'New Client' }); // the person invites the bot now
  await expect(api.companyToken(ctx, 200)).resolves.toBe('company-token');
  expect(calls.filter(c => c.startsWith('GET /api/auth/companies')).length).toBe(2);
});

test('a company in the cached list is not looked up again', async () => {
  const api = createClient();
  await api.listCompanies(ctx);
  await api.companyToken(ctx, 100);
  expect(calls.filter(c => c.startsWith('GET /api/auth/companies')).length).toBe(1);
});

test('still not invited: a clear 403 telling the bot what to do', async () => {
  const api = createClient();
  await expect(api.companyToken(ctx, 300)).rejects.toMatchObject({ status: 403 });
  await expect(api.companyToken(ctx, 300)).rejects.toThrow(/invite this user to that client/);
});

test('list says yes but select-company refuses: 403 with the reason, and the list is looked up again next time', async () => {
  const api = createClient();
  companies.push({ id: 200, company_name: 'Client' });
  selectStatus = 403;
  await expect(api.companyToken(ctx, 200)).rejects.toThrow(/not been invited/);
  const before = calls.filter(c => c.startsWith('GET /api/auth/companies')).length;
  selectStatus = 200;
  await expect(api.companyToken(ctx, 200)).resolves.toBe('company-token');
  expect(calls.filter(c => c.startsWith('GET /api/auth/companies')).length).toBe(before + 1);
});

test('the message names where to invite and that no new key is needed', () => {
  const m = noAccessMessage(42);
  expect(m).toMatch(/company 42/);
  expect(m).toMatch(/Team \/ Users → Clients/);
  expect(m).toMatch(/no new key is needed/);
});
