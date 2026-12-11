import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';

// Isolated process only: real DSH services/adapter, in-memory Sessions, fake wire.
// Run node wire-check.mjs; --independent checks the proposed bridge separately.
const independent = process.argv.includes('--independent');
const require = createRequire(process.env.DSH_TEST_ENTRY ?? import.meta.url);
const load = name => import(pathToFileURL(require.resolve(`@deepseek-ai/${name}`)).href);
const [
  { Context }, { LlmRuntime, dshGoRecall, createUserMessage, createAssistantMessage, createToolResultMessage },
  { SessionStore, appendPluginRecord }, { SessionProjectionRegistry }, { AgentRegistry }, { AgentLoop },
  { SystemPrompt }, { ToolsService }, { TokenMeter }, { BasicCompactionEngine }, { apply },
] = await Promise.all(['cordis', 'dsh-llm', 'dsh-session', 'dsh-session-projection',
  'dsh-agent', 'dsh-agent-loop', 'dsh-system-prompt', 'dsh-tools', 'dsh-token-meter',
  'dsh-compaction-basic', 'dsh-llm-pi-ai'].map(load));
const affinity = ['x-session-affinity', 'x-session-id', 'x-opencode-session', 'x-opencode-session-id'];
const route = { provider: 'custom-xingchi', model: 'wire-probe' };
const fixture = new AsyncLocalStorage();
const isolation = new AsyncLocalStorage();
const savedFetch = globalThis.fetch;
const savedLstat = fs.lstatSync;
const savedSummarize = BasicCompactionEngine.prototype.summarize;
const savedEntry = process.argv[1];
const ctx = new Context();
const owned = [];
const wire = [];
let fiber, originalStream, llm, server, redirectUrl, redirectHits = 0, targetHits = 0;

function protect(s) { appendPluginRecord(s.agent.session, dshGoRecall.historyType, {}); }
function responseStream() {
  const item = { id: 'msg_probe', type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: 'checkpoint', annotations: [] }] };
  const response = { id: 'resp_probe', object: 'response', created_at: 1, status: 'completed',
    model: route.model, output: [item], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } };
  const frames = [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: item.id, delta: 'checkpoint' },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ];
  return new Response(frames.map((event, index) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: index })}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}
const physicalFetch = async (input, init) => {
  const s = fixture.getStore();
  if (!s) return new Response('unscoped passthrough');
  assert.equal(ctx.get('agents').currentInitiator(), undefined);
  assert.equal(ctx.get('sessions').get(s.agent.id), s.agent.session);
  wire.push({ owner: s, body: JSON.parse(init.body), headers: new Headers(init.headers), redirect: init.redirect });
  if (s.mode === '503') return new Response('{"error":{"message":"probe unavailable"}}',
    { status: 503, headers: { 'content-type': 'application/json' } });
  if (s.mode === 'redirect') return savedFetch(redirectUrl, init);
  return responseStream();
};

