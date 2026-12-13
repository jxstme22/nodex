import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { AppError } from '../src/errors.mjs';
import { createGateway } from '../src/gateway.mjs';
import { JupiterClient, validateJupiterBaseUrl } from '../src/jupiter-client.mjs';
import { parseRateCard } from '../src/pay-per-use.mjs';
import { prepareTool } from '../src/registry.mjs';
import { SWAP_QUOTE_TOOLS } from '../src/tools/swap-quote.mjs';

const tool = SWAP_QUOTE_TOOLS.find(({ id }) => id === 'cn.solana.jupiter_quote_check');
const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const AMM = 'G9YxfMcZQiW7EmsU1Asxuomcm5iQrBDKpbozuTM2iwne';

function jupiterBody(overrides = {}) {
  return {
    inputMint: SOL, inAmount: '100000000', outputMint: USDC, outAmount: '25000000', otherAmountThreshold: '24875000',
    swapMode: 'ExactIn', slippageBps: 50, priceImpactPct: '0.0001', contextSlot: 321,
    routePlan: [{ percent: 100, swapInfo: { ammKey: AMM, label: 'Whirlpool', inputMint: SOL, outputMint: USDC,
      inAmount: '100000000', outAmount: '25000000', feeAmount: '2500', feeMint: SOL } }],
    ...overrides,
  };
}

function fetchStub(status, body) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url: String(url), init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
  return { requests, fetchImpl };
}

test('jupiter base URL is limited to Jupiter HTTPS hosts', () => {
  assert.equal(validateJupiterBaseUrl('https://api.jup.ag/swap/v1/'), 'https://api.jup.ag/swap/v1');
  assert.equal(validateJupiterBaseUrl('https://lite-api.jup.ag/swap/v1'), 'https://lite-api.jup.ag/swap/v1');
  for (const bad of ['http://api.jup.ag/swap/v1', 'https://evil.example/swap/v1', 'https://user:pw@api.jup.ag/swap/v1', 'https://api.jup.ag/swap/v1?x=1']) {
    assert.throws(() => validateJupiterBaseUrl(bad));
  }
});

test('jupiter client sends the key header, pins ExactIn, and decodes a matching quote', async () => {
  const { requests, fetchImpl } = fetchStub(200, jupiterBody());
  const client = new JupiterClient({ apiKey: 'jup-test-key', fetchImpl });
  assert.equal(client.configured, true);
  const { data, meta } = await client.getQuote({ inputMint: SOL, outputMint: USDC, amount: '100000000', slippageBps: 50 });
  const url = new URL(requests[0].url);
  assert.equal(url.origin + url.pathname, 'https://api.jup.ag/swap/v1/quote');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    inputMint: SOL, outputMint: USDC, amount: '100000000', slippageBps: '50', swapMode: 'ExactIn', restrictIntermediateTokens: 'true',
  });
  assert.equal(requests[0].init.headers['x-api-key'], 'jup-test-key');
  assert.equal(requests[0].init.redirect, 'error');
  assert.equal(data.outAmount, '25000000');
  assert.equal(data.otherAmountThreshold, '24875000');
  assert.equal(data.route[0].label, 'Whirlpool');
  assert.equal(meta.provider, 'jupiter');
  assert.ok(!JSON.stringify(meta).includes('jup-test-key'));
});

test('jupiter client rejects mismatched quotes and classifies upstream errors', async () => {
  const request = { inputMint: SOL, outputMint: USDC, amount: '100000000', slippageBps: 50 };
  await assert.rejects(new JupiterClient().getQuote(request), { code: 'JUPITER_API_KEY_MISSING' });
  const keyless = new JupiterClient({ baseUrl: 'https://lite-api.jup.ag/swap/v1', fetchImpl: fetchStub(200, jupiterBody()).fetchImpl });
  assert.equal(keyless.configured, true);
  assert.equal((await keyless.getQuote(request)).data.inAmount, '100000000');

  const cases = [
    [200, jupiterBody({ inAmount: '1' }), 'JUPITER_INVALID_RESPONSE'],
    [200, jupiterBody({ outputMint: SOL }), 'JUPITER_INVALID_RESPONSE'],
    [200, jupiterBody({ swapMode: 'ExactOut' }), 'JUPITER_INVALID_RESPONSE'],
    [200, jupiterBody({ routePlan: [] }), 'JUPITER_INVALID_RESPONSE'],
    [200, 'not json', 'JUPITER_INVALID_RESPONSE'],
    [400, { error: 'no route', errorCode: 'COULD_NOT_FIND_ANY_ROUTE' }, 'JUPITER_NO_ROUTE'],
    [400, { error: 'bad', errorCode: 'INVALID_MINT' }, 'JUPITER_BAD_REQUEST'],
    [401, {}, 'JUPITER_AUTH_ERROR'],
    [429, {}, 'JUPITER_RATE_LIMITED'],
    [503, {}, 'JUPITER_REQUEST_FAILED'],
  ];
  for (const [status, body, code] of cases) {
    const client = new JupiterClient({ apiKey: 'k', fetchImpl: fetchStub(status, body).fetchImpl });
    await assert.rejects(client.getQuote(request), { code }, `${status} ${code}`);
  }
});

