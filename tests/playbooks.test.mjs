import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { AppError } from '../src/errors.mjs';
import { createGateway } from '../src/gateway.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';
import { createPayPerUse, parseRateCard } from '../src/pay-per-use.mjs';
import { discoverTools } from '../src/discovery.mjs';
import { catalogCategory } from '../src/catalog.mjs';
import { prepareTool, TOOL_DEFINITIONS } from '../src/registry.mjs';
import { PLAYBOOK_TOOLS } from '../src/playbooks/index.mjs';
import { riskLevel, signal } from '../src/playbooks/contract.mjs';

const [tokenSafety, preTrade, launchTriage] = PLAYBOOK_TOOLS;
const TOKEN = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const SOL = 'So11111111111111111111111111111111111111112';
const AUTH = '8wUyLahcTw85GWGxsXWNgPF7DEbMPH45zpkjJnxPYrNP';
const HOUR = 3_600_000;
const JUPITER_BONK = {
  mint: TOKEN, name: 'Bonk', symbol: 'Bonk', isVerified: true, organicScore: 84.9, organicScoreLabel: 'high', holderCount: 1_021_314,
  liquidityUsd: 5_494_859.73, firstPoolCreatedAt: '2023-05-11T17:09:10.000Z', tags: ['verified'],
  audit: { isSus: false, mintAuthorityDisabled: true, freezeAuthorityDisabled: true, topHoldersPct: 30.63, devBalancePct: 0 },
};

function meta(path) {
  return { provider: 'coingecko', requestId: `req:${path}`, fetchedAt: new Date().toISOString(), sourceUrl: `https://pro-api.coingecko.com/api/v3${path}`, upstreamStatus: 200 };
}

function tokenInfo(address, overrides = {}) {
  return {
    address, name: 'Bonk', symbol: 'BONK', decimals: 5, gt_verified: true, gt_score: 88,
    mint_authority: 'no', freeze_authority: 'no', is_honeypot: 'no', developer_holding_percentage: '1.5',
    holders: { count: 900000, distribution_percentage: { top_10: '22.4' } }, ...overrides,
  };
}

function pool(address, { reserve = '900000', ageHours = 24 * 400, base = TOKEN } = {}) {
  return {
    id: `solana_${address}`,
    attributes: {
      address, name: 'BONK / SOL', reserve_in_usd: reserve, pool_created_at: new Date(Date.now() - ageHours * HOUR).toISOString(),
      volume_usd: { h24: '120000' }, transactions: { h24: { buys: 60, sells: 40 } }, price_change_percentage: { h24: '1' },
    },
    relationships: { dex: { data: { id: 'raydium' } }, base_token: { data: { id: `solana_${base}` } }, quote_token: { data: { id: `solana_${SOL}` } } },
  };
}

