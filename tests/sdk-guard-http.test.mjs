import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import fixtures from './fixtures/onchain-accounts.json' with { type: 'json' };
import { GatewayStore } from '../src/gateway-store.mjs';
import { TracePierClient, TracePierError, TracePierGuardError, guardWallet } from '../packages/tracepier-guard/src/index.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const WALLET = 'CRnkKQTxctQ7LHVN3yssdgJyEksBJeBrDdwZAxBtsJoZ';

// The tracepier-guard package against a real server. The RPC is unreachable, so every check fails, returns review,
// and is not charged: this pins the wire contract (paths, headers, idempotency, receipts), not the verdict logic.
test('tracepier-guard speaks the live /v1/guard contract', { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cryptonode-sdk-'));
  const path = join(directory, 'gateway.sqlite');
  const store = new GatewayStore(path);
  const key = store.createKey({ name: 'SDK', monthlyLimit: 20 });
  store.creditBalance(key.id, { amountMicros: 100_000, reference: 'seed:sdk' });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd, stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: '0', CRYPTONODE_GATEWAY_DB: path,
      CRYPTONODE_RATE_CARD: JSON.stringify({ version: 'test', tools: { 'pb.solana.transfer_preflight': 10_000, 'pb.solana.guard': 25_000 } }),
      CRYPTONODE_ACCOUNTS: 'false', CRYPTONODE_PUBLIC_ORIGIN: '', CRYPTONODE_TRUSTED_PROXY_IP: '', PRIVY_APP_ID: '', PRIVY_APP_SECRET: '',
      CRYPTONODE_SOLANA_PAYMENT_NETWORK: '', CRYPTONODE_ATTESTATION_KEY_FILE: '', CG_API_KEY: '', JUPITER_API_KEY: '',
      SOLANA_RPC_URL: 'https://gateway-fixture.invalid/rpc',
    },
  });
  const done = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await done;
    lines.close();
  });
  const [ready] = await once(lines, 'line');
  const baseUrl = ready.match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const client = new TracePierClient({ apiKey: key.token, baseUrl, allowInsecureLoopback: true });

  const first = await client.guardTransfer({ recipient: WALLET, amount: '1.5' });
  assert.equal(first.decision.verdict, 'review');
  assert.equal(first.run.toolId, 'pb.solana.guard');
  assert.equal(first.run.billing.chargedMicros, 0);
  assert.equal(first.replayed, false);
  assert.ok(first.run.attestation, 'every guard run carries a signed receipt');
  assert.deepEqual(await client.verifyReceipt(first.run.attestation, first.run.result), { valid: true, resultMatches: true });
  assert.deepEqual(await client.verifyReceipt(first.run.attestation, { tampered: true }), { valid: true, resultMatches: false });

  const transaction = fixtures.stakePoolUpdateTransaction.base64;
  await assert.rejects(client.guardTransaction(Buffer.from('not a transaction')), (error) => error.code === 'INVALID_ARGUMENT' && error.status === 400);
  const retry = { idempotencyKey: 'same-sign-check' };
  const sign = await client.guardTransaction(transaction, retry);
  const again = await client.guardTransaction(transaction, retry);
  assert.equal(again.replayed, true, 'an explicit retry returns the same receipt');
  assert.equal(again.run.id, sign.run.id);
  assert.equal((await client.getRun(sign.run.id)).id, sign.run.id);

  await assert.rejects(client.guardTransfer({ recipient: WALLET }, { maxCostMicros: 1 }), (error) => error instanceof TracePierError && error.code === 'PRICE_LIMIT_EXCEEDED' && error.status === 409);
  await assert.rejects(client.guard({ action: 'transfer', recipient: WALLET }, { idempotencyKey: `guard-sign-${'0'.repeat(48)}` }).then(() => client.guard({ action: 'transfer', recipient: 'So11111111111111111111111111111111111111112' }, { idempotencyKey: `guard-sign-${'0'.repeat(48)}` })), (error) => error.code === 'IDEMPOTENCY_CONFLICT');
  await assert.rejects(new TracePierClient({ apiKey: 'cnk_wrong', baseUrl, allowInsecureLoopback: true }).guardTransfer({ recipient: WALLET }), (error) => error.status === 401);

  const signed = [];
  const wallet = guardWallet({ async signTransaction(tx) { signed.push(tx); return tx; } }, { client });
  await assert.rejects(wallet.signTransaction(Buffer.from(transaction, 'base64')), (error) => error instanceof TracePierGuardError && error.verdict === 'review' && error.run.id !== sign.run.id);
  assert.equal(signed.length, 0, 'a failed check never reaches the signer');
});
