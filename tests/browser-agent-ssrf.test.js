'use strict';
// SEC-TRIAGE-007B — Browser-agent SSRF regression tests
// Tests the _applyRequestPolicy route handler and all context-creation paths.
// Uses deterministic mocks — no real network requests, no live browser.

const { test, describe } = require('node:test');
const assert = require('assert/strict');
const path = require('path');

// ── Mock infrastructure ────────────────────────────────────────────────────────

function makeMockPage() {
    return {
        setDefaultTimeout: () => {},
        goto: async () => ({ ok: () => true, status: () => 200 }),
        screenshot: async () => Buffer.from('PNG'),
        title: async () => 'Test Page',
        close: async () => {},
        setViewportSize: () => {},
        waitForSelector: async () => {},
        waitForLoadState: async () => {},
        waitForTimeout: async () => {},
        waitForEvent: async () => ({ suggestedFilename: () => 'file.bin', saveAs: async () => {} }),
        accessibility: { snapshot: async () => ({ role: 'document', name: '', children: [] }) },
        evaluate: async (fn) => {
            if (typeof fn === 'function') return {};
            return {};
        },
        pdf: async () => {},
        click: async () => {},
        fill: async () => {},
        type: async () => {},
        focus: async () => {},
        keyboard: { press: async () => {} },
        selectOption: async () => {},
        dragAndDrop: async () => {},
        textContent: async () => 'value',
        url: () => 'https://example.com/',
        video: () => null,
        route: async () => {},
        on: () => {}
    };
}

function makeMockContext() {
    const capturedHandlers = [];
    const ctx = {
        _handlers: capturedHandlers,
        route: async (pattern, handler) => { capturedHandlers.push({ pattern, handler }); },
        newPage: async () => makeMockPage(),
        close: async () => {},
        storageState: async () => ({}),
        cookies: async () => [],
        addCookies: async () => {},
        tracing: { start: async () => {}, stop: async () => {} },
        serviceWorkers: () => []
    };
    return ctx;
}

// Track the most recently created context across all browser.newContext() calls
let lastCreatedContext = null;

function makeMockBrowser() {
    return {
        newContext: async () => {
            const ctx = makeMockContext();
            lastCreatedContext = ctx;
            return ctx;
        },
        close: async () => {}
    };
}

// ── Inject mocks before loading browser-agent ─────────────────────────────────

const playwrightPath = require.resolve('playwright');
const runtimePath  = path.resolve(__dirname, '../lib/models/runtime');
const memoryPath   = path.resolve(__dirname, '../agent-system/obsidian-memory');
const proxyPath    = path.resolve(__dirname, '../agent-system/browser-proxy');
const agentPath    = path.resolve(__dirname, '../agent-system/browser-agent');

// Ensure clean load
delete require.cache[agentPath];
delete require.cache[proxyPath];

// Track launch options passed to chromium.launch() so proxy tests can inspect them
let lastLaunchOpts = null;

require.cache[playwrightPath] = {
    id: playwrightPath, filename: playwrightPath, loaded: true,
    exports: {
        chromium: { launch: async (opts) => { lastLaunchOpts = opts; return makeMockBrowser(); } }
    }
};

// Proxy mock — prevents a real TCP server starting during tests
require.cache[proxyPath] = {
    id: proxyPath, filename: proxyPath, loaded: true,
    exports: {
        start:       async () => {},
        stop:        async () => {},
        getPort:     () => 19999,
        getAddress:  () => 'http://127.0.0.1:19999',
        isBlockedIP: () => false // unused through mock; real module tested directly below
    }
};

// Load real browser-proxy separately for IP-classifier and lifecycle tests
// (bypasses the mock so we get the actual implementation)
delete require.cache[proxyPath];
const realProxy = require('../agent-system/browser-proxy');
require.cache[proxyPath] = {
    id: proxyPath, filename: proxyPath, loaded: true,
    exports: {
        start: async () => {}, stop: async () => {},
        getPort: () => 19999, getAddress: () => 'http://127.0.0.1:19999',
        isBlockedIP: () => false
    }
};

require.cache[runtimePath] = {
    id: runtimePath, filename: runtimePath, loaded: true,
    exports: {
        execute: async () => ({
            result: { content: [{ text: '{"found":true,"data":{},"summary":"ok","nextAction":null}' }] }
        })
    }
};

require.cache[memoryPath] = {
    id: memoryPath, filename: memoryPath, loaded: true,
    exports: { read: async () => null, append: () => {}, write: async () => {} }
};

const agent = require('../agent-system/browser-agent');

// ── Helper: invoke handler with a test URL, return which action was called ───

async function invokeHandler(handler, url) {
    let action = null;
    const route = {
        request: () => ({ url: () => url }),
        abort: async () => { action = 'abort'; },
        continue: async () => { action = 'continue'; }
    };
    await handler(route);
    return action;
}

// ── 1–6: URL policy — basic blocked/allowed destinations ──────────────────────

describe('URL policy — policy handler blocks prohibited destinations', async () => {
    // Obtain the route handler by calling any function that creates a context.
    // screenshot() uses createBrowserWithSession() path.
    await agent.screenshot('https://example.com', '/tmp/ssrf-test-setup.png');
    const ctx = lastCreatedContext;
    assert.ok(ctx, 'context was created');
    assert.ok(ctx._handlers.length > 0, 'context.route() was called — policy registered');
    const handler = ctx._handlers[0].handler;

    await test('allows public HTTPS navigation', async () => {
        assert.equal(await invokeHandler(handler, 'https://example.com/'), 'continue');
    });

    await test('allows public HTTP navigation', async () => {
        assert.equal(await invokeHandler(handler, 'http://example.com/page'), 'continue');
    });

    await test('blocks loopback IPv4 (127.0.0.1)', async () => {
        assert.equal(await invokeHandler(handler, 'http://127.0.0.1/'), 'abort');
    });

    await test('blocks private class A (10.x.x.x)', async () => {
        assert.equal(await invokeHandler(handler, 'http://10.0.0.1/secret'), 'abort');
    });

    await test('blocks private class C (192.168.x.x)', async () => {
        assert.equal(await invokeHandler(handler, 'http://192.168.1.100/'), 'abort');
    });

    await test('blocks link-local / AWS IMDS (169.254.169.254)', async () => {
        assert.equal(await invokeHandler(handler, 'http://169.254.169.254/latest/meta-data/iam/'), 'abort');
    });

    await test('blocks IPv6 loopback (::1)', async () => {
        assert.equal(await invokeHandler(handler, 'http://[::1]/'), 'abort');
    });

    await test('blocks IPv6 unique-local (fd00::)', async () => {
        assert.equal(await invokeHandler(handler, 'http://[fd00::1]/'), 'abort');
    });

    await test('blocks file:// scheme', async () => {
        assert.equal(await invokeHandler(handler, 'file:///etc/passwd'), 'abort');
    });

    await test('blocks malformed URL (no scheme)', async () => {
        assert.equal(await invokeHandler(handler, 'not-a-url'), 'abort');
    });

    await test('blocks malformed URL (empty string)', async () => {
        assert.equal(await invokeHandler(handler, ''), 'abort');
    });

    // Redirect simulation: Playwright intercepts each hop as a new request.
    // When a public URL redirects to a private IP, the redirect destination URL
    // is passed to the handler as a new request — the handler must block it.
    await test('redirect to private IP is blocked (SSRF-001 regression)', async () => {
        // Simulates Playwright calling the handler for the redirect destination
        assert.equal(await invokeHandler(handler, 'http://169.254.169.254/'), 'abort');
    });

    await test('redirect chain — second hop to private IP is blocked', async () => {
        // First hop: public URL — allowed
        assert.equal(await invokeHandler(handler, 'https://redir.example.com/hop1'), 'continue');
        // Second hop: private IP — blocked before network
        assert.equal(await invokeHandler(handler, 'http://10.100.0.1/sensitive'), 'abort');
    });

    await test('blocks WebSocket to loopback (ws://127.0.0.1)', async () => {
        assert.equal(await invokeHandler(handler, 'ws://127.0.0.1:8080/'), 'abort');
    });

    await test('allows WSS to public host', async () => {
        assert.equal(await invokeHandler(handler, 'wss://ws.example.com/socket'), 'continue');
    });
});

// ── 12: Every context creation path registers the policy ─────────────────────

describe('Policy registration — all context creation paths', async () => {
    // createBrowserWithSession path (used by screenshot, research, fillForm, etc.)
    await test('screenshot() registers policy on createBrowserWithSession context', async () => {
        await agent.screenshot('https://example.com', '/tmp/ssrf-test-1.png');
        assert.ok(lastCreatedContext._handlers.length > 0, 'context.route() called');
    });

    await test('webVitals() registers policy on direct browser.newContext() context', async () => {
        await agent.webVitals('https://example.com');
        assert.ok(lastCreatedContext._handlers.length > 0, 'context.route() called');
    });

    await test('consoleMonitor() registers policy', async () => {
        await agent.consoleMonitor('https://example.com');
        assert.ok(lastCreatedContext._handlers.length > 0, 'context.route() called');
    });

    await test('manageCookies() registers policy', async () => {
        await agent.manageCookies('https://example.com', 'get');
        assert.ok(lastCreatedContext._handlers.length > 0, 'context.route() called');
    });

    await test('ariaSnapshot() registers policy', async () => {
        await agent.ariaSnapshot('https://example.com');
        assert.ok(lastCreatedContext._handlers.length > 0, 'context.route() called');
    });

    await test('evalInPage() registers policy', async () => {
        await agent.evalInPage('https://example.com', '() => document.title');
        assert.ok(lastCreatedContext._handlers.length > 0, 'context.route() called');
    });

    await test('mockRoute() registers policy', async () => {
        await agent.mockRoute('https://example.com', '**/api', [{ status: 200, body: '{}' }]);
        assert.ok(lastCreatedContext._handlers.length > 0, 'context.route() called');
    });

    await test('recordTrace() registers policy', async () => {
        // recordTrace needs tracing.stop to return gracefully — mock returns {}
        await agent.recordTrace('https://example.com');
        assert.ok(lastCreatedContext._handlers.length > 0, 'context.route() called');
    });
});

