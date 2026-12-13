import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

// validate, capture and preflight also run standalone outside the artifact. Pin
// the approved additive transition here independently of either supplied card.
const initialVersion = '2026-12-10-v1-free';
const researchVersion = '2026-12-12-v1-free';
const initial = [
  'exit_check', 'guard', 'launch_triage', 'lst_health', 'market_outlook', 'peg_health', 'pool_move_explain',
  'pre_trade_check', 'price_sanity', 'token_safety', 'token_safety_batch', 'transfer_preflight', 'tx_preflight',
  'wallet_health', 'yield_check',
];
const additions = [
  'check_call', 'compare_ranges', 'fee_pools', 'fees_vs_hold', 'keep_up', 'lp_session', 'price_exit',
  'replay_trade', 'reset_or_wait', 'second_wave', 'still_in', 'trade_or_lp', 'what_changed',
];
const freeCard = (version, ids) => ({ version, tools: Object.fromEntries(ids.map(id => ['pb.solana.' + id, 0])) });
const previous = freeCard(initialVersion, initial);
const expanded = freeCard(researchVersion, [...initial, ...additions]);
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const save = (path, value) => writeFileSync(path, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
const [command, origin, mode, ratePath, baselinePath, candidatePath] = process.argv.slice(2);
assert.ok(['validate', 'capture', 'preflight', 'candidate', 'check'].includes(command), 'Unknown release check');
assert.ok(['compatibility', 'playbooks'].includes(mode), 'Unknown release catalog');
const rateCard = read(ratePath);
const legacy = mode === 'compatibility';
assert.ok(typeof rateCard?.version === 'string' && /^[\w.-]{1,64}$/.test(rateCard.version), 'Invalid rate card version');
assert.ok(rateCard.tools && typeof rateCard.tools === 'object' && !Array.isArray(rateCard.tools), 'Missing rate card tools');
const entries = Object.entries(rateCard.tools);
assert.ok(entries.every(([id, price]) => /^[a-z0-9_.]+$/.test(id) && Number.isSafeInteger(price) && price >= 0 && price <= 1_000_000_000), 'Invalid rate card entry');
if (legacy) {
  assert.equal(entries.length, 53, 'Unexpected compatibility entry count');
} else {
  assert.ok(entries.every(([id, price]) => id.startsWith('pb.') && price === 0), 'Every beta Playbook price must be zero');
  assert.deepEqual(rateCard, rateCard.version === initialVersion ? previous : expanded, 'Unapproved beta version or Playbook set');
}
if (command === 'validate') {
  console.log(`Validated the ${mode} rate card ${rateCard.version} (${entries.length} entries)`);
  process.exit(0);
}

function checkBaseline(pricing) {
  // No arbitrary 15-entry substitutions, paid transitions or downgrades.
  const growing = !legacy && rateCard.version === researchVersion && pricing.version === initialVersion;
  assert.deepEqual(pricing, growing ? previous : rateCard, 'Unexpected pre-release pricing or catalog');
}

function catalogOf(tools) {
  return Object.fromEntries(tools.map(({ id, version, class: kind, inputSchema, access, supersededBy }) =>
    [id, { version, kind, inputSchema, access, ...(supersededBy && { supersededBy }) }]));
}

function compareExisting(before, after) {
  for (const [id, entry] of Object.entries(before.catalog)) {
    const next = structuredClone(after[id]);
    // The only compatible schema extension in this release. Any change to
    // required, an existing focus, other parameters or another ID still fails.
    if (id === 'pb.solana.launch_triage' && !Object.hasOwn(entry.inputSchema.properties, 'focus')
        && next?.inputSchema?.properties?.focus) {
      assert.deepEqual(next.inputSchema.properties.focus, { type: 'string', enum: ['traders5m', 'volume5m', 'pace', 'liquidity', 'newest'] });
      assert.ok(!next.inputSchema.required?.includes('focus'));
      delete next.inputSchema.properties.focus;
    }
    assert.deepEqual(next, entry, `Existing API entry or access changed for ${id}`);
  }
}

assert.ok(baselinePath, 'The release requires a pre-release baseline path');
if (command === 'candidate') {
  // Run the unpacked artifact's own script and registry before touching the
  // service. No credentials, customer databases or listener are needed here.
  process.env.TRACEPIER_CATALOG = mode;
  const { OFFERED_TOOLS } = await import('../src/registry.mjs');
  const { PLAYBOOK_CONTRACT } = await import('../src/playbooks/index.mjs');
  const { registerRunCard, RUN_CARD_URI } = await import('../src/mcp-apps.mjs');
  const before = read(baselinePath);
  checkBaseline(before.pricing);
  assert.deepEqual(OFFERED_TOOLS.map(t => t.id).sort(), Object.keys(rateCard.tools).sort(), 'Candidate registry and approved prices disagree');
  const catalog = catalogOf(OFFERED_TOOLS.map(tool => ({ ...tool, access: before.catalog[tool.id]?.access ?? 'available' })));
  compareExisting(before, catalog);
  const contract = structuredClone(before.contract);
  const attestation = structuredClone(before.attestation);
  if (attestation.issuer === 'https://nodex.wrektz.fun' && RUN_CARD_URI === 'ui://tracepier/v1.1/run-card.html') {
    // The public metadata moves with the hostname. Keep every schema field and key pinned.
    attestation.issuer = 'https://tracepier.fun';
    contract.schema.$id = 'https://tracepier.fun/schemas/playbook-result-v1.json';
    contract.schema.title = 'TracePier Playbook result (contract v1)';
  }
  assert.deepEqual(PLAYBOOK_CONTRACT, contract, 'Playbook contract changed');
  const resources = [];
  registerRunCard({ registerResource: (_, uri) => resources.push(uri) });
  assert.ok(before.resources.every(uri => resources.includes(uri)), 'An existing card URI disappeared');
  save(candidatePath, { catalog, contract, attestation, resources: resources.sort(), cardUri: RUN_CARD_URI });
  console.log(`Candidate registry verified for ${entries.length} entries and ${RUN_CARD_URI}`);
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
  rpc('tools/list'), json('/v1/attestations/keys'),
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

const pricing = {
  version: catalog.tools[0]?.pricing?.version,
  tools: Object.fromEntries(catalog.tools.map(({ id, pricing }) => [id, pricing?.maxCostMicros])),
};
if (command === 'check') assert.deepEqual(pricing, rateCard, 'Catalog prices differ from the approved rate card');
else checkBaseline(pricing);
assert.ok(catalog.tools.every(tool => tool.pricing?.version === pricing.version), 'Mixed pricing versions');
assert.equal(catalog.tools.length, Object.keys(pricing.tools).length, 'Duplicate catalog IDs');
assert.deepEqual(catalog.counts, legacy ? { tools: 37, playbooks: 15, superseded: 1 } : { tools: 0, playbooks: catalog.tools.length, superseded: 0 });
assert.equal(catalog.tools.filter(({ class: kind }) => kind === 'source').length, legacy ? 14 : 0);
const listed = catalog.tools.filter(tool => tool.class === 'playbook');
assert.equal(listed.length, catalog.counts.playbooks);
assert.equal(playbooks.playbooks.length, listed.length);
assert.deepEqual(catalogOf(playbooks.playbooks), catalogOf(listed), 'Different API contracts on the two catalog routes');
for (const pb of playbooks.playbooks) {
  assert.equal(pb.pricing?.version, pricing.version);
  assert.equal(pb.pricing.maxCostMicros, pricing.tools[pb.id]);
}
const snapshot = {
  pricing,
  catalog: catalogOf(catalog.tools),
  mcp: Object.fromEntries(mcp.tools.map(({ name, inputSchema }) => [name, inputSchema])),
  resources: (await rpc('resources/list')).resources.map(({ uri }) => uri).sort(),
  cardUri: mcp.tools.find(({ name }) => name === 'run_playbook')?._meta?.ui?.resourceUri,
  providers: health.providers,
  contract: playbooks.contract,
  attestation,
};
assert.ok(snapshot.mcp.run_playbook && snapshot.mcp.guard_action);
assert.equal(Object.keys(snapshot.mcp).length, mcp.tools.length, 'Duplicate MCP names');
assert.ok(snapshot.resources.includes(snapshot.cardUri), 'Current run card is missing');
for (const name of ['list_data_tools', 'inspect_tool', 'get_approval', 'get_allowance', 'gateway_balance']) {
  assert.equal(Object.hasOwn(snapshot.mcp, name), legacy, `MCP ${name}`);
}
if (command === 'capture') {
  save(baselinePath, snapshot);
  console.log(`Saved the existing ${catalog.tools.length}-entry API catalog and rate card baseline`);
} else {
  const [skill, installedSkill] = await Promise.all([text('/SKILL.md'), text('/.well-known/skills/nodex/SKILL.md')]);
  assert.equal(skill, installedSkill);
  assert.match(skill, /run_playbook/);
  assert.match(skill, /guard_action/);
  assert.equal(skill.includes('get_approval'), legacy, 'The agent guide must match the catalog');
  const resource = (await rpc('resources/read', { uri: snapshot.cardUri })).contents[0];
  assert.equal(resource.mimeType, 'text/html;profile=mcp-app');
  assert.equal(resource.uri, snapshot.cardUri);
  const before = read(baselinePath);
  checkBaseline(before.pricing);
  if (command === 'preflight') {
    assert.deepEqual(snapshot, before, 'Service changed since public baseline capture');
  } else {
    const candidate = read(candidatePath);
    compareExisting(before, snapshot.catalog);
    // The only MCP schema change for the v19 upgrade is this optional mode guard.
    // Keep required fields, all other tool schemas and routine releases exact.
    const expectedMcp = structuredClone(before.mcp);
    // Customer test keys and their fixture catalog are retired.
    delete expectedMcp.get_test_world;
    const properties = expectedMcp.run_playbook.properties;
    const cardVersion = Number(/^ui:\/\/nodex\/run-card-v(\d+)\.html$/.exec(candidate.cardUri)?.[1]);
    if ((cardVersion >= 19 || candidate.cardUri === 'ui://tracepier/v1.1/run-card.html') &&
        before.cardUri !== candidate.cardUri && !Object.hasOwn(properties, 'expectedMode')) {
      properties.expectedMode = { type: 'string', enum: ['test', 'live'] };
    }
    assert.deepEqual(snapshot, { ...before, ...candidate, mcp: expectedMcp, pricing: rateCard }, 'Live service differs from the checked candidate');
    const keyTypes = await json('/v1/keys/types');
    assert.deepEqual(keyTypes.modes, ['live'], 'Only live keys should be offered');
    const retired = await fetch(new URL('/v1/sandbox', origin), { redirect: 'error', signal: AbortSignal.timeout(12_000) });
    assert.equal(retired.status, 410, 'Public fixture route should be retired');
    assert.equal((await retired.json()).error.code, 'TEST_KEYS_DISABLED');
  }
  console.log(`${health.version} ${mode} ${command} passed for ${catalog.tools.length} entries and ${snapshot.cardUri}`);
}
