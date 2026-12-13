import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { createAgentControls } from '../src/agent-controls.mjs';
import { workspaceAttention } from '../src/attention.mjs';
import { APPROVAL_DOMAIN, createAttestor, verifyAttestation } from '../src/attestations.mjs';
import { createGateway } from '../src/gateway.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';
import { createPayPerUse, parseRateCard } from '../src/pay-per-use.mjs';
import { GUARD_ID } from '../src/playbooks/guard.mjs';
import { getPolicyVersion, listPolicyVersions, setPolicy } from '../src/policies.mjs';
import { createSandbox, SANDBOX_WORLD } from '../src/sandbox.mjs';
import { createWebhooks } from '../src/webhooks.mjs';
import { listAudit, pauseWorkspace, resumeWorkspace } from '../src/workspace-controls.mjs';

const ACCESS = Object.fromEntries(['coingecko', 'solana', 'jupiter', 'raydium'].map((provider) => [provider, { name: provider, enabled: true, configured: true }]));
const [{ input: SEND_20_USDC }, { input: SEND_TO_TOKEN_ACCOUNT }, { input: SWAP_1_SOL }, { input: SWAP_INTO_RUG }] = SANDBOX_WORLD.examples;
const bearer = (key) => `Bearer ${key.token}`;

function setup({ deliver } = {}) {
  let now = new Date('2026-12-09T10:00:00Z');
  const store = new GatewayStore(':memory:', { now: () => now, allowTestKeys: true });
  const { session } = store.createRegisteredAccount({ name: 'Desk', email: 'desk@example.test', passwordHash: 'fixture-only', monthlyLimit: 1_000 });
  const workspace = session.id;
  store.creditBalance(workspace, { amountMicros: 2_000_000, reference: `seed:${workspace}` });
  const sandbox = createSandbox();
  const gateway = createGateway({ store, client: sandbox.clientForRun(), access: ACCESS });
  const attestor = createAttestor();
  const webhooks = createWebhooks({ store, deliver: deliver ?? (async () => ({ status: 200 })) });
  const events = [];
  const emit = (keyId, type, data) => {
    events.push({ keyId, type, data });
    webhooks.emit(keyId, type, data);
  };
  const agentControls = createAgentControls({ store, attestor, emit });
  const billing = createPayPerUse({
    store, gateway, attestor, sandbox, agentControls, emit,
    rateCard: parseRateCard(JSON.stringify({ version: 'test', tools: { [GUARD_ID]: 25_000 } })),
  });
  const ops = store.createIntegrationKey(workspace, { label: 'ops laptop' });
  const agent = store.createIntegrationKey(workspace, {
    label: 'trading agent', kind: 'agent', dailyActionLimitMicros: 100_000_000, approvalAboveMicros: 50_000_000,
  });
  return { store, workspace, billing, attestor, agentControls, webhooks, events, ops, agent, setNow: (iso) => { now = new Date(iso); } };
}

test('agent keys hold only run scopes and cannot be given settings scopes', () => {
  const { store, workspace, agent, ops } = setup();
  assert.deepEqual(agent.scopes, ['runs:read', 'tools:run', 'playbooks:run', 'guard:run', 'approvals:read', 'policy:read']);
  assert.equal(ops.kind, 'secret');
  assert.throws(() => store.authorize(bearer(agent), 'policy:write'), { code: 'SECRET_KEY_REQUIRED', status: 403 });
  assert.throws(() => store.authorize(bearer(agent), 'watches:write'), { code: 'INSUFFICIENT_SCOPE', status: 403 });
  assert.equal(store.authorize(bearer(ops), 'approvals:write').integrationKeyId, ops.id);
  assert.throws(() => store.createIntegrationKey(workspace, { kind: 'agent', scopes: ['approvals:write'] }), { code: 'SCOPE_NOT_GRANTABLE' });
  assert.throws(() => store.createIntegrationKey(workspace, { kind: 'secret', dailyActionLimitMicros: 1 }), { code: 'INVALID_ARGUMENT' });
  const reader = store.createIntegrationKey(workspace, { kind: 'agent', scopes: ['runs:read'] });
  assert.throws(() => store.authorize(bearer(reader), 'guard:run'), { code: 'INSUFFICIENT_SCOPE' });
});

