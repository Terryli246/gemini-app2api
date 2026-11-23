import test from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { fixture, tools, toolBlock, textFrame } from './gateway-fixture.mjs';
import { automaticRecoveryKind, toolRecoveryInstruction } from '../src/gateway/automatic-recovery.mjs';
import { openDirectTurn } from '../src/gateway/native-transport.mjs';
import { frameGrpcMessage } from '../native-wire/robin-current.mjs';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
const input = { model: 'gemini-argon', messages: [{ role: 'user', content: 'Continue the synthetic lookup task.' }], tools };
const headers = { 'X-Session-ID': 'automatic_continuity' };
const reset = () => Object.assign(Error('Synthetic reset'), { code: 'NATIVE_STREAM_RESET', status: 502 });
const quota = () => Object.assign(Error('Synthetic quota'), { code: 'NATIVE_QUOTA_EXHAUSTED', status: 429 });
const bad = '```tool_call\nnot json\n```';
const send = (f, body = input) => f.api('/v1/chat/completions', { method: 'POST', body, headers });
const options = { accountCount: 4, allowFailover: false, allowAutomaticRecovery: true };

test('reset, empty and bad tool JSON recover within one HTTP request and caller loop continues', async t => {
  const f = await fixture({ ...options, turns: [reset(), '', bad, toolBlock, 'Workflow completed.'] }); t.after(f.close);
  const response = await send(f); assert.equal(response.status, 200);
  const message = (await response.json()).choices[0].message;
  assert.equal(message.tool_calls.length, 1); assert.equal(message.tool_calls[0].function.name, 'fixture_lookup');
  assert.equal(response.headers.get('x-gemini-provider-attempts'), '4');
  assert.equal(response.headers.get('x-gemini-failover-count'), '3');
  assert.equal(response.headers.get('x-gemini-failover-reason'), 'tool_protocol');
  assert.equal(response.headers.get('x-gemini-recovery-errors'), 'NATIVE_STREAM_RESET,EMPTY_NATIVE_RESPONSE,INVALID_TOOL_JSON');
  const first = f.app.overview().requests[0];
  assert.equal(first.providerFailures.length, 3); assert.equal(new Set([...first.providerFailures.map(x => x.accountId), first.accountId]).size, 4);
  assert.ok(f.seen.every(x => x.modeCategory === 3 && x.thinkingLevel === 2));
  assert.ok(f.seen[3].messages[0].content.includes('[Gateway automatic recovery:'));
  assert.ok(f.seen[3].messages[0].content.includes(input.messages[0].content));
  // Execute only the delivered, validated synthetic tool exactly once.
  let callerExecutions = 0; const call = message.tool_calls[0];
  assert.deepEqual(JSON.parse(call.function.arguments), { key: 'sample' }); callerExecutions++;
  const next = await send(f, { ...input, messages: [...input.messages, { role: 'assistant', ...message }, { role: 'tool', tool_call_id: call.id, content: 'Synthetic linked result' }] });
  assert.equal(next.status, 200); assert.equal((await next.json()).choices[0].message.content, 'Workflow completed.');
  assert.equal(next.headers.get('x-gemini-provider-attempts'), '1');
  assert.equal(f.app.overview().requests[0].accountId, first.accountId); assert.equal(callerExecutions, 1);
  assert.ok(f.seen[4].messages[0].content.includes('Synthetic linked result'));
  assert.equal(f.seen[4].messages[0].content.includes('[Gateway automatic recovery:'), false);
});

test('format correction survives a later quota switch, without modifying the canonical input', async t => {
  const original = JSON.stringify(input);
  const f = await fixture({ ...options, turns: [bad, quota(), toolBlock] }); t.after(f.close);
  const response = await send(f); assert.equal(response.status, 200); await response.text();
  assert.equal(f.seen.length, 3);
  assert.ok(f.seen[1].messages[0].content.includes('[Gateway automatic recovery:'));
  assert.deepEqual(f.seen[1].messages, f.seen[2].messages);
  assert.equal(JSON.stringify(input), original);
});

test('automatic recovery does not stop at the legacy one-empty allowance', async t => {
  const f = await fixture({ ...options, allowEmptyResponseFailover: true, turns: ['', '', '', 'Recovered'] }); t.after(f.close);
  const response = await send(f); assert.equal(response.status, 200); assert.match(await response.text(), /Recovered/);
  assert.equal(f.seen.length, 4); assert.equal(response.headers.get('x-gemini-failover-reason'), 'empty_response');
});

