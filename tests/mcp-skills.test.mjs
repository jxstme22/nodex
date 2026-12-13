import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { PLAYBOOK_TOOLS, RESEARCH_PLAYBOOKS } from '../src/playbooks/index.mjs';
import {
  MCP_SKILLS_EXTENSION, SKILL_RESOURCES, getSkill, listSkills, readSkill, registerSkills,
} from '../src/mcp-skills.mjs';

const revision = '2026-07-28';
const names = ['trencher', 'lp-researcher', 'wallet-detective', 'market-analyst', 'risk-analyst', 'portfolio-researcher'];
const published = names.map(name => 'skill://tracepier-' + name + '/SKILL.md');

function cacheable(result) {
  assert.equal(result.resultType, 'complete');
  assert.equal(result.cacheScope, 'public');
  assert.equal(result.ttlMs, 300_000);
}

test('six skill entries match their YAML, exact UTF-8 bytes and published file digests', () => {
  for (const name of names) {
    const uri = 'skill://nodex-' + name + '/SKILL.md';
    assert.equal(getSkill({ uri }).skill.uri, uri);
    assert.equal(readSkill({ uri }).contents[0].uri, uri);
  }
  const page = listSkills();
  cacheable(page);
  assert.deepEqual(page.skills.map(s => s.uri), published);
  assert.deepEqual(SKILL_RESOURCES.map(s => s.uri), published);
  assert.equal(page.nextCursor, undefined);
  for (const entry of page.skills) {
    const { uri, frontmatter, resources } = entry;
    const metadata = getSkill({ uri });
    cacheable(metadata);
    assert.deepEqual(metadata.skill, entry);
    const content = readSkill({ uri });
    cacheable(content);
    assert.equal(content.contents.length, 1);
    const [file] = content.contents;
    assert.equal(file.uri, uri);
    assert.equal(file.mimeType, 'text/markdown');
    const { text } = file;
    assert.ok(text.endsWith('\n'));
    const [, name, description] = text.match(/^---\nname: ([a-z0-9-]+)\ndescription: (".*")\n---\n/);
    assert.equal(uri, 'skill://' + name + '/SKILL.md');
    assert.deepEqual(frontmatter, { name, description: JSON.parse(description) });
    const size = Buffer.byteLength(text);
    assert.deepEqual(resources, [{ uri, size, digest: 'sha256:' + createHash('sha256').update(text).digest('hex') }]);
    const listed = SKILL_RESOURCES.find(r => r.uri === uri);
    assert.equal(listed.name, name);
    assert.equal(listed.description, frontmatter.description);
    assert.equal(listed.size, size);
    assert.match(text, /maxCostMicros.*0/);
    assert.match(text, /idempotencyKey/);
    assert.match(text, /expectedMode/);
    assert.doesNotMatch(text, /cnk_|PRIVATE KEY|https?:\/\/|\.env\b/);
  }
});

test('specialized workflows cover exactly the 28 public Playbooks with no raw provider tools', () => {
  const guides = published.map(uri => readSkill({ uri }).contents[0].text);
  const mentioned = new Set(guides.flatMap(text => text.match(/pb\.solana\.[a-z_]+/g)));
  const catalog = [...PLAYBOOK_TOOLS, ...RESEARCH_PLAYBOOKS];
  assert.equal(catalog.length, 28);
  assert.deepEqual(mentioned, new Set(catalog.map(tool => tool.id)));
  for (const text of guides) assert.doesNotMatch(text, /\b(?:cg|jup|cn|raydium)\.[a-z_]+|\bexecute_tool\b/);
  const [trench, lp, wallet, market, risk, portfolio] = guides;
  assert.match(trench, /traders5m/);
  assert.match(trench, /amountRaw/);
  assert.match(lp, /positionAddress.*Omit .*capitalSol.*lowerBin.*upperBin/);
  assert.match(wallet, /investigate_wallets.*only if offered.*MCP Tasks/);
  assert.match(wallet, /taskId.*pollIntervalMs.*tasks\/get.*result\.structuredContent\.report/);
  assert.doesNotMatch(wallet, /tasks\/result/);
  assert.match(risk, /pb\.solana\.guard.*guard_action/);
  assert.match(portfolio, /lst_health.*poolAddress/);
  assert.match(portfolio, /what_changed.*first baseline/);
  const example = JSON.parse(market.match(/(\{"coinId":[^}]+\})/)[1]);
  const outlook = catalog.find(tool => tool.id === 'pb.solana.market_outlook');
  assert.equal(typeof outlook.prepare(example), 'function');
  assert.equal(example.timeframe, '15m');
});