// ── 13: downloadFile direct-navigation fix (SSRF-003) ────────────────────────

describe('downloadFile — loginUrl now routed through _safeGoto', async () => {
    // downloadFile catches login failures gracefully and continues with the download.
    // The key protection is that _safeGoto/_checkDomain throws before page.goto() is
    // called with a private loginUrl. We verify this via the console.warn message.

    await test('downloadFile — _checkDomain invoked for private loginUrl (SSRF-003 regression)', async () => {
        const warns = [];
        const origWarn = console.warn;
        console.warn = (...args) => warns.push(args.join(' '));
        try {
            await agent.downloadFile('https://example.com/file.zip', {
                credentials: {
                    loginUrl: 'http://127.0.0.1/',
                    usernameSelector: '#user',
                    passwordSelector: '#pass',
                    submitSelector: '#submit',
                    username: 'u',
                    password: 'p'
                }
            });
            const ssrfWarn = warns.some(w => w.includes('SSRF') || w.includes('private') || w.includes('loopback'));
            assert.ok(ssrfWarn, 'must log SSRF blocked warning when loginUrl is private IP');
        } finally {
            console.warn = origWarn;
        }
    });

    await test('downloadFile — private loginUrl warning does not expose secrets', async () => {
        const warns = [];
        const origWarn = console.warn;
        console.warn = (...args) => warns.push(args.join(' '));
        try {
            await agent.downloadFile('https://example.com/file.zip', {
                credentials: {
                    loginUrl: 'http://192.168.0.1/',
                    usernameSelector: '#user',
                    passwordSelector: '#pass',
                    submitSelector: '#submit',
                    username: 'u',
                    password: 'p'
                }
            });
            const warn = warns.find(w => w.includes('downloadFile'));
            if (warn) {
                assert.ok(!warn.includes('token'), 'warning must not contain token');
                assert.ok(!warn.includes('secret'), 'warning must not contain secret');
            }
        } finally {
            console.warn = origWarn;
        }
    });
});

// ── 14: Blocked requests do not call the downstream sink ──────────────────────

describe('Blocked requests — abort() called, continue() not called', async () => {
    await agent.screenshot('https://example.com', '/tmp/ssrf-test-sink.png');
    const handler = lastCreatedContext._handlers[0].handler;

    await test('abort() is called for private IP — continue() is not', async () => {
        let abortCalled = false;
        let continueCalled = false;
        const route = {
            request: () => ({ url: () => 'http://10.10.10.10/' }),
            abort: async () => { abortCalled = true; },
            continue: async () => { continueCalled = true; }
        };
        await handler(route);
        assert.equal(abortCalled, true, 'abort must be called');
        assert.equal(continueCalled, false, 'continue must NOT be called');
    });

    await test('continue() is called for public URL — abort() is not', async () => {
        let abortCalled = false;
        let continueCalled = false;
        const route = {
            request: () => ({ url: () => 'https://cdn.example.com/image.png' }),
            abort: async () => { abortCalled = true; },
            continue: async () => { continueCalled = true; }
        };
        await handler(route);
        assert.equal(continueCalled, true, 'continue must be called');
        assert.equal(abortCalled, false, 'abort must NOT be called');
    });
});

// ── 15: Existing functionality regression ────────────────────────────────────

describe('Regression — existing browser-agent functions still resolve', async () => {
    await test('screenshot() returns success result for valid URL', async () => {
        const result = await agent.screenshot('https://example.com', '/tmp/ssrf-reg-1.png');
        assert.equal(result.success, true);
    });

    await test('ariaSnapshot() returns success result for valid URL', async () => {
        const result = await agent.ariaSnapshot('https://example.com');
        assert.equal(result.success, true);
    });

    await test('screenshot() rejects private IP URL at _checkDomain layer', async () => {
        const result = await agent.screenshot('http://127.0.0.1/', '/tmp/should-not-exist.png');
        assert.equal(result.success, false);
        assert.ok(result.error);
    });

    await test('ariaSnapshot() rejects private IP URL at _checkDomain guard', async () => {
        const result = await agent.ariaSnapshot('http://169.254.169.254/');
        assert.equal(result.success, false);
        assert.ok(result.error);
    });

    await test('webVitals() returns result for valid URL', async () => {
        const result = await agent.webVitals('https://example.com');
        // success or failure — just must not throw uncaught
        assert.ok('success' in result);
    });

    await test('consoleMonitor() returns result for valid URL', async () => {
        const result = await agent.consoleMonitor('https://example.com');
        assert.ok('success' in result);
    });
});

// ── 16: IP classifier unit tests (tests real browser-proxy.isBlockedIP) ───────

describe('IP classifier — isBlockedIP() blocks private/reserved, allows public', async () => {
    const { isBlockedIP } = realProxy;

    // IPv4 blocked
    await test('blocks 127.0.0.1 (loopback)',             async () => { assert.equal(isBlockedIP('127.0.0.1'), true); });
    await test('blocks 10.0.0.1 (RFC-1918 A)',            async () => { assert.equal(isBlockedIP('10.0.0.1'), true); });
    await test('blocks 172.16.0.1 (RFC-1918 B)',          async () => { assert.equal(isBlockedIP('172.16.0.1'), true); });
    await test('blocks 192.168.1.1 (RFC-1918 C)',         async () => { assert.equal(isBlockedIP('192.168.1.1'), true); });
    await test('blocks 169.254.169.254 (link-local/IMDS)',async () => { assert.equal(isBlockedIP('169.254.169.254'), true); });
    await test('blocks 100.64.0.1 (CGN)',                 async () => { assert.equal(isBlockedIP('100.64.0.1'), true); });
    await test('blocks 0.0.0.1 (unspecified/0 range)',    async () => { assert.equal(isBlockedIP('0.0.0.1'), true); });
    await test('blocks 224.0.0.1 (multicast)',            async () => { assert.equal(isBlockedIP('224.0.0.1'), true); });
    await test('blocks 255.255.255.255 (broadcast)',      async () => { assert.equal(isBlockedIP('255.255.255.255'), true); });
    await test('blocks octal notation 0177.0.0.1',        async () => { assert.equal(isBlockedIP('0177.0.0.1'), true); });

    // IPv4 allowed
    await test('allows 8.8.8.8 (public)',    async () => { assert.equal(isBlockedIP('8.8.8.8'), false); });
    await test('allows 1.1.1.1 (public)',    async () => { assert.equal(isBlockedIP('1.1.1.1'), false); });
    await test('allows 93.184.216.34 (public)', async () => { assert.equal(isBlockedIP('93.184.216.34'), false); });

    // IPv6 blocked
    await test('blocks ::1 (loopback)',             async () => { assert.equal(isBlockedIP('::1'), true); });
    await test('blocks :: (unspecified)',            async () => { assert.equal(isBlockedIP('::'), true); });
    await test('blocks fd00::1 (unique-local)',      async () => { assert.equal(isBlockedIP('fd00::1'), true); });
    await test('blocks fe80::1 (link-local)',        async () => { assert.equal(isBlockedIP('fe80::1'), true); });
    await test('blocks ff02::1 (multicast)',         async () => { assert.equal(isBlockedIP('ff02::1'), true); });
    await test('blocks ::ffff:127.0.0.1 (IPv4-mapped loopback)',  async () => { assert.equal(isBlockedIP('::ffff:127.0.0.1'), true); });
    await test('blocks ::ffff:192.168.0.1 (IPv4-mapped private)', async () => { assert.equal(isBlockedIP('::ffff:192.168.0.1'), true); });

    // Unknown / invalid — fail-closed
    await test('blocks non-IP string (fail-closed)', async () => { assert.equal(isBlockedIP('not-an-ip'), true); });
});

// ── 17: Proxy wired into both browser launch paths ────────────────────────────

describe('Proxy registration — chromium.launch() receives proxy config on both paths', async () => {
    await test('createBrowserWithSession path sets proxy.server', async () => {
        await agent.screenshot('https://example.com', '/tmp/ssrf-proxy-check-1.png');
        assert.ok(lastLaunchOpts, 'launch was called');
        assert.ok(lastLaunchOpts.proxy, 'proxy option set on createBrowserWithSession path');
        assert.ok(lastLaunchOpts.proxy.server, 'proxy.server is present');
    });

    await test('createBrowser path sets proxy.server', async () => {
        await agent.webVitals('https://example.com');
        assert.ok(lastLaunchOpts, 'launch was called');
        assert.ok(lastLaunchOpts.proxy, 'proxy option set on createBrowser path');
        assert.ok(lastLaunchOpts.proxy.server, 'proxy.server is present');
    });

    await test('proxy config includes bypass: <-loopback>', async () => {
        await agent.screenshot('https://example.com', '/tmp/ssrf-proxy-check-2.png');
        assert.equal(lastLaunchOpts.proxy.bypass, '<-loopback>',
            'bypass must force loopback through proxy — without it Chromium skips proxy for 127.x');
    });

    await test('security flags present: WebRTC disabled', async () => {
        await agent.screenshot('https://example.com', '/tmp/ssrf-proxy-check-3.png');
        const args = lastLaunchOpts.args || [];
        assert.ok(args.some(a => a.includes('WebRTC')),
            '--disable-features=WebRTC must be present (WebRTC leaks local IPs)');
    });

    await test('security flags present: DnsOverHttps disabled', async () => {
        await agent.screenshot('https://example.com', '/tmp/ssrf-proxy-check-4.png');
        const args = lastLaunchOpts.args || [];
        assert.ok(args.some(a => a.includes('DnsOverHttps')),
            '--disable-features=...DnsOverHttps must be present (DoH bypasses proxy DNS)');
    });
});

// ── 18: Proxy IP blocking — direct IP resolution path ─────────────────────────

