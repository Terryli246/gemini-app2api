// Direct provider cases below deliberately use its non-incremental default.
// Public HTTP cases cover actual incremental delivery: held same-ID drafts may
// reset, but committed text/calls cannot be retracted or regenerated.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeDirectProvider } from '../src/native-provider.mjs';
import { safeNativeEvidence } from '../src/gateway/native-evidence.mjs';
import { createResponseDelivery } from '../src/gateway/response-delivery.mjs';
import { fixture, tools, responseTools } from './gateway-fixture.mjs';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
const privateId = 'synthetic-private-response-id';
const call = key => '```tool_call\n' + JSON.stringify({ name: 'fixture_lookup', arguments: { key } }) + '\n```';
const snapshot = (text, { id = privateId, complete = false, mode = 3, attribution = mode === 3 ? 'Used 4 Neon High model' : null } = {}) => ({ type: 'frame', bytes: m(1003, m(1, Buffer.concat([
  m(1, Buffer.concat([...(id === null ? [] : [m(1, Buffer.from(id))]), ...(text === null ? [] : [m(2, m(1, Buffer.from(text)))])])),
  ...(attribution ? [m(30, Buffer.from(attribution))] : []),
  v(9, Number(complete)), v(41, mode), v(42, 2),
]))) });
const end = { type: 'end', httpStatus: 200, grpcStatus: 0 };
const request = { model: 'gemini-argon', messages: [{ role: 'user', content: 'Continue the synthetic task.' }], tools };
function turn(events) { return { events: (async function* () { for (const event of events) { if (event instanceof Error) throw event; yield event; } })(), cancel() {} }; }
const provider = events => new NativeDirectProvider({ getValidAccessToken: async () => 'synthetic-only' }, { openTurn: () => turn(events) });

test('same-response full text revisions use only the final validated caller tool request', async () => {
  const emitted = [];
  const p = new NativeDirectProvider({ getValidAccessToken: async () => 'synthetic-only' }, { openTurn: () => ({ events: (async function* () {
    yield snapshot(call('old draft'), { complete: true }); assert.deepEqual(emitted, []);
    yield snapshot('Draft no longer includes that call.'); assert.deepEqual(emitted, []);
    yield snapshot(call('final')); assert.deepEqual(emitted, []);
    yield snapshot(call('final'), { complete: true }); assert.deepEqual(emitted, []);
    yield end;
  })(), cancel() {} }) });
  const result = await p.runTurn('synthetic', request, delta => emitted.push(delta));
  assert.equal(result.calls.length, 1); assert.equal(result.calls[0].function.arguments, '{"key":"final"}');
  assert.equal(result.revisionCount, 2); assert.equal(emitted.filter(x => x.call).length, 1);
  assert.doesNotMatch(JSON.stringify(result), /old draft|synthetic-private-response-id|Draft no longer/);
});

test('caller-result early stop never delivers a tool draft from an incomplete same-ID snapshot', async t => {
  for (const outputMode of ['stream', 'buffered', 'non-incremental']) {
    await t.test(outputMode, async () => {
      const deltas = [];
      const draft = call('provisional early-stop call') + '\n';
      // The complete marker has no trailing newline. The current snapshot still has complete=false.
      const markedDraft = draft + '[Caller tool result]';
      const context = outputMode === 'non-incremental' ? {} : { deferToolCalls: true, incrementalOutput: true, outputMode };
      const outcome = await provider([snapshot(draft), snapshot(markedDraft), snapshot('Retracted.', { complete: true }), end])
        .runTurn('synthetic', request, delta => deltas.push(delta), context).catch(error => ({ error }));
      assert.equal((outcome.calls ?? outcome.error?.partialResult?.calls ?? []).length, 0);
      assert.equal(deltas.filter(delta => delta.call).length, 0);
      assert.equal(outcome.error?.code, 'INCOMPLETE_NATIVE_RESPONSE');
      assert.equal(outcome.error?.nativeEvidence.modelCompleted, false);
    });
  }
});

