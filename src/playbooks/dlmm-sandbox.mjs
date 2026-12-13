import fixture from '../fixtures/dlmm.json' with { type: 'json' };
import { WSOL } from '../solana-programs.mjs';
import { binArrayAddress, decodeDlmmPair } from './dlmm-state.mjs';

// Public account bytes from mainnet, 2026-12-12. All turnover and quote
// examples are synthetic and are only installed in the sandbox client.
const { poolAddress, slot } = fixture;
const account = (address, value) => ({
  address, owner: value.owner, slot, exists: true, executable: false, data: Buffer.from(value.bytes, 'base64'),
});
export const SANDBOX_DLMM_PAIR = account(poolAddress, fixture.pair);
const pair = decodeDlmmPair(SANDBOX_DLMM_PAIR);
const token = pair.mintX;
const binKey = binArrayAddress(poolAddress, Math.floor(pair.activeId / 70));
const accounts = new Map([
  [poolAddress, SANDBOX_DLMM_PAIR], [binKey, account(binKey, fixture.binArray)],
  [token, account(token, fixture.mints[0])], [WSOL, account(WSOL, fixture.mints[1])],
]);
const spot = 1.002 ** pair.activeId / 1000;
const market = {
  id: 'solana_' + poolAddress,
  attributes: { name: 'Punch / SOL', address: poolAddress, base_token_price_quote_token: String(spot), reserve_in_usd: '73000' },
  relationships: { dex: { data: { id: 'meteora' } }, base_token: { data: { id: 'solana_' + token } },
    quote_token: { data: { id: 'solana_' + WSOL } } },
};
const now = Date.parse('2026-12-12T04:37:36Z');
const tape = Array.from({ length: 18 }, (_, i) => {
  const buy = i % 2 === 0;
  const amount = 1000 + 200 * i;
  const size = spot * (buy ? 1.005 : 0.995) * amount;
  return { id: 'test-swap-' + i, attributes: {
    block_timestamp: new Date(now - (i + 1) * 47000).toISOString(), from_token_address: buy ? WSOL : token,
    to_token_address: buy ? token : WSOL, volume_in_usd: String(size * 58),
    from_token_amount: String(buy ? size : amount), to_token_amount: String(buy ? amount : size),
  } };
});
const ours = meta => /^pb\.solana\.(fee_pools|compare_ranges|reset_or_wait|trade_or_lp)$/.test(meta?.toolId);
const ok = data => ({ data: structuredClone(data), meta: { fetchedAt: new Date(now).toISOString(), requestId: 'sandbox-dlmm' } });

export function withDlmmSandbox(client) {
  return {
    ...client,
    async get(path, query, meta) {
      if (!ours(meta)) return client.get(path, query, meta);
      const prefix = '/onchain/networks/solana';
      if (path === prefix + '/pools/' + poolAddress + '/trades') return ok({ data: tape });
      if (path === prefix + '/pools/' + poolAddress) return ok({ data: market });
      if (path.startsWith(prefix + '/pools/')) return ok({ data: null });
      const show = ['/dexes/meteora/pools', '/tokens/' + token + '/pools', '/tokens/' + WSOL + '/pools'];
      return ok({ data: show.some(value => prefix + value === path) ? [market] : [] });
    },
    solana: {
      ...client.solana,
      async getAccounts(addresses, options, meta) {
        if (!ours(meta)) return client.solana.getAccounts(addresses, options, meta);
        return ok({ slot, accounts: addresses.map(address => {
          const item = accounts.get(address);
          return item ? { ...item, data: item.data.subarray(0, options.length) } : { address, exists: false };
        }) });
      },
    },
    jupiter: {
      ...client.jupiter,
      async getQuote(request, meta) {
        if (!ours(meta)) return client.jupiter.getQuote(request, meta);
        const out = Math.floor(Number(request.amount) * 1000 * spot * 0.995);
        return ok({ ...request, outAmount: String(out), otherAmountThreshold: String(Math.floor(out * 0.99)) });
      },
    },
  };
}
