'use strict';

// funding-time.js — sub-prefix /funding-time/ (auto-mounted at /api/funding-time/)
// Read-only CRM integration via OAuth 2.0 PKCE + MCP connector

const router = require('express').Router();
const crypto = require('crypto');
const _auth  = require('../lib/app-auth');

function _crm() {
    try { return require('../services/funding-time/mcp-connector'); }
    catch (e) { console.warn('[funding-time] connector load failed:', e.message); return null; }
}

const _pkce   = new Map(); // state → { verifier, clientId }; TTL 10 min
const BASE_URL    = () => process.env.APEX_BASE_URL || 'http://localhost:3000';
const REDIRECT_URI = () => `${BASE_URL()}/api/funding-time/oauth/callback`;

// ── GET /api/funding-time/status ────────────────────────────────────────────
router.get('/funding-time/status', _auth, async (req, res) => {
    const crm = _crm();
    if (!crm) return res.json({ ok: true, connected: false, reason: 'connector_unavailable' });
    try {
        const s = await crm.status();
        res.json({ ok: true, ...s });
    } catch (e) {
        res.json({ ok: true, connected: false, reason: e.message });
    }
});

// ── GET /api/funding-time/tools ─────────────────────────────────────────────
router.get('/funding-time/tools', _auth, async (req, res) => {
    const crm = _crm();
    if (!crm) return res.status(503).json({ ok: false, error: 'connector_unavailable' });
    try {
        const tools = await crm.listTools();
        res.json({ ok: true, tools });
    } catch (e) {
        res.status(e.code === 'not_authenticated' ? 401 : 500).json({ ok: false, error: e.message, code: e.code });
    }
});

// ── GET /api/funding-time/raw?tool=<name> (debug — raw MCP result) ──────────
router.get('/funding-time/raw', _auth, async (req, res) => {
    const crm = _crm();
    if (!crm) return res.status(503).json({ ok: false, error: 'connector_unavailable' });
    const { tool, args } = req.query;
    if (!tool) return res.status(400).json({ ok: false, error: 'tool param required' });
    try {
        const parsedArgs = args ? JSON.parse(args) : {};
        const result = await crm.callTool(tool, parsedArgs);
        res.json({ ok: true, tool, args: parsedArgs, raw: result });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message, code: e.code });
    }
});

