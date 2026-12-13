import test from 'node:test';
import assert from 'node:assert/strict';
import { CoinGeckoClient } from '../src/coingecko-client.mjs';
import { AppError } from '../src/errors.mjs';

test('CoinGecko client injects the key in the configured header and returns provenance', async () => {
  let captured;
  const client = new CoinGeckoClient({
    apiKey: 'test-secret',
    baseUrl: 'https://pro-api.coingecko.com/api/v3',
    fetchImpl: async (url, options) => {
      captured = { url: String(url), options };
      return { ok: true, status: 200, text: async () => '{"data":{"ok":true}}' };
    },
  });
  const result = await client.get('/ping');
  assert.equal(captured.options.headers['x-cg-pro-api-key'], 'test-secret');
  assert.equal(new URL(captured.url).searchParams.has('x_cg_pro_api_key'), false);
  assert.equal(result.data.data.ok, true);
  assert.equal(result.meta.provider, 'coingecko');
  assert.ok(result.meta.requestId);
  assert.ok(result.meta.fetchedAt);
});

test('CoinGecko client fails clearly when no API key is configured', async () => {
  const client = new CoinGeckoClient({ apiKey: '', baseUrl: 'https://pro-api.coingecko.com/api/v3' });
  await assert.rejects(() => client.get('/ping'), (error) => error instanceof AppError && error.code === 'COINGECKO_API_KEY_MISSING');
});

test('CoinGecko client accepts arrays only for known list endpoints', async () => {
  const payload = [{ id: 'solana-ecosystem' }];
  const client = new CoinGeckoClient({
    apiKey: 'test-secret', baseUrl: 'https://pro-api.coingecko.com/api/v3',
    fetchImpl: async () => Response.json(payload),
  });
  assert.deepEqual((await client.get('/coins/categories')).data, payload);
  assert.deepEqual((await client.get('/insights')).data, payload);
  assert.deepEqual((await client.get('/derivatives/underlyings')).data, payload);
  await assert.rejects(() => client.get('/ping'), { code: 'COINGECKO_INVALID_RESPONSE' });
});

test('CoinGecko client returns rate-limit provenance without upstream error text', async () => {
  const client = new CoinGeckoClient({
    apiKey: 'test-secret',
    baseUrl: 'https://pro-api.coingecko.com/api/v3',
    fetchImpl: async () => Response.json({ error: 'reflected test-secret' }, { status: 429 }),
  });
  await assert.rejects(() => client.get('/ping'), (error) => {
    assert.equal(error.code, 'COINGECKO_RATE_LIMITED');
    assert.equal(error.details.upstreamStatus, 429);
    assert.ok(error.details.requestId);
    assert.doesNotMatch(JSON.stringify(error), /test-secret/);
    return true;
  });
});

test('CoinGecko client treats malformed success responses as errors', async () => {
  const client = new CoinGeckoClient({
    apiKey: 'test-secret',
    baseUrl: 'https://pro-api.coingecko.com/api/v3',
    fetchImpl: async () => new Response('not JSON'),
  });
  await assert.rejects(() => client.get('/ping'), (error) => {
    assert.equal(error.code, 'COINGECKO_INVALID_RESPONSE');
    assert.equal(error.details.upstreamStatus, 200);
    return true;
  });
});

test('CoinGecko client maps a timeout while reading a response body', async () => {
  const client = new CoinGeckoClient({
    apiKey: 'test-secret',
    baseUrl: 'https://pro-api.coingecko.com/api/v3',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async text() { throw new DOMException('slow body', 'AbortError'); },
    }),
  });
  await assert.rejects(() => client.get('/ping'), (error) => {
    assert.equal(error.code, 'COINGECKO_TIMEOUT');
    assert.equal(error.details.upstreamStatus, 200);
    return true;
  });
});
