// TracePier Agent Guard client. No dependencies; works in Node.js 18+, Bun, Deno, and browsers.
export const DEFAULT_BASE_URL = 'https://tracepier.fun';
export const GUARD_ID = 'pb.solana.guard';
export const DEFAULT_GUARD_MAX_COST_MICROS = 25_000;
const MAX_DECISION_AGE_MS = 30_000;
const CLOCK_SKEW_MS = 5_000;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export class TracePierError extends Error {
  constructor(message, { status, code, details } = {}) {
    super(message);
    this.name = 'TracePierError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// Thrown by guardWallet when the guard does not clear a transaction.
export class TracePierGuardError extends Error {
  constructor(decision, run) {
    super(`TracePier Agent Guard returned ${decision.verdict}: ${decision.reasons.join(' ')}`);
    this.name = 'TracePierGuardError';
    this.verdict = decision.verdict;
    this.decision = decision;
    this.run = run;
  }
}

function toBase64(bytes) {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}

// Accepts a base64 string, raw bytes, or a @solana/web3.js Transaction or VersionedTransaction (signed or not).
export function serializeTransaction(transaction) {
  if (typeof transaction === 'string') return transaction;
  if (transaction instanceof Uint8Array) return toBase64(transaction);
  if (transaction && typeof transaction.serialize === 'function') {
    const versioned = 'version' in transaction;
    return toBase64(versioned ? transaction.serialize() : transaction.serialize({ requireAllSignatures: false, verifySignatures: false }));
  }
  throw new TypeError('Pass a base64 string, bytes, or a Solana Transaction or VersionedTransaction.');
}

async function sha256Hex(text) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function randomKey(prefix) {
  return `${prefix}-${globalThis.crypto.randomUUID()}`;
}

// Drops empty fields and coerces amounts: transfer takes token units as a number, swap takes raw units as a string.
export function normalizeGuardInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Pass the guard input as an object.');
  const clean = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined && value !== null && value !== ''));
  if (clean.action === 'sign' && clean.transaction !== undefined) clean.transaction = serializeTransaction(clean.transaction);
  if (clean.action === 'transfer' && clean.amount !== undefined) clean.amount = Number(clean.amount);
  if (clean.action === 'swap' && clean.amount !== undefined) clean.amount = String(clean.amount);
  if (clean.slippageBps !== undefined) clean.slippageBps = Number(clean.slippageBps);
  return clean;
}

export class TracePierClient {
  constructor({ apiKey, baseUrl = DEFAULT_BASE_URL, allowInsecureLoopback = false, fetch: fetchImpl = globalThis.fetch, maxGuardCostMicros = DEFAULT_GUARD_MAX_COST_MICROS, timeoutMs = 30_000, pollIntervalMs = 1_000 } = {}) {
    if (typeof apiKey !== 'string' || !apiKey.trim()) throw new TypeError('A TracePier API key is required.');
    if (typeof fetchImpl !== 'function') throw new TypeError('fetch is not available. Pass one in.');
    const gateway = new URL(baseUrl);
    const local = allowInsecureLoopback === true && gateway.protocol === 'http:' && LOOPBACK_HOSTS.has(gateway.hostname);
    if ((gateway.protocol !== 'https:' && !local) || gateway.username || gateway.password || gateway.search || gateway.hash) {
      throw new TypeError('Use a trusted HTTPS TracePier gateway or explicitly allow HTTP for loopback development.');
    }
    this.apiKey = apiKey.trim();
    this.baseUrl = gateway.href.replace(/\/+$/, '');
    this.fetch = fetchImpl;
    this.maxGuardCostMicros = maxGuardCostMicros;
    this.timeoutMs = timeoutMs;
    this.pollIntervalMs = pollIntervalMs;
  }

