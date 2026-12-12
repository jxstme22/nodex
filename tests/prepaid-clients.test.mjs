import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { promisify } from 'node:util';
import { createPlatformClient } from '../src/platform-client.mjs';

const API_KEY = `cnk_${'b'.repeat(43)}`;
const TOOL_ID = 'cn.solana.batch_prices';
const QUOTE_ID = '00000000-0000-4000-8000-000000000001';
const RUN_ID = '00000000-0000-4000-8000-000000000002';
const ARGUMENTS = { tokenAddresses: ['So11111111111111111111111111111111111111112'] };
const IDEMPOTENCY_KEY = 'run-solana-prices-1';
const execFileAsync = promisify(execFile);
const cwd = new URL('../', import.meta.url);

test('platform preserves pending runs and failed receipts without synthesizing a paid retry', async () => {
  let calls = 0;
  const platform = createPlatformClient({
    gatewayUrl: 'https://gateway.example.test', apiKey: API_KEY,
    async fetchImpl(url, options) {
      calls += 1;
      assert.equal(url, 'https://gateway.example.test/v1/runs');
      assert.equal(options.headers.authorization, `Bearer ${API_KEY}`);
      assert.equal(options.headers['idempotency-key'], IDEMPOTENCY_KEY);
      assert.deepEqual(JSON.parse(options.body), { quoteId: QUOTE_ID, arguments: ARGUMENTS });
      if (calls === 1) return Response.json({ run: { id: RUN_ID, status: 'running' }, replayed: true }, { status: 202 });
      return Response.json({ run: { id: RUN_ID, status: 'failed', result: { error: { message: API_KEY } } }, replayed: true }, { status: 502 });
    },
  });

  await assert.rejects(platform.paidRun(QUOTE_ID, ARGUMENTS, 'key with spaces'), { code: 'INVALID_ARGUMENT' });
  const pending = await platform.paidRun(QUOTE_ID, ARGUMENTS, IDEMPOTENCY_KEY);
  assert.equal(pending.run.status, 'running');
  assert.equal(calls, 1);
  const failed = await platform.paidRun(QUOTE_ID, ARGUMENTS, IDEMPOTENCY_KEY);
  assert.equal(failed.run.status, 'failed');
  assert.equal(failed.run.result.error.message, '[redacted]');
  assert.equal(calls, 2);
});

test('CLI and MCP expose explicit prepaid execution, receipts, and account reads', { timeout: 8_000 }, async (t) => {
  const requests = [];
  const quote = { id: QUOTE_ID, toolId: TOOL_ID, maxCostMicros: 250 };
  const run = { id: RUN_ID, toolId: TOOL_ID, status: 'complete', billing: { chargedMicros: 250 } };
  const server = createServer(async (request, response) => {
    const parts = [];
    for await (const part of request) parts.push(part);
    const body = parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : null;
    requests.push({ path: request.url, method: request.method, body, key: request.headers['idempotency-key'], auth: request.headers.authorization });
    let status = 200;
    let output;
    if (request.url === '/v1/quotes') {
      output = { quote };
      status = 201;
    } else if (request.url === '/v1/runs' && request.method === 'POST') {
      output = { run, replayed: false };
    } else if (request.url === `/v1/runs/${RUN_ID}`) {
      output = { run };
    } else if (request.url.startsWith('/v1/runs')) {
      output = { runs: [run] };
    } else if (request.url === '/v1/balance') {
      output = { availableMicros: 750 };
    } else {
      output = { error: { code: 'QUOTE_REQUIRED', message: 'Quote required.' } };
      status = 409;
    }
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(output));
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const env = {
    ...process.env,
    CRYPTONODE_GATEWAY_URL: `http://127.0.0.1:${server.address().port}`,
    CRYPTONODE_API_KEY: API_KEY,
    CG_API_KEY: '',
    SOLANA_RPC_URL: '',
  };
  const cli = async (...args) => JSON.parse((await execFileAsync(process.execPath, ['src/cli.mjs', ...args], { cwd, env })).stdout);

  await assert.rejects(cli('run', TOOL_ID, JSON.stringify(ARGUMENTS)), (error) => JSON.parse(error.stderr).error.code === 'QUOTE_REQUIRED');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/v1/execute');
  assert.deepEqual(await cli('quote', TOOL_ID, JSON.stringify(ARGUMENTS), '--max-cost-micros', '250'), { quote });
  assert.equal(requests.length, 2);
  assert.deepEqual(await cli('paid-run', QUOTE_ID, JSON.stringify(ARGUMENTS), '--idempotency-key', IDEMPOTENCY_KEY), { run, replayed: false });
  assert.deepEqual(await cli('receipt', RUN_ID), { run });
  assert.deepEqual(await cli('runs', '--limit', '4'), { runs: [run] });
  assert.deepEqual(await cli('balance'), { availableMicros: 750 });

  const child = spawn(process.execPath, ['src/mcp.mjs'], { cwd, env, stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout });
  t.after(() => { lines.close(); child.kill(); });
  let id = 0;
  async function mcp(method, params) {
    const requestId = ++id;
    const pending = once(lines, 'line');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params })}\n`);
    const [line] = await pending;
    const reply = JSON.parse(line);
    assert.equal(reply.id, requestId);
    assert.ifError(reply.error);
    return reply.result;
  }
  await mcp('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'test', version: '1.0.0' }, capabilities: {} });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const list = await mcp('tools/list', {});
  assert.ok(list.tools.some((tool) => tool.name === 'run_quoted_tool'));
  const quoted = await mcp('tools/call', { name: 'quote_tool', arguments: { toolId: TOOL_ID, arguments: ARGUMENTS, maxCostMicros: 250 } });
  assert.deepEqual(quoted.structuredContent, { quote });
  const executed = await mcp('tools/call', { name: 'run_quoted_tool', arguments: { quoteId: QUOTE_ID, arguments: ARGUMENTS, idempotencyKey: IDEMPOTENCY_KEY } });
  assert.deepEqual(executed.structuredContent, { run, replayed: false });

  assert.ok(requests.every((request) => request.auth === `Bearer ${API_KEY}`));
  assert.deepEqual(requests.filter((request) => request.path === '/v1/quotes').map((request) => request.body), [
    { toolId: TOOL_ID, arguments: ARGUMENTS, maxCostMicros: 250 }, { toolId: TOOL_ID, arguments: ARGUMENTS, maxCostMicros: 250 },
  ]);
  assert.deepEqual(requests.filter((request) => request.path === '/v1/runs' && request.method === 'POST').map((request) => [request.body, request.key]), [
    [{ quoteId: QUOTE_ID, arguments: ARGUMENTS }, IDEMPOTENCY_KEY], [{ quoteId: QUOTE_ID, arguments: ARGUMENTS }, IDEMPOTENCY_KEY],
  ]);
  assert.equal(requests[4].path, '/v1/runs?limit=4');
});
