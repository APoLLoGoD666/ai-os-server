'use strict';
// tests/setup-authority-boundary.test.js
// SD-01 Tier 2: Verify requireMasterSession guards on five privileged handlers.
// No Anthropic API calls, no real DB queries, no production operations.
// Run: node tests/setup-authority-boundary.test.js

const assert = require('assert');
const http   = require('http');
const path   = require('path');
const jwt    = require('jsonwebtoken');

// ── Test credentials (not production values) ─────────────────────────────────
const TEST_SECRET  = 'test-jwt-secret-apex-sd01-boundary';
const TEST_APP_KEY = 'test-app-key-apex-sd01';
const MASTER_UUID  = '00000000-0000-4000-8000-000000000001';
const USER_UUID    = '00000000-0000-4000-8000-000000000002';

process.env.JWT_SECRET     = TEST_SECRET;
process.env.APP_ACCESS_KEY = TEST_APP_KEY;
// Suppress supabase-helpers load errors — no real DB needed for these tests
process.env.SUPABASE_URL           = 'https://test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';

// ── Privileged-call spy ───────────────────────────────────────────────────────
let privilegedCalls = [];
function resetSpy() { privilegedCalls = []; }
function spy(name) {
    return async (...args) => {
        privilegedCalls.push(name);
        // Return shapes that keep handlers happy
        if (name === 'createAllTables') return [];
        if (name === 'addRenderEnvVar') return { statusCode: 200 };
        if (name === 'applyLatestCloudProposal') return { skipped: false, summary: 'test', changedFiles: [], pushed: true };
        return { rows: [] };
    };
}

// ── Inject mocks before any route modules load ────────────────────────────────
// Must happen before require() of modules that depend on these.

const clientsPath     = require.resolve('../lib/clients');
const helpersPath     = require.resolve('../lib/supabase-helpers');
const setupPath       = require.resolve('../agent-system/supabase-setup');
const autopilotPath   = require.resolve('../agent-system/cloud_autopilot');

const _stubClient = {
    from: () => ({
        insert:  async () => ({ data: null, error: null }),
        select:  () => ({ eq: () => ({ single: async () => ({ data: null, error: null }) }) }),
        update:  () => ({ eq: async () => ({}) }),
    }),
};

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
        pgGetAgentTask:  async () => null,
        pgListApprovals: async () => [],
        pgSaveGmailToken: async () => {},
    },
};

require.cache[setupPath] = {
    id: setupPath, filename: setupPath, loaded: true,
    exports: {
        runSQL:          spy('runSQL'),
        addRenderEnvVar: spy('addRenderEnvVar'),
        createAllTables: spy('createAllTables'),
    },
};

require.cache[autopilotPath] = {
    id: autopilotPath, filename: autopilotPath, loaded: true,
    exports: {
        previewCloudAutopilot:    spy('previewCloudAutopilot'),
        applyLatestCloudProposal: spy('applyLatestCloudProposal'),
    },
};

// ── Load routes after mocks are in place ──────────────────────────────────────
const express      = require('express');
const { kernelChain }    = require('../lib/kernel');
const setupRouter        = require('../src/routes/setup');
const cloudRouter        = require('../src/routes/cloud-autopilot');

const app = express();
app.use(express.json());
app.use('/api', ...kernelChain);
app.use(setupRouter);
app.use(cloudRouter);

// ── Token helpers ─────────────────────────────────────────────────────────────
function makeToken(role) {
    return jwt.sign(
        { sub: role === 'master' ? MASTER_UUID : USER_UUID, role, jti: 'test-jti' },
        TEST_SECRET,
        { expiresIn: '1h' }
    );
}
function expiredToken() {
    return jwt.sign({ sub: MASTER_UUID, role: 'master', jti: 'exp' }, TEST_SECRET, { expiresIn: 0 });
}
function tamperedToken() {
    return makeToken('master') + 'tampered';
}

