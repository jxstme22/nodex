import { AppError } from '../errors.mjs';
import { WSOL, pubkeyBytes } from '../solana-programs.mjs';
import { compareNumbers, compareValues, number, round } from './contract.mjs';
import { attempt, jupiterReady, readOnchain, skipped } from './sources.mjs';
import { arrayIndices, binArrayAddress, decodeDlmmPair, decodeDlmmPosition, inventory, readBins, solPair } from './dlmm-state.mjs';
import { sol } from './dlmm-scenarios.mjs';

const CG = '/onchain/networks/solana';
const mint = x => typeof x === 'string' && x.startsWith('solana_') ? x.slice(7) : null;
const accountMap = response => new Map((response.data?.accounts ?? []).map(a => [a.address, a]));
const validAddress = a => typeof a === 'string' && a.length <= 44 && pubkeyBytes(a);
const positiveU64 = v => typeof v === 'string' && /^[1-9]\d{0,19}$/.test(v) && BigInt(v) < (1n << 64n);

// Only apply the failure boundary to a provider request. Parsing, inventory
// and pricing bugs should still surface as ordinary programming errors.
async function validatedRead(provider, invoke, valid) {
  let response;
  try {
    response = await invoke();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('Upstream request failed.', { status: 502, code: provider + '_REQUEST_FAILED' });
  }
  if (!valid(response?.data)) throw new AppError('Invalid upstream result.', {
    status: 502, code: provider + '_INVALID_RESPONSE', details: response?.meta,
  });
  return response;
}

function marketRead(client, id, toolId, path, single = false) {
  const source = { id, provider: 'coingecko' };
  if (typeof client.get !== 'function') return skipped(source, 'not_configured');
  return attempt(source, () => validatedRead('COINGECKO', () => client.get(CG + path, {}, { toolId }),
    body => single ? body?.data === null || typeof body?.data?.attributes?.address === 'string' : Array.isArray(body?.data)),
  { missingCodes: ['COINGECKO_NOT_FOUND', 'COINGECKO_NO_DATA'] });
}

export function poolInfo(pool) {
  const attrs = pool?.attributes;
  const base = mint(pool?.relationships?.base_token?.data?.id);
  const quote = mint(pool?.relationships?.quote_token?.data?.id);
  const poolAddress = attrs?.address;
  if (![poolAddress, base, quote].every(validAddress) || base === quote ||
    pool.id !== 'solana_' + poolAddress || pool.relationships?.dex?.data?.id !== 'meteora' ||
    (base !== WSOL && quote !== WSOL)) return null;
  const solPrice = number(quote === WSOL ? attrs.base_token_price_quote_token : attrs.quote_token_price_base_token);
  return {
    poolAddress, name: typeof attrs.name === 'string' ? attrs.name.slice(0, 64) : 'DLMM / SOL',
    tokenAddress: quote === WSOL ? base : quote, solPrice: solPrice > 0 ? solPrice : null,
    volume15mUsd: number(attrs.volume_usd?.m15), reserveUsd: number(attrs.reserve_in_usd),
  };
}

export async function readMarket(client, toolId, input) {
  const path = input.poolAddress ? '/pools/' + input.poolAddress :
    input.tokenAddress ? '/tokens/' + input.tokenAddress + '/pools' : '/dexes/meteora/pools';
  const page = await marketRead(client, 'pool-market', toolId, path, Boolean(input.poolAddress));
  const value = page.data?.data;
  const rows = input.poolAddress ? [value] : Array.isArray(value) ? value.slice(0, 20) : [];
  const valid = rows.map(poolInfo).filter(pool => pool && (!input.poolAddress || pool.poolAddress === input.poolAddress) &&
    (!input.tokenAddress || pool.tokenAddress === input.tokenAddress || input.tokenAddress === WSOL));
  const markets = [...new Map(valid.map(m => [m.poolAddress, m])).values()].slice(0, input.limit ?? 1);
  return { coverage: page.coverage, markets, examined: rows.filter(Boolean).length };
}