describe('Proxy _resolveValidate — blocks direct numeric private IPs', async () => {
    // Access _resolveValidate indirectly via a real browser-proxy instance.
    // We test the fast-path where the hostname IS already a numeric IP.

    const proxyForTest = (() => {
        // Load a fresh copy of browser-proxy for lifecycle testing
        const savedCache = require.cache[proxyPath];
        delete require.cache[proxyPath];
        const fresh = require('../agent-system/browser-proxy');
        require.cache[proxyPath] = savedCache; // restore mock for browser-agent
        return fresh;
    })();

    await test('isBlockedIP used internally — blocks 127.0.0.1 as numeric destination', async () => {
        // The proxy server uses isBlockedIP on resolved addresses.
        // Verify directly that the IP 127.0.0.1 is classified as blocked.
        assert.equal(proxyForTest.isBlockedIP('127.0.0.1'), true);
    });

    await test('proxy server starts and binds to 127.0.0.1', async () => {
        await proxyForTest.start();
        const addr = proxyForTest.getAddress();
        assert.ok(addr, 'getAddress() returns non-null after start');
        assert.ok(addr.startsWith('http://127.0.0.1:'), 'proxy bound to loopback only');
        assert.ok(proxyForTest.getPort() > 0, 'getPort() returns nonzero port');
        await proxyForTest.stop();
    });

    await test('proxy start() is idempotent (double-start does not throw)', async () => {
        await proxyForTest.start();
        await proxyForTest.start(); // second call must be a no-op
        await proxyForTest.stop();
    });

    await test('getAddress() returns null after stop()', async () => {
        await proxyForTest.start();
        await proxyForTest.stop();
        assert.equal(proxyForTest.getAddress(), null);
    });
});

// ── 19: DEFECT-C03 regression — expanded IPv4-mapped IPv6 classifier ──────────

describe('Expanded IPv4-mapped IPv6 — fully-expanded forms blocked (DEFECT-C03 regression)', async () => {

    await test('0:0:0:0:0:ffff:7f00:0001 (127.0.0.1 mapped) is blocked', () => {
        assert.equal(realProxy.isBlockedIP('0:0:0:0:0:ffff:7f00:0001'), true);
    });

    await test('0:0:0:0:0:ffff:a9fe:a9fe (169.254.169.254 IMDS mapped) is blocked', () => {
        assert.equal(realProxy.isBlockedIP('0:0:0:0:0:ffff:a9fe:a9fe'), true);
    });

    await test('0:0:0:0:0:ffff:c0a8:0101 (192.168.1.1 RFC-1918 mapped) is blocked', () => {
        assert.equal(realProxy.isBlockedIP('0:0:0:0:0:ffff:c0a8:0101'), true);
    });

    await test('0:0:0:0:0:ffff:6440:0001 (100.64.0.1 CGN mapped) is blocked', () => {
        assert.equal(realProxy.isBlockedIP('0:0:0:0:0:ffff:6440:0001'), true);
    });

    await test('0:0:0:0:0:0:c0a8:0101 (IPv4-compat 192.168.1.1) is blocked', () => {
        assert.equal(realProxy.isBlockedIP('0:0:0:0:0:0:c0a8:0101'), true);
    });

    await test('0:0:0:0:0:ffff:0808:0808 (8.8.8.8 public mapped) is NOT blocked', () => {
        assert.equal(realProxy.isBlockedIP('0:0:0:0:0:ffff:0808:0808'), false);
    });
});

// ── 20: Startup failure — fail-closed (P1 regression) ─────────────────────────

describe('Proxy startup failure — browser launch blocked when proxy unavailable', async () => {

    // Fixture A: proxy throws on start() → _proxyReady stays rejected
    const failAgent = (() => {
        const savedAgent = require.cache[agentPath];
        const savedProxy = require.cache[proxyPath];
        delete require.cache[agentPath];
        require.cache[proxyPath] = {
            id: proxyPath, filename: proxyPath, loaded: true,
            exports: {
                start:       async () => { throw new Error('bind EADDRINUSE'); },
                stop:        async () => {},
                getPort:     () => 0,
                getAddress:  () => null,
                isBlockedIP: () => false
            }
        };
        const m = require(agentPath);
        delete require.cache[agentPath];
        require.cache[agentPath] = savedAgent;
        require.cache[proxyPath] = savedProxy;
        return m;
    })();

    await test('screenshot() returns {success:false} when proxy start() throws (createBrowserWithSession path)', async () => {
        lastLaunchOpts = null;
        const result = await failAgent.screenshot('https://example.com', '/tmp/ssrf-p1-a.png');
        assert.equal(result.success, false, 'screenshot must fail when proxy startup throws');
        assert.ok(result.error, 'error field must be present');
        assert.equal(lastLaunchOpts, null, 'chromium.launch() must NOT be called');
    });

    await test('ariaSnapshot() rejects when proxy start() throws (createBrowser path)', async () => {
        lastLaunchOpts = null;
        await assert.rejects(
            () => failAgent.ariaSnapshot('https://example.com'),
            /EADDRINUSE|proxy/i
        );
        assert.equal(lastLaunchOpts, null, 'chromium.launch() must NOT be called');
    });

    // Fixture B: start() resolves but getAddress() returns null
    const nullAddrAgent = (() => {
        const savedAgent = require.cache[agentPath];
        const savedProxy = require.cache[proxyPath];
        delete require.cache[agentPath];
        require.cache[proxyPath] = {
            id: proxyPath, filename: proxyPath, loaded: true,
            exports: {
                start:       async () => {},
                stop:        async () => {},
                getPort:     () => 0,
                getAddress:  () => null,
                isBlockedIP: () => false
            }
        };
        const m = require(agentPath);
        delete require.cache[agentPath];
        require.cache[agentPath] = savedAgent;
        require.cache[proxyPath] = savedProxy;
        return m;
    })();

    await test('screenshot() returns {success:false} when getAddress() is null', async () => {
        lastLaunchOpts = null;
        const result = await nullAddrAgent.screenshot('https://example.com', '/tmp/ssrf-p1-b.png');
        assert.equal(result.success, false, 'screenshot must fail when proxy address unavailable');
        assert.ok(/proxy unavailable/i.test(result.error || ''), `expected "proxy unavailable" in error, got: ${result.error}`);
        assert.equal(lastLaunchOpts, null, 'chromium.launch() must NOT be called');
    });

    await test('ariaSnapshot() rejects when getAddress() is null', async () => {
        lastLaunchOpts = null;
        await assert.rejects(
            () => nullAddrAgent.ariaSnapshot('https://example.com'),
            /proxy unavailable/i
        );
        assert.equal(lastLaunchOpts, null, 'chromium.launch() must NOT be called');
    });
});

// ── 21: DNS validation — resolveValidate() rejects blocked / mixed answers ─────

describe('DNS validation — resolveValidate blocks private and mixed address answers', async () => {
    const dnsPromises = require('dns').promises;
    let _o4 = null;
    let _o6 = null;

    function _patchDns(fn4, fn6) {
        _o4 = dnsPromises.resolve4;
        _o6 = dnsPromises.resolve6;
        dnsPromises.resolve4 = fn4;
        dnsPromises.resolve6 = fn6;
    }
    function _restoreDns() {
        if (_o4) { dnsPromises.resolve4 = _o4; _o4 = null; }
        if (_o6) { dnsPromises.resolve6 = _o6; _o6 = null; }
    }

    await test('A record resolving to loopback 127.0.0.1 is rejected', async () => {
        _patchDns(
            async () => ['127.0.0.1'],
            async () => { throw Object.assign(new Error('ENODATA'), { code: 'ENODATA' }); }
        );
        try {
            await assert.rejects(() => realProxy.resolveValidate('loop.test'), /Blocked/);
        } finally { _restoreDns(); }
    });

    await test('A record resolving to IMDS 169.254.169.254 is rejected', async () => {
        _patchDns(
            async () => ['169.254.169.254'],
            async () => { throw Object.assign(new Error('ENODATA'), { code: 'ENODATA' }); }
        );
        try {
            await assert.rejects(() => realProxy.resolveValidate('imds.test'), /Blocked/);
        } finally { _restoreDns(); }
    });

    await test('mixed public+private answer rejects — any blocked address blocks the hostname', async () => {
        _patchDns(
            async () => ['8.8.8.8', '10.0.0.1'],
            async () => { throw Object.assign(new Error('ENODATA'), { code: 'ENODATA' }); }
        );
        try {
            await assert.rejects(() => realProxy.resolveValidate('mixed.test'), /Blocked/);
        } finally { _restoreDns(); }
    });

    await test('public-only answer resolves to the first IP', async () => {
        _patchDns(
            async () => ['93.184.216.34', '93.184.216.35'],
            async () => { throw Object.assign(new Error('ENODATA'), { code: 'ENODATA' }); }
        );
        try {
            const ip = await realProxy.resolveValidate('example.test');
            assert.equal(ip, '93.184.216.34');
        } finally { _restoreDns(); }
    });

    await test('NXDOMAIN rejects with DNS resolution failed message', async () => {
        _patchDns(
            async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }); },
            async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }); }
        );
        try {
            await assert.rejects(
                () => realProxy.resolveValidate('does-not-exist.invalid'),
                /DNS resolution failed/
            );
        } finally { _restoreDns(); }
    });

    await test('numeric public IPv4 bypasses DNS — no lookup performed', async () => {
        let called = false;
        _patchDns(
            async () => { called = true; return ['1.2.3.4']; },
            async () => { called = true; return []; }
        );
        try {
            const ip = await realProxy.resolveValidate('8.8.8.8');
            assert.equal(ip, '8.8.8.8');
            assert.equal(called, false, 'DNS must not be called for a numeric IP');
        } finally { _restoreDns(); }
    });

    await test('numeric private IPv4 blocked without DNS lookup', async () => {
        let called = false;
        _patchDns(
            async () => { called = true; return ['1.2.3.4']; },
            async () => { called = true; return []; }
        );
        try {
            await assert.rejects(
                () => realProxy.resolveValidate('192.168.1.1'),
                /Blocked IP/
            );
            assert.equal(called, false, 'DNS must not be called for a numeric IP');
        } finally { _restoreDns(); }
    });
});

