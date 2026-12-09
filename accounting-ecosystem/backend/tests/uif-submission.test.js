'use strict';
/**
 * Paytime RS-08b — e-mailing the UIF declaration and reading the Fund's replies.
 * Pure parts only (classification, matching, status order, settings). Fictional data.
 */
jest.mock('../config/database', () => ({ supabase: {} }));
const S = require('../modules/payroll/services/uifSubmission');
const U = require('../modules/payroll/services/uifDeclaration');

describe('classifyReply', () => {
  test.each([
    ['Declaration received', 'Thank you for your submission. Your declaration has been received.', 'receipt'],
    ['Re: Declaration', 'Your file 02648757.317 was processed successfully.', 'accepted'],
    ['Declaration results', 'Records accepted: 32  Records rejected: 0  Warnings: 0', 'accepted'],
    ['Declaration results', 'Line 4 TESTPERSON 8200 The ID number is present, but is invalid  Warning', 'warnings'],
    ['Declaration results', '8020 The UIF reference number is invalid  Rejected', 'rejected'],
    ['Declaration results', 'Records accepted: 30, Records rejected: 2', 'rejected'],
    ['Out of office', 'I am away until Monday.', 'unknown']
  ])('%s / %s → %s', (subject, text, expected) => {
    expect(S.classifyReply(subject, text)).toBe(expected);
  });
});

describe('nextStatus — only moves forward', () => {
  test('receipt then acceptance', () => {
    expect(S.nextStatus('sent', 'receipt')).toBe('received');
    expect(S.nextStatus('received', 'accepted')).toBe('accepted');
  });
  test('a later receipt or acceptance never hides warnings or a rejection', () => {
    expect(S.nextStatus('rejected', 'receipt')).toBe('rejected');
    expect(S.nextStatus('rejected', 'accepted')).toBe('rejected');
    expect(S.nextStatus('accepted_with_warnings', 'accepted')).toBe('accepted_with_warnings');
    expect(S.nextStatus('accepted', 'rejected')).toBe('rejected');
  });
  test('unknown replies change nothing', () => {
    expect(S.nextStatus('sent', 'unknown')).toBe('sent');
  });
});

describe('matchReply', () => {
  const subs = [
    { id: 1, file_name: '02648757.317', uif_reference: '002648757', period_key: '2026-05', sent_at: '2026-06-02T08:00:00Z' },
    { id: 2, file_name: '02648757.318', uif_reference: '002648757', period_key: '2026-06', sent_at: '2026-07-02T08:00:00Z' },
    { id: 3, file_name: '01234560.318', uif_reference: '001234560', period_key: '2026-06', sent_at: '2026-07-03T08:00:00Z' },
    { id: 4, file_name: '02648757.318', uif_reference: '002648757', period_key: '2026-06', sent_at: '2026-07-05T08:00:00Z' }
  ];
  test('by file name in the subject, body or attachment name — latest send wins', () => {
    expect(S.matchReply({ subject: 'Results for 02648757.317', text: '' }, subs)).toEqual({ submission: subs[0], method: 'file_name' });
    expect(S.matchReply({ subject: 'Results', text: '', attachmentNames: ['02648757.318.err'] }, subs).submission.id).toBe(4);
  });
  test('a file name inside a longer number does not match', () => {
    expect(S.matchReply({ subject: 'Ref 9902648757.31799', text: '' }, subs).submission).toBeNull();
  });
  test('by UIF reference (with slash) and payroll month', () => {
    expect(S.matchReply({ subject: 'Declaration', text: 'Employer 264875/7, payroll month 202605: received' }, subs))
      .toEqual({ submission: subs[0], method: 'reference_period' });
  });
  test('reference without the month, or another employer → no match', () => {
    expect(S.matchReply({ subject: 'Declaration', text: 'Employer 2648757 received' }, subs).submission).toBeNull();
    expect(S.matchReply({ subject: 'Declaration', text: 'Employer 7777777 month 202606' }, subs).submission).toBeNull();
  });
});

describe('settings', () => {
  const keep = { ...process.env };
  afterEach(() => { process.env = { ...keep }; });
  test('sending needs the reply mailbox; reading needs IMAP host, user and password', () => {
    delete process.env.UIF_REPLY_EMAIL; delete process.env.UIF_IMAP_HOST; delete process.env.UIF_IMAP_PASS;
    delete process.env.UIF_DECLARATIONS_TO;
    expect(S.canSend()).toBe(false);
    expect(S.canRead()).toBe(false);
    expect(S.config().to).toBe('Declarations@labour.gov.za');
    process.env.UIF_REPLY_EMAIL = 'uif-replies@example.invalid';
    expect(S.canSend()).toBe(true);
    process.env.UIF_IMAP_HOST = 'imap.example.invalid'; process.env.UIF_IMAP_PASS = 'x';
    expect(S.config().imap.user).toBe('uif-replies@example.invalid');
    expect(S.canRead()).toBe(true);
  });
  test('a malformed reply address does not enable sending', () => {
    process.env.UIF_REPLY_EMAIL = 'not-an-address';
    expect(S.canSend()).toBe(false);
  });
});

test('replyEmail puts the reply mailbox in 8060 and 8160', () => {
  const r = U.build({
    company: { labour_uif_number: '2648757', contact_person: 'X', contact_phone: '0120000000', contact_email: 'client@example.invalid' },
    employees: [], snapshots: [], codeSource: [], period: '2026-05', mode: 'TEST', replyEmail: 'uif-replies@example.invalid'
  });
  expect(U.record(r.creator)).toContain('8060,"uif-replies@example.invalid"');
  expect(U.record(r.employer)).toContain('8160,"uif-replies@example.invalid"');
  expect(U.record(r.creator)).not.toContain('client@example.invalid');
});
