import { randomUUID } from 'node:crypto';
import { canonicalJson, sha256Hex } from './canonical.mjs';
import { AppError, asErrorResponse } from './errors.mjs';
import { CATALOG_MODE, RETIRED_TOOL_IDS, getToolDefinition, isOffered, notOfferedError, prepareTool } from './registry.mjs';
import { persistRunAttestation } from './attestations.mjs';
import { evaluatePolicy, getPolicy, guardDecision } from './policies.mjs';
import { DEFAULT_GUARD_RULES, GUARD_ID } from './playbooks/guard.mjs';
import { recordSnapshot, latestObservation } from './run-history.mjs';
import { RECHECK_ID } from './playbooks/recheck.mjs';
import { requireScope, runScope } from './key-scopes.mjs';
import { SANDBOX_PRICING_VERSION } from './gateway-store.mjs';
import { LOW_BALANCE_MICROS } from './webhooks.mjs';
import { assertWorkspaceActive } from './workspace-controls.mjs';

const QUOTE_TTL_MS = 5 * 60_000;
const MAX_RECEIPT_BYTES = 1_000_000;
const ID_PATTERN = /^[a-f0-9-]{36}$/;
const IDEMPOTENCY_PATTERN = /^[\x21-\x7e]{1,128}$/;

function invalid(message) {
  return new AppError(message, { code: 'INVALID_ARGUMENT', status: 400 });
}

function hashInput(args) {
  return sha256Hex(canonicalJson(args));
}

function requireId(id, name) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw invalid(`${name} must be a TracePier ID.`);
}

function normalizeArguments(args = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid('arguments must be a JSON object.');
  return args;
}

function planFor({ definition, maxProviderCalls, requirements }, sandbox, access) {
  // Optional reads are included so that the credential actually used by the run determines what can be returned.
  const usesCoinGecko = !sandbox && (requirements.providers.includes('coingecko') || definition.sourceProviders?.includes('coingecko'));
  const workspace = usesCoinGecko && access.coingecko?.workspaceKey;
  return {
    toolVersion: definition.version, maxProviderCalls, requirements, ...(sandbox && { mode: 'test' }),
    ...(usesCoinGecko && { coinGeckoAccess: workspace ? 'workspace' : access.coingecko?.enabled ? 'managed' : 'disabled' }),
    ...(workspace && { providerKeys: { coingecko: 'workspace' }, workspaceKeyRevision: workspace.revision }),
  };
}

function publicPlan(plan) {
  const { coinGeckoAccess, workspaceKeyRevision, ...visible } = plan;
  return visible;
}

function matchesPlan(quote, plan, access) {
  if (!quote.plan) return !plan.workspaceKeyRevision;
  if (Object.hasOwn(quote.plan, 'coinGeckoAccess')) return canonicalJson(quote.plan) === canonicalJson(plan);
  // Older in-flight quotes have the public plan but no revision. Keep unchanged workspace plans valid.
  if (plan.workspaceKeyRevision && access.coingecko.workspaceKey.updatedAt > quote.createdAt) return false;
  return canonicalJson(quote.plan) === canonicalJson(publicPlan(plan));
}

function guardPrincipal(credential) {
  if (credential?.integrationKeyId) return `integration:${credential.integrationKeyId}`;
  if (!credential || credential.watchWorkspace) return 'scheduled';
  return credential.kind ? 'ledger' : 'dashboard';
}

const credentialFor = (store, authorization) => (authorization === undefined ? null : store.authenticateCredential(authorization));

function resultOutcome(result) {
  const status = result.status ?? result.data?.status;
  if (status === 'no_data' || status === 'empty') return { status: 'complete', httpStatus: 200, billable: false };
  if (status === 'failed') return { status: 'failed', httpStatus: 502, billable: false };
  if (status === 'partial') return { status: 'partial', httpStatus: 200, billable: true };
  return { status: 'complete', httpStatus: 200, billable: true };
}

