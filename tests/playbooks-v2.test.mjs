import { RESEARCH_IDS } from '../src/playbook-desks.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { AppError } from '../src/errors.mjs';
import { createGateway } from '../src/gateway.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';
import { JupiterClient } from '../src/jupiter-client.mjs';
import { createPayPerUse, parseRateCard } from '../src/pay-per-use.mjs';
import { RaydiumClient } from '../src/raydium-client.mjs';
import { RETIRED_TOOL_IDS, prepareTool, TOOL_CLASSES, TOOL_DEFINITIONS } from '../src/registry.mjs';
import { decodeProgramData, decodeUpgradeableProgram, encodeBase58, SolanaClient, UPGRADEABLE_LOADER } from '../src/solana-client.mjs';
import { compareNumbers, compareValues } from '../src/playbooks/contract.mjs';
import { PRICE_SANITY } from '../src/playbooks/price-sanity.mjs';
import { PEG_HEALTH } from '../src/playbooks/peg-health.mjs';
import { YIELD_CHECK } from '../src/playbooks/yield-check.mjs';
import { POOL_MOVE_EXPLAIN } from '../src/playbooks/pool-move-explain.mjs';
import { POOL_MOVE_TOOLS } from '../src/tools/pool-move.mjs';

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const PYUSD = '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo';
const JLUSDC = '9BEcn9aPEmhSPbPQeFGjidRiEKki46fVQDyPpSQXPA2D';
const LEND_AUTHORITY = '5nmGjA4s7ATzpBQXC5RNceRpaJ7pYw2wKsNBWyuSAZV6';
const LEND_PROGRAM = 'jup3YeL8QhtSx1e253b2FDvsMNC87fDrgQZivbrndc9';
const LEND_PROGRAM_DATA = '3zB5SLYJoqDPN21s54MCkLeDPuMKQH9vNCSaZKSWTZZd';
// Captured from mainnet on 2026-12-07: the lending program account and the first 45 bytes of its ProgramData.
const PROGRAM_BYTES = 'AgAAACxc353QRs2OikLy5Q2oyrmB/6rZoz0GzaHYJlhFOrrk';
const PROGRAM_DATA_BYTES = 'AwAAAETNDhsAAAAAATHr+dIIK/DZdqGrL+RZgC6TYYm8rYxY58SXdX2qcWRr';
const bytes = (base64) => new Uint8Array(Buffer.from(base64, 'base64'));
const ONCHAIN = JSON.parse(fixture('onchain-accounts.json'));

function respond(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
}

function jupiterWith(routes) {
  const requests = [];
  const client = new JupiterClient({
    apiKey: 'test-key',
    fetchImpl: async (url, init) => {
      requests.push({ url: new URL(url), headers: init.headers });
      const route = Object.keys(routes).find((path) => new URL(url).pathname.startsWith(path));
      if (!route) throw new Error(`Unexpected Jupiter URL ${url}`);
      const value = routes[route];
      return typeof value === 'function' ? value(new URL(url)) : respond(value);
    },
  });
  return { client, requests };
}

const meta = (provider, id) => ({ provider, requestId: id, fetchedAt: new Date().toISOString() });