// ── HTTP helper ───────────────────────────────────────────────────────────────
function req(server, method, urlPath, opts = {}) {
    return new Promise((resolve, reject) => {
        const body = opts.body ? JSON.stringify(opts.body) : '{}';
        const options = {
            hostname: '127.0.0.1',
            port: server.address().port,
            path: urlPath,
            method,
            headers: {
                'Content-Type':   'application/json',
                'Content-Length': Buffer.byteLength(body),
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
        r.write(body);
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

// ── Endpoint definitions ──────────────────────────────────────────────────────
// For each endpoint: the path, a minimal valid body, and how to tell "guard passed"
// vs "guard blocked". We use status codes:
//   401 / 403 = guard blocked (or auth rejected) — expected for reject cases
//   200 / 500 / 503 = guard passed, handler ran  — expected for authorize cases
const ENDPOINTS = [
    { path: '/api/setup/run-sql',        body: { sql: 'SELECT 1' },        name: 'run-sql' },
    { path: '/api/setup/env-var',         body: { key: 'K', value: 'V' }, name: 'env-var' },
    { path: '/api/setup/migrate-stages',  body: {},                        name: 'migrate-stages' },
    { path: '/api/setup/database',        body: {},                        name: 'database' },
    { path: '/cloud-autopilot/apply',     body: {},                        name: 'cloud-apply' },
];

async function runTests() {
    const server = await new Promise(resolve => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    process.stdout.write('\n── SD-01 Tier 2: Master Authority Boundary Tests ──\n\n');

    for (const ep of ENDPOINTS) {
        // ── Reject cases ──

        await test(`${ep.name}: app-key only → 403 (no privileged call)`, async () => {
            resetSpy();
            const r = await req(server, 'POST', ep.path, {
                headers: { 'x-app-key': TEST_APP_KEY },
                body: ep.body,
            });
            assert.strictEqual(r.status, 403, `expected 403 got ${r.status}: ${JSON.stringify(r.body)}`);
            // Wait one event-loop tick for any setImmediate
            await new Promise(resolve => setImmediate(resolve));
            assert.strictEqual(privilegedCalls.length, 0,
                `privileged function(s) called on rejected request: ${privilegedCalls.join(', ')}`);
        });

        await test(`${ep.name}: no credentials → 401`, async () => {
            const r = await req(server, 'POST', ep.path, { body: ep.body });
            assert.strictEqual(r.status, 401, `expected 401 got ${r.status}`);
        });

        await test(`${ep.name}: tampered JWT → 401 or 403`, async () => {
            const r = await req(server, 'POST', ep.path, {
                headers: { Cookie: `apex_token=${tamperedToken()}` },
                body: ep.body,
            });
            assert.ok([401, 403].includes(r.status),
                `expected 401 or 403 got ${r.status}`);
        });

        await test(`${ep.name}: expired JWT → 401 or 403 (no privileged call)`, async () => {
            resetSpy();
            const r = await req(server, 'POST', ep.path, {
                headers: { Cookie: `apex_token=${expiredToken()}` },
                body: ep.body,
            });
            assert.ok([401, 403].includes(r.status),
                `expected 401 or 403 got ${r.status}`);
            await new Promise(resolve => setImmediate(resolve));
            assert.strictEqual(privilegedCalls.length, 0,
                `privileged call on expired token: ${privilegedCalls.join(', ')}`);
        });

        await test(`${ep.name}: user JWT only → 403 (no privileged call)`, async () => {
            resetSpy();
            const tok = makeToken('user');
            const r = await req(server, 'POST', ep.path, {
                headers: { Cookie: `apex_token=${tok}` },
                body: ep.body,
            });
            assert.strictEqual(r.status, 403, `expected 403 got ${r.status}`);
            await new Promise(resolve => setImmediate(resolve));
            assert.strictEqual(privilegedCalls.length, 0,
                `privileged call on user JWT: ${privilegedCalls.join(', ')}`);
        });

        await test(`${ep.name}: app-key + user JWT → 403 (no privileged call)`, async () => {
            resetSpy();
            const tok = makeToken('user');
            const r = await req(server, 'POST', ep.path, {
                headers: { 'x-app-key': TEST_APP_KEY, Cookie: `apex_token=${tok}` },
                body: ep.body,
            });
            assert.strictEqual(r.status, 403, `expected 403 got ${r.status}`);
            await new Promise(resolve => setImmediate(resolve));
            assert.strictEqual(privilegedCalls.length, 0,
                `privileged call on app-key+user JWT: ${privilegedCalls.join(', ')}`);
        });

        await test(`${ep.name}: missing JWT_SECRET → 403`, async () => {
            resetSpy();
            const saved = process.env.JWT_SECRET;
            delete process.env.JWT_SECRET;
            const r = await req(server, 'POST', ep.path, {
                headers: { 'x-app-key': TEST_APP_KEY },
                body: ep.body,
            });
            process.env.JWT_SECRET = saved;
            // requireAppAccess: hasAppAccess passes; requireMasterSession: _decodeApexToken → null → 403
            assert.strictEqual(r.status, 403, `expected 403 got ${r.status}`);
            assert.strictEqual(privilegedCalls.length, 0,
                `privileged call with no JWT_SECRET: ${privilegedCalls.join(', ')}`);
        });

        // ── Authorize cases ──

        await test(`${ep.name}: master JWT only → authorised (not 401/403)`, async () => {
            resetSpy();
            const tok = makeToken('master');
            const r = await req(server, 'POST', ep.path, {
                headers: { Cookie: `apex_token=${tok}` },
                body: ep.body,
            });
            assert.ok(![401, 403].includes(r.status),
                `expected authorised response got ${r.status}: ${JSON.stringify(r.body)}`);
        });

        await test(`${ep.name}: master JWT + app-key → authorised (not 401/403)`, async () => {
            resetSpy();
            const tok = makeToken('master');
            const r = await req(server, 'POST', ep.path, {
                headers: { Cookie: `apex_token=${tok}`, 'x-app-key': TEST_APP_KEY },
                body: ep.body,
            });
            assert.ok(![401, 403].includes(r.status),
                `expected authorised response got ${r.status}: ${JSON.stringify(r.body)}`);
        });
    }

    // ── Compatibility: preview endpoint not guarded ──
    await test('cloud-preview: app-key only → not blocked by master guard', async () => {
        const r = await req(server, 'POST', '/cloud-autopilot/preview', {
            headers: { 'x-app-key': TEST_APP_KEY },
            body: { requirements: 'test requirement' },
        });
        // Preview is NOT a privileged operation in this patch — must not return 403 from master guard
        assert.notStrictEqual(r.status, 403, `preview blocked by master guard unexpectedly`);
    });

    // ── SEC-TRIAGE-004B: ENABLE_SETUP_SQL flag containment tests ─────────────────
    // run-sql is disabled by default; ENABLE_SETUP_SQL must equal the exact string '1' to enable it.
    // All tests save and restore the env var via try/finally to prevent state leakage.
    process.stdout.write('\n── SEC-TRIAGE-004B: ENABLE_SETUP_SQL containment tests ──\n\n');

    async function withFlag(flagVal, fn) {
        const saved = process.env.ENABLE_SETUP_SQL;
        try {
            if (flagVal === undefined) delete process.env.ENABLE_SETUP_SQL;
            else process.env.ENABLE_SETUP_SQL = flagVal;
            await fn();
        } finally {
            if (saved === undefined) delete process.env.ENABLE_SETUP_SQL;
            else process.env.ENABLE_SETUP_SQL = saved;
        }
    }

    // Tests 1-4: every non-'1' value must disable the endpoint (503, no SQL call)
    for (const [label, val] of [
        ['absent',   undefined],
        ['empty',    ''],
        ["'0'",      '0'],
        ["'false'",  'false'],
    ]) {
        await test(`run-sql: ENABLE_SETUP_SQL ${label} → 503, no SQL call`, async () => {
            await withFlag(val, async () => {
                resetSpy();
                const tok = makeToken('master');
                const r = await req(server, 'POST', '/api/setup/run-sql', {
                    headers: { Cookie: `apex_token=${tok}` },
                    body: { sql: 'SELECT 1' },
                });
                assert.strictEqual(r.status, 503,
                    `expected 503 got ${r.status}: ${JSON.stringify(r.body)}`);
                await new Promise(resolve => setImmediate(resolve));
                assert.strictEqual(privilegedCalls.length, 0,
                    `runSQL invoked with disabled flag (${label}): ${privilegedCalls.join(', ')}`);
            });
        });
    }

    // Test 5: flag='1' + valid master JWT → auth chain passes, SQL helper is called
    await test("run-sql: ENABLE_SETUP_SQL='1' + master JWT → SQL helper called", async () => {
        await withFlag('1', async () => {
            resetSpy();
            const tok = makeToken('master');
            const r = await req(server, 'POST', '/api/setup/run-sql', {
                headers: { Cookie: `apex_token=${tok}` },
                body: { sql: 'SELECT 1' },
            });
            assert.ok(![401, 403, 503].includes(r.status),
                `expected handler to run (not 401/403/503), got ${r.status}: ${JSON.stringify(r.body)}`);
            await new Promise(resolve => setImmediate(resolve));
            assert.ok(privilegedCalls.includes('runSQL'),
                `runSQL not invoked with enabled flag and master JWT: ${privilegedCalls.join(', ')}`);
        });
    });

    // Test 6: flag='1' + app-key only → 403, SQL helper not invoked
    await test("run-sql: ENABLE_SETUP_SQL='1' + app-key only → 403, no SQL call", async () => {
        await withFlag('1', async () => {
            resetSpy();
            const r = await req(server, 'POST', '/api/setup/run-sql', {
                headers: { 'x-app-key': TEST_APP_KEY },
                body: { sql: 'SELECT 1' },
            });
            assert.strictEqual(r.status, 403, `expected 403 got ${r.status}`);
            await new Promise(resolve => setImmediate(resolve));
            assert.strictEqual(privilegedCalls.length, 0,
                `runSQL invoked without master JWT: ${privilegedCalls.join(', ')}`);
        });
    });

    // Test 7: flag='1' + user JWT → 403, SQL helper not invoked
    await test("run-sql: ENABLE_SETUP_SQL='1' + user JWT → 403, no SQL call", async () => {
        await withFlag('1', async () => {
            resetSpy();
            const tok = makeToken('user');
            const r = await req(server, 'POST', '/api/setup/run-sql', {
                headers: { Cookie: `apex_token=${tok}` },
                body: { sql: 'SELECT 1' },
            });
            assert.strictEqual(r.status, 403, `expected 403 got ${r.status}`);
            await new Promise(resolve => setImmediate(resolve));
            assert.strictEqual(privilegedCalls.length, 0,
                `runSQL invoked with user JWT: ${privilegedCalls.join(', ')}`);
        });
    });

    // Test 8: flag='1' + expired JWT → 401 or 403, SQL helper not invoked
    await test("run-sql: ENABLE_SETUP_SQL='1' + expired JWT → 401 or 403, no SQL call", async () => {
        await withFlag('1', async () => {
            resetSpy();
            const r = await req(server, 'POST', '/api/setup/run-sql', {
                headers: { Cookie: `apex_token=${expiredToken()}` },
                body: { sql: 'SELECT 1' },
            });
            assert.ok([401, 403].includes(r.status),
                `expected 401 or 403 got ${r.status}`);
            await new Promise(resolve => setImmediate(resolve));
            assert.strictEqual(privilegedCalls.length, 0,
                `runSQL invoked with expired JWT: ${privilegedCalls.join(', ')}`);
        });
    });

    // Test 9: disabled + missing SQL body → 503 (flag gate fires before body extraction)
    await test('run-sql: disabled + missing body → 503 (flag runs before body check)', async () => {
        await withFlag(undefined, async () => {
            resetSpy();
            const tok = makeToken('master');
            const r = await req(server, 'POST', '/api/setup/run-sql', {
                headers: { Cookie: `apex_token=${tok}` },
                body: {},
            });
            assert.strictEqual(r.status, 503,
                `expected 503 (disabled), got ${r.status}: ${JSON.stringify(r.body)}`);
            await new Promise(resolve => setImmediate(resolve));
            assert.strictEqual(privilegedCalls.length, 0);
        });
    });

    // Test 10: upstream SQL error → response must not expose raw error payload or submitted SQL
    await test('run-sql: upstream error → generic message, no raw payload or SQL in response', async () => {
        const savedRunSQL = require.cache[setupPath].exports.runSQL;
        try {
            require.cache[setupPath].exports.runSQL = async () => {
                throw new Error('Supabase API error 500: {"message":"relation \\"users\\" does not exist","code":"42P01"}');
            };
            await withFlag('1', async () => {
                const tok = makeToken('master');
                const r = await req(server, 'POST', '/api/setup/run-sql', {
                    headers: { Cookie: `apex_token=${tok}` },
                    body: { sql: 'SELECT * FROM users' },
                });
                assert.strictEqual(r.status, 500, `expected 500 got ${r.status}`);
                const errStr = JSON.stringify(r.body);
                assert.ok(!errStr.includes('SELECT'),
                    `response must not echo submitted SQL: ${errStr}`);
                assert.ok(!errStr.includes('Supabase API error'),
                    `response must not expose raw upstream detail: ${errStr}`);
                assert.ok(!errStr.includes('42P01'),
                    `response must not expose DB error codes: ${errStr}`);
            });
        } finally {
            require.cache[setupPath].exports.runSQL = savedRunSQL;
        }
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
