import { OFFERED_TOOLS } from './registry.mjs';
import { RESEARCH_IDS } from './playbook-desks.mjs';
import { trenchSandbox } from './playbooks/trench-sandbox.mjs';
import { walletTapeSandbox } from './playbooks/wallet-tape-sandbox.mjs';
import { withDlmmSandbox } from './playbooks/dlmm-sandbox.mjs';
import { lpHistorySandbox } from './playbooks/lp-history-sandbox.mjs';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CoinGeckoClient } from './coingecko-client.mjs';
import { AppError } from './errors.mjs';
import { JupiterClient } from './jupiter-client.mjs';
import { RaydiumClient } from './raydium-client.mjs';
import { encodeBase58, SolanaClient } from './solana-client.mjs';
import { associatedTokenAddress, KNOWN_KAMINO_RESERVES, KNOWN_STAKE_POOLS, PROGRAMS, pubkeyBytes } from './solana-programs.mjs';
import { CBBTC_MINT } from './playbooks/market-outlook-coin.mjs';

// The TracePier sandbox. Test keys run every tool and Playbook through the real provider clients, but their
// HTTP and RPC requests are answered here from a small recorded world instead of the network. Runs are
// free and deterministic, so an agent can be wired up (and a demo rehearsed) without spending credit.
// Prices and token records follow mainnet captures from December 7, 2026.

const now = () => Date.now();
const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const JITOSOL = 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn';
const LEND_AUTHORITY = '5nmGjA4s7ATzpBQXC5RNceRpaJ7pYw2wKsNBWyuSAZV6';
const LEND_PROGRAM = 'jup3YeL8QhtSx1e253b2FDvsMNC87fDrgQZivbrndc9';
const LEND_PROGRAM_DATA = '3zB5SLYJoqDPN21s54MCkLeDPuMKQH9vNCSaZKSWTZZd';
const UPGRADEABLE_LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';
const JLUSDC = '9BEcn9aPEmhSPbPQeFGjidRiEKki46fVQDyPpSQXPA2D';
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const RUG = '9wTYUWmmS7Twz6KHppDsrH7Bi1DiTjssjh36r7yLj8Zq';
const RUG_AUTHORITY = 'BvGyf4BUWvNPZr9ctdhfdqB5A89zMBnGVgyiEoxinw1g';
const AGENT_WALLET = 'CRnkKQTxctQ7LHVN3yssdgJyEksBJeBrDdwZAxBtsJoZ';
const FRIEND_WALLET = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const AGENT_USDC_ACCOUNT = associatedTokenAddress(AGENT_WALLET, USDC);
const SLOT = 478_550_000;
const HOUR = 3_600_000;
const BITCOIN_MARKET = JSON.parse(readFileSync(new URL('./fixtures/market-outlook-bitcoin.json', import.meta.url), 'utf8'));
const DOGECOIN_MARKET = JSON.parse(readFileSync(new URL('./fixtures/market-outlook-dogecoin.json', import.meta.url), 'utf8'));
const JUPITER_MARKET = JSON.parse(readFileSync(new URL('./fixtures/market-outlook-jupiter.json', import.meta.url), 'utf8'));
const COIN_MARKET_FIXTURES = new Map([['bitcoin', BITCOIN_MARKET], ['dogecoin', DOGECOIN_MARKET]]);

const TOKENS = {
  [SOL]: { symbol: 'SOL', name: 'Wrapped SOL', decimals: 9, priceUsd: 62.626, liquidityUsd: 711_084_669, supply: '0', top10: 0, verified: true, ageDays: 1_400, holders: 3_200_000, reserveUsd: 180_000_000, volumeUsd: 920_000_000 },
  [USDC]: { symbol: 'USDC', name: 'USD Coin', decimals: 6, priceUsd: 0.99977, liquidityUsd: 326_885_301, supply: '9216524123456789', top10: 28.4, verified: true, ageDays: 1_400, holders: 4_100_000, reserveUsd: 240_000_000, volumeUsd: 1_350_000_000, freezeAuthority: '7dGbd2QZcCKcTndnHcTL8q7SMVXAkp688NTQYwrRCrar', mintAuthority: 'BJE5MMbqXjVwjAF7oxwPYXnTXDyspzZyt4vwenNw5ruG' },
  [USDT]: { symbol: 'USDT', name: 'Tether', decimals: 6, priceUsd: 0.9998, liquidityUsd: 75_000_000, supply: '2500000000000000', top10: 32, verified: true, ageDays: 700, holders: 850_000, reserveUsd: 45_000_000, volumeUsd: 21_000_000 },
  [JITOSOL]: { symbol: 'JitoSOL', name: 'Jito Staked SOL', decimals: 9, priceUsd: 62.626 * 1.315386076744, liquidityUsd: 7_400_000, supply: '7623768340154535', top10: 28, verified: true, ageDays: 900, holders: 36_000, reserveUsd: 32_000_000, volumeUsd: 3_200_000 },
  [JLUSDC]: { symbol: 'jlUSDC', name: 'Jupiter Lend USDC', decimals: 6, priceUsd: 1.072, mintAuthority: LEND_AUTHORITY, liquidityUsd: 25_000_000, supply: '402487192514778', top10: 53, verified: true, ageDays: 450, holders: 8_000, reserveUsd: 3_000_000, volumeUsd: 140_000 },
  [BONK]: { symbol: 'Bonk', name: 'Bonk', decimals: 5, priceUsd: 0.000001988, liquidityUsd: 5_493_876, supply: '8811947286438140765', top10: 30.6, verified: true, ageDays: 1_090, holders: 1_021_314, reserveUsd: 5_400_000, volumeUsd: 3_100_000 },
  [JUP]: { symbol: 'JUP', name: 'Jupiter', decimals: 6, priceUsd: JUPITER_MARKET.priceUsd, liquidityUsd: 421_414, supply: '10000000000000000', top10: 31, verified: true, ageDays: 950, holders: 500_000, reserveUsd: 421_414, volumeUsd: 586_000 },
  [RUG]: { symbol: 'RUGME', name: 'Sandbox Rug', decimals: 6, priceUsd: 0.0042, liquidityUsd: 1_850, supply: '1000000000000000', top10: 94.2, verified: false, ageDays: 0.08, holders: 41, reserveUsd: 1_850, volumeUsd: 96_000, mintAuthority: RUG_AUTHORITY, freezeAuthority: RUG_AUTHORITY, honeypot: true },
};