test('quota refusals do not consume the four-attempt non-quota budget; a later explicit replay remains allowed', async t => {
  const f = await fixture({ ...options, accountCount: 7, turns: [quota(), reset(), '', bad, bad, toolBlock] }); t.after(f.close);
  const response = await send(f); assert.equal(response.status, 502); assert.equal((await response.json()).error.code, 'INVALID_TOOL_JSON');
  assert.equal(f.seen.length, 5); assert.equal(response.headers.get('x-gemini-provider-attempts'), '5');
  const request = f.app.overview().requests[0];
  assert.equal(new Set(request.providerFailures.map(x => x.accountId)).size, 5);
  const replay = await send(f); assert.equal(replay.status, 200);
  assert.match(await replay.text(), /fixture_lookup/); assert.equal(f.seen.length, 6);
  assert.ok(f.app.pool.listSessions().every(x => !x.inFlight));
});

test('automatic recovery is opt-in and never overrides auth, refusal, downgrade or cancellation', async t => {
  for (const failure of [reset(), bad]) {
    const f = await fixture({ turns: [failure, 'Must not run'], allowFailover: false }); t.after(f.close);
    const response = await send(f); assert.equal(response.status, failure instanceof Error ? 422 : 502); await response.text(); assert.equal(f.seen.length, 1);
  }
  for (const failure of [Object.assign(Error('Synthetic auth'), { code: 'NATIVE_PERMISSION_OR_AUTH', status: 403 }), { text: 'Wrong model', mode: 6 }]) {
    const f = await fixture({ ...options, turns: [failure, 'Must not run'] }); t.after(f.close);
    const response = await send(f); assert.ok(response.status >= 400); await response.text(); assert.equal(f.seen.length, 1);
  }
  const f = await fixture(options); t.after(f.close); const controller = new AbortController(); let attempts = 0;
  await assert.rejects(f.app.pool.run({ owner: 'synthetic', sessionId: 'cancelled', signal: controller.signal }, async () => {
    attempts++; controller.abort(); throw Object.assign(reset(), { nativeEvidence: { phase: 'read', upstreamHttpStatus: 200, grpcStatus: null } });
  }), { code: 'REQUEST_CANCELLED' });
  assert.equal(attempts, 1);
});

test('tool regeneration still enforces schemas, tool-choice and parallel restrictions', async t => {
  const wrongSchema = toolBlock.replace('"sample"', '3');
  const f = await fixture({ ...options, turns: [wrongSchema, toolBlock] }); t.after(f.close);
  const response = await send(f); assert.equal(response.status, 200); const result = await response.json();
  assert.equal(result.choices[0].message.tool_calls.length, 1);
  assert.equal(response.headers.get('x-gemini-recovery-errors'), 'TOOL_ARGUMENT_SCHEMA_MISMATCH');
  const noTools = await fixture({ ...options, turns: [toolBlock, 'Answer without tools.'] }); t.after(noTools.close);
  const resultNone = await send(noTools, { ...input, tool_choice: 'none' }); assert.equal(resultNone.status, 200);
  assert.equal((await resultNone.json()).choices[0].message.tool_calls, undefined);
});

test('Responses SSE hides recoverable zero-output intermediate failures before any output commits', async t => {
  const f = await fixture({ ...options, turns: [reset(), 'Continued normally'] }); t.after(f.close);
  const response = await f.api('/v1/responses', { method: 'POST', headers, body: { model: input.model, input: 'Continue.', stream: true } });
  assert.equal(response.status, 200); const wire = await response.text();
  assert.match(wire, /response.completed/); assert.doesNotMatch(wire, /response.failed|NATIVE_STREAM_RESET|FAILED_REQUEST_REPLAY_BLOCKED/);
  assert.equal(response.headers.get('x-gemini-recovery-errors'), 'NATIVE_STREAM_RESET'); assert.equal(f.seen.length, 2);
});

test('native refusal and unsupported outputs are terminal rather than regenerated', async t => {
  for (const clientFields of [[m(13, m(1, Buffer.from('Synthetic refusal')))], [m(1, m(7, Buffer.from('Synthetic alternate text')))]]) {
    const f = await fixture(options); t.after(f.close); let attempts = 0;
    f.app.provider.openTurn = () => { attempts++; return { events: (async function* () {
      yield { type: 'frame', bytes: m(1003, m(1, Buffer.concat([...clientFields, v(9, 1), m(30, Buffer.from('Used 4 Neon High model')), v(41, 3), v(42, 2)]))) };
      yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
    })(), cancel() {} }; };
    const response = await send(f); assert.equal(response.status, 422); await response.text(); assert.equal(attempts, 1);
  }
});

test('format recovery requires clean verified completion and accepts only fixed correction codes', () => {
  const e = { code: 'INVALID_TOOL_JSON', status: 502, nativeEvidence: { phase: 'validate', upstreamHttpStatus: 200, grpcStatus: 0, wireEnded: true, modelCompleted: true, observedMode: 3, nativeRefusalPresent: false } };
  assert.equal(automaticRecoveryKind(e, input.model), 'tool_protocol');
  for (const patch of [{ modelCompleted: false }, { grpcStatus: null }, { nativeRefusalPresent: true }, { observedMode: 6 }, { http2ResetCode: 8 }, { downgradeReason: 6 }]) assert.equal(automaticRecoveryKind({ ...e, nativeEvidence: { ...e.nativeEvidence, ...patch } }, input.model), null);
  assert.equal(toolRecoveryInstruction('PRIVATE_MODEL_TEXT'), null);
  assert.equal(automaticRecoveryKind({ ...e, code: 'TOOL_SIZE_LIMIT' }, input.model), null);
});

