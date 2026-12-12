import { WORKSPACE_COINGECKO_KEY } from './coingecko-fetch.mjs';

const mint = 'So11111111111111111111111111111111111111112';
const rpcUrl = 'https://gateway-fixture.invalid/private-rpc-credential';
const coinGeckoFixtureFetch = globalThis.fetch;
const privyJwk = process.env.CRYPTONODE_FIXTURE_PRIVY_JWK;

globalThis.fetch = async (input, options) => {
  const url = new URL(input.url ?? input);
  if (url.origin === 'https://api.privy.io' && privyJwk) {
    const appId = process.env.PRIVY_APP_ID;
    if (url.pathname === `/v1/apps/${appId}/jwks.json`) return Response.json({ keys: [JSON.parse(privyJwk)] });
    const headers = new Headers(options?.headers ?? input.headers);
    const expectedAuthorization = 'Basic ' + Buffer.from(`${appId}:${process.env.PRIVY_APP_SECRET}`).toString('base64');
    if (headers.get('privy-app-id') !== appId || headers.get('authorization') !== expectedAuthorization) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const user = /^\/v1\/users\/(did:privy:([a-z]+))$/.exec(decodeURIComponent(url.pathname));
    if (!user) return Response.json({ error: 'User not found' }, { status: 404 });
    return Response.json({
      id: user[1],
      is_guest: false,
      linked_accounts: [{ type: 'email', address: `${user[2]}@example.test`, verified_at: 10 }],
    });
  }
  if (url.href === 'https://payment-fixture.invalid/') {
    const { id, method, params } = JSON.parse(options.body);
    if (method !== 'getGenesisHash' && method !== 'getTransaction') return new Response(null, { status: 400 });
    const result = method === 'getGenesisHash' ? 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG' : null;
    if (method === 'getTransaction' && params[1]?.commitment !== 'finalized') return new Response(null, { status: 400 });
    return Response.json({ jsonrpc: '2.0', id, result });
  }
  if (url.href === rpcUrl) {
    const request = JSON.parse(options.body);
    if (options.method !== 'POST' || request.method !== 'getAccountInfo' || request.params[0] !== mint
      || request.params[1]?.encoding !== 'jsonParsed' || request.params[1]?.commitment !== 'finalized'
      || new Headers(options.headers).has('authorization')) {
      return new Response(null, { status: 400 });
    }
    return Response.json({
      jsonrpc: '2.0',
      id: request.id,
      result: {
        context: { slot: 234567890 },
        value: {
          owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
          executable: false,
          data: {
            program: 'spl-token',
            parsed: {
              type: 'mint',
              info: {
                supply: '9007199254740993',
                decimals: 9,
                mintAuthority: '11111111111111111111111111111111',
                freezeAuthority: null,
                isInitialized: true,
              },
            },
          },
        },
      },
    });
  }
  // Workspace key checks go to the CoinGecko fixture, which accepts one paid fixture key.
  if (['/api/v3/key', '/api/v3/ping'].includes(url.pathname)) return coinGeckoFixtureFetch(url, options);
  const headers = new Headers(options.headers);
  if (url.hostname !== 'pro-api.coingecko.com' || options.method !== 'GET'
    || !['private-coingecko-credential', WORKSPACE_COINGECKO_KEY].includes(headers.get('x-cg-pro-api-key')) || headers.has('authorization')) {
    return new Response(null, { status: 400 });
  }
  return coinGeckoFixtureFetch(url, options);
};