test('an agent key is cleared, sent to a person, or stopped by the USD value of what it asks', async () => {
  const { store, workspace, billing, events, agent } = setup();
  const auth = bearer(agent);

  const send = await billing.guard(auth, 'a-1', SEND_20_USDC);
  assert.equal(send.decision.verdict, 'allow');
  assert.ok(Math.abs(send.decision.agent.actionValueMicros - 20_000_000) < 50_000, 'valued from the CoinGecko price of USDC');
  assert.deepEqual(send.run.result.decision, send.decision, 'the allowance is part of the signed verdict');

  const swap = await billing.guard(auth, 'a-2', SWAP_1_SOL);
  assert.equal(swap.decision.verdict, 'review');
  assert.equal(swap.decision.matched.at(-1).ruleId, 'agent-approval-threshold');
  assert.equal(swap.approval.status, 'pending');
  assert.equal(swap.approval.requester.label, 'trading agent');
  assert.ok(events.some(({ type, data }) => type === 'approval.requested' && data.approvalId === swap.approval.id));

  const large = await billing.guard(auth, 'a-3', { ...SEND_20_USDC, amount: 90 });
  assert.equal(large.decision.verdict, 'deny');
  assert.equal(large.decision.matched.at(-1).ruleId, 'agent-daily-limit');
  assert.match(large.decision.reasons.at(-1), /daily limit of \$100\.00/);
  assert.ok(events.some(({ type, data }) => type === 'guard.denied' && data.runId === large.run.id));

  const unsafe = await billing.guard(auth, 'a-4', SEND_TO_TOKEN_ACCOUNT);
  assert.equal(unsafe.decision.verdict, 'deny', 'Guard still denies risky actions on its own');
  assert.equal(unsafe.approval, undefined);

  const { allowance } = billing.allowance(auth);
  assert.equal(allowance.spentTodayMicros, send.decision.agent.actionValueMicros, 'only cleared actions count');
  assert.equal(allowance.remainingMicros, 100_000_000 - allowance.spentTodayMicros);
  assert.equal(allowance.resetsAt, '2026-12-10T00:00:00.000Z');
  assert.equal(store.getBalance(workspace).availableMicros, 2_000_000 - 4 * 25_000, 'every Guard check is charged once');

  const replay = await billing.guard(auth, 'a-2', SWAP_1_SOL);
  assert.deepEqual([replay.replayed, replay.approval.id], [true, swap.approval.id], 'a retry returns the same approval');
  const secondKey = store.createIntegrationKey(workspace, { label: 'a second agent', kind: 'agent' });
  await assert.rejects(billing.guard(bearer(secondKey), 'a-2', SWAP_1_SOL), { code: 'IDEMPOTENCY_CONFLICT', status: 409 });
  assert.equal(billing.getRun(bearer(secondKey), swap.run.id).id, swap.run.id, 'authorized history still returns the receipt');
});

