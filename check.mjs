import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Use the actual CLI entry without installing a global module-resolution hook.
const runtimeRequire = createRequire(process.env.DSH_TEST_ENTRY ?? import.meta.url);
const savedEntry = process.argv[1];
process.argv[1] = runtimeRequire.resolve('@deepseek-ai/dsh/lib/bin.js');
const { Context, Service, symbols } = await import(pathToFileURL(runtimeRequire.resolve('@deepseek-ai/cordis')).href);
const { Session, SessionId, SESSION_FORMAT_VERSION } = await import(pathToFileURL(runtimeRequire.resolve('@deepseek-ai/dsh-session')).href);
const { default: BasicCompactionEngine } = await import(pathToFileURL(runtimeRequire.resolve('@deepseek-ai/dsh-compaction-basic')).href);
const { default: Loader } = await import(pathToFileURL(runtimeRequire.resolve('@deepseek-ai/cordis-plugin-loader')).href);
const { composeEntries, loadOverlayPatches } = await import(pathToFileURL(runtimeRequire.resolve('@deepseek-ai/dsh-app-boot')).href);
const { scopeTarget } = await import(pathToFileURL(runtimeRequire.resolve('@deepseek-ai/dsh-scope')).href);
const { createSystemMessage, createUserMessage, createAssistantMessage, createToolResultMessage } = await import(pathToFileURL(runtimeRequire.resolve('@deepseek-ai/dsh-llm')).href);
const { default: Continuity, responseItems, xingchiSessionId } = await import('./index.js').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url?.endsWith('/index.js')) return {};
  throw error;
});
assert.equal(typeof Continuity, 'function', 'Session continuity plugin is not implemented');
process.argv[1] = savedEntry;

const ctx = new Context();
const requests = [];
let finish = { kind: 'stop' };
let emitFinish = true;
let duringSummary;
let outputBlocks = [{ type: 'text', text: 'Goal: finish existing work. Done: prior edits. Pending: run checks. Next: inspect pending result.' }];
const responseUsage = { inputTokens: 12, outputTokens: 4, totalTokens: 16, cacheReadTokens: 3 };
let failFlush = false;
let flushReturnsFalse = false;
let flushes = 0;
let summaryEstimate = 1;
const flushedSessions = [];

class TestSessions extends Service {
  records = new Map();
  constructor(context) { super(context, 'sessions'); }
  create(rawId, options = {}) {
    const id = SessionId(rawId);
    const session = Session.create(id, options.seed, {
      version: SESSION_FORMAT_VERSION, id, createdAt: Date.now(), cwd: '/tmp', isSeeded: false,
      ...options.meta, version: SESSION_FORMAT_VERSION, id, isSeeded: false,
    });
    this.records.set(id, session);
    return session;
  }
  get(id) { return this.records.get(String(id)); }
  async flush(session) { flushes++; flushedSessions.push(session); if (failFlush) throw new Error('disk flush failed'); return !flushReturnsFalse; }
}

class TestLlm extends Service {
  constructor(context) {
    super(context, 'llm');
    this.resolveModelInfo = async (provider, model) => ({ provider, id: model, name: model, context: { contextWindow: 1000000 }, defaultMaxTokens: 8192 });
    this.stream = options => {
      requests.push(options);
      return (async function* () {
        yield { type: 'usage', usage: responseUsage };
        for (const [index, block] of outputBlocks.entries()) yield { type: 'block-end', index, block };
        await duringSummary?.(options);
        if (emitFinish) yield { type: 'finish', reason: finish };
      })();
    };
  }
}

class TestTokenMeter extends Service {
  constructor(context) {
    super(context, 'tokenMeter');
    this.measure = session => ({
      totalTokens: 1,
      nodes: session.surface.nodes.map(seq => ({ seq, tokens: 100, heuristicTokens: 100 })),
    });
    this.estimateMessage = () => summaryEstimate;
  }
}