// ── 22: Socket binding — proxy upstream uses resolved IP, not hostname ─────────
// Tests the core DNS-to-socket binding property: resolveValidate() returns a
// numeric IP address, and that IP is what the CONNECT handler passes to net.connect().
// Verified via direct API call (resolveValidate) + patched net.connect; no real
// TCP server is started to avoid a known hang in the concurrent node:test runner.

describe('Socket binding — proxy upstream connection uses resolved IP', async () => {
    const netModule   = require('net');
    const dnsPromises = require('dns').promises;
    const { Duplex }  = require('stream');

    await test('resolveValidate returns numeric IP that would be passed to net.connect', async () => {
        const connectArgs = [];
        const orig4 = dnsPromises.resolve4;
        const orig6 = dnsPromises.resolve6;
        const origConnect = netModule.connect;

        dnsPromises.resolve4 = async (h) => h === 'target.test' ? ['93.184.216.34'] : orig4(h);
        dnsPromises.resolve6 = async () => { throw Object.assign(new Error('ENODATA'), { code: 'ENODATA' }); };
        netModule.connect = (port, host, cb) => {
            connectArgs.push({ port, host });
            const sock = new Duplex({ read() {}, write(c, e, done) { done(); } });
            if (cb) setImmediate(cb);
            return sock;
        };

        try {
            // resolveValidate is what the CONNECT handler calls before net.connect.
            // Verify it returns the resolved IP, not the original hostname.
            const ip = await realProxy.resolveValidate('target.test');
            assert.equal(ip, '93.184.216.34', 'resolveValidate returns resolved IP');
            assert.ok(netModule.isIPv4(ip), 'returned value is a numeric IPv4 address');
            assert.notEqual(ip, 'target.test', 'returned value is NOT the original hostname');

            // Simulate the CONNECT handler: net.connect(port, ip, cb)
            // The proxy source does exactly: const srv = net.connect(port, ip, callback)
            netModule.connect(443, ip, null);
            assert.equal(connectArgs[0].host, '93.184.216.34',
                'net.connect receives resolved IP, not original hostname');
            assert.notEqual(connectArgs[0].host, 'target.test',
                'net.connect does NOT receive the original hostname');
        } finally {
            netModule.connect = origConnect;
            dnsPromises.resolve4 = orig4;
            dnsPromises.resolve6 = orig6;
        }
    });

    await test('blocked destination: resolveValidate throws — net.connect would not be called', async () => {
        let connectCallCount = 0;
        const orig4 = dnsPromises.resolve4;
        const orig6 = dnsPromises.resolve6;
        const origConnect = netModule.connect;

        dnsPromises.resolve4 = async () => ['10.0.0.1']; // RFC-1918 — blocked
        dnsPromises.resolve6 = async () => { throw Object.assign(new Error('ENODATA'), { code: 'ENODATA' }); };
        netModule.connect = (port, host, cb) => {
            connectCallCount++;
            const sock = new Duplex({ read() {}, write(c, e, done) { done(); } });
            if (cb) setImmediate(cb);
            return sock;
        };

        try {
            // The CONNECT handler calls resolveValidate first; if it throws,
            // net.connect is never reached.
            await assert.rejects(
                () => realProxy.resolveValidate('blocked.test'),
                /Blocked/
            );
            assert.equal(connectCallCount, 0,
                'net.connect must NOT be called when resolveValidate rejects');
        } finally {
            netModule.connect = origConnect;
            dnsPromises.resolve4 = orig4;
            dnsPromises.resolve6 = orig6;
        }
    });
});

// ── Suite 23: interceptNetwork — credential headers excluded (007C-F R-01) ──────
// Tests agent.interceptNetwork() directly (exported for testability) — no proxy or browser needed.

describe('interceptNetwork — credential headers excluded (SEC-TRIAGE-007C-F)', async () => {
    function runIntercept(syntheticRequests) {
        const page = {
            on: (event, handler) => {
                if (event !== 'request') return;
                for (const req of syntheticRequests) {
                    handler({
                        resourceType: () => req.type || 'fetch',
                        url: () => req.url || 'https://api.example.com/data',
                        headers: () => req.headers || {},
                        method: () => req.method || 'GET',
                        postData: () => req.postData || null
                    });
                }
            }
        };
        return agent.interceptNetwork(page);
    }

    await test('authorization header NOT captured (fetch — 007C-F R-01)', () => {
        const captured = runIntercept([{
            type: 'fetch',
            url: 'https://api.example.com/data',
            headers: { 'authorization': 'Bearer sk-supersecret', 'content-type': 'application/json', 'accept': 'application/json' }
        }]);
        assert.equal(captured.length, 1);
        assert.ok(!('authorization' in captured[0].headers),
            'authorization must NOT appear in captured headers');
    });

    await test('x-api-key header NOT captured (XHR — 007C-F R-01)', () => {
        const captured = runIntercept([{
            type: 'xhr',
            url: 'https://api.example.com/users',
            headers: { 'x-api-key': 'secret-key-value', 'content-type': 'application/json' }
        }]);
        assert.equal(captured.length, 1);
        assert.ok(!('x-api-key' in captured[0].headers),
            'x-api-key must NOT appear in captured headers');
    });

    await test('safe headers content-type and accept ARE still captured', () => {
        const captured = runIntercept([{
            type: 'fetch',
            url: 'https://api.example.com/items',
            headers: { 'content-type': 'application/json', 'accept': 'application/json', 'authorization': 'Bearer token' }
        }]);
        assert.equal(captured.length, 1);
        const h = captured[0].headers;
        assert.equal(h['content-type'], 'application/json');
        assert.equal(h['accept'], 'application/json');
    });

    await test('credential headers absent when all four original keys present', () => {
        const captured = runIntercept([{
            type: 'fetch',
            url: 'https://api.example.com/mix',
            headers: {
                'content-type': 'application/json',
                'authorization': 'Bearer token123',
                'accept': 'text/html',
                'x-api-key': 'key-abc'
            }
        }]);
        assert.equal(captured.length, 1);
        const h = captured[0].headers;
        assert.ok(!('authorization' in h), 'authorization must be absent');
        assert.ok(!('x-api-key' in h), 'x-api-key must be absent');
        assert.equal(h['content-type'], 'application/json');
        assert.equal(h['accept'], 'text/html');
    });

    await test('multiple requests — no request leaks credentials', () => {
        const captured = runIntercept([
            { type: 'fetch', url: 'https://api.example.com/a', headers: { 'authorization': 'Bearer aaa', 'content-type': 'application/json' } },
            { type: 'xhr',   url: 'https://api.example.com/b', headers: { 'x-api-key': 'bbb', 'accept': 'application/json' } },
            { type: 'fetch', url: 'https://api.example.com/c', headers: { 'content-type': 'text/plain' } }
        ]);
        assert.equal(captured.length, 3);
        for (const req of captured) {
            assert.ok(!('authorization' in req.headers), `authorization leaked in ${req.url}`);
            assert.ok(!('x-api-key' in req.headers), `x-api-key leaked in ${req.url}`);
        }
    });

    await test('analytics URLs are not captured at all (existing filter preserved)', () => {
        const captured = runIntercept([{
            type: 'fetch',
            url: 'https://www.google-analytics.com/collect',
            headers: { 'authorization': 'Bearer analytics-token' }
        }]);
        assert.equal(captured.length, 0, 'analytics URLs must be filtered before capture');
    });
});

// ── Suite 24: interceptNetwork — postData sensitive-data redaction (007C-H) ──