class IndependentBridge extends BasicCompactionEngine {
  lifetime = new AbortController();
  constructor(context, config = {}) {
    super(context, { ...config, auto: false, maxTokens: 65536,
      modelPolicies: config.modelPolicies?.map(policy => ({ ...policy, maxTokens: 65536 })) });
    const prior = globalThis.fetch;
    const dispatcher = async (input, init) => {
      const s = isolation.getStore();
      if (!s) return prior(input, init);
      try {
        await dshGoRecall.beforeFetch(s.options);
        dshGoRecall.denyAuxiliary(context, s.agent.session);
        dshGoRecall.guardLlm(context, s.options);
        dshGoRecall.guardFetch(s.options);
        s.signal.throwIfAborted();
        return prior(input, { ...init, redirect: 'error' });
      } catch (error) { s.error = error; throw error; }
    };
    globalThis.fetch = dispatcher;
    context.effect(() => () => {
      this.lifetime.abort(new Error('Xingchi continuity plugin was unloaded.'));
      if (globalThis.fetch === dispatcher) globalThis.fetch = prior;
    });
    context.on('llm-pi-ai/request-headers', (request, _headers, next) => {
      const headers = next(), s = isolation.getStore();
      if (s && request.sessionId === s.uuid) for (const name of affinity) headers.set(name, s.uuid);
      return headers;
    });
  }
  async summarize(input, agent, callerSignal) {
    const signal = AbortSignal.any([callerSignal, this.lifetime.signal].filter(Boolean));
    signal.throwIfAborted();
    const s = { uuid: randomUUID(), signal, agent }, receiver = Object.create(this);
    const nativeContext = Object.create(this.ctx), runtimeLlm = this.ctx.llm;
    Object.defineProperty(receiver, 'ctx', { value: nativeContext });
    Object.defineProperty(nativeContext, 'llm', { value: { async *stream(options) {
      s.options = options;
      dshGoRecall.denyAuxiliary(nativeContext, agent.session);
      dshGoRecall.guardLlm(nativeContext, options);
      for await (const chunk of runtimeLlm.stream({ ...options, sessionId: s.uuid })) {
        if (chunk.type === 'finish') s.finish = chunk.reason.kind;
        yield chunk;
      }
    } } });
    try {
      const result = await isolation.run(s, () => BasicCompactionEngine.prototype.summarize.call(receiver, input, agent, signal));
      if (s.error) throw s.error;
      signal.throwIfAborted();
      if (s.finish !== 'stop') throw new Error('The continuation checkpoint has no complete stop finish.');
      return result;
    } catch (error) { throw s.error ?? error; }
  }
}