test('a person approves the request and the approval is signed and bound to the action', async () => {
  const { store, workspace, billing, attestor, agentControls, events, agent, ops } = setup();
  const { approval, run } = await billing.guard(bearer(agent), 'b-1', SWAP_1_SOL);
  const agentCredential = store.authenticateCredential(bearer(agent));
  const opsCredential = store.authorize(bearer(ops), 'approvals:write');

  assert.throws(() => store.authorize(bearer(agent), 'approvals:write'), { code: 'SECRET_KEY_REQUIRED' });
  assert.throws(() => agentControls.decide(workspace, agentCredential, approval.id, { decision: 'approve' }), { code: 'APPROVER_IS_REQUESTER' });
  const other = store.createIntegrationKey(workspace, { kind: 'agent', label: 'other agent' });
  assert.throws(() => agentControls.getApproval(workspace, store.authenticateCredential(bearer(other)), approval.id), { code: 'APPROVAL_NOT_FOUND' });
  assert.equal(agentControls.listApprovals(workspace, store.authenticateCredential(bearer(other))).length, 0);
  assert.equal(agentControls.listApprovals(workspace, agentCredential, { status: 'pending' }).length, 1);

  const decided = agentControls.decide(workspace, opsCredential, approval.id, { decision: 'approve', note: 'fine for today' }, { actor: 'key:ops laptop' });
  assert.deepEqual([decided.status, decided.decidedBy, decided.note], ['approved', 'key:ops laptop', 'fine for today']);
  const payload = decided.attestation.payload;
  assert.deepEqual([payload.approvalId, payload.runId, payload.verdict, payload.requesterKeyId], [approval.id, run.id, 'allow', agent.id]);
  assert.equal(payload.inputHash, store.db.prepare('SELECT input_hash AS hash FROM gateway_quotes WHERE id = ?').get(run.quoteId).hash);
  assert.deepEqual(verifyAttestation(decided.attestation, attestor.publicKeys().keys, undefined, { domain: APPROVAL_DOMAIN }), { valid: true });
  assert.equal(verifyAttestation(decided.attestation, attestor.publicKeys().keys).valid, false, 'an approval is not a run receipt');

  assert.equal(agentControls.decide(workspace, opsCredential, approval.id, { decision: 'approve' }).id, approval.id, 'approving twice is a no-op');
  assert.throws(() => agentControls.decide(workspace, opsCredential, approval.id, { decision: 'deny' }), { code: 'APPROVAL_ALREADY_DECIDED', status: 409 });
  assert.equal(billing.allowance(bearer(agent)).allowance.spentTodayMicros, decided.valueMicros, 'an approved action counts toward the day');
  assert.equal((await billing.guard(bearer(agent), 'b-1', SWAP_1_SOL)).approval.status, 'approved', 'the agent sees the decision on retry');
  assert.ok(events.some(({ type, data }) => type === 'approval.decided' && data.status === 'approved'));
  assert.equal(listAudit(store, workspace)[0].action, 'approval.approved');
});

test('approval enforces the current requester state and daily limit', async () => {
  const { store, workspace, billing, agentControls, agent, ops } = setup();
  const { approval } = await billing.guard(bearer(agent), 'current-requester', SWAP_1_SOL);
  const approver = store.authorize(bearer(ops), 'approvals:write');
  const approve = () => agentControls.decide(workspace, approver, approval.id, { decision: 'approve' });

  store.updateIntegrationKey(workspace, agent.id, { paused: true });
  assert.throws(approve, { code: 'APPROVAL_REQUESTER_INACTIVE', status: 409 });
  store.updateIntegrationKey(workspace, agent.id, { paused: false, dailyActionLimitMicros: approval.valueMicros - 1 });
  assert.throws(approve, { code: 'AGENT_DAILY_LIMIT', status: 409 });
  store.revokeIntegrationKey(workspace, agent.id);
  assert.throws(approve, { code: 'APPROVAL_REQUESTER_INACTIVE', status: 409 });
  const pending = agentControls.getApproval(workspace, approver, approval.id);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.attestation, null);
  assert.equal(agentControls.decide(workspace, approver, approval.id, { decision: 'deny' }).status, 'denied');
});

test('approval counts against the remaining allowance on its decision day', async () => {
  const { store, workspace, billing, agentControls, agent, ops, setNow } = setup();
  const approver = store.authorize(bearer(ops), 'approvals:write');
  setNow('2026-12-09T23:55:00Z');
  const one = await billing.guard(bearer(agent), 'overnight-one', SWAP_1_SOL);
  const two = await billing.guard(bearer(agent), 'overnight-two', SWAP_1_SOL);
  assert.equal(billing.allowance(bearer(agent)).allowance.spentTodayMicros, 0);

  setNow('2026-12-10T00:05:00Z');
  const first = agentControls.decide(workspace, approver, one.approval.id, { decision: 'approve' });
  assert.equal(billing.allowance(bearer(agent)).allowance.spentTodayMicros, first.valueMicros);
  assert.throws(() => agentControls.decide(workspace, approver, two.approval.id, { decision: 'approve' }), { code: 'AGENT_DAILY_LIMIT' });
  assert.equal(agentControls.getApproval(workspace, approver, two.approval.id).status, 'pending');
});

