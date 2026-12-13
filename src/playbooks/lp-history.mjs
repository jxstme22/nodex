import { AppError } from '../errors.mjs';
import { SOLANA_SIGNATURE } from '../solana-client.mjs';
import { decodeMintDecimals, PROGRAMS, pubkeyBytes, WSOL } from '../solana-programs.mjs';
import { compareNumbers, ensureKeys, FORMAT_SCHEMA, invalid, number, playbookResult, readFormat, signal } from './contract.mjs';
import { attempt, readJupiterPrices, skipped } from './sources.mjs';
import { decodeDlmmPair } from './dlmm-state.mjs';
import { historyTransaction } from './lp-history-events.mjs';
import { assemblePositions, compareHold, findResets, matchesIndex } from './lp-history-accounting.mjs';

const REPLAY = 'pb.solana.lp_session';
const FEES = 'pb.solana.fees_vs_hold';
const WALLET = 'vjyJ2fX8UKJyNZu8ZM9dvzdzjKdsHFGsYVNuDarnhYR';
export const LP_HISTORY_EXAMPLES = {
  [REPLAY]: { wallet: WALLET },
  [FEES]: { wallet: WALLET },
};
const key = { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' };
const inputSchema = {
  type: 'object', additionalProperties: false, required: ['wallet'],
  properties: { wallet: key, position: key, pool: key, limit: { type: 'integer', minimum: 1, maximum: 12, default: 8 }, format: FORMAT_SCHEMA },
};
const unique = xs => [...new Set(xs)];

function parameters(input) {
  ensureKeys(input, Object.keys(inputSchema.properties));
  for (const name of ['wallet', 'pool', 'position']) {
    const value = input[name];
    if (name !== 'wallet' && value === undefined) continue;
    if (typeof value !== 'string' || value.length > 44 || !pubkeyBytes(value)) throw invalid('Provide a valid Solana ' + name + ' address.');
  }
  const { wallet, position, pool, limit = 8 } = input;
  if (!Number.isInteger(limit) || limit < 1 || limit > 12) throw invalid('limit must be an integer from 1 to 12.');
  return { wallet, ...(position && { position }), ...(pool && { pool }), limit, format: readFormat(input.format) };
}

async function limited(items, callback) {
  const results = [];
  for (let i = 0; i < items.length; i += 3) {
    results.push(...await Promise.all(items.slice(i, i + 3).map((x, j) => callback(x, i + j))));
    // Avoid pounding an unavailable archive for the remainder of a page.
    if (results.slice(i).every(r => r.coverage.status === 'failed')) break;
  }
  return results;
}

// Treat an invalid page as a coverage gap. Dropping a bad reference could
// incorrectly turn a partial position history into a complete benchmark.
function validReferences(rows, limit) {
  if (!Array.isArray(rows) || rows.length > limit) return false;
  const signatures = new Set();
  let prior = Infinity;
  for (const ref of rows) {
    if (typeof ref?.signature !== 'string' || !SOLANA_SIGNATURE.test(ref.signature) ||
        signatures.has(ref.signature) || !Number.isSafeInteger(ref.slot) || ref.slot <= 0 || ref.slot > prior ||
        ref.err === undefined || (ref.confirmationStatus != null && ref.confirmationStatus !== 'finalized') ||
        (ref.blockTime != null && (!Number.isSafeInteger(ref.blockTime) || ref.blockTime <= 0 || ref.blockTime > 253402300799))) return false;
    signatures.add(ref.signature);
    prior = ref.slot;
  }
  return true;
}

function validAccounts(rows, requested, length) {
  return Array.isArray(rows) && rows.length === requested.length && requested.every((address, i) => {
    const row = rows[i];
    return row?.address === address && (row.exists === false ||
      (row.exists === true && typeof row.owner === 'string' && typeof row.executable === 'boolean' &&
        row.data instanceof Uint8Array && row.data.length <= length));
  });
}

function solana(client, method, id, ...args) {
  const source = { provider: 'solana', id };
  if (typeof client.solana?.[method] !== 'function') return skipped(source, 'not_configured');
  return attempt(source, async () => {
    const response = await client.solana[method](...args);
    const data = response?.data;
    if (data == null || (method === 'getSignaturesForAddress' && !validReferences(data, args[1].limit)) ||
        (method === 'getAccounts' && !validAccounts(data.accounts, args[0], args[1].length))) {
      throw new AppError('Solana RPC returned an invalid history response.', {
        code: 'SOLANA_RPC_INVALID_RESPONSE', status: 502, details: response?.meta,
      });
    }
    return response;
  }, { missingCodes: ['SOLANA_RPC_INVALID_RESPONSE'] });
}

async function readActivity(client, toolId, subject) {
  const { position, wallet, limit } = subject;
  const history = await solana(client, 'getSignaturesForAddress', 'history', position ?? wallet, { limit: limit + 1, toolId });
  const index = history.data ?? [];
  const truncated = index.length > limit;
  const recent = index.slice(0, limit);
  const successful = recent.filter(ref => ref.err === null).reverse();
  const reads = await limited(successful, (ref, i) =>
    solana(client, 'getTransaction', 'transaction-' + (i + 1), ref.signature, { toolId }));
  const txs = reads.map((r, i) => historyTransaction(r.data, successful[i])).filter(Boolean);
  const { positions, events, unattributed } = assemblePositions(txs, subject);
  const verification = position ? [] : await limited(positions.slice(0, 4), (p, i) =>
    solana(client, 'getSignaturesForAddress', 'position-history-' + (i + 1), p.position, { limit: 13, toolId }));
  for (const [i, p] of positions.entries()) {
    const rows = position ? index : verification[i]?.data;
    const uncertain = txs.some(tx => tx.uncertain && tx.events.some(e => e.position === p.position));
    p.completeHistory = !uncertain && rows?.length <= 12 && matchesIndex(rows, events.filter(e => e.position === p.position)) || false;
  }
  const gaps = [];
  if (!history.data) gaps.push('History unavailable');
  if (txs.length !== successful.length || txs.some(tx => tx.uncertain)) gaps.push('Missing or unsupported transactions');
  if (truncated) gaps.push('History truncated to the requested window');
  if (unattributed) gaps.push('Ambiguous position ownership or history');
  if (events.length > 64) gaps.push('Event display limit exceeded');
  return {
    positions, events, txs, unattributed, gaps, truncated,
    coverage: [history, ...reads, ...verification].map(r => r.coverage),
    inspected: txs.length, failedTransactions: recent.length - successful.length,
  };
}

// Accept ordinary SPL and Token-2022 mints with only metadata pointer (18)
// and token metadata (19). Never price a truncated or unsupported TLV stream.
function valuationDecimals(account) {
  if (!account?.exists || account.executable !== false || !(account.data instanceof Uint8Array)) return null;
  const bytes = Buffer.from(account.data);
  if (account.owner === PROGRAMS.token) return bytes.length === 82 ? decodeMintDecimals(bytes) : null;
  if (account.owner !== PROGRAMS.token2022 || bytes.length >= 1024) return null;
  if (bytes.length === 82) return decodeMintDecimals(bytes);
  if (bytes.length < 166 || bytes[165] !== 1) return null;
  const seen = new Set();
  for (let offset = 166; offset < bytes.length;) {
    if (offset + 4 > bytes.length) return null;
    const type = bytes.readUInt16LE(offset);
    const length = bytes.readUInt16LE(offset + 2);
    if (seen.has(type) || (type !== 18 && type !== 19) || (type === 18 && length !== 64)) return null;
    seen.add(type);
    offset += 4 + length;
    if (offset > bytes.length) return null;
  }
  return decodeMintDecimals(bytes);
}

async function valuationSources(client, toolId, positions) {
  const pools = unique(positions.map(p => p.pool));
  const coverage = [];
  const byPool = new Map();
  if (pools.length) {
    const pairs = await solana(client, 'getAccounts', 'pairs', pools, { length: 152, toolId }, { toolId });
    coverage.push(pairs.coverage);
    for (const account of pairs.data?.accounts ?? []) {
      const pair = decodeDlmmPair(account);
      if (pair && pools.includes(pair.poolAddress)) byPool.set(pair.poolAddress, pair);
    }
  }
  const mints = unique([WSOL, ...[...byPool.values()].flatMap(p => [p.mintX, p.mintY])]);
  const cgSource = { id: 'coingecko-price', provider: 'coingecko', toolId: 'cg.onchain.token_price' };
  const [cg, jup, raw] = await Promise.all([
    client.get ? attempt(cgSource,
      () => client.get('/onchain/simple/networks/solana/token_price/' + mints.join(','), {}, { toolId })) :
      skipped(cgSource, 'not_configured'),
    readJupiterPrices(client, mints, toolId),
    // Keep the independent SOL price comparison, but without a decoded
    // pair there is no inventory to value and no mint decimals to verify.
    byPool.size ? solana(client, 'getAccounts', 'mint-accounts', mints, { length: 1024, toolId }, { toolId }) : null,
  ]);
  coverage.push(cg.coverage, jup.coverage);
  if (raw) coverage.push(raw.coverage);
  const checks = [];
  const marks = new Map();
  for (const mint of mints) {
    const j = jup.data?.get(mint);
    const a = number(cg.data?.data?.attributes?.token_prices?.[mint]);
    const b = j?.priced ? number(j.usdPrice) : null;
    const checked = compareNumbers('priceUsd', {
      coingecko: a > 0 ? a : null, jupiter: b > 0 ? b : null,
    }, { tolerancePct: 5, subject: mint, note: 'Current USD marks for the same token units.' });
    checks.push(checked);
    const account = raw?.data?.accounts?.find(item => item.address === mint);
    const decimals = valuationDecimals(account);
    if (checked.agree && decimals !== null && decimals <= 18 && (mint !== WSOL || decimals === 9) &&
        (j?.decimals == null || j.decimals === decimals)) marks.set(mint, { decimals, priceUsd: a, jupiterUsd: b });
  }
  return { checks, coverage, marks, byPool };
}

async function run(def, client, subject, format) {
  const activity = await readActivity(client, def.id, subject);
  const { positions, events, txs, gaps, truncated, inspected, failedTransactions, unattributed } = activity;
  const { checks, coverage: pricing, byPool, marks } = await valuationSources(client, def.id, positions);
  const coverage = [...activity.coverage, ...pricing];
  const resets = findResets(positions);
  const comparison = compareHold({ txs, positions, events, byPool, marks, gaps });
  // Busy wallets typically have a truncated index. Only a fully verified
  // position can be assessed separately, and it cannot stand for the wallet.
  const positionComparisons = !comparison.comparable && !subject.position && events.length <= 64 ?
    positions.filter(p => p.completeHistory).map(p => ({
      position: p.position,
      comparison: compareHold({ txs, positions: [{ ...p }], events: events.filter(e => e.position === p.position),
        byPool, marks, gaps: [] }),
    })).filter(row => row.comparison.comparable) : [];
  const signals = [];
  if (positions.some(p => !p.vaultsReconciled)) signals.push(signal({
    id: 'lp_vault_coverage', severity: 'unknown', core: true, sources: ['history', 'pairs'],
    title: 'Vault balances could not verify all reported deposits, withdrawals and fee claims.',
  }));
  const historyOk = !gaps.length && !truncated && positions.length > 0 && positions.every(p => p.completeHistory);
  signals.push(signal({
    id: 'lp_history_coverage', severity: historyOk ? 'ok' : 'unknown', core: true,
    title: historyOk ? 'Position histories match their finalized openings and closes.' :
      'Only the inspected window is known. Missing events or an open position can change the result.',
    value: { inspected, truncated, unattributed, gaps }, sources: ['history'],
  }));
  if (resets.length) signals.push(signal({
    id: 'lp_quick_return', severity: 'info', sources: ['history'], value: resets.length,
    title: 'The same wallet opened another position in the same pool within two minutes of closing.',
  }));
  if (checks.some(c => c.agree !== true)) signals.push(signal({
    id: 'lp_market_evidence', core: true, sources: ['coingecko-price', 'jupiter-price'],
    severity: checks.some(c => c.agree === false) ? 'warning' : 'unknown',
    title: 'Some token prices are missing or disagree by more than 5%.',
  }));
  if (def.id === FEES || !comparison.comparable) {
    const diff = comparison.vsHoldUsd;
    signals.push(signal({
      id: 'lp_vs_holding', core: true, severity: !comparison.comparable ? 'unknown' : diff < 0 ? 'warning' : 'info',
      sources: ['history', 'coingecko-price', 'jupiter-price'], value: diff,
      title: !comparison.comparable ? 'The hold comparison was withheld. ' + comparison.reasons.join('. ') + '.' :
        diff < 0 ? 'Fees left the marked basket behind holding after observed network costs.' :
          diff > 0 ? 'The marked basket finished ahead of holding after observed network costs.' :
            'The marked basket matched holding to the displayed precision.',
    }));
  }
  const highlights = [
    { label: 'Positions', value: String(positions.length) },
    { label: 'Quick reopens', value: String(resets.length) },
    { label: 'Rebalances', value: String(events.filter(e => e.kind === 'rebalance').length) },
    { label: 'vs holding', value: comparison.comparable ? comparison.vsHoldUsd + ' USD' : 'Unverified' },
    ...(positionComparisons.length ? [{ label: 'Priced separately', value: String(positionComparisons.length) }] : []),
  ];
  const summary = {
    highlights, inspected, truncated, failedTransactions, unattributed, positions, resets,
    events: events.slice(-64), eventCount: events.length, comparison, positionComparisons,
    pools: [...byPool.values()].map(({ poolAddress, mintX, mintY, activeId }) => ({ poolAddress, mintX, mintY, activeId })),
  };
  const status = coverage[0].status !== 'success' ? 'failed' :
    !positions.length && !gaps.length ? 'no_data' :
      !historyOk || !comparison.comparable || coverage.some(c => c.status !== 'success') ? 'partial' : 'complete';
  return playbookResult(def, {
    status, subject: { network: 'solana', ...subject }, summary, signals, checks, coverage, format,
    caveats: [
      'Classic Meteora DLMM only. Newest ' + subject.limit + ' finalized references, up to four independently checked position histories. Absent events do not prove a wallet left.',
      'A return within 120 seconds is a candidate reset. Shape and bin range describe the initial placement. Deposits and withdrawals use raw X and Y pool units.',
      'Complex rebalances, open positions, unverified mints or claims and incomplete histories prevent a full comparison.',
      ...(positionComparisons.length ? ['Only independently verified closed positions are priced separately. These standalone results can share recycled assets and must not be added together.'] : []),
      'A conflicting sign across CoinGecko and Jupiter prices withholds the comparison, including combinations of marks within the price tolerance.',
      'The model keeps returned assets and claimed fees for reuse across the selected positions. Any shortfall adds to the hold basket. Marks use current CoinGecko prices checked against Jupiter.',
      'This is an LP inventory comparison. It subtracts observed owner-paid network fees once per relevant successful transaction. Failed attempts, tips, external swaps, rent and unclaimed inventory are outside it.',
    ],
    details: { gaps, inspectedTransactions: txs.map(({ signature, at, slot, networkFee }) => ({ signature, at, slot, networkFeeLamports: networkFee })) },
  });
}

function definition(id, name, description, tags) {
  const def = {
    id, name, description, kind: 'playbook', playbookVersion: 1,
    tags: ['playbook', 'solana', 'meteora', 'dlmm', 'liquidity provider', ...tags],
    provider: 'cryptonode', sourceProviders: ['solana', 'coingecko', 'jupiter'], requiredSourceProviders: ['solana'],
    providerRequirements: () => ({ providers: ['solana'], mode: 'all' }), sourceSelection: true,
    composes: ['solana.rpc.mint', 'jup.price', 'cg.onchain.token_price'],
    // Index + transaction page + four position indexes + pair and mint reads + two price sources.
    maxProviderCalls: 21, endpoint: 'POST /v1/runs', required: ['wallet'],
    input: {
      wallet: 'Solana position owner', position: 'optional position address to inspect directly',
      pool: 'optional classic DLMM pool filter', limit: 'newest finalized references, 1–12 (default 8)', format: 'compact or full',
    },
    inputSchema, examples: [LP_HISTORY_EXAMPLES[id]],
    prepare(input) {
      const { format, ...subject } = parameters(input);
      return client => run(def, client, subject, format);
    },
  };
  return def;
}

export const LP_HISTORY_PLAYBOOKS = [
  definition(REPLAY, 'LP Session Replay',
    'Did a Meteora LP leave, shift its range or reopen? Trace recent finalized classic DLMM deposits, fees, withdrawals, rebalances and closes for a wallet or a specific position.',
    ['wallet history', 'reopen', 'LP replay', 'position', 'reset']),
  definition(FEES, 'Did Fees Beat Holding?',
    'Compare closed classic DLMM positions with holding the contributed tokens at current prices. Separate claimed fees, inventory drift and network costs. Incomplete histories stay unpriced.',
    ['fees', 'LP performance', 'holding', 'inventory', 'impermanent loss']),
];

