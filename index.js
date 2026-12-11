import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// ponytail: resolve from the DSH CLI entry; non-CLI hosts need an injected module loader.
const cli = createRequire(realpathSync(process.argv[1]));
const basicEntry = cli.resolve('@deepseek-ai/dsh-compaction-basic');
const runtime = createRequire(basicEntry);
const { default: BasicCompactionEngine } = await import(pathToFileURL(basicEntry).href);
const { toolPairingBalancedBefore } = await import(pathToFileURL(runtime.resolve('@deepseek-ai/dsh-compaction')).href);
const llmModule = await import(pathToFileURL(runtime.resolve('@deepseek-ai/dsh-llm')).href);
const { dshGoRecall } = llmModule;
const { SessionSeq } = await import(pathToFileURL(runtime.resolve('@deepseek-ai/dsh-session')).href);
if (Object.hasOwn(llmModule, 'dshGoRecall') && (dshGoRecall?.version !== 1 ||
    ['beforeFetch', 'denyAuxiliary', 'guardLlm', 'guardFetch'].some(name => typeof dshGoRecall[name] !== 'function'))) {
  throw new Error('Unsupported dsh-go recall extension; refusing to bypass its admission guards.');
}

const PROVIDER = 'custom-xingchi';
const LIMIT = 88;
const RETAIN = 22;
const SUMMARY_MAX_TOKENS = 65536;
const AFFINITY_HEADERS = ['x-session-affinity', 'x-session-id', 'x-opencode-session', 'x-opencode-session-id'];
const summaryScope = new AsyncLocalStorage();

function responseItemsInMessage(message) {
  if (message?.role !== 'assistant') return 0;
  let count = 0;
  for (const block of message.content ?? []) {
    if ((block.type === 'text' && block.text.length > 0) || block.type === 'reasoning' || block.type === 'tool-call') count++;
  }
  return count || 1;
}

export function responseItems(session) {
  let count = 0;
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(SessionSeq(seq));
    if (event?.type === 'assistant/message') count += responseItemsInMessage(event.data.message);
  }
  return count;
}

export function xingchiSessionId(session) {
  const scope = `${session.id}\0${session.surface.replaceGeneration}`;
  return `xingchi-${createHash('sha256').update(scope).digest('hex').slice(0, 40)}`;
}

function isTurnLimitFailure(failure) {
  if (failure?.code === 'session_turn_limit_exceeded') return true;
  if ((failure?.status !== 400 && failure?.code !== 'INVALID_REQUEST') || typeof failure.message !== 'string') return false;
  const start = failure.message.indexOf('{');
  const end = failure.message.lastIndexOf('}');
  if (start < 0 || end < start) return false;
  try { return JSON.parse(failure.message.slice(start, end + 1)).code === 'session_turn_limit_exceeded'; }
  catch { return false; }
}

export class XingchiContinuity extends BasicCompactionEngine {
  static Config = BasicCompactionEngine.Config.description('xingchi-continuity-live:20261212-a');
  static inject = BasicCompactionEngine.inject;
  scopeOwner = {};
  limitRetries = new WeakMap();
  lifetime = new AbortController();
  active = true;

