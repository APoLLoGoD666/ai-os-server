'use strict';
// tests/sd01h-authority-boundary.test.js
// SD-01H: Verify requireMasterSession guards on the six SD-01G failure-mode routes.
//   POST /api/users/invite     (routes/users.js)
//   GET  /api/users            (routes/users.js)
//   DELETE /api/users/:id      (routes/users.js)
//   POST /api/auth/totp/setup  (src/routes/auth.js)
//   POST /api/auth/totp/confirm (src/routes/auth.js)
//   GET  /api/auth/audit       (src/routes/auth.js)
// No real DB queries, no production operations, no TOTP secrets.
// Run: node tests/sd01h-authority-boundary.test.js

const assert = require('assert');
const http   = require('http');
const jwt    = require('jsonwebtoken');

// ── Test credentials ──────────────────────────────────────────────────────────
const TEST_SECRET  = 'test-jwt-secret-apex-sd01h';
const TEST_APP_KEY = 'test-app-key-apex-sd01h';
const MASTER_UUID  = '00000000-0000-4000-8000-000000000001';
const USER_UUID    = '00000000-0000-4000-8000-000000000002';

process.env.JWT_SECRET                = TEST_SECRET;
process.env.APP_ACCESS_KEY            = TEST_APP_KEY;
process.env.SUPABASE_URL              = 'https://test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
process.env.APEX_HUMAN_ID             = MASTER_UUID;

// ── Write spy ─────────────────────────────────────────────────────────────────
// Tracks mutating DB operations so rejected-request tests can assert no side effects.
let dbWrites = [];
function resetWrites() { dbWrites = []; }

// ── Chainable Supabase stub ───────────────────────────────────────────────────
// Returns a thenable with all chaining methods so any select/update/delete chain
// in the route handlers resolves without error.
function chain(defaultData) {
    const d = defaultData !== undefined ? defaultData : null;
    const c = {
        then:        (res, rej) => Promise.resolve({ data: d, error: null }).then(res, rej),
        catch:       (fn)       => Promise.resolve({ data: d, error: null }).catch(fn),
        single:      ()         => Promise.resolve({ data: d, error: null }),
        maybeSingle: ()         => Promise.resolve({ data: d, error: null }),
        limit:       ()         => Promise.resolve({ data: [], error: null }),
    };
    for (const m of ['in', 'eq', 'neq', 'like', 'ilike', 'order', 'not', 'or',
                     'filter', 'lt', 'lte', 'gt', 'gte', 'select', 'range', 'match',
                     'contains', 'containedBy']) {
        c[m] = () => chain(defaultData);
    }
    return c;
}

// humans stub data — provides totp_secret so totp/confirm does not early-exit
const _HUMANS_STUB = {
    id: MASTER_UUID, totp_secret: 'STUBSECRET', totp_enabled: false,
    role: 'master', email: null, status: 'pending',
};

const _stubClient = {
    from: (table) => ({
        insert: (data) => {
            dbWrites.push({ table, op: 'insert', data });
            return chain({ id: 'stub-id' });
        },
        select: () => chain(table === 'humans' ? _HUMANS_STUB : null),
        update: (data) => {
            dbWrites.push({ table, op: 'update', data });
            return chain();
        },
        delete: () => chain(),
    }),
    rpc: async () => ({ data: null, error: null }),
};

// ── Inject mocks before any route modules load ────────────────────────────────
const clientsPath  = require.resolve('../lib/clients');
const helpersPath  = require.resolve('../lib/supabase-helpers');
const totpPath     = require.resolve('../lib/totp');

require.cache[clientsPath] = {
    id: clientsPath, filename: clientsPath, loaded: true,
    exports: {
        getSupabaseClient:  () => _stubClient,
        getHoldoutClient:   () => _stubClient,
        getAnthropicClient: () => ({}),
    },
};
require.cache[helpersPath] = {
    id: helpersPath, filename: helpersPath, loaded: true,
    exports: {
        pgGetAgentTask:   async () => null,
        pgListApprovals:  async () => [],
        pgSaveGmailToken: async () => {},
    },
};
require.cache[totpPath] = {
    id: totpPath, filename: totpPath, loaded: true,
    exports: {
        generateSecret: () => 'STUBSECRET',
        generateTOTP:   () => '123456',
        verifyTOTP:     () => true,
        generateQRUri:  () => 'otpauth://totp/stub',
    },
};

// Stub password module if it exists (used in public /users/join handler only)
try {
    const pp = require.resolve('../lib/password');
    require.cache[pp] = {
        id: pp, filename: pp, loaded: true,
        exports: {
            hashPassword:   async () => 'scrypt:16384:8:1:fakesalt:fakehash',
            verifyPassword: async () => false,
        },
    };
} catch (_) {}

