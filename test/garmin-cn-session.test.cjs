const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
    connectGarminCN, GarminCNFailure, preserveGarminCNRequestErrors
} = require('../src/utils/garmin_cn_session.ts');

const saved = {
    oauth1: { oauth_token: 'old', oauth_token_secret: 'dummy' },
    oauth2: { access_token: 'old' }
};
const fresh = {
    oauth1: { oauth_token: 'new', oauth_token_secret: 'dummy' },
    oauth2: { access_token: 'new' }
};

function fixture({ profileError, freshError, exported = saved } = {}) {
    const events = [];
    let clients = 0;
    return {
        events,
        create() {
            const id = ++clients;
            return {
                loadToken() { events.push(['load', id]); },
                async login() { events.push(['login', id]); },
                async getUserProfile() {
                    events.push(['profile', id]);
                    const error = id === 1 ? profileError : freshError;
                    if (error) throw error;
                    return { fullName: 'fixture' };
                },
                exportToken() { return id === 1 ? exported : fresh; }
            };
        },
        async persist(tokens, replace) {
            events.push(['persist', tokens, replace]);
        }
    };
}

test('accepts a saved session only after checking the profile; no redundant write', async () => {
    const f = fixture();
    await connectGarminCN(f.create, saved, f.persist);
    assert.deepEqual(f.events, [['load', 1], ['profile', 1]]);
});

test('persists a successful automatic refresh', async () => {
    const f = fixture({ exported: fresh });
    await connectGarminCN(f.create, saved, f.persist);
    assert.deepEqual(f.events, [['load', 1], ['profile', 1], ['persist', fresh, true]]);
});

test('re-authenticates once on confirmed rejection and verifies before replacing', async () => {
    const f = fixture({ profileError: new GarminCNFailure('HTTP 401', true) });
    await connectGarminCN(f.create, saved, f.persist);
    assert.deepEqual(f.events, [
        ['load', 1], ['profile', 1], ['login', 2], ['profile', 2], ['persist', fresh, true]
    ]);
});

test('does not log in again or replace the session on a transport failure', async () => {
    const failure = new GarminCNFailure('ETIMEDOUT');
    const f = fixture({ profileError: failure });
    await assert.rejects(connectGarminCN(f.create, saved, f.persist), failure);
    assert.deepEqual(f.events, [['load', 1], ['profile', 1]]);
});

test('fails closed if the fresh login cannot verify its profile', async () => {
    const err = new GarminCNFailure('HTTP 403');
    const f = fixture({ profileError: new GarminCNFailure('HTTP 401', true), freshError: err });
    await assert.rejects(connectGarminCN(f.create, saved, f.persist), err);
    assert.deepEqual(f.events, [['load', 1], ['profile', 1], ['login', 2], ['profile', 2]]);
});

test('replaces a legacy malformed row instead of inserting another', async () => {
    const f = fixture({ exported: fresh });
    await connectGarminCN(f.create, { legacy: true }, f.persist);
    assert.deepEqual(f.events, [['login', 1], ['profile', 1], ['persist', fresh, true]]);
});

function exchangeError(code, status) {
    return {
        code,
        config: { url: 'https://connectapi.garmin.cn/oauth-service/oauth/exchange/user/2.0?token=do-not-print' },
        response: status ? { status, data: { token: 'do-not-print' } } : undefined
    };
}

test('preserves nested exchange failure instead of misclassifying a starting 401', async () => {
    const http = {
        async handleResponseError() {
            return this.handleResponseError(exchangeError('ECONNRESET'));
        }
    };
    preserveGarminCNRequestErrors(http);
    await assert.rejects(http.handleResponseError({
        config: { url: 'https://connectapi.garmin.cn/profile' },
        response: { status: 401 }
    }), error => !error.canRenew &&
        /OAuth2 exchange.*ECONNRESET/.test(error.message) &&
        !error.message.includes('do-not-print'));
});

test('treats final exchange 401 as recoverable but not 403 or 429', async () => {
    const http = { async handleResponseError() { assert.fail('unexpected refresh'); } };
    preserveGarminCNRequestErrors(http);
    for (const status of [401, 403, 429]) {
        await assert.rejects(http.handleResponseError(exchangeError(undefined, status)),
            error => error.canRenew === (status === 401) &&
                error.message.includes(`HTTP ${status}`) &&
                !error.message.includes('do-not-print'));
    }
});