// ── GET /api/funding-time/data?view=summary|deals|funded|contacts|companies|tasks|lenders ──
router.get('/funding-time/data', _auth, async (req, res) => {
    const crm = _crm();
    if (!crm) return res.status(503).json({ ok: false, error: 'connector_unavailable' });
    const { view = 'summary' } = req.query;
    try {
        if (view === 'deals') {
            const result = await crm.callTool('list_live_deals', {});
            const DEAL_KEYS = ['deals','live_deals','chases','opportunities','applications','cases','records','items','results','data'];
            const deals = _extractArray(result, DEAL_KEYS).length ? _extractArray(result, DEAL_KEYS) : _extractAny(result);
            console.log('[ft] list_live_deals raw keys:', JSON.stringify(Object.keys(_parseMcpPayload(result)||{})));
            console.log('[ft] list_live_deals returned', deals.length, 'deals');
            return res.json({ ok: true, deals });
        }

        if (view === 'funded') {
            const result = await crm.callTool('list_funded_deals', {});
            const deals = _extractArray(result, ['deals', 'items', 'results', 'data']) || _extractAny(result);
            console.log('[ft] list_funded_deals returned', deals.length, 'deals');
            return res.json({ ok: true, deals });
        }

        if (view === 'tasks') {
            const result = await crm.callTool('list_tasks', { everyone: true });
            const tasks = _extractArray(result, ['tasks', 'diary', 'chases', 'activities', 'items', 'results', 'data']) || _extractAny(result);
            console.log('[ft] list_tasks returned', tasks.length, 'tasks');
            return res.json({ ok: true, tasks });
        }

        if (view === 'clients') {
            const result = await crm.callTool('rank_clients', { limit: 100 });
            const clients = _extractAny(result);
            console.log('[ft] rank_clients returned', clients.length, 'clients');
            return res.json({ ok: true, clients });
        }

        if (view === 'contacts') {
            const result = await crm.callTool('rank_clients', { limit: 100 });
            const contacts = _extractAny(result);
            return res.json({ ok: true, contacts });
        }

        if (view === 'lenders') {
            const result = await crm.callTool('list_lenders', {});
            const lenders = _extractAny(result);
            console.log('[ft] list_lenders returned', lenders.length, 'lenders');
            return res.json({ ok: true, lenders });
        }

        if (view === 'companies') {
            const DEAL_KEYS = ['deals','live_deals','chases','opportunities','applications','cases','records','items','results','data'];
            const TASK_KEYS = ['tasks','diary','chases','activities','items','results','data'];
            const [liveRes, fundedRes, tasksRes] = await Promise.allSettled([
                crm.callTool('list_live_deals', {}),
                crm.callTool('list_funded_deals', {}),
                crm.callTool('list_tasks', { everyone: true }),
            ]);
            const _exD = r => { const a = _extractArray(r, DEAL_KEYS); return a.length ? a : _extractAny(r); };
            const _exT = r => { const a = _extractArray(r, TASK_KEYS); return a.length ? a : _extractAny(r); };
            const liveDeals   = liveRes.status   === 'fulfilled' ? _exD(liveRes.value)   : [];
            const fundedDeals = fundedRes.status === 'fulfilled' ? _exD(fundedRes.value) : [];
            const tasks       = tasksRes.status  === 'fulfilled' ? _exT(tasksRes.value)  : [];
            console.log('[ft] view=companies raw: liveDeals='+liveDeals.length+' funded='+fundedDeals.length+' tasks='+tasks.length);
            if (liveRes.status === 'fulfilled') console.log('[ft] live_deals raw keys:', JSON.stringify(Object.keys(_parseMcpPayload(liveRes.value)||{})));

            const _norm = n => (n || '').trim().toUpperCase();
            const coMap = {};
            const _getOrCreate = (id, name) => {
                const key = id || _norm(name); if (!key) return null;
                if (!coMap[key]) coMap[key] = { id: id || null, name: name || '', live_deals: [], funded_deals: [], tasks: [] };
                const co = coMap[key];
                if (!co.name && name) co.name = name;
                if (!co.id && id) co.id = id;
                return co;
            };
            for (const d of liveDeals) {
                const co = _getOrCreate(d.company_id, (d.company && d.company.name) || d.company_name || '');
                if (co) co.live_deals.push(d);
            }
            for (const d of fundedDeals) {
                const co = _getOrCreate(d.company_id, (d.companies && d.companies.name) || d.company_name || '');
                if (co) co.funded_deals.push(d);
            }
            const unlinked_tasks = [];
            for (const t of tasks) {
                const id = t.company_id, name = (t.companies && t.companies.name) || '';
                if (!id && !name) { unlinked_tasks.push(t); continue; }
                const co = _getOrCreate(id, name);
                if (co) co.tasks.push(t);
            }
            const companies = Object.values(coMap).map(co => {
                const hasLive = co.live_deals.length > 0, hasFunded = co.funded_deals.length > 0;
                const status = hasLive ? 'active' : (hasFunded ? 'past_client' : 'prospect');
                const pipeline_value   = co.live_deals.reduce((s,d)=>s+(parseFloat(d.value||d.amount)||0),0);
                const total_funded     = co.funded_deals.reduce((s,d)=>s+(parseFloat(d.amount||d.value)||0),0);
                const overdue_task_count = co.tasks.filter(t=>t.due_at && new Date(t.due_at)<new Date()).length;
                const sorted_tasks = co.tasks.slice().sort((a,b)=>new Date(a.due_at||0)-new Date(b.due_at||0));
                const next_task = sorted_tasks[0]||null;
                return { ...co, status, pipeline_value, total_funded, overdue_task_count, next_task };
            });
            companies.sort((a,b)=>{
                const ord={active:0,past_client:1,prospect:2};
                if (ord[a.status]!==ord[b.status]) return ord[a.status]-ord[b.status];
                if (a.status==='active') {
                    const ac=Math.min(...a.live_deals.map(d=>new Date(d.close_date||'9999').getTime()));
                    const bc=Math.min(...b.live_deals.map(d=>new Date(d.close_date||'9999').getTime()));
                    return ac-bc;
                }
                if (a.status==='past_client') {
                    const al=Math.max(...a.funded_deals.map(d=>new Date(d.close_date||0).getTime()));
                    const bl=Math.max(...b.funded_deals.map(d=>new Date(d.close_date||0).getTime()));
                    return bl-al;
                }
                const an=a.next_task?new Date(a.next_task.due_at||'9999').getTime():Infinity;
                const bn=b.next_task?new Date(b.next_task.due_at||'9999').getTime():Infinity;
                return an-bn;
            });
            console.log('[ft] view=companies: active='+companies.filter(c=>c.status==='active').length+' past='+companies.filter(c=>c.status==='past_client').length+' prospect='+companies.filter(c=>c.status==='prospect').length+' unlinked='+unlinked_tasks.length);
            return res.json({ ok: true, companies, unlinked_tasks });
        }

        if (view === 'company') {
            const { id } = req.query;
            if (!id) return res.status(400).json({ ok: false, error: 'id required' });
            const result = await crm.callTool('get_company', { id });
            const p = _parseMcpPayload(result);
            return res.json({ ok: true, company: p });
        }

        // summary: parallel fetch of live deals + funded + tasks + lenders
        const summary = { last_sync: new Date().toISOString() };
        await Promise.allSettled([
            crm.callTool('list_live_deals', {}).then(r => {
                const deals = _extractArray(r, ['deals', 'items', 'results', 'data']);
                summary.total_live_deals   = deals.length;
                summary.pipeline_value     = deals.reduce((s, d) => s + (parseFloat(d.amount || d.value) || 0), 0);
                summary.deals_by_stage     = deals.reduce((acc, d) => {
                    const stage = (d.stage || d.status || 'unknown').toLowerCase();
                    acc[stage] = (acc[stage] || 0) + 1;
                    return acc;
                }, {});
            }).catch(() => {}),

            crm.callTool('list_funded_deals', {}).then(r => {
                const funded = _extractArray(r, ['deals', 'items', 'results', 'data']);
                const f2 = funded.length ? funded : _extractAny(r);
                summary.total_funded_deals = f2.length;
                summary.funded_value       = f2.reduce((s, d) => s + (parseFloat(d.amount || d.value) || 0), 0);
            }).catch(() => {}),

            crm.callTool('list_tasks', { everyone: true }).then(r => {
                const tasks = _extractArray(r, ['tasks', 'diary', 'chases', 'activities', 'items', 'results', 'data']);
                const t2 = tasks.length ? tasks : _extractAny(r);
                summary.total_tasks     = t2.length;
                summary.overdue_tasks   = t2.filter(t => t.overdue || (t.due_date && new Date(t.due_date) < new Date())).length;
            }).catch(() => {}),

            crm.callTool('list_lenders', {}).then(r => {
                const l = _extractAny(r);
                summary.total_lenders = l.length;
            }).catch(() => {}),
        ]);
        res.json({ ok: true, summary });
    } catch (e) {
        const status = e.code === 'not_authenticated' ? 401 : 500;
        res.status(status).json({ ok: false, error: e.message, reason: e.code });
    }
});