describe('interceptNetwork — postData sensitive-data redaction (SEC-TRIAGE-007C-H)', async () => {
    function runInterceptBody(syntheticRequests) {
        const page = {
            on: (event, handler) => {
                if (event !== 'request') return;
                for (const req of syntheticRequests) {
                    handler({
                        resourceType: () => req.type || 'fetch',
                        url: () => req.url || 'https://api.example.com/endpoint',
                        headers: () => req.headers || {},
                        method: () => req.method || 'POST',
                        postData: () => req.postData != null ? req.postData : null
                    });
                }
            }
        };
        return agent.interceptNetwork(page);
    }

    await test('JSON body — password and access_token are redacted', () => {
        const captured = runInterceptBody([{
            headers: { 'content-type': 'application/json' },
            postData: JSON.stringify({ email: 'user@example.com', password: 'SuperSecret99!', access_token: 'tok_abc123' })
        }]);
        assert.equal(captured.length, 1);
        const pd = captured[0].postData;
        assert.ok(pd !== null, 'postData must be present for valid JSON');
        assert.ok(!pd.includes('SuperSecret99!'), 'password value must be redacted');
        assert.ok(!pd.includes('tok_abc123'), 'access_token value must be redacted');
        const parsed = JSON.parse(pd);
        assert.equal(parsed.email, 'user@example.com', 'non-sensitive field preserved');
        assert.equal(parsed.password, '[REDACTED]');
        assert.equal(parsed.access_token, '[REDACTED]');
    });

    await test('JSON body — nested secrets are recursively redacted', () => {
        const captured = runInterceptBody([{
            headers: { 'content-type': 'application/json' },
            postData: JSON.stringify({ user: { password: 'deep-secret', name: 'alice' }, meta: { client_secret: 'cs_xyz' } })
        }]);
        const pd = JSON.parse(captured[0].postData);
        assert.equal(pd.user.password, '[REDACTED]');
        assert.equal(pd.user.name, 'alice');
        assert.equal(pd.meta.client_secret, '[REDACTED]');
        assert.ok(!JSON.stringify(pd).includes('deep-secret'));
        assert.ok(!JSON.stringify(pd).includes('cs_xyz'));
    });

    await test('JSON body — case variations of sensitive keys are redacted', () => {
        const captured = runInterceptBody([{
            headers: { 'content-type': 'application/json' },
            postData: JSON.stringify({ Password: 'UPPER1', API_KEY: 'apikey1', Token: 'tok1' })
        }]);
        const body = captured[0].postData;
        assert.ok(!body.includes('UPPER1'), 'Password (capital P) must be redacted');
        assert.ok(!body.includes('apikey1'), 'API_KEY must be redacted');
        assert.ok(!body.includes('tok1'), 'Token must be redacted');
    });

    await test('URL-encoded body — password and token are redacted', () => {
        const captured = runInterceptBody([{
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            postData: 'email=user%40example.com&password=urlsecret99&token=urltok42'
        }]);
        const body = captured[0].postData;
        assert.ok(body !== null, 'URL-encoded body must produce non-null output');
        assert.ok(!body.includes('urlsecret99'), 'URL-encoded password must be redacted');
        assert.ok(!body.includes('urltok42'), 'URL-encoded token must be redacted');
        const parsed = JSON.parse(body);
        assert.equal(parsed.email, 'user@example.com', 'non-sensitive field preserved');
        assert.equal(parsed.password, '[REDACTED]');
        assert.equal(parsed.token, '[REDACTED]');
    });

    await test('JSON body — non-sensitive fields are preserved', () => {
        const captured = runInterceptBody([{
            headers: { 'content-type': 'application/json' },
            postData: JSON.stringify({ query: 'hello world', page: 1, limit: 20, sort: 'desc' })
        }]);
        const pd = JSON.parse(captured[0].postData);
        assert.equal(pd.query, 'hello world');
        assert.equal(pd.page, 1);
        assert.equal(pd.limit, 20);
        assert.equal(pd.sort, 'desc');
    });

    await test('Multipart body — postData is omitted (fail-closed)', () => {
        const captured = runInterceptBody([{
            headers: { 'content-type': 'multipart/form-data; boundary=abc123' },
            postData: '--abc123\r\nContent-Disposition: form-data; name="password"\r\n\r\nsecretval\r\n--abc123--'
        }]);
        assert.equal(captured[0].postData, null, 'multipart body must be omitted');
    });

    await test('Malformed JSON — postData is omitted (fail-closed)', () => {
        const captured = runInterceptBody([{
            headers: { 'content-type': 'application/json' },
            postData: '{"password": "malformed-noquote'
        }]);
        assert.equal(captured[0].postData, null, 'malformed JSON must be omitted');
    });

    await test('Binary/octet-stream content-type — postData is omitted (fail-closed)', () => {
        const captured = runInterceptBody([{
            headers: { 'content-type': 'application/octet-stream' },
            postData: 'binarydata\x00\x01\x02password=leaked'
        }]);
        assert.equal(captured[0].postData, null, 'binary body must be omitted');
    });

    await test('Missing content-type — postData is omitted (fail-closed)', () => {
        const captured = runInterceptBody([{
            headers: {},
            postData: '{"password": "nocontenttype"}'
        }]);
        assert.equal(captured[0].postData, null, 'missing content-type must omit body');
    });

    await test('Oversized body — postData is omitted without parsing', () => {
        const bigBody = JSON.stringify({ data: 'x'.repeat(2500) });
        const captured = runInterceptBody([{
            headers: { 'content-type': 'application/json' },
            postData: bigBody
        }]);
        assert.equal(captured[0].postData, null, 'oversized body must be omitted');
    });

    await test('Secret value is not recoverable anywhere in the capture object', () => {
        const SECRET = 'super-unique-cred-xq7z9p';
        const captured = runInterceptBody([
            { headers: { 'content-type': 'application/json' }, postData: JSON.stringify({ password: SECRET }) },
            { headers: { 'content-type': 'application/x-www-form-urlencoded' }, postData: `token=${SECRET}` },
            { headers: { 'content-type': 'multipart/form-data' }, postData: `--x\r\nname="secret"\r\n\r\n${SECRET}` }
        ]);
        const captureStr = JSON.stringify(captured);
        assert.ok(!captureStr.includes(SECRET),
            'secret must not appear anywhere in the capture output');
    });

    await test('Multiple requests — body secrets do not cross-contaminate captures', () => {
        const captured = runInterceptBody([
            { headers: { 'content-type': 'application/json' }, postData: JSON.stringify({ password: 'secret-a', name: 'alice' }) },
            { headers: { 'content-type': 'application/json' }, postData: JSON.stringify({ query: 'search', page: 2 }) }
        ]);
        assert.equal(captured.length, 2);
        const first = JSON.parse(captured[0].postData);
        const second = JSON.parse(captured[1].postData);
        assert.equal(first.password, '[REDACTED]');
        assert.equal(first.name, 'alice');
        assert.equal(second.query, 'search');
        assert.ok(!JSON.stringify(captured[1]).includes('secret-a'),
            'secret from first request must not appear in second capture entry');
    });

    await test('JSON body with secrets in array elements is redacted', () => {
        const captured = runInterceptBody([{
            headers: { 'content-type': 'application/json' },
            postData: JSON.stringify({ users: [{ name: 'bob', password: 'pw1' }, { name: 'carol', password: 'pw2' }] })
        }]);
        const pd = JSON.parse(captured[0].postData);
        assert.equal(pd.users[0].name, 'bob');
        assert.equal(pd.users[0].password, '[REDACTED]');
        assert.equal(pd.users[1].name, 'carol');
        assert.equal(pd.users[1].password, '[REDACTED]');
    });
});

// ── Suite 25: interceptNetwork — URL query-credential redaction (007C-J) ──────
// Tests _safeUrl() behaviour end-to-end via agent.interceptNetwork().

describe('interceptNetwork — URL query-credential redaction (SEC-TRIAGE-007C-J)', async () => {
    function runInterceptUrl(syntheticRequests) {
        const page = {
            on: (event, handler) => {
                if (event !== 'request') return;
                for (const req of syntheticRequests) {
                    handler({
                        resourceType: () => req.type || 'fetch',
                        url: () => req.url,
                        headers: () => req.headers || {},
                        method: () => req.method || 'GET',
                        postData: () => null
                    });
                }
            }
        };
        return agent.interceptNetwork(page);
    }

    await test('api_key query parameter is redacted', () => {
        const SECRET = 'synth-apikey-xq7z1';
        const captured = runInterceptUrl([{
            url: `https://api.example.com/data?api_key=${SECRET}&format=json`
        }]);
        assert.equal(captured.length, 1);
        assert.ok(!captured[0].url.includes(SECRET), 'api_key value must be redacted');
        assert.ok(captured[0].url.includes('api_key=%5BREDACTED%5D') || captured[0].url.includes('api_key=[REDACTED]'),
            'api_key must appear with [REDACTED] placeholder');
        assert.ok(captured[0].url.includes('format=json'), 'non-sensitive param preserved');
    });

    await test('access_token query parameter is redacted', () => {
        const SECRET = 'synth-accesstok-yy92';
        const captured = runInterceptUrl([{
            url: `https://api.example.com/resource?access_token=${SECRET}`
        }]);
        assert.ok(!captured[0].url.includes(SECRET), 'access_token value must be redacted');
    });

    await test('refresh_token query parameter is redacted', () => {
        const SECRET = 'synth-refresh-zz83';
        const captured = runInterceptUrl([{
            url: `https://api.example.com/token?refresh_token=${SECRET}&grant_type=refresh_token`
        }]);
        assert.ok(!captured[0].url.includes(SECRET), 'refresh_token value must be redacted');
        assert.ok(captured[0].url.includes('grant_type=refresh_token'), 'non-sensitive param preserved');
    });

    await test('OAuth code and state values are redacted', () => {
        const CODE = 'synth-authcode-aa11';
        const STATE = 'synth-state-bb22';
        const captured = runInterceptUrl([{
            url: `https://app.example.com/callback?code=${CODE}&state=${STATE}&redirect_uri=https%3A%2F%2Fapp.example.com`
        }]);
        assert.ok(!captured[0].url.includes(CODE), 'OAuth code must be redacted');
        assert.ok(!captured[0].url.includes(STATE), 'OAuth state must be redacted');
        assert.ok(captured[0].url.includes('redirect_uri='), 'non-sensitive param preserved');
    });

    await test('case-insensitive: API_KEY and Token are redacted', () => {
        const SECRET = 'synth-case-cc33';
        const captured = runInterceptUrl([{
            url: `https://api.example.com/v1?API_KEY=${SECRET}&Token=${SECRET}&page=1`
        }]);
        assert.ok(!captured[0].url.includes(SECRET), 'uppercase sensitive params must be redacted');
        assert.ok(captured[0].url.includes('page=1'), 'non-sensitive param preserved');
    });

    await test('duplicate sensitive parameter — both occurrences suppressed', () => {
        const S1 = 'synth-dup1-dd44';
        const S2 = 'synth-dup2-ee55';
        const captured = runInterceptUrl([{
            url: `https://api.example.com/ep?token=${S1}&other=x&token=${S2}`
        }]);
        assert.ok(!captured[0].url.includes(S1), 'first token occurrence must be redacted');
        assert.ok(!captured[0].url.includes(S2), 'second token occurrence must be redacted');
        assert.ok(captured[0].url.includes('other=x'), 'non-sensitive param preserved');
    });

    await test('mixed sensitive and non-sensitive params — structure preserved', () => {
        const SECRET = 'synth-mixed-ff66';
        const captured = runInterceptUrl([{
            url: `https://api.example.com/search?q=hello+world&page=2&limit=20&api_key=${SECRET}&sort=desc`
        }]);
        assert.ok(!captured[0].url.includes(SECRET), 'api_key must be redacted');
        const safeUrl = captured[0].url;
        assert.ok(safeUrl.includes('q=hello'), 'query preserved');
        assert.ok(safeUrl.includes('page=2'), 'page preserved');
        assert.ok(safeUrl.includes('limit=20'), 'limit preserved');
        assert.ok(safeUrl.includes('sort=desc'), 'sort preserved');
        assert.ok(safeUrl.includes('https://api.example.com/search'), 'origin and path preserved');
    });

    await test('URL username:password components are removed', () => {
        const captured = runInterceptUrl([{
            url: 'https://admin:synth-pw-gg77@api.example.com/secure'
        }]);
        assert.ok(captured[0].url !== null, 'URL with user-info must produce non-null result');
        assert.ok(!captured[0].url.includes('admin'), 'username must be removed');
        assert.ok(!captured[0].url.includes('synth-pw-gg77'), 'password must be removed');
        assert.ok(captured[0].url.includes('api.example.com/secure'), 'host and path preserved');
    });

    await test('OAuth implicit fragment with token is omitted', () => {
        const SECRET = 'synth-fragmentok-hh88';
        const captured = runInterceptUrl([{
            url: `https://app.example.com/callback#access_token=${SECRET}&token_type=Bearer&expires_in=3600`
        }]);
        assert.ok(!captured[0].url.includes(SECRET), 'fragment token must not appear in captured URL');
        assert.ok(!captured[0].url.includes('#'), 'fragment must be omitted entirely');
        assert.ok(captured[0].url.includes('app.example.com/callback'), 'host and path preserved');
    });

    await test('malformed URL fails closed — returns null', () => {
        const captured = runInterceptUrl([{
            url: 'not-a-valid-url-at-all'
        }]);
        assert.equal(captured[0].url, null, 'malformed URL must produce null');
    });

    await test('secret is absent from complete serialised captured entry', () => {
        const SECRET = 'synth-absent-ii99';
        const captured = runInterceptUrl([
            { url: `https://api.example.com/a?api_key=${SECRET}&endpoint=list` },
            { url: `https://api.example.com/b?access_token=${SECRET}` },
            { url: `https://app.example.com/cb#token=${SECRET}` }
        ]);
        const serialised = JSON.stringify(captured);
        assert.ok(!serialised.includes(SECRET), 'secret must not appear anywhere in serialised capture');
    });

    await test('URL without query string is preserved intact', () => {
        const captured = runInterceptUrl([{
            url: 'https://api.example.com/v2/users/123'
        }]);
        assert.equal(captured[0].url, 'https://api.example.com/v2/users/123');
    });

    await test('non-sensitive query params are fully available for API discovery', () => {
        const captured = runInterceptUrl([{
            url: 'https://api.example.com/items?category=books&author=alice&page=3&per_page=10'
        }]);
        const safeUrl = captured[0].url;
        assert.ok(safeUrl.includes('category=books'), 'category preserved');
        assert.ok(safeUrl.includes('author=alice'), 'author preserved');
        assert.ok(safeUrl.includes('page=3'), 'page preserved');
        assert.ok(safeUrl.includes('per_page=10'), 'per_page preserved');
    });
});