function poolAddress(mint) {
  if (mint === JUP) return JUPITER_MARKET.pool;
  return encodeBase58(createHash('sha256').update('nodex-sandbox-pool:').update(mint).digest());
}

const BONK_ACTIVITY_POOL = poolAddress(BONK);

const TRANSFER_LAMPORTS = 100_000_000;

function demoTransaction() {
  const transfer = Buffer.alloc(12);
  transfer.writeUInt32LE(2);
  transfer.writeBigUInt64LE(BigInt(TRANSFER_LAMPORTS), 4);
  return Buffer.concat([
    Buffer.from([1]), Buffer.alloc(64), // One empty signature.
    Buffer.from([1, 0, 1, 3]), // Legacy header and three static accounts.
    Buffer.from(pubkeyBytes(AGENT_WALLET)), Buffer.from(pubkeyBytes(FRIEND_WALLET)), Buffer.from(pubkeyBytes(PROGRAMS.system)),
    Buffer.alloc(32), // Empty blockhash. This fixture cannot be broadcast.
    Buffer.from([1, 2, 2, 0, 1, 12]), transfer,
  ]).toString('base64');
}

const DEMO_TRANSACTION = demoTransaction();

// What an integration can name in test mode. Anything else answers "not found", like a real empty result.
export const SANDBOX_WORLD = Object.freeze({
  note: 'Test keys use recorded and simulated examples. Runs are free and never touch the network.',
  nativeBitcoinExample: { toolId: 'pb.solana.market_outlook', arguments: { coinId: 'bitcoin' } },
  coinMarketExample: { toolId: 'pb.solana.market_outlook', arguments: { coinId: 'dogecoin' } },
  jupTimeframeExample: { toolId: 'pb.solana.market_outlook', arguments: { coinId: 'jupiter-exchange-solana', timeframe: '15m' } },
  tokens: Object.entries(TOKENS).map(([mint, token]) => ({ mint, symbol: token.symbol, name: token.name, priceUsd: token.priceUsd, ...(token.honeypot && { note: 'A planted scam token: active mint and freeze authority, 94% held by ten wallets, thin liquidity.' }) })),
  wallets: [
    { address: AGENT_WALLET, label: 'Agent wallet: 12 SOL and 250 USDC' },
    { address: FRIEND_WALLET, label: 'A normal wallet that can receive SOL and tokens' },
    { address: AGENT_USDC_ACCOUNT, label: 'A USDC token account. Sending to it directly is a classic mistake that Guard denies.' },
    { address: RUG_AUTHORITY, label: 'The scam token deployer' },
  ],
  playbookExamples: [
    ...OFFERED_TOOLS.filter(tool => RESEARCH_IDS.includes(tool.id)).map(tool => ({ toolId: tool.id, arguments: tool.examples[0] })),
    { toolId: 'pb.solana.token_safety', arguments: { tokenAddress: BONK } },
    { toolId: 'pb.solana.pre_trade_check', arguments: { inputMint: SOL, outputMint: BONK, amount: '1000000000' } },
    { toolId: 'pb.solana.launch_triage', arguments: { maxAgeHours: 24, minLiquidityUsd: 1000 } },
    { toolId: 'pb.solana.price_sanity', arguments: { tokenAddress: BONK } },
    { toolId: 'pb.solana.peg_health', arguments: { tokenAddress: USDC } },
    { toolId: 'pb.solana.yield_check', arguments: { assetAddress: USDC } },
    { toolId: 'pb.solana.pool_move_explain', arguments: { poolAddress: BONK_ACTIVITY_POOL, lookbackHours: 6 } },
    { toolId: 'pb.solana.transfer_preflight', arguments: { recipient: FRIEND_WALLET, sender: AGENT_WALLET, amount: 0.1 } },
    { toolId: 'pb.solana.tx_preflight', arguments: { transaction: DEMO_TRANSACTION } },
    { toolId: 'pb.solana.exit_check', arguments: { tokenAddress: BONK, sizeUsd: 100 } },
    { toolId: 'pb.solana.wallet_health', arguments: { walletAddress: AGENT_WALLET } },
    { toolId: 'pb.solana.lst_health', arguments: { tokenAddress: JITOSOL } },
    { toolId: 'pb.solana.token_safety_batch', arguments: { tokenAddresses: [BONK, RUG] } },
    { toolId: 'pb.solana.guard', arguments: { action: 'transfer', recipient: FRIEND_WALLET, sender: AGENT_WALLET, amount: 0.1 } },
    { toolId: 'pb.solana.market_outlook', arguments: { coinId: 'bonk' } },
  ],
  examples: [
    { title: 'Allowed transfer', input: { action: 'transfer', recipient: FRIEND_WALLET, tokenAddress: USDC, amount: 20, sender: AGENT_WALLET } },
    { title: 'Denied transfer to a token account', input: { action: 'transfer', recipient: AGENT_USDC_ACCOUNT, amount: 1 } },
    { title: 'Swap 1 SOL for BONK', input: { action: 'swap', inputMint: SOL, outputMint: BONK, amount: '1000000000' } },
    { title: 'Swap into the scam token', input: { action: 'swap', inputMint: USDC, outputMint: RUG, amount: '50000000' } },
  ],
});

