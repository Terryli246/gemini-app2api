import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { createGateway } from '../src/gateway/app.mjs';
import { createCaptureResponse } from '../src/gateway/mcp-core.mjs';
import { StateStore, fault } from '../src/gateway/state.mjs';

const origin = 'http://127.0.0.1:8765';
const model = 'gemini-neon';
const chatBody = { model, messages: [{ role: 'user', content: 'Synthetic request' }] };
const accounts = ['acc-a', 'acc-b'];
const usageTime = '2026-01-02T03:04:05.000Z';

async function setup(t, { runTurn, ...options } = {}) {
  const directory = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()), 'gateway-bind-'));
  const password = 'synthetic-binding-test-password';
  const store = new StateStore({ directory, adminPassword: password });
  for (const id of accounts) store.data.accounts.push({ id, enabled: true, refreshToken: 'synthetic-grant' });
  const key = store.createKey('Synthetic key');
  const turns = [];
  const app = createGateway({
    store,
    publicOrigin: origin,
    provider: {
      async runTurn(accountId, body) {
        turns.push(accountId);
        await runTurn?.(accountId);
        return { id: 'chatcmpl-synthetic', created: 0, model: body.model, content: 'Synthetic response', calls: [] };
      },
    },
    ...options,
  });
  t.after(async () => {
    await app.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  // Drive the real HTTP handler with in-memory request and response streams.
  const handle = app.server.listeners('request')[0];
  async function request(url, { method = 'GET', headers = {}, body } = {}) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = method;
    req.url = url;
    req.socket = { remoteAddress: '127.0.0.1' };
    req.headers = {
      host: new URL(origin).host,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    };
    req.rawHeaders = Object.entries(req.headers).flat();
    const res = createCaptureResponse();
    await handle(req, res);
    return { status: res.statusCode, headers: res, body: JSON.parse(res.bodyText()) };
  }
  const login = await request('/admin/api/login', { method: 'POST', headers: { origin }, body: { password } });
  assert.equal(login.status, 200);
  const session = { cookie: login.headers.getHeader('set-cookie').split(';')[0] };
  const adminHeaders = { ...session, origin, 'x-csrf-token': login.body.csrf };
  const keyPath = '/admin/keys/' + key.id;
  const bind = accountId => request(keyPath + '/bind', {
    method: 'POST', headers: adminHeaders, body: { accountId },
  });
  const api = (url, body, headers = {}) => request(url, {
    method: 'POST', body, headers: { authorization: 'Bearer ' + key.key, ...headers },
  });
  return {
    directory, store, app, key, turns, request, keyPath, session, adminHeaders, bind, api,
    chat: headers => api('/v1/chat/completions', chatBody, headers),
    mcp: (name, args) => api('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  };
}

test('bound key routes Chat Completions, Responses, and MCP only to its account despite old affinity', async t => {
  const f = await setup(t);
  const headers = { 'x-session-id': 'reused-session' };
  assert.equal((await f.chat(headers)).status, 200);
  assert.deepEqual(f.turns.splice(0), ['acc-a']);
  assert.equal((await f.bind('acc-b')).status, 200);

  assert.equal((await f.chat(headers)).status, 200);
  assert.equal((await f.api('/v1/responses', { model, input: 'Synthetic request' }, headers)).status, 200);
  const mcp = await f.mcp('ask_gemini', { prompt: 'Synthetic request', model });
  assert.match(mcp.body.result.content[0].text, /Synthetic response/);
  assert.deepEqual(f.turns, ['acc-b', 'acc-b', 'acc-b']);
  assert.deepEqual(f.app.pool.failovers, []);
});

test('unbound keys with a null or absent accountId keep round-robin and session affinity', async t => {
  const f = await setup(t);
  assert.equal(f.store.data.keys[0].accountId, null);
  assert.equal((await f.chat()).status, 200);
  delete f.store.data.keys[0].accountId;
  assert.equal((await f.chat()).status, 200);
  const headers = { 'x-session-id': 'unbound-session' };
  assert.equal((await f.chat(headers)).status, 200);
  assert.equal((await f.chat(headers)).status, 200);
  assert.deepEqual(f.turns, ['acc-a', 'acc-b', 'acc-a', 'acc-a']);
});

test('disabled, not-ready, saturated, and removed bound accounts return explicit 503 errors', async t => {
  const f = await setup(t);
  assert.equal((await f.bind('acc-b')).status, 200);
  const account = f.store.data.accounts[1];
  const expectUnavailable = async code => {
    const response = await f.chat();
    assert.equal(response.status, 503);
    assert.equal(response.body.error.code, code);
  };

  account.enabled = false;
  await expectUnavailable('ACCOUNT_DISABLED');
  account.enabled = true;
  account.status = 'login_required';
  await expectUnavailable('ACCOUNT_UNAVAILABLE');
  account.status = 'ready';
  f.app.pool.stats(account.id).inFlight = 2;
  await expectUnavailable('ACCOUNT_UNAVAILABLE');
  f.app.pool.stats(account.id).inFlight = 0;
  f.store.data.accounts.pop();
  await expectUnavailable('ACCOUNT_UNAVAILABLE');
  assert.deepEqual(f.turns, []);
  const detail = await f.request(f.keyPath, { headers: f.adminHeaders });
  assert.equal(detail.body.accountId, 'acc-b');
  assert.equal(detail.body.boundAccount, null);
});

test('bound keys respect the deployment allowlist and do not fail over after upstream quota errors', async t => {
  const restricted = await setup(t, { routingAccountIds: ['acc-a'] });
  assert.equal((await restricted.bind('acc-b')).status, 200);
  const excluded = await restricted.chat();
  assert.equal(excluded.status, 503);
  assert.equal(excluded.body.error.code, 'ACCOUNT_UNAVAILABLE');
  assert.deepEqual(restricted.turns, []);

  const limited = await setup(t, { runTurn: () => { throw fault('UPSTREAM_QUOTA', 429); } });
  assert.equal((await limited.bind('acc-b')).status, 200);
  const upstream = await limited.chat();
  assert.equal(upstream.status, 429);
  assert.equal(upstream.body.error.code, 'UPSTREAM_QUOTA');
  assert.deepEqual(limited.turns, ['acc-b']);
});

test('admin binding and details require session and CSRF, and persist the binding', async t => {
  const f = await setup(t);
  const post = { method: 'POST', body: { accountId: 'acc-b' } };
  assert.equal((await f.request(f.keyPath, { headers: { origin } })).status, 401);
  assert.equal((await f.request(f.keyPath + '/bind', { ...post, headers: { origin } })).status, 401);
  assert.equal((await f.request(f.keyPath, { headers: f.session })).status, 403);
  assert.equal((await f.request(f.keyPath + '/bind', { ...post, headers: { ...f.session, origin } })).status, 403);
  assert.equal((await f.request(f.keyPath + '/bind', { ...post, headers: { ...f.adminHeaders, origin: 'http://other.invalid' } })).status, 403);
  assert.equal((await f.bind(null)).status, 400);
  assert.equal((await f.bind('acc-missing')).status, 404);

  const bound = await f.bind('acc-b');
  assert.equal(bound.status, 200);
  assert.equal(bound.body.accountId, 'acc-b');
  assert.deepEqual(bound.body.boundAccount, {
    id: 'acc-b', enabled: true, status: 'ready', quota: { usageUpdatedAt: null, usageRows: [] },
  });
  const getHeaders = { ...f.session, 'x-csrf-token': f.adminHeaders['x-csrf-token'] };
  for (const url of [f.keyPath, '/admin/api/keys/' + f.key.id]) {
    const detail = await f.request(url, { headers: getHeaders });
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.body, bound.body);
    assert.deepEqual(Object.keys(detail.body).sort(), ['accountId', 'boundAccount', 'createdAt', 'id', 'label', 'lastUsedAt', 'revokedAt']);
  }
  const reopened = new StateStore({ directory: f.directory });
  assert.equal(reopened.authenticate(f.key.key).accountId, 'acc-b');

  f.store.revokeKey(f.key.id);
  assert.equal((await f.request(f.keyPath, { headers: getHeaders })).status, 404);
  assert.equal((await f.bind('acc-a')).status, 404);
});

test('bound MCP quota reads only the latest saved usage rows for its account', async t => {
  const f = await setup(t);
  const quota = providerPercent => ({
    source: 'official', provider: 'google-robin', status: 'ok', usageUpdatedAt: usageTime,
    usageRows: [{ label: 'Synthetic usage', providerPercent, sourcePath: 'getUsageInfo.3[0].2[0]' }],
  });
  f.store.data.accounts[0].quota = quota(82);
  f.store.data.accounts[1].quota = quota(37);
  assert.equal((await f.bind('acc-b')).status, 200);
  f.store.data.accounts[1].quota = quota(49);

  const response = await f.mcp('gemini_quota', {});
  const text = response.body.result.content[0].text;
  assert.match(text, /49% used/);
  assert.ok(text.includes(usageTime));
  assert.doesNotMatch(text, /82%|37%|acc-a|acc-b/);
  const detail = await f.request(f.keyPath, { headers: f.adminHeaders });
  assert.equal(detail.body.boundAccount.quota.usageRows[0].providerPercent, 49);
  assert.deepEqual(f.turns, []);
});

test('rebinding prevents a request from reattaching to pending work on the previous account', async t => {
  let started, release;
  const entered = new Promise(resolve => { started = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const f = await setup(t, {
    allowAutomaticRecovery: true,
    runTurn: id => { if (id === 'acc-a') { started(); return pending; } },
  });
  assert.equal((await f.bind('acc-a')).status, 200);
  const headers = { 'x-session-id': 'same-before-and-after' };
  const before = f.chat(headers);
  let after;
  try {
    await Promise.race([entered, before]);
    assert.deepEqual(f.turns, ['acc-a']);
    assert.equal((await f.bind('acc-b')).status, 200);
    after = f.chat(headers);
    await setImmediate();
    assert.deepEqual(f.turns, ['acc-a', 'acc-b']);
    assert.equal((await after).status, 200);
  } finally {
    release();
    assert.equal((await before).status, 200);
    await after;
  }
});
