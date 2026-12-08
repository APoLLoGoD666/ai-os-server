'use strict';
// tests/sd03b-master-authority-gap.test.js
// SD-03B: Regression tests for the master-authority gap closure.
//
// Verified boundaries:
//   POST /api/operations/migrations/run  (routes/operations.js  — SEC-TRIAGE-005)
//   21 POST endpoints in src/routes/master.js              (SEC-TRIAGE-006)
//   5  pre-existing master-session-gated routes            (regression baseline)
//
// Test cases per endpoint (matching SD-01H convention):
//   1. No credentials             → 401
//   2. APP_ACCESS_KEY only        → 403  (requireAppAccess passes, requireMasterSession blocks)
//   3. User-role JWT              → 403
//   4. APP_ACCESS_KEY + user JWT  → 403  (proves requireMasterSession checks JWT role independently)
//   5. Expired JWT                → 401 or 403
//   6. Tampered JWT               → 401 or 403
//   7. Valid master JWT           → not 401/403  (auth chain passes; downstream may 200/400/404/503)
//
// No live LLM calls, no real migrations, no real DB connections, no external requests.
// Run: node tests/sd03b-master-authority-gap.test.js

const assert = require('assert');
const http   = require('http');
const jwt    = require('jsonwebtoken');

// ── Test credentials ──────────────────────────────────────────────────────────
const TEST_SECRET  = 'test-jwt-secret-apex-sd03b';
const TEST_APP_KEY = 'test-app-key-apex-sd03b';
const MASTER_UUID  = '00000000-0000-4000-8000-000000000001';
const USER_UUID    = '00000000-0000-4000-8000-000000000002';

// Set env before any module loads.
// DATABASE_URL intentionally absent — migration runner returns 503 (not 401/403) after auth passes.
process.env.JWT_SECRET                = TEST_SECRET;
process.env.APP_ACCESS_KEY            = TEST_APP_KEY;
process.env.SUPABASE_URL              = 'https://test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
process.env.APEX_HUMAN_ID             = MASTER_UUID;

// ── DB write spy ──────────────────────────────────────────────────────────────
let dbWrites = [];
function resetWrites() { dbWrites = []; }

// ── Chainable Supabase stub ───────────────────────────────────────────────────
function chain(defaultData) {
    const d = defaultData !== undefined ? defaultData : null;
    const c = {
        then:        (res, rej) => Promise.resolve({ data: d, error: null }).then(res, rej),
        catch:       (fn)       => Promise.resolve({ data: d, error: null }).catch(fn),
        single:      ()         => Promise.resolve({ data: d, error: null }),
        maybeSingle: ()         => Promise.resolve({ data: d, error: null }),
        limit:       ()         => chain(defaultData),
        count:       null,
    };
    for (const m of [
        'in', 'eq', 'neq', 'like', 'ilike', 'order', 'not', 'or', 'filter',
        'lt', 'lte', 'gt', 'gte', 'select', 'range', 'match', 'contains',
        'containedBy', 'upsert',
    ]) {
        c[m] = () => chain(defaultData);
    }
    for (const m of ['insert', 'update', 'delete']) {
        c[m] = (..._) => {
            dbWrites.push({ op: m });
            return chain(defaultData);
        };
    }
    return c;
}

const _stubClient = {
    from: () => chain(null),
    rpc: async () => ({ data: null, error: null }),
};

// ── Inject mocks into require.cache BEFORE loading routes ─────────────────────
// All paths resolved before any route module is required.

const clientsPath = require.resolve('../lib/clients');
require.cache[clientsPath] = {
    id: clientsPath, filename: clientsPath, loaded: true,
    exports: {
        getSupabaseClient:  () => _stubClient,
        getHoldoutClient:   () => _stubClient,
        getAnthropicClient: () => ({}),
    },
};

const helpersPath = require.resolve('../lib/supabase-helpers');
require.cache[helpersPath] = {
    id: helpersPath, filename: helpersPath, loaded: true,
    exports: {
        pgGetAgentTask: async () => null,
    },
};