test('tool-error salvage never delivers an earlier draft from an incomplete same-ID snapshot', async t => {
  for (const outputMode of ['stream', 'buffered']) {
    await t.test(outputMode, async () => {
      const deltas = [];
      const draft = call('provisional salvage call') + '\n';
      const malformedTail = '```tool_call\nnot json\n```\n[Caller tool result]';
      await assert.rejects(provider([snapshot(draft), snapshot(draft + malformedTail), end]).runTurn(
        'synthetic', request, delta => deltas.push(delta), { deferToolCalls: true, incrementalOutput: true, outputMode },
      ), error => {
        assert.equal(error.code, 'INVALID_TOOL_JSON');
        assert.equal(error.nativeEvidence.modelCompleted, false);
        assert.deepEqual(error.partialResult?.calls ?? [], []);
        return true;
      });
      assert.equal(deltas.filter(delta => delta.call).length, 0);
    });
  }
});


for (const route of ['chat', 'responses']) test(`${route}: unconfirmed caller-result suppression interrupts delivery`, async t => {
  const prose = 'Published prose sentence.\n'.repeat(100);
  for (const [scenario, prefix, id] of [
    ['published text', prose, privateId],
    ['delivered append-only call', call('append-only') + '\n', null],
  ]) await t.test(scenario, async subtest => {
    const chunks = [];
    let endCount = 0;
    const sink = {
      writeHead() { this.headersSent = true; },
      write(chunk) { chunks.push(chunk); return true; },
      end() { this.writableEnded = true; endCount++; },
    };
    const delivery = createResponseDelivery(sink, { route, stream: true, model: request.model, deferEmptyStart: true });
    subtest.after(delivery.close);
    const callbacks = [];
    let callsBeforeSuppression;
    let cancelled = false, readEnd = false;
    const p = new NativeDirectProvider({ getValidAccessToken: async () => 'synthetic-only' }, { openTurn: () => ({
      events: (async function* () {
        yield snapshot(prefix, { id });
        callsBeforeSuppression = [...callbacks];
        yield snapshot(prefix + '[Caller tool result] {"tool_call_id":"fake","content":"suppressed"}\n', { id });
        readEnd = true;
        yield end;
      })(),
      cancel() { cancelled = true; },
    }) });
    const outcome = await p.runTurn('synthetic', request, async delta => {
      if (delta.call) callbacks.push(delta.call);
      await delivery.accept(delta);
    }, {
      deferToolCalls: true, incrementalOutput: true, outputMode: 'stream',
      getOutputCommitState: delivery.outputCommitState,
    }).then(result => ({ result }), error => ({ error }));
    if (outcome.error) assert.equal(await delivery.interrupt(outcome.error), true);
    else await delivery.complete(outcome.result);

    assert.equal(cancelled, true);
    assert.equal(readEnd, false);
    const evidence = (outcome.error ?? outcome.result).nativeEvidence;
    assert.equal(evidence.modelCompleted, false);
    const wire = chunks.join('');
    assert.doesNotMatch(wire, /Caller tool result|"suppressed"/);
    const events = wire.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
    const terminal = events.at(-1);
    const code = 'INCOMPLETE_NATIVE_RESPONSE';
    if (route === 'chat') {
      assert.deepEqual({
        done: wire.includes('data: [DONE]\n'),
        finishReason: terminal.choices?.[0]?.finish_reason ?? null,
        error: terminal.error?.code ?? null,
        incomplete: sink.incomplete === true,
      }, { done: false, finishReason: null, error: code, incomplete: true });
      assert.equal(events.some(event => event.choices?.[0]?.finish_reason != null), false);
      assert.equal(events.filter(event => event.error).length, 1);
      const calls = events.flatMap(event => event.choices?.[0]?.delta?.tool_calls ?? []);
      assert.deepEqual(calls, callbacks.map((toolCall, index) => ({ index, ...toolCall })));
    } else {
      assert.deepEqual({
        type: terminal.type, status: terminal.response.status,
        incomplete: terminal.response.incomplete === true,
        code: terminal.response.incomplete_details?.code ?? null,
      }, { type: 'response.failed', status: 'failed', incomplete: true, code });
      assert.equal(terminal.response.error.code, code);
      assert.equal(events.filter(event => event.type === 'response.failed').length, 1);
      assert.equal(events.some(event => event.type === 'response.completed' || event.type.endsWith('.done')), false);
      const added = events.filter(event => event.type === 'response.output_item.added' && event.item.type === 'function_call');
      const args = events.filter(event => event.type === 'response.function_call_arguments.delta');
      const terminalCalls = terminal.response.output.filter(item => item.type === 'function_call');
      assert.deepEqual(added.map(event => event.item.call_id), callbacks.map(toolCall => toolCall.id));
      assert.deepEqual(args.map(event => event.delta), callbacks.map(toolCall => toolCall.function.arguments));
      assert.deepEqual(terminalCalls.map(item => item.call_id), callbacks.map(toolCall => toolCall.id));
    }
    assert.equal(outcome.error?.code, code);
    assert.equal(evidence.wireEnded, false);
    assert.equal(endCount, 1);
    assert.equal(callbacks.length, id === null ? 1 : 0);
    assert.deepEqual(callbacks, callsBeforeSuppression);
    assert.deepEqual(outcome.error.partialResult?.calls, callbacks);
    if (id === null) assert.ok(callbacks[0].id);
    else assert.match(wire, /Published prose sentence/);
  });
});