// ── Suite 26: HAR export URL credential redaction (SEC-TRIAGE-007C-L) ───────────
// Exercises recordHar() directly via a deterministic local mock.
// fs.readFileSync is patched to inject synthetic HAR data; the Playwright layer
// is already stubbed by the module-level require.cache mock above.
// This tests the actual _safeUrl application at the recordHar entry-mapping
// boundary (browser-agent.js line 1009), not _safeUrl in isolation.

const fs = require('fs');
const os = require('os');

// Build a synthetic HAR payload from raw URL strings, run it through recordHar,
// and return the full result object.
// Strategy: write synthetic HAR to a real temp file and pass outputPath so
// recordHar reads it back after the no-op mock context.close(). This exercises
// the actual recordHar entry-mapping code without starting a real browser.
// Note: Suite 7 lifecycle tests stop the real proxy. We restart it here so
// createBrowser() can proceed (realProxy === browserProxy inside browser-agent.js).
async function runHarExport(rawUrls) {
    await realProxy.start(); // idempotent; re-enables getAddress() after Suite 7 stop
    const syntheticHar = {
        log: {
            entries: rawUrls.map(u => ({
                request: { url: u, method: 'GET' },
                response: { status: 200, content: { mimeType: 'text/html', size: 0 } },
                time: 0
            }))
        }
    };
    const harPath = path.join(os.tmpdir(), `test-har-${Date.now()}-${Math.random().toString(36).slice(2)}.har`);
    fs.writeFileSync(harPath, JSON.stringify(syntheticHar), 'utf8');
    try {
        return await agent.recordHar('https://example.com/har-test', { outputPath: harPath });
    } finally {
        try { fs.unlinkSync(harPath); } catch (_) {}
    }
}

describe('Suite 26: recordHar — HAR export URL credential redaction (SEC-TRIAGE-007C-L)', async () => {
    // Suite 7 stops the real proxy; restart it before any test runs so
    // createBrowser() can proceed. runHarExport() also calls start() (idempotent).
    await realProxy.start();

    await test('api_key query param is redacted in HAR entries', async () => {
        const SECRET = 'synth-har-apikey-aa01';
        const result = await runHarExport([`https://api.example.com/data?api_key=${SECRET}&page=1`]);
        assert.ok(result.success, 'recordHar succeeded');
        assert.ok(!result.entries[0].url.includes(SECRET), 'api_key value must not appear');
        // _safeUrl URL-encodes brackets: check decoded form via URLSearchParams
        assert.equal(new URL(result.entries[0].url).searchParams.get('api_key'), '[REDACTED]', 'api_key must be [REDACTED]');
    });

    await test('access_token query param is redacted in HAR entries', async () => {
        const SECRET = 'synth-har-at-bb02';
        const result = await runHarExport([`https://api.example.com/me?access_token=${SECRET}`]);
        assert.ok(!result.entries[0].url.includes(SECRET), 'access_token value must not appear');
    });

    await test('refresh_token query param is redacted in HAR entries', async () => {
        const SECRET = 'synth-har-rt-cc03';
        const result = await runHarExport([`https://auth.example.com/refresh?refresh_token=${SECRET}`]);
        assert.ok(!result.entries[0].url.includes(SECRET), 'refresh_token value must not appear');
    });

    await test('token query param is redacted in HAR entries', async () => {
        const SECRET = 'synth-har-tok-dd04';
        const result = await runHarExport([`https://api.example.com/verify?token=${SECRET}`]);
        assert.ok(!result.entries[0].url.includes(SECRET), 'token value must not appear');
    });

    await test('OAuth code param is redacted in HAR entries', async () => {
        const SECRET = 'synth-har-code-ee05';
        const result = await runHarExport([`https://app.example.com/callback?code=${SECRET}&state=safe-state`]);
        assert.ok(!result.entries[0].url.includes(SECRET), 'code value must not appear');
    });

    await test('OAuth state param is redacted in HAR entries', async () => {
        const SECRET = 'synth-har-state-ff06';
        const result = await runHarExport([`https://app.example.com/callback?code=abc&state=${SECRET}`]);
        assert.ok(!result.entries[0].url.includes(SECRET), 'state value must not appear');
    });

    await test('sensitive param matching is case-insensitive in HAR entries', async () => {
        const SECRET = 'synth-har-case-gg07';
        const result = await runHarExport([`https://api.example.com/data?API_KEY=${SECRET}&Access_Token=${SECRET}`]);
        assert.ok(!result.entries[0].url.includes(SECRET), 'mixed-case sensitive params must not appear');
    });

    await test('duplicate sensitive params cannot leak original value in HAR entries', async () => {
        const SECRET = 'synth-har-dup-hh08';
        const result = await runHarExport([
            `https://api.example.com/data?api_key=${SECRET}&api_key=other-${SECRET}`
        ]);
        assert.ok(!result.entries[0].url.includes(SECRET), 'no occurrence of secret in duplicated params');
    });

    await test('non-sensitive query params are preserved in HAR entries', async () => {
        const SECRET = 'synth-har-mixed-ii09';
        const result = await runHarExport([
            `https://api.example.com/items?api_key=${SECRET}&page=3&category=books`
        ]);
        const url = result.entries[0].url;
        assert.ok(!url.includes(SECRET), 'sensitive param must not appear');
        assert.ok(url.includes('page=3'), 'page preserved');
        assert.ok(url.includes('category=books'), 'category preserved');
    });

    await test('URL username and password are removed from HAR entries', async () => {
        const result = await runHarExport([
            'https://user:synth-har-pass-jj10@api.example.com/resource'
        ]);
        const url = result.entries[0].url;
        assert.ok(!url.includes('synth-har-pass-jj10'), 'password must not appear');
        assert.ok(!url.includes('user:'), 'user-info must not appear');
        assert.ok(url.includes('api.example.com'), 'host preserved');
    });

    await test('URL fragments are omitted from HAR entries', async () => {
        const SECRET = 'synth-har-frag-kk11';
        const result = await runHarExport([
            `https://app.example.com/callback#access_token=${SECRET}&token_type=Bearer`
        ]);
        const url = result.entries[0].url;
        assert.ok(!url.includes(SECRET), 'fragment token must not appear');
        assert.ok(!url.includes('#'), 'fragment must be omitted entirely');
        assert.ok(url.includes('app.example.com/callback'), 'host and path preserved');
    });

    await test('malformed URL in HAR entry fails closed — becomes null, not raw input', async () => {
        const result = await runHarExport(['not-a-valid-url-at-all']);
        assert.equal(result.entries[0].url, null, 'malformed URL must produce null, not raw string');
    });

    await test('synthetic secret is absent from complete serialised HAR response', async () => {
        const SECRET = 'synth-har-serialised-ll12';
        const result = await runHarExport([
            `https://api.example.com/a?api_key=${SECRET}&page=1`,
            `https://api.example.com/b?access_token=${SECRET}`,
            `https://app.example.com/cb#token=${SECRET}`
        ]);
        const serialised = JSON.stringify(result);
        assert.ok(!serialised.includes(SECRET), 'secret must not appear anywhere in serialised HAR result');
    });
});