test('Jupiter Price v3 decodes priced and unpriced mints from a live sample', async () => {
  const { client, requests } = jupiterWith({ '/price/v3': fixture('jupiter-price-v3.json') });
  const { data, meta: provenance } = await client.getPrices([SOL, BONK, 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', SOL]);
  assert.equal(requests[0].url.origin + requests[0].url.pathname, 'https://api.jup.ag/price/v3');
  assert.equal(requests[0].url.searchParams.get('ids').split(',').length, 3, 'duplicates are removed');
  assert.equal(requests[0].headers['x-api-key'], 'test-key');
  assert.deepEqual(data.prices.map(({ mint, priced }) => [mint.slice(0, 4), priced]), [['So11', true], ['DezX', true], ['JUPy', false]]);
  assert.equal(data.prices[1].decimals, 5);
  assert.equal(data.prices[1].blockId, 478549975);
  assert.equal(provenance.provider, 'jupiter');
  await assert.rejects(client.getPrices([]), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(client.getPrices(['not a mint']), { code: 'INVALID_ARGUMENT' });
  const bad = jupiterWith({ '/price/v3': '[1,2]' }).client;
  await assert.rejects(bad.getPrices([SOL]), { code: 'JUPITER_INVALID_RESPONSE' });
});

test('Jupiter Lend earn tokens decode 1e4-scaled rates and base-unit amounts from a live sample', async () => {
  const { client, requests } = jupiterWith({ '/lend/v1/earn/tokens': fixture('jupiter-lend-earn-tokens.json') });
  const { data } = await client.getLendTokens();
  assert.equal(requests[0].url.toString(), 'https://api.jup.ag/lend/v1/earn/tokens');
  const usdc = data.tokens.find(({ asset }) => asset.symbol === 'USDC');
  assert.equal(usdc.jlTokenMint, JLUSDC);
  assert.deepEqual([usdc.supplyRateBps, usdc.rewardsRateBps, usdc.totalRateBps], [315, 27, 342]);
  assert.equal(Math.round(usdc.totalAssets), 431_622_022);
  assert.equal(Math.round(usdc.liquidity.withdrawable), 96_122_830);
  assert.equal(usdc.sharePrice, 1.072387);
  assert.equal(usdc.asset.priceUsd, 0.999781866893);
  assert.equal(usdc.liquidity.updatedAt, '2026-12-07T10:39:05.000Z');
  const broken = jupiterWith({ '/lend/v1/earn/tokens': '{"tokens":[]}' }).client;
  await assert.rejects(broken.getLendTokens(), { code: 'JUPITER_INVALID_RESPONSE' });
});

test('Raydium pools decode TVL and LP burn from a live sample and reject other mints', async () => {
  let requested;
  const client = new RaydiumClient({ fetchImpl: async (url) => { requested = new URL(url); return respond(fixture('raydium-pools-bonk.json')); } });
  const { data, meta: provenance } = await client.getPoolsByMint(BONK, { pageSize: 3 });
  assert.equal(requested.pathname, '/pools/info/mint');
  assert.deepEqual(Object.fromEntries(requested.searchParams), { mint1: BONK, poolType: 'all', poolSortField: 'liquidity', sortType: 'desc', pageSize: '3', page: '1' });
  assert.deepEqual(data.pools.map(({ burnPercent, program }) => [burnPercent, program]), [[99.99, 'CLMM'], [0, 'CLMM'], [57.94, 'AMM v4']]);
  assert.equal(data.pools[2].lpMint, 'HoemTYNJKpASaEggrc758vFqEpH8d3YTTDTiGnQmjNdt');
  assert.equal(data.pools[2].openedAt, '2022-12-24T12:00:00.000Z');
  assert.equal(data.hasNextPage, true);
  assert.equal(provenance.provider, 'raydium');
  const other = await client.getPoolsByMint(SOL.replace('So1', 'So2'), { pageSize: 3 }).catch((error) => error);
  assert.equal(other.data?.pools.length ?? 0, 0, 'pools that do not contain the mint are dropped');
  await assert.rejects(new RaydiumClient({ fetchImpl: async () => respond('x', 429) }).getPoolsByMint(BONK), { code: 'RAYDIUM_RATE_LIMITED' });
  await assert.rejects(new RaydiumClient({ fetchImpl: async () => respond('not json') }).getPoolsByMint(BONK), { code: 'RAYDIUM_INVALID_RESPONSE' });
  await assert.rejects(new RaydiumClient({ enabled: false }).getPoolsByMint(BONK), { code: 'RAYDIUM_DISABLED' });
  assert.throws(() => new RaydiumClient({ baseUrl: 'https://evil.example' }));
});

test('Solana upgradeable-loader accounts decode from live bytes, and account reads stay small', async () => {
  assert.deepEqual(decodeUpgradeableProgram(bytes(PROGRAM_BYTES)), { programData: LEND_PROGRAM_DATA });
  assert.deepEqual(decodeProgramData(bytes(PROGRAM_DATA_BYTES)), { lastDeploySlot: 453954884, upgradeAuthority: '4MsgBB5VPoTrUSp5XnfbViV386C1UnsTdifLBw33ZMSJ' });
  const immutable = bytes(PROGRAM_DATA_BYTES).slice(0, 13);
  immutable[12] = 0;
  assert.deepEqual(decodeProgramData(immutable), { lastDeploySlot: 453954884, upgradeAuthority: null });
  assert.equal(decodeProgramData(bytes(PROGRAM_BYTES)), null);
  assert.equal(encodeBase58(new Uint8Array(32)), '11111111111111111111111111111111');

  const bodies = [];
  const rpc = new SolanaClient({
    rpcUrl: 'https://rpc.example',
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      const result = body.method === 'getSlot' ? 478557363
        : { context: { slot: 478557363 }, value: body.params[0] === 'Missing1111111111111111111111111111111111111' ? null : { owner: UPGRADEABLE_LOADER, executable: true, lamports: 1, data: [PROGRAM_BYTES, 'base64'] } };
      return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: body.id, result }) };
    },
  });
  const program = await rpc.getAccountMeta(LEND_PROGRAM, { length: 36 });
  assert.deepEqual(bodies[0].params[1], { encoding: 'base64', commitment: 'finalized', dataSlice: { offset: 0, length: 36 } });
  assert.equal(program.data.owner, UPGRADEABLE_LOADER);
  assert.equal(program.data.data.length, 36);
  assert.equal((await rpc.getAccountMeta('Missing1111111111111111111111111111111111111')).data.exists, false);
  await assert.rejects(rpc.getAccountMeta(LEND_PROGRAM, { length: 4 }), { code: 'SOLANA_RPC_INVALID_RESPONSE' }, 'more bytes than requested is rejected');
  await assert.rejects(rpc.getAccountMeta(LEND_PROGRAM, { length: 65 }), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual((await rpc.getSlot()).data, { slot: 478557363, commitment: 'confirmed' });
});