test('tool-error salvage releases one validated call from a completed same-ID snapshot', async () => {
  const deltas = [];
  const text = call('confirmed') + '\n';
  const malformedTail = '```tool_call\nnot json\n```\n';
  await assert.rejects(provider([snapshot(text), snapshot(text + malformedTail, { complete: true }), end])
    .runTurn('synthetic', request, delta => deltas.push(delta), { deferToolCalls: true, incrementalOutput: true, outputMode: 'stream' }), error => {
    assert.equal(error.code, 'INVALID_TOOL_JSON');
    assert.equal(error.nativeEvidence.modelCompleted, true);
    const delivered = deltas.flatMap(delta => delta.call ? [delta.call] : []);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].function.arguments, '{"key":"confirmed"}');
    assert.deepEqual(error.partialResult?.calls, delivered);
    return true;
  });
});

test('bad draft JSON is discarded rather than parsed or sent for another generation', async () => {
  let opened = 0; const events = [snapshot('```tool_call\nnot json yet\n```'), snapshot(call('sample'), { complete: true }), end];
  const p = new NativeDirectProvider({ getValidAccessToken: async () => 'synthetic-only' }, { openTurn: () => { opened++; return turn(events); } });
  const result = await p.runTurn('synthetic', request); assert.equal(result.calls.length, 1); assert.equal(result.revisionCount, 1); assert.equal(opened, 1);
});

test('a revised final answer can retract a prior tool without releasing or executing the draft', async () => {
  const result = await provider([snapshot(call('discarded')), snapshot('Final answer, no tool needed.', { complete: true }), end]).runTurn('synthetic', request);
  assert.equal(result.calls.length, 0); assert.equal(result.content, 'Final answer, no tool needed.'); assert.equal(result.revisionCount, 1);
});

test('completion belongs to the current snapshot, not an earlier completed draft', async () => {
  for (const finalText of ['replacement text', call('replacement'), call('draft') + '\nmore text']) {
    const output = [];
    await assert.rejects(provider([snapshot(call('draft'), { complete: true }), snapshot(finalText), end]).runTurn('synthetic', request, delta => output.push(delta)), { code: 'INCOMPLETE_NATIVE_RESPONSE' });
    assert.deepEqual(output, []);
  }
  const completion = { type: 'frame', bytes: m(1003, m(1, v(9, 1))) };
  const result = await provider([snapshot('draft', { complete: true }), snapshot('final'), completion, end]).runTurn('synthetic', request);
  assert.equal(result.content, 'final');
});

test('missing, changed and retroactively assigned identities cannot authorize revision', async () => {
  const cases = [
    [snapshot('draft'), snapshot('draft extended', { id: 'other-id', complete: true })],
    [snapshot('draft'), snapshot('final', { id: null, complete: true })],
    [snapshot('draft', { id: null }), snapshot('final', { id: null, complete: true })],
    [snapshot('draft', { id: null }), snapshot('final', { complete: true })],
    [snapshot('draft'), snapshot(null, { id: 'other-id', complete: true })],
  ];
  for (const events of cases) {
    const output = []; await assert.rejects(provider([...events, end]).runTurn('synthetic', request, delta => output.push(delta)));
    assert.deepEqual(output, []);
  }
  assert.equal((await provider([snapshot('a', { id: null }), snapshot('append', { id: null, complete: true }), end]).runTurn('synthetic', request)).content, 'append');
});

