'use strict';
// tests/g2-authority-boundary.test.js
// SD-01D G-2: Verify requireMasterSession guards on two additional handlers:
//   POST /api/governance/run-cycle
//   POST /run-schedules-now
// Cron compatibility: verify /cron/run-schedules remains separately authenticated.
// No Anthropic API calls, no real governance cycles, no agent execution.
// Run: node tests/g2-authority-boundary.test.js

const assert = require('assert');
const http   = require('http');
const jwt    = require('jsonwebtoken');

// ── Test credentials ─────────────────────────────────────────────────────────
const TEST_SECRET      = 'test-jwt-secret-apex-sd01d-g2';
const TEST_APP_KEY     = 'test-app-key-apex-sd01d';
const TEST_CRON_SECRET = 'test-cron-secret-apex-sd01d';
const MASTER_UUID      = '00000000-0000-4000-8000-000000000001';
const USER_UUID        = '00000000-0000-4000-8000-000000000002';

process.env.JWT_SECRET                = TEST_SECRET;
process.env.APP_ACCESS_KEY            = TEST_APP_KEY;
process.env.CRON_SECRET               = TEST_CRON_SECRET;
process.env.SUPABASE_URL              = 'https://test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
// DATABASE_URL absent — governance handler returns 503 before any DB op

// ── Privileged-call spy ───────────────────────────────────────────────────────
let civRunCalls  = [];
let schedRunCalls = [];
function resetSpies() { civRunCalls = []; schedRunCalls = []; }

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

// ── Inject mocks before any route modules load ────────────────────────────────
const clientsPath   = require.resolve('../lib/clients');
const helpersPath   = require.resolve('../lib/supabase-helpers');
const civRtPath     = require.resolve('../lib/intelligence/civilization-runtime');
const taskCyclePath = require.resolve('../lib/agent-task-cycle');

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
        pgGetAgentTask:       async () => null,
        pgListApprovals:      async () => [],
        pgSaveGmailToken:     async () => {},
        pgListAgentSchedules: async () => [],
    },
};
require.cache[civRtPath] = {
    id: civRtPath, filename: civRtPath, loaded: true,
    exports: {
        runOnce: async () => {
            civRunCalls.push('runOnce');
            return { health_score: 100, phases: [] };
        },
    },
};
require.cache[taskCyclePath] = {
    id: taskCyclePath, filename: taskCyclePath, loaded: true,
    exports: {
        runDueSchedules: async () => {
            schedRunCalls.push('runDueSchedules');
            return { results: [], dueSchedules: [] };
        },
        formatScheduleRunSummary: (r) => `${r.id}: ok`,
        // Provide other named exports that agent-schedules.js might not use
        // but that other cached modules might reference
        runSingleScheduleOnce: async () => ({}),
        notifyTaskStatus:      async () => {},
        buildTaskActionSummary: () => '',
        runAgentPlanningCycle: async () => ({}),
    },
};

// ── Load routes after mocks ───────────────────────────────────────────────────
const express        = require('express');
const { kernelChain} = require('../lib/kernel');
const govRouter      = require('../src/routes/governance-inline');
const schedRouter    = require('../src/routes/agent-schedules');

const app = express();
app.use(express.json());
app.use('/api', ...kernelChain);
app.use(govRouter);
app.use(schedRouter);

// ── Token helpers ─────────────────────────────────────────────────────────────
function makeToken(role) {
    return jwt.sign(
        { sub: role === 'master' ? MASTER_UUID : USER_UUID, role, jti: `g2-${Date.now()}-${Math.random()}` },
        TEST_SECRET,
        { expiresIn: '1h' }
    );
}
function expiredToken() {
    return jwt.sign({ sub: MASTER_UUID, role: 'master', jti: 'g2-exp' }, TEST_SECRET, { expiresIn: 0 });
}
function tamperedToken() {
    return makeToken('master') + 'tampered';
}

