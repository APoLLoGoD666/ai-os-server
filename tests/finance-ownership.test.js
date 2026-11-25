'use strict';
// tests/finance-ownership.test.js
// APEX-002D: Regression tests for finance POST ownership stamping.
//   - POST /finance/invoices stamps server-derived human_id
//   - POST /finance/subscriptions stamps server-derived human_id
//   - POST /finance/investments stamps server-derived human_id
//   - Body-supplied human_id is ignored (server identity overrides)
//   - Record is never written with human_id: null when identity is present
// No real DB queries, no network calls.
// Run: node tests/finance-ownership.test.js

const assert = require('assert');
const http   = require('http');
const jwt    = require('jsonwebtoken');

// ── Test credentials ──────────────────────────────────────────────────────────
const TEST_SECRET  = 'test-jwt-secret-apex-002d';
const TEST_APP_KEY = 'test-app-key-apex-002d';
const MASTER_UUID  = '00000000-0000-4000-8000-000000000001';
const USER_UUID    = '00000000-0000-4000-8000-000000000002';
const OTHER_UUID   = '00000000-0000-4000-8000-000000000099';

process.env.JWT_SECRET                = TEST_SECRET;
process.env.APP_ACCESS_KEY            = TEST_APP_KEY;
process.env.SUPABASE_URL              = 'https://test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
process.env.SUPABASE_ANON_KEY         = 'test-anon-key';
process.env.APEX_HUMAN_ID             = MASTER_UUID;

// ── Spies ─────────────────────────────────────────────────────────────────────
let dbWrites = [];
function resetSpies() { dbWrites = []; }

// ── Minimal fixture client (mirrors personal-data-auth.test.js) ──────────────
function makeReadChain(records) {
    const apply = () => ({ data: records, error: null });
    const c = {
        or:       ()     => c, eq: () => c, neq: () => c, gte: () => c, lte: () => c,
        in:       ()     => c, like: () => c, not: () => c, filter: () => c,
        lt:       ()     => c, gt:   () => c, range: () => c, match: () => c,
        contains: ()     => c, order: () => c, limit: () => c, select: () => c,
        then:        (res, rej) => Promise.resolve(apply()).then(res, rej),
        catch:       (fn)       => Promise.resolve(apply()).catch(fn),
        single:      () => { const { data } = apply(); return Promise.resolve({ data: Array.isArray(data) ? (data[0] || null) : data, error: null }); },
        maybeSingle: () => { const { data } = apply(); return Promise.resolve({ data: Array.isArray(data) ? (data[0] || null) : data, error: null }); },
    };
    return c;
}

function makeFixtureClient() {
    return {
        from: (table) => ({
            select: () => makeReadChain([]),
            update: () => makeReadChain([]),
            insert: (data) => {
                dbWrites.push({ table, op: 'insert', data });
                return makeReadChain([{ id: 'new', ...data }]);
            },
            upsert: (data) => { dbWrites.push({ table, op: 'upsert', data }); return makeReadChain([{ id: 'new' }]); },
            delete: () => makeReadChain([]),
        }),
        rpc: async () => ({ data: null, error: null }),
    };
}

const _fixtureClient = makeFixtureClient();

// ── Inject mocks (before any route modules load) ──────────────────────────────
const clientsPath = require.resolve('../lib/clients');
require.cache[clientsPath] = {
    id: clientsPath, filename: clientsPath, loaded: true,
    exports: {
        getSupabaseClient:  () => _fixtureClient,
        getHoldoutClient:   () => _fixtureClient,
        getAnthropicClient: () => ({}),
    },
};

try {
    const p = require.resolve('../lib/supabase-helpers');
    require.cache[p] = {
        id: p, filename: p, loaded: true,
        exports: {
            pgGetAgentTask:   async () => null,
            pgListApprovals:  async () => [],
            pgSaveGmailToken: async () => {},
        },
    };
} catch (_) {}

try {
    const p = require.resolve('../lib/api-error');
    require.cache[p] = {
        id: p, filename: p, loaded: true,
        exports: { CODES: {}, safeMessage: (e) => String(e?.message || e) },
    };
} catch (_) {}

// ── Load modules ──────────────────────────────────────────────────────────────
const express             = require('express');
const { kernelChain }     = require('../lib/kernel');
const financeRouter       = require('../routes/finance');

const app = express();
app.use(express.json());
app.use('/api', ...kernelChain);
app.use('/api', financeRouter);

