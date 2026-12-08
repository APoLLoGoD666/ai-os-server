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
            return res.json({ ok: true, deals: _extractArray(result, ['deals', 'items', 'results', 'data']) });
        }

        if (view === 'funded') {
            const result = await crm.callTool('list_funded_deals', {});
            return res.json({ ok: true, deals: _extractArray(result, ['deals', 'items', 'results', 'data']) });
        }

        if (view === 'tasks') {
            const result = await crm.callTool('list_tasks', { everyone: true });
            return res.json({ ok: true, tasks: _extractArray(result, ['tasks', 'diary', 'chases', 'activities', 'items', 'results', 'data']) });
        }

        if (view === 'contacts') {
            const result = await crm.callTool('search_crm', { text: '' });
            const all    = _extractArray(result, ['contacts', 'clients', 'results', 'items', 'data']);
            return res.json({ ok: true, contacts: all.filter(r => r.type === 'contact' || r.record_type === 'contact' || (!r.type && !r.record_type)) });
        }

        if (view === 'companies') {
            const result = await crm.callTool('search_crm', { text: '' });
            const all    = _extractArray(result, ['companies', 'results', 'items', 'data']);
            return res.json({ ok: true, companies: all.filter(r => r.type === 'company' || r.record_type === 'company') });
        }

        if (view === 'lenders') {
            const result = await crm.callTool('list_lenders', {});
            return res.json({ ok: true, lenders: _extractArray(result, ['lenders', 'items', 'results', 'data']) });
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
                summary.total_funded_deals = funded.length;
                summary.funded_value       = funded.reduce((s, d) => s + (parseFloat(d.amount || d.value) || 0), 0);
            }).catch(() => {}),

            crm.callTool('list_tasks', { everyone: true }).then(r => {
                const tasks = _extractArray(r, ['tasks', 'diary', 'chases', 'activities', 'items', 'results', 'data']);
                summary.total_tasks     = tasks.length;
                summary.overdue_tasks   = tasks.filter(t => t.overdue || (t.due_date && new Date(t.due_date) < new Date())).length;
            }).catch(() => {}),

            crm.callTool('list_lenders', {}).then(r => {
                summary.total_lenders = _extractArray(r, ['lenders', 'items', 'results', 'data']).length;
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

// ── helpers ──────────────────────────────────────────────────────────────────
function _extractArray(result, keys) {
    if (!result) return [];
    // MCP tool results arrive in result.content[0].text as JSON string
    if (result.content && Array.isArray(result.content)) {
        for (const c of result.content) {
            if (c.type === 'text') {
                try {
                    const p = JSON.parse(c.text);
                    for (const k of keys) { if (Array.isArray(p[k])) return p[k]; }
                    if (Array.isArray(p)) return p;
                } catch {}
            }
        }
    }
    for (const k of keys) { if (Array.isArray(result[k])) return result[k]; }
    if (Array.isArray(result)) return result;
    return [];
}

module.exports = router;
