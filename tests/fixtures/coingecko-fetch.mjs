const mint = 'So11111111111111111111111111111111111111112';
const tokenPool = '8GosfJPTmvTmVGY52su4z42FVdFFXnD37iu8Cvhbn3nm';
const pool = {
  id: `solana_${tokenPool}`,
  attributes: {
    address: tokenPool,
    name: 'Fixture pool',
    pool_created_at: new Date(Date.now() - 3_600_000).toISOString(),
    reserve_in_usd: '67000',
    volume_usd: { h24: '47000' },
    transactions: { h24: { buys: 31, sells: 45 } },
  },
  relationships: { base_token: { data: { id: `solana_${mint}` } } },
};

// Loaded only by fixture subprocesses. Unexpected requests never reach the network.
// Workspace key checks: one paid fixture key answers /key on the pro host. Every other key is rejected on
// both hosts, the way CoinGecko answers an unknown key.
export const WORKSPACE_COINGECKO_KEY = 'CG-workspace-fixture-key';

globalThis.fetch = async (input, options) => {
  const url = new URL(input);
  if (url.pathname === '/api/v3/key' || (url.hostname === 'api.coingecko.com' && url.pathname === '/api/v3/ping')) {
    const headers = new Headers(options?.headers);
    if (url.hostname === 'pro-api.coingecko.com' && headers.get('x-cg-pro-api-key') === WORKSPACE_COINGECKO_KEY) return Response.json({ plan: 'Analyst' });
    return Response.json({ status: { error_code: 10002 } }, { status: 401 });
  }
  if (url.hostname !== 'pro-api.coingecko.com') return new Response(null, { status: 404 });
  const path = url.pathname.replace(/^\/api\/v3/, '');
  if (path === '/onchain/pools/megafilter') {
    if (url.searchParams.get('networks') !== 'solana' || url.searchParams.get('pool_created_hour_max') !== '24' || url.searchParams.get('reserve_in_usd_min') !== '50000') {
      return new Response(null, { status: 400 });
    }
    return Response.json({ data: [pool] });
  }
  if (path === `/onchain/networks/solana/tokens/${mint}/info`) {
    return Response.json({ data: { attributes: {
      address: mint,
      name: 'Fixture token',
      symbol: 'FIX',
      mint_authority: 'no',
      freeze_authority: 'no',
      holders: { distribution_percentage: { top_10: '18.2' } },
    } } });
  }
  if (path === `/onchain/networks/solana/tokens/${mint}/pools`) return Response.json({ data: [pool] });
  if (path === `/onchain/simple/networks/solana/token_price/${mint}`) {
    // The workspace fixture key gets a different price, so a test can tell which key a run used.
    const price = new Headers(options?.headers).get('x-cg-pro-api-key') === WORKSPACE_COINGECKO_KEY ? '150.25' : '123.45';
    return Response.json({ data: { attributes: { token_prices: { [mint]: price } } } });
  }
  return new Response(null, { status: 404 });
};