test('an undecided request expires after 30 minutes and never counts', async () => {
  const { store, workspace, billing, agentControls, events, agent, setNow } = setup();
  const { approval } = await billing.guard(bearer(agent), 'c-1', SWAP_1_SOL);
  assert.equal(agentControls.pendingCount(workspace), 1);
  setNow('2026-12-09T10:31:00Z');
  assert.equal(agentControls.pendingCount(workspace), 0);
  assert.equal(agentControls.getApproval(workspace, null, approval.id).status, 'expired');
  assert.ok(events.some(({ type }) => type === 'approval.expired'));
  assert.throws(() => agentControls.decide(workspace, store.authorize(`Bearer ${store.createIntegrationKey(workspace).token}`, 'approvals:write'), approval.id, { decision: 'approve' }), { code: 'APPROVAL_ALREADY_DECIDED' });
  assert.equal(billing.allowance(bearer(agent)).allowance.spentTodayMicros, 0);
});

test('test keys run free against the recorded sandbox and never touch live quotes', async () => {
  const { store, workspace, billing, agent } = setup();
  const before = store.getBalance(workspace).availableMicros;
  const testAgent = store.createIntegrationKey(workspace, { label: 'demo agent', kind: 'agent', mode: 'test', dailyActionLimitMicros: 30_000_000 });
  const auth = bearer(testAgent);

  const allowed = await billing.guard(auth, 't-1', SEND_20_USDC);
  assert.deepEqual([allowed.decision.verdict, allowed.run.mode, allowed.run.billing.chargedMicros], ['allow', 'test', 0]);
  const rug = await billing.guard(auth, 't-2', SWAP_INTO_RUG);
  assert.equal(rug.decision.verdict, 'deny');
  assert.ok(rug.run.result.data.signals.some(({ id }) => id === 'output_mint_authority'));
  const over = await billing.guard(auth, 't-3', { ...SEND_20_USDC, amount: 15 });
  assert.equal(over.decision.matched.at(-1).ruleId, 'agent-daily-limit', 'test agents keep their limits');
  assert.equal(store.getBalance(workspace).availableMicros, before, 'sandbox runs are free');

  assert.throws(() => store.createIntegrationKey(workspace, { mode: 'test', scopes: ['watches:write'] }), { code: 'SCOPE_NOT_GRANTABLE' });
  const live = billing.quote(bearer(agent), { toolId: GUARD_ID, arguments: SEND_20_USDC });
  await assert.rejects(billing.run(auth, 't-4', { quoteId: live.id, arguments: SEND_20_USDC }), { code: 'TEST_KEY_LIVE_QUOTE' });
  await assert.rejects(billing.guard(bearer(agent), 't-1', SEND_20_USDC), { code: 'GUARD_MODE_MISMATCH', status: 409 });
  assert.equal((await billing.guard(auth, 't-1', SEND_20_USDC)).run.id, allowed.run.id, 'the test key can retry its own check');
});

test('the kill switch and per-key pause stop API keys but leave the dashboard working', () => {
  const { store, workspace, agent, ops } = setup();
  pauseWorkspace(store, workspace, { reason: 'Agent misbehaving', actor: 'dashboard:desk' });
  assert.throws(() => store.authenticateCredential(bearer(agent)), { code: 'WORKSPACE_PAUSED', status: 403 });
  assert.throws(() => store.authenticateCredential(bearer(ops)), { code: 'WORKSPACE_PAUSED' });
  assert.equal(pauseWorkspace(store, workspace, { actor: 'dashboard:desk' }).changed, false, 'pausing twice changes nothing');
  assert.equal(resumeWorkspace(store, workspace, { actor: 'dashboard:desk' }).changed, true);
  assert.equal(store.authenticateCredential(bearer(agent)).integrationKeyId, agent.id);

  store.updateIntegrationKey(workspace, agent.id, { paused: true, pauseReason: 'Investigating' });
  assert.throws(() => store.authenticateCredential(bearer(agent)), { code: 'KEY_PAUSED' });
  assert.equal(store.authenticateCredential(bearer(ops)).integrationKeyId, ops.id, 'other keys keep working');
  store.updateIntegrationKey(workspace, agent.id, { paused: false, dailyActionLimitMicros: 5_000_000 });
  assert.equal(store.authenticateCredential(bearer(agent)).dailyActionLimitMicros, 5_000_000);
  assert.deepEqual(listAudit(store, workspace).map(({ action }) => action).slice(0, 2), ['workspace.resumed', 'workspace.paused']);
});