test('health identifies automatic recovery and explicit admin tests never regenerate', async t => {
  const f = await fixture({ ...options, turns: [bad, toolBlock] }); t.after(f.close);
  const health = await (await f.request('/health')).json(); assert.equal(health.automaticRecoveryEnabled, true); assert.equal(health.liveValidation, false);
  const response = await f.admin('accounts/acc-0/test', { method: 'POST', body: { model: input.model } });
  assert.equal(response.status, 502); await response.text(); assert.equal(f.seen.length, 1); assert.equal(f.app.pool.failovers.length, 0);
});

for (const route of ['chat/completions', 'responses']) for (const stream of [false, true]) {
  test(`${route} stream=${stream}: boundary recovery switches after error, then successful turns stay sticky`, async t => {
    const f = await fixture({ ...options, accountCount: 6, turns: [...Array.from({ length: 4 }, reset), 'Recovered', 'Still healthy'] }); t.after(f.close);
    const body = route === 'responses' ? { model: input.model, input: 'Continue the synthetic task.', stream } : { ...input, stream };
    const post = () => f.api('/v1/' + route, { method: 'POST', body, headers });
    const first = await post(); assert.equal(first.status, route === 'responses' ? 400 : 422);
    const terminal = (await first.json()).error; assert.equal(terminal.code, 'GENERATION_FAILED'); assert.equal(terminal.upstream_code, 'NATIVE_STREAM_RESET');
    const failed = f.app.overview().requests[0]; assert.equal(failed.providerAttempts, 4);
    const recovered = await post(); assert.equal(recovered.status, 200); assert.match(await recovered.text(), /Recovered/);
    assert.equal(recovered.headers.get('x-gemini-failover-reason'), 'transport');
    assert.equal(recovered.headers.get('x-gemini-provider-attempts'), '1');
    const selected = f.app.overview().requests[0].accountId;
    assert.notEqual(selected, failed.accountId); // preference hint, not a blacklist of all prior attempts
    const healthy = await post(); assert.equal(healthy.status, 200); await healthy.text();
    assert.equal(f.app.overview().requests[0].accountId, selected);
    assert.equal(healthy.headers.get('x-gemini-failover-reason'), null);
    assert.equal(f.seen.length, 6);
  });
}

test('boundary recovery immediately prefers another eligible account without a cooldown', async t => {
  const f = await fixture({ ...options, turns: [...Array.from({ length: 4 }, reset), 'Recovered', 'Sticky'] }); t.after(f.close);
  const first = await send(f); assert.equal(first.status, 422); await first.text();
  const failedAccount = f.app.overview().requests[0].accountId;
  const retry = await send(f); assert.equal(retry.status, 200); await retry.text();
  const recoveredAccount = f.app.overview().requests[0].accountId; assert.notEqual(recoveredAccount, failedAccount);
  const next = await send(f); assert.equal(next.status, 200); await next.text();
  assert.equal(f.app.overview().requests[0].accountId, recoveredAccount);
});

test('a sole eligible account recovers 1 transient transport drop automatically, exhausts cleanly after 2, and never same-account retries quota/auth', async t => {
  const closedEarly = () => Object.assign(Error('Synthetic EOF'), { code: 'NATIVE_STREAM_CLOSED_EARLY', status: 502 });
  // Single transient drop recovers within the same HTTP request (2 attempts on sole account)
  const auto = await fixture({ ...options, accountCount: 1, turns: [closedEarly(), 'Auto-recovered'] }); t.after(auto.close);
  const ok = await send(auto); assert.equal(ok.status, 200); assert.match(await ok.text(), /Auto-recovered/);
  assert.equal(ok.headers.get('x-gemini-provider-attempts'), '2');
  assert.equal(ok.headers.get('x-gemini-recovery-errors'), 'NATIVE_STREAM_CLOSED_EARLY');
  assert.equal(auto.seen.length, 2);

  // Two consecutive drops exhaust bounded single-account recovery with no local cooldown; next request succeeds
  const f = await fixture({ ...options, accountCount: 1, turns: [reset(), reset(), 'Recovered'] }); t.after(f.close);
  const failed = await send(f); assert.equal(failed.status, 422); assert.equal((await failed.json()).error.code, 'GENERATION_FAILED');
  assert.equal(failed.headers.get('x-gemini-provider-attempts'), '2');
  assert.equal(f.seen.length, 2); assert.equal(Object.hasOwn(f.app.pool.stats('acc-0'), 'cooldownUntil'), false);
  const retry = await send(f); assert.equal(retry.status, 200); assert.match(await retry.text(), /Recovered/); assert.equal(f.seen.length, 3);

  // Quota (429) and auth (403) must NEVER retry on the same sole account
  for (const terminal of [quota(), Object.assign(Error('Synthetic auth'), { code: 'NATIVE_PERMISSION_OR_AUTH', status: 403 })]) {
    const q = await fixture({ ...options, accountCount: 1, turns: [terminal, 'Must not run'] }); t.after(q.close);
    const res = await send(q); assert.equal(res.status, terminal.status); await res.text();
    assert.equal(q.seen.length, 1);
  }
});