// Master orchestrator — stub every method to resolve immediately
const moPath = require.resolve('../agent-system/master-orchestrator');
const _moStub = new Proxy(
    {
        parseRoadmap:                ()       => ({}),
        runMasterOrchestrator:       async () => ({ result: 'stub' }),
        runFeature:                  async () => ({ result: 'stub' }),
        runFeatureWithPermission:    async () => ({ result: 'stub' }),
        autoApproveStandardPermissions: async () => ({ result: 'stub' }),
    },
    { get: (target, prop) => (prop in target ? target[prop] : async () => ({ result: 'stub' })) }
);
require.cache[moPath] = {
    id: moPath, filename: moPath, loaded: true, exports: _moStub,
};

// Capture classifier
const capturePath = require.resolve('../agent-system/capture-classifier');
require.cache[capturePath] = {
    id: capturePath, filename: capturePath, loaded: true,
    exports: { classifyCapture: async () => ({ workstream: 'test', confidence: 0.9 }) },
};

// Synthetic test harness (dynamic require in /api/admin/sre/run handler)
const synthPath = require.resolve('../lib/synthetic');
require.cache[synthPath] = {
    id: synthPath, filename: synthPath, loaded: true,
    exports: {
        run: async () => ({ passed: true }),
        EXECUTION_MODE: { SYNTHETIC: 'synthetic' },
    },
};

// ── Load routes after all mocks are in place ──────────────────────────────────
const express          = require('express');
const { kernelChain }  = require('../lib/kernel');
const operationsRouter = require('../routes/operations');
const masterRouter     = require('../src/routes/master');

const app = express();
app.use(express.json());
// kernelChain covers all /api/* — sets req.identity, resolveOwnership, checkAuthority, checkGovernance
app.use('/api', ...kernelChain);
app.use('/api', operationsRouter);
// master uses absolute paths (/api/master/*, /api/capture, /api/admin/*, /api/agent/*, /api/overview/*)
app.use(masterRouter);

// ── Token helpers ─────────────────────────────────────────────────────────────
function makeToken(role) {
    return jwt.sign(
        { sub: role === 'master' ? MASTER_UUID : USER_UUID, role, jti: `sd03b-${Date.now()}-${Math.random()}` },
        TEST_SECRET,
        { expiresIn: '1h' }
    );
}
function expiredToken() {
    return jwt.sign({ sub: MASTER_UUID, role: 'master', jti: 'sd03b-exp' }, TEST_SECRET, { expiresIn: 0 });
}
function tamperedToken() {
    return makeToken('master') + 'tampered';
}

