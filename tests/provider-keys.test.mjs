import './helpers/skills-catalog.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAttestor, verifyAttestation } from '../src/attestations.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';
import { createGateway } from '../src/gateway.mjs';
import { createPayPerUse, parseRateCard } from '../src/pay-per-use.mjs';
import { createProviderKeys, loadOrCreateSecret } from '../src/provider-keys.mjs';
import { listAudit } from '../src/workspace-controls.mjs';

const mint = 'So11111111111111111111111111111111111111112';
const PRO_KEY = 'CG-workspace-pro-key-1234';
const DEMO_KEY = 'CG-workspace-demo-key-5678';

// CoinGecko as seen by key checks and runs: paid keys answer /key on the pro host, Demo keys answer /ping
// on the public host, and every other key is rejected. Records which key and host each request used.
function coinGeckoFixture() {
  const requests = [];
  const fetchImpl = async (url, options) => {
    const target = new URL(url);
    const headers = new Headers(options.headers);
    const pro = headers.get('x-cg-pro-api-key');
    const demo = headers.get('x-cg-demo-api-key');
    requests.push({ host: target.hostname, path: target.pathname.replace(/^\/api\/v3/, ''), key: pro ?? demo });
    if (target.hostname === 'pro-api.coingecko.com') {
      if (pro !== PRO_KEY) return Response.json({ status: { error_code: pro === DEMO_KEY ? 10011 : 10002 } }, { status: pro === DEMO_KEY ? 400 : 401 });
      if (target.pathname.endsWith('/key')) return Response.json({ plan: 'Analyst', monthly_call_credit: 500_000 });
      return Response.json({ data: { attributes: { token_prices: { [mint]: '150.25' } } } });
    }
    if (demo !== DEMO_KEY) return Response.json({ status: { error_code: demo === PRO_KEY ? 10010 : 10002 } }, { status: demo === PRO_KEY ? 400 : 401 });
    if (target.pathname.endsWith('/ping')) return Response.json({ gecko_says: '(V3) To the Moon!' });
    return Response.json({ data: { attributes: { token_prices: { [mint]: '150.25' } } } });
  };
  return { requests, fetchImpl };
}

function setup(t, { secret = randomBytes(32), store = new GatewayStore(':memory:') } = {}) {
  const fixture = coinGeckoFixture();
  const providerKeys = createProviderKeys({ store, secret, fetchImpl: fixture.fetchImpl });
  t.after(() => store.close?.());
  const key = store.createKey({ name: 'Workspace', monthlyLimit: 100 });
  return { store, providerKeys, key, ...fixture };
}