test('boundary selection rechecks disabled and busy alternatives, even with extra-attempt recovery switched off', async t => {
  const f = await fixture({ ...options, accountCount: 6, turns: [...Array.from({ length: 4 }, reset), 'Recovered'] }); t.after(f.close);
  const first = await send(f); assert.equal(first.status, 422); await first.text();
  const failed = new Set(f.app.overview().requests[0].providerFailures.map(x => x.accountId));
  const alternatives = f.store.data.accounts.filter(a => !failed.has(a.id));
  f.store.data.accounts.filter(a => failed.has(a.id)).forEach(a => { a.enabled = false; });
  alternatives[0].enabled = false; f.app.pool.stats(alternatives[1].id).inFlight = 2;
  const unavailable = await send(f); assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).error.code, 'NO_AVAILABLE_ACCOUNTS'); assert.equal(f.seen.length, 4);
  f.app.pool.stats(alternatives[1].id).inFlight = 0; f.app.pool.allowAutomaticRecovery = false;
  const recovered = await send(f); assert.equal(recovered.status, 200); await recovered.text();
  assert.equal(f.app.overview().requests[0].accountId, alternatives[1].id); assert.equal(f.seen.length, 5);
});

test('boundary failure memory is session-scoped, not a reason to move another healthy session', async t => {
  const f = await fixture({ ...options, turns: ['Other session seed', ...Array.from({ length: 4 }, reset), 'Other session healthy', 'Recovered'] }); t.after(f.close);
  // Session failure hints must not move an unrelated healthy session.
  const other = () => f.api('/v1/chat/completions', { method: 'POST', body: input, headers: { 'X-Session-ID': 'independent_healthy' } });
  const seed = await other(); assert.equal(seed.status, 200); await seed.text();
  const healthyAccount = f.app.overview().requests[0].accountId;
  const failure = await send(f); assert.equal(failure.status, 422); await failure.text();
  const failedAccount = f.app.overview().requests[0].accountId;
  const healthy = await other(); assert.equal(healthy.status, 200); await healthy.text();
  assert.equal(f.app.overview().requests[0].accountId, healthyAccount);
  const recovered = await send(f); assert.equal(recovered.status, 200); await recovered.text();
  assert.notEqual(f.app.overview().requests[0].accountId, failedAccount);
});

test('boundary quota recovery starts elsewhere but still traverses every eligible account once', async t => {
  const f = await fixture({ ...options, turns: Array.from({ length: 8 }, quota) }); t.after(f.close);
  let lastAccount = null;
  for (let request = 0; request < 2; request++) {
    const response = await send(f); assert.equal(response.status, 429);
    assert.equal((await response.json()).error.code, 'NATIVE_QUOTA_EXHAUSTED');
    const row = f.app.overview().requests[0];
    assert.equal(row.providerAttempts, 4); assert.equal(new Set(row.providerFailures.map(x => x.accountId)).size, 4);
    if (lastAccount) assert.notEqual(row.providerFailures[0].accountId, lastAccount);
    lastAccount = row.accountId;
  }
  assert.equal(f.seen.length, 8);
});

for (const route of ['chat/completions', 'responses']) for (const kind of ['text', 'tool']) test(`${route}: committed ${kind} survives reset without regeneration or account switching`, async t => {
  const f = await fixture(options); t.after(f.close); let attempts = 0;
  const prefix = 'Accepted partial reply. ' + 'x'.repeat(2200);
  f.app.provider.openTurn = () => { attempts++; return { events: (async function* () {
    yield { type: 'frame', bytes: textFrame(kind === 'tool' ? toolBlock : prefix) };
    throw reset();
  })(), cancel() {} }; };
  const body = route === 'responses' ? { model: input.model, input: 'Continue.', tools: tools.map(t => ({ type: 'function', ...t.function })), stream: true } : { ...input, stream: true };
  const r = await f.api('/v1/' + route, { method: 'POST', body, headers }); assert.equal(r.status, 200);
  const wire = await r.text(), events = wire.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
  if (route === 'responses') {
    const terminal = events.at(-1);
    assert.equal(terminal.type, 'response.failed'); assert.equal(terminal.response.status, 'failed');
    assert.equal(terminal.response.error.code, 'NATIVE_STREAM_RESET'); assert.equal(terminal.response.error.status, 502);
    assert.ok(!events.some(e => e.type === 'response.completed' || e.type.endsWith('.done')));
  } else {
    const terminal = events.at(-1); assert.equal(terminal.error.code, 'NATIVE_STREAM_RESET'); assert.equal(terminal.error.status, 502);
    assert.doesNotMatch(wire, /\[DONE\]|"finish_reason":"(?:stop|tool_calls)"/);
  }
  assert.match(wire, kind === 'tool' ? /fixture_lookup/ : /Accepted partial reply/);
  assert.equal(attempts, 1); const row = f.app.overview().requests[0];
  assert.equal(row.providerAttempts, 1); assert.equal(row.outputIncomplete, true); assert.equal(row.errorCode, 'NATIVE_STREAM_RESET');
  assert.equal(f.app.pool.failovers.length, 0); assert.ok(f.app.pool.listSessions().every(s => !s.inFlight));
});

