'use strict';
// tests/personal-data-auth.test.js
// SEC-TRIAGE-001B/001H: Regression tests for personal-data authorization fixes.
//   - isMasterRequest fail-closed (no JWT = false)
//   - resolveIdentity sets role='service' for app-key-only callers
//   - Finance PATCH atomic ownership-constrained update (non-owner → 404)
//   - Intelligence cost-summary applies ownership filter for non-master
//   - Journal /gratitude applies ownership filter
//   - Life routes apply ownership filter via _scope helper
//   - Cross-user data isolation (response data verified, not just spy)
//   - Uncovered life endpoints: psychology/crisis-check, flashcards, sessions
//   - Finance net-worth ownership filter
//   - Atomic PATCH: subscriptions and investments
// No real DB queries, no Anthropic API calls, no production operations.
// Run: node tests/personal-data-auth.test.js

const assert = require('assert');
const http   = require('http');
const jwt    = require('jsonwebtoken');

// ── Test credentials ──────────────────────────────────────────────────────────
const TEST_SECRET  = 'test-jwt-secret-apex-001b';
const TEST_APP_KEY = 'test-app-key-apex-001b';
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
let orCalls  = [];
let dbWrites = [];
function resetSpies() { orCalls = []; dbWrites = []; }

// ── Ownership-aware fixture infrastructure ────────────────────────────────────

function evalOwnerFilter(record, orExpr) {
    if (!orExpr) return true;
    return orExpr.split(',').some(p => {
        const t = p.trim();
        if (t === 'human_id.is.null') return record.human_id == null;
        if (t.startsWith('human_id.eq.')) return record.human_id === t.slice(12);
        return false;
    });
}

function makeReadChain(records) {
    let _or = null;
    const _filters = {};
    const apply = () => {
        let r = records;
        for (const [k, v] of Object.entries(_filters)) r = r.filter(x => x[k] === v);
        if (_or) r = r.filter(x => evalOwnerFilter(x, _or));
        return { data: r, error: null };
    };
    const c = {
        or:       (e)    => { orCalls.push(e); _or = e; return c; },
        eq:       (k, v) => { _filters[k] = v; return c; },
        neq:      ()     => c, gte: () => c, lte: () => c,
        in:       ()     => c, like: () => c, not: () => c,
        filter:   ()     => c, lt:  () => c,  gt:  () => c,
        range:    ()     => c, match: () => c, contains: () => c,
        order:    ()     => c, limit: () => c, select: () => c,
        then:        (res, rej) => Promise.resolve(apply()).then(res, rej),
        catch:       (fn)       => Promise.resolve(apply()).catch(fn),
        single:      () => { const { data } = apply(); return Promise.resolve({ data: Array.isArray(data) ? (data[0] || null) : data, error: null }); },
        maybeSingle: () => { const { data } = apply(); return Promise.resolve({ data: Array.isArray(data) ? (data[0] || null) : data, error: null }); },
    };
    return c;
}

function makeUpdateChain(records, patch, table) {
    let _or = null, _id = null;
    const c = {
        or:     (e)    => { orCalls.push(e); _or = e; return c; },
        eq:     (k, v) => { if (k === 'id') _id = v; return c; },
        select: ()     => c,
        maybeSingle: () => {
            let r = records;
            if (_id !== null) r = r.filter(x => x.id === _id);
            if (_or)          r = r.filter(x => evalOwnerFilter(x, _or));
            if (!r.length) return Promise.resolve({ data: null, error: null });
            const updated = { ...r[0], ...patch };
            dbWrites.push({ table, op: 'update', id: r[0].id, data: patch });
            return Promise.resolve({ data: updated, error: null });
        },
        single: () => {
            let r = records;
            if (_id !== null) r = r.filter(x => x.id === _id);
            if (_or)          r = r.filter(x => evalOwnerFilter(x, _or));
            if (!r.length) return Promise.resolve({ data: null, error: { message: 'not found', code: 'PGRST116' } });
            const updated = { ...r[0], ...patch };
            dbWrites.push({ table, op: 'update', id: r[0].id, data: patch });
            return Promise.resolve({ data: updated, error: null });
        },
    };
    return c;
}

function makeFixtureClient(fixtureMap) {
    return {
        from: (table) => {
            const recs = (fixtureMap[table] || []).map(r => ({ ...r }));
            return {
                select:  ()      => makeReadChain(recs),
                update:  (patch) => makeUpdateChain(recs, patch, table),
                insert:  (data)  => { dbWrites.push({ table, op: 'insert', data }); return makeReadChain([{ id: 'new', ...data }]); },
                upsert:  (data)  => { dbWrites.push({ table, op: 'upsert', data }); return makeReadChain([{ id: 'new' }]); },
                delete:  ()      => makeReadChain([]),
            };
        },
        rpc: async () => ({ data: null, error: null }),
    };
}

// ── Fixtures ──────────────────────────────────────────────────────────────────
const NOW  = new Date().toISOString();
const PAST = new Date(Date.now() - 86400000).toISOString();

