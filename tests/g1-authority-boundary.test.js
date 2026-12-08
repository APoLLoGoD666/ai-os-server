'use strict';
// tests/g1-authority-boundary.test.js
// SD-01C G-1: Verify requireMasterSession guards on eight additional privileged handlers.
// No Anthropic API calls, no real DB queries, no production operations.
// Run: node tests/g1-authority-boundary.test.js

const assert = require('assert');
const http   = require('http');
const fs     = require('fs');
const jwt    = require('jsonwebtoken');

// ── Test credentials ─────────────────────────────────────────────────────────
const TEST_SECRET  = 'test-jwt-secret-apex-sd01c-g1';
const TEST_APP_KEY = 'test-app-key-apex-sd01c';
const MASTER_UUID  = '00000000-0000-4000-8000-000000000001';
const USER_UUID    = '00000000-0000-4000-8000-000000000002';

process.env.JWT_SECRET                = TEST_SECRET;
process.env.APP_ACCESS_KEY            = TEST_APP_KEY;
process.env.SUPABASE_URL              = 'https://test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
// DATABASE_URL deliberately absent — governance handlers must return 503 (not execute DDL)

// ── Layout-write spy ──────────────────────────────────────────────────────────
let layoutWriteCalls = [];
const origWriteFileSync = fs.writeFileSync;
fs.writeFileSync = function (filePath, data, enc) {
    if (String(filePath).endsWith('layout.json')) {
        layoutWriteCalls.push(String(filePath));
        return;
    }
    return origWriteFileSync.call(fs, filePath, data, enc);
};
function resetWriteSpy() { layoutWriteCalls = []; }

// ── pg-query spy ─────────────────────────────────────────────────────────────
let pgQueryCalls = [];
function resetQuerySpy() { pgQueryCalls = []; }

// ── Chainable Supabase stub ───────────────────────────────────────────────────
function chain() {
    const c = {
        then:   (res, rej) => Promise.resolve({ data: [], error: null }).then(res, rej),
        catch:  (fn)       => Promise.resolve({ data: [], error: null }).catch(fn),
        single: ()         => Promise.resolve({ data: null, error: null }),
        limit:  ()         => Promise.resolve({ data: [], error: null }),
    };
    for (const m of ['in', 'eq', 'neq', 'like', 'ilike', 'order', 'not', 'or',
                      'filter', 'lt', 'lte', 'gt', 'gte', 'match', 'contains',
                      'containedBy', 'select', 'range']) {
        c[m] = () => c;
    }
    return c;
}
const _stubClient = {
    from: () => ({
        insert: async () => ({ data: null, error: null }),
        select: ()       => chain(),
        update: ()       => chain(),
        delete: ()       => chain(),
    }),
};

// ── Mock master-orchestrator ──────────────────────────────────────────────────
const masterMock = {
    runMasterOrchestrator:          async () => {},
    runFeature:                     async () => {},
    parseRoadmap:                   () => ({ 'ws-test': { pending: [{ id: 'FEAT-T01' }], completed: [] } }),
    runFeatureWithPermission:       async () => {},
    autoApproveStandardPermissions: async () => {},
    ship:                           async () => ({ deployed: false }),
    freeze:                         async () => ({ frozen: true }),
    officeHours:                    async () => ({}),
    qaLead:                         async () => ({}),
    releaseCheck:                   async () => ({}),
    retro:                          async () => ({}),
    benchmark:                      async () => ({}),
    investigate:                    async () => ({}),
    codeReview:                     async () => ({}),
    planEngReview:                  async () => ({}),
    planDesignReview:               async () => ({}),
    designConsultation:             async () => ({}),
    designShotgun:                  async () => ({}),
    documentRelease:                async () => ({}),
    canary:                         async () => ({}),
    codex:                          async () => ({}),
    autoplan:                       async () => ({}),
    pairAgent:                      async () => ({}),
    careful:                        async () => ({}),
    qaRun:                          async () => ({}),
};

// ── Inject mocks before any route modules load ────────────────────────────────
const clientsPath   = require.resolve('../lib/clients');
const helpersPath   = require.resolve('../lib/supabase-helpers');
const masterOrcPath = require.resolve('../agent-system/master-orchestrator');
const captureClPath = require.resolve('../agent-system/capture-classifier');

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
require.cache[masterOrcPath] = {
    id: masterOrcPath, filename: masterOrcPath, loaded: true,
    exports: masterMock,
};
require.cache[captureClPath] = {
    id: captureClPath, filename: captureClPath, loaded: true,
    exports: { classifyCapture: async () => ({ workstream: 'test', confidence: 0.9 }) },
};