export function parseRateCard(raw) {
  let config;
  try {
    config = JSON.parse(raw);
  } catch {
    throw new Error('TRACEPIER_RATE_CARD must contain JSON.');
  }
  if (typeof config?.version !== 'string' || !/^[\w.-]{1,64}$/.test(config.version)
      || !config.tools || typeof config.tools !== 'object' || Array.isArray(config.tools)) {
    throw new Error('The rate card requires a version and a tools object.');
  }
  const prices = new Map(Object.entries(config.tools));
  if (!prices.size) throw new Error('Configure at least one quoted tool on the rate card.');
  // Older rate cards still name retired tools. They load, and the retired entries are dropped.
  for (const toolId of RETIRED_TOOL_IDS) prices.delete(toolId);
  for (const [toolId, price] of prices) {
    if (!getToolDefinition(toolId) || !Number.isSafeInteger(price) || price < 0 || price > 1_000_000_000) {
      throw new Error('Rate card tool IDs must be registered and prices must be whole USD micros within the supported range.');
    }
  }
  return { version: config.version, prices };
}

// sandbox: { clientForRun() } serving recorded data for test keys. agentControls and emit come from
// agent-controls.mjs and webhooks.mjs; both are optional so the billing core runs alone in tests.
export function createPayPerUse({ store, gateway, rateCard, attestor = null, sandbox = null, agentControls = null, emit = () => {}, onError = () => {} }) {
  const accessFor = (keyId) => gateway.accessFor?.(keyId) ?? gateway.access;

  function validateRecheckPrice(input) {
    if (rateCard.prices.get(input.playbookId) !== 0) {
      throw invalid('Only free, priced research Playbooks can be repeated.');
    }
  }

  function requireAccess({ providers, mode }, definition, access) {
    if (definition.requiredCapability && !gateway.capabilities?.[definition.requiredCapability]) {
      throw new AppError('The service required by this tool is unavailable.', { code: 'TOOL_CAPABILITY_UNAVAILABLE', status: 503 });
    }
    const states = providers.map((provider) => access[provider]);
    const enabled = (state) => Boolean(state?.enabled);
    const ready = (state) => enabled(state) && state.configured;
    const satisfied = mode === 'any' ? states.some(ready) : states.every(ready);
    if (satisfied) return;
    const allowed = mode === 'any' ? states.some(enabled) : states.every(enabled);
    // TracePier does not resell CoinGecko data: when the operator's key is not licensed for it, a live run
    // that needs CoinGecko uses the workspace's own key.
    if (!allowed && gateway.providerKeys && providers.includes('coingecko') && !enabled(access.coingecko)) {
      throw new AppError('Add your CoinGecko API key in the dashboard to run this live.', {
        code: 'COINGECKO_KEY_REQUIRED', status: 409,
      });
    }
    if (providers.includes('coingecko') && access.coingecko?.workspaceKey && !access.coingecko.configured) {
      throw new AppError('Your CoinGecko key could not be read. Add it again in the dashboard.', { code: 'PROVIDER_KEY_UNUSABLE', status: 409 });
    }
    if (!allowed) throw new AppError('A required provider is disabled for managed use.', { code: 'MANAGED_PROVIDER_DISABLED', status: 403 });
    throw new AppError('A required provider is unavailable.', { code: 'MANAGED_PROVIDER_UNAVAILABLE', status: 503 });
  }

  function presentRun(keyId, run) {
    const { id, quoteId, toolId, status, httpStatus, createdAt, startedAt, finishedAt, priceMicros, maxCostMicros, maxProviderCalls, pricingVersion, chargedMicros, result } = run;
    const attempts = store.getRunAttempts(keyId, id);
    const quote = store.getQuote(keyId, quoteId);
    const plan = quote?.plan;
    const tool = getToolDefinition(toolId);
    const usedCoinGecko = attempts.some(({ provider }) => provider === 'coingecko');
    const ownKey = plan?.providerKeys?.coingecko === 'workspace';
    const storesCoinGeckoHistory = tool?.requiredCapability === 'poolWatch';
    const providerResultHeld = !ownKey && gateway.access.coingecko?.enabled === false && (usedCoinGecko || storesCoinGeckoHistory);
    return {
      id, quoteId, toolId, toolName: tool?.name ?? toolId, status, httpStatus, createdAt, startedAt, finishedAt,
      ...(pricingVersion === SANDBOX_PRICING_VERSION && { mode: 'test' }),
      ...(plan && { plan: publicPlan(plan) }),
      ...((run.resultOmitted || providerResultHeld) && { resultOmitted: true }),
      usage: { maxProviderCalls, attemptedProviderCalls: attempts.length, attempts },
      billing: { currency: 'USD', pricingVersion, priceMicros, maxCostMicros, chargedMicros },
      result: providerResultHeld ? null : result,
      ...(attestor && { attestation: receiptAttestation(keyId, run, quote) }),
    };
  }

  function receiptAttestation(keyId, run, quote) {
    if (run.status === 'running') return null;
    const row = store.db.prepare('SELECT attestation_json AS json FROM gateway_run_attestations WHERE key_id = ? AND run_id = ?').get(keyId, run.id);
    if (row) return JSON.parse(row.json);
    // Repair an older terminal run left unsigned by a prior release.
    return store.transaction(() => persistRunAttestation(store, attestor, keyId,
      run.result === undefined ? store.getPaidRun(keyId, run.id) : run, quote));
  }

  function persistReceipt(keyId, run, quote) {
    if (run.result) recordSnapshot(store, { keyId, runId: run.id, toolId: run.toolId, result: run.result, createdAt: run.finishedAt });
    if (attestor) persistRunAttestation(store, attestor, keyId, run, quote);
  }

  function emitSettlement(keyId, run) {
    try {
      const sandboxRun = run.pricingVersion === SANDBOX_PRICING_VERSION;
      emit(keyId, 'run.settled', {
        runId: run.id, toolId: run.toolId, status: run.status, httpStatus: run.httpStatus, chargedMicros: run.chargedMicros,
        mode: sandboxRun ? 'test' : 'live', riskLevel: run.result?.data?.riskLevel ?? null, verdict: run.result?.decision?.verdict ?? null,
      });
      if (!sandboxRun && run.chargedMicros > 0) {
        const { availableMicros } = store.getBalance(keyId);
        if (availableMicros < LOW_BALANCE_MICROS && availableMicros + run.chargedMicros >= LOW_BALANCE_MICROS) {
          emit(keyId, 'balance.low', { availableMicros, thresholdMicros: LOW_BALANCE_MICROS, runId: run.id });
        }
      }
    } catch (error) {
      onError(error);
    }
  }

  function quoteFor(keyId, { toolId, arguments: args, maxCostMicros: requestedCap } = {}, authorization, credential = credentialFor(store, authorization)) {
    if (typeof toolId !== 'string') throw invalid('toolId is required.');
    const offered = getToolDefinition(toolId);
    if (offered && !isOffered(offered)) throw notOfferedError(offered);
    if (credential) requireScope(credential, runScope(offered, GUARD_ID));
    const sandboxed = credential?.mode === 'test';
    const input = normalizeArguments(args);
    // V1 returns the Playbook's answer (compact format), not the provider data behind it.
    if (CATALOG_MODE === 'playbooks' && input?.format === 'full') {
      throw invalid('TracePier returns the compact Playbook answer. Omit format or set it to compact.');
    }
    const prepared = prepareTool(toolId, input);
    if (toolId === RECHECK_ID) {
      if (credential) requireScope(credential, 'runs:read');
      validateRecheckPrice(input);
    }
    const { definition, maxProviderCalls, requirements } = prepared;
    const livePrice = rateCard.prices.get(toolId);
    if (livePrice === undefined) throw new AppError('This tool has no managed price.', { code: 'TOOL_NOT_PRICED', status: 404 });
    const priceMicros = sandboxed ? 0 : livePrice;
    const access = sandboxed ? null : accessFor(keyId);
    if (sandboxed) requireSandbox(definition);
    else requireAccess(requirements, definition, access);
    if (requestedCap !== undefined && (!Number.isSafeInteger(requestedCap) || requestedCap < 0)) {
      throw invalid('maxCostMicros must be a non-negative integer.');
    }
    if (requestedCap !== undefined && requestedCap < priceMicros) {
      throw new AppError('The tool price exceeds the requested limit.', { code: 'PRICE_LIMIT_EXCEEDED', status: 409, details: { maxCostMicros: priceMicros } });
    }
    const id = randomUUID();
    const expiresAt = new Date(Date.now() + QUOTE_TTL_MS).toISOString();
    const plan = planFor(prepared, sandboxed, access);
    const pricingVersion = sandboxed ? SANDBOX_PRICING_VERSION : rateCard.version;
    store.createQuote({ id, keyId, inputHash: hashInput(input), toolId, maxProviderCalls, maxCostMicros: priceMicros, priceMicros, pricingVersion, expiresAt, plan, authorization });
    return { id, toolId, toolVersion: definition.version, currency: 'USD', maxCostMicros: priceMicros, maxProviderCalls, pricingVersion, expiresAt, plan: publicPlan(plan), ...(sandboxed && { mode: 'test' }) };
  }

  function requireSandbox(definition) {
    if (!sandbox) throw new AppError('Test keys are not available on this gateway.', { code: 'SANDBOX_UNAVAILABLE', status: 503 });
    if (definition.requiredCapability) {
      throw new AppError('This tool keeps history and cannot run on test data. Use a live key.', { code: 'SANDBOX_UNSUPPORTED', status: 409 });
    }
  }

  async function runFor(keyId, idempotencyKey, { quoteId, arguments: args } = {}, authorization, credential = credentialFor(store, authorization)) {
    requireId(quoteId, 'quoteId');
    if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_PATTERN.test(idempotencyKey)) {
      throw invalid('A 1–128 character Idempotency-Key header is required.');
    }
    const input = normalizeArguments(args);
    const quote = store.getQuote(keyId, quoteId);
    if (!quote) throw new AppError('Quote not found.', { code: 'QUOTE_NOT_FOUND', status: 404 });
    const quoted = getToolDefinition(quote.toolId);
    if (quoted && !isOffered(quoted)) throw notOfferedError(quoted);
    const sandboxed = quote.pricingVersion === SANDBOX_PRICING_VERSION;
    if (sandboxed && !sandbox) {
      throw new AppError('Create a new quote with a live TracePier API key.', { code: 'TEST_KEYS_DISABLED', status: 409 });
    }
    const isGuard = quote.toolId === GUARD_ID;
    if (quote.toolId === RECHECK_ID && credential) requireScope(credential, 'runs:read');
    if (credential) {
      requireScope(credential, runScope(quoted, GUARD_ID));
      if (credential.mode === 'test' && !sandboxed) {
        throw new AppError('A test key cannot run a live quote.', { code: 'TEST_KEY_LIVE_QUOTE', status: 403 });
      }
    }
    if (isGuard && sandboxed && credential?.mode !== 'test') {
      throw new AppError('A live Guard check needs a live quote.', { code: 'GUARD_MODE_MISMATCH', status: 409 });
    }
    const inputHash = hashInput(input);
    const { run: reservation, replayed } = store.beginPaidRun({
      keyId, quoteId, inputHash, idempotencyKey, authorization,
      guardPrincipal: isGuard ? guardPrincipal(credential) : null,
      beforeReserve(currentQuote) {
        // A settled retry still returns its original receipt if pricing has since changed.
        if (currentQuote.toolId === RECHECK_ID) validateRecheckPrice(input);
        if (authorization === undefined) {
          assertWorkspaceActive(store, keyId);
          if (credential?.integrationKeyId) {
            const active = store.getScheduledCredential(keyId, credential.integrationKeyId);
            if (!active) throw new AppError('The watch’s API key is inactive.', { code: 'INVALID_GATEWAY_KEY', status: 401 });
            requireScope(active, runScope(quoted, GUARD_ID));
            if (quote.toolId === RECHECK_ID) requireScope(active, 'runs:read');
          }
        }
        if (CATALOG_MODE !== 'playbooks' || rateCard.prices.get(currentQuote.toolId) !== 0) return;
        if (currentQuote.maxCostMicros > 0 || input.format === 'full') {
          throw new AppError('Create a new quote for the free Playbook answer.', { code: 'QUOTE_PLAN_CHANGED', status: 409 });
        }
      },
    });
    if (replayed) {
      return { httpStatus: reservation.httpStatus ?? 202, replayed, run: presentRun(keyId, reservation) };
    }

    let result;
    let outcome;
    let prepareResult;
    try {
      const prepared = prepareTool(quote.toolId, input);
      const access = sandboxed ? null : accessFor(keyId);
      if (!matchesPlan(quote, planFor(prepared, sandboxed, access), access)) {
        throw new AppError('The tool plan changed. Create a new quote.', { code: 'QUOTE_PLAN_CHANGED', status: 409 });
      }
      const { definition, requirements, run } = prepared;
      if (sandboxed) requireSandbox(definition);
      else requireAccess(requirements, definition, access);
      const client = sandboxed ? sandbox.clientForRun(keyId, reservation.id) : gateway.clientForRun(keyId, reservation.id, access);
      result = await run(quote.toolId === RECHECK_ID
        ? { ...client, previousObservation: subject => latestObservation(store, keyId, sandboxed, subject) }
        : client);
      if (sandboxed && result && typeof result === 'object') result = { ...result, sandbox: true };
      outcome = resultOutcome(result);
      if (definition.kind === 'playbook') {
        const toolIds = [quote.toolId, result?.data?.guard?.delegate?.id].filter(Boolean);
        if (quote.toolId === RECHECK_ID) toolIds.push(result.data.subject.playbookId);
        const policy = evaluatePolicy(getPolicy(store, keyId), toolIds, result);
        if (policy) result = { ...result, policy };
        if (isGuard) {
          const decision = guardDecision(result, { defaultRules: DEFAULT_GUARD_RULES, workspace: policy });
          if (agentControls) {
            prepareResult = (checked) => ({ ...checked, decision: agentControls.applyToGuard({
              keyId, credential, runId: reservation.id, inputHash: quote.inputHash, result: checked, decision,
              mode: sandboxed ? 'test' : 'live', inTransaction: true,
            }) });
          } else {
            result = { ...result, decision };
          }
        }
      }
      if (Buffer.byteLength(JSON.stringify(result)) > MAX_RECEIPT_BYTES) {
        throw new AppError('The result exceeded the receipt size limit.', { code: 'RESULT_TOO_LARGE', status: 502 });
      }
    } catch (error) {
      if (!(error instanceof AppError)) onError(error);
      const failure = asErrorResponse(error);
      result = failure.body;
      outcome = { status: 'failed', httpStatus: failure.status, billable: false };
      prepareResult = undefined;
    }

    let didSettle = false;
    const settled = store.finishPaidRun({
      keyId, runId: reservation.id, status: outcome.status, httpStatus: outcome.httpStatus, result, prepareResult,
      chargedMicros: outcome.billable ? reservation.priceMicros : 0,
      persistReceipt: (run) => {
        persistReceipt(keyId, run, quote);
        didSettle = true;
      },
    });
    if (didSettle) emitSettlement(keyId, settled);
    return { httpStatus: settled.httpStatus, replayed: false, run: presentRun(keyId, settled) };
  }

  // Quote and run in one step. A retry with the same idempotency key returns the first run.
  async function quoteAndRun(keyId, idempotencyKey, { toolId, arguments: args, maxCostMicros }, authorization, credential = credentialFor(store, authorization)) {
    if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_PATTERN.test(idempotencyKey)) {
      throw invalid('A 1–128 character Idempotency-Key header is required.');
    }
    const input = normalizeArguments(args);
    const existing = store.findPaidRunByIdempotencyKey(keyId, idempotencyKey);
    if (existing) {
      if (existing.toolId !== toolId || existing.inputHash !== hashInput(input)) {
        throw new AppError('The idempotency key belongs to a different tool or input.', { code: 'IDEMPOTENCY_CONFLICT', status: 409 });
      }
      return runFor(keyId, idempotencyKey, { quoteId: existing.quoteId, arguments: input }, authorization, credential);
    }
    const quote = quoteFor(keyId, { toolId, arguments: input, maxCostMicros }, authorization, credential);
    try {
      return await runFor(keyId, idempotencyKey, { quoteId: quote.id, arguments: input }, authorization, credential);
    } catch (error) {
      // A concurrent retry with the same key won the race: replay its run. The unused quote expires on its own.
      if (error?.code !== 'IDEMPOTENCY_CONFLICT') throw error;
      const raced = store.findPaidRunByIdempotencyKey(keyId, idempotencyKey);
      if (!raced || raced.toolId !== toolId || raced.inputHash !== hashInput(input)) throw error;
      return runFor(keyId, idempotencyKey, { quoteId: raced.quoteId, arguments: input }, authorization, credential);
    }
  }

  return {
    pricing(toolId) {
      const price = rateCard.prices.get(toolId);
      return price === undefined ? null : { model: 'fixed_per_run', currency: 'USD', maxCostMicros: price, version: rateCard.version };
    },

    balance(authorization) {
      return store.getBalance(store.authorize(authorization, 'runs:read').id);
    },

    quote(authorization, input = {}) {
      const credential = store.authenticateCredential(authorization);
      return quoteFor(credential.id, input, authorization, credential);
    },

    run(authorization, idempotencyKey, input = {}) {
      const credential = store.authenticateCredential(authorization);
      return runFor(credential.id, idempotencyKey, input, authorization, credential);
    },

    // A Playbook in one call: quote, then run at the quoted price. A retry with the same idempotency key returns the
    // first run. Without a key each call is a new run. Agent Guard keeps its own route because it returns a decision.
    runPlaybook(authorization, idempotencyKey, { toolId, arguments: args, maxCostMicros, expectedMode } = {}) {
      const credential = store.authenticateCredential(authorization);
      // A host may reopen a saved widget with a different key. Never switch its data mode.
      if (expectedMode !== undefined && expectedMode !== (credential.mode ?? 'live')) {
        throw new AppError('This Playbook needs a key in the same mode as the original run.', { code: 'MODE_MISMATCH', status: 409 });
      }
      const definition = getToolDefinition(toolId);
      if (!definition) throw new AppError('Playbook not found. Call list_playbooks for the IDs.', { code: 'UNKNOWN_TOOL', status: 404 });
      if (definition.kind !== 'playbook') {
        throw new AppError(`${toolId} is not a Playbook. Call list_playbooks for the IDs.`, { code: 'NOT_A_PLAYBOOK', status: 400, details: { toolId, ...(definition.answeredBy && { use: definition.answeredBy }) } });
      }
      if (definition.id === GUARD_ID) {
        throw new AppError('Ask Agent Guard with guard_action (POST /v1/guard). It returns allow, review, or deny.', { code: 'USE_GUARD_ACTION', status: 400 });
      }
      return quoteAndRun(credential.id, idempotencyKey ?? `playbook-${randomUUID()}`, { toolId, arguments: args, maxCostMicros }, authorization, credential);
    },

    // The calling agent key's allowance for today, or null for other credentials.
    allowance(authorization) {
      const credential = store.authorize(authorization, 'runs:read');
      return { kind: credential.kind ?? 'session', mode: credential.mode ?? 'live', allowance: agentControls?.allowance(credential) ?? null };
    },

    // Scheduled runs carry the currently active credential when the watch is bound to one.
    runAsKey(keyId, { toolId, arguments: args, idempotencyKey, maxCostMicros }, credential = null) {
      return quoteAndRun(keyId, idempotencyKey, { toolId, arguments: args, maxCostMicros }, undefined, credential);
    },

    // Agent Guard in one call: quote, run, and return the verdict with the receipt.
    async guard(authorization, idempotencyKey, input = {}) {
      const credential = store.authorize(authorization, 'guard:run');
      const { id } = credential;
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Send the action as a JSON object.');
      const { maxCostMicros, ...args } = input;
      const outcome = await quoteAndRun(id, idempotencyKey, { toolId: GUARD_ID, arguments: args, maxCostMicros }, authorization, credential);
      const { run } = outcome;
      const running = run.status === 'running';
      const decision = run.result?.decision ?? {
        verdict: 'review',
        reasons: [running
          ? 'The check is still running, so the action is not cleared yet. Retry with the same Idempotency-Key for the result.'
          : `The check failed${run.result?.error?.code ? ` (${run.result.error.code})` : ''}, so the action was not cleared.`],
        matched: [], source: 'default', policyVersion: null,
      };
      // The approval's current state is not part of the signed result: a retry with the same Idempotency-Key
      // shows whether a person has approved or denied the request since.
      const approval = decision.approval && agentControls ? agentControls.approvalForRun(id, run.id) : null;
      return { httpStatus: running ? 202 : 200, replayed: outcome.replayed, decision, run, ...(approval && { approval }) };
    },

    getRunForKey(keyId, id) {
      requireId(id, 'runId');
      const run = store.getPaidRun(keyId, id);
      if (!run) throw new AppError('Run not found.', { code: 'RUN_NOT_FOUND', status: 404 });
      return presentRun(keyId, run);
    },

    getRun(authorization, id) {
      const keyId = store.authorize(authorization, 'runs:read').id;
      requireId(id, 'runId');
      const run = store.getPaidRun(keyId, id);
      if (!run) throw new AppError('Run not found.', { code: 'RUN_NOT_FOUND', status: 404 });
      return presentRun(keyId, run);
    },

    listRuns(authorization, limit = 20) {
      const keyId = store.authorize(authorization, 'runs:read').id;
      return store.listPaidRuns(keyId, limit).map((run) => {
        const { result, usage, ...summary } = presentRun(keyId, run);
        return { ...summary, usage: { maxProviderCalls: usage.maxProviderCalls, attemptedProviderCalls: usage.attemptedProviderCalls } };
      });
    },
  };
}
