import { readFileSync } from 'node:fs';
import { AppError } from '../../src/errors.mjs';
import { pubkeyBytes, PROGRAMS } from '../../src/solana-programs.mjs';

export const ONCHAIN = JSON.parse(readFileSync(new URL('../fixtures/onchain-accounts.json', import.meta.url), 'utf8'));
export const bytes = (base64) => new Uint8Array(Buffer.from(base64, 'base64'));
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const SOL = 'So11111111111111111111111111111111111111112';
export const JITOSOL = 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn';
export const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
export const WALLET = 'CRnkKQTxctQ7LHVN3yssdgJyEksBJeBrDdwZAxBtsJoZ';
export const OTHER_WALLET = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
export const TOKEN_PROGRAM = PROGRAMS.token;
export const meta = (provider, id) => ({ provider, requestId: id, fetchedAt: new Date().toISOString() });

export function tokenAccountBytes({ mint, owner, amount = 0n, delegate = null, delegated = 0n, state = 1, closeAuthority = null }) {
  const data = new Uint8Array(165);
  const view = new DataView(data.buffer);
  data.set(pubkeyBytes(mint), 0);
  data.set(pubkeyBytes(owner), 32);
  view.setBigUint64(64, BigInt(amount), true);
  if (delegate) {
    view.setUint32(72, 1, true);
    data.set(pubkeyBytes(delegate), 76);
  }
  data[108] = state;
  view.setBigUint64(121, BigInt(delegated), true);
  if (closeAuthority) {
    view.setUint32(129, 1, true);
    data.set(pubkeyBytes(closeAuthority), 133);
  }
  return data;
}

// A Solana fake: accounts maps address -> { owner, lamports, data, executable }.
export function chain({ accounts = {}, mints = {}, prices = {}, quotes, epoch = ONCHAIN.epoch.epoch, tokenAccounts = {}, simulate } = {}) {
  const calls = [];
  const read = (address, length = 0) => {
    const account = accounts[address];
    return account
      ? { address, exists: true, owner: account.owner, executable: account.executable ?? false, lamports: account.lamports ?? 1_000_000, slot: 1, data: (account.data ?? new Uint8Array(0)).slice(0, length) }
      : { address, exists: false, owner: null, executable: null, lamports: null, slot: 1, data: null };
  };
  return {
    calls,
    async get(path) {
      calls.push(['coingecko', path]);
      const address = path.split('/token_price/')[1];
      if (address) {
        return { data: { data: { attributes: { token_prices: { [address]: String(prices[address] ?? 1) }, last_trade_timestamp: { [address]: Math.floor(Date.now() / 1000) - 60 } } } }, meta: meta('coingecko', 'cg-price') };
      }
      const info = path.match(/tokens\/([^/]+)\/info$/);
      if (info) return { data: { data: { attributes: { symbol: info[1].slice(0, 4), mint_authority: mints[info[1]]?.mintAuthority ? 'yes' : 'no', freeze_authority: 'no', is_honeypot: 'no', holders: { distribution_percentage: { top_10: '20' } } } } }, meta: meta('coingecko', 'cg-info') };
      throw new Error(`Unexpected path ${path}`);
    },
    solana: {
      async getMint(address) {
        calls.push(['mint', address]);
        if (!mints[address]) throw new AppError('not found', { code: 'SOLANA_ACCOUNT_NOT_FOUND', status: 404 });
        return { data: { address, supplyRaw: '1000000000', decimals: 6, mintAuthority: null, freezeAuthority: null, program: TOKEN_PROGRAM, slot: 1, extensions: [], ...mints[address] }, meta: meta('solana', `mint:${address}`) };
      },
      async getAccounts(addresses, { length = 0 } = {}) {
        calls.push(['accounts', addresses.length, length]);
        return { data: { slot: 1, accounts: addresses.map((address) => read(address, length)) }, meta: meta('solana', 'accounts') };
      },
      async getEpochInfo() {
        calls.push(['epoch']);
        return { data: { epoch, slotIndex: 1, slotsInEpoch: 432000, slot: 1 }, meta: meta('solana', 'epoch') };
      },
      async getTokenAccountsByOwner(owner, programId) {
        calls.push(['tokenAccounts', programId]);
        return { data: { slot: 1, programId, accounts: tokenAccounts[programId] ?? [], truncated: false }, meta: meta('solana', `ta:${programId}`) };
      },
      async simulateTransaction(transaction, { accounts: addresses = [] } = {}) {
        calls.push(['simulate', addresses.length]);
        return { data: simulate(addresses), meta: meta('solana', 'simulate') };
      },
    },
    jupiter: {
      configured: true,
      async getPrices(list) {
        calls.push(['prices', list.length]);
        return { data: { prices: list.map((mint) => (prices[mint] === undefined ? { mint, priced: false } : { mint, priced: true, usdPrice: prices[mint], liquidityUsd: 5_000_000, decimals: mints[mint]?.decimals ?? (mint === SOL ? 9 : 6) })) }, meta: meta('jupiter', 'prices') };
      },
      async getQuote(request) {
        calls.push(['quote', request.inputMint, request.outputMint, request.amount]);
        const result = quotes?.(request);
        if (!result) throw new AppError('no route', { code: 'JUPITER_NO_ROUTE', status: 404 });
        return { data: { inputMint: request.inputMint, outputMint: request.outputMint, inAmount: request.amount, outAmount: result, otherAmountThreshold: result, swapMode: 'ExactIn', slippageBps: request.slippageBps, priceImpactPct: 0, route: [{ label: 'Fake', inputMint: request.inputMint, outputMint: request.outputMint, percent: 100 }] }, meta: meta('jupiter', 'quote') };
      },
      async getToken(mint) {
        calls.push(['token', mint]);
        return { data: { mint, symbol: 'USDC', isVerified: true, audit: { isSus: false, mintAuthorityDisabled: false, freezeAuthorityDisabled: false } }, meta: meta('jupiter', 'token') };
      },
    },
  };
}

