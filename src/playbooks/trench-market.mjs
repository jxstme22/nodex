import { AppError } from '../errors.mjs';
import { encodeBase58, SOLANA_SIGNATURE } from '../solana-client.mjs';
import { associatedTokenAddress, pubkeyBytes, TOKEN_PROGRAMS, WSOL } from '../solana-programs.mjs';
import { compareValues, invalid, number, round, signal } from './contract.mjs';
import { attempt, readAccounts, readQuote, skipped } from './sources.mjs';

export const CG = '/onchain/networks/solana';
export const key = (v) => typeof v === 'string' && v.length >= 32 && v.length <= 44 && !!pubkeyBytes(v);
export const iso = (ms) => new Date(ms).toISOString();
export const rows = (values) => Object.entries(values).map(([label, value]) => ({ label, value: String(value ?? 'Unknown') }));
export const rawUnits = (v) => typeof v === 'string' && /^(0|[1-9]\d{0,19})$/.test(v) && BigInt(v) < 2n ** 64n;
export function rawPosition(v) {
  if (!rawUnits(v) || v === '0') throw invalid('amountRaw must be a positive u64 decimal string in the token’s smallest units.');
  return v;
}

export function decimal(raw, places) {
  if (raw === null || !Number.isInteger(places) || places < 0 || places > 255) return null;
  if (!places) return raw;
  const s = raw.padStart(places + 1, '0');
  return (s.slice(0, -places) + '.' + s.slice(-places)).replace(/\.?0+$/, '');
}

function identity(row, field) {
  const id = row?.relationships?.[field]?.data?.id;
  return typeof id === 'string' && id.startsWith('solana_') && key(id.slice(7)) ? id.slice(7) : null;
}

export function decodePool(row) {
  const a = row?.attributes;
  const mint = identity(row, 'base_token'), quoteMint = identity(row, 'quote_token');
  if (!mint || !quoteMint || mint === quoteMint || !key(a?.address) || row.id !== 'solana_' + a.address) return null;
  const label = typeof a.name === 'string' ? a.name.replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 64) : mint;
  const dex = row?.relationships?.dex?.data?.id;
  return {
    mint, quoteMint, poolAddress: a.address, label, venue: typeof dex === 'string' ? dex.slice(0, 64) : null,
    reserveUsd: number(a.reserve_in_usd), priceUsd: number(a.base_token_price_usd),
    createdAt: Number.isFinite(Date.parse(a.pool_created_at)) ? iso(Date.parse(a.pool_created_at)) : null,
  };
}

export function readList(client, toolId, id, path, params, { trades = false } = {}) {
  return attempt({ id, provider: 'coingecko' }, async () => {
    const { data, meta } = await client.get(path, params, { toolId });
    if (!Array.isArray(data?.data)) {
      throw new AppError('Invalid CoinGecko list.', { status: 502, code: 'COINGECKO_INVALID_RESPONSE', details: meta });
    }
    if (trades) return { data: data.data.slice(0, 300), meta };
    const pools = data.data.slice(0, 20).map(decodePool).filter(Boolean);
    if (data.data.length && !pools.length) {
      throw new AppError('No valid Solana pairs in the response.', { status: 502, code: 'COINGECKO_INVALID_RESPONSE', details: meta });
    }
    return { data: pools, meta };
  });
}

export function readPools(client, toolId, mint) {
  return readList(client, toolId, 'markets', `${CG}/tokens/${mint}/pools`, { include: 'base_token,quote_token', page: 1 });
}

// Never subtract a mixed route's two legs to attribute a buy or sale to its fee payer.
// Restrict participation counts to single-leg, non-anomalous records with valid token direction.
export async function readTape(client, toolId, pool, id, at) {
  const result = await readList(client, toolId, id, `${CG}/pools/${pool.poolAddress}/trades`,
    { token: 'base', include_anomalous: true }, { trades: true });
  const records = result.data ?? [];
  const frequency = new Map();
  for (const row of records) {
    const hash = row?.attributes?.tx_hash;
    frequency.set(hash, (frequency.get(hash) ?? 0) + 1);
  }
  const rows = [], observedBuys = [];
  let malformed = 0, oldest = Infinity, mixed = 0, anomalous = 0, latestExcluded = -Infinity;
  for (const record of records) {
    const a = record?.attributes;
    const time = Date.parse(a?.block_timestamp), buy = a?.kind === 'buy';
    const volume = number(a?.volume_in_usd), price = number(buy ? a?.price_to_in_usd : a?.price_from_in_usd);
    if (!Number.isFinite(time) || volume === null || volume < 0 || !Number.isSafeInteger(a?.block_number)
        || !SOLANA_SIGNATURE.test(a?.tx_hash) || !key(a.tx_from_address)
        || (!buy && a.kind !== 'sell') || a[buy ? 'to_token_address' : 'from_token_address'] !== pool.mint
        || a[buy ? 'from_token_address' : 'to_token_address'] !== pool.quoteMint) {
      malformed++;
      continue;
    }
    oldest = Math.min(oldest, time);
    if (time >= at) continue;
    if (buy) observedBuys.push({ time, sender: a.tx_from_address });
    if (frequency.get(a.tx_hash) > 1 || a.is_anomalous === true) {
      latestExcluded = Math.max(latestExcluded, time);
      if (a.is_anomalous === true) anomalous++;
      else mixed++;
      continue;
    }
    rows.push({ time, buy, volume, price, slot: a.block_number, sender: a.tx_from_address, signature: a.tx_hash });
  }
  rows.sort((a, b) => a.time - b.time || a.slot - b.slot);
  const capped = records.length === 300;
  return {
    coverage: result.coverage, rows, observedBuys, missing: !result.data,
    hasExcludedSince: (time) => latestExcluded >= time,
    quality: { records: records.length, capped, malformed, multiLegExcluded: mixed, anomalousExcluded: anomalous,
      earliestRecordAt: Number.isFinite(oldest) ? iso(oldest) : null },
    startsAfter: (time) => !result.data || !!malformed || time < at - 86_400_000 || (capped && oldest >= time),
  };
}