function toolClient({ jupiter = jupiterBody(), jupiterError, prices } = {}) {
  const second = Math.floor(Date.now() / 1_000);
  const calls = [];
  return {
    calls,
    client: {
      jupiter: {
        async getQuote(request, options) {
          calls.push('jupiter');
          assert.deepEqual(options, { toolId: tool.id });
          assert.deepEqual(request, { inputMint: SOL, outputMint: USDC, amount: '100000000', slippageBps: 50 });
          if (jupiterError) throw jupiterError;
          return { data: decode(jupiter), meta: { requestId: 'jup-1', fetchedAt: new Date((second - 1) * 1_000).toISOString() } };
        },
      },
      async get(path) {
        calls.push('prices');
        assert.equal(path, `/onchain/simple/networks/solana/token_price/${SOL},${USDC}`);
        return {
          data: { data: { attributes: {
            token_prices: prices ?? { [SOL]: '250', [USDC]: '1' },
            last_trade_timestamp: { [SOL]: second - 2, [USDC]: second - 2 },
          } } },
          meta: { requestId: 'prices-1' },
        };
      },
      solana: {
        async getMint(address) {
          calls.push(address);
          return { data: { address, decimals: address === SOL ? 9 : 6, slot: 99 }, meta: { requestId: `mint-${address}` } };
        },
      },
    },
  };
}

function decode(body) {
  return {
    inputMint: body.inputMint, outputMint: body.outputMint, inAmount: body.inAmount, outAmount: body.outAmount,
    otherAmountThreshold: body.otherAmountThreshold, swapMode: body.swapMode, slippageBps: body.slippageBps,
    priceImpactPct: Number(body.priceImpactPct), contextSlot: body.contextSlot,
    route: body.routePlan.map(({ percent, swapInfo }) => ({ ...swapInfo, percent })),
  };
}

test('jupiter quote check fetches one route then values both legs with CoinGecko and finalized mints', async () => {
  assert.equal(tool.maxProviderCalls, 4);
  assert.deepEqual(tool.sourceProviders, ['jupiter', 'coingecko', 'solana']);
  const { client, calls } = toolClient();
  const result = await tool.prepare({ inputMint: SOL, outputMint: USDC, amount: '100000000' })(client);
  assert.deepEqual(calls, ['jupiter', 'prices', SOL, USDC]);
  assert.equal(result.status, 'complete');
  assert.equal(result.data.quote.source, 'jupiter');
  assert.deepEqual(result.data.comparison, {
    status: 'available', basis: 'gross_reference_usd', inputValueUsd: '25', outputValueUsd: '25', gapBps: '0',
  });
  assert.equal(result.data.route.minimumOutAmount, '24875000');
  assert.equal(result.data.route.steps[0].label, 'Whirlpool');
  assert.deepEqual(result.data.coverage.map(({ id }) => id), ['jupiter-quote', 'prices', 'input-mint', 'output-mint']);
  assert.match(result.data.notes.join(' '), /Jupiter/);
});