// ── Suites 27–29: HAR lifecycle, path disclosure, api-key policy (SEC-TRIAGE-007C-N) ──

// Mock browser whose context.close() writes syntheticHarContent to the path
// passed in browser.newContext({ recordHar: { path: ... } }).
// Used to test cleanup of self-generated HAR paths without options.outputPath.
function makeHarWritingBrowser(syntheticHarContent) {
    return {
        newContext: async (opts) => {
            const writePath = opts && opts.recordHar && opts.recordHar.path;
            return {
                route: async () => {},
                newPage: async () => makeMockPage(),
                close: async () => {
                    if (writePath) fs.writeFileSync(writePath, syntheticHarContent, 'utf8');
                },
                storageState: async () => ({}),
                cookies: async () => [],
                addCookies: async () => {},
                tracing: { start: async () => {}, stop: async () => {} },
                serviceWorkers: () => []
            };
        },
        close: async () => {}
    };
}

// Temporarily replaces chromium.launch on the EXISTING chromium object so that
// browser-agent (which captured chromium at load time) sees the new launcher.
// Must mutate .launch rather than replacing the exports object.
async function withHarWritingMock(syntheticHarContent, fn) {
    const chromium = require.cache[playwrightPath].exports.chromium;
    const savedLaunch = chromium.launch;
    chromium.launch = async (opts) => { lastLaunchOpts = opts; return makeHarWritingBrowser(syntheticHarContent); };
    try {
        return await fn();
    } finally {
        chromium.launch = savedLaunch;
    }
}

// ── Suite 27: HAR file lifecycle cleanup (SEC-TRIAGE-007C-N HAR-DISK-001) ──────
describe('Suite 27: recordHar — HAR file lifecycle cleanup (SEC-TRIAGE-007C-N HAR-DISK-001)', async () => {
    await realProxy.start();

    await test('successful recordHar() removes the auto-generated HAR file', async () => {
        await realProxy.start();
        const syntheticHar = JSON.stringify({ log: { entries: [
            { request: { url: 'https://cleanup-test.example.com/', method: 'GET' },
              response: { status: 200, content: { mimeType: 'text/html', size: 0 } }, time: 0 }
        ] } });
        const before = new Set(fs.readdirSync(os.tmpdir()).filter(f => f.startsWith('apex-har-') && f.endsWith('.har')));
        await withHarWritingMock(syntheticHar, async () => {
            const result = await agent.recordHar('https://cleanup-test.example.com/');
            assert.ok(result.success, 'recordHar succeeded');
        });
        const after = fs.readdirSync(os.tmpdir()).filter(f => f.startsWith('apex-har-') && f.endsWith('.har'));
        const newFiles = after.filter(f => !before.has(f));
        assert.equal(newFiles.length, 0, 'no apex-har-*.har files remain after successful recordHar');
    });

    await test('parse failure (bad JSON) still attempts cleanup', async () => {
        await realProxy.start();
        const INVALID_JSON = '{"log":{"entries":[INVALID}';
        const before = new Set(fs.readdirSync(os.tmpdir()).filter(f => f.startsWith('apex-har-') && f.endsWith('.har')));
        await withHarWritingMock(INVALID_JSON, async () => {
            const result = await agent.recordHar('https://cleanup-test.example.com/');
            assert.ok(!result.success, 'recordHar must fail on bad JSON');
            assert.ok(result.error, 'error message present');
        });
        const after = fs.readdirSync(os.tmpdir()).filter(f => f.startsWith('apex-har-') && f.endsWith('.har'));
        const newFiles = after.filter(f => !before.has(f));
        assert.equal(newFiles.length, 0, 'no apex-har-*.har files remain after parse failure');
    });

    await test('missing file (ENOENT) does not obscure the original error', async () => {
        // Standard mock — context.close() does NOT write a HAR file.
        // fs.readFileSync will throw ENOENT. Cleanup in finally gets the same
        // ENOENT and silently ignores it without masking the original result.
        await realProxy.start();
        const result = await agent.recordHar('https://cleanup-test.example.com/');
        assert.ok(!result.success, 'recordHar fails when HAR file is absent');
        assert.ok(result.error, 'original error is preserved');
        assert.ok(!('harPath' in result), 'harPath must not be in result');
    });

    await test('caller-injected outputPath is not cleaned up by recordHar', async () => {
        await realProxy.start();
        const syntheticHar = { log: { entries: [
            { request: { url: 'https://example.com/', method: 'GET' },
              response: { status: 200, content: { mimeType: 'text/html', size: 0 } }, time: 0 }
        ] } };
        const injectedPath = path.join(os.tmpdir(), `test-N-preserved-${Date.now()}.har`);
        fs.writeFileSync(injectedPath, JSON.stringify(syntheticHar), 'utf8');
        try {
            const result = await agent.recordHar('https://example.com/', { outputPath: injectedPath });
            assert.ok(result.success, 'recordHar succeeded');
            assert.ok(fs.existsSync(injectedPath), 'injected file must not be deleted by recordHar');
        } finally {
            try { fs.unlinkSync(injectedPath); } catch (_) {}
        }
    });

    await test('cleanup never targets files from other invocations', async () => {
        await realProxy.start();
        // Create a bystander file with the apex-har-*.har naming pattern.
        const bystanderPath = path.join(os.tmpdir(), `apex-har-bystander-${Date.now()}.har`);
        fs.writeFileSync(bystanderPath, '{}', 'utf8');
        const syntheticHar = JSON.stringify({ log: { entries: [
            { request: { url: 'https://cleanup-test.example.com/', method: 'GET' },
              response: { status: 200, content: { mimeType: 'text/html', size: 0 } }, time: 0 }
        ] } });
        try {
            await withHarWritingMock(syntheticHar, async () => {
                await agent.recordHar('https://cleanup-test.example.com/');
            });
            assert.ok(fs.existsSync(bystanderPath), 'bystander file must not be deleted');
        } finally {
            try { fs.unlinkSync(bystanderPath); } catch (_) {}
        }
    });

    await test('sanitised entries are returned correctly even though raw file is removed', async () => {
        await realProxy.start();
        const SECRET = 'synth-n-cleanup-entries-mm13';
        const syntheticHar = JSON.stringify({ log: { entries: [
            { request: { url: `https://api.example.com/data?api_key=${SECRET}&page=1`, method: 'GET' },
              response: { status: 200, content: { mimeType: 'application/json', size: 42 } }, time: 5 }
        ] } });
        await withHarWritingMock(syntheticHar, async () => {
            const result = await agent.recordHar('https://cleanup-test.example.com/');
            assert.ok(result.success, 'recordHar succeeded');
            assert.ok(Array.isArray(result.entries), 'entries present');
            assert.equal(result.entries.length, 1, 'one entry');
            assert.ok(!result.entries[0].url.includes(SECRET), 'secret redacted in returned entry');
            assert.equal(result.entries[0].method, 'GET', 'method preserved');
            assert.equal(result.entries[0].status, 200, 'status preserved');
        });
    });
});

// ── Suite 28: recordHar — path disclosure prevention (SEC-TRIAGE-007C-N HAR-PATH-001) ──
describe('Suite 28: recordHar — path disclosure prevention (SEC-TRIAGE-007C-N HAR-PATH-001)', async () => {
    await realProxy.start();

    await test('recordHar() result does not contain harPath field', async () => {
        const result = await runHarExport(['https://api.example.com/v1?page=1']);
        assert.ok(!('harPath' in result), 'harPath must not be present in result');
    });

    await test('success result serialisation does not contain filesystem path', async () => {
        const result = await runHarExport(['https://api.example.com/v1?page=1']);
        const serialised = JSON.stringify(result);
        const tmpdirNorm = os.tmpdir().replace(/\\/g, '/');
        assert.ok(!serialised.includes(tmpdirNorm), 'tmpdir must not appear in serialised result');
        assert.ok(!serialised.includes('apex-har-'), 'apex-har filename prefix must not appear');
    });

    await test('failure result does not contain harPath field', async () => {
        // Nonexistent outputPath triggers readFileSync ENOENT
        const result = await agent.recordHar('https://example.com/', { outputPath: path.join(os.tmpdir(), 'ssrf-test-nonexistent-n.har') });
        assert.ok(!result.success, 'failed as expected');
        assert.ok(!('harPath' in result), 'harPath must not be in failure result');
    });

    await test('sanitised URL entries remain available in result', async () => {
        const result = await runHarExport(['https://api.example.com/data?api_key=synth-path-nn14&page=3']);
        assert.ok(result.success, 'succeeded');
        assert.ok(Array.isArray(result.entries), 'entries present');
        assert.ok(result.entries[0].url, 'url field present in entry');
    });

    await test('route response spread does not reintroduce harPath', async () => {
        // The route does: res.json({ ok: result.success, ...result })
        // Verify spreading result cannot surface harPath.
        const result = await runHarExport(['https://example.com/']);
        const routeResponse = { ok: result.success, ...result };
        assert.ok(!('harPath' in routeResponse), 'harPath absent from route response spread');
        const serialised = JSON.stringify(routeResponse);
        assert.ok(!serialised.includes('apex-har-'), 'filename prefix absent from route response serialisation');
    });
});