// ── HTTP helper ───────────────────────────────────────────────────────────────
function httpReq(server, method, urlPath, opts = {}) {
    return new Promise((resolve, reject) => {
        const body = opts.body ? JSON.stringify(opts.body) : null;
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

// ── Endpoint table ────────────────────────────────────────────────────────────
// spy: which call to assert absent for rejected requests
const ENDPOINTS = [
    { path: '/api/governance/run-cycle', body: {}, name: 'gov-run-cycle',      spy: 'civRunCalls'   },
    { path: '/run-schedules-now',        body: {}, name: 'run-schedules-now',  spy: 'schedRunCalls' },
];

function spyCalls(name) {
    return name === 'civRunCalls' ? civRunCalls : schedRunCalls;
}

async function runTests() {
    const server = await new Promise(resolve => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    process.stdout.write('\n── SD-01D G-2: Two-Handler Authority Boundary Tests ──\n\n');

    for (const ep of ENDPOINTS) {

        // ── app-key only → 403, no privileged call ──
        await test(`${ep.name}: app-key only → 403 (no privileged call)`, async () => {
            resetSpies();
            const r = await httpReq(server, 'POST', ep.path, {
                headers: { 'x-app-key': TEST_APP_KEY },
                body: ep.body,
            });
            assert.strictEqual(r.status, 403,
                `expected 403 got ${r.status}: ${JSON.stringify(r.body)}`);
            await new Promise(resolve => setImmediate(resolve));
            assert.strictEqual(spyCalls(ep.spy).length, 0,
                `privileged call '${ep.spy}' fired on app-key-only rejection`);
        });

        // ── no credentials → 401, no privileged call ──
        await test(`${ep.name}: no credentials → 401 (no privileged call)`, async () => {
            resetSpies();
            const r = await httpReq(server, 'POST', ep.path, { body: ep.body });
            assert.strictEqual(r.status, 401, `expected 401 got ${r.status}`);
            await new Promise(resolve => setImmediate(resolve));
            assert.strictEqual(spyCalls(ep.spy).length, 0,
                `privileged call '${ep.spy}' fired on no-credentials rejection`);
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

        // ── expired JWT → 401 or 403, no privileged call ──
        await test(`${ep.name}: expired JWT → 401 or 403 (no privileged call)`, async () => {
            resetSpies();
            const r = await httpReq(server, 'POST', ep.path, {
                headers: { Cookie: `apex_token=${expiredToken()}` },
                body: ep.body,
            });
            assert.ok([401, 403].includes(r.status),
                `expected 401 or 403 got ${r.status}`);
            await new Promise(resolve => setImmediate(resolve));
            assert.strictEqual(spyCalls(ep.spy).length, 0,
                `privileged call '${ep.spy}' fired on expired token`);
        });

        // ── user JWT → 403, no privileged call ──
        await test(`${ep.name}: user JWT → 403 (no privileged call)`, async () => {
            resetSpies();
            const tok = makeToken('user');
            const r = await httpReq(server, 'POST', ep.path, {
                headers: { Cookie: `apex_token=${tok}` },
                body: ep.body,
            });
            assert.strictEqual(r.status, 403, `expected 403 got ${r.status}`);
            await new Promise(resolve => setImmediate(resolve));
            assert.strictEqual(spyCalls(ep.spy).length, 0,
                `privileged call '${ep.spy}' fired on user-JWT rejection`);
        });

        // ── app-key + user JWT → 403, no privileged call ──
        await test(`${ep.name}: app-key + user JWT → 403 (no privileged call)`, async () => {
            resetSpies();
            const tok = makeToken('user');
            const r = await httpReq(server, 'POST', ep.path, {
                headers: { 'x-app-key': TEST_APP_KEY, Cookie: `apex_token=${tok}` },
                body: ep.body,
            });
            assert.strictEqual(r.status, 403, `expected 403 got ${r.status}`);
            await new Promise(resolve => setImmediate(resolve));
            assert.strictEqual(spyCalls(ep.spy).length, 0,
                `privileged call '${ep.spy}' fired on app-key+user-JWT rejection`);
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

    process.stdout.write('\n── Cron Compatibility Tests ──\n\n');

    // ── APP_ACCESS_KEY must NOT substitute for CRON_SECRET ──
    await test('cron/run-schedules: APP_ACCESS_KEY alone → 401 (not substituted for cron secret)', async () => {
        resetSpies();
        const r = await httpReq(server, 'POST', '/cron/run-schedules', {
            headers: { 'x-app-key': TEST_APP_KEY },
            body: {},
        });
        assert.strictEqual(r.status, 401,
            `APP_ACCESS_KEY must not grant cron access; got ${r.status}`);
        await new Promise(resolve => setImmediate(resolve));
        assert.strictEqual(schedRunCalls.length, 0,
            'runDueSchedules called on app-key-only cron request');
    });

    // ── Master JWT alone must NOT satisfy cron auth ──
    await test('cron/run-schedules: master JWT alone → 401 (JWT not a cron credential)', async () => {
        resetSpies();
        const tok = makeToken('master');
        const r = await httpReq(server, 'POST', '/cron/run-schedules', {
            headers: { Cookie: `apex_token=${tok}` },
            body: {},
        });
        assert.strictEqual(r.status, 401,
            `master JWT must not grant cron access; got ${r.status}`);
        await new Promise(resolve => setImmediate(resolve));
        assert.strictEqual(schedRunCalls.length, 0,
            'runDueSchedules called on master-JWT-only cron request');
    });

    // ── No credentials → cron 401 ──
    await test('cron/run-schedules: no credentials → 401', async () => {
        const r = await httpReq(server, 'POST', '/cron/run-schedules', { body: {} });
        assert.strictEqual(r.status, 401, `expected 401 got ${r.status}`);
    });

    // ── Valid CRON_SECRET → authorised (runDueSchedules executes) ──
    await test('cron/run-schedules: valid CRON_SECRET → authorised and runDueSchedules called', async () => {
        resetSpies();
        const r = await httpReq(server, 'POST', '/cron/run-schedules', {
            headers: { 'x-cron-secret': TEST_CRON_SECRET },
            body: {},
        });
        assert.ok(![401, 403].includes(r.status),
            `expected authorised response got ${r.status}: ${JSON.stringify(r.body)}`);
        await new Promise(resolve => setImmediate(resolve));
        assert.strictEqual(schedRunCalls.length, 1,
            `expected exactly 1 runDueSchedules call, got ${schedRunCalls.length}`);
    });

    // ── CRON_SECRET must NOT authorise /run-schedules-now (separate path) ──
    await test('run-schedules-now: CRON_SECRET alone → 401 (not a JWT credential)', async () => {
        const r = await httpReq(server, 'POST', '/run-schedules-now', {
            headers: { 'x-cron-secret': TEST_CRON_SECRET },
            body: {},
        });
        // CRON_SECRET passes requireCronAccess but /run-schedules-now uses requireAppAccess
        // which requires x-app-key or valid JWT cookie — cron secret is neither.
        assert.strictEqual(r.status, 401,
            `cron secret must not grant access to /run-schedules-now; got ${r.status}`);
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
