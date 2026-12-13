import { createHash } from 'node:crypto';
import { encodeBase58 } from '../solana-client.mjs';
import { associatedTokenAddress, PROGRAMS, pubkeyBytes, WSOL } from '../solana-programs.mjs';
import { PUMP, pumpCurveAddress } from './trench-pump.mjs';

// Synthetic, local-only market with a rebound and a false positive. A block of
// same-sender purchases should not be ranked above several current holders.
const address = (str) => encodeBase58(createHash('sha256').update(str).digest());
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const DEMO = [address('wave:sample'), address('wave:repeat')];
const SLOT = 478_550_000;
const MARKETS = new Map([...DEMO.map((mint) => [pumpCurveAddress(mint), mint]), [address('nodex-sandbox-pool:' + BONK), BONK]]);
const BUYERS = Array.from({ length: 6 }, (_, i) => address('wave:buyer:' + i));
const metadata = (provider) => ({ provider, requestId: 'sandbox-trench-' + provider, fetchedAt: new Date().toISOString() });
const make = (data, provider) => ({ data, meta: metadata(provider) });
const signature = (mint, i) => encodeBase58(createHash('sha512').update(mint + ':trade:' + i).digest());
const finalized = new Set();
const accounts = new Map();
for (const mint of MARKETS.values()) {
  for (let i = 0; i < 6; i++) {
    const owner = BUYERS[i];
    const data = Buffer.alloc(165);
    data.set(pubkeyBytes(mint));
    data.set(pubkeyBytes(owner), 32);
    data.writeBigUInt64LE(10_000_000n, 64);
    data[108] = 1;
    accounts.set(associatedTokenAddress(owner, mint), { owner: PROGRAMS.token, data });
  }
  for (let i = 0; i < 7; i++) finalized.add(signature(mint, i));
  if (mint === BONK) continue;
  const data = Buffer.alloc(115);
  data.set([23, 183, 248, 55, 96, 216, 172, 96]);
  data.set(pubkeyBytes(address('wave:creator:' + mint)), 49);
  accounts.set(pumpCurveAddress(mint), { owner: PUMP, data });
}

function trades(mint) {
  const end = Math.floor(Date.now() / 60_000) * 60_000;
  return [179, 167, 150, 110, 55, 33, 15].map((seconds, i) => {
    const buy = i !== 3;
    const quote = mint === BONK ? 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' : WSOL;
    const price = mint === BONK ? 0.000001988 : 0.01;
    return { attributes: {
      block_timestamp: new Date(end - seconds * 1000).toISOString(), block_number: SLOT, kind: buy ? 'buy' : 'sell',
      tx_hash: signature(mint, i), tx_from_address: BUYERS[mint === DEMO[1] || !buy ? 0 : i < 3 ? i : i - 1],
      from_token_address: buy ? quote : mint, to_token_address: buy ? mint : quote,
      price_from_in_usd: buy ? null : price, price_to_in_usd: buy ? price : null, volume_in_usd: String(10 + i),
    } };
  }).reverse();
}

function market(mint) {
  const curve = pumpCurveAddress(mint);
  return { id: 'solana_' + curve, attributes: {
    address: curve, name: 'WAVE / SOL', base_token_price_usd: '0.01', reserve_in_usd: '50000',
    pool_created_at: new Date(Date.now() - 3600_000).toISOString(),
  }, relationships: {
    base_token: { data: { id: 'solana_' + mint } }, quote_token: { data: { id: 'solana_' + WSOL } },
    dex: { data: { id: 'pump-fun' } },
  } };
}

export function trenchSandbox(client) {
  return {
    ...client,
    async get(path, query, options) {
      if (path === '/onchain/pools/megafilter' && options?.toolId === 'pb.solana.second_wave') {
        return make({ data: query.dexes === 'pumpswap' ? [] : DEMO.map(market) }, 'coingecko');
      }
      if (path === '/onchain/search/pools' && query?.query?.toUpperCase() === 'WAVE') return make({ data: DEMO.map(market) }, 'coingecko');
      const pool = path.match(/^\/onchain\/networks\/solana\/pools\/([^/]+)\/trades$/)?.[1];
      if (MARKETS.has(pool)) return make({ data: trades(MARKETS.get(pool)) }, 'coingecko');
      const mint = path.match(/^\/onchain\/networks\/solana\/tokens\/([^/]+)\/(?:pools|info)$/)?.[1];
      if (DEMO.includes(mint)) {
        return make({ data: path.endsWith('/pools') ? [market(mint)] : { attributes: {
          address: mint, decimals: 6, symbol: 'WAVE', mint_authority: 'no', freeze_authority: 'no',
        } } }, 'coingecko');
      }
      return client.get(path, query, options);
    },
    solana: {
      ...client.solana,
      async getMint(mint, options) {
        if (!DEMO.includes(mint)) return client.solana.getMint(mint, options);
        return make({ address: mint, slot: SLOT, mintAuthority: null, freezeAuthority: null, program: PROGRAMS.token,
          supplyRaw: '1000000000000000', decimals: 6, extensions: [] }, 'solana');
      },
      async getAccounts(addresses, options = {}, meta) {
        const result = await client.solana.getAccounts(addresses, options, meta);
        const offset = options.offset ?? 0;
        return { ...result, data: { ...result.data, accounts: result.data.accounts.map((a) => {
          const demo = accounts.get(a.address);
          return demo ? { ...a, exists: true, owner: demo.owner, executable: false,
            data: Buffer.from(demo.data.subarray(offset, offset + (options.length ?? 0))) } : a;
        }) } };
      },
      async getSignatureStatuses(signatures, options) {
        if (!signatures.every((s) => finalized.has(s))) return client.solana.getSignatureStatuses(signatures, options);
        return make({ contextSlot: SLOT, statuses: signatures.map((s) => ({ signature: s, slot: SLOT, confirmationStatus: 'finalized', outcome: 'succeeded' })) }, 'solana');
      },
    },
    jupiter: {
      ...client.jupiter,
      async getQuote(args, options) {
        if (!DEMO.includes(args.inputMint) || args.outputMint !== WSOL) return client.jupiter.getQuote(args, options);
        const amount = BigInt(args.amount) * 10n / 63n;
        return make({ ...args, inAmount: args.amount, outAmount: String(amount),
          otherAmountThreshold: String(amount * BigInt(10000 - args.slippageBps) / 10000n),
          swapMode: 'ExactIn', priceImpactPct: 0.001, route: [{ label: 'Sandbox' }] }, 'jupiter');
      },
    },
  };
}
