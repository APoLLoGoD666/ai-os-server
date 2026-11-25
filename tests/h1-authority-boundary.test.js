'use strict';
// tests/h1-authority-boundary.test.js
// SD-01E H-1: Verify requireMasterSession guards on five additional handlers:
//   POST /api/ruflo/task
//   POST /api/browser/eval
//   POST /api/browser/cookies
//   POST /api/browser/fill-form
//   POST /api/browser/batch-form
// No real browser execution, subprocess spawning, or production service calls.
// Run: node tests/h1-authority-boundary.test.js

const assert = require('assert');
const http   = require('http');
const jwt    = require('jsonwebtoken');

// ── Test credentials ─────────────────────────────────────────────────────────
const TEST_SECRET  = 'test-jwt-secret-apex-sd01e-h1';
const TEST_APP_KEY = 'test-app-key-apex-sd01e';
const MASTER_UUID  = '00000000-0000-4000-8000-000000000001';
const USER_UUID    = '00000000-0000-4000-8000-000000000002';

process.env.JWT_SECRET                = TEST_SECRET;
process.env.APP_ACCESS_KEY            = TEST_APP_KEY;
process.env.SUPABASE_URL              = 'https://test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';

// ── Privileged-call spies ─────────────────────────────────────────────────────
let spawnCalls  = [];
let evalCalls   = [];
let cookieCalls = [];
let fillCalls   = [];
let batchCalls  = [];
function resetSpies() { spawnCalls = []; evalCalls = []; cookieCalls = []; fillCalls = []; batchCalls = []; }

// ── child_process spy ─────────────────────────────────────────────────────────
// ruflo.js calls require('child_process') dynamically inside its handler body.
// Mutating the cached exports object means every subsequent require('child_process')
// in this process gets the spy.
require('child_process').spawnSync = function spySpawnSync(cmd, args) {
    spawnCalls.push({ cmd, args });
    return { status: 0, stdout: 'task-mock-h1-001', stderr: '', error: null, signal: null };
};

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

// ── Browser-agent stub ────────────────────────────────────────────────────────
const browserAgentStub = {
    evalInPage:         async (url, script, opts) => { evalCalls.push({ url, script, opts });  return { success: true, result: null }; },
    manageCookies:      async (url, action)        => { cookieCalls.push({ url, action });       return { success: true, cookies: [] }; },
    fillForm:           async (url)                => { fillCalls.push({ url });                 return { success: true }; },
    batchFillForm:      async (subs)               => { batchCalls.push(subs.length);            return { succeeded: 0, total: 0 }; },
    // Non-target methods — stubbed so other routes do not launch a real browser
    ariaSnapshot:        async () => ({ success: true }),
    recordHar:           async () => ({ success: true }),
    pressKey:            async () => ({ success: true }),
    fillSlow:            async () => ({ success: true }),
    selectOption:        async () => ({ success: true }),
    dragDrop:            async () => ({ success: true }),
    consoleMonitor:      async () => ({ success: true }),
    webVitals:           async () => ({ success: true }),
    annotatedSnapshot:   async () => ({ success: true }),
    mockRoute:           async () => ({ success: true }),
    recordTrace:         async () => ({ success: true }),
    recordVideo:         async () => ({ success: true }),
    research:            async () => ({ success: true, summary: 'mock' }),
    clickAndExtract:     async () => ({ success: true }),
    researchParallel:    async () => ({ success: true, summary: 'mock' }),
    researchEntity:      async () => ({ success: true, summary: 'mock' }),
    generatePDF:         async () => ({ success: true, path: '/dev/null' }),
    auditAccessibility:  async () => ({ success: true }),
    monitorPage:         async () => ({ success: true }),
    discoverAPI:         async () => ({ success: true }),
    screenshot:          async () => ({ success: true, path: '/dev/null' }),
};

// ── Inject mocks before any route modules load ────────────────────────────────
const clientsPath      = require.resolve('../lib/clients');
const helpersPath      = require.resolve('../lib/supabase-helpers');
const browserAgentPath = require.resolve('../agent-system/browser-agent');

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
require.cache[browserAgentPath] = {
    id: browserAgentPath, filename: browserAgentPath, loaded: true,
    exports: browserAgentStub,
};

