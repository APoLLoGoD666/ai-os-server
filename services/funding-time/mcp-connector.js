'use strict';

const path  = require('path');
const fs    = require('fs');
const { encrypt, decrypt } = require('../../lib/credential-crypto');

const CRM_BASE  = 'https://crm-iota-two-48.vercel.app';
const CRED_PATH = path.join(__dirname, '../../data/ft-credentials.json');

let _toolsCache     = null;
let _toolsCacheAt   = 0;
const TOOLS_TTL_MS  = 5 * 60 * 1000;

function _loadCreds() {
    try {
        if (!fs.existsSync(CRED_PATH)) return null;
        const raw = JSON.parse(fs.readFileSync(CRED_PATH, 'utf8'));
        return {
            clientId:     raw.clientId   || null,
            accessToken:  raw.access     ? decrypt(raw.access)  : null,
            refreshToken: raw.refresh    ? decrypt(raw.refresh) : null,
            expiresAt:    raw.expiresAt  || 0,
        };
    } catch (e) {
        console.warn('[ft-mcp] cred load failed:', e.message);
        return null;
    }
}

function _writeCreds(clientId, accessToken, refreshToken, expiresIn) {
    const payload = {
        clientId,
        access:    encrypt(accessToken),
        refresh:   refreshToken ? encrypt(refreshToken) : null,
        expiresAt: Date.now() + (expiresIn || 3600) * 1000,
    };
    fs.mkdirSync(path.dirname(CRED_PATH), { recursive: true });
    fs.writeFileSync(CRED_PATH, JSON.stringify(payload), { mode: 0o600 });
}

async function _doRefresh() {
    const c = _loadCreds();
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
    _writeCreds(c.clientId, d.access_token, d.refresh_token || c.refreshToken, d.expires_in);
    return d.access_token;
}

async function getToken() {
    const c = _loadCreds();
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
            'Content-Type':          'application/json',
            'Authorization':         `Bearer ${token}`,
            'MCP-Protocol-Version':  '2024-11-05',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const d = await r.json();
    if (d.error) throw Object.assign(new Error(d.error.message || 'mcp_error'), { mcpCode: d.error.code });
    return d.result;
}

async function listTools() {
    if (_toolsCache && Date.now() - _toolsCacheAt < TOOLS_TTL_MS) return _toolsCache;
    const result  = await callMcp('tools/list');
    _toolsCache   = result?.tools || [];
    _toolsCacheAt = Date.now();
    return _toolsCache;
}

async function callTool(name, args = {}) {
    return callMcp('tools/call', { name, arguments: args });
}

function status() {
    const c = _loadCreds();
    if (!c?.accessToken) return { connected: false, reason: 'not_authenticated' };
    const needsRefresh = Date.now() > c.expiresAt - 60_000;
    return { connected: true, tokenState: needsRefresh ? 'needs_refresh' : 'valid', expiresAt: c.expiresAt };
}

function saveTokens({ clientId, accessToken, refreshToken, expiresIn }) {
    _writeCreds(clientId, accessToken, refreshToken, expiresIn);
    _toolsCache = null;
}

function getClientId() {
    return _loadCreds()?.clientId || null;
}

module.exports = { callTool, listTools, getToken, status, saveTokens, getClientId, CRM_BASE };
