'use strict';
// HTTP CONNECT proxy with DNS-resolve-then-validate.
// Eliminates the TOCTOU window in hostname-string-only checks: we resolve DNS
// and validate the resulting IP before opening the TCP connection, so a DNS
// rebinding attack between check and connect cannot succeed.

const http = require('http');
const net  = require('net');
const dns  = require('dns').promises;

// ── IPv4 private/reserved ranges (32-bit unsigned integer pairs) ─────────────
const _V4_BLOCKED = [
    [0x00000000, 0x00FFFFFF],   // 0/8        unspecified
    [0x0A000000, 0x0AFFFFFF],   // 10/8       RFC-1918 private A
    [0x64400000, 0x647FFFFF],   // 100.64/10  CGN / shared address space (RFC 6598)
    [0x7F000000, 0x7FFFFFFF],   // 127/8      loopback
    [0xA9FE0000, 0xA9FEFFFF],   // 169.254/16 link-local / AWS IMDS
    [0xAC100000, 0xAC1FFFFF],   // 172.16/12  RFC-1918 private B
    [0xC0000200, 0xC00002FF],   // 192.0.2/24  TEST-NET-1 (RFC 5737)
    [0xC0A80000, 0xC0A8FFFF],   // 192.168/16 RFC-1918 private C
    [0xC6120000, 0xC613FFFF],   // 198.18/15  benchmarking (RFC 2544)
    [0xC6336400, 0xC63364FF],   // 198.51.100/24 TEST-NET-2 (RFC 5737)
    [0xCB007100, 0xCB0071FF],   // 203.0.113/24  TEST-NET-3 (RFC 5737)
    [0xE0000000, 0xEFFFFFFF],   // 224/4      multicast
    [0xF0000000, 0xFFFFFFFF],   // 240/4      reserved / limited broadcast
];

function _v4ToUint32(addr) {
    const p = addr.split('.');
    if (p.length !== 4) return null;
    const n = p.map(s => {
        // Reject octal (010) and hex (0x0a) — alternative representations that bypass naive checks
        if (/^0[0-9]/.test(s) || /^0x/i.test(s)) return -1;
        const v = Number(s);
        return (Number.isInteger(v) && v >= 0 && v <= 255) ? v : -1;
    });
    if (n.some(v => v < 0)) return null;
    return ((n[0] * 16777216) + (n[1] * 65536) + (n[2] * 256) + n[3]) >>> 0;
}

function _isBlockedV4(addr) {
    const n = _v4ToUint32(addr);
    if (n === null) return true; // fail-closed on parse error
    return _V4_BLOCKED.some(([lo, hi]) => n >= lo && n <= hi);
}

function _expandV6(addr) {
    const s = addr.startsWith('[') ? addr.slice(1, -1) : addr;
    const halves = s.split('::');
    if (halves.length > 2) return null;
    const left  = halves[0] ? halves[0].split(':') : [];
    const right = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    const full = [...left, ...Array(missing).fill('0'), ...right];
    if (full.length !== 8) return null;
    return full.map(g => g.padStart(4, '0').toLowerCase());
}