test('upstream gRPC 14 / HTTP 503 triggers bounded failover to healthy accounts and surfaces 503 NATIVE_UPSTREAM_UNAVAILABLE on global outage', async t => {
  const f = await fixture(options); t.after(f.close);
  let callIndex = 0;
  let globalOutage = false;
  f.app.provider.openTurn = (_token, opts) => {
    const idx = callIndex++;
    if (globalOutage || idx === 0) {
      return {
        events: (async function* () {
          yield { type: 'end', httpStatus: 200, grpcStatus: 14 };
        })(),
        getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 14, grpcMessage: '503:Service Unavailable', ended: true, receivedBytes: 0, requestBytes: 64 }),
        cancel() {},
      };
    }
    return {
      events: (async function* () {
        yield { type: 'frame', bytes: textFrame('Recovered from upstream 503', opts.modeCategory, opts.thinkingLevel) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
      cancel() {},
    };
  };

  // 1. Single-account gRPC 14 outage fails over automatically to second healthy account.
  const ok = await send(f, { model: 'gemini-argon', messages: [{ role: 'user', content: 'Hello' }] });
  assert.equal(ok.status, 200);
  const okBody = await ok.json();
  assert.equal(okBody.choices[0].message.content, 'Recovered from upstream 503');
  assert.equal(ok.headers.get('x-gemini-recovery-errors'), 'NATIVE_UPSTREAM_UNAVAILABLE');
  assert.equal(ok.headers.get('x-gemini-provider-attempts'), '2');
  const okRow = f.app.overview().requests[0];
  assert.equal(okRow.providerFailures[0].code, 'NATIVE_UPSTREAM_UNAVAILABLE');
  assert.equal(okRow.providerFailures[0].status, 503);
  assert.equal(okRow.providerFailures[0].nativeEvidence.grpcStatus, 14);
  assert.equal(okRow.providerFailures[0].nativeEvidence.upstreamMessage, '503:Service Unavailable');

  // 2. Global upstream outage surfaces 503 NATIVE_UPSTREAM_UNAVAILABLE after exhausting bounded failover.
  globalOutage = true;
  const outage = await send(f, { model: 'gemini-argon', messages: [{ role: 'user', content: 'Hello' }] });
  assert.equal(outage.status, 503);
  const outageBody = await outage.json();
  assert.equal(outageBody.error.code, 'NATIVE_UPSTREAM_UNAVAILABLE');
  assert.equal(outageBody.error.type, 'server_error');
  assert.match(outageBody.error.message, /HTTP 503 \/ gRPC UNAVAILABLE/);
  assert.equal(outage.headers.get('x-gemini-provider-attempts'), '4');
  const outageRow = f.app.overview().requests[0];
  assert.equal(outageRow.status, 503);
  assert.equal(outageRow.errorCode, 'NATIVE_UPSTREAM_UNAVAILABLE');
  assert.equal(outageRow.nativeEvidence.grpcStatus, 14);
});

test('real HTTP/2 503/gRPC 14 matrix covers general failover, automatic recovery, Responses, SSE, conflicting 503+13, and headersSent retry boundary', async t => {
  let behavior;
  const h2Server = http2.createServer();
  h2Server.on('stream', (stream) => {
    stream.on('error', () => {});
    stream.resume();
    stream.on('end', () => {
      const next = behavior();
      if (next.http503) {
        stream.respond({
          ':status': 503,
          'grpc-status': String(next.grpcStatus ?? 14),
          'grpc-message': encodeURIComponent(next.message ?? '503:Service Unavailable'),
        });
        stream.end();
        return;
      }
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      stream.on('wantTrailers', () => {
        stream.sendTrailers({
          'grpc-status': String(next.grpcStatus ?? 0),
          ...(next.message ? { 'grpc-message': encodeURIComponent(next.message) } : {}),
        });
      });
      if (next.text !== undefined) {
        stream.end(frameGrpcMessage(textFrame(next.text, next.mode ?? 3, 2)));
      } else {
        stream.end();
      }
    });
  });
  await new Promise((resolve) => h2Server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => h2Server.close(resolve)));
  const connect = () => http2.connect(`http://127.0.0.1:${h2Server.address().port}`);

  for (const cfg of [
    { name: 'general-failover', allowFailover: true, allowAutomaticRecovery: false },
    { name: 'automatic-recovery', allowFailover: false, allowAutomaticRecovery: true },
  ]) {
    for (const route of ['chat/completions', 'responses']) {
      for (const stream of [false, true]) {
        const f = await fixture({ accountCount: 3, allowFailover: cfg.allowFailover, allowAutomaticRecovery: cfg.allowAutomaticRecovery });
        t.after(f.close);
        let activeRes = null;
        let step1HeadersSent = null;
        f.app.server.prependListener('request', (_req, res) => { activeRes = res; });
        const origOpen = (token, opts) => openDirectTurn(token, opts, { connect });
        f.app.provider.openTurn = (token, opts) => {
          const turn = origOpen(token, opts);
          const wrapIter = async function* () {
            for await (const ev of turn.events) {
              if (ev.type === 'end' && step === 2) step1HeadersSent = activeRes?.headersSent;
              yield ev;
            }
          };
          return { ...turn, events: wrapIter() };
        };
        let step = 0;
        // Attempt 1: HTTP 503 + gRPC 14; Attempt 2: short fragment < 2048B + gRPC 14 (deferred SSE headers allow retry); Attempt 3: clean recovery.
        behavior = () => {
          const i = step++;
          if (i === 0) return { http503: true, grpcStatus: 14 };
          if (i === 1) return { grpcStatus: 14, message: '503:Service Unavailable', text: 'DISCARDED_SHORT_FRAGMENT' };
          return { grpcStatus: 0, text: `OK_${cfg.name}_${route}_${stream}` };
        };
        const body = route === 'responses'
          ? { model: 'gemini-argon', input: 'Hello', stream }
          : { model: 'gemini-argon', messages: [{ role: 'user', content: 'Hello' }], stream };
        const res = await f.api('/v1/' + route, { method: 'POST', body });
        assert.equal(res.status, 200, `${cfg.name}/${route}/${stream}`);
        if (stream) assert.equal(step1HeadersSent, false, 'short prefix must not commit SSE headers prematurely');
        const raw = await res.text();
        assert.match(raw, new RegExp(`OK_${cfg.name}_${route}_${stream}`));
        assert.doesNotMatch(raw, /DISCARDED_SHORT_FRAGMENT|NATIVE_UPSTREAM_UNAVAILABLE/);
        if (!stream) assert.equal(res.headers.get('x-gemini-provider-attempts'), '3');
        assert.equal(f.app.overview().requests[0].providerAttempts, 3);
        assert.equal(f.app.overview().requests[0].providerFailures[0].nativeEvidence.upstreamHttpStatus, 503);
        assert.equal(f.app.overview().requests[0].providerFailures[0].nativeEvidence.grpcStatus, 14);
      }
    }

    // Conflicting HTTP 503 + gRPC 13 stays 502 NATIVE_TURN_FAILED without recovering under automaticRecovery, and respects allowFailover=false.
    const fConflict = await fixture({ accountCount: 2, allowFailover: false, allowAutomaticRecovery: true });
    t.after(fConflict.close);
    fConflict.app.provider.openTurn = (token, opts) => openDirectTurn(token, opts, { connect });
    behavior = () => ({ http503: true, grpcStatus: 13, message: 'Internal edge fault' });
    const conflictRes = await fConflict.api('/v1/chat/completions', {
      method: 'POST',
      body: { model: 'gemini-argon', messages: [{ role: 'user', content: 'Hello' }] },
    });
    assert.equal(conflictRes.status, 502);
    assert.equal((await conflictRes.json()).error.code, 'NATIVE_TURN_FAILED');
    assert.equal(fConflict.app.overview().requests[0].providerAttempts, 1);

    // Headers-sent boundary: if res.headersSent is already true when a <2048B fragment ends with gRPC 14, retry MUST stop immediately.
    for (const route of ['chat/completions', 'responses']) {
      const fCommitted = await fixture({ accountCount: 2, allowFailover: cfg.allowFailover, allowAutomaticRecovery: cfg.allowAutomaticRecovery });
      t.after(fCommitted.close);
      let activeRes = null;
      fCommitted.app.server.prependListener('request', (_req, res) => { activeRes = res; });
      let attempts = 0;
      fCommitted.app.provider.openTurn = () => {
        attempts++;
        return {
          events: (async function* () {
            yield { type: 'frame', bytes: textFrame('COMMITTED_SHORT_PREFIX', 3, 2) };
            // Simulate downstream HTTP headers already flushed before interruption while publishedBytes === 0.
            activeRes.writeHead(200, { 'Content-Type': 'text/event-stream' });
            yield { type: 'end', httpStatus: 200, grpcStatus: 14 };
          })(),
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 14, grpcMessage: '503:Service Unavailable', ended: true, receivedBytes: 32, requestBytes: 64 }),
          cancel() {},
        };
      };
      const body = route === 'responses'
        ? { model: 'gemini-argon', input: 'Hello', stream: true }
        : { model: 'gemini-argon', messages: [{ role: 'user', content: 'Hello' }], stream: true };
      const committedRes = await fCommitted.api('/v1/' + route, { method: 'POST', body });
      assert.equal(committedRes.status, 200, `${cfg.name}/${route} headersSent stops retry`);
      const wire = await committedRes.text();
      assert.doesNotMatch(wire, /COMMITTED_SHORT_PREFIX/);
      assert.match(wire, /NATIVE_UPSTREAM_UNAVAILABLE/);
      assert.equal(attempts, 1, `${cfg.name}/${route} must never open attempt 2 once headersSent=true`);

      // Also verify >= 2048B committed output stops retry cleanly with gRPC 14 partial incomplete SSE.
      const fLong = await fixture({ accountCount: 2, allowFailover: cfg.allowFailover, allowAutomaticRecovery: cfg.allowAutomaticRecovery });
      t.after(fLong.close);
      let longAttempts = 0;
      fLong.app.provider.openTurn = () => {
        longAttempts++;
        return {
          events: (async function* () {
            yield { type: 'frame', bytes: textFrame('LONG_PREFIX_' + 'x'.repeat(2050), 3, 2) };
            yield { type: 'end', httpStatus: 200, grpcStatus: 14 };
          })(),
          getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 14, grpcMessage: '503:Service Unavailable', ended: true, receivedBytes: 2100, requestBytes: 64 }),
          cancel() {},
        };
      };
      const longRes = await fLong.api('/v1/' + route, { method: 'POST', body });
      assert.equal(longRes.status, 200);
      const longWire = await longRes.text();
      assert.match(longWire, /LONG_PREFIX_/);
      assert.match(longWire, /NATIVE_UPSTREAM_UNAVAILABLE/);
      assert.equal(longAttempts, 1);
    }
  }
});