// Mock pg so accepted governance requests don't attempt real DB connections.
// In practice, DATABASE_URL is absent and handlers return 503 before constructing Pool,
// but the mock ensures no accidental connection if DATABASE_URL is ever set in test env.
try {
    const pgPath = require.resolve('pg');
    require.cache[pgPath] = {
        id: pgPath, filename: pgPath, loaded: true,
        exports: {
            Pool: class MockPool {
                constructor() {}
                async query(sql) { pgQueryCalls.push(sql); return []; }
                async end() {}
            },
        },
    };
} catch (_) {}

// ── Load routes after mocks ───────────────────────────────────────────────────
const express        = require('express');
const { kernelChain} = require('../lib/kernel');
const govRouter      = require('../src/routes/governance-inline');
const masterRouter   = require('../src/routes/master');
const layoutRouter   = require('../src/routes/layout');

const app = express();
app.use(express.json());
app.use('/api', ...kernelChain);
app.use(govRouter);
app.use(masterRouter);
app.use(layoutRouter);

// ── Token helpers ─────────────────────────────────────────────────────────────
function makeToken(role) {
    return jwt.sign(
        { sub: role === 'master' ? MASTER_UUID : USER_UUID, role, jti: `g1-${Date.now()}-${Math.random()}` },
        TEST_SECRET,
        { expiresIn: '1h' }
    );
}
function expiredToken() {
    return jwt.sign({ sub: MASTER_UUID, role: 'master', jti: 'g1-exp' }, TEST_SECRET, { expiresIn: 0 });
}
function tamperedToken() {
    return makeToken('master') + 'tampered';
}