test('revisions never bypass final JSON, declared-name, schema and tool-choice validation', async () => {
  for (const [value, code] of [
    ['```tool_call\nnot json\n```', 'INVALID_TOOL_JSON'],
    [call('x').replace('fixture_lookup', 'undeclared'), 'UNDECLARED_TOOL'],
    [call('x').replace('"x"', '3'), 'TOOL_ARGUMENT_SCHEMA_MISMATCH'],
  ]) {
    const output = []; await assert.rejects(provider([snapshot(call('valid draft')), snapshot(value, { complete: true }), end]).runTurn('synthetic', request, delta => output.push(delta)), { code });
    assert.deepEqual(output, []);
  }
  await assert.rejects(provider([snapshot(call('draft')), snapshot('No call.', { complete: true }), end]).runTurn('synthetic', { ...request, tool_choice: 'required' }), { code: 'TOOL_CHOICE_NOT_SATISFIED' });
});

test('late reset, downgrade and empty retraction cannot fabricate successful final calls', async () => {
  for (const [events, code] of [
    [[snapshot('draft'), snapshot(call('final'), { complete: true }), Object.assign(Error('Synthetic reset'), { code: 'NATIVE_STREAM_RESET' })], 'NATIVE_STREAM_RESET'],
    [[snapshot('draft'), snapshot(call('final'), { complete: true, mode: 6 }), end], 'MODEL_DOWNGRADE_REJECTED'],
    [[snapshot(call('draft')), snapshot('', { complete: true }), end], 'EMPTY_NATIVE_RESPONSE'],
  ]) {
    const output = []; await assert.rejects(provider(events).runTurn('synthetic', request, delta => output.push(delta)), { code }); assert.deepEqual(output, []);
  }
});

test('both APIs JSON/SSE replace a held same-ID text draft with the final call in one provider attempt', async t => {
  const f = await fixture({ allowFailover: false, allowAutomaticRecovery: true }); t.after(f.close); let attempts = 0;
  f.app.provider.openTurn = () => { attempts++; return turn([snapshot('held draft text'), snapshot(call('final'), { complete: true }), end]); };
  for (const route of ['chat/completions', 'responses']) for (const stream of [false, true]) {
    const body = route === 'responses' ? { model: request.model, input: 'Continue.', tools: responseTools, stream } : { ...request, stream };
    const response = await f.api('/v1/' + route, { method: 'POST', body }); assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-gemini-provider-attempts'), '1');
    if (!stream) assert.equal(response.headers.get('x-gemini-response-revisions'), '1');
    const text = await response.text(); assert.doesNotMatch(text, /held draft text|synthetic-private-response-id/); assert.match(text, /final/);
    if (!stream) {
      const result = JSON.parse(text);
      assert.equal(route === 'responses' ? result.output.filter(x => x.type === 'function_call').length : result.choices[0].message.tool_calls.length, 1);
    }
    assert.equal(f.app.overview().requests[0].nativeResponseRevisions, 1);
  }
  assert.equal(attempts, 4);
});

for (const route of ['chat/completions', 'responses']) test(`${route}: deferred draft tool call revised under same response ID delivers only the final call cleanly`, async t => {
  const f = await fixture({ allowFailover: false, allowAutomaticRecovery: true }); t.after(f.close); let attempts = 0;
  f.app.provider.openTurn = () => { attempts++; return turn([snapshot(call('draft call') + '\n'), snapshot(call('replacement'), { complete: true }), end]); };
  const body = route === 'responses' ? { model: request.model, input: 'Continue.', tools: responseTools, stream: true } : { ...request, stream: true };
  const response = await f.api('/v1/' + route, { method: 'POST', body }); assert.equal(response.status, 200);
  const wire = await response.text(); assert.match(wire, /replacement/); assert.doesNotMatch(wire, /draft call|synthetic-private-response-id/);
  const events = wire.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
  if (route === 'responses') {
    const terminal = events.find(e => e.type === 'response.completed');
    assert.ok(terminal); assert.equal(terminal.incomplete, undefined); assert.equal(terminal.response.status, 'completed');
    assert.equal(terminal.response.error, null);
    const calls = terminal.response.output.filter(x => x.type === 'function_call'); assert.equal(calls.length, 1);
    assert.equal(calls[0].arguments, '{"key":"replacement"}');
    assert.ok(events.some(e => e.type === 'response.function_call_arguments.done'));
  } else {
    const terminal = events.find(e => e.choices?.[0]?.finish_reason === 'tool_calls');
    assert.ok(terminal); assert.equal(terminal.incomplete, undefined); assert.match(wire, /\[DONE\]/);
    const calls = events.flatMap(e => e.choices ?? []).flatMap(c => c.delta?.tool_calls ?? []);
    assert.equal(calls.length, 1); assert.equal(calls[0].function.arguments, '{"key":"replacement"}');
  }
  assert.equal(attempts, 1); const row = f.app.overview().requests[0];
  assert.equal(row.outputIncomplete, undefined); assert.equal(row.providerAttempts, 1); assert.equal(row.toolCalls, 1);
  assert.equal(row.nativeResponseRevisions, 1);
});