const FIXTURES = {
    apex_invoices: [
        { id: 'inv-1',    human_id: MASTER_UUID, status: 'draft', amount: 100 },
        { id: 'inv-2',    human_id: OTHER_UUID,  status: 'draft', amount: 200 },
        { id: 'inv-3',    human_id: USER_UUID,   status: 'draft', amount: 300 },
        { id: 'inv-null', human_id: null,        status: 'draft', amount: 50  },
    ],
    apex_subscriptions: [
        { id: 'sub-1',    human_id: MASTER_UUID, name: 'Netflix',   amount: 15, active: true, billing_cycle: 'monthly' },
        { id: 'sub-2',    human_id: OTHER_UUID,  name: 'Spotify',   amount: 10, active: true, billing_cycle: 'monthly' },
        { id: 'sub-3',    human_id: USER_UUID,   name: 'YouTube',   amount: 14, active: true, billing_cycle: 'monthly' },
        { id: 'sub-null', human_id: null,        name: 'Free Plan', amount: 0,  active: true, billing_cycle: 'monthly' },
    ],
    apex_investments: [
        { id: 'invst-1',    human_id: MASTER_UUID, name: 'BTC',    amount: 1000, current_value: 1200 },
        { id: 'invst-2',    human_id: OTHER_UUID,  name: 'ETH',    amount: 500,  current_value: 600  },
        { id: 'invst-3',    human_id: USER_UUID,   name: 'Stocks', amount: 200,  current_value: 240  },
        { id: 'invst-null', human_id: null,        name: 'Index',  amount: 100,  current_value: 110  },
    ],
    apex_net_worth_snapshot: [
        { id: 'nws-1', human_id: MASTER_UUID, assets_gbp: 50000, net_worth_gbp: 45000, snapped_at: NOW  },
        { id: 'nws-2', human_id: OTHER_UUID,  assets_gbp: 30000, net_worth_gbp: 25000, snapped_at: PAST },
    ],
    apex_agent_runs: [
        { id: 'run-1', human_id: MASTER_UUID, agent: 'test', tokens: 100, created_at: NOW },
        { id: 'run-2', human_id: OTHER_UUID,  agent: 'test', tokens: 200, created_at: NOW },
    ],
    apex_journal_entries: [
        { id: 'je-1', human_id: MASTER_UUID, entry_text: 'master entry', mood_score: 7, sentiment_score: 0.5,  created_at: NOW },
        { id: 'je-2', human_id: USER_UUID,   entry_text: 'user entry',   mood_score: 4, sentiment_score: -0.1, created_at: NOW },
        { id: 'je-3', human_id: OTHER_UUID,  entry_text: 'other entry',  mood_score: 6, sentiment_score: 0.2,  created_at: NOW },
    ],
    apex_gratitude_log: [
        { id: 'grat-1', human_id: MASTER_UUID, wins: 'master win', grateful: 'yes', created_at: NOW },
        { id: 'grat-2', human_id: USER_UUID,   wins: 'user win',   grateful: 'yes', created_at: NOW },
        { id: 'grat-3', human_id: OTHER_UUID,  wins: 'other win',  grateful: 'yes', created_at: NOW },
    ],
    apex_habits: [
        { id: 'habit-1', human_id: MASTER_UUID, habit_name: 'Meditate', active: true },
        { id: 'habit-2', human_id: OTHER_UUID,  habit_name: 'Run',      active: true },
        { id: 'habit-3', human_id: USER_UUID,   habit_name: 'Read',     active: true },
    ],
    apex_spiritual_sessions: [
        { id: 'ss-1', human_id: MASTER_UUID, practice_type: 'meditation', created_at: NOW },
    ],
    apex_university_modules: [
        { id: 'um-1', human_id: MASTER_UUID, name: 'Module 1' },
    ],
    apex_university_assignments: [
        { id: 'ua-1', human_id: MASTER_UUID, title: 'Essay',       due_date: NOW, completed: false },
        { id: 'ua-2', human_id: USER_UUID,   title: 'User Essay',  due_date: NOW, completed: false },
        { id: 'ua-3', human_id: OTHER_UUID,  title: 'Other Essay', due_date: NOW, completed: false },
        { id: 'ua-null', human_id: null,     title: 'Legacy',      due_date: NOW, completed: false },
    ],
    apex_university_flashcards: [
        { id: 'uf-1', human_id: MASTER_UUID, front: 'Q1', back: 'A1', module_id: 'um-1', next_review_at: PAST },
        { id: 'uf-2', human_id: USER_UUID,   front: 'Q2', back: 'A2', module_id: 'um-1', next_review_at: PAST },
        { id: 'uf-3', human_id: OTHER_UUID,  front: 'Q3', back: 'A3', module_id: 'um-1', next_review_at: PAST },
    ],
    apex_university_sessions: [
        { id: 'ust-1', human_id: MASTER_UUID, duration_seconds: 3600, created_at: NOW },
        { id: 'ust-2', human_id: USER_UUID,   duration_seconds: 1800, created_at: NOW },
        { id: 'ust-3', human_id: OTHER_UUID,  duration_seconds: 900,  created_at: NOW },
    ],
    apex_reading_list: [
        { id: 'rl-1', human_id: MASTER_UUID, title: 'Clean Code', created_at: NOW },
    ],
    transactions: [],
};

const _fixtureClient = makeFixtureClient(FIXTURES);

// ── Inject mocks (before any route modules load) ──────────────────────────────
const clientsPath = require.resolve('../lib/clients');
const helpersPath = require.resolve('../lib/supabase-helpers');