// ── GET /api/funding-time/oauth/start ────────────────────────────────────────
router.get('/funding-time/oauth/start', _auth, async (req, res) => {
    const crm = _crm();
    if (!crm) return res.status(503).send('Connector unavailable');
    try {
        let clientId = await crm.getClientId();
        if (!clientId) {
            const regRes = await fetch(`${crm.CRM_BASE}/api/oauth/register`, {
                method:  'POST',
                headers: { 'Content-Type': 'application/json' },
                body:    JSON.stringify({
                    redirect_uris:              [REDIRECT_URI()],
                    client_name:                'APEX AI OS',
                    token_endpoint_auth_method: 'none',
                }),
            });
            if (!regRes.ok) {
                const txt = await regRes.text();
                console.error('[funding-time/oauth/start] registration failed:', txt);
                return res.status(500).send('Client registration failed');
            }
            const reg = await regRes.json();
            clientId = reg.client_id;
            if (!clientId) return res.status(500).send('No client_id returned from CRM registration');
        }

        const verifier  = crypto.randomBytes(32).toString('base64url');
        const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
        const state     = crypto.randomBytes(16).toString('hex');
        _pkce.set(state, { verifier, clientId });
        setTimeout(() => _pkce.delete(state), 10 * 60 * 1000);

        const url = new URL(`${crm.CRM_BASE}/oauth/authorize`);
        url.searchParams.set('response_type',          'code');
        url.searchParams.set('client_id',              clientId);
        url.searchParams.set('redirect_uri',           REDIRECT_URI());
        url.searchParams.set('scope',                  'crm');
        url.searchParams.set('code_challenge',         challenge);
        url.searchParams.set('code_challenge_method',  'S256');
        url.searchParams.set('state',                  state);

        res.redirect(url.toString());
    } catch (e) {
        console.error('[funding-time/oauth/start]', e.message);
        res.status(500).send('OAuth start failed: ' + e.message);
    }
});