function _isBlockedV6(addr) {
    const s = addr.startsWith('[') ? addr.slice(1, -1) : addr;

    // IPv4-mapped  ::ffff:w.x.y.z  or  ::w.x.y.z
    const v4m = s.match(/^::(?:ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i);
    if (v4m) return _isBlockedV4(v4m[1]);

    // 6to4 2002:xxyy:zzww::/16 — IPv4 embedded in groups 1-2
    if (s.toLowerCase().startsWith('2002:')) {
        const g = _expandV6(s);
        if (g) {
            const hi = parseInt(g[1], 16);
            const lo = parseInt(g[2], 16);
            const v4 = `${(hi >> 8) & 0xFF}.${hi & 0xFF}.${(lo >> 8) & 0xFF}.${lo & 0xFF}`;
            if (_isBlockedV4(v4)) return true;
        }
    }

    const g = _expandV6(s);
    if (!g) return true; // fail-closed on parse failure
    const first = parseInt(g[0], 16);

    if (g.every(x => x === '0000')) return true;                   // :: unspecified
    if (g.slice(0, 7).every(x => x === '0000') && g[7] === '0001') return true; // ::1 loopback

    // IPv4-mapped  (0:0:0:0:0:ffff:xxyy:zzww) and deprecated IPv4-compat (0:0:0:0:0:0:xxyy:zzww)
    // — extract the embedded IPv4 from groups 6-7 and classify it.
    // The compact forms (::ffff:w.x.y.z, ::w.x.y.z) were caught above by regex;
    // this branch handles fully-expanded representations such as 0:0:0:0:0:ffff:7f00:1.
    if (g[0] === '0000' && g[1] === '0000' && g[2] === '0000' &&
        g[3] === '0000' && g[4] === '0000' &&
        (g[5] === 'ffff' || g[5] === '0000')) {
        const hi = parseInt(g[6], 16);
        const lo = parseInt(g[7], 16);
        const v4 = `${(hi >> 8) & 0xFF}.${hi & 0xFF}.${(lo >> 8) & 0xFF}.${lo & 0xFF}`;
        return _isBlockedV4(v4);
    }

    if ((first & 0xFE00) === 0xFC00) return true;                  // fc00::/7 unique-local
    if ((first & 0xFFC0) === 0xFE80) return true;                  // fe80::/10 link-local
    if ((first & 0xFF00) === 0xFF00) return true;                  // ff00::/8 multicast
    return false;
}

function isBlockedIP(addr) {
    if (net.isIPv4(addr)) return _isBlockedV4(addr);
    if (net.isIPv6(addr)) return _isBlockedV6(addr);
    return true; // unrecognized format — fail-closed
}

// ── DNS resolve + validate ────────────────────────────────────────────────────

async function _resolveValidate(hostname) {
    if (net.isIPv4(hostname) || net.isIPv6(hostname)) {
        if (isBlockedIP(hostname)) throw new Error(`Blocked IP: ${hostname}`);
        return hostname;
    }
    const addrs = [];
    const errs  = [];
    try { addrs.push(...await dns.resolve4(hostname)); } catch (e) { errs.push(e.code || e.message); }
    try { addrs.push(...await dns.resolve6(hostname)); } catch (e) { errs.push(e.code || e.message); }
    if (addrs.length === 0) throw new Error(`DNS resolution failed for ${hostname}: ${errs.join('; ')}`);
    const blocked = addrs.filter(isBlockedIP);
    if (blocked.length > 0) throw new Error(`Blocked: ${hostname} resolved to private address(es): ${blocked.join(', ')}`);
    return addrs[0]; // first validated address; TCP connects to numeric IP, not hostname
}

// ── Proxy server ──────────────────────────────────────────────────────────────

const _srv = http.createServer();

// HTTPS / WebSocket — CONNECT method establishes a tunnel
_srv.on('connect', (req, clientSocket, head) => {
    const authority = req.url || '';
    let host, port;
    // Handle IPv6 bracket notation: [::1]:443
    const bracketMatch = authority.match(/^\[(.+)\]:(\d+)$/);
    if (bracketMatch) {
        host = bracketMatch[1];
        port = parseInt(bracketMatch[2], 10);
    } else {
        const colon = authority.lastIndexOf(':');
        host = colon > -1 ? authority.slice(0, colon) : authority;
        port = colon > -1 ? (parseInt(authority.slice(colon + 1), 10) || 443) : 443;
    }

    _resolveValidate(host)
        .then(ip => {
            const srv = net.connect(port, ip, () => {
                clientSocket.write('HTTP/1.1 200 Connection established\r\n\r\n');
                if (head && head.length) srv.write(head);
                srv.pipe(clientSocket);
                clientSocket.pipe(srv);
            });
            srv.on('error', () => clientSocket.destroy());
            clientSocket.on('error', () => srv.destroy());
        })
        .catch(err => {
            console.warn(`[browser-proxy] SSRF blocked CONNECT ${host}: ${err.message}`);
            try { clientSocket.write('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'); } catch (_) {}
            clientSocket.destroy();
        });
});

// Plain HTTP through proxy — Chromium sends full URL as req.url
_srv.on('request', (req, res) => {
    let parsed;
    try { parsed = new URL(req.url); } catch {
        res.writeHead(400); res.end(); return;
    }
    const host = parsed.hostname;
    const port = parseInt(parsed.port || '80', 10);
    const reqPath = parsed.pathname + parsed.search;

    _resolveValidate(host)
        .then(ip => {
            const fwd = http.request(
                { host: ip, port, path: reqPath, method: req.method,
                  headers: { ...req.headers, host: parsed.host } },
                proxyRes => { res.writeHead(proxyRes.statusCode, proxyRes.headers); proxyRes.pipe(res); }
            );
            fwd.on('error', () => res.destroy());
            req.pipe(fwd);
        })
        .catch(err => {
            console.warn(`[browser-proxy] SSRF blocked HTTP ${host}: ${err.message}`);
            res.writeHead(403); res.end();
        });
});

// ── Lifecycle ─────────────────────────────────────────────────────────────────

let _port    = 0;
let _started = false;

async function start() {
    if (_started) return;
    await new Promise((resolve, reject) => {
        _srv.listen(0, '127.0.0.1', () => {
            _port    = _srv.address().port;
            _started = true;
            resolve();
        });
        _srv.once('error', reject);
    });
}

async function stop() {
    if (!_started) return;
    await new Promise(resolve => _srv.close(resolve));
    _started = false;
    _port    = 0;
}

function getPort()    { return _port; }
function getAddress() { return _started ? `http://127.0.0.1:${_port}` : null; }

module.exports = { start, stop, getPort, getAddress, isBlockedIP, resolveValidate: _resolveValidate };