require.cache[clientsPath] = {
    id: clientsPath, filename: clientsPath, loaded: true,
    exports: {
        getSupabaseClient:  () => _fixtureClient,
        getHoldoutClient:   () => _fixtureClient,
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

try {
    const p = require.resolve('../lib/api-error');
    require.cache[p] = {
        id: p, filename: p, loaded: true,
        exports: { CODES: {}, safeMessage: (e) => String(e?.message || e) },
    };
} catch (_) {}

try {
    const p = require.resolve('../lib/voice/state');
    require.cache[p] = {
        id: p, filename: p, loaded: true,
        exports: {
            voiceState: { interrupted: false, ttsPlaying: false, active: false, sessionId: null, listeners: new Set() },
            broadcastVoiceState: () => {},
        },
    };
} catch (_) {}

try {
    const p = require.resolve('../agent-system/obsidian-memory');
    require.cache[p] = { id: p, filename: p, loaded: true, exports: { getRecentLessons: () => '' } };
} catch (_) {}

// ── Runtime mock (used by intent.js intent parsing) ───────────────────────────
let _mockRuntimeResult = null;
try {
    const rtp = require.resolve('../lib/models/runtime');
    require.cache[rtp] = {
        id: rtp, filename: rtp, loaded: true,
        exports: {
            execute: async () => _mockRuntimeResult || { result: { content: [{ type: 'text', text: '0.0' }] } },
        },
    };
} catch (_) {}

// ── Load modules ──────────────────────────────────────────────────────────────
const express             = require('express');
const { kernelChain }     = require('../lib/kernel');
const { isMasterRequest } = require('../lib/middleware');
const financeRouter       = require('../routes/finance');
const journalRouter       = require('../routes/journal');
const lifeRouter          = require('../routes/life');
const intelligenceRouter  = require('../routes/intelligence');
const universityRouter    = require('../routes/university');
const intentRouter        = require('../routes/intent');

const app = express();
app.use(express.json());
app.use('/api', ...kernelChain);
app.use('/api', financeRouter);
app.use('/api', journalRouter);
app.use('/api', lifeRouter);
app.use('/api', intelligenceRouter);
app.use('/api', universityRouter);
app.use('/api', intentRouter);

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

function masterCookie() {
    return `apex_token=${jwt.sign({ sub: MASTER_UUID, role: 'master' }, TEST_SECRET, { expiresIn: '1h' })}`;
}
function userCookie() {
    return `apex_token=${jwt.sign({ sub: USER_UUID, role: 'user' }, TEST_SECRET, { expiresIn: '1h' })}`;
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

// ── Main ──────────────────────────────────────────────────────────────────────
async function runTests() {
    // ── Suite 1: isMasterRequest fail-closed ─────────────────────────────────
    process.stdout.write('\nSuite 1 — isMasterRequest fail-closed\n\n');

    await test('returns false when no JWT is present (app-key only)', async () => {
        const req = {
            headers: { cookie: '', 'x-app-key': TEST_APP_KEY },
            get: (h) => h === 'x-app-key' ? TEST_APP_KEY : undefined,
        };
        assert.strictEqual(isMasterRequest(req), false);
    });

    await test('returns true when master JWT cookie is present', async () => {
        const token = jwt.sign({ sub: MASTER_UUID, role: 'master' }, TEST_SECRET, { expiresIn: '1h' });
        const req = { headers: { cookie: `apex_token=${token}` }, get: () => undefined };
        assert.strictEqual(isMasterRequest(req), true);
    });

    await test('returns false when user JWT cookie is present', async () => {
        const token = jwt.sign({ sub: USER_UUID, role: 'user' }, TEST_SECRET, { expiresIn: '1h' });
        const req = { headers: { cookie: `apex_token=${token}` }, get: () => undefined };
        assert.strictEqual(isMasterRequest(req), false);
    });

    await test('returns false when no JWT and no credentials', async () => {
        const req = { headers: { cookie: '' }, get: () => undefined };
        assert.strictEqual(isMasterRequest(req), false);
    });

    // ── Suite 2: resolveIdentity role for non-JWT callers ────────────────────
    process.stdout.write('\nSuite 2 — resolveIdentity role for non-JWT callers\n\n');

    const server = app.listen(0);

    let capturedIdentity;
    app.get('/api/_test_id_appkey', (req, res) => { capturedIdentity = req.identity; res.json({ ok: true }); });
    app.get('/api/_test_id_master', (req, res) => { capturedIdentity = req.identity; res.json({ ok: true }); });
    app.get('/api/_test_id_user',   (req, res) => { capturedIdentity = req.identity; res.json({ ok: true }); });

    await test('app-key-only caller gets role=service, not role=master', async () => {
        capturedIdentity = null;
        await httpReq(server, 'GET', '/api/_test_id_appkey', { headers: { 'x-app-key': TEST_APP_KEY } });
        assert.ok(capturedIdentity, 'identity not set');
        assert.strictEqual(capturedIdentity.role, 'service', `expected 'service', got '${capturedIdentity.role}'`);
    });

    await test('master JWT caller gets role=master', async () => {
        capturedIdentity = null;
        await httpReq(server, 'GET', '/api/_test_id_master', { headers: { Cookie: masterCookie() } });
        assert.ok(capturedIdentity, 'identity not set');
        assert.strictEqual(capturedIdentity.role, 'master');
    });

    await test('user JWT caller gets role=user', async () => {
        capturedIdentity = null;
        await httpReq(server, 'GET', '/api/_test_id_user', { headers: { Cookie: userCookie() } });
        assert.ok(capturedIdentity, 'identity not set');
        assert.strictEqual(capturedIdentity.role, 'user');
    });

    // ── Suite 3: Finance PATCH atomic ownership-constrained update ───────────
    process.stdout.write('\nSuite 3 — Finance PATCH atomic ownership-constrained update\n\n');

    await test('master can PATCH any invoice (bypass)', async () => {
        const res = await httpReq(server, 'PATCH', '/api/finance/invoices/inv-1',
            { headers: { Cookie: masterCookie() }, body: { status: 'paid' } });
        assert.strictEqual(res.body.ok, true, `expected ok:true, got ${JSON.stringify(res.body)}`);
    });

    await test('owner can PATCH their own invoice', async () => {
        const res = await httpReq(server, 'PATCH', '/api/finance/invoices/inv-3',
            { headers: { Cookie: userCookie() }, body: { status: 'paid' } });
        assert.strictEqual(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
        assert.strictEqual(res.body.ok, true);
    });

    await test('non-owner gets 404 on PATCH invoice (atomic rejection)', async () => {
        const res = await httpReq(server, 'PATCH', '/api/finance/invoices/inv-2',
            { headers: { Cookie: userCookie() }, body: { status: 'paid' } });
        assert.strictEqual(res.status, 404, `expected 404, got ${res.status}: ${JSON.stringify(res.body)}`);
    });

    await test('no DB writes on cross-user PATCH rejection', async () => {
        const res = await httpReq(server, 'PATCH', '/api/finance/invoices/inv-2',
            { headers: { Cookie: userCookie() }, body: { status: 'paid' } });
        assert.strictEqual(res.status, 404);
        const updates = dbWrites.filter(w => w.op === 'update');
        assert.strictEqual(updates.length, 0, `unexpected DB writes: ${JSON.stringify(dbWrites)}`);
    });

    await test('null-owner invoice is patchable by any authenticated user', async () => {
        const res = await httpReq(server, 'PATCH', '/api/finance/invoices/inv-null',
            { headers: { Cookie: userCookie() }, body: { status: 'paid' } });
        assert.strictEqual(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
        assert.strictEqual(res.body.ok, true);
    });

    // ── Suite 4: Intelligence cost-summary ownership filter ──────────────────
    process.stdout.write('\nSuite 4 — Intelligence cost-summary ownership filter\n\n');

    await test('non-master caller gets .or() filter on apex_agent_runs', async () => {
        resetSpies();
        await httpReq(server, 'GET', '/api/intelligence/cost-summary', { headers: { Cookie: userCookie() } });
        const filtered = orCalls.some(expr => expr.includes('human_id.eq.'));
        assert.ok(filtered, `expected .or(human_id.eq...) to be called, orCalls: ${JSON.stringify(orCalls)}`);
    });

    await test('master caller does NOT get .or() filter on cost-summary', async () => {
        resetSpies();
        await httpReq(server, 'GET', '/api/intelligence/cost-summary', { headers: { Cookie: masterCookie() } });
        const filtered = orCalls.some(expr => expr.includes('human_id.eq.'));
        assert.ok(!filtered, `master should bypass filter, but .or() was called: ${JSON.stringify(orCalls)}`);
    });

    // ── Suite 5: Journal /gratitude ownership filter ─────────────────────────
    process.stdout.write('\nSuite 5 — Journal /gratitude ownership filter\n\n');

    await test('GET /api/journal/gratitude applies .or() filter for authenticated caller', async () => {
        resetSpies();
        await httpReq(server, 'GET', '/api/journal/gratitude', { headers: { Cookie: userCookie() } });
        const filtered = orCalls.some(expr => expr.includes('human_id.eq.'));
        assert.ok(filtered, `expected .or(human_id.eq...) to be called, orCalls: ${JSON.stringify(orCalls)}`);
    });

    // ── Suite 6: Life routes ownership filter ────────────────────────────────
    process.stdout.write('\nSuite 6 — Life routes ownership filter\n\n');

    const lifeFilterRoutes = [
        '/api/habits',
        '/api/life/journal/entries',
        '/api/life/habits',
        '/api/life/spiritual/sessions',
        '/api/life/university/modules',
        '/api/life/university/assignments',
        '/api/life/university/reading-list',
    ];

    for (const routePath of lifeFilterRoutes) {
        await test(`GET ${routePath} applies .or() ownership filter`, async () => {
            resetSpies();
            await httpReq(server, 'GET', routePath, { headers: { Cookie: masterCookie() } });
            const filtered = orCalls.some(expr => expr.includes('human_id.eq.'));
            assert.ok(filtered, `no .or(human_id...) call for ${routePath}, orCalls: ${JSON.stringify(orCalls)}`);
        });
    }

    // ── Suite 7: Life routes use canonical client (not service-role) ─────────
    process.stdout.write('\nSuite 7 — Life routes use canonical client (not service-role)\n\n');

    await test('routes/life.js does not reference SUPABASE_SERVICE_ROLE_KEY', () => {
        const fs = require('fs');
        const src = fs.readFileSync(require.resolve('../routes/life.js'), 'utf8');
        assert.ok(!src.includes('SUPABASE_SERVICE_ROLE_KEY'), 'life.js still references service-role key');
    });

    await test('routes/life.js does not use createClient directly', () => {
        const fs = require('fs');
        const src = fs.readFileSync(require.resolve('../routes/life.js'), 'utf8');
        assert.ok(!src.includes("require('@supabase/supabase-js')"), 'life.js still imports supabase-js directly');
    });

    // ── Suite 8: Cross-user read isolation ───────────────────────────────────
    process.stdout.write('\nSuite 8 — Cross-user read isolation\n\n');

    await test('GET /api/journal/gratitude — USER sees own entries, not MASTER or OTHER', async () => {
        const res = await httpReq(server, 'GET', '/api/journal/gratitude', { headers: { Cookie: userCookie() } });
        assert.strictEqual(res.status, 200, `unexpected status: ${res.status}`);
        const ids = (res.body.entries || []).map(e => e.id);
        assert.ok(ids.includes('grat-2'), `USER entry (grat-2) missing, got: ${JSON.stringify(ids)}`);
        assert.ok(!ids.includes('grat-1'), `MASTER entry (grat-1) leaked to USER`);
        assert.ok(!ids.includes('grat-3'), `OTHER entry (grat-3) leaked to USER`);
    });

    await test('GET /api/life/habits — USER sees own habits, not MASTER or OTHER', async () => {
        const res = await httpReq(server, 'GET', '/api/life/habits', { headers: { Cookie: userCookie() } });
        assert.strictEqual(res.status, 200, `unexpected status: ${res.status}`);
        const ids = (res.body.habits || []).map(h => h.id);
        assert.ok(ids.includes('habit-3'), `USER habit (habit-3) missing, got: ${JSON.stringify(ids)}`);
        assert.ok(!ids.includes('habit-1'), `MASTER habit (habit-1) leaked to USER`);
        assert.ok(!ids.includes('habit-2'), `OTHER habit (habit-2) leaked to USER`);
    });

    await test('GET /api/life/journal/entries — USER sees own entries, not MASTER or OTHER', async () => {
        const res = await httpReq(server, 'GET', '/api/life/journal/entries', { headers: { Cookie: userCookie() } });
        assert.strictEqual(res.status, 200, `unexpected status: ${res.status}`);
        const ids = (res.body.entries || []).map(e => e.id);
        assert.ok(ids.includes('je-2'), `USER entry (je-2) missing, got: ${JSON.stringify(ids)}`);
        assert.ok(!ids.includes('je-1'), `MASTER entry (je-1) leaked to USER`);
        assert.ok(!ids.includes('je-3'), `OTHER entry (je-3) leaked to USER`);
    });

    // ── Suite 9: Uncovered life endpoints ────────────────────────────────────
    process.stdout.write('\nSuite 9 — Uncovered life endpoints\n\n');

    await test('GET /api/psychology/crisis-check applies .or() ownership filter', async () => {
        resetSpies();
        await httpReq(server, 'GET', '/api/psychology/crisis-check', { headers: { Cookie: userCookie() } });
        const filtered = orCalls.some(expr => expr.includes('human_id.eq.'));
        assert.ok(filtered, `no .or() filter, orCalls: ${JSON.stringify(orCalls)}`);
    });

    await test('GET /api/life/psychology/crisis-check applies .or() ownership filter', async () => {
        resetSpies();
        await httpReq(server, 'GET', '/api/life/psychology/crisis-check', { headers: { Cookie: userCookie() } });
        const filtered = orCalls.some(expr => expr.includes('human_id.eq.'));
        assert.ok(filtered, `no .or() filter, orCalls: ${JSON.stringify(orCalls)}`);
    });

    await test('GET /api/life/university/flashcards applies .or() ownership filter', async () => {
        resetSpies();
        await httpReq(server, 'GET', '/api/life/university/flashcards', { headers: { Cookie: userCookie() } });
        const filtered = orCalls.some(expr => expr.includes('human_id.eq.'));
        assert.ok(filtered, `no .or() filter, orCalls: ${JSON.stringify(orCalls)}`);
    });

    await test('GET /api/life/university/sessions applies .or() ownership filter', async () => {
        resetSpies();
        await httpReq(server, 'GET', '/api/life/university/sessions', { headers: { Cookie: userCookie() } });
        const filtered = orCalls.some(expr => expr.includes('human_id.eq.'));
        assert.ok(filtered, `no .or() filter, orCalls: ${JSON.stringify(orCalls)}`);
    });

    // ── Suite 10: Finance net-worth ownership ─────────────────────────────────
    process.stdout.write('\nSuite 10 — Finance net-worth ownership\n\n');

    await test('GET /api/finance/net-worth applies .or() filter for authenticated caller', async () => {
        resetSpies();
        await httpReq(server, 'GET', '/api/finance/net-worth', { headers: { Cookie: userCookie() } });
        const filtered = orCalls.some(expr => expr.includes('human_id.eq.'));
        assert.ok(filtered, `no .or() filter, orCalls: ${JSON.stringify(orCalls)}`);
    });

    await test('GET /api/finance/net-worth — master sees own snapshot, not OTHER\'s', async () => {
        const res = await httpReq(server, 'GET', '/api/finance/net-worth', { headers: { Cookie: masterCookie() } });
        assert.strictEqual(res.status, 200, `unexpected status: ${res.status}`);
        assert.ok(res.body.snapshot !== null, 'expected snapshot for master, got null');
    });

    await test('GET /api/finance/net-worth — USER with no owned records gets null snapshot', async () => {
        const res = await httpReq(server, 'GET', '/api/finance/net-worth', { headers: { Cookie: userCookie() } });
        assert.strictEqual(res.status, 200, `unexpected status: ${res.status}`);
        assert.strictEqual(res.body.snapshot, null,
            `expected null snapshot for USER with no records, got: ${JSON.stringify(res.body.snapshot)}`);
    });

    // ── Suite 11: Atomic PATCH — subscriptions and investments ───────────────
    process.stdout.write('\nSuite 11 — Atomic PATCH subscriptions and investments\n\n');

    await test('owner can PATCH their own subscription', async () => {
        const res = await httpReq(server, 'PATCH', '/api/finance/subscriptions/sub-3',
            { headers: { Cookie: userCookie() }, body: { active: false } });
        assert.strictEqual(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
        assert.strictEqual(res.body.ok, true);
    });

    await test('non-owner gets 404 on PATCH subscription', async () => {
        const res = await httpReq(server, 'PATCH', '/api/finance/subscriptions/sub-2',
            { headers: { Cookie: userCookie() }, body: { active: false } });
        assert.strictEqual(res.status, 404, `expected 404, got ${res.status}: ${JSON.stringify(res.body)}`);
    });

    await test('PATCH subscription applies .or() filter during update (atomic)', async () => {
        resetSpies();
        await httpReq(server, 'PATCH', '/api/finance/subscriptions/sub-3',
            { headers: { Cookie: userCookie() }, body: { active: false } });
        const filtered = orCalls.some(expr => expr.includes('human_id.eq.'));
        assert.ok(filtered, `no .or() filter in PATCH, orCalls: ${JSON.stringify(orCalls)}`);
    });

    await test('owner can PATCH their own investment', async () => {
        const res = await httpReq(server, 'PATCH', '/api/finance/investments/invst-3',
            { headers: { Cookie: userCookie() }, body: { current_value: 250 } });
        assert.strictEqual(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
        assert.strictEqual(res.body.ok, true);
    });

    await test('non-owner gets 404 on PATCH investment', async () => {
        const res = await httpReq(server, 'PATCH', '/api/finance/investments/invst-2',
            { headers: { Cookie: userCookie() }, body: { current_value: 600 } });
        assert.strictEqual(res.status, 404, `expected 404, got ${res.status}: ${JSON.stringify(res.body)}`);
    });

    await test('PATCH investment applies .or() filter during update (atomic)', async () => {
        resetSpies();
        await httpReq(server, 'PATCH', '/api/finance/investments/invst-3',
            { headers: { Cookie: userCookie() }, body: { current_value: 250 } });
        const filtered = orCalls.some(expr => expr.includes('human_id.eq.'));
        assert.ok(filtered, `no .or() filter in PATCH, orCalls: ${JSON.stringify(orCalls)}`);
    });

    // ── Suite 12: INSERT ownership stamping ──────────────────────────────────
    process.stdout.write('\nSuite 12 — INSERT ownership stamping\n\n');

    await test('POST /api/journal/habits stamps server-derived human_id', async () => {
        resetSpies();
        await httpReq(server, 'POST', '/api/journal/habits',
            { headers: { Cookie: userCookie() }, body: { name: 'Exercise', frequency: 'daily' } });
        const w = dbWrites.find(d => d.table === 'apex_habits' && d.op === 'insert');
        assert.ok(w, 'no insert write recorded');
        assert.strictEqual(w.data.human_id, USER_UUID, `expected ${USER_UUID}, got ${w.data.human_id}`);
    });

    await test('POST /api/journal/habits — client-supplied human_id in body is ignored', async () => {
        resetSpies();
        await httpReq(server, 'POST', '/api/journal/habits',
            { headers: { Cookie: userCookie() }, body: { name: 'Test', human_id: OTHER_UUID } });
        const w = dbWrites.find(d => d.table === 'apex_habits' && d.op === 'insert');
        assert.ok(w, 'no insert write recorded');
        assert.strictEqual(w.data.human_id, USER_UUID, `body human_id was not ignored; got ${w.data.human_id}`);
    });

    await test('POST /api/journal/gratitude stamps server-derived human_id', async () => {
        resetSpies();
        await httpReq(server, 'POST', '/api/journal/gratitude',
            { headers: { Cookie: userCookie() }, body: { wins: 'Shipped feature', grateful: 'Good health' } });
        const w = dbWrites.find(d => d.table === 'apex_gratitude_log' && d.op === 'insert');
        assert.ok(w, 'no insert write recorded');
        assert.strictEqual(w.data.human_id, USER_UUID, `expected ${USER_UUID}, got ${w.data.human_id}`);
    });

    await test('POST /api/life/spiritual/log stamps server-derived human_id', async () => {
        resetSpies();
        await httpReq(server, 'POST', '/api/life/spiritual/log',
            { headers: { Cookie: userCookie() }, body: { practice_type: 'Meditation', duration_minutes: 20 } });
        const w = dbWrites.find(d => d.table === 'apex_spiritual_sessions' && d.op === 'insert');
        assert.ok(w, 'no insert write recorded');
        assert.strictEqual(w.data.human_id, USER_UUID, `expected ${USER_UUID}, got ${w.data.human_id}`);
    });

    await test('POST /api/university/assignments stamps server-derived human_id', async () => {
        resetSpies();
        await httpReq(server, 'POST', '/api/university/assignments',
            { headers: { Cookie: userCookie() }, body: { title: 'Essay', due_date: '2026-11-01', weight_pct: 40 } });
        const w = dbWrites.find(d => d.table === 'apex_university_assignments' && d.op === 'insert');
        assert.ok(w, 'no insert write recorded');
        assert.strictEqual(w.data.human_id, USER_UUID, `expected ${USER_UUID}, got ${w.data.human_id}`);
    });

    await test('POST /api/university/modules stamps server-derived human_id', async () => {
        resetSpies();
        await httpReq(server, 'POST', '/api/university/modules',
            { headers: { Cookie: userCookie() }, body: { name: 'CS101', credits: 15 } });
        const w = dbWrites.find(d => d.table === 'apex_university_modules' && d.op === 'insert');
        assert.ok(w, 'no insert write recorded');
        assert.strictEqual(w.data.human_id, USER_UUID, `expected ${USER_UUID}, got ${w.data.human_id}`);
    });

    await test('POST /api/university/study-sessions stamps server-derived human_id', async () => {
        resetSpies();
        await httpReq(server, 'POST', '/api/university/study-sessions',
            { headers: { Cookie: userCookie() }, body: { module_id: 'um-1', topic: 'Algorithms', duration_min: 60 } });
        const w = dbWrites.find(d => d.table === 'apex_university_sessions' && d.op === 'insert');
        assert.ok(w, 'no insert write recorded');
        assert.strictEqual(w.data.human_id, USER_UUID, `expected ${USER_UUID}, got ${w.data.human_id}`);
    });

    await test('master INSERT stamps MASTER_UUID as human_id', async () => {
        resetSpies();
        await httpReq(server, 'POST', '/api/journal/habits',
            { headers: { Cookie: masterCookie() }, body: { name: 'Master habit' } });
        const w = dbWrites.find(d => d.table === 'apex_habits' && d.op === 'insert');
        assert.ok(w, 'no insert write recorded');
        assert.strictEqual(w.data.human_id, MASTER_UUID, `expected ${MASTER_UUID}, got ${w.data.human_id}`);
    });

    // ── Suite 13: University PATCH/GET ownership enforcement ─────────────────
    process.stdout.write('\nSuite 13 — University PATCH/GET ownership enforcement\n\n');

    await test('GET /api/university/study-sessions applies .or() ownership filter', async () => {
        resetSpies();
        await httpReq(server, 'GET', '/api/university/study-sessions', { headers: { Cookie: userCookie() } });
        const filtered = orCalls.some(expr => expr.includes('human_id.eq.'));
        assert.ok(filtered, `no .or() filter, orCalls: ${JSON.stringify(orCalls)}`);
    });

    await test('GET /api/university/study-sessions — USER sees own sessions, not OTHER\'s', async () => {
        const res = await httpReq(server, 'GET', '/api/university/study-sessions', { headers: { Cookie: userCookie() } });
        assert.strictEqual(res.status, 200);
        const ids = (res.body.sessions || []).map(s => s.id);
        assert.ok(ids.includes('ust-2'), `USER session (ust-2) missing from response`);
        assert.ok(!ids.includes('ust-3'), `OTHER session (ust-3) leaked to USER`);
    });

    await test('PATCH /api/university/assignments/:id — owner can patch own assignment', async () => {
        const res = await httpReq(server, 'PATCH', '/api/university/assignments/ua-2',
            { headers: { Cookie: userCookie() }, body: { completed: true } });
        assert.strictEqual(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
        assert.strictEqual(res.body.ok, true);
    });

    await test('PATCH /api/university/assignments/:id — non-owner gets 404 (atomic rejection)', async () => {
        const res = await httpReq(server, 'PATCH', '/api/university/assignments/ua-3',
            { headers: { Cookie: userCookie() }, body: { completed: true } });
        assert.strictEqual(res.status, 404, `expected 404, got ${res.status}: ${JSON.stringify(res.body)}`);
    });

    await test('PATCH /api/university/assignments/:id — no DB writes on cross-user rejection', async () => {
        resetSpies();
        await httpReq(server, 'PATCH', '/api/university/assignments/ua-3',
            { headers: { Cookie: userCookie() }, body: { completed: true } });
        const writes = dbWrites.filter(w => w.op === 'update');
        assert.strictEqual(writes.length, 0, `unexpected writes: ${JSON.stringify(dbWrites)}`);
    });

    await test('PATCH /api/university/assignments/:id — null-owned assignment patchable by any caller', async () => {
        const res = await httpReq(server, 'PATCH', '/api/university/assignments/ua-null',
            { headers: { Cookie: userCookie() }, body: { grade: 'A' } });
        assert.strictEqual(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
    });

    await test('PATCH /api/university/assignments/:id — master can patch any assignment', async () => {
        const res = await httpReq(server, 'PATCH', '/api/university/assignments/ua-3',
            { headers: { Cookie: masterCookie() }, body: { completed: true } });
        assert.strictEqual(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
    });

    await test('POST /api/life/university/flashcards/:id/review — owner can review own card', async () => {
        const res = await httpReq(server, 'POST', '/api/life/university/flashcards/uf-2/review',
            { headers: { Cookie: userCookie() }, body: { ease: 2 } });
        assert.strictEqual(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
        assert.strictEqual(res.body.ok, true);
    });

    await test('POST /api/life/university/flashcards/:id/review — non-owner gets 404', async () => {
        const res = await httpReq(server, 'POST', '/api/life/university/flashcards/uf-3/review',
            { headers: { Cookie: userCookie() }, body: { ease: 2 } });
        assert.strictEqual(res.status, 404, `expected 404, got ${res.status}: ${JSON.stringify(res.body)}`);
    });

    await test('POST /api/life/university/flashcards/:id/review — no DB writes on cross-user rejection', async () => {
        resetSpies();
        await httpReq(server, 'POST', '/api/life/university/flashcards/uf-3/review',
            { headers: { Cookie: userCookie() }, body: { ease: 2 } });
        const writes = dbWrites.filter(w => w.op === 'update');
        assert.strictEqual(writes.length, 0, `unexpected writes: ${JSON.stringify(dbWrites)}`);
    });

    // ── Suite 14: intent.js canonical client + ownership ─────────────────────
    process.stdout.write('\nSuite 14 — intent.js canonical client and ownership\n\n');

    await test('routes/intent.js does not use createClient directly', () => {
        const fs = require('fs');
        const src = fs.readFileSync(require.resolve('../routes/intent.js'), 'utf8');
        assert.ok(!src.includes("require('@supabase/supabase-js')"), 'intent.js still imports supabase-js directly');
    });

    await test('routes/intent.js does not reference SUPABASE_SERVICE_ROLE_KEY directly', () => {
        const fs = require('fs');
        const src = fs.readFileSync(require.resolve('../routes/intent.js'), 'utf8');
        assert.ok(!src.includes('SUPABASE_SERVICE_ROLE_KEY'), 'intent.js still references service-role key directly');
    });

    await test('intent log_spiritual stamps server-derived human_id (USER)', async () => {
        resetSpies();
        _mockRuntimeResult = { result: { content: [{ type: 'text', text: JSON.stringify({
            intent: 'log_spiritual',
            params: { type: 'Meditation', duration_m: 15 },
            reply:  'Logged 15 min meditation',
        }) }] } };
        await httpReq(server, 'POST', '/api/intent/dispatch',
            { headers: { Cookie: userCookie() }, body: { text: 'meditate 15 mins' } });
        const w = dbWrites.find(d => d.table === 'apex_spiritual_sessions' && d.op === 'insert');
        assert.ok(w, 'no apex_spiritual_sessions insert recorded');
        assert.strictEqual(w.data.human_id, USER_UUID, `expected ${USER_UUID}, got ${w.data.human_id}`);
    });

    await test('intent log_spiritual — body params cannot override human_id', async () => {
        resetSpies();
        _mockRuntimeResult = { result: { content: [{ type: 'text', text: JSON.stringify({
            intent: 'log_spiritual',
            params: { type: 'Prayer', duration_m: 10, human_id: OTHER_UUID },
            reply:  'Logged',
        }) }] } };
        await httpReq(server, 'POST', '/api/intent/dispatch',
            { headers: { Cookie: userCookie() }, body: { text: 'pray for 10 mins' } });
        const w = dbWrites.find(d => d.table === 'apex_spiritual_sessions' && d.op === 'insert');
        assert.ok(w, 'no apex_spiritual_sessions insert recorded');
        assert.strictEqual(w.data.human_id, USER_UUID,
            `parsed params.human_id leaked into insert; got ${w.data.human_id}`);
    });

    await test('intent add_journal stamps server-derived human_id', async () => {
        resetSpies();
        _mockRuntimeResult = { result: { content: [{ type: 'text', text: JSON.stringify({
            intent: 'add_journal',
            params: { entry_text: 'Today was great', mood_score: 8 },
            reply:  'Logged',
        }) }] } };
        await httpReq(server, 'POST', '/api/intent/dispatch',
            { headers: { Cookie: userCookie() }, body: { text: 'journal: today was great' } });
        const w = dbWrites.find(d => d.table === 'apex_journal_entries' && d.op === 'insert');
        assert.ok(w, 'no apex_journal_entries insert recorded');
        assert.strictEqual(w.data.human_id, USER_UUID, `expected ${USER_UUID}, got ${w.data.human_id}`);
    });

    // ── Suite 15: Journal entry INSERT ownership + assignment complete PATCH ─────
    process.stdout.write('\nSuite 15 — Journal entry INSERT ownership and assignment complete\n\n');

    _mockRuntimeResult = null;

    await test('POST /api/journal/entries stamps server-derived human_id', async () => {
        resetSpies();
        await httpReq(server, 'POST', '/api/journal/entries',
            { headers: { Cookie: userCookie() }, body: { content: 'A good day', tags: [] } });
        const w = dbWrites.find(d => d.table === 'apex_journal_entries' && d.op === 'insert');
        assert.ok(w, 'no apex_journal_entries insert recorded');
        assert.strictEqual(w.data.human_id, USER_UUID, `expected ${USER_UUID}, got ${w.data.human_id}`);
    });

    await test('POST /api/journal/entries — client-supplied human_id in body is ignored', async () => {
        resetSpies();
        await httpReq(server, 'POST', '/api/journal/entries',
            { headers: { Cookie: userCookie() }, body: { content: 'Test', human_id: OTHER_UUID } });
        const w = dbWrites.find(d => d.table === 'apex_journal_entries' && d.op === 'insert');
        assert.ok(w, 'no apex_journal_entries insert recorded');
        assert.strictEqual(w.data.human_id, USER_UUID, `body human_id leaked; got ${w.data.human_id}`);
    });

    await test('POST /api/life/journal/entries stamps server-derived human_id', async () => {
        resetSpies();
        const res = await httpReq(server, 'POST', '/api/life/journal/entries',
            { headers: { Cookie: userCookie() }, body: { entry_text: 'Feeling good today' } });
        const w = dbWrites.find(d => d.table === 'apex_journal_entries' && d.op === 'insert');
        assert.ok(w, `no apex_journal_entries insert recorded; status ${res.status}: ${JSON.stringify(res.body)}`);
        assert.strictEqual(w.data.human_id, USER_UUID, `expected ${USER_UUID}, got ${w.data.human_id}`);
    });

    await test('POST /api/life/journal/entries — client-supplied human_id in body is ignored', async () => {
        resetSpies();
        await httpReq(server, 'POST', '/api/life/journal/entries',
            { headers: { Cookie: userCookie() }, body: { entry_text: 'Test', human_id: OTHER_UUID } });
        const w = dbWrites.find(d => d.table === 'apex_journal_entries' && d.op === 'insert');
        assert.ok(w, 'no apex_journal_entries insert recorded');
        assert.strictEqual(w.data.human_id, USER_UUID, `body human_id leaked; got ${w.data.human_id}`);
    });

    await test('PATCH /api/university/assignments/:id/complete — owner can complete own assignment', async () => {
        const res = await httpReq(server, 'PATCH', '/api/university/assignments/ua-2/complete',
            { headers: { Cookie: userCookie() }, body: { completed: true } });
        assert.strictEqual(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
        assert.strictEqual(res.body.ok, true);
    });

    await test('PATCH /api/university/assignments/:id/complete — non-owner gets 404', async () => {
        const res = await httpReq(server, 'PATCH', '/api/university/assignments/ua-3/complete',
            { headers: { Cookie: userCookie() }, body: { completed: true } });
        assert.strictEqual(res.status, 404, `expected 404, got ${res.status}: ${JSON.stringify(res.body)}`);
    });

    await test('PATCH /api/university/assignments/:id/complete — no DB writes on cross-owner rejection', async () => {
        resetSpies();
        await httpReq(server, 'PATCH', '/api/university/assignments/ua-3/complete',
            { headers: { Cookie: userCookie() }, body: { completed: true } });
        const writes = dbWrites.filter(w => w.op === 'update');
        assert.strictEqual(writes.length, 0, `unexpected writes: ${JSON.stringify(dbWrites)}`);
    });

    await test('PATCH /api/university/assignments/:id/complete — missing assignment returns 404', async () => {
        const res = await httpReq(server, 'PATCH', '/api/university/assignments/ua-999/complete',
            { headers: { Cookie: userCookie() }, body: { completed: true } });
        assert.strictEqual(res.status, 404, `expected 404, got ${res.status}: ${JSON.stringify(res.body)}`);
    });

    // ── Teardown ─────────────────────────────────────────────────────────────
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