const accounts = new Map([
  [AGENT_WALLET, { owner: PROGRAMS.system, lamports: 12_000_000_000, data: Buffer.alloc(0) }],
  [FRIEND_WALLET, { owner: PROGRAMS.system, lamports: 3_400_000_000, data: Buffer.alloc(0) }],
  [RUG_AUTHORITY, { owner: PROGRAMS.system, lamports: 41_000_000_000, data: Buffer.alloc(0) }],
  [AGENT_USDC_ACCOUNT, { owner: PROGRAMS.token, lamports: 2_039_280, data: tokenAccountBytes(USDC, AGENT_WALLET, 250_000_000n) }],
  // Recorded Solana account bytes, captured alongside the on-chain reader fixtures.
  [KNOWN_STAKE_POOLS[JITOSOL].pool, { owner: PROGRAMS.splStakePool, lamports: 1, data: Buffer.from('AUUePdUNO3uFNgRcK3rC7CWUc+vCWuO8vh++sX1S+8e+eXhXwruGsaac0PTcoWwisNzj3eyWuEBcCPHEcDrQj9NUtd6+o5sz4PHc+gqPYiqVuLTrluhPL6HjF2cPHpbB2P0j4HUJut3t/bUWqQuRl7tQR0MlXQ43xf9dzookHu3EMZ6naP7fZEyKrpuOIYit0GvFUPv3Fsgiuc5jx3g9lS4f/NFB6YMsrxCtkXSVyg8nG1spPNRwJ+pzcAftQOs5oL12jyijo7L7UvNaWKfli1lcRMd47QEs9xqm+cI2cAxkJwbd9uHXZaGT2cvhRs7reawctIXtX1s3kTqM9YV+/wCpA6Pb9pegIwCnyMPjxhUbAFMEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAZAAAAAAAAAAEAAAAAAAAAA==', 'base64') }],
  [KNOWN_KAMINO_RESERVES[USDC].reserve, { owner: PROGRAMS.kaminoLend, lamports: 1, data: Buffer.from('K/LMyhr3O38BAAAAAAAAAPKEhxwAAAAAAT8AAH7VFmtmeujUWFWpdVBTSSyASh5w0QBYGag6K+J2mxkNDS3hEv8htoceMUyW4ISLoVEX7IzvhDO1pZT/K4h5i35tN7hOAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADG+nrzvtutOj1l82qryXQxsbvkwtL24OR8pgIDRS9dYZ7I7dItbAQcg0jb3vukUq2juw6ypYHS3U6ki8hSL655nVi6caJ1x+lOK/9Zf6hbAaiZFR8UMOqvFykYFz7tXL4858dfCSQAANUo+oAgw2VkbnH6m9gGAAA78qxJXGz/DwAAAAAAAAAAYNUWawAAAAAGAAAAAAAAAA==', 'base64') }],
  [LEND_AUTHORITY, { owner: LEND_PROGRAM, lamports: 1, data: Buffer.alloc(0) }],
  [LEND_PROGRAM, { owner: UPGRADEABLE_LOADER, executable: true, lamports: 1, data: Buffer.from('AgAAACxc353QRs2OikLy5Q2oyrmB/6rZoz0GzaHYJlhFOrrk', 'base64') }],
  [LEND_PROGRAM_DATA, { owner: UPGRADEABLE_LOADER, lamports: 1, data: Buffer.from('AwAAAETNDhsAAAAAATHr+dIIK/DZdqGrL+RZgC6TYYm8rYxY58SXdX2qcWRr', 'base64') }],
  ...Object.keys(TOKENS).map((mint) => [mint, { owner: PROGRAMS.token, lamports: 1_461_600, data: Buffer.alloc(82), mint: true }]),
]);

function tokenAccountBytes(mint, owner, amount) {
  const data = Buffer.alloc(165);
  data.set(decode58(mint), 0);
  data.set(decode58(owner), 32);
  data.writeBigUInt64LE(amount, 64);
  data[108] = 1;
  return data;
}