// ── HTTP helper ───────────────────────────────────────────────────────────────
function httpReq(server, method, urlPath, opts = {}) {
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

// ── Endpoint table ────────────────────────────────────────────────────────────
// isLayout: true flags routes without /api/ prefix (no kernelChain coverage)
const ENDPOINTS = [
    { path: '/api/governance/apply-migration-005', body: {},                                         name: 'gov-migration-005' },
    { path: '/api/governance/apply-migration-063', body: {},                                         name: 'gov-migration-063' },
    { path: '/api/master/ship',                    body: { featureId: 'FEAT-T01' },                  name: 'master-ship'       },
    { path: '/api/master/freeze',                  body: { branch: 'main' },                         name: 'master-freeze'     },
    { path: '/api/master/run',                     body: {},                                         name: 'master-run'        },
    { path: '/api/master/feature',                 body: { featureId: 'FEAT-T01' },                  name: 'master-feature'    },
    { path: '/api/master/approve',                 body: { featureId: 'FEAT-T01', approved: true },  name: 'master-approve'    },
    { path: '/save-layout',                        body: { html: '<b>test</b>', css: 'body{}' },      name: 'save-layout', isLayout: true },
];

async function runTests() {
    const server = await new Promise(resolve => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    process.stdout.write('\n── SD-01C G-1: Eight-Handler Authority Boundary Tests ──\n\n');

    for (const ep of ENDPOINTS) {

        // ── app-key only → 403 ──
        await test(`${ep.name}: app-key only → 403`, async () => {
            resetWriteSpy();
            const r = await httpReq(server, 'POST', ep.path, {
                headers: { 'x-app-key': TEST_APP_KEY },
                body: ep.body,
            });
            assert.strictEqual(r.status, 403,
                `expected 403 got ${r.status}: ${JSON.stringify(r.body)}`);
            await new Promise(resolve => setImmediate(resolve));
            if (ep.isLayout) {
                assert.strictEqual(layoutWriteCalls.length, 0,
                    'fs.writeFileSync called on app-key-only rejection');
            }
        });

        // ── no credentials → 401 ──
        await test(`${ep.name}: no credentials → 401`, async () => {
            const r = await httpReq(server, 'POST', ep.path, { body: ep.body });
            assert.strictEqual(r.status, 401, `expected 401 got ${r.status}`);
        });

        // ── tampered JWT → 401 or 403 ──
        await test(`${ep.name}: tampered JWT → 401 or 403`, async () => {
            const r = await httpReq(server, 'POST', ep.path, {
                headers: { Cookie: `apex_token=${tamperedToken()}` },
                body: ep.body,
            });
            assert.ok([401, 403].includes(r.status),
                `expected 401 or 403 got ${r.status}`);
        });

        // ── expired JWT → 401 or 403 (no side effect) ──
        await test(`${ep.name}: expired JWT → 401 or 403`, async () => {
            resetWriteSpy();
            const r = await httpReq(server, 'POST', ep.path, {
                headers: { Cookie: `apex_token=${expiredToken()}` },
                body: ep.body,
            });
            assert.ok([401, 403].includes(r.status),
                `expected 401 or 403 got ${r.status}`);
            await new Promise(resolve => setImmediate(resolve));
            if (ep.isLayout) {
                assert.strictEqual(layoutWriteCalls.length, 0,
                    'fs.writeFileSync called on expired token rejection');
            }
        });

        // ── user JWT → 403 ──
        await test(`${ep.name}: user JWT → 403`, async () => {
            resetWriteSpy();
            const tok = makeToken('user');
            const r = await httpReq(server, 'POST', ep.path, {
                headers: { Cookie: `apex_token=${tok}` },
                body: ep.body,
            });
            assert.strictEqual(r.status, 403, `expected 403 got ${r.status}`);
            await new Promise(resolve => setImmediate(resolve));
            if (ep.isLayout) {
                assert.strictEqual(layoutWriteCalls.length, 0,
                    'fs.writeFileSync called on user-JWT rejection');
            }
        });

        // ── app-key + user JWT → 403 ──
        await test(`${ep.name}: app-key + user JWT → 403`, async () => {
            resetWriteSpy();
            const tok = makeToken('user');
            const r = await httpReq(server, 'POST', ep.path, {
                headers: { 'x-app-key': TEST_APP_KEY, Cookie: `apex_token=${tok}` },
                body: ep.body,
            });
            assert.strictEqual(r.status, 403, `expected 403 got ${r.status}`);
            await new Promise(resolve => setImmediate(resolve));
            if (ep.isLayout) {
                assert.strictEqual(layoutWriteCalls.length, 0,
                    'fs.writeFileSync called on app-key+user-JWT rejection');
            }
        });

        // ── master JWT only → authorised (not 401/403) ──
        await test(`${ep.name}: master JWT only → authorised`, async () => {
            const tok = makeToken('master');
            const r = await httpReq(server, 'POST', ep.path, {
                headers: { Cookie: `apex_token=${tok}` },
                body: ep.body,
            });
            assert.ok(![401, 403].includes(r.status),
                `expected authorised response got ${r.status}: ${JSON.stringify(r.body)}`);
        });

        // ── master JWT + app-key → authorised (not 401/403) ──
        await test(`${ep.name}: master JWT + app-key → authorised`, async () => {
            const tok = makeToken('master');
            const r = await httpReq(server, 'POST', ep.path, {
                headers: { Cookie: `apex_token=${tok}`, 'x-app-key': TEST_APP_KEY },
                body: ep.body,
            });
            assert.ok(![401, 403].includes(r.status),
                `expected authorised response got ${r.status}: ${JSON.stringify(r.body)}`);
        });
    }

    // ── SD-01D G-2: run-cycle now requires master session ──
    await test('gov-run-cycle: app-key only → 403 (G-2 closed)', async () => {
        const r = await httpReq(server, 'POST', '/api/governance/run-cycle', {
            headers: { 'x-app-key': TEST_APP_KEY },
            body: {},
        });
        assert.strictEqual(r.status, 403,
            `expected 403 after G-2 patch, got ${r.status}`);
    });

    // ── Compatibility: load-layout remains app-key accessible (GET, not privileged write) ──
    await test('load-layout: app-key only → accessible (GET, not master-guarded)', async () => {
        const r = await httpReq(server, 'GET', '/load-layout', {
            headers: { 'x-app-key': TEST_APP_KEY },
        });
        assert.notStrictEqual(r.status, 403,
            'load-layout unexpectedly blocked by master guard');
    });

    server.close();
    fs.writeFileSync = origWriteFileSync;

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