test('initial 401 with an unclassified refresh failure does not trigger fresh login', async () => {
    const http = { async handleResponseError() { throw new Error('private details'); } };
    preserveGarminCNRequestErrors(http);
    await assert.rejects(http.handleResponseError({
        config: { url: 'https://connectapi.garmin.cn/profile' },
        response: { status: 401 }
    }), error => !error.canRenew && !error.message.includes('private details'));
});

test('the real CLI entrypoint awaits the sync and handles a rejected promise', async () => {
    const { SourceTextModule, SyntheticModule, createContext } = require('node:vm');
    const { readFileSync } = require('node:fs');
    const { stripTypeScriptTypes } = require('node:module');
    const source = readFileSync(require.resolve('../src/sync_garmin_cn_to_global.ts'), 'utf8');
    const failure = new GarminCNFailure('Garmin CN: OAuth2 exchange failed (ECONNRESET)');
    let finish;
    const completed = new Promise(resolve => { finish = resolve; });
    const failed = [];
    let barkCalls = 0;
    const context = createContext({
        process: { env: {} },
        require(name) {
            if (name === 'axios') return { get() { barkCalls++; } };
            if (name === '@actions/core') return { setFailed(message) { failed.push(message); finish(); } };
            throw new Error(`Unexpected module: ${name}`);
        }
    });
    const entry = new SourceTextModule(stripTypeScriptTypes(source), { context });
    const stubs = {
        './utils/garmin_cn': {
            syncGarminCN2GarminGlobal: async () => { await Promise.resolve(); throw failure; }
        },
        './utils/garmin_cn_session': { GarminCNFailure }
    };
    await entry.link(specifier => {
        const exports = stubs[specifier];
        assert.ok(exports, specifier);
        return new SyntheticModule(Object.keys(exports), function () {
            for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
        }, { context });
    });
    await entry.evaluate();
    await completed;
    assert.deepEqual(failed, [failure.message]);
    assert.equal(barkCalls, 0);
});

test('retries only transient reads of the CN profile', async () => {
    const http = { async handleResponseError() { assert.fail('unexpected refresh'); } };
    preserveGarminCNRequestErrors(http);
    for (const [url, method, code, retry] of [
        ['https://connectapi.garmin.cn/userprofile-service/socialProfile?private=1', 'get', 'ETIMEDOUT', true],
        ['https://connectapi.garmin.cn/userprofile-service/socialProfile', 'get', 'ERR_TLS_CERT_ALTNAME_INVALID', false],
        ['https://connectapi.garmin.cn/oauth-service/oauth/exchange/user/2.0', 'post', 'ETIMEDOUT', false],
        ['https://connectapi.garmin.com/userprofile-service/socialProfile', 'get', 'ETIMEDOUT', false]
    ]) {
        await assert.rejects(http.handleResponseError({ config: { url, method }, cause: { code, syscall: 'connect' } }),
            e => e.retryProfile === retry && !e.canRenew && !e.message.includes('private=1'));
    }
});

test('profile transport retries are bounded and never reauthenticate or overwrite a session', async () => {
    const failure = new GarminCNFailure('profile ETIMEDOUT', false, true);
    const f = fixture({ profileError: failure });
    const waits = [];
    await assert.rejects(connectGarminCN(f.create, saved, f.persist, undefined, async ms => { waits.push(ms); }), failure);
    assert.deepEqual(waits, [750, 1500]);
    assert.deepEqual(f.events, [['load', 1], ['profile', 1], ['profile', 1], ['profile', 1]]);
});

test('a successful profile retry continues with the original saved session', async () => {
    let attempts = 0;
    let logins = 0;
    const client = {
        loadToken() {},
        async getUserProfile() {
            if (++attempts === 1) throw new GarminCNFailure('profile ETIMEDOUT', false, true);
            return { fullName: 'fixture' };
        },
        async login() { logins++; },
        exportToken() { return saved; }
    };
    assert.equal(await connectGarminCN(() => client, saved, () => assert.fail('unneeded persist'), undefined,
        async () => {}), client);
    assert.equal(attempts, 2);
    assert.equal(logins, 0);
});