// ── HTTP helper ───────────────────────────────────────────────────────────────
function httpReq(server, method, path, opts = {}) {
    return new Promise((resolve, reject) => {
        const body    = opts.body !== undefined && opts.body !== null
            ? JSON.stringify(opts.body) : null;
        const bodyBuf = body ? Buffer.from(body) : Buffer.alloc(0);
        const options = {
            hostname: '127.0.0.1',
            port: server.address().port,
            path,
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

// ── Endpoint tables ───────────────────────────────────────────────────────────

// Newly-guarded endpoints — the closure targets for SD-03B.
// body values pass route-level input validation so the auth gate is the first
// meaningful gate, not a 400 from a missing required field.
const NEW_ENDPOINTS = [
    // SEC-TRIAGE-005 — migration runner
    {
        name: 'migrations-run', method: 'POST', path: '/api/operations/migrations/run',
        body: { migration: '042' },
        writes: true, // writes to pg in production; stub prevents it here
    },
    // SEC-TRIAGE-006 — master orchestrator POST routes
    { name: 'office-hours',     method: 'POST', path: '/api/master/office-hours',      body: { topic: 'test' } },
    { name: 'qa-review',        method: 'POST', path: '/api/master/qa-review',         body: { featureId: 'TEST-1', files: [] } },
    { name: 'release-check',    method: 'POST', path: '/api/master/release-check',     body: { features: [] } },
    { name: 'retro',            method: 'POST', path: '/api/master/retro',             body: { period: 'week' } },
    { name: 'benchmark',        method: 'POST', path: '/api/master/benchmark',         body: { urls: ['https://example.com'] } },
    { name: 'investigate',      method: 'POST', path: '/api/master/investigate',       body: { error: 'test error' } },
    { name: 'code-review',      method: 'POST', path: '/api/master/code-review',       body: { files: ['server.js'] } },
    { name: 'eng-review',       method: 'POST', path: '/api/master/eng-review',        body: { featureId: 'TEST-1' } },
    { name: 'design-review',    method: 'POST', path: '/api/master/design-review',     body: { featureId: 'TEST-1' } },
    { name: 'design-consult',   method: 'POST', path: '/api/master/design-consult',    body: { brief: 'test brief' } },
    { name: 'design-shotgun',   method: 'POST', path: '/api/master/design-shotgun',    body: { brief: 'test brief' } },
    { name: 'document-release', method: 'POST', path: '/api/master/document-release',  body: { features: [] } },
    { name: 'canary',           method: 'POST', path: '/api/master/canary',            body: { urls: ['https://example.com'] } },
    { name: 'codex',            method: 'POST', path: '/api/master/codex',             body: { query: 'test' } },
    // quality-gate: empty body avoids dynamic requires of impeccable-validator and browser-agent
    { name: 'quality-gate',     method: 'POST', path: '/api/master/quality-gate',      body: {} },
    { name: 'autoplan',         method: 'POST', path: '/api/master/autoplan',          body: { description: 'test' } },
    { name: 'pair',             method: 'POST', path: '/api/master/pair',              body: { task: 'test task' } },
    { name: 'careful',          method: 'POST', path: '/api/master/careful',           body: { file: 'test.js', change: 'add line' } },
    { name: 'qa-run',           method: 'POST', path: '/api/master/qa-run',            body: { featureId: 'TEST-1' } },
    { name: 'capture',          method: 'POST', path: '/api/capture',                  body: { content: 'test note', type: 'note' } },
    { name: 'admin-sre-run',    method: 'POST', path: '/api/admin/sre/run',            body: {} },
];

// Pre-existing master-session-gated routes — regression baseline confirming no downgrade.
const REGRESSION_ENDPOINTS = [
    { name: 'master-ship',    method: 'POST', path: '/api/master/ship',    body: { featureId: 'TEST-1' } },
    { name: 'master-freeze',  method: 'POST', path: '/api/master/freeze',  body: {} },
    { name: 'master-run',     method: 'POST', path: '/api/master/run',     body: {} },
    { name: 'master-feature', method: 'POST', path: '/api/master/feature', body: { featureId: 'TEST-1' } },
    { name: 'master-approve', method: 'POST', path: '/api/master/approve', body: { featureId: 'TEST-1', approved: false } },
];

// ── Authority boundary test suite for an endpoint table ──────────────────────
async function runAuthChecks(server, endpoints) {
    for (const ep of endpoints) {
        const { method: M, path: P, body: B, writes } = ep;

        // 1. No credentials → 401
        await test(`${ep.name}: no credentials → 401`, async () => {
            const r = await httpReq(server, M, P, { body: B });
            assert.strictEqual(r.status, 401,
                `expected 401 got ${r.status}: ${JSON.stringify(r.body)}`);
        });

        // 2. APP_ACCESS_KEY only → 403
        // requireAppAccess passes (app key is valid), requireMasterSession blocks (no JWT).
        await test(`${ep.name}: app-key only → 403`, async () => {
            resetWrites();
            const r = await httpReq(server, M, P, {
                headers: { 'x-app-key': TEST_APP_KEY }, body: B,
            });
            assert.strictEqual(r.status, 403,
                `expected 403 got ${r.status}: ${JSON.stringify(r.body)}`);
            await tick();
            if (writes) {
                assert.strictEqual(dbWrites.filter(w => ['insert','update','delete'].includes(w.op)).length, 0,
                    'app-key-only rejection must produce no DB writes');
            }
        });

        // 3. User-role JWT → 403
        await test(`${ep.name}: user JWT → 403`, async () => {
            resetWrites();
            const tok = makeToken('user');
            const r = await httpReq(server, M, P, {
                headers: { Cookie: `apex_token=${tok}` }, body: B,
            });
            assert.strictEqual(r.status, 403,
                `expected 403 got ${r.status}: ${JSON.stringify(r.body)}`);
            await tick();
            if (writes) {
                assert.strictEqual(dbWrites.filter(w => ['insert','update','delete'].includes(w.op)).length, 0,
                    'user-JWT rejection must produce no DB writes');
            }
        });

        // 4. APP_ACCESS_KEY + user-role JWT → 403
        // Proves requireMasterSession independently verifies the JWT role regardless of the app key.
        await test(`${ep.name}: app-key + user JWT → 403`, async () => {
            resetWrites();
            const tok = makeToken('user');
            const r = await httpReq(server, M, P, {
                headers: { 'x-app-key': TEST_APP_KEY, Cookie: `apex_token=${tok}` },
                body: B,
            });
            assert.strictEqual(r.status, 403,
                `expected 403 got ${r.status}: ${JSON.stringify(r.body)}`);
            await tick();
            if (writes) {
                assert.strictEqual(dbWrites.filter(w => ['insert','update','delete'].includes(w.op)).length, 0,
                    'app-key+user-JWT rejection must produce no DB writes');
            }
        });

        // 5. Expired master JWT → 401 or 403
        await test(`${ep.name}: expired JWT → 401 or 403`, async () => {
            const r = await httpReq(server, M, P, {
                headers: { Cookie: `apex_token=${expiredToken()}` }, body: B,
            });
            assert.ok([401, 403].includes(r.status),
                `expected 401 or 403 got ${r.status}: ${JSON.stringify(r.body)}`);
        });

        // 6. Tampered JWT → 401 or 403
        await test(`${ep.name}: tampered JWT → 401 or 403`, async () => {
            const r = await httpReq(server, M, P, {
                headers: { Cookie: `apex_token=${tamperedToken()}` }, body: B,
            });
            assert.ok([401, 403].includes(r.status),
                `expected 401 or 403 got ${r.status}: ${JSON.stringify(r.body)}`);
        });

        // 7. Valid master JWT → auth chain passes (not 401/403)
        // Downstream may return 200, 400 (missing field), 404 (not found), 500 (stubbed dependency),
        // or 503 (DATABASE_URL absent for migrations/run). Any of these proves the auth gate passed.
        await test(`${ep.name}: master JWT → passes auth (not 401/403)`, async () => {
            const tok = makeToken('master');
            const r = await httpReq(server, M, P, {
                headers: { Cookie: `apex_token=${tok}` }, body: B,
            });
            assert.ok(
                ![401, 403].includes(r.status),
                `expected auth to pass (not 401/403), got ${r.status}: ${JSON.stringify(r.body)}`
            );
        });
    }
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function runTests() {
    const server = await new Promise(resolve => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    process.stdout.write('\n── SD-03B: Master-Authority Gap Closure Tests ──\n');
    process.stdout.write('── SEC-TRIAGE-005 (migration runner) + SEC-TRIAGE-006 (master routes) ──\n\n');

    process.stdout.write('Part 1 — Newly-guarded endpoints (22 endpoints × 7 cases = 154 tests)\n\n');
    await runAuthChecks(server, NEW_ENDPOINTS);

    process.stdout.write('\nPart 2 — Pre-existing master guards — regression baseline (5 × 7 = 35 tests)\n\n');
    await runAuthChecks(server, REGRESSION_ENDPOINTS);

    await new Promise(resolve => server.close(resolve));

    const total = passed + failed;
    process.stdout.write(`\n── Results: ${passed}/${total} passed, ${failed} failed ──\n`);

    if (failures.length) {
        process.stdout.write('\nFailures:\n');
        for (const f of failures) {
            process.stdout.write(`  FAIL  ${f.name}\n        ${f.error}\n`);
        }
    }

    process.exit(failed ? 1 : 0);
}

runTests().catch(e => { console.error(e); process.exit(1); });