// ── Load routes after mocks ───────────────────────────────────────────────────
const express         = require('express');
const { kernelChain } = require('../lib/kernel');
const rufloRouter     = require('../src/routes/ruflo');
const browserRouter   = require('../src/routes/browser');

const app = express();
app.use(express.json());
app.use('/api', ...kernelChain);
app.use(rufloRouter);
app.use(browserRouter);

// ── Token helpers ─────────────────────────────────────────────────────────────
function makeToken(role) {
    return jwt.sign(
        { sub: role === 'master' ? MASTER_UUID : USER_UUID, role, jti: `h1-${Date.now()}-${Math.random()}` },
        TEST_SECRET,
        { expiresIn: '1h' }
    );
}
function expiredToken() {
    return jwt.sign({ sub: MASTER_UUID, role: 'master', jti: 'h1-exp' }, TEST_SECRET, { expiresIn: 0 });
}
function tamperedToken() {
    return makeToken('master') + 'tampered';
}

// ── HTTP helper ───────────────────────────────────────────────────────────────
function httpReq(server, method, urlPath, opts = {}) {
    return new Promise((resolve, reject) => {
        const body    = opts.body ? JSON.stringify(opts.body) : null;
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

// ── Event-loop helpers ────────────────────────────────────────────────────────
const tick  = () => new Promise(r => setImmediate(r));
const wait  = (ms) => new Promise(r => setTimeout(r, ms));

// ── Endpoint table ────────────────────────────────────────────────────────────
// deferred:true → privileged operation runs inside setImmediate, needs extra wait
const ENDPOINTS = [
    {
        path: '/api/ruflo/task',
        body: { agent: 'test-agent', task: 'test task for h1 boundary' },
        name: 'ruflo-task',
        spy: () => spawnCalls, spyName: 'spawnCalls',
        deferred: false,
    },
    {
        path: '/api/browser/eval',
        body: { url: 'https://example.com', script: 'document.title' },
        name: 'browser-eval',
        spy: () => evalCalls, spyName: 'evalCalls',
        deferred: false,
    },
    {
        path: '/api/browser/cookies',
        body: { url: 'https://example.com', action: 'get' },
        name: 'browser-cookies',
        spy: () => cookieCalls, spyName: 'cookieCalls',
        deferred: false,
    },
    {
        path: '/api/browser/fill-form',
        body: { url: 'https://example.com', fields: { name: 'test' } },
        name: 'browser-fill-form',
        spy: () => fillCalls, spyName: 'fillCalls',
        deferred: false,
    },
    {
        path: '/api/browser/batch-form',
        body: { submissions: [{ url: 'https://example.com', fields: { name: 'test' } }] },
        name: 'browser-batch-form',
        spy: () => batchCalls, spyName: 'batchCalls',
        deferred: true,
    },
];

async function runTests() {
    const server = await new Promise(resolve => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    process.stdout.write('\n── SD-01E H-1: Five-Handler Authority Boundary Tests ──\n\n');

    for (const ep of ENDPOINTS) {

        // 1. No credentials → 401 (requireAppAccess rejects)
        await test(`${ep.name}: no credentials → 401`, async () => {
            resetSpies();
            const r = await httpReq(server, 'POST', ep.path, { body: ep.body });
            assert.strictEqual(r.status, 401, `expected 401 got ${r.status}`);
            await tick();
            assert.strictEqual(ep.spy().length, 0, `${ep.spyName} fired on no-credentials rejection`);
        });

        // 2. Valid app key alone → 403 (passes requireAppAccess, blocked by requireMasterSession)
        await test(`${ep.name}: app-key only → 403 (no privileged call)`, async () => {
            resetSpies();
            const r = await httpReq(server, 'POST', ep.path, {
                headers: { 'x-app-key': TEST_APP_KEY },
                body: ep.body,
            });
            assert.strictEqual(r.status, 403,
                `expected 403 got ${r.status}: ${JSON.stringify(r.body)}`);
            await tick();
            assert.strictEqual(ep.spy().length, 0, `${ep.spyName} fired on app-key-only rejection`);
        });

        // 3. Malformed JWT (no app key) → 401 (requireAppAccess rejects bad token)
        await test(`${ep.name}: malformed JWT → 401`, async () => {
            resetSpies();
            const r = await httpReq(server, 'POST', ep.path, {
                headers: { Cookie: 'apex_token=not-a-valid-jwt' },
                body: ep.body,
            });
            assert.strictEqual(r.status, 401, `expected 401 got ${r.status}`);
            await tick();
            assert.strictEqual(ep.spy().length, 0, `${ep.spyName} fired on malformed-JWT rejection`);
        });

        // 4. Tampered JWT → 401 or 403 (signature verification fails)
        await test(`${ep.name}: tampered JWT → 401 or 403 (no privileged call)`, async () => {
            resetSpies();
            const r = await httpReq(server, 'POST', ep.path, {
                headers: { Cookie: `apex_token=${tamperedToken()}` },
                body: ep.body,
            });
            assert.ok([401, 403].includes(r.status),
                `expected 401 or 403 got ${r.status}`);
            await tick();
            assert.strictEqual(ep.spy().length, 0, `${ep.spyName} fired on tampered-JWT rejection`);
        });

        // 5. Expired JWT → 401 or 403 (no privileged call)
        await test(`${ep.name}: expired JWT → 401 or 403 (no privileged call)`, async () => {
            resetSpies();
            const r = await httpReq(server, 'POST', ep.path, {
                headers: { Cookie: `apex_token=${expiredToken()}` },
                body: ep.body,
            });
            assert.ok([401, 403].includes(r.status),
                `expected 401 or 403 got ${r.status}`);
            await tick();
            assert.strictEqual(ep.spy().length, 0, `${ep.spyName} fired on expired-JWT rejection`);
        });

        // 6. Valid non-master (user) JWT → 403 (requireMasterSession rejects non-master role)
        await test(`${ep.name}: user JWT → 403 (no privileged call)`, async () => {
            resetSpies();
            const tok = makeToken('user');
            const r = await httpReq(server, 'POST', ep.path, {
                headers: { Cookie: `apex_token=${tok}` },
                body: ep.body,
            });
            assert.strictEqual(r.status, 403, `expected 403 got ${r.status}`);
            await tick();
            assert.strictEqual(ep.spy().length, 0, `${ep.spyName} fired on user-JWT rejection`);
        });

        // 7. Valid master JWT → authorized; privileged operation executes exactly once
        await test(`${ep.name}: master JWT → authorized (privileged call fires)`, async () => {
            resetSpies();
            const tok = makeToken('master');
            const r = await httpReq(server, 'POST', ep.path, {
                headers: { Cookie: `apex_token=${tok}` },
                body: ep.body,
            });
            assert.ok(![401, 403].includes(r.status),
                `expected authorized response got ${r.status}: ${JSON.stringify(r.body)}`);
            // deferred handlers (batch-form) register a setImmediate; use a short wait
            if (ep.deferred) { await wait(50); } else { await tick(); await tick(); }
            assert.strictEqual(ep.spy().length, 1,
                `expected 1 ${ep.spyName} call on master-JWT, got ${ep.spy().length}`);
        });

        // 8. Middleware ordering: app-key + user JWT → 403 (not 401)
        // Proves requireAppAccess passes first, then requireMasterSession independently blocks
        await test(`${ep.name}: app-key + user JWT → 403 (middleware chain verified)`, async () => {
            resetSpies();
            const tok = makeToken('user');
            const r = await httpReq(server, 'POST', ep.path, {
                headers: { 'x-app-key': TEST_APP_KEY, Cookie: `apex_token=${tok}` },
                body: ep.body,
            });
            assert.strictEqual(r.status, 403,
                `expected 403 (requireMasterSession) got ${r.status}`);
            await tick();
            assert.strictEqual(ep.spy().length, 0,
                `${ep.spyName} fired on app-key+user-JWT rejection`);
        });
    }

    process.stdout.write('\n── browser-eval: allowDangerous boundary ──\n\n');

    // 10a. eval allowDangerous:false + app-key only → 403 (auth guard fires before script check)
    await test('browser-eval: app-key + allowDangerous:false → 403 (evalInPage unreachable)', async () => {
        resetSpies();
        const r = await httpReq(server, 'POST', '/api/browser/eval', {
            headers: { 'x-app-key': TEST_APP_KEY },
            body: { url: 'https://example.com', script: 'document.title', allowDangerous: false },
        });
        assert.strictEqual(r.status, 403, `expected 403 got ${r.status}`);
        await tick();
        assert.strictEqual(evalCalls.length, 0,
            'evalInPage called despite allowDangerous:false + app-key-only rejection');
    });

    // 10b. eval allowDangerous:true + app-key only → 403 (auth guard fires before script execution)
    await test('browser-eval: app-key + allowDangerous:true → 403 (evalInPage unreachable)', async () => {
        resetSpies();
        const r = await httpReq(server, 'POST', '/api/browser/eval', {
            headers: { 'x-app-key': TEST_APP_KEY },
            body: { url: 'https://example.com', script: 'fetch("/api/data")', allowDangerous: true },
        });
        assert.strictEqual(r.status, 403, `expected 403 got ${r.status}`);
        await tick();
        assert.strictEqual(evalCalls.length, 0,
            'evalInPage called with allowDangerous:true on app-key-only request — critical failure');
    });

    process.stdout.write('\n── browser-batch-form: deferred execution boundary ──\n\n');

    // 11. Deferred setImmediate in batch-form does NOT fire on rejected requests
    await test('browser-batch-form: rejected request does not schedule deferred batchFillForm', async () => {
        resetSpies();
        const r = await httpReq(server, 'POST', '/api/browser/batch-form', {
            headers: { 'x-app-key': TEST_APP_KEY },
            body: { submissions: [{ url: 'https://example.com', fields: {} }] },
        });
        assert.strictEqual(r.status, 403, `expected 403 got ${r.status}`);
        // Drain several ticks to catch any erroneously scheduled setImmediate callbacks
        await tick(); await tick(); await tick();
        assert.strictEqual(batchCalls.length, 0,
            `batchFillForm was called ${batchCalls.length} time(s) after rejected request`);
    });

    process.stdout.write('\n── Input validation with valid master session ──\n\n');

    // 12a. Auth passes master; validation still fires for missing required fields
    await test('ruflo-task: master JWT + missing agent → 400 (handler validation intact)', async () => {
        const tok = makeToken('master');
        const r = await httpReq(server, 'POST', '/api/ruflo/task', {
            headers: { Cookie: `apex_token=${tok}` },
            body: { task: 'no agent provided' },
        });
        assert.strictEqual(r.status, 400, `expected 400 on missing agent, got ${r.status}`);
    });

    // 12b. Auth passes master; browser-eval validation fires for missing url
    await test('browser-eval: master JWT + missing url → 400 (handler validation intact)', async () => {
        const tok = makeToken('master');
        const r = await httpReq(server, 'POST', '/api/browser/eval', {
            headers: { Cookie: `apex_token=${tok}` },
            body: { script: 'document.title' },
        });
        assert.strictEqual(r.status, 400, `expected 400 on missing url, got ${r.status}`);
    });

    process.stdout.write('\n── Non-target routes unaffected ──\n\n');

    // 13a. GET /api/ruflo/status is requireAppAccess only — app key must not be 403
    await test('ruflo GET /api/ruflo/status (non-target): app-key → not 403', async () => {
        const r = await httpReq(server, 'GET', '/api/ruflo/status', {
            headers: { 'x-app-key': TEST_APP_KEY },
        });
        assert.notStrictEqual(r.status, 403,
            'ruflo/status unexpectedly returns 403 — master guard may be incorrectly applied');
    });

    // 13b. POST /api/browser/aria-snapshot (non-target) app-key → not 403
    await test('browser POST /api/browser/aria-snapshot (non-target): app-key → not 403', async () => {
        const r = await httpReq(server, 'POST', '/api/browser/aria-snapshot', {
            headers: { 'x-app-key': TEST_APP_KEY },
            body: { url: 'https://example.com' },
        });
        assert.notStrictEqual(r.status, 403,
            'browser/aria-snapshot unexpectedly returns 403 — master guard may be incorrectly applied');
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