function fakeClient({ info = {}, pools, mints = {}, failMint = false, failInfo = false, megafilter, jupiter, jupiterToken, raydium } = {}) {
  const calls = [];
  const client = {
    calls,
    async get(path, query) {
      calls.push(path);
      if (path === '/onchain/pools/megafilter') return { data: { data: megafilter ?? [] }, meta: meta(path) };
      const infoMatch = path.match(/^\/onchain\/networks\/solana\/tokens\/([^/]+)\/info$/);
      if (infoMatch) {
        if (failInfo) throw new AppError('down', { code: 'COINGECKO_REQUEST_FAILED', status: 502, details: meta(path) });
        return { data: { data: { attributes: tokenInfo(infoMatch[1], info[infoMatch[1]] ?? info) } }, meta: meta(path) };
      }
      if (path.endsWith('/pools')) return { data: { data: pools ?? [pool('PooL1111111111111111111111111111111111111111')], included: [{ id: 'raydium', attributes: { name: 'Raydium' } }] }, meta: meta(path) };
      if (path.includes('/token_price/')) {
        const addresses = path.split('/token_price/')[1].split(',');
        const second = Math.floor(Date.now() / 1000) - 2;
        return {
          data: { data: { attributes: {
            token_prices: Object.fromEntries(addresses.map((address) => [address, address === SOL ? '200' : '0.00002'])),
            last_trade_timestamp: Object.fromEntries(addresses.map((address) => [address, second])),
            ...(query?.include_market_cap && { market_cap_usd: { [addresses[0]]: '1500000000' } }),
          } } },
          meta: meta(path),
        };
      }
      throw new Error(`Unexpected path ${path}`);
    },
    solana: {
      async getMint(address) {
        calls.push(`mint:${address}`);
        if (failMint) throw new AppError('rpc down', { code: 'SOLANA_RPC_ERROR', status: 502 });
        return {
          data: { address, supplyRaw: '1000', decimals: address === SOL ? 9 : 5, mintAuthority: null, freezeAuthority: null, program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', slot: 77, ...mints[address] },
          meta: { provider: 'solana', requestId: `rpc:${address}`, fetchedAt: new Date().toISOString() },
        };
      },
    },
    ...(raydium && { raydium: {
      configured: true,
      async getPoolsByMint(mint, options) {
        calls.push(`raydium:${mint}:${options?.pageSize}`);
        if (raydium instanceof Error) throw raydium;
        return { data: { mint, pools: raydium, hasNextPage: false, reportedCount: raydium.length }, meta: { provider: 'raydium', requestId: 'ray-1', fetchedAt: new Date().toISOString() } };
      },
    } }),
    ...((jupiter || jupiterToken) && { jupiter: {
      async getQuote(request) { calls.push('jupiter'); return jupiter(request); },
      async getToken(mint) {
        calls.push('jupiter-token');
        if (typeof jupiterToken === 'function') return jupiterToken(mint);
        return { data: jupiterToken ?? JUPITER_BONK, meta: { provider: 'jupiter', requestId: 'jup-token', fetchedAt: new Date().toISOString() } };
      },
    } }),
  };
  return client;
}

test('playbooks are registered as quotable tools with their own catalog category and bounded calls', () => {
  const playbooks = TOOL_DEFINITIONS.filter(({ kind }) => kind === 'playbook');
  assert.deepEqual(playbooks.map(({ id }) => id), [
    'pb.solana.token_safety', 'pb.solana.pre_trade_check', 'pb.solana.launch_triage',
    'pb.solana.price_sanity', 'pb.solana.peg_health', 'pb.solana.yield_check', 'pb.solana.pool_move_explain',
    'pb.solana.transfer_preflight', 'pb.solana.tx_preflight', 'pb.solana.exit_check', 'pb.solana.wallet_health',
    'pb.solana.lst_health', 'pb.solana.token_safety_batch', 'pb.solana.guard', 'pb.solana.market_outlook',
    'pb.solana.check_call', 'pb.solana.second_wave', 'pb.solana.still_in', 'pb.solana.price_exit', 'pb.solana.replay_trade',
    'pb.solana.fee_pools', 'pb.solana.compare_ranges', 'pb.solana.lp_session', 'pb.solana.reset_or_wait', 'pb.solana.fees_vs_hold',
    'pb.solana.keep_up', 'pb.solana.trade_or_lp', 'pb.solana.what_changed',
  ]);
  assert.ok(playbooks.every((playbook) => playbook.class === 'playbook' && playbook.sourceProviders.length >= 2));
  assert.ok(TOOL_DEFINITIONS.filter(({ kind }) => kind !== 'playbook').every(({ kind }) => kind === 'tool'));
  for (const playbook of playbooks) {
    assert.equal(catalogCategory(playbook.id), 'playbooks');
    assert.equal(playbook.inputSchema.properties.format.default, 'compact');
    assert.ok(Array.isArray(playbook.composes) && playbook.composes.length);
  }
  assert.equal(prepareTool(tokenSafety.id, { tokenAddress: TOKEN }).maxProviderCalls, 7);
  assert.deepEqual(prepareTool(tokenSafety.id, { tokenAddress: TOKEN }).requirements, { mode: 'all', providers: ['solana', 'coingecko'] });
  assert.equal(prepareTool(preTrade.id, { inputMint: SOL, outputMint: TOKEN, amount: '1000' }).maxProviderCalls, 11);
  assert.deepEqual(prepareTool(preTrade.id, { inputMint: SOL, outputMint: TOKEN, amount: '1000' }).requirements, { mode: 'all', providers: ['jupiter', 'coingecko', 'solana'] });
  assert.equal(prepareTool(launchTriage.id, { limit: 2 }).maxProviderCalls, 5);
  assert.equal(prepareTool(launchTriage.id, {}).maxProviderCalls, 11);
  for (const [playbook, args] of [[tokenSafety, { tokenAddress: TOKEN, extra: 1 }], [tokenSafety, { tokenAddress: TOKEN, format: 'raw' }], [launchTriage, { limit: 6 }], [preTrade, { inputMint: SOL, outputMint: SOL, amount: '1' }]]) {
    assert.throws(() => prepareTool(playbook.id, args), (error) => error.status === 400);
  }
});

test('discovery keeps raw tools in results and lists matching playbooks separately', () => {
  const rug = discoverTools('is this token safe rug check');
  assert.equal(rug.playbooks[0].toolId, 'pb.solana.token_safety');
  assert.ok(rug.results.every(({ kind }) => kind === 'tool'));
  assert.equal(discoverTools('should I swap SOL for this token before buying').playbooks[0].toolId, 'pb.solana.pre_trade_check');
  assert.equal(discoverTools('screen new token launches').playbooks[0].toolId, 'pb.solana.launch_triage');
});

test('risk level follows the most severe signal and treats unreadable core signals as unknown', () => {
  assert.equal(riskLevel([signal({ id: 'a', severity: 'ok' }), signal({ id: 'b', severity: 'critical' })]), 'high');
  assert.equal(riskLevel([signal({ id: 'a', severity: 'warning' }), signal({ id: 'b', severity: 'unknown', core: true })]), 'elevated');
  assert.equal(riskLevel([signal({ id: 'a', severity: 'unknown', core: true })]), 'unknown');
  assert.equal(riskLevel([signal({ id: 'a', severity: 'unknown' }), signal({ id: 'b', severity: 'ok' })]), 'low');
});

test('token safety returns a compact low-risk report for a clean token within four provider calls', async () => {
  const client = fakeClient();
  const { status, data } = await tokenSafety.prepare({ tokenAddress: TOKEN })(client);
  assert.equal(status, 'complete');
  assert.equal(data.riskLevel, 'low');
  assert.equal(data.playbook.id, 'pb.solana.token_safety');
  assert.equal(data.format, 'compact');
  assert.equal(data.details, undefined);
  assert.equal(client.calls.length, 4);
  assert.deepEqual(data.summary.authorities, { mint: 'revoked', freeze: 'revoked' });
  assert.equal(data.summary.liquidity.totalUsd, 900000);
  assert.equal(data.summary.holders.top10Pct, 22.4);
  const byId = Object.fromEntries(data.signals.map((item) => [item.id, item]));
  assert.equal(byId.mint_authority.severity, 'ok');
  assert.deepEqual(byId.mint_authority.sources, ['solana.rpc.mint']);
  assert.equal(byId.honeypot.severity, 'ok');
  assert.deepEqual(Object.keys(data.coverage[0]).sort(), ['fetchedAt', 'id', 'provider', 'requestId', 'status']);
  const full = await tokenSafety.prepare({ tokenAddress: TOKEN, format: 'full' })(fakeClient());
  assert.equal(full.data.details.mint.slot, 77);
  assert.ok(JSON.stringify(full.data).length > JSON.stringify(data).length);
});

test('token safety grades on-chain authority, source disagreement, concentration, liquidity, and new markets', async () => {
  const client = fakeClient({
    mints: { [TOKEN]: { mintAuthority: AUTH } },
    info: { mint_authority: 'no', is_honeypot: 'unknown', developer_holding_percentage: '35', holders: { count: 40, distribution_percentage: { top_10: '91' } } },
    pools: [pool('PooL1111111111111111111111111111111111111111', { reserve: '8000', ageHours: 3 })],
  });
  const { data } = await tokenSafety.prepare({ tokenAddress: TOKEN })(client);
  assert.equal(data.riskLevel, 'high');
  const severity = Object.fromEntries(data.signals.map((item) => [item.id, item.severity]));
  assert.deepEqual({
    mint: severity.mint_authority, disagree: severity.mintAuthority_sources_disagree, honeypot: severity.honeypot,
    top10: severity.top10_holder_concentration, developer: severity.developer_holding, liquidity: severity.liquidity, age: severity.new_market,
  }, { mint: 'critical', disagree: 'warning', honeypot: 'unknown', top10: 'critical', developer: 'critical', liquidity: 'critical', age: 'warning' });
  assert.equal(data.signals[0].severity, 'critical', 'signals are ordered by severity');
  assert.equal(data.signals.find(({ id }) => id === 'liquidity').threshold.critical, 10_000);

  const empty = await tokenSafety.prepare({ tokenAddress: TOKEN })(fakeClient({ pools: [] }));
  assert.equal(empty.data.signals.find(({ id }) => id === 'liquidity').severity, 'critical');
});

test('token safety falls back to CoinGecko authority when RPC fails and fails without both core sources', async () => {
  const fallback = await tokenSafety.prepare({ tokenAddress: TOKEN })(fakeClient({ failMint: true, info: { freeze_authority: 'yes' } }));
  assert.equal(fallback.status, 'partial');
  const freeze = fallback.data.signals.find(({ id }) => id === 'freeze_authority');
  assert.deepEqual([freeze.severity, freeze.sources], ['critical', ['cg.onchain.token_info']]);
  assert.equal(fallback.data.riskLevel, 'high');

  const failed = await tokenSafety.prepare({ tokenAddress: TOKEN })(fakeClient({ failMint: true, failInfo: true }));
  assert.equal(failed.status, 'failed');
  assert.equal(failed.data.riskLevel, 'unknown');
});

function jupiterQuote(outAmount = '1000000000') {
  return (request) => ({
    data: {
      inputMint: request.inputMint, outputMint: request.outputMint, inAmount: request.amount, outAmount,
      otherAmountThreshold: String(BigInt(outAmount) * 995n / 1000n), swapMode: 'ExactIn', slippageBps: request.slippageBps,
      priceImpactPct: 0, contextSlot: 1,
      route: [{ label: 'Raydium', ammKey: null, inputMint: request.inputMint, outputMint: request.outputMint, inAmount: request.amount, outAmount, feeAmount: null, feeMint: null, percent: 100 }],
    },
    meta: { provider: 'jupiter', requestId: 'jup-1', fetchedAt: new Date(Date.now() - 1000).toISOString() },
  });
}

test('pre-trade check values the Jupiter route and folds in output token safety', async () => {
  // 0.1 SOL at $200 = $20. 1e9 raw BONK units at 5 decimals = 10,000 BONK at $0.00002 = $0.20, a 99% gap.
  const client = fakeClient({ jupiter: jupiterQuote() });
  const { status, data } = await preTrade.prepare({ inputMint: SOL, outputMint: TOKEN, amount: '100000000' })(client);
  assert.equal(status, 'complete');
  assert.ok(client.calls.length <= 9);
  assert.ok(client.calls.includes('jupiter-token'));
  const byId = Object.fromEntries(data.signals.map((item) => [item.id, item]));
  assert.equal(byId.value_gap.severity, 'critical');
  assert.equal(byId.value_gap.value, -9900);
  assert.equal(byId.slippage_floor.value, 50);
  assert.equal(byId.output_mint_authority.severity, 'ok');
  assert.equal(data.summary.trade.route[0].label, 'Raydium');
  assert.equal(data.summary.outputToken.riskLevel, 'low');
  assert.equal(data.riskLevel, 'high');

  const fair = await preTrade.prepare({ inputMint: SOL, outputMint: TOKEN, amount: '100000000' })(fakeClient({ jupiter: jupiterQuote('100000000000') }));
  assert.equal(fair.data.signals.find(({ id }) => id === 'value_gap').severity, 'ok');
  assert.equal(fair.data.riskLevel, 'low');
});

test('pre-trade check reports no route as a critical signal and keeps the safety result', async () => {
  const client = fakeClient({ jupiter: () => { throw new AppError('none', { code: 'JUPITER_NO_ROUTE', status: 404 }); } });
  const { status, data } = await preTrade.prepare({ inputMint: SOL, outputMint: TOKEN, amount: '100000000', format: 'full' })(client);
  assert.equal(status, 'partial');
  assert.equal(data.signals[0].id, 'route');
  assert.equal(data.signals[0].severity, 'critical');
  assert.equal(data.summary.outputToken.authorities.mint, 'revoked');
  assert.ok(data.details.quoteCheck);
});

test('launch triage ranks screened pools by risk level then activity within its call bound', async () => {
  const risky = 'RiskyMint1111111111111111111111111111111111';
  const clean = 'CLeanMint1111111111111111111111111111111111';
  const thin = 'ThinMint11111111111111111111111111111111111';
  const busy = (address, base, buys) => {
    const row = pool(address, { reserve: '60000', ageHours: 5, base });
    row.attributes.transactions.h24 = { buys, sells: 0 };
    return row;
  };
  const client = fakeClient({
    megafilter: [
      busy('PooLRisky11111111111111111111111111111111111', risky, 500),
      busy('PooLCLean11111111111111111111111111111111111', clean, 100),
      { ...busy('PooLThin111111111111111111111111111111111111', thin, 900), attributes: { ...busy('PooLThin111111111111111111111111111111111111', thin, 900).attributes, reserve_in_usd: '30000' } },
    ],
    mints: { [risky]: { freezeAuthority: AUTH } },
    info: { [risky]: {}, [clean]: {}, [thin]: { holders: { distribution_percentage: { top_10: '60' } } } },
  });
  const { status, data } = await launchTriage.prepare({ limit: 3 })(client);
  assert.equal(status, 'complete');
  assert.ok(client.calls.length <= 1 + 2 * 3);
  assert.deepEqual(data.summary.shortlist.map(({ baseToken, riskLevel: level, rank }) => [rank, baseToken.address, level]), [
    [1, clean, 'low'], [2, thin, 'elevated'], [3, risky, 'high'],
  ]);
  assert.deepEqual(data.summary.riskCounts, { low: 1, elevated: 1, unknown: 0, high: 1 });
  assert.ok(data.summary.shortlist[0].signals.every(({ severity }) => ['critical', 'warning', 'unknown'].includes(severity)));
  assert.equal(data.riskLevel, 'low');

  const none = await launchTriage.prepare({})(fakeClient({ megafilter: [] }));
  assert.equal(none.status, 'no_data');
});

test('REST lists playbooks with the shared output contract', { timeout: 5000 }, async (t) => {
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', CG_API_KEY: '', SOLANA_RPC_URL: '', CRYPTONODE_GATEWAY_DB: '', CRYPTONODE_RATE_CARD: '', CRYPTONODE_ACCOUNTS: 'false', CRYPTONODE_PUBLIC_ORIGIN: '', CRYPTONODE_PREVIOUS_PUBLIC_ORIGIN: '', CRYPTONODE_TRUSTED_PROXY_IP: '', CRYPTONODE_SOLANA_PAYMENT_NETWORK: '', CRYPTONODE_SIGNUP_CREDIT_MICROS: '', PRIVY_APP_ID: '', PRIVY_APP_SECRET: '', JUPITER_API_KEY: '' },
  });
  const lines = createInterface({ input: child.stdout });
  t.after(() => { lines.close(); child.kill(); });
  const [ready] = await once(lines, 'line');
  const baseUrl = ready.split('listening on ')[1];
  const body = await (await fetch(`${baseUrl}/v1/playbooks`)).json();
  assert.equal(body.contract.version, 1);
  assert.deepEqual(body.playbooks.map(({ id, kind, category }) => [id, kind, category]), [
    'pb.solana.token_safety', 'pb.solana.pre_trade_check', 'pb.solana.launch_triage',
    'pb.solana.price_sanity', 'pb.solana.peg_health', 'pb.solana.yield_check', 'pb.solana.pool_move_explain',
    'pb.solana.transfer_preflight', 'pb.solana.tx_preflight', 'pb.solana.exit_check', 'pb.solana.wallet_health',
    'pb.solana.lst_health', 'pb.solana.token_safety_batch', 'pb.solana.guard', 'pb.solana.market_outlook',
    'pb.solana.check_call', 'pb.solana.second_wave', 'pb.solana.still_in', 'pb.solana.price_exit', 'pb.solana.replay_trade',
    'pb.solana.fee_pools', 'pb.solana.compare_ranges', 'pb.solana.lp_session', 'pb.solana.reset_or_wait', 'pb.solana.fees_vs_hold',
    'pb.solana.keep_up', 'pb.solana.trade_or_lp', 'pb.solana.what_changed',
  ].map((id) => [id, 'playbook', 'playbooks']));
  assert.equal(body.contract.revision, 2);
  assert.ok(body.contract.schema.properties.checks);
  const catalog = await (await fetch(`${baseUrl}/v1/tools`)).json();
  assert.equal(catalog.categories[0].id, 'playbooks');
  const onlyPlaybooks = await (await fetch(`${baseUrl}/v1/tools?kind=playbook`)).json();
  assert.ok(onlyPlaybooks.tools.length === 28 && onlyPlaybooks.tools.every(({ kind, class: type }) => kind === 'playbook' && type === 'playbook'));
  const onlyTools = await (await fetch(`${baseUrl}/v1/tools?kind=tool`)).json();
  assert.equal(onlyTools.tools.length, catalog.counts.tools + catalog.counts.superseded);
  assert.ok(onlyTools.tools.every(({ kind, class: type }) => kind === 'tool' && ['source', 'computed'].includes(type)));
  assert.equal((await fetch(`${baseUrl}/v1/tools?kind=widgets`)).status, 400);
  const page = await (await fetch(`${baseUrl}/playbooks`)).text();
  assert.match(page, /<a href="\/playbooks" aria-current="page">Playbooks<\/a>/);
  const discovery = await (await fetch(`${baseUrl}/v1/discover`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: 'is this stablecoin holding its peg' }) })).json();
  assert.equal(discovery.playbooks[0].toolId, 'pb.solana.peg_health');
  assert.ok(discovery.playbooks[0].access, 'playbooks in discovery carry availability');
  assert.equal(body.contract.schema.properties.riskLevel.enum.length, 4);
  assert.equal(body.playbooks[0].skillUrl, '/playbooks/pb.solana.token_safety/SKILL.md');
  const skill = await fetch(`${baseUrl}${body.playbooks[0].skillUrl}`);
  assert.equal(skill.status, 200);
  const text = await skill.text();
  assert.match(text, /^---\nname: tracepier-solana-token-safety\ndescription: Run the TracePier Token Safety Check Playbook when /);
  assert.match(text, /playbookId: "pb\.solana\.token_safety"/);
  assert.match(text, /POST [^ ]+\/v1\/playbooks\/run/);
  assert.match(text, /At most 7 provider calls/);
  assert.equal((await fetch(`${baseUrl}/playbooks/cg.onchain.token_price/SKILL.md`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/playbooks/nope/SKILL.md`)).status, 404);
});

test('generated playbook skills follow the Agent Skills name and description limits and quote prices', async () => {
  const { buildPlaybookSkill, playbookSkillName } = await import('../src/playbooks/skill.mjs');
  for (const playbook of TOOL_DEFINITIONS.filter(({ kind }) => kind === 'playbook')) {
    const name = playbookSkillName(playbook.id);
    assert.match(name, /^[a-z0-9-]{1,64}$/);
    const text = buildPlaybookSkill(playbook, { origin: 'https://tracepier.fun', priceMicros: 15_000 });
    const description = text.match(/^description: (.*)$/m)[1];
    assert.ok(description.length <= 1024);
    assert.match(text, /The current price is \$0\.015 per fulfilled run/);
    assert.match(text, /https:\/\/tracepier\.fun\/mcp/);
  }
});

test('a prepaid playbook run is quoted, metered per source attempt, charged once, and free when it fails', async (t) => {
  const store = new GatewayStore(':memory:');
  t.after(() => store.close());
  const key = store.createKey({ name: 'Agent', monthlyLimit: 100 });
  store.creditBalance(key.id, { amountMicros: 100_000, reference: 'credit' });
  const upstream = fakeClient();
  const access = {
    coingecko: { name: 'CoinGecko', enabled: true, configured: true },
    solana: { name: 'Solana RPC', enabled: true, configured: true },
    jupiter: { name: 'Jupiter', enabled: true, configured: false },
  };
  const gateway = createGateway({ store, client: upstream, access });
  const billing = createPayPerUse({ store, gateway, rateCard: parseRateCard(JSON.stringify({ version: 'test', tools: { [tokenSafety.id]: 15_000, [preTrade.id]: 25_000 } })) });
  const auth = `Bearer ${key.token}`;
  const args = { tokenAddress: TOKEN };
  const quote = billing.quote(auth, { toolId: tokenSafety.id, arguments: args });
  assert.equal(quote.maxProviderCalls, 7);
  const { run } = await billing.run(auth, 'safety-1', { quoteId: quote.id, arguments: args });
  assert.equal(run.status, 'complete');
  assert.equal(run.billing.chargedMicros, 15_000);
  assert.equal(run.usage.attemptedProviderCalls, 4);
  assert.deepEqual(run.usage.attempts.map(({ provider }) => provider).sort(), ['coingecko', 'coingecko', 'coingecko', 'solana']);
  assert.equal(run.result.data.riskLevel, 'low');
  const replay = await billing.run(auth, 'safety-1', { quoteId: quote.id, arguments: args });
  assert.equal(replay.run.id, run.id);
  assert.equal(store.getBalance(key.id).availableMicros, 85_000);

  assert.throws(() => billing.quote(auth, { toolId: preTrade.id, arguments: { inputMint: SOL, outputMint: TOKEN, amount: '1' } }), { code: 'MANAGED_PROVIDER_UNAVAILABLE' });

  upstream.solana.getMint = async () => { throw new AppError('rpc down', { code: 'SOLANA_RPC_ERROR', status: 502 }); };
  const originalGet = upstream.get;
  upstream.get = async (path, query) => {
    if (path.endsWith('/info')) throw new AppError('down', { code: 'COINGECKO_REQUEST_FAILED', status: 502 });
    return originalGet(path, query);
  };
  const failedQuote = billing.quote(auth, { toolId: tokenSafety.id, arguments: args });
  const failed = await billing.run(auth, 'safety-2', { quoteId: failedQuote.id, arguments: args });
  assert.equal(failed.run.result?.data?.status ?? failed.run.status, 'failed');
  assert.equal(failed.run.billing.chargedMicros, 0);
  assert.equal(store.getBalance(key.id).availableMicros, 85_000);
});

test('token safety grades Token-2022 traps from the finalized mint without extra calls', async () => {
  const client = fakeClient({
    mints: { [TOKEN]: {
      program: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
      extensions: [
        { type: 'permanentDelegate', delegate: AUTH }, { type: 'transferFeeConfig', feeBps: 250, previousFeeBps: 0, authority: AUTH },
        { type: 'transferHook', programId: AUTH, authority: null }, { type: 'metadataPointer' },
      ],
    } },
  });
  const { data } = await tokenSafety.prepare({ tokenAddress: TOKEN })(client);
  assert.equal(client.calls.length, 4, 'no Jupiter client means no Jupiter call');
  const severity = Object.fromEntries(data.signals.map((item) => [item.id, item.severity]));
  assert.deepEqual([severity.ext_permanentDelegate, severity.ext_transferFeeConfig, severity.ext_transferHook, severity.token_2022], ['critical', 'warning', 'warning', 'info']);
  assert.deepEqual(data.summary.extensions, ['permanentDelegate', 'transferFeeConfig', 'transferHook', 'metadataPointer']);
  assert.equal(data.riskLevel, 'high');
});

test('token safety adds Jupiter trust signals, cross-checks authority, and survives a missing Jupiter record', async () => {
  const live = JSON.parse(readFileSync(new URL('./fixtures/jupiter-token-bonk.json', import.meta.url), 'utf8'));
  const { JupiterClient } = await import('../src/jupiter-client.mjs');
  const decoded = await new JupiterClient({ apiKey: 'k', fetchImpl: async () => new Response(JSON.stringify(live)) }).getToken(TOKEN);
  assert.deepEqual([decoded.data.isVerified, decoded.data.organicScoreLabel, decoded.data.audit.isSus, decoded.data.firstPoolCreatedAt], [true, 'high', false, '2023-05-11T17:09:10.000Z']);
  await assert.rejects(new JupiterClient({ apiKey: 'k', fetchImpl: async () => new Response('[]') }).getToken(TOKEN), { code: 'JUPITER_TOKEN_NOT_FOUND' });
  await assert.rejects(new JupiterClient({ apiKey: 'k', fetchImpl: async () => new Response('{}') }).getToken(TOKEN), { code: 'JUPITER_INVALID_RESPONSE' });

  const clean = await tokenSafety.prepare({ tokenAddress: TOKEN })(fakeClient({ jupiterToken: decoded.data }));
  assert.equal(clean.status, 'complete');
  assert.equal(clean.data.riskLevel, 'low');
  assert.equal(clean.data.summary.jupiter.organicScoreLabel, 'high');
  assert.equal(clean.data.signals.find(({ id }) => id === 'organic_activity').severity, 'ok');

  const flagged = await tokenSafety.prepare({ tokenAddress: TOKEN })(fakeClient({
    jupiterToken: { ...JUPITER_BONK, organicScore: 4, organicScoreLabel: 'low', audit: { ...JUPITER_BONK.audit, isSus: true, mintAuthorityDisabled: false } },
  }));
  const severity = Object.fromEntries(flagged.data.signals.map((item) => [item.id, item.severity]));
  assert.deepEqual([severity.jupiter_suspicious, severity.organic_activity, severity.mintAuthority_jupiter_disagrees], ['critical', 'warning', 'warning']);

  const missing = await tokenSafety.prepare({ tokenAddress: TOKEN })(fakeClient({
    jupiterToken: () => { throw new AppError('none', { code: 'JUPITER_TOKEN_NOT_FOUND', status: 404 }); },
  }));
  assert.equal(missing.status, 'partial');
  assert.equal(missing.data.coverage.find(({ id }) => id === 'jupiter-token').status, 'unavailable');
  assert.equal(missing.data.riskLevel, 'low');

  const noPools = await tokenSafety.prepare({ tokenAddress: TOKEN })(fakeClient({ pools: [], jupiterToken: decoded.data }));
  const liquidity = noPools.data.signals.find(({ id }) => id === 'liquidity');
  assert.deepEqual([liquidity.severity, liquidity.sources], ['ok', ['jupiter-token']]);
});

function raydiumPool(address, { tvlUsd, burnPercent }) {
  return {
    address, type: 'Standard', programId: '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8', program: 'AMM v4',
    mintA: { address: TOKEN, symbol: 'BONK', decimals: 5 }, mintB: { address: SOL, symbol: 'WSOL', decimals: 9 },
    priceAInB: 1, tvlUsd, volume24hUsd: 1000, feeRate: 0.0025, burnPercent, lpMint: null, launchMigratePool: false, openedAt: null,
  };
}

test('token safety weighs Raydium LP lock by TVL and only warns while the market is young', async () => {
  const pools = [raydiumPool('Ray1111111111111111111111111111111111111111', { tvlUsd: 90_000, burnPercent: 10 }), raydiumPool('Ray2222222222222222222222222222222222222222', { tvlUsd: 10_000, burnPercent: 100 }), raydiumPool('Ray3333333333333333333333333333333333333333', { tvlUsd: 500, burnPercent: 0 })];
  const old = await tokenSafety.prepare({ tokenAddress: TOKEN })(fakeClient({ raydium: pools }));
  const lock = old.data.signals.find(({ id }) => id === 'lp_lock');
  assert.equal(lock.value, 19, 'TVL-weighted, ignoring the pool below the minimum TVL');
  assert.equal(lock.severity, 'info', 'unlocked LP is normal for an old market');
  assert.equal(old.data.summary.lpLock.poolsChecked, 2);
  assert.ok(old.data.coverage.some(({ id, status }) => id === 'raydium-pools' && status === 'success'));

  const young = await tokenSafety.prepare({ tokenAddress: TOKEN })(fakeClient({ raydium: pools, pools: [pool('PooL1111111111111111111111111111111111111111', { ageHours: 24 * 3 })] }));
  assert.equal(young.data.signals.find(({ id }) => id === 'lp_lock').severity, 'warning');
  assert.equal(young.data.riskLevel, 'elevated');

  const locked = await tokenSafety.prepare({ tokenAddress: TOKEN })(fakeClient({ raydium: [raydiumPool('Ray1111111111111111111111111111111111111111', { tvlUsd: 50_000, burnPercent: 100 })] }));
  assert.equal(locked.data.signals.find(({ id }) => id === 'lp_lock').severity, 'ok');

  const down = await tokenSafety.prepare({ tokenAddress: TOKEN })(fakeClient({ raydium: new AppError('down', { code: 'RAYDIUM_REQUEST_FAILED', status: 502 }) }));
  assert.equal(down.data.signals.find(({ id }) => id === 'lp_lock').severity, 'unknown');
  assert.equal(down.status, 'partial');
  const none = await tokenSafety.prepare({ tokenAddress: TOKEN })(fakeClient());
  assert.ok(!none.data.signals.some(({ id }) => id === 'lp_lock'), 'no Raydium client means no LP signal');
});

test('token safety reports cross-source checks for authorities, liquidity, and holders', async () => {
  const { data } = await tokenSafety.prepare({ tokenAddress: TOKEN })(fakeClient({ jupiterToken: JUPITER_BONK }));
  const byField = Object.fromEntries(data.checks.map((item) => [item.field, item]));
  assert.deepEqual(byField.mintAuthority.values, { solana: 'revoked', coingecko: 'revoked', jupiter: 'revoked' });
  assert.equal(byField.mintAuthority.agree, true);
  assert.equal(byField.liquidityUsd.tolerancePct, 50);
  assert.equal(typeof byField.liquidityUsd.spreadPct, 'number');
  assert.deepEqual(byField.top10HolderPct.values, { coingecko: 22.4, jupiter: 30.63 });
  const disagree = await tokenSafety.prepare({ tokenAddress: TOKEN })(fakeClient({ jupiterToken: { ...JUPITER_BONK, audit: { ...JUPITER_BONK.audit, freezeAuthorityDisabled: false } } }));
  assert.equal(disagree.data.checks.find(({ field }) => field === 'freezeAuthority').agree, false);
  assert.equal(data.playbook.revision, 2);
});

test('trenching picks across the source page before enrichment and keeps each risk grade', async () => {
  assert.equal(discoverTools('trenching').playbooks[0].toolId, launchTriage.id);
  assert.throws(() => launchTriage.prepare({ focus:'constructor' }), { code:'INVALID_ARGUMENT' });
  assert.throws(() => prepareTool('cg.onchain.pool_megafilter',{sort:'bad'}), { code:'INVALID_ARGUMENT' });
  const first = pool('PooLRisky11111111111111111111111111111111111', { ageHours:0.25 });
  const second = pool('PooLCLean11111111111111111111111111111111111', { ageHours:3, reserve:'60000' });
  first.attributes.transactions.h24.buys = 3000;
  first.attributes.volume_usd = {m5:'500',h1:'501'};
  second.attributes.transactions.m5 = { buys:42, sells:7, buyers:8, sellers:5, unique_traders:11 };
  second.attributes.price_change_percentage.m5 = '-1.2';
  second.attributes.volume_usd = {m5:'200',h1:'1300'};
  for (const [focus,sort,expected] of [
    ['pace','m5_trending',second], ['traders5m','m5_trending',second], ['volume5m','m5_trending',first],
    ['liquidity','reserve_in_usd_desc',first], ['newest','pool_created_at_desc',first],
  ]) {
    const client=fakeClient({ megafilter:[first,second], mints:{[TOKEN]:{mintAuthority:AUTH}} });
    const get=client.get;
    let order;
    client.get = (path,query) => {
      if (path.endsWith('/megafilter')) order=query.sort;
      return get(path,query);
    };
    const {data} = await launchTriage.prepare({focus,limit:1})(client);
    assert.equal(order,sort);
    assert.equal(data.subject.policy.focus,focus);
    assert.equal(data.subject.policy.sort,sort);
    assert.equal(data.summary.scannedPoolCount,2);
    assert.equal(client.calls.length,3);
    const [p]=data.summary.shortlist;
    assert.equal(p.poolAddress,expected.attributes.address);
    assert.equal(p.createdAt,expected.attributes.pool_created_at);
    assert.equal(p.riskLevel,'high');
    if (expected===second) {
      assert.deepEqual(p.activity,{volume5mUsd:200,volume1hUsd:1300,volumePace:2,priceChange5mPct:-1.2,
        buys5m:42,sells5m:7,buyers5m:8,sellers5m:5,traders5m:11});
    } else {
      assert.equal(p.activity.volumePace,null);
      assert.equal(p.activity.traders5m,null);
    }
  }
});

test('trenching never infers pace from missing, negative or overlapping zero baselines',async()=>{
  for (const [m5,h1,expected] of [[0,100,0],[100,100,null],[200,100,null],[null,100,null],[-1,100,null],['',10,null]]) {
    const p=pool('PooLRisky11111111111111111111111111111111111',{ageHours:2});
    p.attributes.volume_usd={m5,h1};
    const {data}=await launchTriage.prepare({focus:'pace'})(fakeClient({megafilter:[p]}));
    assert.equal(data.summary.shortlist[0].activity.volumePace,expected);
  }
});