// First learn the mints and array indices. Re-read all state in one slot to
// prevent combining a new active ID with stale bin quantities or position shares.
export async function readStates(client, toolId, keys, positionAddress) {
  const fetch = (id, addresses, length, minSlot = 0) => {
    const requested = [...new Set(addresses)];
    return readOnchain(client, { id }, () => validatedRead('SOLANA_RPC',
      () => client.solana.getAccounts(requested, { length }, { toolId }),
      data => Number.isSafeInteger(data?.slot) && data.slot >= minSlot &&
        Array.isArray(data.accounts) && data.accounts.length === requested.length &&
        requested.every((address, i) => {
          const row = data.accounts[i];
          return row?.address === address && (row.slot === undefined || row.slot === data.slot) &&
            (row.exists === false || (row.exists === true && typeof row.owner === 'string' &&
              typeof row.executable === 'boolean' && row.data instanceof Uint8Array && row.data.length <= length));
        })));
  };
  const start = positionAddress ? [...keys, positionAddress] : keys;
  const initial = await fetch('dlmm-pairs', start, positionAddress ? 8120 : 152);
  const lookup = accountMap(initial);
  const firstPosition = positionAddress ? decodeDlmmPosition(lookup.get(positionAddress)) : null;
  const pairs = keys.map(key => decodeDlmmPair(lookup.get(key))).filter(pair => pair && [pair.mintX, pair.mintY].includes(WSOL));
  const list = pairs.flatMap(pair => [
    pair.mintX, pair.mintY, ...arrayIndices(pair, firstPosition?.poolAddress === pair.poolAddress ? firstPosition : null)
      .map(index => binArrayAddress(pair.poolAddress, index)),
  ]);
  const states = new Map();
  if (!list.length) return { coverage: [initial.coverage], states };
  const full = await fetch('dlmm-state', [...start, ...list], 10136, initial.data.slot);
  const accounts = accountMap(full);
  const position = positionAddress ? decodeDlmmPosition(accounts.get(positionAddress)) : null;
  for (const key of keys) {
    const pair = solPair(decodeDlmmPair(accounts.get(key)), accounts);
    if (!pair) continue;
    const bound = position?.poolAddress === key ? position : null;
    const bins = readBins(pair, accounts, bound);
    const active = inventory(pair, bins.get(pair.activeId));
    const activeLiquiditySol = active ? sol(active.token * pair.spot + active.sol) : null;
    states.set(key, { pair, position: bound, activeLiquiditySol, bins, slot: full.data.slot });
  }
  return { states, coverage: [initial.coverage, full.coverage] };
}

export function corroborate(key, market, pair) {
  return [
    compareValues('dlmm_token_mint', { 'pool-market': market?.tokenAddress ?? null, 'dlmm-state': pair?.tokenAddress ?? null }, { subject: key }),
    compareNumbers('dlmm_sol_per_token', { 'pool-market': market?.solPrice ?? null, 'dlmm-state': pair?.spot ?? null },
      { tolerancePct: 5, subject: key, note: 'CoinGecko pool price and the on-chain active bin can be sampled at different times.' }),
  ];
}

