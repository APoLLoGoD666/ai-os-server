"use strict";
const router = require('express').Router();
const { createClient } = require('@supabase/supabase-js');
const _auth = require('../lib/app-auth');
const { requireMasterSession } = require('../lib/middleware');
const counter = require('../lib/counter');

const _sbClient = (() => { let c; return () => { if (!c) c = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY); return c; }; })();
function sb() { return _sbClient(); }

const _pkg = require('../package.json');

// GET /api/healthz — Kubernetes/Render liveness probe, no auth, synchronous, minimal payload
router.get('/healthz', (req, res) => {
    res.status(200).json({ ok: true });
});

/**
 * GET /api/version
 * Returns the running application version and Node.js runtime version.
 * No authentication required. Useful for deployment verification and
 * confirming which build is active in a given environment.
 *
 * Response: { version: string, node: string }
 *   - version: npm package version (falls back to "1.0.0" if env var unavailable)
 *   - node: Node.js runtime version string (e.g. "v20.11.0")
 */
router.get('/version', (req, res) => {
    res.status(200).json({
        ok: true,
        version: process.env.npm_package_version || '1.0.0',
        node: process.version
    });
});

// GET /api/status — public system diagnostics endpoint
router.get('/status', (req, res) => {
    try {
        res.json({
            ok: true,
            name: _pkg.name,
            version: _pkg.version,
            uptime: process.uptime()
        });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// GET /api/ping — lightweight health-check endpoint for monitoring
router.get('/ping', (req, res) => {
    try {
        res.json({ ok: true, timestamp: new Date().toISOString(), comment: 'Apex AI OS server active' });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// GET /api/ready — deployment readiness verification endpoint
router.get('/ready', (req, res) => {
    try {
        res.json({ ok: true, status: 'ready', timestamp: new Date().toISOString() });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// GET /api/metrics — request counter diagnostics
router.get('/metrics', (req, res) => {
    try {
        res.json({
            ok: true,
            totalRequests: counter.get(),
            timestamp: new Date().toISOString()
        });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// GET /api/memory-stats — authenticated heap usage diagnostics
router.get('/memory-stats', _auth, (req, res) => {
    try {
        const mem = process.memoryUsage();
        res.status(200).json({
            ok: true,
            heapUsed: mem.heapUsed,
            heapTotal: mem.heapTotal,
            external: mem.external
        });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// GET /api/info — authenticated system diagnostics endpoint
router.get('/info', _auth, (req, res) => {
    try {
        res.json({
            ok: true,
            node_version: process.version,
            platform: process.platform,
            timestamp: new Date().toISOString()
        });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// GET /api/uptime — process uptime in seconds
router.get('/uptime', (req, res) => {
    try {
        res.json({ ok: true, uptime: process.uptime() });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// GET /api/build-info — public operational diagnostics: Node.js version, platform, architecture
router.get('/build-info', (req, res) => {
    res.json({
        ok: true,
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch
    });
});

// GET /api/operations/clients
router.get('/operations/clients', _auth, async (req, res) => {
    try {
        const { data, error } = await sb()
            .from('apex_clients')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(50);
        if (error) return res.status(500).json({ ok: false, error: error.message });
        res.json({ ok: true, clients: data || [] });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// POST /api/operations/clients
router.post('/operations/clients', _auth, async (req, res) => {
    try {
        const { name, stage, value, contact_email, follow_up_date } = req.body || {};
        if (!name || !name.trim()) return res.status(400).json({ ok: false, error: 'name required' });
        if (contact_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact_email))
            return res.status(400).json({ ok: false, error: 'contact_email is not a valid email address' });
        if (value !== undefined && value !== null && isNaN(Number(value)))
            return res.status(400).json({ ok: false, error: 'value must be a number' });
        if (follow_up_date && !/^\d{4}-\d{2}-\d{2}$/.test(follow_up_date))
            return res.status(400).json({ ok: false, error: 'follow_up_date must be YYYY-MM-DD' });
        const { data, error } = await sb()
            .from('apex_clients')
            .insert({ name: name.trim(), stage: stage || 'qualifying', value: value != null ? Number(value) : null, contact_email: contact_email || null, follow_up_date: follow_up_date || null })
            .select()
            .single();
        if (error) return res.status(500).json({ ok: false, error: error.message });
        res.json({ ok: true, client: data });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// PATCH /api/operations/clients/:id
router.patch('/operations/clients/:id', _auth, async (req, res) => {
    try {
        const { stage, value, contact_email, follow_up_date } = req.body || {};
        const updates = {};
        if (stage !== undefined) updates.stage = stage;
        if (value !== undefined) updates.value = value;
        if (contact_email !== undefined) updates.contact_email = contact_email;
        if (follow_up_date !== undefined) updates.follow_up_date = follow_up_date;
        if (!Object.keys(updates).length) return res.status(400).json({ ok: false, error: 'No fields to update' });
        const { data, error } = await sb().from('apex_clients').update(updates).eq('id', req.params.id).select().single();
        if (error) return res.status(500).json({ ok: false, error: error.message });
        res.json({ ok: true, client: data });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// GET /api/operations/projects
router.get('/operations/projects', _auth, async (req, res) => {
    try {
        const { data, error } = await sb()
            .from('apex_projects')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(20);
        if (error) return res.status(500).json({ ok: false, error: error.message });
        res.json({ ok: true, projects: data || [] });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// GET /api/operations/documents
router.get('/operations/documents', _auth, async (req, res) => {
    try {
        const { data, error } = await sb()
            .from('apex_documents')
            .select('id,name,status,doc_type,created_at,updated_at')
            .order('created_at', { ascending: false })
            .limit(30);
        if (error) return res.status(500).json({ ok: false, error: error.message });
        res.json({ ok: true, documents: data || [] });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// GET /api/operations/proposals
router.get('/operations/proposals', _auth, async (req, res) => {
    try {
        const { data, error } = await sb()
            .from('apex_proposals')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(20);
        if (error) return res.status(500).json({ ok: false, error: error.message });
        res.json({ ok: true, proposals: data || [] });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// ── Migration runner ──────────────────────────────────────────────────────────
// POST /api/operations/migrations/run — apply one migration file by number
// Requires DATABASE_URL in Render env vars.
router.post('/operations/migrations/run', _auth, requireMasterSession, async (req, res) => {
    const { migration } = req.body || {};
    if (!migration) return res.status(400).json({ ok: false, error: 'migration number required (e.g. "042")' });

    if (!process.env.DATABASE_URL || process.env.DATABASE_URL.includes('[YOUR-PASSWORD]')) {
        return res.status(503).json({ ok: false, error: 'DATABASE_URL not configured. Set the real Supabase connection string in Render env vars.' });
    }

    // Find the migration file
    const fs   = require('fs');
    const path = require('path');
    const dir  = path.join(__dirname, '..', 'migrations');
    const files = fs.readdirSync(dir).filter(f => f.startsWith(migration) && f.endsWith('.sql'));
    if (!files.length) return res.status(404).json({ ok: false, error: `No migration file found starting with ${migration}` });
    const file = files[0];

    const { Pool } = require('pg');
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 30000 });
    try {
        const sql = fs.readFileSync(path.join(dir, file), 'utf8');
        await pool.query(sql);
        await pool.end();
        res.json({ ok: true, applied: file });
    } catch (e) {
        try { await pool.end(); } catch {}
        res.status(500).json({ ok: false, error: e.message, file });
    }
});

// GET /api/operations/migrations/list — list available migration files
router.get('/operations/migrations/list', _auth, (req, res) => {
    const fs   = require('fs');
    const path = require('path');
    try {
        const dir   = path.join(__dirname, '..', 'migrations');
        const files = fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
        res.json({ ok: true, migrations: files });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// GET /api/system/telemetry — live pipeline + cost + memory telemetry for Council audit
router.get('/system/telemetry', _auth, async (req, res) => {
    try {
        const now = new Date();
        const since24h = new Date(now - 86400000).toISOString();
        const since7d  = new Date(now - 7 * 86400000).toISOString();

        // ── Agent pipeline stats ──────────────────────────────────────────────
        const [runs24h, runs7d, tasks] = await Promise.all([
            sb().from('apex_agent_runs')
                .select('success,duration_ms,cost_usd,agent_name,domain,model_used')
                .gte('created_at', since24h),
            sb().from('apex_agent_runs')
                .select('success,cost_usd,agent_name')
                .gte('created_at', since7d),
            sb().from('apex_tasks')
                .select('status')
                .limit(500)
        ]);

        const r24 = runs24h.data || [];
        const r7d = runs7d.data  || [];
        const taskRows = tasks.data || [];

        const successRate24h = r24.length ? Math.round(r24.filter(r => r.success).length / r24.length * 100) : null;
        const successRate7d  = r7d.length ? Math.round(r7d.filter(r => r.success).length / r7d.length * 100) : null;
        const avgDurationMs  = r24.length ? Math.round(r24.reduce((s, r) => s + (r.duration_ms || 0), 0) / r24.length) : null;
        const costUsd24h     = r24.reduce((s, r) => s + (r.cost_usd || 0), 0);
        const costUsd7d      = r7d.reduce((s, r) => s + (r.cost_usd || 0), 0);

        // Unique agents active in 24h
        const activeAgents24h = [...new Set(r24.map(r => r.agent_name).filter(Boolean))];
        // Domains active in 24h
        const activeDomains24h = [...new Set(r24.map(r => r.domain).filter(Boolean))];
        // Models used
        const models24h = r24.reduce((acc, r) => { if (r.model_used) acc[r.model_used] = (acc[r.model_used] || 0) + 1; return acc; }, {});

        // Task breakdown
        const taskBreakdown = taskRows.reduce((acc, t) => { acc[t.status || 'unknown'] = (acc[t.status || 'unknown'] || 0) + 1; return acc; }, {});

        // ── Process memory ────────────────────────────────────────────────────
        const mem = process.memoryUsage();
        const memMb = {
            rss:       Math.round(mem.rss / 1048576),
            heapUsed:  Math.round(mem.heapUsed / 1048576),
            heapTotal: Math.round(mem.heapTotal / 1048576)
        };

        // ── Supabase connectivity latency ─────────────────────────────────────
        const sbStart = Date.now();
        let sbLatencyMs = null, sbOk = false;
        try {
            await sb().from('apex_agent_runs').select('task_id').limit(1);
            sbLatencyMs = Date.now() - sbStart;
            sbOk = true;
        } catch (_) { sbLatencyMs = null; }

        res.json({
            ok: true,
            timestamp: now.toISOString(),
            pipeline: {
                runs_24h:       r24.length,
                runs_7d:        r7d.length,
                success_rate_24h_pct: successRate24h,
                success_rate_7d_pct:  successRate7d,
                avg_duration_ms:      avgDurationMs,
                active_agents_24h:    activeAgents24h,
                active_domains_24h:   activeDomains24h,
                models_used_24h:      models24h
            },
            cost: {
                usd_24h: Math.round(costUsd24h * 10000) / 10000,
                usd_7d:  Math.round(costUsd7d  * 10000) / 10000
            },
            tasks: taskBreakdown,
            memory: {
                process_rss_mb:  memMb.rss,
                heap_used_mb:    memMb.heapUsed,
                heap_total_mb:   memMb.heapTotal
            },
            supabase: {
                ok:         sbOk,
                latency_ms: sbLatencyMs
            },
            server: {
                uptime_s:    Math.round(process.uptime()),
                node_version: process.version
            }
        });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

module.exports = router;