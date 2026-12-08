import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// Use the actual CLI entry without installing a global module-resolution hook.
const runtimeRequire = createRequire('/opt/dsh/probe.cjs');
const savedEntry = process.argv[1];
process.argv[1] = runtimeRequire.resolve('@deepseek-ai/dsh/lib/bin.js');
const { Context, Service } = await import(pathToFileURL(runtimeRequire.resolve('@deepseek-ai/cordis')).href);
const { Session, SessionId, SESSION_FORMAT_VERSION } = await import(pathToFileURL(runtimeRequire.resolve('@deepseek-ai/dsh-session')).href);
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
let failFlush = false;
let flushes = 0;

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
  async flush() { flushes++; if (failFlush) throw new Error('disk flush failed'); return true; }
}

class TestLlm extends Service {
  constructor(context) {
    super(context, 'llm');
    this.resolveModelInfo = async (provider, model) => ({ provider, id: model, name: model, context: { contextWindow: 1000000 }, defaultMaxTokens: 8192 });
    this.stream = options => {
      requests.push(options);
      return (async function* () {
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Goal: finish existing work. Done: prior edits. Pending: run checks. Next: inspect pending result.' } };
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
    this.estimateMessage = () => 1;
  }
}

try {
  await ctx.plugin(TestSessions);
  await ctx.plugin(TestLlm);
  await ctx.plugin(TestTokenMeter);
  const continuityFiber = await ctx.plugin(Continuity, {});
  const source = { provider: 'custom-xingchi', model: 'test' };
  const text = value => [{ type: 'text', text: value }];
  function fixture(id, count, route = source) {
    const session = ctx.sessions.create(id);
    session.append('turn/start', { turn: 1 });
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('Preserve current instructions.') }, { surfaceOp: 'append' });
    session.append('request/header', { header: { config: route }, reason: 'initial' });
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

  const early = fixture('early', 79);
  assert.equal(responseItems(early.session), 79);
  const earlyDecision = await ctx.waterfall('agent/pre-step', payload(early), next);
  assert.equal(earlyDecision.startsRequestSeries, true);
  assert.equal(requests.length, 0, 'under-threshold history should not request a summary');

  const ready = fixture('ready', 80);
  const oldIdentity = xingchiSessionId(ready.session);
  const oldHeaders = await requestHeaders(ready.id);
  await ctx.waterfall('agent/pre-step', payload(ready), next);
  assert.equal(requests.length, 1);
  assert.ok(responseItems(ready.session) < 80);
  assert.equal(requests[0].messages.filter(message => message.role === 'assistant').length, 0, 'summary must bypass old model-turn count');
  assert.equal(requests[0].messages.length, 1);
  assert.deepEqual(requests[0].tools, []);
  assert.equal(requests[0].maxTokens, 20480, 'checkpoint requests must use the raised 20k output budget');
  assert.notEqual(requests[0].sessionId, ready.id);
  assert.ok(requests[0].messages[0].content.some(block => block.type === 'text' && block.text.includes('Completed edit 0')));
  assert.ok(ready.session.deriveMessages().some(message => message.source?.kind === 'compact-checkpoint'));
  assert.ok(ready.session.snapshotEvents().some(event => event.type === 'assistant/message'), 'original history remains available');
  assert.equal(ready.session.deriveMessages().at(-1).content[0].text, 'Continue from the pending checks.');
  assert.notEqual(xingchiSessionId(ready.session), oldIdentity);
  const newHeaders = await requestHeaders(ready.id);
  assert.equal(newHeaders.get('x-session-id'), xingchiSessionId(ready.session));
  assert.notEqual(newHeaders.get('x-session-id'), oldHeaders.get('x-session-id'));
  assert.equal(newHeaders.get('x-client-request-id'), `request-${ready.id}`);
  assert.equal(oldHeaders.get('x-session-id'), oldIdentity);
  assert.equal(oldHeaders.get('x-session-affinity'), oldIdentity);
  assert.equal(oldHeaders.get('x-opencode-session'), oldIdentity);
  assert.equal(oldHeaders.get('x-opencode-session-id'), oldIdentity);
  assert.equal(oldHeaders.get('x-client-request-id'), `request-${ready.id}`);
  const restored = Session.create(ready.session.id, ready.session.snapshotEvents(), {
    version: SESSION_FORMAT_VERSION, id: ready.session.id, createdAt: ready.session.header.createdAt, cwd: '/tmp', isSeeded: false,
  });
  assert.equal(responseItems(restored), responseItems(ready.session));
  assert.equal(xingchiSessionId(restored), xingchiSessionId(ready.session));

  const multipleText = fixture('multiple-text', 0);
  for (let i = 0; i < 40; i++) multipleText.session.append('assistant/message', {
    turn: 1, step: i + 1, stream: [], message: createAssistantMessage({ source, content: [...text(`First output item ${i}`), ...text(`Second output item ${i}`)] }),
  }, { surfaceOp: 'append' });
  assert.equal(responseItems(multipleText.session), 80, 'each assistant text block is a separate gateway item');
  const beforeMultipleText = requests.length;
  await ctx.waterfall('agent/pre-step', payload(multipleText), next);
  assert.equal(requests.length, beforeMultipleText + 1, 'multiple text blocks reach the early threshold');
  assert.equal(responseItems(multipleText.session), 18, 'retention counts each text block too');

  const callA = { type: 'tool-call', id: 'call-A', name: 'read', arguments: '{"path":"a"}' };
  const callB = { type: 'tool-call', id: 'call-B', name: 'read', arguments: '{"path":"b"}' };
  const parallel = fixture('parallel', 0);
  parallel.session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({ source, content: [
    { type: 'reasoning', text: 'reason' }, ...Array.from({ length: 78 }, (_, i) => ({ type: 'tool-call', id: `call-${i}`, name: 'read', arguments: '{}' })), callA, callB,
  ] }) }, { surfaceOp: 'append' });
  parallel.session.append('tool/result', { turn: 1, step: 1, callId: 'call-B', message: createToolResultMessage({ callId: 'call-B', content: text('result b'), isError: false }) }, { surfaceOp: 'append' });
  parallel.session.append('tool/result', { turn: 1, step: 1, callId: 'call-A', message: createToolResultMessage({ callId: 'call-A', content: text('result a'), isError: false }) }, { surfaceOp: 'append' });
  assert.equal(responseItems(parallel.session), 81);
  const openCallsSeq = parallel.session.surface.nodes.find(seq => parallel.session.eventAt(seq).type === 'assistant/message');
  const before = parallel.session.surface.replaceGeneration;
  const parallelDecision = await ctx.waterfall('agent/pre-step', payload(parallel), next);
  assert.equal(parallel.session.surface.replaceGeneration, before + 1, 'only the older balanced prefix should be checkpointed');
  assert.ok(parallel.session.surface.nodes.includes(openCallsSeq), 'the unmatched tool-call event stays on the surface');
  assert.equal(parallel.session.deriveMessages().findLast(message => message.role === 'assistant').content.filter(block => block.type === 'tool-call').length, 80);
  assert.equal(parallelDecision.startsRequestSeries, true);

