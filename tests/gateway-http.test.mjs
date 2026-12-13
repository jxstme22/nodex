import './helpers/skills-catalog.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { GatewayStore } from '../src/gateway-store.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const mint = 'So11111111111111111111111111111111111111112';
const mintTool = { toolId: 'cn.solana.mint_authorities', arguments: { tokenAddress: mint } };
const profilePath = '/v1/workflows/solana-token-profile';

async function launch(t, { enableCoinGecko = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'cryptonode-gateway-http-'));
  const path = join(dir, 'gateway.sqlite');
  const store = new GatewayStore(path);
  const child = spawn(process.execPath, ['--import', './tests/fixtures/gateway-fetch.mjs', 'src/server.mjs'], {
    cwd,
    stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      CRYPTONODE_GATEWAY_DB: path,
      CRYPTONODE_ACCOUNTS: 'false',
      CRYPTONODE_RATE_CARD: '',
      CRYPTONODE_SOLANA_PAYMENT_NETWORK: '',
      CG_API_BASE_URL: 'https://pro-api.coingecko.com/api/v3',
      CG_API_KEY_HEADER: 'x-cg-pro-api-key',
      CG_API_KEY: 'private-coingecko-credential',
      CG_MANAGED_ACCESS: enableCoinGecko ? 'true' : '',
      SOLANA_RPC_URL: 'https://gateway-fixture.invalid/private-rpc-credential',
    },
  });
  const done = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await done;
    lines.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const [ready] = await Promise.race([
    once(lines, 'line'),
    done.then(([code]) => { throw new Error(`Gateway server exited before listening (code ${code}).`); }),
  ]);
  const baseUrl = ready.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(baseUrl, ready);
  return {
    store,
    async call(route, { key, input } = {}) {
      const response = await fetch(baseUrl + route, {
        method: input === undefined ? 'GET' : 'POST',
        headers: {
          ...(key ? { authorization: `Bearer ${key.token}` } : {}),
          ...(input !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: input === undefined ? undefined : JSON.stringify(input),
      });
      return {
        status: response.status,
        runId: response.headers.get('x-cryptonode-run-id'),
        data: await response.json(),
      };
    },
  };
}

test('managed gateway combines providers and isolates usage, quotas, and revocation by key', { timeout: 10_000 }, async (t) => {
  const { store, call } = await launch(t, { enableCoinGecko: true });
  const caller = store.createKey({ name: 'customer', monthlyLimit: 4 });
  const other = store.createKey({ name: 'other customer', monthlyLimit: 2 });
  assert.equal((await call('/v1/usage')).status, 401);
  assert.equal((await call(profilePath, { input: { tokenAddress: mint } })).status, 401);

  const result = await call(profilePath, { key: caller, input: { tokenAddress: mint } });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.match(result.runId, /^[a-f0-9-]{36}$/);
  assert.equal(result.data.status, 'complete');
  assert.equal(result.data.mint.supplyRaw, '9007199254740993');
  assert.equal(result.data.market.priceUsd, 123.45);
  assert.deepEqual(result.data.crossChecks.map(({ field, status, solana, coingecko }) => [field, status, solana, coingecko]), [
    ['mintAuthority', 'disagree', 'yes', 'no'],
    ['freezeAuthority', 'match', 'no', 'no'],
  ]);
  assert.equal(result.data.coverage.length, 4);
  assert.ok(result.data.coverage.every((source) => source.status === 'success' && source.sourceUrl && source.requestId));
  assert.doesNotMatch(JSON.stringify(result.data), /cnk_|private-coingecko-credential|private-rpc-credential/);

  const usage = (await call('/v1/usage', { key: caller })).data;
  assert.equal(usage.used, 4);
  assert.equal(usage.limit, 4);
  assert.deepEqual(usage.byProvider, {
    coingecko: { used: 3, success: 3, failed: 0, pending: 0 },
    solana: { used: 1, success: 1, failed: 0, pending: 0 },
  });
  assert.equal((await call('/v1/usage', { key: other })).data.used, 0);
  const overQuota = await call('/v1/execute', { key: caller, input: mintTool });
  assert.equal(overQuota.status, 429);
  assert.equal(overQuota.data.error.code, 'GATEWAY_QUOTA_EXCEEDED');
  assert.equal((await call('/v1/usage', { key: caller })).data.used, 4);

  assert.equal(store.revokeKey(caller.id), true);
  assert.equal((await call('/v1/usage', { key: caller })).status, 401);
  assert.equal((await call('/v1/execute', { key: caller, input: mintTool })).status, 401);
  assert.equal((await call('/v1/execute', { key: other, input: mintTool })).status, 200);
  assert.equal((await call('/v1/usage', { key: other })).data.used, 1);
});

test('managed gateway leaves CoinGecko disabled by default and still returns a Solana mint profile', { timeout: 10_000 }, async (t) => {
  const { store, call } = await launch(t);
  const caller = store.createKey({ name: 'customer', monthlyLimit: 2 });
  const catalog = await call('/v1/tools');
  assert.equal(catalog.status, 200);
  // TracePier does not list or run raw source tools through a hosted gateway.
  assert.ok(catalog.data.tools.every((tool) => tool.class !== 'source'));
  assert.equal(catalog.data.tools.find(({ id }) => id === 'cn.solana.daily_market_recap'), undefined);
  assert.equal(catalog.data.tools.find(({ id }) => id === 'cn.crypto.daily_market_recap').access, 'unavailable');
  const profileTool = catalog.data.tools.find(({ id }) => id === 'cn.solana.token_profile');
  assert.equal(profileTool.access, 'partial');
  assert.equal(profileTool.maxProviderCalls, 4);

  const disabled = await call('/v1/execute', {
    key: caller,
    input: { toolId: 'cg.onchain.token_price', arguments: { tokenAddress: mint } },
  });
  assert.equal(disabled.status, 410);
  assert.equal(disabled.data.error.code, 'TOOL_NOT_OFFERED');
  assert.equal(disabled.data.error.details.use, 'pb.solana.price_sanity');
  const inspected = await call('/v1/tools/cg.onchain.token_price');
  assert.equal(inspected.status, 410);
  assert.equal(inspected.data.error.code, 'TOOL_NOT_OFFERED');

  const result = await call(profilePath, { key: caller, input: { tokenAddress: mint } });
  assert.equal(result.status, 200);
  assert.equal(result.data.status, 'partial');
  assert.equal(result.data.mint.slot, 234567890);
  assert.equal(result.data.market.priceUsd, null);
  assert.ok(result.data.crossChecks.every(({ status }) => status === 'unavailable'));
  assert.equal(result.data.coverage.filter(({ error }) => error === 'MANAGED_PROVIDER_DISABLED').length, 3);
  const usage = (await call('/v1/usage', { key: caller })).data;
  assert.equal(usage.used, 1);
  assert.deepEqual(usage.byProvider, { solana: { used: 1, success: 1, failed: 0, pending: 0 } });

  const executedTool = await call('/v1/execute', {
    key: caller,
    input: { toolId: profileTool.id, arguments: { tokenAddress: mint } },
  });
  assert.equal(executedTool.status, 200);
  assert.equal(executedTool.data.status, 'partial');
  assert.equal(executedTool.data.data.mint.slot, 234567890);
  assert.equal((await call('/v1/usage', { key: caller })).data.used, 2);
});