test('every catalog entry has a class, and tool-to-Playbook links resolve', () => {
  const byId = new Map(TOOL_DEFINITIONS.map((tool) => [tool.id, tool]));
  assert.ok(TOOL_DEFINITIONS.every((tool) => TOOL_CLASSES.includes(tool.class)));
  assert.ok(TOOL_DEFINITIONS.every((tool) => (tool.class === 'playbook') === (tool.kind === 'playbook')));
  for (const id of ['cg.onchain.token_price', 'solana.rpc.mint', 'jup.price', 'jup.lend.earn_tokens', 'raydium.pools_by_mint']) assert.equal(byId.get(id).class, 'source');
  assert.equal(byId.get('cn.solana.token_profile').class, 'computed');
  for (const tool of TOOL_DEFINITIONS.filter(({ answeredBy, supersededBy }) => answeredBy || supersededBy)) {
    assert.equal(byId.get(tool.answeredBy ?? tool.supersededBy)?.kind, 'playbook', tool.id);
  }
  assert.equal(byId.get('cn.solana.mint_authorities').supersededBy, 'pb.solana.token_safety');
  for (const playbook of TOOL_DEFINITIONS.filter(({ kind }) => kind === 'playbook')) {
    assert.ok(new Set(playbook.sourceProviders).size >= 2, `${playbook.id} reads at least two sources`);
  }
});