test('jupiter quote check settles at no data on no route and failed on other upstream errors without further calls', async () => {
  const noRoute = toolClient({ jupiterError: new AppError('none', { code: 'JUPITER_NO_ROUTE', status: 404 }) });
  const empty = await tool.prepare({ inputMint: SOL, outputMint: USDC, amount: '100000000' })(noRoute.client);
  assert.equal(empty.status, 'no_data');
  assert.equal(empty.data.reason, 'no_route');
  assert.deepEqual(noRoute.calls, ['jupiter']);

  const outage = toolClient({ jupiterError: new AppError('down', { code: 'JUPITER_REQUEST_FAILED', status: 502 }) });
  const failed = await tool.prepare({ inputMint: SOL, outputMint: USDC, amount: '100000000' })(outage.client);
  assert.equal(failed.status, 'failed');
  assert.deepEqual(outage.calls, ['jupiter']);

  const limited = toolClient({ jupiterError: new AppError('limit', { code: 'RUN_CALL_LIMIT_EXCEEDED', status: 429 }) });
  await assert.rejects(tool.prepare({ inputMint: SOL, outputMint: USDC, amount: '100000000' })(limited.client), { code: 'RUN_CALL_LIMIT_EXCEEDED' });

  await assert.rejects(tool.prepare({ inputMint: SOL, outputMint: USDC, amount: '100000000' })({ get() {}, solana: {} }), { code: 'JUPITER_NOT_CONFIGURED' });
});

test('jupiter quote check validates inputs before any provider call', () => {
  assert.throws(() => tool.prepare({}), { code: 'INVALID_TOKEN_ADDRESS' });
  for (const args of [
    { inputMint: SOL, outputMint: SOL, amount: '1' }, { inputMint: SOL, outputMint: USDC, amount: '0' },
    { inputMint: SOL, outputMint: USDC, amount: '1', slippageBps: 10_001 }, { inputMint: SOL, outputMint: USDC, amount: '1', outAmount: '1' },
  ]) {
    assert.throws(() => tool.prepare(args), { code: 'INVALID_ARGUMENT' });
  }
  const prepared = prepareTool(tool.id, { inputMint: SOL, outputMint: USDC, amount: '5' });
  assert.equal(prepared.maxProviderCalls, 4);
  assert.deepEqual(prepared.requirements, { providers: ['jupiter', 'coingecko', 'solana'], mode: 'all' });
});

test('managed gateway meters Jupiter attempts under the jupiter provider', async () => {
  const reserved = [];
  const store = {
    reserveCall: (call) => { reserved.push(call); return call; },
    finishCall: (call, { status }) => { call.status = status; },
  };
  const client = { get() {}, solana: {}, jupiter: { getQuote: async () => ({ data: 'quote', meta: {} }), getToken: async () => ({ data: 'token', meta: {} }) } };
  const access = {
    coingecko: { name: 'CoinGecko', enabled: true, configured: true },
    solana: { name: 'Solana RPC', enabled: true, configured: true },
    jupiter: { name: 'Jupiter', enabled: true, configured: true },
  };
  const gateway = createGateway({ store, client, access });
  const runClient = gateway.clientForRun('key-1', 'run-1');
  assert.deepEqual(await runClient.jupiter.getQuote({}, { toolId: tool.id }), { data: 'quote', meta: {} });
  assert.deepEqual(reserved, [{ keyId: 'key-1', provider: 'jupiter', operation: tool.id, runId: 'run-1', status: 'success' }]);
  assert.equal(runClient.jupiter.configured, true);
  assert.deepEqual(await runClient.jupiter.getToken('mint', { toolId: 'pb.solana.token_safety' }), { data: 'token', meta: {} });
  assert.equal(reserved.at(-1).operation, 'pb.solana.token_safety');
  reserved.length = 1;

  access.jupiter.configured = false;
  await assert.rejects(runClient.jupiter.getQuote({}, { toolId: tool.id }), { code: 'MANAGED_PROVIDER_UNAVAILABLE' });
  assert.equal(reserved.length, 1);
});

test('the proposed rate card prices both new tools and keeps every launch price', () => {
  const launch = parseRateCard(readFileSync(new URL('../config/launch-rate-card.json', import.meta.url), 'utf8'));
  const proposed = parseRateCard(readFileSync(new URL('../config/rate-card-proposed-2026-12-07.json', import.meta.url), 'utf8'));
  for (const [toolId, price] of launch.prices) assert.equal(proposed.prices.get(toolId), price);
  assert.equal(proposed.prices.get('cn.solana.jupiter_quote_check'), 18_000);
  assert.equal(proposed.prices.get('cn.crypto.daily_market_recap'), 15_000);
});