  async request(path, { method = 'GET', body, idempotencyKey } = {}) {
    if (typeof path !== 'string' || !path.startsWith('/')) throw new TypeError('Use a gateway-relative request path.');
    const response = await this.fetch(`${this.baseUrl}${path}`, {
      method,
      redirect: 'error',
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        accept: 'application/json',
        ...(body !== undefined && { 'content-type': 'application/json' }),
        ...(idempotencyKey && { 'idempotency-key': idempotencyKey }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const output = await response.json().catch(() => null);
    if (!response.ok) {
      throw new TracePierError(output?.error?.message ?? `TracePier returned HTTP ${response.status}.`, { status: response.status, code: output?.error?.code, details: output?.error?.details });
    }
    return output;
  }

  // Agent Guard: { action: 'sign', transaction } | { action: 'transfer', recipient, tokenAddress?, amount?, sender? }
  // | { action: 'swap', inputMint, outputMint, amount, slippageBps? }. Returns { decision, run, replayed }.
  // One key per check. Polls and explicit retries of that check can share the key.
  async guard(input, { idempotencyKey, maxCostMicros = this.maxGuardCostMicros } = {}) {
    const body = normalizeGuardInput(input);
    const key = idempotencyKey ?? randomKey('guard');
    const deadline = Date.now() + this.timeoutMs;
    for (;;) {
      const output = await this.request('/v1/guard', { method: 'POST', body: { ...body, maxCostMicros }, idempotencyKey: key });
      if (output?.run?.status !== 'running' || Date.now() + this.pollIntervalMs > deadline) return output;
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
    }
  }

  guardTransaction(transaction, options) {
    return this.guard({ action: 'sign', transaction }, options);
  }

  guardTransfer({ recipient, tokenAddress, amount, sender }, options) {
    return this.guard({ action: 'transfer', recipient, tokenAddress, amount, sender }, options);
  }

  guardSwap({ inputMint, outputMint, amount, slippageBps }, options) {
    return this.guard({ action: 'swap', inputMint, outputMint, amount, slippageBps }, options);
  }

  // Any priced tool or Playbook: quote, then run with the quoted arguments. Returns the run receipt.
  async run(toolId, args = {}, { idempotencyKey = randomKey('run'), maxCostMicros } = {}) {
    const { quote } = await this.request('/v1/quotes', { method: 'POST', body: { toolId, arguments: args, ...(maxCostMicros !== undefined && { maxCostMicros }) } });
    const { run } = await this.request('/v1/runs', { method: 'POST', body: { quoteId: quote.id, arguments: args }, idempotencyKey });
    return run;
  }

  getRun(runId) {
    return this.request(`/v1/runs/${encodeURIComponent(runId)}`).then(({ run }) => run);
  }

  diff(runId) {
    return this.request(`/v1/runs/${encodeURIComponent(runId)}/diff`).then(({ diff }) => diff);
  }

  // Checks a receipt's Ed25519 attestation with TracePier. Pass the result to confirm it is the signed one.
  verifyReceipt(attestation, result) {
    return this.request('/v1/attestations/verify', { method: 'POST', body: { attestation, ...(result !== undefined && { result }) } });
  }
}

function unverifiedClearance(run, reason) {
  return new TracePierGuardError({ verdict: 'review', reasons: [reason], matched: [], source: 'default', policyVersion: null }, run);
}

// Wraps a Solana wallet (signTransaction, signAllTransactions, sendTransaction, signAndSendTransaction) so every
// transaction passes Agent Guard first. Deny always throws. Review throws unless onReview is 'allow' or a function
// that resolves true. Everything else on the wallet is passed through.
export function guardWallet(wallet, { client, onReview = 'block', onDecision } = {}) {
  if (!wallet || typeof wallet.signTransaction !== 'function') throw new TypeError('guardWallet needs a wallet with signTransaction.');
  if (!(client instanceof TracePierClient)) throw new TypeError('guardWallet needs a TracePierClient.');
  const check = async (transaction) => {
    const checkedBytes = serializeTransaction(transaction);
    const requestedAt = Date.now();
    const { decision, run } = await client.guardTransaction(checkedBytes);
    const verdict = decision?.verdict;
    const reviewCanProceed = onReview === 'allow' || typeof onReview === 'function';
    if (verdict === 'deny' || (verdict === 'review' && !reviewCanProceed)) {
      await onDecision?.(decision, run);
      throw new TracePierGuardError(decision, run);
    }
    const proof = run?.attestation?.payload;
    const attestedDecision = run?.result?.decision;
    const finishedAt = Date.parse(proof?.finishedAt);
    const pricingVersion = run?.billing?.pricingVersion;
    const inputHash = await sha256Hex(JSON.stringify({ action: 'sign', transaction: checkedBytes }));
    const fresh = () => Number.isFinite(finishedAt) && finishedAt >= requestedAt - CLOCK_SKEW_MS &&
      finishedAt <= Date.now() + CLOCK_SKEW_MS && Date.now() - finishedAt <= MAX_DECISION_AGE_MS;
    if (!['allow', 'review'].includes(verdict) || !['complete', 'partial'].includes(run?.status) ||
        (run.mode !== undefined && run.mode !== 'live') || run.result?.sandbox || !pricingVersion || pricingVersion === 'sandbox' ||
        run.toolId !== GUARD_ID || proof?.toolId !== GUARD_ID || proof.runId !== run.id || proof.quoteId !== run.quoteId ||
        proof.status !== run.status || proof.pricingVersion !== pricingVersion || proof.inputHash !== inputHash ||
        run.result?.data?.guard?.action !== 'sign' || attestedDecision?.verdict !== verdict || !fresh()) {
      throw unverifiedClearance(run, 'A fresh live Guard receipt for this transaction is required.');
    }
    const verified = await client.verifyReceipt(run.attestation, run.result);
    if (verified?.valid !== true || verified.resultMatches !== true) {
      throw unverifiedClearance(run, 'The Guard receipt or result could not be verified.');
    }
    await onDecision?.(attestedDecision, run);
    if (verdict === 'review' && onReview !== 'allow' && !await onReview(attestedDecision, run)) {
      throw new TracePierGuardError(attestedDecision, run);
    }
    return () => {
      if (!fresh() || serializeTransaction(transaction) !== checkedBytes) {
        throw unverifiedClearance(run, 'The Guard decision expired or the transaction changed during review. Check it again.');
      }
    };
  };
  const guarded = {
    async signTransaction(transaction) {
      const ensureUnchanged = await check(transaction);
      ensureUnchanged();
      return wallet.signTransaction(transaction);
    },
    async signAllTransactions(transactions) {
      const batch = [...transactions];
      const checks = [];
      for (const transaction of batch) checks.push(await check(transaction));
      for (const ensureUnchanged of checks) ensureUnchanged();
      return wallet.signAllTransactions(batch);
    },
    ...(typeof wallet.sendTransaction === 'function' && {
      async sendTransaction(transaction, ...rest) {
        const ensureUnchanged = await check(transaction);
        ensureUnchanged();
        return wallet.sendTransaction(transaction, ...rest);
      },
    }),
    ...(typeof wallet.signAndSendTransaction === 'function' && {
      async signAndSendTransaction(transaction, ...rest) {
        const ensureUnchanged = await check(transaction);
        ensureUnchanged();
        return wallet.signAndSendTransaction(transaction, ...rest);
      },
    }),
  };
  return new Proxy(wallet, {
    get(target, property) {
      if (Object.hasOwn(guarded, property)) return guarded[property];
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