// ── Load routes after mocks ───────────────────────────────────────────────────
const express         = require('express');
const { kernelChain } = require('../lib/kernel');
const usersRouter     = require('../routes/users');
const authRouter      = require('../src/routes/auth');

const app = express();
app.use(express.json());
app.use('/api', ...kernelChain);
app.use('/api', usersRouter);
app.use(authRouter);

// ── Token helpers ─────────────────────────────────────────────────────────────
function makeToken(role) {
    return jwt.sign(
        { sub: role === 'master' ? MASTER_UUID : USER_UUID, role, jti: `sd01h-${Date.now()}-${Math.random()}` },
        TEST_SECRET,
        { expiresIn: '1h' }
    );
}
function expiredToken() {
    return jwt.sign({ sub: MASTER_UUID, role: 'master', jti: 'sd01h-exp' }, TEST_SECRET, { expiresIn: 0 });
}
function tamperedToken() {
    return makeToken('master') + 'tampered';
}

// ── HTTP helper ───────────────────────────────────────────────────────────────
function httpReq(server, method, urlPath, opts = {}) {
    return new Promise((resolve, reject) => {
        const body    = opts.body !== undefined && opts.body !== null
            ? JSON.stringify(opts.body) : null;
        const bodyBuf = body ? Buffer.from(body) : Buffer.alloc(0);
        const options = {
            hostname: '127.0.0.1',
            port: server.address().port,
            path: urlPath,
            method,
            headers: {
                'Content-Type':   'application/json',
                'Content-Length': bodyBuf.length,
                ...(opts.headers || {}),
            },
        };
        const r = http.request(options, res => {
            let raw = '';
            res.on('data', c => raw += c);
            res.on('end', () => {
                let json;
                try { json = JSON.parse(raw); } catch (_) { json = raw; }
                resolve({ status: res.statusCode, body: json });
            });
        });
        r.on('error', reject);
        if (bodyBuf.length) r.write(bodyBuf);
        r.end();
    });
}

// ── Test runner ───────────────────────────────────────────────────────────────
let passed = 0, failed = 0;
const failures = [];

async function test(name, fn) {
    try {
        await fn();
        passed++;
        process.stdout.write(`  PASS  ${name}\n`);
    } catch (e) {
        failed++;
        failures.push({ name, error: e.message });
        process.stderr.write(`  FAIL  ${name}\n        ${e.message}\n`);
    }
}

const tick = () => new Promise(r => setImmediate(r));

// ── Endpoint table ────────────────────────────────────────────────────────────
// writes:true endpoints have a tracked side effect (DB insert or update) that
// must not fire on rejected requests.
const ENDPOINTS = [
    {
        name: 'users-invite', method: 'POST', path: '/api/users/invite',
        body: { email: 'test@example.com', role: 'user' },
        writes: true, writeTable: 'humans', writeOp: 'insert',
    },
    {
        name: 'users-list', method: 'GET', path: '/api/users',
        body: null, writes: false,
    },
    {
        name: 'users-delete', method: 'DELETE',
        path: '/api/users/00000000-0000-4000-8000-000000000099',
        body: null, writes: true, writeTable: 'humans', writeOp: 'update',
    },
    {
        name: 'totp-setup', method: 'POST', path: '/api/auth/totp/setup',
        body: {}, writes: true, writeTable: 'humans', writeOp: 'update',
    },
    {
        name: 'totp-confirm', method: 'POST', path: '/api/auth/totp/confirm',
        body: { code: '123456' }, writes: true, writeTable: 'humans', writeOp: 'update',
    },
    {
        name: 'auth-audit', method: 'GET', path: '/api/auth/audit',
        body: null, writes: false,
    },
];

