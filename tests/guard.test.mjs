import assert from 'node:assert/strict';
import test from 'node:test';
import { createAttestor, verifyAttestation } from '../src/attestations.mjs';
import { AppError } from '../src/errors.mjs';
import { createGateway } from '../src/gateway.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';
import { createPayPerUse, parseRateCard } from '../src/pay-per-use.mjs';
import { GUARD, GUARD_ID } from '../src/playbooks/guard.mjs';
import { PRE_TRADE } from '../src/playbooks/pre-trade.mjs';
import { TOKEN_SAFETY } from '../src/playbooks/token-safety.mjs';
import { setPolicy } from '../src/policies.mjs';
import { prepareTool } from '../src/registry.mjs';
import { associatedTokenAddress, PROGRAMS } from '../src/solana-programs.mjs';
import { ONCHAIN, OTHER_WALLET, SOL, TOKEN_PROGRAM, USDC, WALLET, chain, tokenAccountBytes } from './helpers/onchain-fakes.mjs';

const ACCESS = Object.fromEntries(['coingecko', 'solana', 'jupiter', 'raydium'].map((provider) => [provider, { name: provider, enabled: true, configured: true }]));
const TOKEN_ACCOUNT = associatedTokenAddress(WALLET, USDC);

function setup({ failAccounts = false, hold } = {}) {
  const store = new GatewayStore(':memory:');
  const key = store.createKey({ name: 'agent', monthlyLimit: 1_000 });
  store.creditBalance(key.id, { amountMicros: 1_000_000, reference: `seed:${key.id}` });
  const upstream = chain({
    accounts: {
      [OTHER_WALLET]: { owner: PROGRAMS.system, lamports: 5_000_000_000 },
      [TOKEN_ACCOUNT]: { owner: TOKEN_PROGRAM, data: tokenAccountBytes({ mint: USDC, owner: WALLET, amount: 5n }) },
    },
    prices: { [SOL]: 200 },
  });
  if (failAccounts) upstream.solana.getAccounts = async () => { throw new AppError('rpc down', { code: 'SOLANA_RPC_NETWORK_ERROR', status: 502 }); };
  if (hold) {
    const getAccounts = upstream.solana.getAccounts.bind(upstream.solana);
    upstream.solana.getAccounts = async (...args) => { await hold; return getAccounts(...args); };
  }
  const gateway = createGateway({ store, client: upstream, access: ACCESS });
  const attestor = createAttestor();
  const billing = createPayPerUse({ store, gateway, attestor, rateCard: parseRateCard(JSON.stringify({ version: 'test', tools: { [GUARD_ID]: 25_000 } })) });
  return { store, key, auth: `Bearer ${key.token}`, billing, attestor };
}