  constructor(ctx, config = {}) {
    super(ctx, {
      ...config,
      auto: false,
      maxTokens: SUMMARY_MAX_TOKENS,
      modelPolicies: config.modelPolicies?.map(policy => ({ ...policy, maxTokens: SUMMARY_MAX_TOKENS }))
    });
    const previousFetch = globalThis.fetch;
    const scopeOwner = this.scopeOwner;
    const dispatcher = async (input, init) => {
      const scope = summaryScope.getStore();
      if (!scope || scope.owner !== scopeOwner) return previousFetch(input, init);
      try {
        if (!this.active) throw new Error('Xingchi continuity plugin was unloaded.');
        if (dshGoRecall !== undefined) {
          await dshGoRecall.beforeFetch(scope.originalNativeOptions);
          dshGoRecall.denyAuxiliary(ctx, scope.agent.session);
          dshGoRecall.guardLlm(ctx, scope.originalNativeOptions);
          dshGoRecall.guardFetch(scope.originalNativeOptions);
        }
        scope.signal.throwIfAborted();
        return previousFetch(input, { ...init, redirect: 'error' });
      } catch (error) {
        scope.error = error;
        throw error;
      }
    };
    this.fetchDispatcher = dispatcher;
    globalThis.fetch = dispatcher;
    ctx.effect(() => () => {
      this.active = false;
      this.lifetime.abort(new Error('Xingchi continuity plugin was unloaded.'));
      if (globalThis.fetch === dispatcher) globalThis.fetch = previousFetch;
    });
    ctx.on('agent/pre-step', async ({ agent, signal, modelSelection }, next) => {
      if (!signal.aborted && modelSelection.provider === PROVIDER && responseItems(agent.session) >= LIMIT) {
        try { await this.compactPrefix(agent, signal); }
        catch (error) {
          signal.throwIfAborted();
          ctx.logger.warn(`Xingchi continuity checkpoint failed: ${error instanceof Error ? error.message : String(error)}; continuing the turn`);
        }
      }
      return next();
    });
    ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
      const result = next();
      const scope = summaryScope.getStore();
      if (scope?.owner === this.scopeOwner && this.active && request.provider === PROVIDER && request.sessionId === scope.uuid) {
        for (const name of AFFINITY_HEADERS) result.set(name, scope.uuid);
      } else if (request.provider === PROVIDER && typeof request.sessionId === 'string') {
        const session = ctx.sessions.get(request.sessionId);
        if (session) {
          const identity = xingchiSessionId(session);
          for (const name of AFFINITY_HEADERS) result.set(name, identity);
        }
      }
      return result;
    });
    ctx.on('agent/request-error', async ({ agent, provider, turn, step, failure, signal }, next) => {
      if (provider !== PROVIDER || !isTurnLimitFailure(failure) || signal.aborted) return next();
      let tried = this.limitRetries.get(agent);
      if (!tried) this.limitRetries.set(agent, tried = new Set());
      const key = `${turn}:${step}`;
      if (tried.has(key)) return next();
      tried.add(key);
      const generation = agent.session.surface.replaceGeneration;
      try {
        await this.compactPrefix(agent, signal);
      } catch {
        signal.throwIfAborted();
        return next();
      }
      signal.throwIfAborted();
      return agent.session.surface.replaceGeneration > generation ? { kind: 'retry' } : next();
    }, { prepend: true });
  }

  compactRegion(start, end, agent, signal) {
    // ponytail: undocumented regionDependencies/meter ordering in 0.2.2-rc.1 and rc.4; move this guard if native commit ordering changes.
    const abort = AbortSignal.any([signal, this.lifetime.signal].filter(Boolean));
    abort.throwIfAborted();
    const dependencies = this.regionDependencies();
    const receiver = Object.create(this);
    receiver.regionDependencies = () => ({
      ...dependencies,
      meter: {
        measure: (...args) => {
          const result = dependencies.meter.measure(...args);
          abort.throwIfAborted();
          return result;
        },
        estimateMessage: (...args) => dependencies.meter.estimateMessage(...args)
      }
    });
    return BasicCompactionEngine.prototype.compactRegion.call(receiver, start, end, agent, abort);
  }

  compactNow(agent, signal, sourceCommandId) {
    const operationSignal = AbortSignal.any([signal, this.lifetime.signal]);
    operationSignal.throwIfAborted();
    return super.compactNow(agent, operationSignal, sourceCommandId);
  }

  async compactIfNeeded(agent, trigger, signal) {
    if (trigger === 'pressure' &&
        (agent.session.requestHeader()?.config.provider ?? agent.options.provider) === PROVIDER &&
        responseItems(agent.session) >= LIMIT) {
      return this.compactPrefix(agent, signal);
    }
    return super.compactIfNeeded(agent, trigger, signal);
  }

  async compactPrefix(agent, signal) {
    signal = AbortSignal.any([signal, this.lifetime.signal]);
    signal.throwIfAborted();
    const session = agent.session;
    const nodes = session.surface.nodes;
    if (nodes.length < 2) return null;
    const first = session.eventAt(SessionSeq(nodes[0]))?.type === 'system/message' ? 1 : 0;
    let keepFrom = nodes.length;
    let retained = 0;
    for (let index = nodes.length - 1; index >= first; index--) {
      retained += responseItemsInMessage(session.deriveEventMessage(session.eventAt(SessionSeq(nodes[index]))));
      keepFrom = index;
      if (retained >= RETAIN) break;
    }
    if (keepFrom <= first) return null;
    while (keepFrom > first && !toolPairingBalancedBefore(session, SessionSeq(nodes[keepFrom]))) keepFrom--;
    if (keepFrom <= first) return null;
    const result = await this.compactRegion(SessionSeq(nodes[first]), SessionSeq(nodes[keepFrom - 1]), agent, signal);
    if (await this.ctx.sessions.flush(session) !== true) throw new Error('Continuation checkpoint flush did not confirm durability.');
    signal.throwIfAborted();
    return result;
  }

  async summarize(input, agent, signal) {
    const combinedSignal = AbortSignal.any([signal, this.lifetime.signal].filter(Boolean));
    combinedSignal.throwIfAborted();
    const scope = { owner: this.scopeOwner, uuid: randomUUID(), signal: combinedSignal, agent };
    const receiver = Object.create(this);
    const nativeContext = Object.create(this.ctx);
    const runtimeLlm = this.ctx.llm;
    Object.defineProperty(receiver, 'ctx', { value: nativeContext });
    Object.defineProperty(nativeContext, 'llm', {
      value: {
        stream: options => {
          scope.originalNativeOptions = options;
          if (dshGoRecall !== undefined) {
            dshGoRecall.denyAuxiliary(nativeContext, agent.session);
            dshGoRecall.guardLlm(nativeContext, options);
          }
          const stream = runtimeLlm.stream({ ...options, sessionId: scope.uuid });
          return (async function* () {
            for await (const chunk of stream) {
              if (chunk.type === 'finish') scope.finish = chunk.reason.kind;
              yield chunk;
            }
          })();
        }
      }
    });
    try {
      const result = await summaryScope.run(scope, () => BasicCompactionEngine.prototype.summarize.call(receiver, input, agent, combinedSignal));
      if (scope.error) throw scope.error;
      combinedSignal.throwIfAborted();
      if (scope.finish !== 'stop') throw new Error('The continuation checkpoint has no complete stop finish.');
      if (result.rawOutput?.some(block => block.type === 'tool-call')) throw new Error('compaction summary cannot contain tool-call output');
      if (result.rawOutput?.some(block => block.type !== 'text' && block.type !== 'reasoning')) {
        const error = new Error('compaction summary cannot contain unsupported output');
        error.code = 'UNSUPPORTED_CONTENT';
        throw error;
      }
      return result;
    } catch (error) {
      throw scope.error ?? error;
    }
  }
}

export default XingchiContinuity;