function decode58(text) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let value = 0n;
  for (const char of text) value = value * 58n + BigInt(alphabet.indexOf(char));
  const hex = value.toString(16).padStart(64, '0');
  return Buffer.from(hex, 'hex');
}

const sandboxError = (message, status = 404) => Response.json({ error: message, sandbox: true }, { status });

// ---- CoinGecko (GeckoTerminal on-chain API) ----
const sandboxQuote = (mint) => mint === USDC || mint === JUP ? SOL : USDC;

function poolFor(mint, token, {
  address = mint.slice(0, 20) + 'Pool' + mint.slice(24),
  dex = token.honeypot ? 'pumpswap' : 'raydium-clmm',
} = {}) {
  const created = new Date(now() - token.ageDays * 24 * HOUR).toISOString();
  return {
    id: `solana_${address}`, type: 'pool',
    attributes: {
      address, name: `${token.symbol} / ${TOKENS[sandboxQuote(mint)].symbol}`, pool_created_at: created,
      base_token_price_usd: String(token.priceUsd), quote_token_price_usd: mint === JUP ? String(TOKENS[SOL].priceUsd) : '0.99977', reserve_in_usd: String(token.reserveUsd),
      fdv_usd: String(token.priceUsd * Number(token.supply) / 10 ** token.decimals), market_cap_usd: null,
      volume_usd: { h1: String(token.volumeUsd / 24), h6: String(token.volumeUsd / 4), h24: String(token.volumeUsd), ...(mint === JUP && { m15: '6638.90' }) },
      price_change_percentage: { h1: '0.4', h6: '-1.2', h24: token.honeypot ? '312.5' : '2.1' },
      transactions: { h24: { buys: token.honeypot ? 410 : 18_000, sells: token.honeypot ? 3 : 17_400, buyers: token.honeypot ? 380 : 9_000, sellers: token.honeypot ? 2 : 8_800 } },
    },
    relationships: {
      base_token: { data: { id: `solana_${mint}`, type: 'token' } },
      quote_token: { data: { id: `solana_${sandboxQuote(mint)}`, type: 'token' } },
      dex: { data: { id: dex, type: 'dex' } },
    },
  };
}