  const recovery = fixture('recovery', 100);
  const actualAdapterFailure = { code: 'INVALID_REQUEST', message: 'custom-xingchi API error (400): {"code":"session_turn_limit_exceeded"}' };
  const errorPayload = { agent: recovery, provider: source.provider, signal, turn: 1, step: 100, failure: actualAdapterFailure };
  assert.deepEqual(await ctx.waterfall('agent/request-error', errorPayload, async () => undefined), { kind: 'retry' });
  assert.equal(await ctx.waterfall('agent/request-error', errorPayload, async () => undefined), undefined, 'at most one automatic recovery per failed step');
  const used = requests.length;
  assert.equal(await ctx.waterfall('agent/request-error', { ...errorPayload, step: 101, failure: { ...actualAdapterFailure, message: 'invalid tool schema' } }, async () => undefined), undefined);
  assert.equal(await ctx.waterfall('agent/request-error', { ...errorPayload, step: 102, failure: { ...actualAdapterFailure, message: 'gateway says session_turn_limit_exceeded is not active: {"code":"invalid_request_error"}' } }, async () => undefined), undefined);
  const recoveryEvents = recovery.session.snapshotEvents().length;
  failFlush = true;
  const flushRejected = fixture('flush-rejected', 100);
  const flushGeneration = flushRejected.session.surface.replaceGeneration;
  const flushError = { agent: flushRejected, provider: source.provider, signal, turn: 1, step: 103, failure: actualAdapterFailure };
  assert.equal(await ctx.waterfall('agent/request-error', flushError, async () => undefined), undefined);
  assert.equal(flushRejected.session.surface.replaceGeneration, flushGeneration + 1, 'a committed checkpoint is retained when its later durability flush fails');
  assert.ok(flushRejected.session.snapshotEvents().some(event => event.type === 'assistant/message'), 'storage failure keeps the source log');
  assert.equal(await ctx.waterfall('agent/request-error', flushError, async () => undefined), undefined, 'storage failure must not start another recovery');
  failFlush = false;
  const usedAfterFlushFailure = requests.length;
  assert.ok(recoveryEvents > 0);
  const other = fixture('other', 100, { provider: 'other', model: 'test' });
  await ctx.waterfall('agent/pre-step', { ...payload(other), modelSelection: { provider: 'other', model: 'test' } }, next);
  assert.equal(requests.length, usedAfterFlushFailure, 'other providers stay unchanged');
  const aborted = new AbortController();
  aborted.abort(new Error('user stopped'));
  await assert.rejects(() => ctx.compaction.compactIfNeeded(fixture('aborted', 80), 'pressure', aborted.signal), /user stopped/);
  assert.equal(requests.length, usedAfterFlushFailure);