// ── GET /api/funding-time/oauth/callback ─────────────────────────────────────
router.get('/funding-time/oauth/callback', async (req, res) => {
    const { code, state, error } = req.query;
    if (error) return res.redirect(`/?ft_error=${encodeURIComponent(error)}#business`);
    if (!code || !state) return res.status(400).send('Missing code or state parameter');

    const pkce = _pkce.get(String(state));
    if (!pkce) return res.status(400).send('State not found — session may have expired. Please try connecting again.');
    _pkce.delete(String(state));

    const crm = _crm();
    if (!crm) return res.status(503).send('Connector unavailable');

    try {
        const tokenRes = await fetch(`${crm.CRM_BASE}/api/oauth/token`, {
            method:  'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body:    new URLSearchParams({
                grant_type:    'authorization_code',
                code,
                redirect_uri:  REDIRECT_URI(),
                client_id:     pkce.clientId,
                code_verifier: pkce.verifier,
            }).toString(),
        });
        const d = await tokenRes.json();
        if (!tokenRes.ok || !d.access_token) {
            console.error('[funding-time/oauth/callback] token exchange failed:', d);
            return res.status(500).send('Token exchange failed: ' + (d.error_description || d.error || 'unknown'));
        }
        await crm.saveTokens({
            clientId:     pkce.clientId,
            accessToken:  d.access_token,
            refreshToken: d.refresh_token || null,
            expiresIn:    d.expires_in,
        });
        console.log('[funding-time] OAuth complete — token stored');
        res.redirect('/?ft_connected=1#business');
    } catch (e) {
        console.error('[funding-time/oauth/callback]', e.message);
        res.status(500).send('OAuth callback error: ' + e.message);
    }
});

// ── POST /api/funding-time/action — write proxy (whitelisted tools only) ─────
router.post('/funding-time/action', _auth, async (req, res) => {
    const crm = _crm();
    if (!crm) return res.status(503).json({ ok: false, error: 'connector_unavailable' });
    const { tool, args } = req.body || {};
    const ALLOWED = ['complete_task', 'update_deal', 'add_task', 'add_note', 'create_deal'];
    if (!tool || !ALLOWED.includes(tool)) return res.status(400).json({ ok: false, error: 'invalid_tool' });
    try {
        const result = await crm.callTool(tool, args || {});
        let message = null;
        if (result && result.content) {
            for (const c of result.content) { if (c.type === 'text') { message = c.text; break; } }
        }
        res.json({ ok: true, tool, result: message || result });
    } catch (e) {
        const status = e.code === 'not_authenticated' ? 401 : 500;
        res.status(status).json({ ok: false, error: e.message, code: e.code });
    }
});

// ── helpers ──────────────────────────────────────────────────────────────────

// _parseMcpPayload: unwrap MCP result.content[0].text → parsed object or array
function _parseMcpPayload(result) {
    if (!result) return null;
    if (result.content && Array.isArray(result.content)) {
        for (const c of result.content) {
            if (c.type === 'text') {
                try { return JSON.parse(c.text); } catch {}
                return c.text; // return raw string as fallback
            }
        }
    }
    return result;
}

// _extractArray: keyed lookup in MCP result
function _extractArray(result, keys) {
    const p = _parseMcpPayload(result);
    if (!p) return [];
    if (Array.isArray(p)) return p;
    for (const k of keys) { if (Array.isArray(p[k])) return p[k]; }
    // fallback: original result object
    for (const k of keys) { if (Array.isArray(result[k])) return result[k]; }
    if (Array.isArray(result)) return result;
    return [];
}

// _extractAny: find the largest array anywhere in the result — searches 2 levels deep
function _extractAny(result) {
    const p = _parseMcpPayload(result);
    if (!p) return [];
    if (Array.isArray(p)) return p;
    if (typeof p === 'object') {
        let best = [];
        for (const v of Object.values(p)) {
            if (Array.isArray(v) && v.length > best.length) best = v;
            // one level deeper
            else if (v && typeof v === 'object' && !Array.isArray(v)) {
                for (const v2 of Object.values(v)) {
                    if (Array.isArray(v2) && v2.length > best.length) best = v2;
                }
            }
        }
        if (best.length) return best;
    }
    return [];
}

module.exports = router;