test('pre-commit 502 OAUTH_REFRESH_FAILED fails over to a healthy account under automaticRecovery while 401 auth errors do not', async t => {
  // Non-streaming JSON + streaming SSE failover from transient OAUTH_REFRESH_FAILED
  for (const stream of [false, true]) {
    const f = await fixture({
      accountCount: 3,
      allowFailover: false,
      allowAutomaticRecovery: true,
      turns: ['Recovered on healthy account'],
    });
    t.after(f.close);
    let authCalls = 0;
    f.app.accounts.getValidAccessToken = async () => {
      authCalls++;
      if (authCalls === 1) {
        throw Object.assign(new Error('OAUTH_REFRESH_FAILED'), { code: 'OAUTH_REFRESH_FAILED', status: 502 });
      }
      return 'synthetic-valid-token';
    };
    const response = await f.api('/v1/chat/completions', {
      method: 'POST',
      body: { model: 'gemini-argon', messages: [{ role: 'user', content: 'Hello' }], stream },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-gemini-provider-attempts'), '2');
    assert.equal(response.headers.get('x-gemini-failover-reason'), 'transport');
    assert.equal(response.headers.get('x-gemini-recovery-errors'), 'OAUTH_REFRESH_FAILED');
    const bodyText = await response.text();
    assert.match(bodyText, /Recovered on healthy account/);
    assert.equal(authCalls, 2);
    assert.equal(f.seen.length, 1);
  }

  // Permanent 403/401 auth errors must NOT recover/failover under allowFailover: false
  for (const [authCode, expectedStatus] of [
    ['NATIVE_PERMISSION_OR_AUTH', 403],
    ['ACCOUNT_LOGIN_REQUIRED', 401],
  ]) {
    const fAuth = await fixture({
      accountCount: 3,
      allowFailover: false,
      allowAutomaticRecovery: true,
      turns: ['Must not execute'],
    });
    t.after(fAuth.close);
    let blockedCalls = 0;
    fAuth.app.accounts.getValidAccessToken = async () => {
      blockedCalls++;
      throw Object.assign(new Error(authCode), { code: authCode, status: expectedStatus });
    };
    const denied = await fAuth.api('/v1/chat/completions', {
      method: 'POST',
      body: { model: 'gemini-argon', messages: [{ role: 'user', content: 'Hello' }], stream: false },
    });
    assert.equal(denied.status, expectedStatus);
    assert.equal((await denied.json()).error.code, authCode);
    assert.equal(blockedCalls, 1);
    assert.equal(fAuth.seen.length, 0);
  }
});

test('mid-stream tool_protocol errors with trailing newline/multi-frame defer to validate so automatic recovery succeeds across Chat/Responses and JSON/SSE', async t => {
  const responseTools = tools.map(item => ({ type: 'function', ...item.function }));
  const badWithNewline = '```tool_call\n{"name":"fixture_lookup","arguments":{"key":bad}}\n```\n';
  const badWithPrefix = 'Checking file...\n' + badWithNewline;
  for (const route of ['chat/completions', 'responses']) {
    for (const stream of [false, true]) {
      const f = await fixture({ ...options, accountCount: 3, turns: [badWithPrefix, toolBlock + '\n'] });
      t.after(f.close);
      const body = route === 'responses'
        ? { model: input.model, input: 'Continue the synthetic lookup task.', tools: responseTools, stream }
        : { ...input, stream };
      const res = await f.api('/v1/' + route, { method: 'POST', body, headers });
      assert.equal(res.status, 200, `${route} stream=${stream}`);
      const wire = await res.text();
      assert.match(wire, /fixture_lookup/);
      assert.doesNotMatch(wire, /Checking file\.\.\./);
      const row = f.app.overview().requests[0];
      assert.equal(row.providerAttempts, 2, `${route} stream=${stream}`);
      assert.equal(row.providerFailures.length, 1);
      assert.equal(row.providerFailures[0].code, 'INVALID_TOOL_JSON');
      assert.equal(row.providerFailures[0].nativeEvidence.phase, 'validate');
      assert.equal(row.providerFailures[0].nativeEvidence.wireEnded, true);
      assert.equal(row.providerFailures[0].nativeEvidence.grpcStatus, 0);
      assert.ok(f.seen[1].messages[0].content.includes('[Gateway automatic recovery:'));
    }
  }
});

test('mid-stream bad tool JSON still honors committed-output no-retry, same-ID snapshot revision, and real upstream downgrade precedence', async t => {
  const badLine = '```tool_call\nnot json\n```\n';
  const snapshotFrame = (text, { id = 'rev-id-1', complete = false, mode = 3 } = {}) => ({
    type: 'frame',
    bytes: m(1003, m(1, Buffer.concat([
      m(1, Buffer.concat([m(1, Buffer.from(id)), m(2, m(1, Buffer.from(text)))])),
      m(30, Buffer.from(mode === 3 ? 'Used 4 Neon High model' : 'Used 4 Flash model')),
      v(9, Number(complete)), v(41, mode), v(42, 2),
    ]))),
  });

  // 1. Committed prose (>= 2048B) before mid-stream INVALID_TOOL_JSON must NOT retry; completes as incomplete SSE.
  const fCommitted = await fixture({ ...options, accountCount: 3 }); t.after(fCommitted.close);
  let committedAttempts = 0;
  fCommitted.app.provider.openTurn = () => {
    committedAttempts++;
    const prefix = 'Committed prose prefix. ' + 'x'.repeat(2100) + '\n';
    return {
      events: (async function* () {
        yield { type: 'frame', bytes: textFrame(prefix) };
        yield { type: 'frame', bytes: textFrame(prefix + badLine) };
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
      cancel() {},
    };
  };
  const committedRes = await fCommitted.api('/v1/chat/completions', { method: 'POST', body: { ...input, stream: true }, headers });
  assert.equal(committedRes.status, 200);
  const committedWire = await committedRes.text();
  assert.match(committedWire, /Committed prose prefix/);
  assert.match(committedWire, /INVALID_TOOL_JSON/);
  assert.equal(committedAttempts, 1);

  // 2. Uncommitted same-ID snapshot revision replacing a trailing-newline bad tool_call draft recovers in 1 attempt.
  const fRevised = await fixture({ ...options, accountCount: 2 }); t.after(fRevised.close);
  let revisedAttempts = 0;
  fRevised.app.provider.openTurn = () => {
    revisedAttempts++;
    return {
      events: (async function* () {
        yield snapshotFrame(badLine, { complete: false });
        yield snapshotFrame(toolBlock + '\n', { complete: true });
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
      cancel() {},
    };
  };
  const revisedRes = await fRevised.api('/v1/chat/completions', { method: 'POST', body: { ...input, stream: true }, headers });
  assert.equal(revisedRes.status, 200);
  const revisedWire = await revisedRes.text();
  assert.match(revisedWire, /fixture_lookup/);
  assert.equal(revisedAttempts, 1);

  // 3. Real upstream downgrade arriving after a mid-stream bad tool_call surfaces MODEL_DOWNGRADE_REJECTED (no retry).
  const fDowngrade = await fixture({ ...options, accountCount: 2 }); t.after(fDowngrade.close);
  let downgradeAttempts = 0;
  fDowngrade.app.provider.openTurn = () => {
    downgradeAttempts++;
    return {
      events: (async function* () {
        yield snapshotFrame(badLine, { complete: false, mode: 3 });
        yield snapshotFrame(badLine + 'done', { complete: true, mode: 6 });
        yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
      })(),
      cancel() {},
    };
  };
  const downgradeRes = await fDowngrade.api('/v1/chat/completions', { method: 'POST', body: { ...input, stream: false }, headers });
  assert.equal(downgradeRes.status, 502);
  assert.equal((await downgradeRes.json()).error.code, 'MODEL_DOWNGRADE_REJECTED');
  assert.equal(downgradeAttempts, 1);
});
