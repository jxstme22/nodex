import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

const [command, origin, mode, ratePath, baselinePath] = process.argv.slice(2);
assert.ok(['validate', 'capture', 'check'].includes(command), 'Use validate, capture, or check');
assert.ok(['compatibility', 'playbooks'].includes(mode), 'Unknown release catalog');
const rateCard = JSON.parse(readFileSync(ratePath, 'utf8'));
const legacy = mode === 'compatibility';
assert.ok(typeof rateCard?.version === 'string' && /^[\w.-]{1,64}$/.test(rateCard.version), 'Invalid rate card version');
assert.ok(rateCard.tools && typeof rateCard.tools === 'object' && !Array.isArray(rateCard.tools), 'Missing rate card tools');
const entries = Object.entries(rateCard.tools);
assert.equal(entries.length, legacy ? 53 : 15, 'Unexpected entry count for the requested release profile');
assert.ok(entries.every(([id, price]) => /^[a-z0-9_.]+$/.test(id) && Number.isSafeInteger(price) && price >= 0 && price <= 1_000_000_000), 'Invalid rate card entry');
if (!legacy) assert.ok(entries.every(([id, price]) => id.startsWith('pb.') && price === 0), 'Every beta Playbook price must be zero');
if (command === 'validate') {
  console.log(`Validated the ${mode} rate card ${rateCard.version} (${entries.length} entries)`);
  process.exit(0);
}
const request = async (route, options) => {
  const response = await fetch(new URL(route, origin), {
    ...options, redirect: 'error', signal: AbortSignal.timeout(12_000),
  });
  assert.ok(response.ok, `${route} returned HTTP ${response.status}`);
  return response;
};
const json = async (route) => (await request(route)).json();
const text = async (route) => (await request(route)).text();
const rpc = async (method, params = {}) => {
  const response = await request('/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const payload = await response.json();
  assert.ok(payload.result, `MCP ${method} failed`);
  return payload.result;
};

const [health, catalog, playbooks, mcp, attestation] = await Promise.all([
  json('/health'), json('/v1/tools'), json('/v1/playbooks'),
  rpc('tools/list'), json('/.well-known/nodex-attestation.json'),
]);
assert.equal(health.ok, true);
assert.equal(health.features.catalog, mode, 'Active catalog differs from the requested profile. Select the active profile for a routine release.');
if (!legacy) {
  assert.equal(health.features.freeRuns, true);
  assert.equal(health.features.coinGeckoManaged, true, 'The free beta needs managed CoinGecko access');
}
assert.ok(health.providers.solana && health.providers.jupiter && health.providers.raydium, 'Provider configuration changed');
assert.ok(health.features.policies && health.features.attestations && health.features.history, 'Expected prepaid services');
assert.equal(playbooks.contract.revision, 2);
assert.equal(attestation.keys[0]?.alg, 'Ed25519');
assert.deepEqual(catalog.counts, legacy ? { tools: 37, playbooks: 15, superseded: 1 } : { tools: 0, playbooks: 15, superseded: 0 });
assert.equal(catalog.tools.filter(({ class: kind }) => kind === 'source').length, legacy ? 14 : 0);
assert.equal(playbooks.playbooks.length, 15);
const prices = Object.fromEntries(catalog.tools.map(({ id, pricing }) => {
  assert.equal(pricing?.version, rateCard.version, `${id} pricing version`);
  return [id, pricing.maxCostMicros];
}));
assert.deepEqual(prices, rateCard.tools, 'Catalog prices differ from the approved rate card');
const snapshot = {
  catalog: Object.fromEntries(catalog.tools.map(({ id, version, class: kind, inputSchema, access, supersededBy }) => [
    id, { version, kind, inputSchema, access, ...(supersededBy && { supersededBy }) },
  ])),
  mcp: Object.fromEntries(mcp.tools.map(({ name, inputSchema }) => [name, inputSchema])),
  resources: (await rpc('resources/list')).resources.map(({ uri }) => uri),
  providers: health.providers,
  contract: playbooks.contract,
  attestation,
};
assert.ok(baselinePath, 'The release requires a pre-release baseline path');
if (command === 'capture') {
  writeFileSync(baselinePath, JSON.stringify(snapshot), { mode: 0o600 });
  console.log(`Saved the existing ${catalog.tools.length}-entry API catalog and rate card baseline`);
} else {
  assert.ok(snapshot.mcp.run_playbook && snapshot.mcp.guard_action);
  for (const name of ['list_data_tools', 'inspect_tool', 'get_approval', 'get_allowance', 'gateway_balance']) {
    assert.equal(Object.hasOwn(snapshot.mcp, name), legacy, `MCP ${name}`);
  }
  const [skill, installedSkill] = await Promise.all([text('/SKILL.md'), text('/.well-known/skills/nodex/SKILL.md')]);
  assert.equal(skill, installedSkill);
  assert.match(skill, /run_playbook/);
  assert.match(skill, /guard_action/);
  assert.equal(skill.includes('get_approval'), legacy, 'The agent guide must match the catalog');
  const cardUri = mcp.tools.find(({ name }) => name === 'run_playbook')._meta.ui.resourceUri;
  const resource = (await rpc('resources/read', { uri: cardUri })).contents[0];
  assert.equal(resource.mimeType, 'text/html;profile=mcp-app');
  const before = JSON.parse(readFileSync(baselinePath, 'utf8'));
  assert.deepEqual(snapshot.catalog, before.catalog, 'An existing API entry or provider access changed');
  for (const [name, schema] of Object.entries(before.mcp)) {
    assert.deepEqual(snapshot.mcp[name], schema, `MCP schema changed for ${name}`);
  }
  assert.ok(before.resources.every((uri) => snapshot.resources.includes(uri)), 'An existing card URI disappeared');
  assert.deepEqual(snapshot.providers, before.providers);
  assert.deepEqual(snapshot.contract, before.contract);
  assert.deepEqual(snapshot.attestation, before.attestation);
  console.log(`${health.version} ${mode} smoke checks passed for ${catalog.tools.length} entries and ${cardUri}`);
}