function coingecko(url) {
  const path = url.pathname.replace(/^\/api\/v3/, '');
  const coinHistory = path.match(/^\/coins\/([^/]+)\/ohlc$/);
  const market = COIN_MARKET_FIXTURES.get(coinHistory?.[1]);
  if (market) {
    const interval = url.searchParams.get('interval');
    const width = (interval === 'daily' ? 24 : interval === 'hourly' ? 1 : 4) * HOUR;
    const end = Math.floor(now() / width) * width;
    const candles = interval === 'daily' ? market.daily : interval === 'hourly' ? market.hourly : market.fourHour;
    return Response.json(candles.map((row, index) => [end - (candles.length - index - 1) * width, ...row]));
  }
  if (path === '/simple/price' && COIN_MARKET_FIXTURES.has(url.searchParams.get('ids'))) {
    const id = url.searchParams.get('ids');
    const spot = COIN_MARKET_FIXTURES.get(id);
    return Response.json({ [id]: {
      usd: spot.priceUsd, usd_24h_vol: spot.volume24hUsd,
      last_updated_at: Math.floor(now() / 1000) - 30,
    } });
  }
  if (path === '/coins/dogecoin') {
    return Response.json({ id: 'dogecoin', name: 'Dogecoin', symbol: 'doge', platforms: {} });
  }
  if (path === '/coins/dogecoin/tickers') {
    return Response.json({ tickers: DOGECOIN_MARKET.venues.map(({ id, priceUsd, volume24hUsd }) => ({
      coin_id: 'dogecoin', target: 'USD', last: priceUsd, market: { identifier: id },
      converted_volume: { usd: volume24hUsd }, last_traded_at: new Date(now() - 30_000).toISOString(),
      is_anomaly: false, is_stale: false,
    })) });
  }
  if (path === '/coins/bonk') {
    return Response.json({ id: 'bonk', name: 'Bonk', symbol: 'bonk', platforms: { solana: BONK } });
  }
  if (path === '/coins/jupiter-exchange-solana') {
    return Response.json({ id: 'jupiter-exchange-solana', name: 'Jupiter', symbol: 'jup', platforms: { solana: JUP } });
  }
  const chart = path.match(/^\/onchain\/networks\/solana\/(tokens|pools)\/([^/]+)\/ohlcv\/(day|hour|minute)$/);
  const aggregate = Number(url.searchParams.get('aggregate')) || 1;
  const pinnedMint = url.searchParams.get('token');
  if (chart && (chart[3] !== 'hour' || aggregate === 4 || (pinnedMint && pinnedMint !== 'base') || chart[1] === 'tokens')) {
    const mint = chart[1] === 'tokens' ? chart[2] : Object.keys(TOKENS).find((address) => poolAddress(address) === chart[2]);
    const token = TOKENS[mint];
    if (!token) return sandboxError('Token not in the TracePier sandbox.');
    // Synthetic history relative to the recorded price and the current UTC candle boundary.
    const seconds = { day: 86_400, hour: 3_600, minute: 60 }[chart[3]] * aggregate;
    const cutoff = Number(url.searchParams.get('before_timestamp'));
    const end = (Math.floor(cutoff / seconds) + 1) * seconds;
    const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 100, Math.floor(token.ageDays * 86_400 / seconds));
    const recorded = mint === JUP && seconds === 900;
    const lastClosed = Math.floor(Math.min(cutoff + 1, now() / 1_000) / seconds) * seconds;
    const rows = recorded ? JUPITER_MARKET.candles.slice(0, limit).map(([age, ...candle]) => [lastClosed - (age + 1) * seconds, ...candle]) : Array.from({ length: limit }, (_, index) => {
      const close = token.priceUsd * (1 - index / 200);
      const open = close - token.priceUsd / 200;
      return [end - (index + 1) * seconds, open, close * 1.004, open * 0.996, close, (token.volumeUsd * seconds) / 86_400];
    });
    return Response.json({
      data: { attributes: { ohlcv_list: rows } },
      meta: { base: { address: mint }, quote: { address: sandboxQuote(mint) } },
    });
  }
  if (path === '/onchain/pools/megafilter') {
    return Response.json({
      data: [poolFor(RUG, TOKENS[RUG], { address: poolAddress(RUG) }), poolFor(BONK, { ...TOKENS[BONK], ageDays: 0.3 }, { address: poolAddress(BONK + ':launch') })],
      included: [BONK, RUG, USDC].map((mint) => ({ id: 'solana_' + mint, type: 'token', attributes: { symbol: TOKENS[mint].symbol } })),
    });
  }
  const pool = path.match(/^\/onchain\/networks\/solana\/pools\/([^/]+)(?:\/(ohlcv\/hour|trades\/range|liquidity_events))?$/);
  if (pool) {
    const mint = Object.keys(TOKENS).find((tokenMint) => poolAddress(tokenMint) === pool[1]);
    if (!mint) return sandboxError('Pool not in the TracePier sandbox.');
    const token = TOKENS[mint];
    const quote = sandboxQuote(mint);
    if (pool[2] === 'ohlcv/hour') {
      const before = Number(url.searchParams.get('before_timestamp'));
      const end = (Math.floor(before / 3600) + 1) * 3600;
      const limit = Math.min(Number(url.searchParams.get('limit')) || 6, 24);
      const rows = Array.from({ length: limit }, (_, i) => {
        const close = token.priceUsd * (1 - i / 120);
        const open = close - token.priceUsd / 120;
        return [end - (i + 1) * 3600, open, close * 1.003, open * 0.995, close, token.volumeUsd / 24];
      });
      return Response.json({ data: { attributes: { ohlcv_list: rows } }, meta: { base: { address: mint }, quote: { address: quote } } });
    }
    if (pool[2] === 'trades/range') {
      const end = Date.parse(url.searchParams.get('to') + ':00Z');
      const trade = (kind, i, volume) => ({ id: 'sandbox-trade-' + i, attributes: {
        kind, block_timestamp: new Date(end - (i + 1) * 60_000).toISOString(),
        tx_hash: String(i + 3).repeat(86), block_number: SLOT - i, volume_in_usd: String(volume),
        from_token_address: kind === 'buy' ? quote : mint, to_token_address: kind === 'buy' ? mint : quote,
        from_token_amount: '1000', to_token_amount: '1000', is_anomalous: false,
      } });
      return Response.json({ data: [trade('buy', 0, 11_400), trade('sell', 1, 4_900), trade('buy', 2, 8_500)], meta: { next_cursor: null } });
    }
    if (pool[2] === 'liquidity_events') {
      const end = Math.floor(now() / HOUR) * HOUR;
      const movement = (kind, i, volume) => ({ id: 'sandbox-liquidity-' + i, attributes: {
        kind, block_timestamp: new Date(end - (i + 1) * 60_000).toISOString(),
        tx_hash: String(i + 6).repeat(86), block_number: SLOT - i, volume_in_usd: String(volume),
        base_token_address: mint, quote_token_address: quote, base_token_amount: '5000', quote_token_amount: '100',
      } });
      return Response.json({ data: [movement('add', 0, 12_500), movement('remove', 1, 3_200)], meta: { next_cursor: null } });
    }
    return Response.json({ data: poolFor(mint, token, { address: pool[1], dex: 'meteora-damm-v2' }) });
  }
  const price = path.match(/^\/onchain\/simple\/networks\/solana\/token_price\/(.+)$/);
  if (price) {
    const mints = decodeURIComponent(price[1]).split(',').filter((mint) => TOKENS[mint]);
    if (!mints.length) return Response.json({ data: { id: 'sandbox', type: 'simple_token_price', attributes: { token_prices: {} } } });
    const pick = (field) => Object.fromEntries(mints.map((mint) => [mint, String(field(TOKENS[mint]))]));
    return Response.json({ data: { id: 'sandbox', type: 'simple_token_price', attributes: {
      token_prices: pick((token) => token.priceUsd),
      last_trade_timestamp: Object.fromEntries(mints.map((mint) => [mint, Math.floor(now() / 1000) - 45])),
      total_reserve_in_usd: pick((token) => token.reserveUsd),
      h24_volume_usd: pick((token) => token.volumeUsd),
    } } });
  }
  const info = path.match(/^\/onchain\/networks\/solana\/tokens\/([^/]+)\/info$/);
  if (info) {
    const mint = decodeURIComponent(info[1]);
    const token = TOKENS[mint];
    if (!token) return sandboxError('Token not in the TracePier sandbox.');
    return Response.json({ data: { id: `solana_${mint}`, type: 'token', attributes: {
      address: mint, name: token.name, symbol: token.symbol, decimals: token.decimals,
      mint_authority: token.mintAuthority ? token.mintAuthority : 'no', freeze_authority: token.freezeAuthority ? token.freezeAuthority : 'no',
      is_honeypot: token.honeypot ? 'yes' : 'no', gt_score: token.honeypot ? 8.3 : 91.7,
      holders: { count: token.holders, distribution_percentage: { top_10: String(token.top10), '11_30': '3.1', '31_50': '1.2', rest: String(Math.max(0, 100 - token.top10 - 4.3)) } },
    } } });
  }
  const pools = path.match(/^\/onchain\/networks\/solana\/tokens\/([^/]+)\/pools$/);
  if (pools) {
    const mint = decodeURIComponent(pools[1]);
    const token = TOKENS[mint];
    const pin = url.searchParams.get('include') === 'base_token,quote_token';
    return Response.json({ data: token ? [poolFor(mint, token, pin ? { address: poolAddress(mint) } : {})] : [] });
  }
  const tokenPath = path.match(/^\/onchain\/networks\/solana\/tokens\/([^/]+)$/);
  if (tokenPath) {
    const mint = decodeURIComponent(tokenPath[1]);
    const token = TOKENS[mint];
    if (!token) return sandboxError('Token not in the TracePier sandbox.');
    return Response.json({ data: { id: `solana_${mint}`, type: 'token', attributes: {
      address: mint, name: token.name, symbol: token.symbol, decimals: token.decimals, price_usd: String(token.priceUsd),
      total_reserve_in_usd: String(token.reserveUsd), volume_usd: { h24: String(token.volumeUsd) },
    } } });
  }
  if (path.startsWith('/onchain/')) return Response.json({ data: [] });
  return sandboxError('This CoinGecko endpoint has no sandbox data.');
}