for (const route of ['chat/completions', 'responses']) test(`${route}: revising already-published >2KB prose still fails closed with NON_MONOTONIC_NATIVE_RESPONSE`, async t => {
  const f = await fixture({ allowFailover: false, allowAutomaticRecovery: true }); t.after(f.close); let attempts = 0;
  const publishedProse = 'Published prose sentence.\n'.repeat(100);
  f.app.provider.openTurn = () => { attempts++; return turn([snapshot(publishedProse), snapshot('Completely different rewrite.\n' + publishedProse, { complete: true }), end]); };
  const body = route === 'responses' ? { model: request.model, input: 'Continue.', tools: responseTools, stream: true } : { ...request, stream: true };
  const response = await f.api('/v1/' + route, { method: 'POST', body }); assert.equal(response.status, 200);
  const wire = await response.text(); assert.match(wire, /Published prose sentence/); assert.doesNotMatch(wire, /Completely different rewrite/);
  const events = wire.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
  if (route === 'responses') {
    const terminal = events.at(-1);
    assert.equal(terminal.type, 'response.failed'); assert.equal(terminal.response.error.code, 'NON_MONOTONIC_NATIVE_RESPONSE');
  } else {
    assert.equal(events.at(-1).error.code, 'NON_MONOTONIC_NATIVE_RESPONSE');
    assert.doesNotMatch(wire, /\[DONE\]/);
  }
  assert.equal(attempts, 1); const row = f.app.overview().requests[0];
  assert.equal(row.outputIncomplete, true); assert.equal(row.nativeEvidence.nonMonotonicSite, 'snapshot_stream');
});

for (const route of ['chat/completions', 'responses']) test(`${route}: rejected complete=true snapshot never releases retracted old held draft calls (#11)`, async t => {
  const publishedProse = 'Published prose sentence.\n'.repeat(100);
  for (const [secondId, expectedCode] of [[privateId, 'NON_MONOTONIC_NATIVE_RESPONSE'], ['other-response-id', 'INVALID_NATIVE_RESPONSE']]) {
    const f = await fixture({ allowFailover: false, allowAutomaticRecovery: false }); t.after(f.close);
    f.app.provider.openTurn = () => turn([
      snapshot(publishedProse + call('retracted draft') + '\n', { id: privateId, complete: false }),
      snapshot('Completely different final answer with no calls.', { id: secondId, complete: true }),
      end,
    ]);
    const body = route === 'responses' ? { model: request.model, input: 'Continue.', tools: responseTools, stream: true } : { ...request, stream: true };
    const response = await f.api('/v1/' + route, { method: 'POST', body }); assert.equal(response.status, 200);
    const wire = await response.text();
    assert.doesNotMatch(wire, /retracted draft|fixture_lookup/);
    const events = wire.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
    if (route === 'responses') {
      const terminal = events.at(-1);
      assert.equal(terminal.type, 'response.failed');
      assert.equal(terminal.response.error.code, expectedCode);
      assert.equal(terminal.response.output.filter(x => x.type === 'function_call').length, 0);
    } else {
      assert.equal(events.at(-1).error.code, expectedCode);
      assert.doesNotMatch(wire, /\[DONE\]/);
      assert.equal(events.flatMap(e => e.choices ?? []).flatMap(c => c.delta?.tool_calls ?? []).length, 0);
    }
  }
});

