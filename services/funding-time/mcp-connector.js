'use strict';

// Supabase-backed token storage — survives Render deploys
const { getSupabaseClient } = require('../../lib/clients');
const { encrypt, decrypt }  = require('../../lib/credential-crypto');

const CRM_BASE       = 'https://crm-iota-two-48.vercel.app';
const INTEGRATION_ID = 'funding_time';

let _toolsCache   = null;
let _toolsCacheAt = 0;
const TOOLS_TTL   = 5 * 60 * 1000;

async function _loadCreds() {
    try {
        const { data, error } = await getSupabaseClient()
            .from('apex_integration_tokens')
            .select('*')
            .eq('integration', INTEGRATION_ID)
            .maybeSingle();
        if (error) { console.warn('[ft-mcp] load error:', error.message); return null; }
        if (!data)  return null;
        return {
            clientId:     data.client_id,
            accessToken:  data.access_enc  ? decrypt(data.access_enc)  : null,
            refreshToken: data.refresh_enc ? decrypt(data.refresh_enc) : null,
            expiresAt:    data.expires_at  || 0,
        };
    } catch (e) {
        console.warn('[ft-mcp] cred load failed:', e.message);
        return null;
    }
}

async function _writeCreds(clientId, accessToken, refreshToken, expiresIn) {
    const row = {
        integration:  INTEGRATION_ID,
        client_id:    clientId,
        access_enc:   encrypt(accessToken),
        refresh_enc:  refreshToken ? encrypt(refreshToken) : null,
        expires_at:   Date.now() + (expiresIn || 3600) * 1000,
        updated_at:   new Date().toISOString(),
    };
    const { error } = await getSupabaseClient()
        .from('apex_integration_tokens')
        .upsert(row, { onConflict: 'integration' });
    if (error) throw new Error('token save failed: ' + error.message);
}

async function _doRefresh() {
    const c = await _loadCreds();
    if (!c?.refreshToken) throw Object.assign(new Error('no_refresh_token'), { code: 'no_refresh_token' });
    const r = await fetch(`${CRM_BASE}/api/oauth/token`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body:    new URLSearchParams({
            grant_type:    'refresh_token',
            refresh_token: c.refreshToken,
            client_id:     c.clientId,
        }).toString(),
    });
    const d = await r.json();
    if (!r.ok || !d.access_token) throw new Error(d.error || 'refresh_failed');
    await _writeCreds(c.clientId, d.access_token, d.refresh_token || c.refreshToken, d.expires_in);
    return d.access_token;
}

async function getToken() {
    const c = await _loadCreds();
    if (!c?.accessToken) return null;
    if (Date.now() > c.expiresAt - 60_000) {
        try { return await _doRefresh(); } catch { return null; }
    }
    return c.accessToken;
}

async function callMcp(method, params = {}) {
    const token = await getToken();
    if (!token) throw Object.assign(new Error('not_authenticated'), { code: 'not_authenticated' });

    const r = await fetch(`${CRM_BASE}/api/mcp`, {
        method:  'POST',
        headers: {
            'Content-Type':         'application/json',
            'Authorization':        `Bearer ${token}`,
            'MCP-Protocol-Version': '2024-11-05',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const d = await r.json();
    if (d.error) throw Object.assign(new Error(d.error.message || 'mcp_error'), { mcpCode: d.error.code });
    return d.result;
}

async function listTools() {
    if (_toolsCache && Date.now() - _toolsCacheAt < TOOLS_TTL) return _toolsCache;
    const result  = await callMcp('tools/list');
    _toolsCache   = result?.tools || [];
    _toolsCacheAt = Date.now();
    return _toolsCache;
}

async function callTool(name, args = {}) {
    return callMcp('tools/call', { name, arguments: args });
}

async function status() {
    const c = await _loadCreds();
    if (!c?.accessToken) return { connected: false, reason: 'not_authenticated' };
    const needsRefresh = Date.now() > c.expiresAt - 60_000;
    return { connected: true, tokenState: needsRefresh ? 'needs_refresh' : 'valid', expiresAt: c.expiresAt };
}

async function saveTokens({ clientId, accessToken, refreshToken, expiresIn }) {
    await _writeCreds(clientId, accessToken, refreshToken, expiresIn);
    _toolsCache = null;
}

async function getClientId() {
    return (await _loadCreds())?.clientId || null;
}

module.exports = { callTool, listTools, getToken, status, saveTokens, getClientId, CRM_BASE };