// ---- Jupiter ----
function jupiterToken(mint) {
  const token = TOKENS[mint];
  return {
    id: mint, name: token.name, symbol: token.symbol, decimals: token.decimals, tokenProgram: PROGRAMS.token,
    holderCount: token.holders, usdPrice: token.priceUsd, liquidity: token.liquidityUsd,
    firstPool: { id: poolFor(mint, token).attributes.address, createdAt: new Date(now() - token.ageDays * 24 * HOUR).toISOString() },
    audit: {
      mintAuthorityDisabled: !token.mintAuthority, freezeAuthorityDisabled: !token.freezeAuthority,
      topHoldersPercentage: token.top10, ...(token.honeypot && { isSus: true, devBalancePercentage: 61.5 }),
    },
    organicScore: token.honeypot ? 3.1 : 84.9, organicScoreLabel: token.honeypot ? 'low' : 'high',
    isVerified: token.verified, tags: token.verified ? ['verified', 'strict'] : [], updatedAt: new Date(now() - 60_000).toISOString(),
  };
}

function jupiter(url) {
  if (url.pathname === '/tokens/v2/search') {
    const mint = url.searchParams.get('query');
    return Response.json(TOKENS[mint] ? [jupiterToken(mint)] : []);
  }
  if (url.pathname === '/price/v3') {
    const ids = (url.searchParams.get('ids') ?? '').split(',');
    const prices = Object.fromEntries(ids.filter((mint) => TOKENS[mint]).map((mint) => [mint, {
      usdPrice: TOKENS[mint].priceUsd, liquidity: TOKENS[mint].liquidityUsd, decimals: TOKENS[mint].decimals,
      createdAt: '2024-06-05T08:55:25.527Z', blockId: SLOT, priceChange24h: 1.2,
    }]));
    if (ids.includes(CBBTC_MINT)) prices[CBBTC_MINT] = {
      usdPrice: BITCOIN_MARKET.proxyPriceUsd, liquidity: BITCOIN_MARKET.proxyLiquidityUsd, decimals: 8, blockId: SLOT - 10,
    };
    return Response.json(prices);
  }
  if (url.pathname === '/lend/v1/earn/tokens') return Response.json([{
    address: JLUSDC, assetAddress: USDC, symbol: 'jlUSDC', decimals: 6,
    asset: { address: USDC, symbol: 'USDC', decimals: 6, price: TOKENS[USDC].priceUsd },
    supplyRate: '315', rewardsRate: '27', totalRate: '342',
    totalAssets: '431622022141140', totalSupply: TOKENS[JLUSDC].supply, convertToAssets: '1072387',
    liquiditySupplyData: { withdrawable: '96122829571183', lastUpdateTimestamp: Math.floor(now() / 1000) },
  }]);
  if (url.pathname.endsWith('/quote')) {
    const inputMint = url.searchParams.get('inputMint');
    const outputMint = url.searchParams.get('outputMint');
    const amount = url.searchParams.get('amount');
    const slippageBps = Number(url.searchParams.get('slippageBps') ?? 50);
    const input = TOKENS[inputMint];
    const output = TOKENS[outputMint];
    if (!input || !output || inputMint === outputMint) return Response.json({ error: 'No route found in the TracePier sandbox.', errorCode: 'COULD_NOT_FIND_ANY_ROUTE' }, { status: 400 });
    const valueUsd = (Number(amount) / 10 ** input.decimals) * input.priceUsd;
    // A 0.1% venue fee, plus price impact from trade size against the output token's liquidity.
    const impact = Math.min(valueUsd / Math.max(output.liquidityUsd, 1), 0.9);
    const out = Math.floor((valueUsd * (1 - 0.001 - impact) / output.priceUsd) * 10 ** output.decimals);
    if (out <= 0) return Response.json({ error: 'No route found in the TracePier sandbox.', errorCode: 'COULD_NOT_FIND_ANY_ROUTE' }, { status: 400 });
    const threshold = Math.floor(out * (1 - slippageBps / 10_000));
    return Response.json({
      inputMint, inAmount: amount, outputMint, outAmount: String(out), otherAmountThreshold: String(threshold), swapMode: 'ExactIn',
      slippageBps, platformFee: null, priceImpactPct: String(impact),
      routePlan: [{ swapInfo: { ammKey: poolFor(outputMint, output).attributes.address, label: output.honeypot ? 'Pump.fun Amm' : 'Raydium CLMM', inputMint, outputMint, inAmount: amount, outAmount: String(out) }, percent: 100, bps: null }],
      contextSlot: SLOT, timeTaken: 0.0012, swapUsdValue: String(valueUsd),
    });
  }
  return sandboxError('This Jupiter endpoint has no sandbox data.');
}