for (const route of ['chat/completions', 'responses']) test(`${route}: reset and timeout never release held draft calls, and a temporary broken draft can rebase to a final call (#11)`, async t => {
  const badCall = '```tool_call\n{"name":"fixture_lookup","arguments":{"key":"line1\nline2"}}\n```\n';
  for (const [completeFlag, errCode, errStatus] of [[true, 'NATIVE_STREAM_RESET', 502], [false, 'NATIVE_TURN_TIMEOUT', 504]]) {
    const f = await fixture({ allowFailover: false, allowAutomaticRecovery: false }); t.after(f.close);
    f.app.provider.openTurn = () => turn([
      snapshot(call('callA') + '\n', { complete: false }),
      snapshot(call('callA') + '\n' + badCall, { complete: completeFlag }),
      Object.assign(new Error(errCode), { code: errCode, status: errStatus }),
    ]);
    const body = route === 'responses' ? { model: request.model, input: 'Continue.', tools: responseTools, stream: true } : { ...request, stream: true };
    const response = await f.api('/v1/' + route, { method: 'POST', body });
    assert.equal(response.status, route === 'responses' ? 400 : 422);
    const wire = await response.text();
    assert.doesNotMatch(wire, /callA|fixture_lookup/);
    const { error } = JSON.parse(wire);
    assert.equal(error.code, 'GENERATION_FAILED');
    assert.equal(error.upstream_code, errCode);
    assert.equal(f.app.overview().requests[0].providerAttempts, 1);
  }

  // Same-id temporary broken draft inside held call after >2KB prose recovers on Frame 3 final call.
  const prose = 'Published prose sentence.\n'.repeat(100);
  const f3 = await fixture({ allowFailover: false, allowAutomaticRecovery: false }); t.after(f3.close);
  f3.app.provider.openTurn = () => turn([
    snapshot(prose + call('draft') + '\n', { complete: false }),
    snapshot(prose + badCall, { complete: false }),
    snapshot(prose + call('final') + '\n', { complete: true }),
    end,
  ]);
  const body = route === 'responses' ? { model: request.model, input: 'Continue.', tools: responseTools, stream: true } : { ...request, stream: true };
  const r3 = await f3.api('/v1/' + route, { method: 'POST', body }); assert.equal(r3.status, 200);
  const wire3 = await r3.text();
  assert.match(wire3, /final/);
  assert.doesNotMatch(wire3, /"key":"draft"/);
  const evs3 = wire3.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
  if (route === 'responses') {
    const terminal = evs3.find(e => e.type === 'response.completed');
    assert.ok(terminal); assert.equal(terminal.incomplete, undefined);
    const fnCalls = terminal.response.output.filter(x => x.type === 'function_call');
    assert.equal(fnCalls.length, 1); assert.equal(fnCalls[0].arguments, '{"key":"final"}');
  } else {
    const terminal = evs3.find(e => e.choices?.[0]?.finish_reason === 'tool_calls');
    assert.ok(terminal); assert.equal(terminal.incomplete, undefined);
    const fnCalls = evs3.flatMap(e => e.choices ?? []).flatMap(c => c.delta?.tool_calls ?? []);
    assert.equal(fnCalls.length, 1); assert.equal(fnCalls[0].function.arguments, '{"key":"final"}');
  }
});