async function runTests() {
    const server = await new Promise(resolve => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    process.stdout.write('\n── SD-01H: Six-Handler Authority Boundary Tests ──\n\n');

    for (const ep of ENDPOINTS) {
        const { method: M, path: P, body: B, writes, writeTable, writeOp } = ep;

        function assertNoWrite(label) {
            if (!writes) return;
            const w = dbWrites.filter(d => d.table === writeTable && d.op === writeOp);
            assert.strictEqual(w.length, 0,
                `${writeTable}.${writeOp} fired on ${label} — rejected request must produce no side effect`);
        }

        // 1. No credentials → 401
        await test(`${ep.name}: no credentials → 401`, async () => {
            resetWrites();
            const r = await httpReq(server, M, P, { body: B });
            assert.strictEqual(r.status, 401, `expected 401 got ${r.status}`);
            await tick();
            assertNoWrite('no-credentials rejection');
        });

        // 2. APP_ACCESS_KEY only → 403 (passes requireAppAccess, blocked by requireMasterSession)
        await test(`${ep.name}: app-key only → 403 (no privileged side effect)`, async () => {
            resetWrites();
            const r = await httpReq(server, M, P, {
                headers: { 'x-app-key': TEST_APP_KEY }, body: B,
            });
            assert.strictEqual(r.status, 403,
                `expected 403 got ${r.status}: ${JSON.stringify(r.body)}`);
            await tick();
            assertNoWrite('app-key-only rejection');
        });

        // 3. Malformed JWT, no app key → 401
        await test(`${ep.name}: malformed JWT → 401`, async () => {
            const r = await httpReq(server, M, P, {
                headers: { Cookie: 'apex_token=not-a-valid-jwt' }, body: B,
            });
            assert.strictEqual(r.status, 401, `expected 401 got ${r.status}`);
        });

        // 4. Tampered JWT → 401 or 403
        await test(`${ep.name}: tampered JWT → 401 or 403`, async () => {
            const r = await httpReq(server, M, P, {
                headers: { Cookie: `apex_token=${tamperedToken()}` }, body: B,
            });
            assert.ok([401, 403].includes(r.status),
                `expected 401 or 403 got ${r.status}`);
        });

        // 5. Expired JWT → 401 or 403 (no side effect)
        await test(`${ep.name}: expired JWT → 401 or 403 (no privileged side effect)`, async () => {
            resetWrites();
            const r = await httpReq(server, M, P, {
                headers: { Cookie: `apex_token=${expiredToken()}` }, body: B,
            });
            assert.ok([401, 403].includes(r.status),
                `expected 401 or 403 got ${r.status}`);
            await tick();
            assertNoWrite('expired-JWT rejection');
        });

        // 6. Valid non-master (user) JWT → 403 (no side effect)
        await test(`${ep.name}: user JWT → 403 (no privileged side effect)`, async () => {
            resetWrites();
            const tok = makeToken('user');
            const r = await httpReq(server, M, P, {
                headers: { Cookie: `apex_token=${tok}` }, body: B,
            });
            assert.strictEqual(r.status, 403, `expected 403 got ${r.status}`);
            await tick();
            assertNoWrite('user-JWT rejection');
        });

        // 7. APP_ACCESS_KEY + user JWT → 403 (no side effect)
        // Proves requireMasterSession independently checks the JWT role even when
        // requireAppAccess has already been satisfied by the app key.
        await test(`${ep.name}: app-key + user JWT → 403 (no privileged side effect)`, async () => {
            resetWrites();
            const tok = makeToken('user');
            const r = await httpReq(server, M, P, {
                headers: { 'x-app-key': TEST_APP_KEY, Cookie: `apex_token=${tok}` },
                body: B,
            });
            assert.strictEqual(r.status, 403, `expected 403 got ${r.status}`);
            await tick();
            assertNoWrite('app-key+user-JWT rejection');
        });

        // 8. Valid master JWT → authorized (not 401/403)
        await test(`${ep.name}: master JWT → authorized (not 401/403)`, async () => {
            const tok = makeToken('master');
            const r = await httpReq(server, M, P, {
                headers: { Cookie: `apex_token=${tok}` }, body: B,
            });
            assert.ok(![401, 403].includes(r.status),
                `expected authorized response got ${r.status}: ${JSON.stringify(r.body)}`);
        });

        // 9. Valid master JWT + APP_ACCESS_KEY → authorized (combined credentials still work)
        await test(`${ep.name}: master JWT + app-key → authorized (not 401/403)`, async () => {
            const tok = makeToken('master');
            const r = await httpReq(server, M, P, {
                headers: { Cookie: `apex_token=${tok}`, 'x-app-key': TEST_APP_KEY },
                body: B,
            });
            assert.ok(![401, 403].includes(r.status),
                `expected authorized response got ${r.status}: ${JSON.stringify(r.body)}`);
        });
    }

    // ── Invitation privilege-escalation closure ───────────────────────────────
    process.stdout.write('\n── Invitation role escalation closure ──\n\n');

    // role:'master' in body + app-key only → 403, no DB insert
    await test('invite: role:master in body + app-key only → 403 (no humans insert)', async () => {
        resetWrites();
        const r = await httpReq(server, 'POST', '/api/users/invite', {
            headers: { 'x-app-key': TEST_APP_KEY },
            body: { email: 'escalate@example.com', role: 'master' },
        });
        assert.strictEqual(r.status, 403,
            `expected 403 got ${r.status}: ${JSON.stringify(r.body)}`);
        await tick();
        const inserts = dbWrites.filter(d => d.table === 'humans' && d.op === 'insert');
        assert.strictEqual(inserts.length, 0,
            `humans.insert fired on app-key-only role:master request — escalation path not closed`);
    });

    // role:'master' in body + user JWT → 403, no DB insert
    await test('invite: role:master in body + user JWT → 403 (no humans insert)', async () => {
        resetWrites();
        const tok = makeToken('user');
        const r = await httpReq(server, 'POST', '/api/users/invite', {
            headers: { Cookie: `apex_token=${tok}` },
            body: { email: 'escalate@example.com', role: 'master' },
        });
        assert.strictEqual(r.status, 403, `expected 403 got ${r.status}`);
        await tick();
        const inserts = dbWrites.filter(d => d.table === 'humans' && d.op === 'insert');
        assert.strictEqual(inserts.length, 0,
            `humans.insert fired on user-JWT role:master request`);
    });

    // role:'master' in body + master JWT → authorized; verify row has role='master'
    // (confirms server-side role sanitization is intact for legitimate master invitations)
    await test('invite: role:master in body + master JWT → authorized; row.role=master', async () => {
        resetWrites();
        const tok = makeToken('master');
        const r = await httpReq(server, 'POST', '/api/users/invite', {
            headers: { Cookie: `apex_token=${tok}` },
            body: { email: 'newmaster@example.com', role: 'master' },
        });
        assert.ok(![401, 403].includes(r.status),
            `expected authorized response got ${r.status}: ${JSON.stringify(r.body)}`);
        await tick();
        const inserts = dbWrites.filter(d => d.table === 'humans' && d.op === 'insert');
        assert.strictEqual(inserts.length, 1,
            `expected 1 humans.insert for master-JWT invite, got ${inserts.length}`);
        if (inserts.length > 0) {
            assert.strictEqual(inserts[0].data.role, 'master',
                `inserted row.role should be 'master', got '${inserts[0].data.role}'`);
        }
    });

    // ── Privilege escalation path closed ──────────────────────────────────────
    process.stdout.write('\n── Privilege escalation path verification ──\n\n');

    // App-key cannot obtain invite_url (invite token) from POST /api/users/invite
    await test('escalation path: app-key cannot obtain invite_url → 403, no invite_url in body', async () => {
        const r = await httpReq(server, 'POST', '/api/users/invite', {
            headers: { 'x-app-key': TEST_APP_KEY },
            body: { role: 'master' },
        });
        assert.strictEqual(r.status, 403,
            `app-key must not receive an invite token; got ${r.status}`);
        assert.ok(!r.body?.invite_url,
            `invite_url present in rejected response: ${JSON.stringify(r.body)}`);
    });

    // ── Non-target routes unaffected ──────────────────────────────────────────
    process.stdout.write('\n── Non-target routes unaffected ──\n\n');

    // POST /users/join (auth.js, root-mounted, outside /api kernel chain) is public
    await test('users-join: public root route — no credentials → not 401/403', async () => {
        const r = await httpReq(server, 'POST', '/users/join', {
            body: { token: 'invalid-token-for-boundary-test', password: 'testpass1234' },
        });
        assert.notStrictEqual(r.status, 401,
            'POST /users/join must remain public (not inside kernel chain)');
        assert.notStrictEqual(r.status, 403,
            'POST /users/join must not require master session');
    });

    // POST /auth/login is public — must not be blocked by the new guards
    await test('auth-login: public route — no credentials → not 403', async () => {
        const r = await httpReq(server, 'POST', '/auth/login', {
            body: { password: 'wrong-password' },
        });
        assert.notStrictEqual(r.status, 403,
            'POST /auth/login must not be blocked by requireMasterSession');
    });

    // POST /api/auth/totp/verify is public — must not require master session
    await test('totp-verify: public route — no credentials → not 403', async () => {
        const r = await httpReq(server, 'POST', '/api/auth/totp/verify', {
            body: { code: '123456' },
        });
        assert.notStrictEqual(r.status, 403,
            'POST /api/auth/totp/verify must not require master session');
    });

    server.close();

    process.stdout.write('\n── Results ──\n');
    process.stdout.write(`  Passed: ${passed}  Failed: ${failed}  Total: ${passed + failed}\n`);

    if (failed > 0) {
        process.stdout.write('\nFailed cases:\n');
        for (const f of failures) {
            process.stdout.write(`  - ${f.name}\n    ${f.error}\n`);
        }
        process.exit(1);
    }
}

runTests().catch(e => {
    process.stderr.write(`\nTest runner error: ${e.message}\n${e.stack}\n`);
    process.exit(1);
});