// ---- Raydium ----
function raydium(url) {
  const mint = url.searchParams.get('mint1');
  const token = TOKENS[mint];
  if (!token || token.honeypot) return Response.json({ id: 'sandbox', success: true, data: { count: 0, data: [], hasNextPage: false } });
  const quote = mint === USDC ? SOL : USDC;
  const pool = {
    type: 'Concentrated', programId: 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK', id: poolFor(mint, token).attributes.address,
    mintA: { chainId: 101, address: mint, programId: PROGRAMS.token, symbol: token.symbol, name: token.name, decimals: token.decimals, tags: [], extensions: {} },
    mintB: { chainId: 101, address: quote, programId: PROGRAMS.token, symbol: TOKENS[quote].symbol, name: TOKENS[quote].name, decimals: TOKENS[quote].decimals, tags: [], extensions: {} },
    price: token.priceUsd / TOKENS[quote].priceUsd, mintAmountA: token.reserveUsd / 2 / token.priceUsd, mintAmountB: token.reserveUsd / 2 / TOKENS[quote].priceUsd,
    feeRate: 0.0025, openTime: '0', tvl: token.reserveUsd,
    day: { volume: token.volumeUsd, volumeQuote: token.volumeUsd, volumeFee: token.volumeUsd * 0.0025, apr: 12.1, feeApr: 12.1, priceMin: -1, priceMax: -1, rewardApr: [0] },
    pooltype: ['Clmm'], burnPercent: 99.9, launchMigratePool: false, tips: [], feeOn: 'Both', hasDynamicFee: false,
  };
  return Response.json({ id: 'sandbox', success: true, data: { count: 1, data: [pool], hasNextPage: false } });
}

// ---- Solana JSON-RPC ----
function accountInfo(address, { encoding, dataSlice }) {
  const account = accounts.get(address);
  if (!account) return null;
  if (encoding === 'jsonParsed' && account.mint) {
    const token = TOKENS[address];
    return {
      executable: false, lamports: account.lamports, owner: account.owner, rentEpoch: 0, space: 82,
      data: { program: 'spl-token', space: 82, parsed: { type: 'mint', info: {
        decimals: token.decimals, freezeAuthority: token.freezeAuthority ?? null, mintAuthority: token.mintAuthority ?? null,
        isInitialized: true, supply: token.supply,
      } } },
    };
  }
  const offset = dataSlice?.offset ?? 0;
  const length = dataSlice?.length ?? account.data.length;
  return {
    executable: account.executable ?? false, lamports: account.lamports, owner: account.owner, rentEpoch: 0, space: account.data.length,
    data: [account.data.subarray(offset, offset + length).toString('base64'), 'base64'],
  };
}