try {
  globalThis.fetch = physicalFetch;
  for (const service of [LlmRuntime, SessionStore, SessionProjectionRegistry, AgentRegistry,
    SystemPrompt, ToolsService, TokenMeter, AgentLoop]) await ctx.plugin(service).await();
  ctx.provide('credentials', { resolve: async () => {
    const s = fixture.getStore();
    if (s?.mode === 'credential-recall') protect(s);
    if (s?.mode === 'unload') { s.started.resolve(); await s.release.promise; }
    return { value: 'wire-probe-key' };
  } });
  const raw = { [route.provider]: { api: 'openai-responses', baseURL: 'https://example.invalid/v1',
    apiKeyEnv: 'WIRE_PROBE', models: [{ id: route.model, contextWindow: 1000000, maxTokens: 65536,
      input: ['text'], reasoningEfforts: false }],
    headers: { ...Object.fromEntries(affinity.map(name => [name, 'stale-session'])),
      'x-client-request-id': 'preserve-this-request' } } };
  await ctx.plugin({ inject: ['llm'], apply(context) { apply(context, { providers: { get: () => raw } }); } }).await();
  BasicCompactionEngine.prototype.summarize = function (input, agent, signal) {
    const s = fixture.getStore();
    s.nativeCalls++;
    assert.equal(agent, s.agent, 'native summarize must receive the exact real Agent');
    assert.equal(agent.session, s.session, 'native summarize must receive the original Session');
    assert.equal(input, s.input, 'native summarize must receive the original replay input');
    return savedSummarize.call(this, input, agent, signal);
  };
  // This hook queues retirement inside beforeFetch's synchronous marker lookup.
  // It runs before the awaiting dispatcher continues; it never writes a marker.
  fs.lstatSync = function (path, ...args) {
    const s = fixture.getStore();
    if (s?.mode === 'admission-gap' && !s.admissionHooked && String(path).endsWith(`${s.marker}.json`) &&
        new Error().stack.includes('Object.beforeFetch')) {
      s.admissionHooked = true;
      queueMicrotask(() => protect(s));
    }
    return savedLstat.call(this, path, ...args);
  };
  syncBuiltinESMExports();
  llm = ctx.get('llm');
  originalStream = llm.stream;
  llm.stream = function (options) {
    const s = fixture.getStore();
    s.request = options;
    assert.equal(options.messages.length, s.input.messages.length + 1, 'native instruction must be appended to the replay');
    for (const [index, message] of s.input.messages.entries()) assert.equal(options.messages[index], message);
    assert.deepEqual(options.tools, s.input.tools, 'native tool schemas must reach the LLM');
    assert.deepEqual(options.toolHistory, s.agent.session.toolHistory(), 'native Session tool history must reach the LLM');
    assert.equal(options.maxTokens, 65536);
    return (async function* () {
      for await (const chunk of originalStream.call(llm, options)) {
        if (s.mode === 'cancel-completion' && chunk.type === 'finish' && chunk.reason.kind === 'stop')
          s.abort.abort(new Error('caller cancelled at completion'));
        yield chunk;
      }
    })();
  };
  process.argv[1] = require.resolve('@deepseek-ai/dsh/lib/bin.js');
  const Continuity = independent ? IndependentBridge : (await import('./index.js')).default;
  process.argv[1] = savedEntry;
  const config = { maxTokens: 2048, modelPolicies: [{ ...route, maxTokens: 4096 }] };
  const configBefore = structuredClone(config);
  fiber = ctx.plugin(Continuity, config);
  await fiber.await();
  let engine = ctx.get('compaction');
  assert.equal(engine.config.maxTokens, 65536);
  assert.equal(engine.config.modelPolicies[0].maxTokens, 65536);
  assert.deepEqual(config, configBefore, 'normalization must not mutate supplied config');
  async function makeAgent() {
    const handle = await ctx.get('agentLoop').createAgent(ctx,
      { sessionId: `wire-${randomUUID()}`, agentOptions: route });
    owned.push(handle);
    assert.equal(handle.agent.constructor.name, 'ReactLoopAgent');
    if (dshGoRecall !== undefined) assert.equal(dshGoRecall.isDriver(handle.agent), true);
    assert.equal(ctx.get('agents').get(handle.agent.id), handle.agent);
    return handle.agent;
  }
  function scenario(agent, mode = 'normal') {
    return { agent, session: agent.session, mode, abort: new AbortController(), nativeCalls: 0,
      marker: createHash('sha256').update(agent.id).digest('hex'),
      started: Promise.withResolvers(), release: Promise.withResolvers(),
      input: { messages: [createUserMessage({ content: [{ type: 'text', text: 'replay user' }] }),
        createAssistantMessage({ source: route, content: [{ type: 'text', text: 'replay answer' }] })],
        tools: [{ name: 'probe_read', description: 'Read probe data',
          parameters: { type: 'object', properties: {} } }] } };
  }
  async function regionScenario(mode = 'normal') {
    const s = scenario(await makeAgent(), mode), session = s.session;
    session.append('turn/start', { turn: 1 });
    session.append('request/header', { header: { config: route, tools: s.input.tools }, reason: 'initial' });
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Preserve the pending task. '.repeat(200) }] }), { surfaceOp: 'append' });
    session.append('step/start', { turn: 1, step: 1 });
    session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({
      source: route, content: [{ type: 'text', text: 'Earlier work and exact paths. '.repeat(200) }],
    }) }, { surfaceOp: 'append' });
    session.append('step/end', { turn: 1, step: 1 });
    return Object.assign(s, { nodes: [...session.surface.nodes], generation: session.surface.replaceGeneration, offset: session.seq });
  }
  async function compact(s, afterSummary) {
    const nativeSummarize = engine.summarize;
    engine.summarize = function (input, agent, signal) {
      s.input = input;
      const pending = nativeSummarize.call(this, input, agent, signal);
      // Resolve the complete production summarizer before injecting cancellation.
      return afterSummary ? pending.then(async result => {
        s.completedSummary = result;
        await afterSummary();
        return result;
      }) : pending;
    };
    try {
      return await fixture.run(s, () => engine.compactRegion(s.nodes[0], s.nodes.at(-1), s.agent, s.abort.signal));
    } finally { engine.summarize = nativeSummarize; }
  }
  function checkFailedRegion(s, error) {
    const events = s.session.snapshotEvents(s.offset);
    assert.deepEqual(events.map(event => event.type), ['compaction/start', 'compaction/end'], 'failure must close one native bracket without a summary or replacement');
    assert.equal(events[0].data.compactionId, events[1].data.compactionId);
    assert.equal(events[0].data.turn, 1);
    assert.equal(events[1].data.turn, 1);
    assert.match(events[1].data.error, error);
    assert.equal(s.session.surface.replaceGeneration, s.generation, 'failed compaction must not advance the surface generation');
    assert.deepEqual([...s.session.surface.nodes], s.nodes, 'failed compaction must preserve every original surface node');
    assert.equal(s.nativeCalls, 1, 'failure must not restart the native summarizer');
  }
  async function summarize(s) {
    assert.equal(ctx.get('agents').currentInitiator(), undefined);
    const result = await fixture.run(s, () => engine.summarize(s.input, s.agent, s.abort.signal));
    assert.equal(s.nativeCalls, 1, 'production must delegate to native Basic summarize');
    assert.equal(result.maxTokens, 65536);
    return result;
  }
  function checkWire(s) {
    const sent = wire.filter(item => item.owner === s);
    assert.equal(sent.length, 1);
    const [{ body, headers, redirect }] = sent;
    assert.match(s.request.sessionId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i);
    assert.notEqual(s.request.sessionId, s.agent.id);
    assert.equal(body.prompt_cache_key, s.request.sessionId);
    assert.equal(body.max_output_tokens, 65536);
    assert.equal(redirect, 'error');
    for (const name of affinity) assert.equal(headers.get(name), s.request.sessionId, name);
    assert.equal(headers.get('x-client-request-id'), 'preserve-this-request');
    assert.ok(body.input.some(item => item.role === 'assistant'), 'native assistant replay must survive conversion');
    assert.equal(body.tools[0].name, 'probe_read');
  }
  const first = scenario(await makeAgent());
  await summarize(first); checkWire(first);
  const again = scenario(first.agent);
  await summarize(again); checkWire(again);
  assert.notEqual(first.request.sessionId, again.request.sessionId);
  const parallel = [scenario(first.agent), scenario(await makeAgent())];
  await Promise.all(parallel.map(summarize)); parallel.forEach(checkWire);
  assert.notEqual(parallel[0].request.sessionId, parallel[1].request.sessionId);
  const replay = scenario(await makeAgent());
  const ids = ['parallel-a', 'parallel-b'];
  replay.agent.session.append('request/header', { header: { config: route, tools: replay.input.tools }, reason: 'initial' });
  replay.input.messages.splice(1, 0,
    createAssistantMessage({ source: route, content: ids.map(id => ({ type: 'tool-call', id, name: 'probe_read', arguments: '{}' })) }),
    ...ids.map(callId => createToolResultMessage({ callId, content: [{ type: 'text', text: `result ${callId}` }] })));
  await summarize(replay); checkWire(replay);
  assert.ok(replay.request.toolHistory.tools.length > 0);
  const replayBody = wire.find(item => item.owner === replay).body;
  assert.deepEqual(replayBody.input.filter(item => item.type === 'function_call').map(item => item.call_id), ids);
  assert.deepEqual(replayBody.input.filter(item => item.type === 'function_call_output').map(item => item.call_id), ids);
  const committed = await regionScenario();
  const checkpoint = await compact(committed);
  checkWire(committed);
  const summaryRecord = committed.session.eventAt(checkpoint.summarySeq).data;
  assert.equal(summaryRecord.llmStreamCall, true);
  assert.deepEqual(summaryRecord.rawOutput.filter(block => block.type === 'text'), [{ type: 'text', text: 'checkpoint' }]);
  assert.equal(summaryRecord.usage.inputTokens, 10);
  assert.equal(summaryRecord.usage.outputTokens, 2);
  assert.equal(summaryRecord.usage.totalTokens, 12);
  assert.equal(committed.session.surface.replaceGeneration, committed.generation + 1);
  assert.deepEqual(committed.session.snapshotEvents(committed.offset).map(event => event.type),
    ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end']);
  assert.equal(committed.session.eventAt(checkpoint.endSeq).data.error, undefined);
  console.log('PASS: actual Agent/Session, native replay/history/parallel tool identities, 65536 caps, fresh UUID/cache/four headers, request ID and concurrent scopes');
  console.log('PASS: native compaction commit preserves raw output and usage with real token pricing');
  if (dshGoRecall !== undefined) {
    for (const mode of ['credential-recall', 'admission-gap']) {
      const s = scenario(await makeAgent(), mode), before = wire.length;
      await assert.rejects(summarize(s), error => error.code === 'COMPANION_RECALL_AUXILIARY_BLOCKED');
      assert.equal(s.nativeCalls, 1);
      assert.equal(wire.length, before, `${mode} must not reach the physical wire`);
      if (mode === 'admission-gap') assert.equal(s.admissionHooked, true, 'beforeFetch must check the original Session ID');
    }
    const protectedInitially = scenario(await makeAgent());
    protect(protectedInitially);
    const beforeInitial = wire.length;
    await assert.rejects(summarize(protectedInitially), error => error.code === 'COMPANION_RECALL_AUXILIARY_BLOCKED');
    assert.equal(wire.length, beforeInitial);
    console.log('PASS: manual recall denial before native streaming, during credentials, and in the post-beforeFetch microtask gap; zero wire');
  } else console.log('PASS: official runtime without dsh-go recall completes native summary and commit');
  const cancelled = await regionScenario('cancel-completion');
  await assert.rejects(compact(cancelled), /cancel|abort/i);
  checkFailedRegion(cancelled, /caller cancelled at completion/);
  const failed = await regionScenario('503');
  await assert.rejects(compact(failed));
  checkFailedRegion(failed, /probe unavailable/);
  assert.equal(wire.filter(item => item.owner === failed).length, 1, 'installed adapter disables SDK retries');
  const retry = scenario(failed.agent);
  await summarize(retry); checkWire(retry);
  assert.notEqual(failed.request.sessionId, retry.request.sessionId);
  assert.equal(await (await globalThis.fetch('https://unscoped.invalid')).text(), 'unscoped passthrough');
  server = createServer((request, response) => {
    if (request.url === '/redirect') { redirectHits++; response.writeHead(302, { location: '/target' }); response.end(); }
    else { targetHits++; response.writeHead(200, { 'content-type': 'text/event-stream' }); response.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  redirectUrl = `http://127.0.0.1:${server.address().port}/redirect`;
  const redirect = scenario(await makeAgent(), 'redirect');
  await assert.rejects(summarize(redirect));
  assert.equal(redirectHits, 1); assert.equal(targetHits, 0, 'redirect follow must not dispatch below the guard');
  console.log('PASS: completion cancellation, one 503 dispatch, fresh UUID on external retry, unscoped passthrough, and real loopback redirect refusal');
  if (!independent) {
    const lateCancel = await regionScenario();
    const reason = new Error('caller cancelled after full summary');
    await assert.rejects(compact(lateCancel, () => lateCancel.abort.abort(reason)), error => error === reason);
    assert.equal(lateCancel.completedSummary.maxTokens, 65536, 'caller cancellation must happen after the full summary resolves');
    checkWire(lateCancel);
    checkFailedRegion(lateCancel, /caller cancelled after full summary/);
    console.log('PASS: cancellation after full summary closes a failed native transaction without replacing the surface');
  }
  const unloading = await regionScenario('unload');
  const pending = assert.rejects(compact(unloading), /unload|abort/i);
  await unloading.started.promise;
  const beforeUnload = wire.length, disposing = fiber.dispose();
  unloading.release.resolve();
  await disposing;
  await pending;
  checkFailedRegion(unloading, /unload|abort/i);
  assert.equal(wire.length, beforeUnload, 'unload during credentials must not reach physical fetch');
  assert.equal(globalThis.fetch, physicalFetch, 'unload must restore the captured global fetch');
  console.log(`PASS: unload closes a failed native transaction and restores fetch (${independent ? 'independent bridge' : 'production Continuity'})`);
  if (!independent) {
    fiber = ctx.plugin(Continuity, config);
    await fiber.await();
    engine = ctx.get('compaction');
    const lateUnload = await regionScenario();
    await assert.rejects(compact(lateUnload, () => fiber.dispose()), /unload|abort/i);
    assert.equal(lateUnload.completedSummary.maxTokens, 65536, 'unload must happen after the full summary resolves');
    checkWire(lateUnload);
    checkFailedRegion(lateUnload, /unload|abort/i);
    assert.equal(globalThis.fetch, physicalFetch, 'post-summary unload must restore fetch');
    console.log('PASS: unload after full summary closes a failed native transaction without replacing the surface');

    fiber = ctx.plugin(Continuity, config);
    await fiber.await();
    engine = ctx.get('compaction');
    const manualUnload = await regionScenario();
    manualUnload.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    manualUnload.offset = manualUnload.session.seq;
    manualUnload.nodes = [...manualUnload.session.surface.nodes];
    manualUnload.generation = manualUnload.session.surface.replaceGeneration;
    const manualMessages = manualUnload.session.deriveMessages();
    const nativeManualSummarize = engine.summarize;
    engine.summarize = function (input, agent, signal) {
      manualUnload.input = input;
      return nativeManualSummarize.call(this, input, agent, signal).then(async result => {
        manualUnload.completedSummary = result;
        await fiber.dispose();
        return result;
      });
    };
    let manualFailure;
    try { await fixture.run(manualUnload, () => engine.compactNow(manualUnload.agent, manualUnload.abort.signal)); }
    catch (error) { manualFailure = error; }
    finally { engine.summarize = nativeManualSummarize; }
    assert.equal(manualUnload.completedSummary.maxTokens, 65536, 'manual unload occurs after complete native summary resolution');
    assert.equal(manualUnload.session.surface.replaceGeneration, manualUnload.generation, 'manual unload must not advance the committed surface');
    assert.deepEqual(manualUnload.session.surface.nodes, manualUnload.nodes);
    assert.deepEqual(manualUnload.session.deriveMessages(), manualMessages);
    assert.equal(manualFailure?.message, 'Xingchi continuity plugin was unloaded.', 'manual compaction must fail because lifetime cancellation precedes commit');
    const manualEvents = manualUnload.session.snapshotEvents(manualUnload.offset);
    assert.deepEqual(manualEvents.map(event => event.type), ['compaction/start', 'compaction/end'], 'manual unload must close one failed transaction without a summary or replacement');
    assert.match(manualEvents.at(-1).data.error, /unload/i);
    assert.equal(globalThis.fetch, physicalFetch, 'manual post-summary unload restores fetch');
    console.log('PASS: manual compactNow unload after summary closes a failed transaction without committing');
  } else console.log('SKIP: post-summary commit guards are specific to production Continuity');
} finally {
  process.argv[1] = savedEntry;
  fs.lstatSync = savedLstat;
  syncBuiltinESMExports();
  BasicCompactionEngine.prototype.summarize = savedSummarize;
  if (llm && originalStream) llm.stream = originalStream;
  await fiber?.dispose();
  for (const handle of owned.reverse()) await handle.dispose();
  await ctx.fiber.dispose();
  if (server) await new Promise(resolve => server.close(resolve));
  globalThis.fetch = savedFetch;
}