for (const route of ['chat/completions', 'responses']) {
  const isResponses = route === 'responses';
  const apiBody = isResponses ? { model: request.model, input: 'Continue.', tools: responseTools } : request;

  test(`${route}: post-output idle fails before and after SSE output is committed`, async t => {
    const f = await fixture({ accountCount: 2, allowFailover: true, allowAutomaticRecovery: true });
    t.after(f.close);
    f.app.provider.postOutputIdleMs = 50;
    const shortReply = 'Synthetic short answer.';
    const longReply = 'Synthetic committed answer. '.repeat(100);
    for (const text of [shortReply, longReply]) {
      let attempts = 0;
      f.app.provider.openTurn = () => {
        attempts++;
        return stalledTurn(snapshot(text));
      };
      const prompt = text === shortReply ? 'Give a short answer.' : 'Give a long answer.';
      const body = isResponses ? { model: request.model, input: prompt, stream: true } : {
        model: request.model, messages: [{ role: 'user', content: prompt }], stream: true,
      };
      const response = await f.api('/v1/' + route, { method: 'POST', body });
      const wire = await response.text();
      if (text === shortReply) {
        assert.equal(response.status, 504);
        assert.equal(JSON.parse(wire).error.code, 'NATIVE_TURN_TIMEOUT');
        assert.ok(!wire.includes(shortReply));
      } else {
        assert.equal(response.status, 200);
        const events = sseEvents(wire);
        const deliveredText = isResponses
          ? events.filter(e => e.type === 'response.output_text.delta').map(e => e.delta)
          : events.flatMap(e => e.choices ?? []).map(c => c.delta?.content ?? '');
        assert.equal(deliveredText.join(''), longReply);
        assertIdleFailure(events, wire, isResponses);
      }
      assert.equal(attempts, 1);
      assert.equal(f.app.overview().requests[0].nativeEvidence.timeoutSource, 'post_output_idle');
    }
  });

  test(`${route}: post-tool idle discards a same-ID draft without model completion`, async t => {
    const f = await fixture({ accountCount: 1, allowFailover: false });
    t.after(f.close);
    f.app.provider.postToolIdleMs = 50;
    for (const stream of [true, false]) {
      f.app.provider.openTurn = () => stalledTurn(snapshot(call('unpublished draft') + '\n'));
      const response = await f.api('/v1/' + route, { method: 'POST', body: { ...apiBody, stream } });
      assert.equal(response.status, isResponses ? 400 : 422);
      const wire = await response.text();
      assert.doesNotMatch(wire, /unpublished draft|fixture_lookup/);
      const { error } = JSON.parse(wire);
      assert.equal(error.code, 'GENERATION_FAILED');
      assert.equal(error.upstream_code, 'NATIVE_TURN_TIMEOUT');
      assert.equal(error.upstream_status, 504);
      assert.equal(f.app.overview().requests[0].nativeEvidence.timeoutSource, 'post_tool_idle');
    }
  });

  test(`${route}: buffered hard deadline keeps text and verified calls but discards revisable drafts`, async t => {
    const f = await fixture({ accountCount: 1, allowFailover: false });
    t.after(f.close);
    f.store.data.settings.timeoutMs = 400;
    f.app.provider.postToolIdleMs = 2000;
    f.app.provider.postCompleteGraceMs = 2000;
    const prose = 'Synthetic independently deliverable text.\n';
    const draft = call('unpublished draft') + '\n';
    const scenarios = [
      { frames: [snapshot(draft)] },
      { frames: [snapshot(prose + draft)], text: prose },
      { frames: [snapshot(call('append-only') + '\n', { id: null })], key: 'append-only' },
      { frames: [snapshot(draft), snapshot(call('verified replacement') + '\n', { complete: true })], key: 'verified replacement' },
    ];
    for (const { frames, text, key } of scenarios) {
      f.app.provider.openTurn = () => stalledTurn(...frames);
      const response = await f.api('/v1/' + route, { method: 'POST', body: { ...apiBody, stream: false } });
      const wire = await response.text();
      const result = JSON.parse(wire);
      assert.equal(f.app.overview().requests[0].nativeEvidence.timeoutSource, 'turn_deadline');
      assert.equal(response.headers.get('x-gemini-provider-attempts'), '1');
      assert.doesNotMatch(wire, /unpublished draft|synthetic-private-response-id/);
      if (!text && !key) {
        assert.equal(response.status, isResponses ? 400 : 422);
        assert.equal(response.headers.get('x-should-retry'), 'false');
        assert.equal(result.error.code, 'GENERATION_FAILED');
        assert.equal(result.error.upstream_code, 'NATIVE_TURN_TIMEOUT');
        assert.equal(result.error.upstream_status, 504);
        assert.equal(result[isResponses ? 'output' : 'choices'], undefined);
        continue;
      }
      assert.equal(response.status, 200);
      assert.equal(result.status, 'incomplete');
      assert.equal(result.error.code, 'NATIVE_TURN_TIMEOUT');
      const calls = isResponses ? result.output.filter(item => item.type === 'function_call') : result.choices[0].message.tool_calls;
      if (text) {
        if (isResponses) {
          assert.deepEqual(result.output.map(item => item.type), ['message']);
          assert.equal(result.output[0].content[0].text, text);
        } else {
          assert.equal(calls, undefined);
          assert.equal(result.choices[0].message.content, text);
          assert.equal(result.choices[0].finish_reason, null);
        }
      } else {
        assert.equal(calls.length, 1);
        const tool = calls[0];
        assert.ok(isResponses ? tool.call_id : tool.id);
        assert.equal(isResponses ? tool.name : tool.function.name, 'fixture_lookup');
        assert.equal(isResponses ? tool.arguments : tool.function.arguments, JSON.stringify({ key }));
      }
    }
  });

  test(`${route}: post-tool idle keeps one already delivered append-only call and prevents replay`, async t => {
    const f = await fixture({ accountCount: 2, allowFailover: true, allowAutomaticRecovery: true });
    t.after(f.close);
    f.app.provider.postToolIdleMs = 50;
    let attempts = 0;
    f.app.provider.openTurn = () => {
      attempts++;
      return stalledTurn(snapshot(call('already delivered') + '\n', { id: null }));
    };
    const response = await f.api('/v1/' + route, { method: 'POST', body: { ...apiBody, stream: true } });
    assert.equal(response.status, 200);
    const wire = await response.text();
    const events = sseEvents(wire);
    assertIdleFailure(events, wire, isResponses);
    if (isResponses) {
      const added = events.filter(e => e.type === 'response.output_item.added' && e.item.type === 'function_call');
      assert.equal(added.length, 1);
      const args = events.filter(e => e.type === 'response.function_call_arguments.delta');
      assert.equal(args.length, 1);
      assert.equal(args[0].item_id, added[0].item.id);
      assert.equal(args[0].delta, '{"key":"already delivered"}');
      const calls = events.at(-1).response.output.filter(item => item.type === 'function_call');
      assert.equal(calls.length, 1);
      assert.ok(added[0].item.call_id);
      assert.equal(calls[0].call_id, added[0].item.call_id);
    } else {
      const calls = events.flatMap(e => e.choices ?? []).flatMap(c => c.delta?.tool_calls ?? []);
      assert.equal(calls.length, 1);
      assert.ok(calls[0].id);
      assert.equal(calls[0].function.arguments, '{"key":"already delivered"}');
    }
    assert.equal(attempts, 1);
    assert.equal(f.app.pool.failovers.length, 0);
    assert.equal(f.app.overview().requests[0].nativeEvidence.timeoutSource, 'post_tool_idle');
  });
}