try {
  await ctx.plugin(TestSessions);
  await ctx.plugin(TestLlm);
  await ctx.plugin(TestTokenMeter);
  const source = { provider: 'custom-xingchi', model: 'test' };
  const toolSchema = { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } };
  const text = value => [{ type: 'text', text: value }];
  function fixture(id, count, route = source) {
    const session = ctx.sessions.create(id);
    session.append('turn/start', { turn: 1 });
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('Preserve current instructions.') }, { surfaceOp: 'append' });
    session.append('request/header', { header: { config: route, tools: [toolSchema] }, reason: 'initial' });
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: text('Finish the task without repeating completed edits. '.repeat(80)) }), { surfaceOp: 'append' });
    for (let i = 0; i < count; i++) session.append('assistant/message', {
      turn: 1, step: i + 1, stream: [], message: createAssistantMessage({ source: route, content: text(`Completed edit ${i}. Keep exact file paths and pending verification. `.repeat(8)) }),
    }, { surfaceOp: 'append' });
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: text('Continue from the pending checks.') }), { surfaceOp: 'append' });
    return { id: session.id, session, options: { provider: route.provider, model: route.model } };
  }
  const signal = new AbortController().signal;
  const payload = agent => ({ agent, signal, turn: 1, step: 90, modelSelection: source, messages: [] });
  const next = async () => ({ kind: 'enter', messages: [], startsRequestSeries: true });
  const requestHeaders = sessionId => {
    const headers = new Headers([['x-client-request-id', `request-${sessionId}`]]);
    return ctx.waterfall('llm-pi-ai/request-headers', {
      ...source, sessionId, baseURL: 'https://api.xingchiapi.com',
    }, headers, () => headers);
  };

  await ctx.plugin(Loader, { baseUrl: new URL('./package.json', import.meta.url).href });
  const nativeFiber = await ctx.plugin(BasicCompactionEngine, { auto: false });
  const nativeCompaction = ctx.get('compaction')[symbols.original];
  assert.equal(nativeCompaction.ctx.fiber.uid, nativeFiber.uid);
  const [bundleRow] = composeEntries([loadOverlayPatches('dsh', fileURLToPath(new URL('./cordis.patch.yml', import.meta.url)))]);
  await ctx.loader.create(bundleRow);
  await ctx.loader.await();
  const installedEntry = ctx.loader.resolve(bundleRow.id);
  assert.equal(installedEntry.fiber?.state, 2, 'the bundle must activate alongside the default compaction engine');
  assert.equal(ctx.get('compaction')[symbols.original], nativeCompaction, 'installing the bundle must preserve native compaction');
  const installedCompaction = installedEntry.fiber.ctx.get('compaction')[symbols.original];
  assert.notEqual(installedCompaction, nativeCompaction);
  assert.equal(installedCompaction.constructor, Continuity);
  assert.equal(installedCompaction.ctx.fiber.uid, installedEntry.fiber.uid);
  const installed = fixture('installed-composition', 88);
  const scopedHeaders = () => {
    const headers = new Headers();
    return ctx.waterfall(scopeTarget(installed, installed), 'llm-pi-ai/request-headers', {
      ...source, sessionId: installed.session.id, baseURL: 'https://api.xingchiapi.com',
    }, headers, () => headers);
  };
  assert.equal(scopedHeaders().get('x-session-id'), xingchiSessionId(installed.session));
  await ctx.waterfall(scopeTarget(installed, installed), 'agent/pre-step', payload(installed), next);
  assert.equal(responseItems(installed.session), 22, 'the isolated Host engine receives scoped pre-step events');
  const installedRecovery = fixture('installed-recovery', 65);
  assert.deepEqual(await ctx.waterfall(scopeTarget(installedRecovery, installedRecovery), 'agent/request-error', {
    agent: installedRecovery, provider: source.provider, signal, turn: 1, step: 66, failure: { code: 'session_turn_limit_exceeded' },
  }, async () => undefined), { kind: 'retry' });
  assert.equal(responseItems(installedRecovery.session), 22, 'the isolated Host engine receives scoped request errors');
  await ctx.loader.remove(bundleRow.id);
  await ctx.loader.await();
  assert.equal(scopedHeaders().get('x-session-id'), null, 'removing the bundle removes its header hook');
  assert.equal(ctx.get('compaction')[symbols.original], nativeCompaction);
  await nativeFiber.dispose();
  requests.length = 0;
  flushes = 0;
  flushedSessions.length = 0;
  const config = { maxTokens: 2048, modelPolicies: [{ provider: 'custom-xingchi', model: 'test', maxTokens: 4096 }] };
  const configBefore = structuredClone(config);
  let continuityFiber = await ctx.plugin(Continuity, config);
  assert.deepEqual(config, configBefore, 'cap normalization must not mutate caller config');
  assert.equal(ctx.compaction.config.maxTokens, 65536);
  assert.equal(ctx.compaction.config.modelPolicies[0].maxTokens, 65536);

  const early = fixture('early', 87);
  assert.equal(responseItems(early.session), 87);
  const earlyDecision = await ctx.waterfall('agent/pre-step', payload(early), next);
  assert.equal(earlyDecision.startsRequestSeries, true);
  assert.equal(requests.length, 0, 'under-threshold history should not request a summary');

  const ready = fixture('ready', 88);
  const readyMessages = ready.session.deriveMessages();
  const readyNodes = [...ready.session.surface.nodes];
  const originalEvents = ready.session.snapshotEvents();
  const oldIdentity = xingchiSessionId(ready.session);
  const oldHeaders = await requestHeaders(ready.id);
  await ctx.waterfall('agent/pre-step', payload(ready), next);
  assert.equal(requests.length, 1);
  assert.equal(responseItems(ready.session), 22);
  assert.ok(requests[0].messages.some(message => message === readyMessages[0]), 'native replay preserves the original system message');
  assert.ok(requests[0].messages.some(message => message === readyMessages[1]), 'native replay preserves the original user message and identity');
  assert.deepEqual(requests[0].messages.slice(0, readyMessages.length - 23), readyMessages.slice(0, -23), 'native summarization replays exactly the selected prefix, excluding the retained assistant tail and pending user');
  assert.equal(requests[0].messages.length, readyMessages.length - 23 + 1, 'only the native compaction instruction follows the selected prefix');
  assert.match(requests[0].messages.at(-1).content[0].text, /compaction engine/i, 'native compaction instruction is the final message');
  assert.deepEqual(requests[0].tools, [toolSchema]);
  assert.deepEqual(requests[0].toolHistory, ready.session.toolHistory());
  assert.equal(requests[0].maxTokens, 65536, 'checkpoint requests use the configured normalized output budget');
  assert.notEqual(requests[0].sessionId, ready.id);
  assert.ok(ready.session.deriveMessages().some(message => message.source?.kind === 'compact-checkpoint'));
  assert.ok(ready.session.snapshotEvents().some(event => event.type === 'assistant/message'), 'original history remains available');
  assert.deepEqual(ready.session.deriveMessages().slice(-23), readyMessages.slice(-23), 'checkpoint replacement preserves the exact retained assistant tail and pending user');
  assert.notEqual(xingchiSessionId(ready.session), oldIdentity);
  const newHeaders = await requestHeaders(ready.id);
  for (const name of ['x-session-affinity', 'x-session-id', 'x-opencode-session', 'x-opencode-session-id']) {
    assert.equal(newHeaders.get(name), xingchiSessionId(ready.session), `${name} rotates with the committed checkpoint`);
    assert.notEqual(newHeaders.get(name), oldHeaders.get(name));
  }
  assert.equal(newHeaders.get('x-client-request-id'), `request-${ready.id}`);
  assert.equal(oldHeaders.get('x-session-id'), oldIdentity);
  assert.equal(oldHeaders.get('x-session-affinity'), oldIdentity);
  assert.equal(oldHeaders.get('x-opencode-session'), oldIdentity);
  assert.equal(oldHeaders.get('x-opencode-session-id'), oldIdentity);
  assert.equal(oldHeaders.get('x-client-request-id'), `request-${ready.id}`);
  const committed = ready.session.snapshotEvents(originalEvents.length);
  const startEvent = committed.find(event => event.type === 'compaction/start');
  const summaryEvent = committed.find(event => event.type === 'compaction/summary');
  const checkpointEvent = committed.find(event => event.type === 'user/message' && event.surfaceOp?.op === 'replace');
  const endEvent = committed.find(event => event.type === 'compaction/end');
  assert.deepEqual(committed.map(event => event.type), ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end']);
  assert.equal(summaryEvent.data.compactionId, startEvent.data.compactionId);
  assert.equal(checkpointEvent.data.source.compactionId, startEvent.data.compactionId);
  assert.equal(endEvent.data.compactionId, startEvent.data.compactionId);
  assert.deepEqual(summaryEvent.data.shadowedSeqs, readyNodes.slice(1, -23), 'checkpoint selects the ordered old prefix and retains 22 assistant items plus the pending user message');
  assert.deepEqual(checkpointEvent.sourceEventSeqs, [startEvent.seq, summaryEvent.seq, ...summaryEvent.data.shadowedSeqs]);
  assert.deepEqual(checkpointEvent.surfaceOp, { op: 'replace', startSeq: readyNodes[1], endSeq: readyNodes.at(-24) });
  assert.equal(summaryEvent.data.maxTokens, 65536);
  assert.deepEqual(summaryEvent.data.usage, responseUsage);
  assert.deepEqual(summaryEvent.data.rawOutput, outputBlocks);
  assert.equal(summaryEvent.data.llmStreamCall, true);
  const restored = Session.fromRestore(ready.session.id, ready.session.snapshotEvents(), ready.session.header,
    ready.session.inheritedEventCount, 'shared-frozen');
  assert.deepEqual(restored.snapshotEvents().slice(0, ready.session.seq), ready.session.snapshotEvents());
  assert.equal(restored.snapshotEvents().at(-1).type, 'session/end-seed');
  assert.deepEqual(restored.surface.nodes, ready.session.surface.nodes);
  assert.deepEqual(restored.deriveMessages(), ready.session.deriveMessages());
  assert.equal(responseItems(restored), responseItems(ready.session));
  assert.equal(xingchiSessionId(restored), xingchiSessionId(ready.session));
  const generationBeforeSecond = ready.session.surface.replaceGeneration;
  const identityBeforeSecond = xingchiSessionId(ready.session);
  for (let index = 0; index < 66; index++) ready.session.append('assistant/message', {
    turn: 1, step: 100 + index, stream: [], message: createAssistantMessage({ source, content: text(`New work ${index}. Preserve the current task state. `.repeat(8)) }),
  }, { surfaceOp: 'append' });
  const beforeSecondNodes = [...ready.session.surface.nodes];
  assert.equal(responseItems(ready.session), 88);
  await ctx.waterfall('agent/pre-step', payload(ready), next);
  assert.equal(ready.session.surface.replaceGeneration, generationBeforeSecond + 1);
  assert.notEqual(xingchiSessionId(ready.session), identityBeforeSecond);
  const secondCommit = ready.session.snapshotEvents(committed.length + originalEvents.length);
  const secondStart = secondCommit.find(event => event.type === 'compaction/start');
  const secondSummary = secondCommit.find(event => event.type === 'compaction/summary');
  const secondCheckpoint = secondCommit.find(event => event.type === 'user/message' && event.surfaceOp?.op === 'replace');
  const secondEnd = secondCommit.find(event => event.type === 'compaction/end');
  assert.deepEqual(secondSummary.data.shadowedSeqs, beforeSecondNodes.slice(1, -22), 'replacement edges follow surface position, not numeric sequence order');
  assert.ok(secondSummary.data.shadowedSeqs.some((seq, index, seqs) => index > 0 && seq < seqs[index - 1]), 'the second selected region contains non-monotonic event sequences');
  assert.deepEqual(secondCheckpoint.sourceEventSeqs, [secondStart.seq, secondSummary.seq, ...secondSummary.data.shadowedSeqs]);
  assert.deepEqual(secondCheckpoint.surfaceOp, { op: 'replace', startSeq: beforeSecondNodes[1], endSeq: beforeSecondNodes.at(-23) });
  assert.equal(secondCheckpoint.data.source.compactionId, secondStart.data.compactionId);
  assert.equal(secondSummary.data.compactionId, secondStart.data.compactionId);
  assert.equal(secondEnd.data.compactionId, secondStart.data.compactionId);
  assert.equal(responseItems(ready.session), 22);
  const restoredAgain = Session.fromRestore(ready.session.id, ready.session.snapshotEvents(), ready.session.header,
    ready.session.inheritedEventCount, 'shared-frozen');
  assert.deepEqual(restoredAgain.surface.nodes, ready.session.surface.nodes);
  assert.deepEqual(restoredAgain.deriveMessages(), ready.session.deriveMessages());
  assert.equal(xingchiSessionId(restoredAgain), xingchiSessionId(ready.session));

  const multipleText = fixture('multiple-text', 0);
  for (let i = 0; i < 44; i++) multipleText.session.append('assistant/message', {
    turn: 1, step: i + 1, stream: [], message: createAssistantMessage({ source, content: [...text(`First output item ${i}`), ...text(`Second output item ${i}`)] }),
  }, { surfaceOp: 'append' });
  assert.equal(responseItems(multipleText.session), 88, 'each assistant text block is a separate gateway item');
  const beforeMultipleText = requests.length;
  await ctx.waterfall('agent/pre-step', payload(multipleText), next);
  assert.equal(requests.length, beforeMultipleText + 1, 'multiple text blocks reach the threshold');
  assert.equal(responseItems(multipleText.session), 22, 'retention counts each text block too');

  const callA = { type: 'tool-call', id: 'call-A', name: 'read', arguments: '{"path":"a"}' };
  const callB = { type: 'tool-call', id: 'call-B', name: 'read', arguments: '{"path":"b"}' };
  const parallel = fixture('parallel', 0);
  for (let i = 0; i < 7; i++) parallel.session.append('assistant/message', {
    turn: 1, step: i + 1, stream: [], message: createAssistantMessage({ source, content: text(`Earlier balanced output ${i}`) }),
  }, { surfaceOp: 'append' });
  parallel.session.append('assistant/message', { turn: 1, step: 8, stream: [], message: createAssistantMessage({ source, content: [
    { type: 'reasoning', text: 'reason' }, ...Array.from({ length: 78 }, (_, i) => ({ type: 'tool-call', id: `call-${i}`, name: 'read', arguments: '{}' })), callA, callB,
  ] }) }, { surfaceOp: 'append' });
  parallel.session.append('tool/result', { turn: 1, step: 1, callId: 'call-B', message: createToolResultMessage({ callId: 'call-B', content: text('result b'), isError: false }) }, { surfaceOp: 'append' });
  parallel.session.append('tool/result', { turn: 1, step: 1, callId: 'call-A', message: createToolResultMessage({ callId: 'call-A', content: text('result a'), isError: false }) }, { surfaceOp: 'append' });
  assert.equal(responseItems(parallel.session), 88);
  const openCallsSeq = parallel.session.surface.nodes.find(seq => parallel.session.eventAt(seq).data?.message?.content?.some(block => block.type === 'tool-call' && block.id === 'call-A'));
  const before = parallel.session.surface.replaceGeneration;
  const parallelDecision = await ctx.waterfall('agent/pre-step', payload(parallel), next);
  assert.equal(parallel.session.surface.replaceGeneration, before + 1, 'only the older balanced prefix should be checkpointed');
  assert.ok(parallel.session.surface.nodes.includes(openCallsSeq), 'the unmatched tool-call event stays on the surface');
  assert.equal(parallel.session.deriveMessages().findLast(message => message.role === 'assistant').content.filter(block => block.type === 'tool-call').length, 80);
  assert.equal(parallelDecision.startsRequestSeries, true);

  const recovery = fixture('recovery', 100);
  const actualAdapterFailure = { code: 'INVALID_REQUEST', message: 'custom-xingchi API error (400): {"code":"session_turn_limit_exceeded"}' };
  const errorPayload = { agent: recovery, provider: source.provider, signal, turn: 1, step: 100, failure: actualAdapterFailure };
  const recoveryRequests = requests.length;
  assert.deepEqual(await ctx.waterfall('agent/request-error', errorPayload, async () => undefined), { kind: 'retry' });
  assert.equal(requests.length, recoveryRequests + 1, 'exact turn-limit failure performs one recovery request');
  const recoveryGeneration = recovery.session.surface.replaceGeneration;
  assert.equal(await ctx.waterfall('agent/request-error', errorPayload, async () => undefined), undefined, 'at most one automatic recovery per failed step');
  assert.equal(requests.length, recoveryRequests + 1);
  assert.equal(recovery.session.surface.replaceGeneration, recoveryGeneration);
  const unrelated400 = fixture('unrelated-400', 100);
  const unrelated400Generation = unrelated400.session.surface.replaceGeneration;
  const beforeUnrelated400 = requests.length;
  assert.equal(await ctx.waterfall('agent/request-error', { ...errorPayload, agent: unrelated400, step: 101, failure: { ...actualAdapterFailure, message: 'invalid tool schema' } }, async () => undefined), undefined);
  assert.equal(requests.length, beforeUnrelated400, 'unrelated INVALID_REQUEST does not recover');
  assert.equal(unrelated400.session.surface.replaceGeneration, unrelated400Generation);
  const unrelatedSubstring = fixture('unrelated-substring', 100);
  const unrelatedSubstringGeneration = unrelatedSubstring.session.surface.replaceGeneration;
  const beforeUnrelatedSubstring = requests.length;
  assert.equal(await ctx.waterfall('agent/request-error', { ...errorPayload, agent: unrelatedSubstring, step: 102, failure: { ...actualAdapterFailure, message: 'gateway says session_turn_limit_exceeded is not active: {"code":"invalid_request_error"}' } }, async () => undefined), undefined);
  assert.equal(requests.length, beforeUnrelatedSubstring, 'non-matching JSON code does not recover');
  assert.equal(unrelatedSubstring.session.surface.replaceGeneration, unrelatedSubstringGeneration);
  failFlush = true;
  const flushRejected = fixture('flush-rejected', 100);
  const flushOriginalEvents = flushRejected.session.snapshotEvents();
  const flushGeneration = flushRejected.session.surface.replaceGeneration;
  const flushNodes = [...flushRejected.session.surface.nodes];
  const flushBeforeRequests = requests.length;
  const flushBeforeCount = flushes;
  const flushError = { agent: flushRejected, provider: source.provider, signal, turn: 1, step: 103, failure: actualAdapterFailure };
  assert.equal(await ctx.waterfall('agent/request-error', flushError, async () => undefined), undefined);
  assert.equal(flushRejected.session.surface.replaceGeneration, flushGeneration + 1, 'a committed checkpoint is retained when its later durability flush fails');
  assert.deepEqual(flushRejected.session.snapshotEvents().slice(0, flushOriginalEvents.length), flushOriginalEvents, 'flush failure preserves the exact source event prefix');
  assert.equal(responseItems(flushRejected.session), 22, 'flush failure retains the configured recent assistant tail');
  assert.equal(flushRejected.session.deriveMessages().at(-1).content[0].text, 'Continue from the pending checks.');
  assert.equal(flushRejected.session.surface.nodes[0], flushNodes[0], 'the system head remains outside the replacement');
  assert.ok(flushRejected.session.snapshotEvents().some(event => event.type === 'assistant/message'), 'storage failure keeps the source log');
  assert.equal(flushedSessions.at(-1), flushRejected.session, 'flush targets the exact checkpoint Session');
  const afterFlushFailureEvents = flushRejected.session.snapshotEvents();
  const afterFlushFailureNodes = [...flushRejected.session.surface.nodes];
  assert.equal(await ctx.waterfall('agent/request-error', flushError, async () => undefined), undefined, 'storage failure must not start another recovery');
  assert.deepEqual(flushRejected.session.snapshotEvents(), afterFlushFailureEvents, 'repeated failure must not change events');
  assert.deepEqual([...flushRejected.session.surface.nodes], afterFlushFailureNodes, 'repeated failure must not change the committed surface');
  assert.equal(requests.length, flushBeforeRequests + 1, 'repeated failure must not dispatch another summary');
  assert.equal(flushes, flushBeforeCount + 1, 'repeated failure must not flush again');
  failFlush = false;
  const flushFalse = fixture('flush-false', 100);
  const flushFalseGeneration = flushFalse.session.surface.replaceGeneration;
  const falseFlushEvents = flushFalse.session.snapshotEvents();
  const falseFlushRequests = requests.length;
  const falseFlushCount = flushes;
  flushReturnsFalse = true;
  const falseFlushError = { agent: flushFalse, provider: source.provider, signal, turn: 1, step: 104, failure: actualAdapterFailure };
  assert.equal(await ctx.waterfall('agent/request-error', falseFlushError, async () => undefined), undefined);
  assert.equal(flushFalse.session.surface.replaceGeneration, flushFalseGeneration + 1);
  assert.deepEqual(flushFalse.session.snapshotEvents().slice(0, falseFlushEvents.length), falseFlushEvents);
  assert.equal(responseItems(flushFalse.session), 22);
  assert.equal(flushedSessions.at(-1), flushFalse.session);
  const committedFalseEvents = flushFalse.session.snapshotEvents();
  const committedFalseNodes = [...flushFalse.session.surface.nodes];
  assert.equal(await ctx.waterfall('agent/request-error', falseFlushError, async () => undefined), undefined, 'a false durability result must never permit retry');
  assert.deepEqual(flushFalse.session.snapshotEvents(), committedFalseEvents);
  assert.deepEqual([...flushFalse.session.surface.nodes], committedFalseNodes);
  assert.equal(requests.length, falseFlushRequests + 1);
  assert.equal(flushes, falseFlushCount + 1);
  flushReturnsFalse = false;
  const usedAfterFlushFailure = requests.length;
  const other = fixture('other', 100, { provider: 'other', model: 'test' });
  await ctx.waterfall('agent/pre-step', { ...payload(other), modelSelection: { provider: 'other', model: 'test' } }, next);
  assert.equal(requests.length, usedAfterFlushFailure, 'other providers stay unchanged');
  const aborted = new AbortController();
  aborted.abort(new Error('user stopped'));
  await assert.rejects(() => ctx.compaction.compactIfNeeded(fixture('aborted', 88), 'pressure', aborted.signal), /user stopped/);
  assert.equal(requests.length, usedAfterFlushFailure);

  const truncated = fixture('truncated', 88);
  const unchanged = truncated.session.surface.replaceGeneration;
  finish = { kind: 'tool-calls' };
  await assert.rejects(() => ctx.compaction.compactIfNeeded(truncated, 'pressure', signal), /finish|complete|checkpoint/i);
  assert.equal(truncated.session.surface.replaceGeneration, unchanged);
  finish = { kind: 'max-tokens' };
  await assert.rejects(() => ctx.compaction.compactIfNeeded(truncated, 'pressure', signal), /truncat|checkpoint/i);
  assert.equal(truncated.session.surface.replaceGeneration, unchanged);
  assert.match(truncated.session.snapshotEvents().filter(event => event.type === 'compaction/end').at(-1).data.error, /truncat/i);
  emitFinish = false;
  const unfinished = fixture('unfinished', 88);
  const unfinishedGeneration = unfinished.session.surface.replaceGeneration;
  await assert.rejects(() => ctx.compaction.compactIfNeeded(unfinished, 'pressure', signal), /finish|complete|checkpoint/i);
  assert.equal(unfinished.session.surface.replaceGeneration, unfinishedGeneration);
  emitFinish = true;
  finish = { kind: 'stop' };
  const mixedReasoning = fixture('mixed-reasoning-output', 88);
  const mixedReasoningGeneration = mixedReasoning.session.surface.replaceGeneration;
  outputBlocks = [
    { type: 'reasoning', text: 'Internal reasoning block.' },
    { type: 'text', text: 'User-facing checkpoint summary.' },
  ];
  await ctx.compaction.compactIfNeeded(mixedReasoning, 'pressure', signal);
  const reasoningSummary = mixedReasoning.session.snapshotEvents().find(event => event.type === 'compaction/summary').data;
  assert.equal(mixedReasoning.session.surface.replaceGeneration, mixedReasoningGeneration + 1, 'reasoning with valid text and a stop finish must still commit');
  assert.deepEqual(reasoningSummary.summary, [{ type: 'text', text: 'User-facing checkpoint summary.' }]);
  assert.deepEqual(reasoningSummary.rawOutput, outputBlocks);
  outputBlocks = [{ type: 'text', text: 'Goal: finish existing work. Done: prior edits. Pending: run checks. Next: inspect pending result.' }];
  const mixedOutput = fixture('mixed-output', 88);
  const mixedOffset = mixedOutput.session.seq;
  const mixedGeneration = mixedOutput.session.surface.replaceGeneration;
  const mixedNodes = [...mixedOutput.session.surface.nodes];
  const flushesBeforeMixed = flushes;
  outputBlocks = [
    { type: 'text', text: 'A summary with an unexpected tool call.' },
    { type: 'tool-call', id: 'unexpected-tool', name: 'read', arguments: '{}' },
  ];
  await assert.rejects(() => ctx.compaction.compactIfNeeded(mixedOutput, 'pressure', signal), /tool-call/i);
  outputBlocks = [{ type: 'text', text: 'Goal: finish existing work. Done: prior edits. Pending: run checks. Next: inspect pending result.' }];
  assert.equal(mixedOutput.session.surface.replaceGeneration, mixedGeneration, 'text plus tool-call output must not commit');
  assert.deepEqual([...mixedOutput.session.surface.nodes], mixedNodes);
  assert.deepEqual(mixedOutput.session.snapshotEvents(mixedOffset).map(event => event.type), ['compaction/start', 'compaction/end']);
  assert.match(mixedOutput.session.snapshotEvents(mixedOffset).at(-1).data.error, /tool-call/i);
  assert.equal(flushes, flushesBeforeMixed, 'a rejected tool-call summary must not flush');
  const rejectedOutputCases = [
    { name: 'empty output', blocks: [], error: /summarization produced no text summary content/i },
    { name: 'whitespace output', blocks: [{ type: 'text', text: '  \n ' }], error: /summarization produced no text summary content/i },
    { name: 'reasoning-only output', blocks: [{ type: 'reasoning', text: 'not a user-facing checkpoint' }], error: /summarization produced no text summary content/i },
    { name: 'image output', blocks: [{ type: 'text', text: 'summary' }, { type: 'image', data: 'fixture' }], error: /compaction summary cannot contain image output/i },
    { name: 'audio mixed with text output', blocks: [{ type: 'text', text: 'summary' }, { type: 'audio', data: 'fixture' }], error: /unsupported output/i },
  ];
  for (const [index, testCase] of rejectedOutputCases.entries()) {
    const rejected = fixture(`rejected-output-${index}`, 88);
    const rejectedGeneration = rejected.session.surface.replaceGeneration;
    const rejectedNodes = [...rejected.session.surface.nodes];
    const rejectedMessages = rejected.session.deriveMessages();
    const rejectedIdentity = xingchiSessionId(rejected.session);
    const rejectedOffset = rejected.session.seq;
    const rejectedFlushes = flushes;
    outputBlocks = testCase.blocks;
    await assert.rejects(() => ctx.compaction.compactIfNeeded(rejected, 'pressure', signal), testCase.error, testCase.name);
    assert.equal(rejected.session.surface.replaceGeneration, rejectedGeneration, `${testCase.name} must not change the generation`);
    assert.deepEqual([...rejected.session.surface.nodes], rejectedNodes, `${testCase.name} must preserve surface order`);
    assert.deepEqual(rejected.session.deriveMessages(), rejectedMessages, `${testCase.name} must preserve replay messages`);
    assert.equal(xingchiSessionId(rejected.session), rejectedIdentity, `${testCase.name} must preserve affinity`);
    const failedEvents = rejected.session.snapshotEvents(rejectedOffset);
    assert.deepEqual(failedEvents.map(event => event.type), ['compaction/start', 'compaction/end'], `${testCase.name} must close one failed native bracket only`);
    assert.equal(failedEvents[0].data.compactionId, failedEvents[1].data.compactionId);
    assert.match(failedEvents[1].data.error, testCase.error);
    assert.equal(flushes, rejectedFlushes, `${testCase.name} must not flush`);
  }
  outputBlocks = [{ type: 'text', text: 'Goal: finish existing work. Done: prior edits. Pending: run checks. Next: inspect pending result.' }];
  const directReplay = [
    createAssistantMessage({ source: { ...source, replayState: { response: { id: 'response-direct' } } }, content: [callA, callB] }),
    createToolResultMessage({ callId: 'call-B', content: text('result b'), isError: false }),
    createToolResultMessage({ callId: 'call-A', content: text('result a'), isError: true }),
  ];
  const directInput = { messages: directReplay, tools: [toolSchema] };
  const toolSummary = await ctx.compaction.summarize(directInput, ready, signal);
  assert.equal(toolSummary.maxTokens, 65536, 'checkpoint metadata records normalized output budget');
  assert.deepEqual(requests.at(-1).messages.slice(0, directReplay.length), directReplay, 'native replay keeps message IDs, provenance, replay state, call order, and error flags');
  assert.ok(requests.at(-1).messages.slice(0, directReplay.length).every((message, index) => message === directReplay[index]));
  assert.deepEqual(requests.at(-1).tools, [toolSchema]);
  assert.match(requests.at(-1).messages.at(-1).content[0].text, /compaction engine/i);
  const unloading = fixture('unloading', 88);
  const unloadGeneration = unloading.session.surface.replaceGeneration;
  let inFlightSignal;
  duringSummary = async options => {
    inFlightSignal = options.signal;
    await continuityFiber.dispose();
  };
  await ctx.waterfall('agent/pre-step', payload(unloading), next);
  assert.equal(inFlightSignal.aborted, true, 'unloading cancels the in-flight summary');
  assert.equal(unloading.session.surface.replaceGeneration, unloadGeneration, 'unloading must not commit an in-flight checkpoint');
  const afterUnload = requests.length;
  const disabled = fixture('disabled', 100);
  await ctx.waterfall('agent/pre-step', payload(disabled), next);
  assert.equal(await ctx.waterfall('agent/request-error', { ...errorPayload, agent: disabled }, async () => undefined), undefined);
  assert.equal(requests.length, afterUnload, 'unloading removes pre-step and recovery listeners');
  assert.equal((await requestHeaders(disabled.id)).get('x-session-id'), null, 'unloading removes the header rewrite');
  continuityFiber = await ctx.plugin(Continuity, config);
  duringSummary = undefined;
  const lateCancel = fixture('late-cancel', 88);
  const lateGeneration = lateCancel.session.surface.replaceGeneration;
  const nativeSummarize = ctx.compaction.summarize.bind(ctx.compaction);
  ctx.compaction.summarize = (...args) => {
    const pending = nativeSummarize(...args);
    pending.then(() => continuityFiber.dispose());
    return pending;
  };
  await assert.rejects(() => ctx.compaction.compactIfNeeded(lateCancel, 'pressure', signal), /unload|abort|cancel/i);
  assert.equal(lateCancel.session.surface.replaceGeneration, lateGeneration, 'cancellation after summary resolution must not commit');
  console.log('PASS: threshold, handoff tool identities, durable source events, identity rotation/restore, safe tool pairing, bounded recovery, persistence failure, cancellation, truncation and unload');
} finally { await ctx.fiber.dispose(); }