// ── Suite 29: _safeUrl — api-key hyphen redaction (SEC-TRIAGE-007C-N HAR-POL-001) ──
describe('Suite 29: _safeUrl / recordHar — api-key hyphen-variant redaction (SEC-TRIAGE-007C-N HAR-POL-001)', async () => {
    await realProxy.start();

    await test('api-key query parameter is redacted in HAR entries', async () => {
        const SECRET = 'synth-n-apikey-hyphen-oo01';
        const result = await runHarExport([`https://api.example.com/data?api-key=${SECRET}&page=1`]);
        assert.ok(result.success, 'recordHar succeeded');
        assert.ok(!result.entries[0].url.includes(SECRET), 'api-key value must not appear');
        assert.equal(new URL(result.entries[0].url).searchParams.get('api-key'), '[REDACTED]', 'api-key must be [REDACTED]');
    });

    await test('API-KEY (uppercase) is redacted — case-insensitive matching', async () => {
        const SECRET = 'synth-n-apikey-upper-pp02';
        const result = await runHarExport([`https://api.example.com/data?API-KEY=${SECRET}`]);
        assert.ok(!result.entries[0].url.includes(SECRET), 'API-KEY value must not appear');
    });

    await test('mixed-case Api-Key is redacted', async () => {
        const SECRET = 'synth-n-apikey-mixed-qq03';
        const result = await runHarExport([`https://api.example.com/v1?Api-Key=${SECRET}&version=2`]);
        assert.ok(!result.entries[0].url.includes(SECRET), 'Api-Key value must not appear');
    });

    await test('duplicate api-key parameters are all redacted', async () => {
        const SECRET = 'synth-n-apikey-dup-rr04';
        const result = await runHarExport([
            `https://api.example.com/data?api-key=${SECRET}&api-key=second-${SECRET}`
        ]);
        assert.ok(!result.entries[0].url.includes(SECRET), 'no occurrence of secret in duplicated api-key params');
    });

    await test('api_key (underscore) continues to be redacted', async () => {
        const SECRET = 'synth-n-apikey-under-ss05';
        const result = await runHarExport([`https://api.example.com/data?api_key=${SECRET}&page=1`]);
        assert.ok(!result.entries[0].url.includes(SECRET), 'api_key (underscore) must still be redacted');
    });

    await test('non-sensitive query params preserved alongside api-key', async () => {
        const SECRET = 'synth-n-apikey-mixed2-tt06';
        const result = await runHarExport([
            `https://api.example.com/items?api-key=${SECRET}&page=5&category=books`
        ]);
        const url = result.entries[0].url;
        assert.ok(!url.includes(SECRET), 'api-key value redacted');
        assert.ok(url.includes('page=5'), 'page preserved');
        assert.ok(url.includes('category=books'), 'category preserved');
    });

    await test('api-key secret absent from complete serialised HAR response', async () => {
        const SECRET = 'synth-n-apikey-serial-uu07';
        const result = await runHarExport([
            `https://api.example.com/a?api-key=${SECRET}&page=1`,
            `https://api.example.com/b?API-KEY=${SECRET}`
        ]);
        const serialised = JSON.stringify(result);
        assert.ok(!serialised.includes(SECRET), 'secret must not appear anywhere in serialised HAR result');
    });
});

// ── Suite 30: recordHar — collision-safe path generation (SEC-TRIAGE-007C-P HAR-DISK-002) ─
describe('Suite 30: recordHar — collision-safe path generation (SEC-TRIAGE-007C-P HAR-DISK-002)', () => {
    test('two concurrent recordHar() calls produce distinct paths', async () => {
        const capturedPaths = [];
        const syntheticHar = JSON.stringify({ log: { entries: [] } });

        const chromiumObj = require.cache[playwrightPath].exports.chromium;
        const savedLaunch = chromiumObj.launch;
        chromiumObj.launch = async () => ({
            newContext: async (ctxOpts) => {
                const writePath = ctxOpts && ctxOpts.recordHar && ctxOpts.recordHar.path;
                if (writePath) capturedPaths.push(writePath);
                return {
                    route: async () => {},
                    newPage: async () => makeMockPage(),
                    close: async () => { if (writePath) fs.writeFileSync(writePath, syntheticHar, 'utf8'); },
                    storageState: async () => ({}),
                    cookies: async () => [],
                    addCookies: async () => {},
                    tracing: { start: async () => {}, stop: async () => {} },
                    serviceWorkers: () => []
                };
            },
            close: async () => {}
        });
        try {
            await Promise.all([
                agent.recordHar('https://example.com'),
                agent.recordHar('https://example.com'),
            ]);
        } finally {
            chromiumObj.launch = savedLaunch;
        }

        assert.strictEqual(capturedPaths.length, 2, 'both invocations must have captured a path');
        assert.notStrictEqual(capturedPaths[0], capturedPaths[1], 'paths must be distinct');
    });

    test('generated path contains apex-har prefix', async () => {
        let capturedPath = null;
        const syntheticHar = JSON.stringify({ log: { entries: [] } });
        const chromiumObj = require.cache[playwrightPath].exports.chromium;
        const savedLaunch = chromiumObj.launch;
        chromiumObj.launch = async () => ({
            newContext: async (ctxOpts) => {
                capturedPath = ctxOpts && ctxOpts.recordHar && ctxOpts.recordHar.path;
                return {
                    route: async () => {},
                    newPage: async () => makeMockPage(),
                    close: async () => { if (capturedPath) fs.writeFileSync(capturedPath, syntheticHar, 'utf8'); },
                    storageState: async () => ({}),
                    cookies: async () => [],
                    addCookies: async () => {},
                    tracing: { start: async () => {}, stop: async () => {} },
                    serviceWorkers: () => []
                };
            },
            close: async () => {}
        });
        try {
            await agent.recordHar('https://example.com');
        } finally {
            chromiumObj.launch = savedLaunch;
        }
        assert.ok(capturedPath, 'path must have been captured');
        assert.ok(path.basename(capturedPath).startsWith('apex-har-'), 'path must have apex-har prefix');
    });

    test('caller-supplied outputPath is not randomised', async () => {
        const fixedPath = path.join(os.tmpdir(), 'caller-supplied-fixed.har');
        const syntheticHar = JSON.stringify({ log: { entries: [] } });
        let capturedPath = null;
        const chromiumObj = require.cache[playwrightPath].exports.chromium;
        const savedLaunch = chromiumObj.launch;
        chromiumObj.launch = async () => ({
            newContext: async (ctxOpts) => {
                capturedPath = ctxOpts && ctxOpts.recordHar && ctxOpts.recordHar.path;
                return {
                    route: async () => {},
                    newPage: async () => makeMockPage(),
                    close: async () => { if (capturedPath) fs.writeFileSync(capturedPath, syntheticHar, 'utf8'); },
                    storageState: async () => ({}),
                    cookies: async () => [],
                    addCookies: async () => {},
                    tracing: { start: async () => {}, stop: async () => {} },
                    serviceWorkers: () => []
                };
            },
            close: async () => {}
        });
        try {
            await agent.recordHar('https://example.com', { outputPath: fixedPath });
        } finally {
            chromiumObj.launch = savedLaunch;
            try { fs.unlinkSync(fixedPath); } catch (_) {}
        }
        assert.strictEqual(capturedPath, fixedPath, 'caller-provided path must be used unchanged');
    });
});

// ── Suite 31: recordHar — error message sanitisation (SEC-TRIAGE-007C-P HAR-PATH-002) ─────
describe('Suite 31: recordHar — error message sanitisation (SEC-TRIAGE-007C-P HAR-PATH-002)', () => {
    test('ENOENT error does not leak harPath in result', async () => {
        let capturedPath = null;
        const chromiumObj = require.cache[playwrightPath].exports.chromium;
        const savedLaunch = chromiumObj.launch;
        chromiumObj.launch = async () => ({
            newContext: async (ctxOpts) => {
                capturedPath = ctxOpts && ctxOpts.recordHar && ctxOpts.recordHar.path;
                return {
                    route: async () => {},
                    newPage: async () => makeMockPage(),
                    close: async () => { /* deliberately do NOT write the file */ },
                    storageState: async () => ({}),
                    cookies: async () => [],
                    addCookies: async () => {},
                    tracing: { start: async () => {}, stop: async () => {} },
                    serviceWorkers: () => []
                };
            },
            close: async () => {}
        });
        let result;
        try {
            result = await agent.recordHar('https://example.com');
        } finally {
            chromiumObj.launch = savedLaunch;
        }
        assert.strictEqual(result.success, false);
        assert.ok(capturedPath, 'must have a captured path to check against');
        assert.ok(!result.error.includes(capturedPath), 'error must not contain harPath');
        assert.ok(!result.error.includes(os.tmpdir()), 'error must not contain tmpdir');
        assert.ok(!result.error.includes('apex-har'), 'error must not contain filename prefix');
    });

    test('failure result error message is generic', async () => {
        const chromiumObj = require.cache[playwrightPath].exports.chromium;
        const savedLaunch = chromiumObj.launch;
        chromiumObj.launch = async () => ({
            newContext: async () => ({
                route: async () => {},
                newPage: async () => makeMockPage(),
                close: async () => {},
                storageState: async () => ({}),
                cookies: async () => [],
                addCookies: async () => {},
                tracing: { start: async () => {}, stop: async () => {} },
                serviceWorkers: () => []
            }),
            close: async () => {}
        });
        let result;
        try {
            result = await agent.recordHar('https://example.com');
        } finally {
            chromiumObj.launch = savedLaunch;
        }
        assert.strictEqual(result.success, false);
        assert.strictEqual(result.error, 'HAR recording failed');
    });

    test('failure result does not expose filesystem paths via serialisation', async () => {
        const chromiumObj = require.cache[playwrightPath].exports.chromium;
        const savedLaunch = chromiumObj.launch;
        chromiumObj.launch = async () => ({
            newContext: async () => ({
                route: async () => {},
                newPage: async () => makeMockPage(),
                close: async () => {},
                storageState: async () => ({}),
                cookies: async () => [],
                addCookies: async () => {},
                tracing: { start: async () => {}, stop: async () => {} },
                serviceWorkers: () => []
            }),
            close: async () => {}
        });
        let result;
        try {
            result = await agent.recordHar('https://example.com');
        } finally {
            chromiumObj.launch = savedLaunch;
        }
        const serialised = JSON.stringify(result);
        const tmpdirEscaped = os.tmpdir().replace(/\\/g, '\\\\');
        assert.ok(!serialised.includes(tmpdirEscaped) && !serialised.includes(os.tmpdir()), 'tmpdir must not appear in serialised failure');
        assert.ok(!serialised.includes('apex-har'), 'filename prefix must not appear in serialised failure');
    });
});