  const truncated = fixture('truncated', 80);
  const unchanged = truncated.session.surface.replaceGeneration;
  finish = { kind: 'tool-calls' };
  await assert.rejects(() => ctx.compaction.compactIfNeeded(truncated, 'pressure', signal), /finish|complete|checkpoint/i);
  assert.equal(truncated.session.surface.replaceGeneration, unchanged);
  finish = { kind: 'max-tokens' };
  await assert.rejects(() => ctx.compaction.compactIfNeeded(truncated, 'pressure', signal), /truncat|checkpoint/i);
  assert.equal(truncated.session.surface.replaceGeneration, unchanged);
  assert.match(truncated.session.snapshotEvents().filter(event => event.type === 'compaction/end').at(-1).data.error, /truncat/i);
  emitFinish = false;
  const unfinished = fixture('unfinished', 80);
  const unfinishedGeneration = unfinished.session.surface.replaceGeneration;
  await assert.rejects(() => ctx.compaction.compactIfNeeded(unfinished, 'pressure', signal), /finish|complete|checkpoint/i);
  assert.equal(unfinished.session.surface.replaceGeneration, unfinishedGeneration);
  emitFinish = true;
  finish = { kind: 'stop' };
  const toolSummary = await ctx.compaction.summarize({ messages: [
    createAssistantMessage({ source, content: [callA, callB] }),
    createToolResultMessage({ callId: 'call-B', content: text('result b'), isError: false }),
    createToolResultMessage({ callId: 'call-A', content: text('result a'), isError: true }),
  ] }, ready, signal);
  assert.equal(toolSummary.maxTokens, 20480, 'checkpoint metadata must record the raised output budget');
  const quoted = requests.at(-1).messages[0].content
    .filter(block => block.type === 'text' && block.text.startsWith('{'))
    .map(block => JSON.parse(block.text));
  assert.deepEqual(quoted[0].content.map(block => block.id), ['call-A', 'call-B'], 'handoff preserves each tool-call id');
  assert.deepEqual(quoted.slice(1).map(message => message.toolCallId), ['call-B', 'call-A'], 'handoff links results to their original calls');
  assert.deepEqual(quoted.slice(1).map(message => message.isError), [false, true], 'handoff preserves failed tool outcomes');
  const unloading = fixture('unloading', 80);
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
  console.log('PASS: threshold, handoff tool identities, durable source events, identity rotation/restore, safe tool pairing, bounded recovery, persistence failure, cancellation, truncation and unload');
} finally { await ctx.fiber.dispose(); }