function rpcResult(method, params) {
  const context = { slot: SLOT, apiVersion: '2.3.0' };
  switch (method) {
    case 'getAccountInfo': return { context, value: accountInfo(params[0], params[1] ?? {}) };
    case 'getMultipleAccounts': return { context, value: params[0].map((address) => accountInfo(address, params[1] ?? {})) };
    case 'getEpochInfo': return { absoluteSlot: SLOT, blockHeight: SLOT - 20_000_000, epoch: 1_108, slotIndex: 190_000, slotsInEpoch: 432_000, transactionCount: null };
    case 'getSlot': return SLOT;
    case 'getTokenLargestAccounts': {
      const token = TOKENS[params[0]];
      if (!token) return { context, value: [] };
      const supply = BigInt(token.supply);
      return { context, value: [0.42, 0.21, 0.12, 0.08].map((share, index) => {
        const amount = (supply * BigInt(Math.round(share * token.top10 * 10))) / 1000n;
        return { address: `${params[0].slice(0, 40)}${index}`.slice(0, 44), amount: amount.toString(), decimals: token.decimals, uiAmount: Number(amount) / 10 ** token.decimals, uiAmountString: String(Number(amount) / 10 ** token.decimals) };
      }) };
    }
    case 'getTokenAccountsByOwner': {
      const owner = params[0];
      const value = owner === AGENT_WALLET && params[1]?.programId === PROGRAMS.token
        ? [{ pubkey: AGENT_USDC_ACCOUNT, account: { executable: false, lamports: 2_039_280, owner: PROGRAMS.token, rentEpoch: 0, space: 165, data: { program: 'spl-token', space: 165, parsed: { type: 'account', info: {
          isNative: false, mint: USDC, owner: AGENT_WALLET, state: 'initialized', tokenAmount: { amount: '250000000', decimals: 6, uiAmount: 250, uiAmountString: '250' },
        } } } } }]
        : [];
      return { context, value };
    }
    case 'getSignatureStatuses': return { context, value: params[0].map((signature) =>
      /^(?:3{86}|4{86}|5{86}|6{86}|7{86})$/.test(signature) ? { slot: SLOT, confirmations: null, err: null, confirmationStatus: 'finalized' } : null) };
    default: return undefined;
  }
}

async function solana(request) {
  const { id, method, params = [] } = await request.json();
  if (method === 'simulateTransaction') {
    // Replay only the published unsigned transfer. Arbitrary transactions have no recorded post-state.
    if (params[0] === DEMO_TRANSACTION) {
      const addresses = params[1]?.accounts?.addresses ?? [];
      const simulated = addresses.map((address) => {
        const account = accountInfo(address, { encoding: 'base64' });
        if (address === AGENT_WALLET) return { ...account, lamports: account.lamports - TRANSFER_LAMPORTS - 5_000 };
        if (address === FRIEND_WALLET) return { ...account, lamports: account.lamports + TRANSFER_LAMPORTS };
        return account;
      });
      return Response.json({ jsonrpc: '2.0', id, result: { context: { slot: SLOT }, value: {
        err: null, logs: ['Recorded sandbox SOL transfer'], unitsConsumed: 150, accounts: simulated,
      } } });
    }
    return Response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Transaction simulation is not available in the TracePier sandbox. Use a live key to check a transaction.' } });
  }
  const result = rpcResult(method, params);
  if (result === undefined) return Response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: `${method} is not available in the TracePier sandbox.` } });
  return Response.json({ jsonrpc: '2.0', id, result });
}

async function sandboxFetch(input, options = {}) {
  const request = new Request(input, options);
  const url = new URL(request.url);
  // The clients keep their production host names (some validate them); nothing here goes out.
  if (url.hostname === 'pro-api.coingecko.com') return coingecko(url);
  if (url.hostname === 'api.jup.ag') return jupiter(url);
  if (url.hostname === 'api-v3.raydium.io') return raydium(url);
  if (url.hostname === 'sandbox-rpc.nodex.invalid') return solana(request);
  throw new AppError('The sandbox never reaches the network.', { code: 'SANDBOX_NETWORK_BLOCKED', status: 500 });
}

export function createSandbox() {
  const coinGecko = new CoinGeckoClient({ apiKey: 'sandbox', baseUrl: 'https://pro-api.coingecko.com/api/v3', fetchImpl: sandboxFetch });
  const raw = {
    get: coinGecko.get.bind(coinGecko),
    solana: new SolanaClient({ rpcUrl: 'https://sandbox-rpc.nodex.invalid/', fetchImpl: sandboxFetch }),
    jupiter: new JupiterClient({ apiKey: 'sandbox', baseUrl: 'https://api.jup.ag/swap/v1', fetchImpl: sandboxFetch }),
    raydium: new RaydiumClient({ fetchImpl: sandboxFetch }),
  };
  // Same surface as gateway.clientForRun, without metering: sandbox runs use no provider quota.
  const client = {
    get: (path, query) => raw.get(path, query),
    solana: Object.fromEntries(['getMint', 'getLargestAccounts', 'getSignatureStatuses', 'getAccountMeta', 'getSlot', 'getAccounts', 'getTokenAccountsByOwner', 'getEpochInfo', 'simulateTransaction']
      .map((name) => [name, (...args) => raw.solana[name](...args)])),
    jupiter: {
      configured: true,
      getQuote: (request) => raw.jupiter.getQuote(request),
      getToken: (mint) => raw.jupiter.getToken(mint),
      getPrices: (mints) => raw.jupiter.getPrices(mints),
      getLendTokens: () => raw.jupiter.getLendTokens(),
    },
    raydium: { configured: true, getPoolsByMint: (mint, options) => raw.raydium.getPoolsByMint(mint, options) },
  };
  const extended = withDlmmSandbox(lpHistorySandbox(walletTapeSandbox(trenchSandbox(client))));
  return { world: SANDBOX_WORLD, clientForRun: () => extended };
}
