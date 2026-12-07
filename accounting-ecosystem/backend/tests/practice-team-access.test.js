'use strict';
// lib/team-access.js — manager gate used by ~70 Firmflow routes.
// Rule F1: super admins pass every manager gate, also when they are on a
// practice roster with a non-manager role (2026-12-07: a super admin listed
// as 'staff' was 403'd from the Planning Board / Resource Forecast).

const TA = require('../modules/practice/lib/team-access');

// Minimal supabase stub: practice_team_members lookup by user_id returns `row`.
function stub(row) {
    const q = {
        select() { return q; }, eq() { return q; }, is() { return q; }, ilike() { return q; },
        maybeSingle: async () => ({ data: row }),
        then(res) { return Promise.resolve({ data: [] }).then(res); },
    };
    return { from: () => q };
}

describe('team-access manager gate', () => {
    test('super admin on the roster as staff keeps the real row but passes the gate', async () => {
        const m = await TA.getMyTeamMember(stub({ id: 11, role: 'staff', user_id: 1 }), 51, { userId: 1, isSuperAdmin: true });
        expect(m.id).toBe(11);
        expect(m.role).toBe('staff');
        expect(TA.isManager(m)).toBe(true);
    });

    test('ordinary staff member is still blocked', async () => {
        const m = await TA.getMyTeamMember(stub({ id: 12, role: 'staff', user_id: 9 }), 51, { userId: 9, isSuperAdmin: false });
        expect(TA.isManager(m)).toBe(false);
    });

    test('manager role passes without super admin', async () => {
        const m = await TA.getMyTeamMember(stub({ id: 13, role: 'manager', user_id: 7 }), 51, { userId: 7 });
        expect(TA.isManager(m)).toBe(true);
    });

    test('super admin with no roster row gets the synthetic bypass member', async () => {
        const m = await TA.getMyTeamMember(stub(null), 51, { userId: 1, isSuperAdmin: true });
        expect(m.id).toBeNull();
        expect(TA.isManager(m)).toBe(true);
    });

    test('requireManager sends 403 for staff, passes super admin', async () => {
        const res = { code: null, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
        const staff = await TA.requireManager({ companyId: 51, user: { userId: 9 } }, res, stub({ id: 12, role: 'staff', user_id: 9 }), 'nope');
        expect(staff).toBeNull();
        expect(res.code).toBe(403);
        const res2 = { code: null, status(c) { this.code = c; return this; }, json() { return this; } };
        const sa = await TA.requireManager({ companyId: 51, user: { userId: 1, isSuperAdmin: true } }, res2, stub({ id: 11, role: 'staff', user_id: 1 }), 'nope');
        expect(sa).not.toBeNull();
        expect(res2.code).toBeNull();
    });
});