// ── HTTP helper ───────────────────────────────────────────────────────────────
function httpReq(server, method, urlPath, opts = {}) {
    return new Promise((resolve, reject) => {
        const body    = opts.body !== undefined && opts.body !== null ? JSON.stringify(opts.body) : null;
        const bodyBuf = body ? Buffer.from(body) : Buffer.alloc(0);
        const options = {
            hostname: '127.0.0.1',
            port:     server.address().port,
            path:     urlPath,
            method,
            headers:  { 'Content-Type': 'application/json', 'Content-Length': bodyBuf.length, ...(opts.headers || {}) },
        };
        const r = http.request(options, (res) => {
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

function userCookie() {
    return `apex_token=${jwt.sign({ sub: USER_UUID, role: 'user' }, TEST_SECRET, { expiresIn: '1h' })}`;
}
function masterCookie() {
    return `apex_token=${jwt.sign({ sub: MASTER_UUID, role: 'master' }, TEST_SECRET, { expiresIn: '1h' })}`;
}

// ── Test runner ───────────────────────────────────────────────────────────────
let passed = 0, failed = 0;
const failures = [];

async function test(name, fn) {
    try {
        resetSpies();
        await fn();
        passed++;
        process.stdout.write(`  PASS  ${name}\n`);
    } catch (e) {
        failed++;
        failures.push({ name, error: e.message });
        process.stderr.write(`  FAIL  ${name}\n        ${e.message}\n`);
    }
}

// ── Endpoint × expectation matrix ─────────────────────────────────────────────
const ENDPOINTS = [
    { path: '/api/finance/invoices',      table: 'apex_invoices',      validBody: { title: 'Invoice A', amount: 100 } },
    { path: '/api/finance/subscriptions', table: 'apex_subscriptions', validBody: { name: 'Netflix', amount: 15 } },
    { path: '/api/finance/investments',   table: 'apex_investments',   validBody: { name: 'BTC', amount: 1000 } },
];

// ── Main ──────────────────────────────────────────────────────────────────────
async function runTests() {
    const server = app.listen(0);

    for (const ep of ENDPOINTS) {
        process.stdout.write(`\nSuite — POST ${ep.path} ownership stamping\n\n`);

        await test(`POST ${ep.path} stamps req.identity.humanId (USER)`, async () => {
            resetSpies();
            const res = await httpReq(server, 'POST', ep.path,
                { headers: { Cookie: userCookie() }, body: ep.validBody });
            assert.strictEqual(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
            const w = dbWrites.find(d => d.table === ep.table && d.op === 'insert');
            assert.ok(w, `no insert into ${ep.table} recorded`);
            assert.strictEqual(w.data.human_id, USER_UUID,
                `expected human_id=${USER_UUID}, got ${w.data.human_id}`);
        });

        await test(`POST ${ep.path} ignores body-supplied human_id (identity overrides body)`, async () => {
            resetSpies();
            const body = { ...ep.validBody, human_id: OTHER_UUID };
            const res = await httpReq(server, 'POST', ep.path,
                { headers: { Cookie: userCookie() }, body });
            assert.strictEqual(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
            const w = dbWrites.find(d => d.table === ep.table && d.op === 'insert');
            assert.ok(w, `no insert into ${ep.table} recorded`);
            assert.strictEqual(w.data.human_id, USER_UUID,
                `body-supplied human_id (${OTHER_UUID}) leaked into insert; got ${w.data.human_id}`);
            assert.notStrictEqual(w.data.human_id, OTHER_UUID,
                `body human_id was NOT ignored — insert carried ${OTHER_UUID}`);
        });

        await test(`POST ${ep.path} record is not inserted with human_id: null`, async () => {
            resetSpies();
            const res = await httpReq(server, 'POST', ep.path,
                { headers: { Cookie: userCookie() }, body: ep.validBody });
            assert.strictEqual(res.status, 200);
            const w = dbWrites.find(d => d.table === ep.table && d.op === 'insert');
            assert.ok(w, `no insert into ${ep.table} recorded`);
            assert.ok(w.data.human_id !== null && w.data.human_id !== undefined,
                `insert into ${ep.table} had human_id=${w.data.human_id}`);
        });

        await test(`POST ${ep.path} master caller gets MASTER_UUID stamped`, async () => {
            resetSpies();
            const res = await httpReq(server, 'POST', ep.path,
                { headers: { Cookie: masterCookie() }, body: ep.validBody });
            assert.strictEqual(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
            const w = dbWrites.find(d => d.table === ep.table && d.op === 'insert');
            assert.ok(w, `no insert into ${ep.table} recorded`);
            assert.strictEqual(w.data.human_id, MASTER_UUID,
                `expected human_id=${MASTER_UUID}, got ${w.data.human_id}`);
        });
    }

    server.close();

    process.stdout.write('\n── Results ──\n');
    process.stdout.write(`  Passed: ${passed}  Failed: ${failed}  Total: ${passed + failed}\n`);

    if (failed > 0) {
        process.stdout.write('\nFailed cases:\n');
        for (const f of failures) process.stdout.write(`  - ${f.name}\n    ${f.error}\n`);
        process.exit(1);
    }
}

runTests().catch(e => {
    process.stderr.write(`\nTest runner error: ${e.message}\n${e.stack}\n`);
    process.exit(1);
});