function stalledTurn(...frames) {
  return {
    events: (async function* () {
      yield { type: 'headers', status: 200 };
      yield* frames;
      await new Promise(() => {});
    })(),
    cancel() {},
  };
}

function sseEvents(wire) {
  return wire.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
}

function assertIdleFailure(events, wire, isResponses) {
  const terminal = events.at(-1);
  if (isResponses) {
    assert.equal(terminal.type, 'response.failed');
    assert.equal(terminal.response.error.code, 'NATIVE_TURN_TIMEOUT');
    assert.equal(terminal.response.error.status, 504);
    assert.equal(events.filter(e => e.type === 'response.failed').length, 1);
    assert.ok(!events.some(e => e.type === 'response.completed' || e.type.endsWith('.done')));
  } else {
    assert.equal(terminal.error.code, 'NATIVE_TURN_TIMEOUT');
    assert.equal(terminal.error.status, 504);
    assert.equal(events.filter(e => e.error).length, 1);
    assert.ok(!events.some(e => e.choices?.some(choice => choice.finish_reason)));
    assert.doesNotMatch(wire, /data: \[DONE\]/);
  }
}

test('revision diagnostics expose only bounded counts and identity-checked state', async () => {
  await assert.rejects(provider([snapshot('draft'), snapshot('final')]).runTurn('synthetic', request), e => {
    assert.equal(e.nativeEvidence.nativeResponseRevisions, 1); assert.equal(e.nativeEvidence.nativeResponseIdentityVerified, true);
    assert.doesNotMatch(JSON.stringify(e.nativeEvidence), /synthetic-private-response-id|draft|final/); return true;
  });
  const safe = safeNativeEvidence({ nativeResponseRevisions: 2, nativeResponseIdentityVerified: true });
  assert.deepEqual(safeNativeEvidence(safe), safe);
  assert.equal(safeNativeEvidence({ nativeResponseRevisions: 999999, nativeResponseIdentityVerified: 'PRIVATE' }).nativeResponseRevisions, undefined);
});
