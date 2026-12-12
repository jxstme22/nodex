import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { createAttestor, persistRunAttestation } from './attestations.mjs';
import { loadEnv } from './config.mjs';
import { AppError } from './errors.mjs';

const HELP = `NodeX gateway administration

Usage:
  npm run gateway -- issue <name> --monthly-limit <calls>
  npm run gateway -- revoke <key-id>
  npm run gateway -- usage <key-id>
  npm run gateway -- balance <key-id>
  npm run gateway -- credit <key-id> <amount-micros> <reference>
  npm run gateway -- recover <key-id> <run-id>

Set CRYPTONODE_GATEWAY_DB to the same persistent database used by the gateway.
Successful commands return JSON on stdout. The issue command shows the bearer key once.
Credit applies verified external funding once per reference. One US dollar is 1000000 micros.
`;

function argumentError(message) {
  return new AppError(message, { code: 'INVALID_ARGUMENT', status: 400 });
}

function parseIssue(args) {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: { 'monthly-limit': { type: 'string' } } });
  } catch {
    throw argumentError('Usage: issue <name> --monthly-limit <calls>');
  }
  const [name] = parsed.positionals;
  const limit = parsed.values['monthly-limit'];
  if (parsed.positionals.length !== 1 || !name.trim() || !limit || !/^\d+$/.test(limit)) {
    throw argumentError('Usage: issue <name> --monthly-limit <calls>');
  }
  const monthlyLimit = Number(limit);
  if (!Number.isSafeInteger(monthlyLimit) || monthlyLimit < 1) {
    throw argumentError('Monthly limit must be a positive integer.');
  }
  return { name, monthlyLimit };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(HELP);
    return;
  }

  let input;
  if (command === 'issue') {
    input = parseIssue(args);
  } else if (['revoke', 'usage', 'balance', 'credit', 'recover'].includes(command)) {
    const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
    const [id, amountOrRun, reference] = args;
    const expected = command === 'credit' ? 3 : command === 'recover' ? 2 : 1;
    if (args.length !== expected || !uuid.test(id)) throw argumentError('Check the key ID and command arguments. Run with --help for usage.');
    input = { id: id.toLowerCase() };
    if (command === 'credit') {
      if (!/^\d+$/.test(amountOrRun) || !reference.trim()) throw argumentError('Usage: credit <key-id> <amount-micros> <reference>');
      input.amountMicros = Number(amountOrRun);
      input.reference = reference;
    } else if (command === 'recover') {
      if (!uuid.test(amountOrRun)) throw argumentError('Usage: recover <key-id> <run-id>');
      input.runId = amountOrRun.toLowerCase();
    }
  } else {
    throw argumentError('Unknown command. Run with --help for available commands.');
  }

  loadEnv();
  const path = process.env.CRYPTONODE_GATEWAY_DB;
  if (!path || path === ':memory:') {
    throw new AppError('Set CRYPTONODE_GATEWAY_DB to a persistent database path.', { code: 'GATEWAY_DB_REQUIRED' });
  }

  const { GatewayStore } = await import('./gateway-store.mjs');
  const store = new GatewayStore(path);
  let result;
  try {
    if (command === 'issue') result = store.createKey(input);
    else if (command === 'revoke') result = { id: input.id, revoked: store.revokeKey(input.id) };
    else if (command === 'balance') result = { id: input.id, ...store.getBalance(input.id) };
    else if (command === 'credit') result = store.creditBalance(input.id, input);
    else if (command === 'recover') {
      const configuredKey = process.env.CRYPTONODE_ATTESTATION_KEY_FILE?.trim();
      const keyPath = configuredKey || join(dirname(path), 'attestation-ed25519.pem');
      const attestor = existsSync(keyPath) ? createAttestor({ keyPath }) : null;
      if (!attestor && (configuredKey || process.env.CRYPTONODE_RATE_CARD)) {
        throw new AppError('Recovery requires the gateway’s existing attestation key.', { code: 'ATTESTATION_KEY_REQUIRED' });
      }
      const persistReceipt = attestor ? (settled) => persistRunAttestation(store, attestor, input.id, settled, store.getQuote(input.id, settled.quoteId)) : undefined;
      const run = store.recoverPaidRun({ keyId: input.id, runId: input.runId, persistReceipt });
      result = { id: run.id, status: run.status, chargedMicros: run.chargedMicros };
    }
    else result = { id: input.id, ...store.usage(input.id) };
  } finally {
    store.close();
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

try {
  await main();
} catch (error) {
  const message = error instanceof AppError ? error.message
    : error?.code === 'ERR_UNKNOWN_BUILTIN_MODULE' ? 'Gateway administration requires Node.js 22.13 or newer.'
      : 'Gateway command failed. Check the database path and permissions.';
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