test('jupiter client decodes a recorded live quote whose route omits fee fields', async () => {
  const body = readFileSync(new URL('./fixtures/jupiter-quote-sol-usdc.json', import.meta.url), 'utf8');
  const client = new JupiterClient({ baseUrl: 'https://lite-api.jup.ag/swap/v1', fetchImpl: async () => new Response(body, { status: 200 }) });
  const { data } = await client.getQuote({ inputMint: SOL, outputMint: USDC, amount: '100000000', slippageBps: 50 });
  assert.equal(data.outAmount, '6252167');
  assert.equal(data.otherAmountThreshold, '6220907');
  assert.equal(data.priceImpactPct, 0);
  assert.deepEqual([data.route[0].label, data.route[0].feeAmount, data.route[0].percent], ['Hadron', null, 100]);
});

test('workspace quotes and prices share the operator request budget and each attempt is metered once', async () => {
  const times = [], attempts = [];
  const jupiter = new JupiterClient({
    apiKey:'fixture', requestsPerSecond:10,
    fetchImpl: async url => {
      times.push(performance.now());
      return Response.json(url.pathname.endsWith('/quote') ? jupiterBody() : {});
    },
  });
  const gateway = createGateway({
    client:{jupiter}, access:{jupiter:{enabled:true,configured:true}},
    store:{
      reserveCall(row) { attempts.push(row); return row; },
      finishCall(row,{status}) { row.status=status; },
    },
  });
  const quote = { inputMint:SOL, outputMint:USDC, amount:'100000000', slippageBps:50 };
  await Promise.all([
    gateway.clientForRun('a','1').jupiter.getQuote(quote,{toolId:'sale'}),
    gateway.clientForRun('b','2').jupiter.getPrices([SOL],{toolId:'price'}),
    gateway.clientForRun('a','1').jupiter.getQuote(quote,{toolId:'sale'}),
  ]);
  assert.deepEqual(attempts.map(a=>[a.runId,a.operation,a.status]),[
    ['1','sale','success'],['2','price','success'],['1','sale','success'],
  ]);
  assert.equal(times.length,3);
  assert.ok(times.at(-1)-times[0]>=190);
});

test('Jupiter cooldown rejects queued calls before quota reservation and does not invent a missing route',async()=>{
  let calls=0, reservations=0;
  const jupiter = new JupiterClient({
    apiKey:'fixture', requestsPerSecond:1, timeoutMs:2500,
    fetchImpl: async () => {
      calls++;
      return new Response('{}',{status:429,headers:{'Retry-After':'60'}});
    },
  });
  const gateway=createGateway({
    client:{jupiter}, access:{jupiter:{enabled:true,configured:true}},
    store:{ reserveCall(){ reservations++; }, finishCall(){} },
  });
  const client=gateway.clientForRun('a','1').jupiter;
  const results=await Promise.allSettled([
    client.getQuote({inputMint:SOL,outputMint:USDC,amount:'100000000',slippageBps:50}),
    client.getToken(SOL), client.getLendTokens(), client.getPrices([SOL]),
  ]);
  assert.equal(calls,1);
  assert.equal(reservations,1);
  for(const result of results)assert.equal(result.reason.code,'JUPITER_RATE_LIMITED');
});

test('direct local Jupiter calls also share the cooldown without a workspace gateway',async()=>{
  let calls=0;
  const direct=new JupiterClient({
    apiKey:'fixture',requestsPerSecond:1,
    fetchImpl:async()=>{calls++;return new Response('{}',{status:429,headers:{'Retry-After':'30'}});},
  });
  await assert.rejects(direct.getPrices([SOL]),{code:'JUPITER_RATE_LIMITED'});
  await assert.rejects(direct.getQuote({inputMint:SOL,outputMint:USDC,amount:'100000000',slippageBps:50}),{code:'JUPITER_RATE_LIMITED'});
  assert.equal(calls,1);
});

test('unknown Jupiter error codes cannot echo a key or provider body', async () => {
  const client = new JupiterClient({
    apiKey:'private-fixture',
    fetchImpl: async()=>Response.json({errorCode:'private-fixture'},{status:401}),
  });
  await assert.rejects(client.getQuote({inputMint:SOL,outputMint:USDC,amount:'100000000',slippageBps:50}),error=>{
    assert.equal(error.code,'JUPITER_AUTH_ERROR');
    assert.doesNotMatch(JSON.stringify(error)+error.message,/private-fixture/);
    return true;
  });
});
