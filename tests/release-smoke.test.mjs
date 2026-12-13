import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const beta = join(cwd, 'config/rate-card-v1.json');
const previous = join(cwd, 'config/rate-card-v1-initial.json');
const paid = join(cwd, 'config/rate-card-market-outlook.json');
const read = async path => JSON.parse(await readFile(path, 'utf8'));
const write = (path, contents) => writeFile(path, JSON.stringify(contents));
const smoke = (...args) => promisify(execFile)(process.execPath, ['scripts/release-smoke.mjs', ...args], { cwd, timeout: 12_000 });

async function local(t, mode) {
  const dir = await mkdtemp(join(tmpdir(), 'nodex-release-smoke-'));
  const card = mode === 'compatibility' ? paid : beta;
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd, stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      PATH: process.env.PATH, HOST: '127.0.0.1', PORT: '0', CRYPTONODE_GATEWAY_DB: join(dir, 'gateway.sqlite'), CRYPTONODE_POOL_WATCH_DB: ':memory:',
      CRYPTONODE_CATALOG: mode, CRYPTONODE_RATE_CARD: await readFile(card, 'utf8'), CRYPTONODE_WATCHES: 'false',
      CRYPTONODE_ACCOUNTS: 'false', CRYPTONODE_PUBLIC_ORIGIN: '', CRYPTONODE_PREVIOUS_PUBLIC_ORIGIN: '', CRYPTONODE_TRUSTED_PROXY_IP: '',
      PRIVY_APP_ID: '', PRIVY_APP_SECRET: '', CRYPTONODE_SOLANA_PAYMENT_NETWORK: '', CRYPTONODE_SIGNUP_CREDIT_MICROS: '0',
      CRYPTONODE_ATTESTATION_KEY_FILE: '', CRYPTONODE_PROVIDER_KEY_SECRET_FILE: '',
      CG_API_KEY: 'offline-fixture', CG_MANAGED_ACCESS: 'true', JUPITER_API_KEY: 'offline-fixture', RAYDIUM_API_ENABLED: 'true',
      SOLANA_RPC_URL: 'https://fixture.invalid/rpc',
    },
  });
  const lines = createInterface({ input: child.stdout });
  const done = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await done;
    lines.close();
    await rm(dir, { recursive: true, force: true });
  });
  const [first] = await Promise.race([once(lines, 'line'), done]);
  const origin = first.match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const baseline = join(dir, 'baseline.json'), artifact = join(dir, 'candidate.json');
  const run = (operation, url = origin) => smoke(operation, url, mode, card, baseline, artifact);
  return { dir, baseline, artifact, origin, run };
}

test('the 15 and 28 beta profiles require exact zero-priced IDs and version', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'nodex-smoke-cards-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const validate = path => smoke('validate', '-', 'playbooks', path);
  for (const path of [previous, beta]) {
    await validate(path);
    const card = await read(path);
    delete card.tools['pb.solana.token_safety'];
    card.tools['pb.solana.typo'] = 0;
    const wrong = join(dir, 'wrong.json');
    await write(wrong, card);
    await assert.rejects(validate(wrong), /Unapproved beta/);
  }
  const versionMismatch = join(dir, 'mismatched.json');
  await write(versionMismatch, { ...(await read(beta)), version: (await read(previous)).version });
  await assert.rejects(validate(versionMismatch), /Unapproved beta/);
});

for (const mode of ['compatibility', 'playbooks']) {
  test(`routine ${mode} release verifies the exact unpacked artifact, API and MCP contracts`, { timeout: 30_000 }, async t => {
    const { run, baseline, artifact, origin } = await local(t, mode);
    await run('capture');
    await run('preflight');
    await run('candidate', '-');
    await run('check');
    const before = await read(baseline);
    assert.equal(Object.keys(before.catalog).length, mode === 'compatibility' ? 53 : 28);
    assert.equal(Boolean(before.mcp.get_approval), mode === 'compatibility');
    for (const file of ['SKILL.md', 'PLAYBOOK-CARDS.md']) {
      const guide = await (await fetch(origin + '/' + file)).text();
      for (const label of ['Trenching Terminal', 'Meteora LP Workbench']) {
        assert.equal(guide.includes(label), mode === 'playbooks', file + ' guidance for ' + mode);
      }
    }
    // Rehearse the v18 upgrade in both profiles. Only the new widget URI
    // and optional run_playbook mode guard may differ. Legacy builds also
    // advertise the retired fixture discovery tool.
    const v18 = 'ui://nodex/run-card-v18.html';
    const v19 = 'ui://nodex/run-card-v19.html';
    const v20 = 'ui://nodex/run-card-v20.html';
    const v1 = 'ui://tracepier/v1.1/run-card.html';
    assert.equal(before.cardUri, v1);
    assert.ok(before.resources.includes(v19));
    assert.ok(before.resources.includes(v20));
    const oldResources = before.resources.filter(uri => ![v19,v20,v1].includes(uri));
    assert.ok(oldResources.includes(v18));
    const old = structuredClone({ ...before, cardUri: v18, resources: oldResources });
    old.mcp.get_test_world = { type: 'object', properties: {} };
    const schema = old.mcp.run_playbook;
    assert.deepEqual(schema.properties.expectedMode, { type: 'string', enum: ['test', 'live'] });
    assert.ok(!schema.required.includes('expectedMode'));
    delete schema.properties.expectedMode;
    await write(baseline, old);
    // The artifact writer requires a fresh path for each rehearsal.
    await rm(artifact);
    await run('candidate', '-');
    await run('check');
    const candidate = await read(artifact);
    assert.equal(candidate.cardUri, v1);
    assert.deepEqual(candidate.resources, before.resources);
    schema.required.push('idempotencyKey');
    await write(baseline, old);
    await assert.rejects(run('check'), /differs from the checked candidate/);
    schema.required.pop();
    await write(baseline, old);
    if (mode === 'playbooks') {
      candidate.catalog['pb.solana.price_exit'].inputSchema.required = [];
      await write(artifact, candidate);
      await assert.rejects(run('check'), /differs from the checked candidate/);
    }
  });
}

test('a 15 → 28 promotion accepts only the optional launch focus change and cannot pass on the old service', { timeout: 30_000 }, async t => {
  const { origin, run, baseline } = await local(t, 'playbooks');
  const old = await read(previous);
  // Reuse the actual loopback service with the previous public API shape.
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const upstream = await fetch(origin + req.url, {
      method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') });
    if (!['/v1/tools', '/v1/playbooks'].includes(req.url)) return res.end(await upstream.text());
    const body = await upstream.json(), key = body.tools ? 'tools' : 'playbooks';
    if (body.counts) body.counts.playbooks = 15;
    body[key] = body[key].filter(tool => Object.hasOwn(old.tools, tool.id));
    for (const tool of body[key]) {
      tool.pricing.version = old.version;
      if (tool.id === 'pb.solana.launch_triage') delete tool.inputSchema.properties.focus;
    }
    res.end(JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const oldOrigin = 'http://127.0.0.1:' + server.address().port;
  await run('capture', oldOrigin);
  await run('preflight', oldOrigin);
  await assert.rejects(run('preflight'), /Service changed since/);
  await run('candidate', '-');
  await assert.rejects(run('check', oldOrigin), /Catalog prices differ/);
  await run('check');
  const before = await read(baseline);
  before.catalog['pb.solana.launch_triage'].inputSchema.required = ['focus'];
  await write(baseline, before);
  await assert.rejects(run('candidate', '-'), /Existing API entry or access changed/);
});