test('workspace CoinGecko keys are verified, encrypted, masked, audited, and never returned', async (t) => {
  const { store, providerKeys, key, requests } = setup(t);
  assert.deepEqual(providerKeys.list(key.id), []);
  assert.equal(providerKeys.has(key.id, 'coingecko'), false);
  assert.equal(providerKeys.coinGeckoClient(key.id), null);

  await assert.rejects(providerKeys.set(key.id, 'coingecko', 'short'), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(providerKeys.set(key.id, 'coingecko', 'CG-has spaces and more'), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(providerKeys.set(key.id, 'jupiter', PRO_KEY), { code: 'UNKNOWN_PROVIDER' });
  assert.equal(requests.length, 0, 'invalid input never reaches CoinGecko');
  await assert.rejects(providerKeys.set(key.id, 'coingecko', 'CG-not-a-real-key-0000'), { code: 'PROVIDER_KEY_REJECTED', status: 400 });
  assert.deepEqual(providerKeys.list(key.id), [], 'a rejected key is not stored');

  const saved = await providerKeys.set(key.id, 'coingecko', ` ${PRO_KEY} `);
  assert.deepEqual({ ...saved, createdAt: undefined, updatedAt: undefined }, {
    provider: 'coingecko', name: 'CoinGecko', plan: 'pro', planName: 'Analyst', maskedKey: 'CG-…1234',
    createdAt: undefined, updatedAt: undefined, usable: true,
  });
  assert.deepEqual(providerKeys.list(key.id), [saved]);
  assert.equal(providerKeys.has(key.id, 'coingecko'), true);
  const stored = JSON.stringify(store.db.prepare('SELECT * FROM gateway_provider_keys').all(), (_, value) => (value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : value));
  assert.ok(!stored.includes(PRO_KEY), 'the key is encrypted at rest');

  const demo = await providerKeys.set(key.id, 'coingecko', DEMO_KEY);
  assert.equal(demo.plan, 'demo');
  assert.equal(demo.planName, 'Demo');
  assert.deepEqual(requests.slice(-2).map(({ host, path }) => [host, path]), [['pro-api.coingecko.com', '/key'], ['api.coingecko.com', '/ping']]);
  const demoClient = providerKeys.coinGeckoClient(key.id);
  assert.equal(demoClient.baseUrl, 'https://api.coingecko.com/api/v3');
  assert.equal(demoClient.keyHeader, 'x-cg-demo-api-key');
  assert.equal(providerKeys.coinGeckoClient(key.id), demoClient, 'the client is cached until the key changes');

  const audit = listAudit(store, key.id);
  assert.deepEqual(audit.map(({ action, target }) => [action, target]), [['provider_key.replaced', 'coingecko'], ['provider_key.added', 'coingecko']]);
  assert.ok(!JSON.stringify(audit).includes(PRO_KEY) && !JSON.stringify(audit).includes(DEMO_KEY));

  const other = store.createKey({ name: 'Other workspace', monthlyLimit: 100 });
  assert.equal(providerKeys.has(other.id, 'coingecko'), false, 'keys belong to one workspace');
  assert.deepEqual(providerKeys.remove(key.id, 'coingecko'), { removed: true });
  assert.deepEqual(providerKeys.remove(key.id, 'coingecko'), { removed: false });
  assert.equal(providerKeys.coinGeckoClient(key.id), null);
  assert.equal(listAudit(store, key.id)[0].action, 'provider_key.removed');
});

test('a stored key is unusable under another secret or copied to another workspace', async (t) => {
  const store = new GatewayStore(':memory:');
  const { providerKeys, key } = setup(t, { store });
  await providerKeys.set(key.id, 'coingecko', PRO_KEY);
  const other = store.createKey({ name: 'Other workspace', monthlyLimit: 100 });
  store.db.prepare(`
    INSERT INTO gateway_provider_keys (key_id, provider, plan, plan_name, masked_key, secret_id, nonce, ciphertext, tag, created_at, updated_at)
    SELECT ?, provider, plan, plan_name, masked_key, secret_id, nonce, ciphertext, tag, created_at, updated_at FROM gateway_provider_keys WHERE key_id = ?
  `).run(other.id, key.id);
  assert.equal(providerKeys.coinGeckoClient(other.id), null, 'the ciphertext is bound to its workspace');

  const rotated = createProviderKeys({ store, secret: randomBytes(32), fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(rotated.has(key.id, 'coingecko'), false);
  assert.equal(rotated.list(key.id)[0].usable, false);
  assert.equal(rotated.coinGeckoClient(key.id), null);
  await assert.rejects(rotated.set(key.id, 'coingecko', PRO_KEY), { code: 'PROVIDER_KEY_UNVERIFIED', status: 502 });
});

test('the provider key secret is created once with mode 600 and reused', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'nodex-provider-secret-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'nested', 'provider-keys.secret');
  const first = loadOrCreateSecret(path);
  assert.equal(first.length, 32);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(loadOrCreateSecret(path), first);
});

test('live runs that read CoinGecko use the workspace key and never the operator key', async (t) => {
  const { store, providerKeys, key, requests } = setup(t);
  const operatorCalls = [];
  const gateway = createGateway({
    store,
    providerKeys,
    // The operator's CoinGecko key is configured but not licensed for managed use.
    access: { coingecko: { name: 'CoinGecko', enabled: false, configured: true }, solana: { name: 'Solana RPC', enabled: true, configured: true } },
    client: { get: async (path) => { operatorCalls.push(path); throw new Error('the operator key must not be used'); }, solana: {} },
  });
  const rateCard = parseRateCard(JSON.stringify({ version: 'byok-test', tools: { 'cn.solana.batch_prices': 8_000, 'cg.onchain.token_price': 5_000 } }));
  const attestor = createAttestor();
  const billing = createPayPerUse({ store, gateway, rateCard, attestor });
  store.creditBalance(key.id, { amountMicros: 50_000, reference: 'byok-credit' });
  const auth = `Bearer ${key.token}`;
  const input = { toolId: 'cn.solana.batch_prices', arguments: { tokenAddresses: [mint] } };

  assert.throws(() => billing.quote(auth, input), { code: 'COINGECKO_KEY_REQUIRED', status: 409 });
  assert.throws(() => billing.quote(auth, { toolId: 'cg.onchain.token_price', arguments: { tokenAddress: mint } }), { code: 'TOOL_NOT_OFFERED', status: 410 });

  await providerKeys.set(key.id, 'coingecko', PRO_KEY);
  const quote = billing.quote(auth, input);
  assert.deepEqual(quote.plan.providerKeys, { coingecko: 'workspace' });
  assert.equal(quote.maxCostMicros, 8_000, 'the skill price does not change with your own key');
  const before = requests.length;
  const { run } = await billing.run(auth, 'byok-run', { quoteId: quote.id, arguments: input.arguments });
  assert.equal(run.status, 'complete', JSON.stringify(run.result));
  assert.equal(run.billing.chargedMicros, 8_000);
  assert.ok(run.result, 'results read with your own key are not held back');
  assert.deepEqual(run.plan.providerKeys, { coingecko: 'workspace' });
  const used = requests.slice(before);
  assert.ok(used.length > 0 && used.every(({ host, key: sent }) => host === 'pro-api.coingecko.com' && sent === PRO_KEY));
  assert.deepEqual(operatorCalls, []);
  assert.ok(!JSON.stringify(run).includes(PRO_KEY), 'the key never appears in a receipt');
  assert.equal(quote.plan.workspaceKeyRevision, undefined);
  assert.equal(run.plan.workspaceKeyRevision, undefined);
  // Older versions could have committed the debit without the signature.
  store.db.prepare('DELETE FROM gateway_run_attestations WHERE run_id = ?').run(run.id);
  const repaired = billing.getRun(auth, run.id);
  assert.deepEqual(verifyAttestation(repaired.attestation, attestor.publicKeys().keys, repaired.result), { valid: true, resultMatches: true });
  assert.deepEqual(billing.getRun(auth, run.id).attestation, repaired.attestation);

  // Replacing and removing a key both invalidate outstanding quotes without charging or calling a provider.
  const second = billing.quote(auth, input);
  await providerKeys.set(key.id, 'coingecko', DEMO_KEY);
  const afterProbes = requests.length;
  const replaced = await billing.run(auth, 'byok-after-replacement', { quoteId: second.id, arguments: input.arguments });
  assert.equal(replaced.httpStatus, 409);
  assert.equal(replaced.run.result.error.code, 'QUOTE_PLAN_CHANGED');
  assert.equal(replaced.run.billing.chargedMicros, 0);
  assert.equal(requests.length, afterProbes);
  const third = billing.quote(auth, input);
  providerKeys.remove(key.id, 'coingecko');
  const changed = await billing.run(auth, 'byok-after-removal', { quoteId: third.id, arguments: input.arguments });
  assert.equal(changed.httpStatus, 409);
  assert.equal(changed.run.status, 'failed');
  assert.equal(changed.run.result.error.code, 'QUOTE_PLAN_CHANGED');
  assert.equal(changed.run.billing.chargedMicros, 0);
  assert.deepEqual(operatorCalls, []);
});

test('an optional CoinGecko read keeps its answer on workspace access and uses the operator in managed mode', async (t) => {
  const { store, providerKeys, key, requests } = setup(t);
  const operatorCalls = [];
  const client = {
    get: async (path) => {
      operatorCalls.push(path);
      return { data: { data: { attributes: { token_prices: { [mint]: '155.00' } } } } };
    },
    solana: { getSlot: async () => ({ data: { slot: 1_200 } }) },
    jupiter: {
      getPrices: async (mints) => ({ data: { prices: mints.map((mintAddress) => ({ mint: mintAddress, priced: true, usdPrice: mintAddress === mint ? 150 : 1, decimals: mintAddress === mint ? 9 : 6, blockId: 1_000 })) } }),
      getQuote: async ({ inputMint, amount }) => ({ data: { inAmount: amount, outAmount: inputMint === mint ? '998000000' : '6640000000' } }),
    },
  };
  const makeBilling = (enabled, keys = providerKeys) => createPayPerUse({
    store, rateCard: parseRateCard(JSON.stringify({ version: 'byok-optional', tools: { 'pb.solana.price_sanity': 12_000 } })),
    gateway: createGateway({ store, providerKeys: keys, client, access: {
      coingecko: { name: 'CoinGecko', enabled, configured: true },
      solana: { name: 'Solana', enabled: true, configured: true },
      jupiter: { name: 'Jupiter', enabled: true, configured: true },
    } }),
  });
  store.creditBalance(key.id, { amountMicros: 60_000, reference: 'byok-optional-credit' });
  await providerKeys.set(key.id, 'coingecko', PRO_KEY);
  const auth = `Bearer ${key.token}`;
  const input = { toolId: 'pb.solana.price_sanity', arguments: { tokenAddress: mint } };

  const byok = makeBilling(false);
  const workspaceQuote = byok.quote(auth, input);
  assert.deepEqual(workspaceQuote.plan.providerKeys, { coingecko: 'workspace' });
  const { run: workspace } = await byok.run(auth, 'optional-byok', { quoteId: workspaceQuote.id, arguments: input.arguments });
  assert.equal(workspace.billing.chargedMicros, 12_000);
  assert.equal(workspace.result.data.summary.prices.coingecko, 150.25);
  assert.equal(byok.getRun(auth, workspace.id).resultOmitted, undefined);
  assert.deepEqual(operatorCalls, []);

  const managed = makeBilling(true);
  const managedQuote = managed.quote(auth, input);
  assert.equal(managedQuote.plan.providerKeys, undefined);
  const before = requests.length;
  const { run: operator } = await managed.run(auth, 'optional-managed', { quoteId: managedQuote.id, arguments: input.arguments });
  assert.equal(operator.result.data.summary.prices.coingecko, 155);
  assert.equal(operatorCalls.length, 1);
  assert.equal(requests.length, before, 'managed work does not consume the workspace provider key');

  const rotated = makeBilling(false, createProviderKeys({ store, secret: randomBytes(32), fetchImpl: async () => assert.fail('unusable key must make no request') }));
  const rotatedQuote = rotated.quote(auth, input);
  const { run: unreadable } = await rotated.run(auth, 'optional-unreadable-key', { quoteId: rotatedQuote.id, arguments: input.arguments });
  assert.equal(unreadable.result.data.summary.prices.coingecko, null);
  assert.ok(unreadable.result.data.coverage.some(({ provider, status }) => provider === 'coingecko' && status === 'failed'));
  assert.equal(operatorCalls.length, 1, 'an unusable workspace key cannot fall back to the operator');
});