function tradeFlow(market, pair, page, end) {
  const recent = end - 900_000;
  const windows = Array.from({ length: 3 }, () => ({ buys: 0, sells: 0, volumeUsd: 0 }));
  const token = market.tokenAddress;
  let omitted = 0;
  let oldest = Infinity;
  const swaps = [];
  const seen = new Set();
  for (const row of page.slice(0, 300)) {
    const r = row?.attributes;
    const time = typeof r?.block_timestamp === 'string' ? Date.parse(r.block_timestamp) : NaN;
    const volume = number(r?.volume_in_usd);
    const buy = r?.to_token_address === token && r?.from_token_address === WSOL;
    const sell = r?.from_token_address === token && r?.to_token_address === WSOL;
    const sold = number(r?.from_token_amount);
    const received = number(r?.to_token_amount);
    const price = buy ? sold / received : received / sold;
    if (!Number.isFinite(time) || time > end || !(buy || sell) || typeof row?.id !== 'string' || !row.id || seen.has(row.id) ||
      !(volume > 0 && volume <= 1e18) || !(sold > 0 && received > 0) ||
      !Number.isFinite(price) || price <= 0 || r?.is_anomalous === true) {
      omitted++;
      continue;
    }
    seen.add(row.id);
    oldest = Math.min(oldest, time);
    if (time < recent) continue;
    const interval = windows[Math.min(2, Math.floor((time - recent) / 300_000))];
    interval[buy ? 'buys' : 'sells']++;
    interval.volumeUsd += volume;
    swaps.push({ time, buy, volume, price });
  }
  swaps.sort((a, b) => a.time - b.time);
  const volume = swaps.reduce((s, r) => s + r.volume, 0);
  const largest = Math.max(0, ...swaps.map(row => row.volume));
  // Trade prices include fees and slippage, so flips around the current mark
  // are just a proxy. They cannot establish which exact bins earned fees.
  const side = new Map();
  for (const row of swaps) {
    const sign = Math.sign(row.price - pair.spot);
    side.set(row.time, side.has(row.time) && side.get(row.time) !== sign ? 0 : sign);
  }
  const signs = [...side.values()].filter(Boolean);
  const crossings = signs.slice(1).filter((s, i) => s !== signs[i]).length;
  return {
    swaps: swaps.length, volumeUsd: round(volume, 4), largestTradePct: volume > 0 ? round(largest * 100 / volume) : null,
    activeWindows: windows.filter(w => w.volumeUsd > 0).length,
    twoWayWindows: windows.filter(w => w.buys && w.sells).length,
    priceCrossingProxy: crossings, omitted, truncated: page.length >= 300 && oldest > recent,
    baseFeeEstimateUsd: round(volume * pair.baseFeeBps / 10000, 6),
    windows: windows.map(w => ({ ...w, baseFeeEstimateUsd: round(w.volumeUsd * pair.baseFeeBps / 10000, 6), volumeUsd: round(w.volumeUsd, 4) })),
    windowEnd: new Date(end).toISOString(),
  };
}

export async function readFlow(client, toolId, market, pair, index) {
  const page = await marketRead(client, 'recent-swaps-' + index, toolId, '/pools/' + market.poolAddress + '/trades');
  if (!page.data) return { coverage: page.coverage, flow: null };
  const end = Date.parse(page.meta?.fetchedAt);
  return { coverage: page.coverage, flow: tradeFlow(market, pair, page.data.data, Number.isFinite(end) ? end : Date.now()) };
}

export async function quoteExit(client, toolId, pair, tokens, id, exactPositionRaw) {
  // Position principals already have exact atomic quantities. Never rebuild
  // these from display-rounded token balances.
  const raw = Math.floor(tokens * 10 ** pair.tokenDecimals);
  const amount = exactPositionRaw ?? (Number.isSafeInteger(raw) ? String(raw) : null);
  const source = { provider: 'jupiter', id, toolId: 'cn.solana.jupiter_quote_check' };
  const reason = !positiveU64(amount) ? 'quantity_out_of_precision'
    : !jupiterReady(client) || typeof client.jupiter.getQuote !== 'function' ? 'not_configured' : null;
  const request = { inputMint: pair.tokenAddress, outputMint: WSOL, amount, slippageBps: 100 };
  const result = reason ? skipped(source, reason) : await attempt(source,
    () => validatedRead('JUPITER', () => client.jupiter.getQuote(request, { toolId }),
      q => q?.inputMint === pair.tokenAddress && q.outputMint === WSOL && (q.inAmount ?? q.amount) === amount &&
        positiveU64(q.outAmount) && positiveU64(q.otherAmountThreshold) && q.slippageBps === 100 &&
        BigInt(q.otherAmountThreshold) <= BigInt(q.outAmount)),
    { missingCodes: ['JUPITER_NO_ROUTE'] });
  const out = result.data;
  const priceSol = Number(amount) / 10 ** pair.tokenDecimals * pair.spot;
  const received = out ? Number(out.outAmount) / 1e9 : null;
  const quote = out ? { status: 'quoted', tokenRaw: amount, solOut: received, markSol: sol(priceSol),
    minimumSol: Number(out.otherAmountThreshold) / 1e9, differenceBps: round((received / priceSol - 1) * 10000),
    fetchedAt: result.coverage.fetchedAt } :
    { status: result.coverage.status === 'unavailable' ? 'no_route' : 'unavailable' };
  return { coverage: result.coverage, quote };
}