// A reported buy-side address may be an intermediary. An associated-account balance
// verifies only current inventory at that address. Transfers can change it after the buy.
export async function sampleHolders(client, toolId, id, mint, wallets) {
  const token = mint?.address, program = mint?.program;
  if (!key(token) || !TOKEN_PROGRAMS.has(program) || !wallets.length) return { balances: [], slot: null };
  const owners = [...new Set(wallets)].slice(0, 10);
  const accounts = owners.map((owner) => associatedTokenAddress(owner, token, program));
  const r = await readAccounts(client, accounts, { length: 109 }, toolId, id);
  const balances = owners.map((owner, i) => {
    const item = r.data?.accounts[i];
    const bytes = item?.data;
    const valid = item?.exists && !item.executable && item.owner === program && item.address === accounts[i]
      && bytes?.length >= 109 && encodeBase58(bytes.subarray(0, 32)) === token
      && encodeBase58(bytes.subarray(32, 64)) === owner && [1, 2].includes(bytes[108]);
    return {
      owner, account: accounts[i], amountRaw: valid ? Buffer.from(bytes).readBigUInt64LE(64).toString() : null,
      state: valid ? bytes[108] === 2 ? 'frozen' : 'initialized' : item?.exists === false ? 'absent' : 'unknown',
    };
  });
  return { coverage: r.coverage, slot: r.data?.slot ?? null, balances };
}

export async function verifyTrades(client, toolId, id, trades, subject) {
  const list = [...new Map(trades.map((t) => [t.signature, t])).values()].slice(-256);
  if (!list.length) return { verified: 0, checks: [] };
  const identity = { id, provider: 'solana' };
  const r = client.solana?.getSignatureStatuses
    ? await attempt(identity, () => client.solana.getSignatureStatuses(list.map((x) => x.signature), { toolId }))
    : skipped(identity, 'not_configured');
  const statuses = new Map((r.data?.statuses ?? []).map((x) => [x.signature, x]));
  const verified = list.filter((x) => {
    const status = statuses.get(x.signature);
    return status?.slot === x.slot && status.outcome === 'succeeded' && status.confirmationStatus === 'finalized';
  }).length;
  const checks = [compareValues('finalizedTradeSlots', { coingecko: list.length, solana: r.data ? verified : null },
    { subject, note: 'Recent signatures with matching Solana slots, successful execution and finality.' })];
  return { verified, checks, coverage: r.coverage };
}

export async function sale(client, toolId, token, amountRaw, slippageBps, id) {
  const request = { inputMint: token, outputMint: WSOL, amount: amountRaw, slippageBps };
  const quote = await readQuote(client, request, toolId, id);
  const { data, coverage } = quote;
  const at = coverage.fetchedAt;
  const valid = data && data.inputMint === token && data.outputMint === WSOL && data.inAmount === amountRaw
    && data.swapMode === 'ExactIn' && data.slippageBps === slippageBps && rawUnits(data.outAmount)
    && rawUnits(data.otherAmountThreshold) && BigInt(data.otherAmountThreshold) <= BigInt(data.outAmount)
    && data.outAmount !== '0' && Array.isArray(data.route) && data.route.length > 0
    && Number.isFinite(data.priceImpactPct * 100) && Number.isFinite(data.priceImpactPct);
  const age = Date.now() - Date.parse(at);
  const status = !valid ? coverage.status === 'unavailable' ? 'no_route' : 'unavailable'
    : !Number.isFinite(age) || age < -5_000 || age > 30_000 ? 'stale' : 'quoted';
  return {
    coverage, value: {
      amountRaw, status, fetchedAt: at ?? null, slippageBps,
      solOut: valid ? decimal(data.outAmount, 9) : null, minimumSol: valid ? decimal(data.otherAmountThreshold, 9) : null,
      priceImpactPct: valid ? round(data.priceImpactPct * 100, 6) : null,
      route: valid ? data.route.map(({ label }) => label).filter(Boolean) : [],
    },
  };
}

export function quoteSignal(quote, id) {
  const severity = quote.status === 'no_route' ? 'critical' : quote.status !== 'quoted' ? 'unknown'
    : quote.minimumSol === '0' || Math.abs(quote.priceImpactPct) >= 10 ? 'critical' : Math.abs(quote.priceImpactPct) >= 3 ? 'warning' : 'ok';
  const title = quote.status === 'quoted'
    ? `Jupiter estimates ${quote.solOut} SOL with ${quote.priceImpactPct}% impact and a ${quote.minimumSol} SOL minimum.`
    : quote.status === 'no_route' ? 'Jupiter found no route for this size.' : 'A fresh sale quote is unavailable.';
  return signal({ id, severity, title, core: true, sources: [id], value: quote.status });
}