test('single-source tools validate input and return the provider answer', async () => {
  for (const [id, args] of [
    ['jup.price', {}], ['jup.price', { tokenAddresses: [] }], ['jup.price', { tokenAddresses: ['x'] }], ['jup.price', { tokenAddresses: [SOL], extra: 1 }],
    ['raydium.pools_by_mint', { tokenAddress: BONK, limit: 21 }], ['jup.lend.earn_tokens', { assetAddress: 'nope' }],
  ]) assert.throws(() => prepareTool(id, args), (error) => error.status === 400, `${id} ${JSON.stringify(args)}`);

  const { client: jupiter } = jupiterWith({ '/price/v3': fixture('jupiter-price-v3.json'), '/lend/v1/earn/tokens': fixture('jupiter-lend-earn-tokens.json') });
  const prices = await prepareTool('jup.price', { tokenAddresses: [SOL, 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN'] }).run({ jupiter });
  assert.equal(prices.status, 'partial');
  assert.equal(prices.data.pricedCount, 1);
  const lend = await prepareTool('jup.lend.earn_tokens', { assetAddress: USDC }).run({ jupiter });
  assert.equal(lend.data.markets.length, 1);
  assert.deepEqual([lend.data.markets[0].supplyApyPct, lend.data.markets[0].totalApyPct, lend.data.markets[0].withdrawableSharePct], [3.15, 3.42, 22.27]);
  assert.equal((await prepareTool('jup.lend.earn_tokens', { assetAddress: BONK }).run({ jupiter })).status, 'no_data');
  const raydium = new RaydiumClient({ fetchImpl: async () => respond(fixture('raydium-pools-bonk.json')) });
  const pools = await prepareTool('raydium.pools_by_mint', { tokenAddress: BONK, limit: 3 }).run({ raydium });
  assert.equal(pools.data.pools.length, 3);
  await assert.rejects(prepareTool('jup.price', { tokenAddresses: [SOL] }).run({}), { code: 'JUPITER_API_KEY_MISSING' });
  await assert.rejects(prepareTool('raydium.pools_by_mint', { tokenAddress: BONK }).run({}), { code: 'RAYDIUM_DISABLED' });
});

test('cross-source checks report agreement, spread, and missing sources', () => {
  assert.deepEqual(compareNumbers('p', { a: 100, b: 101 }, { tolerancePct: 2 }), { field: 'p', values: { a: 100, b: 101 }, agree: true, spreadPct: 0.995, tolerancePct: 2 });
  assert.equal(compareNumbers('p', { a: 100, b: 120 }, { tolerancePct: 2 }).agree, false);
  assert.equal(compareNumbers('p', { a: 100, b: null }, { tolerancePct: 2 }).agree, null);
  assert.equal(compareValues('m', { a: 'revoked', b: 'active' }).agree, false);
  assert.equal(compareValues('m', { a: 'revoked', b: null }).agree, null);
});

// A market where BONK is worth 0.000002 USD and every route costs 0.3%.
function marketClient({ coingeckoUsd = 0.00000201, noRoute = null, slot = 478550200, prices: overrides = {}, mint, quoteRate = 0.997 } = {}) {
  const calls = [];
  const prices = {
    [BONK]: { usdPrice: 0.000002, liquidityUsd: 5_493_876, blockId: 478550100, decimals: 5, priceChange24hPct: 12.3 },
    [USDC]: { usdPrice: 1, liquidityUsd: 326_885_301, blockId: 478550181, decimals: 6, priceChange24hPct: 0 },
    [PYUSD]: { usdPrice: 0.9998, liquidityUsd: 40_000_000, blockId: 478550181, decimals: 6, priceChange24hPct: 0 },
    ...overrides,
  };
  const usd = { [BONK]: 0.000002, [USDC]: 1, [PYUSD]: prices[PYUSD].usdPrice, 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB': 1 };
  const decimals = { [BONK]: 5, [USDC]: 6, [PYUSD]: 6, 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB': 6 };
  return {
    calls,
    async get(path) {
      calls.push(['coingecko', path]);
      const address = path.split('/token_price/')[1];
      if (!address) throw new Error(`Unexpected path ${path}`);
      const price = address === BONK ? coingeckoUsd : address === PYUSD ? 0.9997 : 1;
      return { data: { data: { attributes: { token_prices: { [address]: String(price) }, last_trade_timestamp: { [address]: Math.floor(Date.now() / 1000) - 30 } } } }, meta: meta('coingecko', `cg:${address}`) };
    },
    jupiter: {
      configured: true,
      async getPrices(mints) {
        calls.push(['jupiter-price', mints]);
        return { data: { prices: mints.map((id) => (prices[id] ? { mint: id, priced: true, ...prices[id] } : { mint: id, priced: false })) }, meta: meta('jupiter', 'jp') };
      },
      async getQuote({ inputMint, outputMint, amount }) {
        calls.push(['jupiter-quote', inputMint, outputMint, amount]);
        if (noRoute && noRoute(inputMint, outputMint, amount)) throw new AppError('no route', { code: 'JUPITER_NO_ROUTE', status: 404, details: meta('jupiter', 'nr') });
        const valueUsd = (Number(amount) / 10 ** decimals[inputMint]) * usd[inputMint];
        const rate = typeof quoteRate === 'function' ? quoteRate(Number(amount) / 10 ** decimals[inputMint]) : quoteRate;
        const out = Math.floor(((valueUsd * rate) / usd[outputMint]) * 10 ** decimals[outputMint]);
        return { data: { inputMint, outputMint, inAmount: amount, outAmount: String(out), priceImpactPct: 1 - rate, route: [] }, meta: meta('jupiter', `q:${inputMint.slice(0, 4)}`) };
      },
    },
    solana: {
      async getSlot() { calls.push(['slot']); return { data: { slot, commitment: 'confirmed' }, meta: meta('solana', 'slot') }; },
      async getMint(address) {
        calls.push(['mint', address]);
        return { data: { address, supplyRaw: '1000000000000', decimals: decimals[address] ?? 6, mintAuthority: null, freezeAuthority: null, program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', slot, extensions: [], ...mint }, meta: meta('solana', `mint:${address}`) };
      },
    },
  };
}

test('price sanity agrees across Jupiter, CoinGecko, and a live round trip for a healthy token', async () => {
  const client = marketClient();
  const { status, data } = await PRICE_SANITY.prepare({ tokenAddress: BONK })(client);
  assert.equal(status, 'complete');
  assert.equal(data.riskLevel, 'low');
  assert.equal(data.subject.sizeUsd, 1000);
  const severity = Object.fromEntries(data.signals.map(({ id, severity: level }) => [id, level]));
  assert.deepEqual(severity, { source_spread: 'ok', round_trip_cost: 'ok', buy_premium: 'ok', jupiter_price_age: 'ok', last_trade_age: 'ok', liquidity: 'ok' });
  assert.equal(data.summary.roundTripBps, 60.1);
  assert.equal(data.summary.jupiterPriceAgeSeconds, 40);
  assert.equal(data.checks[0].field, 'priceUsd');
  assert.equal(data.checks[0].agree, true);
  assert.equal(client.calls.filter(([kind]) => kind === 'jupiter-quote').length, 2);
  assert.ok(!client.calls.some(([kind]) => kind === 'mint'), 'decimals came from Jupiter, so the mint was not read');
  assert.ok(client.calls.length <= PRICE_SANITY.maxProviderCalls);
});

test('price sanity flags a diverging source, a missing route, and stale prices', async () => {
  const diverging = await PRICE_SANITY.prepare({ tokenAddress: BONK })(marketClient({ coingeckoUsd: 0.0000025 }));
  assert.equal(diverging.data.signals.find(({ id }) => id === 'source_spread').severity, 'critical');
  assert.equal(diverging.data.checks[0].agree, false);
  assert.equal(diverging.data.riskLevel, 'high');

  const noBuy = await PRICE_SANITY.prepare({ tokenAddress: BONK, sizeUsd: 50_000 })(marketClient({ noRoute: (input) => input === USDC }));
  assert.equal(noBuy.data.signals.find(({ id }) => id === 'buy_route').severity, 'critical');
  assert.equal(noBuy.status, 'partial');

  const stale = await PRICE_SANITY.prepare({ tokenAddress: BONK })(marketClient({ slot: 478550100 + 20_000 }));
  assert.equal(stale.data.signals.find(({ id }) => id === 'jupiter_price_age').severity, 'critical');

  const unpriced = marketClient({ prices: { [BONK]: undefined } });
  const fallback = await PRICE_SANITY.prepare({ tokenAddress: BONK })(unpriced);
  assert.ok(unpriced.calls.some(([kind]) => kind === 'mint'), 'reads decimals on-chain when Jupiter has no price');
  assert.equal(fallback.status, 'partial');
  assert.throws(() => PRICE_SANITY.prepare({ tokenAddress: BONK, sizeUsd: 5 }), { code: 'INVALID_ARGUMENT' });
});

test('peg health reads listed prices, exit quotes at each size, and issuer controls', async () => {
  const client = marketClient({ mint: { mintAuthority: '8wUyLahcTw85GWGxsXWNgPF7DEbMPH45zpkjJnxPYrNP', freezeAuthority: '8wUyLahcTw85GWGxsXWNgPF7DEbMPH45zpkjJnxPYrNP', program: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', extensions: [{ type: 'permanentDelegate', delegate: '8wUyLahcTw85GWGxsXWNgPF7DEbMPH45zpkjJnxPYrNP' }] }, quoteRate: (size) => (size >= 100_000 ? 0.998 : 0.9995) });
  const { status, data } = await PEG_HEALTH.prepare({ tokenAddress: PYUSD })(client);
  assert.equal(status, 'complete');
  assert.equal(data.riskLevel, 'low');
  assert.deepEqual(data.summary.exits.map(({ sizeUsd }) => sizeUsd), [10_000, 100_000]);
  assert.ok(data.summary.exits[0].deviationBps > data.summary.exits[1].deviationBps);
  assert.equal(data.signals.find(({ id }) => id === 'issuer_controls').severity, 'info');
  assert.equal(data.signals.find(({ id }) => id === 'ext_permanentDelegate').severity, 'info');
  assert.equal(data.checks[0].agree, true);
  assert.equal(prepareTool(PEG_HEALTH.id, { tokenAddress: PYUSD, sizesUsd: [1000] }).maxProviderCalls, 4);

  const depeg = await PEG_HEALTH.prepare({ tokenAddress: PYUSD, sizesUsd: [10_000] })(marketClient({ prices: { [PYUSD]: { usdPrice: 0.975, liquidityUsd: 80_000, blockId: 1, decimals: 6 } }, quoteRate: 0.995 }));
  const levels = Object.fromEntries(depeg.data.signals.map(({ id, severity }) => [id, severity]));
  assert.equal(levels.peg_price, 'critical');
  assert.equal(levels.exit_10000, 'critical');
  assert.equal(levels.liquidity, 'critical');
  assert.equal(depeg.data.riskLevel, 'high');

  const stuck = await PEG_HEALTH.prepare({ tokenAddress: PYUSD, sizesUsd: [10_000] })(marketClient({ noRoute: () => true }));
  assert.equal(stuck.data.signals.find(({ id }) => id === 'exit_10000').severity, 'critical');
  for (const sizesUsd of [[], [50], [1, 2, 3, 4], [1000, 1000]]) {
    assert.throws(() => PEG_HEALTH.prepare({ tokenAddress: PYUSD, sizesUsd }), { code: 'INVALID_ARGUMENT' });
  }
});

function lendClient({ coingeckoUsd = 0.9999, programData = PROGRAM_DATA_BYTES, observedSlot = 478557363 } = {}) {
  const { client: jupiter } = jupiterWith({ '/lend/v1/earn/tokens': fixture('jupiter-lend-earn-tokens.json') });
  const calls = [];
  const accounts = {
    [LEND_AUTHORITY]: { owner: LEND_PROGRAM, executable: false, data: new Uint8Array(0) },
    [LEND_PROGRAM]: { owner: UPGRADEABLE_LOADER, executable: true, data: bytes(PROGRAM_BYTES) },
    [LEND_PROGRAM_DATA]: { owner: UPGRADEABLE_LOADER, executable: false, data: bytes(programData) },
  };
  return {
    calls,
    jupiter,
    async get(path) {
      calls.push(['coingecko', path]);
      const address = path.split('/token_price/')[1];
      return { data: { data: { attributes: { token_prices: { [address]: String(coingeckoUsd) } } } }, meta: meta('coingecko', 'cg') };
    },
    solana: {
      async getMint(address) {
        calls.push(['mint', address]);
        assert.equal(address, JLUSDC);
        return { data: { address, supplyRaw: '402487173904380', decimals: 6, mintAuthority: LEND_AUTHORITY, freezeAuthority: null, program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', slot: 478557320, extensions: [] }, meta: meta('solana', 'mint') };
      },
      async getAccountMeta(address, { length }) {
        calls.push(['account', address, length]);
        const account = accounts[address];
        return { data: account ? { address, exists: true, slot: observedSlot, lamports: 1, ...account, data: account.data.slice(0, length) } : { address, exists: false, slot: observedSlot }, meta: meta('solana', `acct:${address.slice(0, 4)}`) };
      },
      async getAccounts(addresses, { length }) {
        calls.push(['accounts', addresses.join(','), length]);
        const reserve = ONCHAIN.kaminoUsdcReserve;
        return {
          data: { slot: observedSlot, accounts: addresses.map((address) => (address === reserve.address
            ? { address, exists: true, owner: reserve.owner, executable: false, lamports: 1, slot: observedSlot, data: bytes(reserve.slice280).slice(0, length) }
            : { address, exists: false, slot: observedSlot })) },
          meta: meta('solana', 'accounts'),
        };
      },
    },
  };
}

test('yield check reads Jupiter Lend, cross-checks shares and price, and follows the upgrade authority', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-07T11:00:00Z') });
  const client = lendClient();
  const { status, data } = await YIELD_CHECK.prepare({ assetAddress: USDC })(client);
  assert.equal(status, 'complete');
  assert.equal(data.riskLevel, 'low');
  assert.equal(data.summary.market.totalApyPct, 3.42);
  assert.equal(data.summary.market.withdrawablePct, 22.27);
  assert.equal(data.summary.program.programId, LEND_PROGRAM);
  assert.equal(data.summary.program.upgradeAuthority, '4MsgBB5VPoTrUSp5XnfbViV386C1UnsTdifLBw33ZMSJ');
  assert.equal(data.summary.program.lastDeployDaysAgo, 113.9);
  const levels = Object.fromEntries(data.signals.map(({ id, severity }) => [id, severity]));
  assert.deepEqual(levels, { withdrawable_now: 'ok', apy: 'info', rewards_share: 'info', program_upgrade: 'info', kamino_comparison: 'info' });
  assert.deepEqual(data.checks.map(({ field, agree }) => [field, agree]), [['jlTokenSupplyRaw', true], ['jlTokenDecimals', true], ['assetPriceUsd', true]]);
  assert.deepEqual(Object.keys(data.checks[2].values), ['jupiterLend', 'coingecko', 'kaminoOracle']);
  assert.equal(data.summary.kamino.utilizationPct, 75.2452);
  assert.equal(data.summary.kamino.availableNow, 39622680.24);
  assert.equal(client.calls.length + 1, YIELD_CHECK.maxProviderCalls, 'Jupiter Lend plus six metered reads');
  assert.deepEqual(client.calls.filter(([kind]) => kind === 'account').map(([, , length]) => length), [0, 36, 45]);

  const big = await YIELD_CHECK.prepare({ assetAddress: USDC, depositAmount: 200_000_000 })(lendClient());
  assert.equal(big.data.signals.find(({ id }) => id === 'deposit_exit').severity, 'critical');
  const recent = await YIELD_CHECK.prepare({ assetAddress: USDC })(lendClient({ observedSlot: 453954884 + 216_000 }));
  assert.equal(recent.data.signals.find(({ id }) => id === 'program_upgrade').severity, 'warning');
  const offPrice = await YIELD_CHECK.prepare({ assetAddress: USDC })(lendClient({ coingeckoUsd: 0.95 }));
  assert.equal(offPrice.data.signals.find(({ id }) => id === 'asset_price_mismatch').severity, 'warning');
  const missing = await YIELD_CHECK.prepare({ assetAddress: BONK })(lendClient());
  assert.equal(missing.status, 'no_data');
  assert.ok(missing.data.summary.availableAssets.some(({ symbol }) => symbol === 'USDC'));
  assert.throws(() => YIELD_CHECK.prepare({ assetAddress: USDC, depositAmount: -1 }), { code: 'INVALID_ARGUMENT' });
});

test('pool move explainer grades flow and liquidity from a closed window and confirms transactions', async () => {
  const POOL = 'G9YxfMcZQiW7EmsU1Asxuomcm5iQrBDKpbozuTM2iwne';
  const PATH = `/onchain/networks/solana/pools/${POOL}`;
  const atHour = (hour) => Date.parse(`2026-12-05T${hour}:00:00Z`) / 1000;
  const trade = (id, observedAt, kind, volume) => ({ id, attributes: {
    kind, block_timestamp: observedAt, tx_hash: '3'.repeat(86), block_number: 11, volume_in_usd: String(volume),
    from_token_address: kind === 'buy' ? USDC : SOL, to_token_address: kind === 'buy' ? SOL : USDC, from_token_amount: '1', to_token_amount: '1', is_anomalous: false,
  } });
  const responses = new Map([
    [PATH, { data: { id: `solana_${POOL}`, attributes: { address: POOL, name: 'SOL / USDC', reserve_in_usd: '1000' }, relationships: { base_token: { data: { id: `solana_${SOL}` } }, quote_token: { data: { id: `solana_${USDC}` } }, dex: { data: { id: 'pumpswap' } } } } }],
    [`${PATH}/ohlcv/hour`, { data: { attributes: { ohlcv_list: [[atHour('12'), 1, 1, 1, 1, 1], [atHour('11'), 2, 2, 1, 1, 9], [atHour('10'), 3, 3, 2, 2, 9]] } }, meta: { base: { address: SOL }, quote: { address: USDC } } }],
    [`${PATH}/trades/range`, { data: [trade('a', '2026-12-05T10:10:00Z', 'sell', 900), trade('b', '2026-12-05T10:20:00Z', 'buy', 50), trade('c', '2026-12-05T11:10:00Z', 'sell', 50)], meta: { next_cursor: null } }],
    [`${PATH}/liquidity_events`, { data: [{ id: 'r', attributes: { kind: 'remove', block_timestamp: '2026-12-05T11:30:00Z', tx_hash: '4'.repeat(86), block_number: 12, volume_in_usd: '1500', base_token_address: SOL, quote_token_address: USDC, base_token_amount: '1', quote_token_amount: '1' } }], meta: { next_cursor: null } }],
  ]);
  const client = {
    get: async (path) => ({ data: responses.get(path), meta: meta('coingecko', path) }),
    solana: { getSignatureStatuses: async (signatures) => ({ data: { contextSlot: 50, statuses: signatures.map((signature, index) => ({ signature, slot: 20 + index, confirmationStatus: 'finalized', outcome: index ? 'failed' : 'succeeded' })) }, meta: meta('solana', 'sig') }) },
  };
  const { status, data } = await POOL_MOVE_EXPLAIN.prepare({ poolAddress: POOL, before: '2026-12-05T12:37:00Z', lookbackHours: 2 })(client);
  assert.equal(status, 'complete');
  const levels = Object.fromEntries(data.signals.map(({ id, severity }) => [id, severity]));
  assert.equal(levels.evidence, 'ok');
  assert.equal(levels.price_move, 'warning', 'the price halved');
  assert.equal(levels.largest_trade_share, 'warning');
  assert.equal(levels.liquidity_change, 'critical', '1500 USD removed against a 1000 USD reserve');
  assert.equal(data.summary.trades.netUsd, -900);
  assert.equal(data.summary.confirmations.failed, 1);
  assert.equal(data.riskLevel, 'high');
  assert.deepEqual(data.checks.map(({ field, agree }) => [field, agree]), [['sampledTransactions', true]], 'windows older than two hours are not compared with Jupiter');
  assert.equal(prepareTool(POOL_MOVE_EXPLAIN.id, { poolAddress: POOL }).maxProviderCalls, POOL_MOVE_TOOLS[0].maxProviderCalls + 1);
  assert.throws(() => POOL_MOVE_EXPLAIN.prepare({ poolAddress: POOL, lookbackHours: 48 }), { code: 'INVALID_ARGUMENT' });
});

test('a prepaid Price Sanity run meters Jupiter, CoinGecko, and Solana separately', async (t) => {
  const store = new GatewayStore(':memory:');
  t.after(() => store.close());
  const key = store.createKey({ name: 'Agent', monthlyLimit: 100 });
  store.creditBalance(key.id, { amountMicros: 100_000, reference: 'credit' });
  const access = {
    coingecko: { name: 'CoinGecko', enabled: true, configured: true },
    solana: { name: 'Solana RPC', enabled: true, configured: true },
    jupiter: { name: 'Jupiter', enabled: true, configured: true },
    raydium: { name: 'Raydium', enabled: true, configured: true },
  };
  const gateway = createGateway({ store, client: marketClient(), access });
  const billing = createPayPerUse({ store, gateway, rateCard: parseRateCard(JSON.stringify({ version: 'test', tools: { [PRICE_SANITY.id]: 12_000 } })) });
  const auth = `Bearer ${key.token}`;
  const args = { tokenAddress: BONK };
  const quote = billing.quote(auth, { toolId: PRICE_SANITY.id, arguments: args });
  assert.equal(quote.maxProviderCalls, 6);
  const { run } = await billing.run(auth, 'sanity-1', { quoteId: quote.id, arguments: args });
  assert.equal(run.status, 'complete');
  assert.equal(run.billing.chargedMicros, 12_000);
  assert.deepEqual(run.usage.attempts.map(({ provider }) => provider).sort(), ['coingecko', 'jupiter', 'jupiter', 'jupiter', 'solana']);
});

test('the V1 rate card makes every offered Playbook free and lists nothing else', () => {
  const v1 = parseRateCard(readFileSync(new URL('../config/rate-card-v1.json', import.meta.url), 'utf8'));
  const playbooks = TOOL_DEFINITIONS.filter(({ kind, supersededBy }) => kind === 'playbook' && !supersededBy).map(({ id }) => id).sort();
  assert.equal(playbooks.length, 28);
  assert.deepEqual([...v1.prices.keys()].sort(), playbooks);
  assert.ok([...v1.prices.values()].every((price) => price === 0));
  // Older cards still load; the tools retired in V1 are dropped from them.
  const older = parseRateCard(readFileSync(new URL('../config/rate-card-2026-12-11.json', import.meta.url), 'utf8'));
  for (const id of RETIRED_TOOL_IDS) assert.equal(older.prices.has(id), false);
});

test('the legacy rate card prices every legacy catalog entry and keeps every earlier price', () => {
  const card = (name) => JSON.parse(readFileSync(new URL(`../config/${name}.json`, import.meta.url), 'utf8'));
  const current = card('rate-card-market-outlook');
  parseRateCard(JSON.stringify(current));
  assert.deepEqual(Object.keys(current.tools).filter((id) => !RETIRED_TOOL_IDS.includes(id)).sort(), TOOL_DEFINITIONS.map(({ id }) => id).filter(id => !RESEARCH_IDS.includes(id)).sort());
  for (const previous of [card('rate-card-2026-12-10'), card('rate-card-2026-12-09'), card('rate-card-2026-12-08'), card('rate-card-proposed-2026-12-07')]) {
    for (const [id, price] of Object.entries(previous.tools)) assert.equal(current.tools[id], price, id);
  }
});
