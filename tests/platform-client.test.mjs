import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import test from 'node:test';
import { createPlatformClient } from '../src/platform-client.mjs';

const apiKey = `cnk_${'a'.repeat(43)}`;
const mint = 'So11111111111111111111111111111111111111112';
const cwd = new URL('../', import.meta.url);
const execFileAsync = promisify(execFile);

test('gateway client keeps its token off discovery calls and does not follow redirects', async () => {
  const client = createPlatformClient({
    gatewayUrl: 'https://gateway.example.test/router/', apiKey,
    async fetchImpl(url, options) {
      assert.equal(url, 'https://gateway.example.test/router/v1/discover');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.authorization, undefined);
      assert.deepEqual(JSON.parse(options.body), { query: 'find mint facts' });
      return Response.json({ results: [] });
    },
  });
  assert.deepEqual(await client.discover({ query: 'find mint facts' }), { results: [] });
  for (const gatewayUrl of ['http://gateway.example.test', 'https://user:secret@gateway.example.test', 'https://gateway.example.test?token=secret']) {
    assert.throws(() => createPlatformClient({ gatewayUrl, apiKey }), { code: 'INVALID_GATEWAY_URL' });
  }
});

test('gateway client preserves structured workflow failures and redacts the configured key', async () => {
  const client = createPlatformClient({
    gatewayUrl: 'https://gateway.example.test', apiKey,
    async fetchImpl(url, options) {
      assert.equal(options.headers.authorization, `Bearer ${apiKey}`);
      if (url.endsWith('/research')) {
        return Response.json({ status: 'failed', evidence: [{ message: `Invalid input ${apiKey}` }] }, { status: 429 });
      }
      return Response.json({ error: { code: 'INVALID_GATEWAY_KEY', message: `Invalid ${apiKey}` } }, { status: 401 });
    },
  });
  assert.deepEqual(await client.research({ query: 'review this token' }), {
    status: 'failed', evidence: [{ message: 'Invalid input [redacted]' }],
  });
  await assert.rejects(client.usage(), { code: 'INVALID_GATEWAY_KEY', status: 401, message: 'Invalid [redacted]' });
  const publicClient = createPlatformClient({ gatewayUrl: 'https://gateway.example.test', fetchImpl: () => assert.fail('no protected HTTP call') });
  await assert.rejects(publicClient.usage(), { code: 'GATEWAY_API_KEY_REQUIRED' });
});

test('CLI and MCP call the hosted gateway using a TracePier key alone', { timeout: 5000 }, async (t) => {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    requests.push({ path: request.url, auth: request.headers.authorization, body });
    const payload = request.url === '/v1/usage' ? { used: 2, limit: 10 }
      : request.url === '/v1/workflows/solana-token-profile' ? { status: 'partial', mint: { address: body.tokenAddress } }
        : null;
    response.writeHead(payload ? 200 : 404, { 'content-type': 'application/json' });
    response.end(JSON.stringify(payload ?? { error: { code: 'NOT_FOUND' } }));
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const env = {
    ...process.env,
    CRYPTONODE_GATEWAY_URL: `http://127.0.0.1:${server.address().port}`,
    CRYPTONODE_API_KEY: apiKey,
    CG_API_KEY: '',
    SOLANA_RPC_URL: '',
  };

  const cli = await execFileAsync(process.execPath, ['src/cli.mjs', 'usage'], { cwd, env, timeout: 4000 });
  assert.deepEqual(JSON.parse(cli.stdout), { used: 2, limit: 10 });
  assert.equal(cli.stderr, '');

  const child = spawn(process.execPath, ['src/mcp.mjs'], { cwd, env, stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout });
  t.after(() => { lines.close(); child.kill(); });
  let id = 0;
  async function call(method, params) {
    const requestId = ++id;
    const pending = once(lines, 'line');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params })}\n`);
    const [line] = await pending;
    const reply = JSON.parse(line);
    assert.equal(reply.id, requestId);
    assert.ifError(reply.error);
    return reply.result;
  }
  await call('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'test', version: '1.0.0' }, capabilities: {} });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const result = await call('tools/call', { name: 'solana_token_profile', arguments: { tokenAddress: mint } });
  assert.notEqual(result.isError, true);
  assert.deepEqual(result.structuredContent, { status: 'partial', mint: { address: mint } });
  assert.deepEqual(requests, [
    { path: '/v1/usage', auth: `Bearer ${apiKey}`, body: null },
    { path: '/v1/workflows/solana-token-profile', auth: `Bearer ${apiKey}`, body: { tokenAddress: mint } },
  ]);
});