test('the guard validates its action, routes to the matching preflight, and keeps composed call caps honest', () => {
  assert.equal(prepareTool(GUARD_ID, { action: 'sign', transaction: ONCHAIN.stakePoolUpdateTransaction.base64 }).maxProviderCalls, 5);
  assert.throws(() => prepareTool(GUARD_ID, { action: 'sign', transaction: Buffer.alloc(300).toString('base64') }), { code: 'INVALID_TRANSACTION' });
  assert.throws(() => prepareTool(GUARD_ID, { action: 'buy' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => prepareTool(GUARD_ID, { action: 'transfer', recipient: WALLET, transaction: 'AAAA' }), { code: 'INVALID_ARGUMENT' });
  assert.equal(prepareTool(GUARD_ID, { action: 'transfer', recipient: WALLET }).maxProviderCalls, 4);
  assert.equal(prepareTool(GUARD_ID, { action: 'swap', inputMint: SOL, outputMint: USDC, amount: '1000' }).maxProviderCalls, 11);
  assert.ok(PRE_TRADE.maxProviderCalls >= TOKEN_SAFETY.maxProviderCalls + 4, 'Pre-trade covers the quote check plus Token Safety');
  assert.equal(GUARD.maxProviderCalls, PRE_TRADE.maxProviderCalls);
});

test('one guard call returns allow, deny, or a stricter workspace verdict with a signed receipt', async () => {
  const { store, key, auth, billing, attestor } = setup();
  const allowed = await billing.guard(auth, 'g-1', { action: 'transfer', recipient: OTHER_WALLET, amount: 1 });
  assert.equal(allowed.decision.verdict, 'allow');
  assert.equal(allowed.run.result.data.guard.delegate.id, 'pb.solana.transfer_preflight');
  assert.equal(allowed.run.billing.chargedMicros, 25_000);
  assert.deepEqual(verifyAttestation(allowed.run.attestation, attestor.publicKeys().keys, allowed.run.result), { valid: true, resultMatches: true });
  assert.deepEqual(allowed.run.result.decision, allowed.decision, 'the verdict is inside the signed result');

  const denied = await billing.guard(auth, 'g-2', { action: 'transfer', recipient: TOKEN_ACCOUNT, amount: 1 });
  assert.equal(denied.decision.verdict, 'deny');
  assert.equal(denied.decision.matched[0].ruleId, 'default-high-risk');

  setPolicy(store, key.id, { rules: [{ id: 'no-large-sends', action: 'block', playbooks: ['pb.solana.transfer_preflight'], when: { signal: 'value', severityAtLeast: 'info' } }] });
  const strict = await billing.guard(auth, 'g-3', { action: 'transfer', recipient: OTHER_WALLET, amount: 1 });
  assert.deepEqual([strict.decision.verdict, strict.decision.source, strict.decision.policyVersion], ['deny', 'default+workspace', 1]);
  assert.equal(strict.run.result.policy.matched[0].ruleId, 'no-large-sends');

  const replay = await billing.guard(auth, 'g-3', { action: 'transfer', recipient: OTHER_WALLET, amount: 1 });
  assert.deepEqual([replay.replayed, replay.run.id], [true, strict.run.id]);
  await assert.rejects(billing.guard(auth, 'g-3', { action: 'transfer', recipient: OTHER_WALLET, amount: 2 }), { code: 'IDEMPOTENCY_CONFLICT' });
  await assert.rejects(billing.guard(auth, 'g-4', { action: 'transfer', recipient: OTHER_WALLET, maxCostMicros: 1 }), { code: 'PRICE_LIMIT_EXCEEDED' });
  assert.equal(store.getBalance(key.id).availableMicros, 1_000_000 - 3 * 25_000, 'three charged decisions; the replay and the refused ones cost nothing');
});

test('a guard check that cannot run is never cleared and is not charged', async () => {
  const { auth, billing } = setup({ failAccounts: true });
  const { decision, run } = await billing.guard(auth, 'fail-1', { action: 'transfer', recipient: OTHER_WALLET });
  assert.equal(decision.verdict, 'review');
  assert.equal(run.status, 'failed');
  assert.equal(run.billing.chargedMicros, 0);
});

test('concurrent guard calls with one idempotency key share one run, and an unfinished one is not cleared', async () => {
  const { store, key, auth, billing } = setup();
  const input = { action: 'transfer', recipient: OTHER_WALLET, amount: 1 };
  const [first, second] = await Promise.all([billing.guard(auth, 'race-1', input), billing.guard(auth, 'race-1', input)]);
  assert.equal(first.run.id, second.run.id, 'the losing request replays the winning run instead of failing');
  assert.equal([first, second].filter(({ replayed }) => replayed).length, 1);
  assert.equal(store.getBalance(key.id).availableMicros, 1_000_000 - 25_000, 'charged once');

  // If the lookup misses a run that another request just started, the conflicting start falls back to a replay.
  const lookup = store.findPaidRunByIdempotencyKey.bind(store);
  let misses = 1;
  store.findPaidRunByIdempotencyKey = (...args) => (misses-- > 0 ? null : lookup(...args));
  const late = await billing.guard(auth, 'race-1', input);
  assert.deepEqual([late.replayed, late.run.id], [true, first.run.id]);
  store.findPaidRunByIdempotencyKey = lookup;
  await assert.rejects(billing.guard(auth, 'race-1', { ...input, amount: 2 }), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal(store.getBalance(key.id).availableMicros, 1_000_000 - 25_000, 'still charged once');

  // A replay that lands while the run is still in flight gets 202 and review, never allow.
  let release;
  const held = setup({ hold: new Promise((resolve) => { release = resolve; }) });
  const inFlight = held.billing.guard(held.auth, 'slow-1', input);
  await new Promise((resolve) => setImmediate(resolve));
  const early = await held.billing.guard(held.auth, 'slow-1', input);
  assert.deepEqual([early.httpStatus, early.replayed, early.run.status, early.decision.verdict], [202, true, 'running', 'review']);
  assert.match(early.decision.reasons[0], /still running/);
  release();
  const settled = await inFlight;
  assert.deepEqual([settled.httpStatus, settled.run.id, settled.decision.verdict], [200, early.run.id, 'allow']);
});