test('untrusted URIs and invalid cursors fail closed without changing cached guides', () => {
  const page = listSkills();
  const copy = page.skills[0];
  copy.frontmatter.name = 'edited';
  copy.resources.length = 0;
  assert.notDeepEqual(getSkill({uri: copy.uri}).skill, copy);
  for (const params of [undefined, null, {}, {uri:1}, {uri:[]}, {uri:'file:///private.env'},
    {uri:published[0] + '?extra'}, {uri:'skill://tracepier-trencher/../SKILL.md'}, {uri:'skill://tracepier-trencher/notes.md'}]) {
    assert.throws(() => getSkill(params), {code:-32602});
    assert.throws(() => readSkill(params), {code:-32602});
  }
  for (const params of [null, [], 'cursor', {cursor:''}, {cursor:'fake-page'}]) {
    assert.throws(() => listSkills(params), {code:-32602});
  }
});

// Exercise the actual SDK with Fetch objects only, no listening socket or credentials.
function handler(t) {
  const api = createMcpHandler(({ era }) => {
    const server = new McpServer({ name: 'fixture', version: '1' });
    registerSkills(server, { listResources: era === 'modern' });
    return server;
  });
  t.after(() => api.close());
  return async (method, params = {}, version = revision) => {
    const headers = { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': version };
    if (version === revision) {
      headers['mcp-method'] = method;
      if (method === 'resources/read') headers['mcp-name'] = params.uri;
      params = { ...params, _meta: {
        'io.modelcontextprotocol/protocolVersion': version,
        'io.modelcontextprotocol/clientInfo': { name:'test', version:'1' },
        'io.modelcontextprotocol/clientCapabilities': { extensions: { [MCP_SKILLS_EXTENSION]: {} } },
      } };
    }
    const body = JSON.stringify({ jsonrpc:'2.0', id: 1, method, params });
    const response = await api.fetch(new Request('http://127.0.0.1/mcp', { method:'POST', headers, body }));
    assert.equal(response.status, 200);
    const raw = await response.text();
    if (response.headers.get('content-type')?.startsWith('text/event-stream')) {
      return JSON.parse(raw.split('\n').find(line => line.startsWith('data:')).slice(5).trim());
    }
    return JSON.parse(raw);
  };
}

test('SDK negotiates the Skills extension and reads all six through the modern MCP envelope', async t => {
  const call = handler(t);
  const { capabilities } = (await call('server/discover')).result;
  assert.ok(capabilities.resources);
  assert.deepEqual(capabilities.extensions[MCP_SKILLS_EXTENSION], {});
  const { result } = await call('skills/list');
  cacheable(result);
  assert.deepEqual(result.skills, listSkills().skills);
  assert.deepEqual((await call('resources/list')).result.resources.map(r => r.uri), published);
  for (const uri of published) {
    const metadata = (await call('skills/get', { uri })).result;
    cacheable(metadata);
    assert.deepEqual(metadata.skill, getSkill({uri}).skill);
    const file = (await call('resources/read', { uri })).result;
    cacheable(file);
    assert.deepEqual(file.contents, readSkill({uri}).contents);
  }
  assert.equal((await call('skills/list', {cursor:'invalid'})).error.code, -32602);
  for (const uri of ['skill://tracepier-trencher/unknown.md', published[0] + '?suffix', 'skill://unlisted/SKILL.md']) {
    for (const method of ['skills/get', 'resources/read']) assert.equal((await call(method, { uri })).error.code, -32602);
  }
});

test('SDK supports old handshakes and direct reads without adding to legacy resource lists', async t => {
  const rpc = handler(t);
  const protocolVersion = '2025-11-25';
  const call = async (method, params) => (await rpc(method, params, protocolVersion)).result;
  const { capabilities } = await call('initialize', {protocolVersion, capabilities:{}, clientInfo:{name:'test', version:'1'}});
  assert.deepEqual(capabilities.extensions[MCP_SKILLS_EXTENSION], {});
  assert.deepEqual((await call('resources/list')).resources, []);
  const [first] = (await call('skills/list')).skills;
  const { uri } = first;
  assert.deepEqual((await call('skills/get', {uri})).skill, first);
  assert.deepEqual((await call('resources/read', {uri})).contents, readSkill({uri}).contents);
});