test('policy saves are kept as numbered versions', () => {
  const { store, workspace } = setup();
  const rule = { id: 'no-swaps', action: 'block', playbooks: ['pb.solana.pre_trade'], when: { signal: 'liquidity', severityAtLeast: 'warning' } };
  setPolicy(store, workspace, { rules: [rule] }, { actor: 'dashboard:desk' });
  setPolicy(store, workspace, { rules: [] }, { actor: 'key:ops laptop' });
  const versions = listPolicyVersions(store, workspace);
  assert.deepEqual(versions.map(({ version, createdBy }) => [version, createdBy]), [[2, 'key:ops laptop'], [1, 'dashboard:desk']]);
  assert.equal(getPolicyVersion(store, workspace, 1).rules[0].id, 'no-swaps');
  assert.throws(() => getPolicyVersion(store, workspace, 9), { code: 'POLICY_VERSION_NOT_FOUND' });
});

test('webhooks are signed, retried, survive secret rotation, and feed the attention panel', async () => {
  const sent = [];
  let status = 500;
  const { store, workspace, billing, webhooks, agentControls, agent, setNow } = setup({
    deliver: async (url, request) => {
      sent.push({ url, ...request });
      return { status };
    },
  });
  const { endpoint, secret } = webhooks.create(workspace, { url: 'https://hooks.example.com/tracepier', events: ['approval.requested', 'approval.decided'] });
  assert.match(secret, /^whsec_/);
  await billing.guard(bearer(agent), 'w-1', SEND_20_USDC);
  await billing.guard(bearer(agent), 'w-2', SWAP_1_SOL);
  await webhooks.deliverDue();
  assert.equal(sent.length, 1, 'only subscribed events are delivered');
  const [first] = sent;
  assert.equal(first.headers['nodex-event-type'], 'approval.requested');
  const { t, v1 } = Object.fromEntries(first.headers['nodex-signature'].split(',').map((part) => part.split('=')));
  assert.equal(v1, createHmac('sha256', secret).update(`${t}.${first.body}`).digest('hex'));
  assert.equal(JSON.parse(first.body).id, first.headers['nodex-event-id']);

  const attention = workspaceAttention({ store, keyId: workspace, agentControls, webhooks });
  assert.deepEqual(attention.items.map(({ id }) => id), ['approvals', 'webhooks']);
  assert.equal(attention.setup.steps.find(({ id }) => id === 'agent-key').done, true);
  assert.equal(attention.health.guard.allowed, 1);

  status = 204;
  setNow('2026-12-09T10:02:00Z');
  await webhooks.deliverDue();
  assert.equal(sent.length, 2, 'a failed delivery is retried after a minute');
  assert.equal(sent[1].headers['nodex-event-id'], first.headers['nodex-event-id'], 'the retry keeps the event ID');

  const { secret: rotated } = webhooks.rotate(workspace, endpoint.id);
  webhooks.test(workspace, endpoint.id);
  await webhooks.deliverDue();
  const signatures = sent.at(-1).headers['nodex-signature'].split(',').filter((part) => part.startsWith('v1='));
  assert.equal(signatures.length, 2, 'both secrets sign during the overlap');
  assert.notEqual(rotated, secret);
  assert.equal(workspaceAttention({ store, keyId: workspace, agentControls, webhooks }).items.some(({ id }) => id === 'webhooks'), false);
});
