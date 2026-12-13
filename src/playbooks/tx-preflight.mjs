import { createHash } from 'node:crypto';
import { AppError } from '../errors.mjs';
import {
  JITO_TIP_ACCOUNTS, KNOWN_PROGRAMS, LAMPORTS_PER_SOL, PROGRAMS, TOKEN_PROGRAMS, WSOL,
  decodeLookupTable, decodeMintDecimals, decodeTokenAccount, describeInstruction, parseTransaction, resolveAccountKeys,
  unsignedSimulationTransaction,
} from '../solana-programs.mjs';
import { compareNumbers, compareValues, ensureKeys, invalid, playbookResult, readFormat, round, signal, FORMAT_SCHEMA } from './contract.mjs';
import { attempt, formatSol, fromRaw, readAccounts, readJupiterPrices, skipped } from './sources.mjs';

export const TX_PREFLIGHT_ID = 'pb.solana.tx_preflight';
const MAX_TX_BYTES = 1_232;
const MAX_PRE_ACCOUNTS = 64;
const MAX_SIM_ACCOUNTS = 32;
const MAX_MINTS = 20;
const LOOKUP_TABLE_BYTES = 56 + 256 * 32;

export const TX_PREFLIGHT_THRESHOLDS = Object.freeze({
  valueReturnedPct: { warning: 90, critical: 50 },
  priorityFeeSol: { warning: 0.01 },
  // A payment that moves this share of a signer's SOL is flagged: draining a wallet looks like a plain transfer.
  paymentShareOfBalancePct: { warning: 90 },
});
const BASE_FEE_LAMPORTS = 5_000;
const PAYMENT_KINDS = new Set(['sol_transfer', 'token_transfer', 'compute_limit', 'compute_price', 'compute_budget']);

function sumByKey(entries) {
  const totals = new Map();
  for (const { key, owner, mint, delta } of entries) {
    const current = totals.get(key) ?? { owner, mint, delta: 0n };
    current.delta += delta;
    totals.set(key, current);
  }
  return [...totals.values()].filter(({ delta }) => delta !== 0n);
}

export async function assessTransaction({ bytes, parsed }, client) {
  const toolId = TX_PREFLIGHT_ID;
  const tableAddresses = parsed.lookups.map(({ table }) => table);
  const tables = tableAddresses.length
    ? await readAccounts(client, [...new Set(tableAddresses)], { length: LOOKUP_TABLE_BYTES }, toolId, 'solana.rpc.lookup_tables')
    : skipped({ id: 'solana.rpc.lookup_tables', provider: 'solana' }, 'no_lookup_tables');
  const tableMap = new Map((tables.data?.accounts ?? []).filter((account) => account.exists && account.owner === PROGRAMS.addressLookupTable)
    .map((account) => [account.address, decodeLookupTable(account.data)]));
  const keys = resolveAccountKeys(parsed, tableMap);
  const unresolved = keys.filter(({ address }) => address === null).length;
  const signerSet = new Set(parsed.signers);
  const programIds = new Set(parsed.instructions.map(({ programIndex }) => keys[programIndex]?.address).filter(Boolean));

  const writable = keys.filter(({ writable: isWritable, address }) => isWritable && address && !programIds.has(address) && !KNOWN_PROGRAMS[address]).map(({ address }) => address);
  const preTargets = [...new Set(writable)].slice(0, MAX_PRE_ACCOUNTS);
  const pre = preTargets.length ? await readAccounts(client, preTargets, { length: 165 }, toolId, 'solana.rpc.pre_state') : skipped({ id: 'solana.rpc.pre_state', provider: 'solana' }, 'no_writable_accounts');
  const preByAddress = new Map((pre.data?.accounts ?? []).map((account) => [account.address, account]));
  const preToken = new Map([...preByAddress].map(([address, account]) => [address, account.exists && TOKEN_PROGRAMS.has(account.owner) ? decodeTokenAccount(account.data) : null]));
  // Simulate with the accounts that can change what a signer holds: the signers, their token accounts, and accounts the transaction creates.
  const relevant = preTargets.filter((address) => signerSet.has(address) || (preToken.get(address) && signerSet.has(preToken.get(address).owner)) || preByAddress.get(address)?.exists === false);
  const simTargets = relevant.slice(0, MAX_SIM_ACCOUNTS);

  const simulation = await attempt({ id: 'solana.rpc.simulate', provider: 'solana', toolId: 'solana.rpc.simulate' },
    () => client.solana.simulateTransaction(unsignedSimulationTransaction(bytes), { accounts: simTargets }, { toolId }));
  const sim = simulation.data;
  const post = new Map((sim?.accounts ?? []).map((account) => [account.address, account]));

  const solChanges = [];
  const tokenEntries = [];
  const approvals = [];
  const ownerChanges = [];
  const assigned = [];
  for (const address of simTargets) {
    const before = preByAddress.get(address);
    const after = post.get(address);
    if (!sim || sim.err) break;
    if (signerSet.has(address)) {
      const delta = (after?.lamports ?? 0) - (before?.exists ? before.lamports ?? 0 : 0);
      if (delta) solChanges.push({ owner: address, deltaLamports: delta });
      if (after?.owner && after.owner !== PROGRAMS.system && (!before?.exists || before.owner === PROGRAMS.system)) assigned.push({ account: address, owner: after.owner });
    }
    const beforeToken = preToken.get(address) ?? null;
    const afterToken = after?.exists && TOKEN_PROGRAMS.has(after.owner) ? decodeTokenAccount(after.data) : null;
    const owner = afterToken?.owner ?? beforeToken?.owner;
    if (!owner || (!signerSet.has(owner) && !signerSet.has(beforeToken?.owner))) continue;
    const mint = afterToken?.mint ?? beforeToken?.mint;
    const delta = BigInt(afterToken?.amountRaw ?? '0') - BigInt(beforeToken?.amountRaw ?? '0');
    if (delta !== 0n) tokenEntries.push({ key: `${owner}:${mint}`, owner, mint, delta });
    if (afterToken?.delegate && afterToken.delegatedAmountRaw !== '0' && afterToken.delegate !== beforeToken?.delegate) {
      approvals.push({ account: address, mint, delegate: afterToken.delegate, amountRaw: afterToken.delegatedAmountRaw });
    }
    if (beforeToken && afterToken && afterToken.owner !== beforeToken.owner) ownerChanges.push({ account: address, mint, from: beforeToken.owner, to: afterToken.owner });
  }
  const tokenChanges = sumByKey(tokenEntries);

  const instructions = parsed.instructions.map(({ programIndex, accounts, data }) => {
    const programId = keys[programIndex]?.address ?? null;
    const description = programId ? describeInstruction(programId, data, accounts.map((index) => keys[index]?.address ?? null)) : { kind: 'unresolved' };
    return { programId, program: programId ? KNOWN_PROGRAMS[programId] ?? null : null, ...description };
  });
  const limit = instructions.find(({ kind }) => kind === 'compute_limit')?.units ?? null;
  const microLamports = instructions.find(({ kind }) => kind === 'compute_price')?.microLamports ?? null;
  const priorityFeeLamports = microLamports ? Math.ceil((Number(microLamports) * (limit ?? 200_000 * parsed.instructions.length)) / 1e6) : 0;
  const jitoTipLamports = instructions.filter(({ kind, to }) => kind === 'sol_transfer' && JITO_TIP_ACCOUNTS.has(to)).reduce((total, { lamports }) => total + Number(lamports ?? 0), 0);

  const mints = [...new Set(tokenChanges.map(({ mint }) => mint).concat(approvals.map(({ mint }) => mint)))].slice(0, MAX_MINTS);
  const [mintAccounts, prices] = await Promise.all([
    mints.length ? readAccounts(client, mints, { length: 82 }, toolId, 'solana.rpc.mints') : Promise.resolve(skipped({ id: 'solana.rpc.mints', provider: 'solana' }, 'no_token_changes')),
    readJupiterPrices(client, [...new Set([WSOL, ...mints])], toolId),
  ]);
  const decimals = new Map((mintAccounts.data?.accounts ?? []).map((account) => [account.address, account.exists ? decodeMintDecimals(account.data) : null]));
  const priceOf = (mint) => prices.data?.get(mint);
  const solPrice = priceOf(WSOL)?.priced ? priceOf(WSOL).usdPrice : null;
  const tokenRows = tokenChanges.map(({ owner, mint, delta }) => {
    const places = decimals.get(mint) ?? priceOf(mint)?.decimals ?? null;
    const units = places === null ? null : fromRaw((delta < 0n ? -delta : delta).toString(), places) * (delta < 0n ? -1 : 1);
    const usd = units !== null && priceOf(mint)?.priced ? units * priceOf(mint).usdPrice : null;
    return { owner, mint, deltaRaw: delta.toString(), delta: units, valueUsd: usd === null ? null : round(usd) };
  });
  const solRows = solChanges.map(({ owner, deltaLamports }) => ({ owner, mint: 'SOL', deltaSol: deltaLamports / LAMPORTS_PER_SOL, valueUsd: solPrice === null ? null : round((deltaLamports / LAMPORTS_PER_SOL) * solPrice) }));

  const signals = [];
  if (!sim) {
    signals.push(signal({ id: 'simulation', core: true, severity: 'unknown', title: 'The transaction could not be simulated.', sources: ['solana.rpc.simulate'] }));
  } else if (sim.err) {
    signals.push(signal({ id: 'simulation', core: true, severity: 'critical', title: 'The transaction fails in simulation. Do not sign it as is.', value: { error: sim.err, logs: sim.logs.slice(-8) }, sources: ['solana.rpc.simulate'] }));
  } else {
    signals.push(signal({ id: 'simulation', core: true, severity: 'ok', title: `The transaction simulates successfully using ${sim.unitsConsumed ?? 'unknown'} compute units.`, value: sim.unitsConsumed, sources: ['solana.rpc.simulate'] }));
  }
  if (approvals.length) {
    signals.push(signal({ id: 'token_approval', severity: 'critical', title: `Signing grants ${approvals.length === 1 ? 'an address' : `${approvals.length} addresses`} the right to move your tokens later. This is how wallet drainers work unless you meant to approve it.`, value: approvals, sources: ['solana.rpc.simulate', 'solana.rpc.pre_state'] }));
  }
  const staticApprovals = instructions.filter(({ kind }) => kind === 'approve');
  if (staticApprovals.length && !approvals.length) {
    signals.push(signal({ id: 'approve_instruction', severity: 'warning', title: 'The transaction contains a token Approve instruction.', value: staticApprovals.map(({ account, delegate }) => ({ account, delegate })), sources: ['transaction'] }));
  }
  if (ownerChanges.length) {
    signals.push(signal({ id: 'token_account_owner_change', severity: 'critical', title: 'Signing hands ownership of your token account to another address.', value: ownerChanges, sources: ['solana.rpc.simulate'] }));
  }
  const authorityChanges = instructions.filter(({ kind }) => kind === 'set_authority');
  if (authorityChanges.length && !ownerChanges.length) {
    signals.push(signal({ id: 'set_authority', severity: 'warning', title: 'The transaction changes an authority on a token account or mint.', value: authorityChanges.map(({ account, authorityType, newAuthority }) => ({ account, authorityType, newAuthority })), sources: ['transaction'] }));
  }
  if (assigned.length) {
    signals.push(signal({ id: 'wallet_reassigned', severity: 'critical', title: 'Signing assigns your wallet account to a program, which can lock you out of it.', value: assigned, sources: ['solana.rpc.simulate'] }));
  }
  const unknownPrograms = [...programIds].filter((id) => !KNOWN_PROGRAMS[id]);
  signals.push(unknownPrograms.length
    ? signal({ id: 'unknown_programs', severity: 'warning', title: `The transaction calls ${unknownPrograms.length} program${unknownPrograms.length === 1 ? '' : 's'} TracePier does not recognize. Check ${unknownPrograms.length === 1 ? 'it' : 'them'} before signing.`, value: unknownPrograms, sources: ['transaction'] })
    : signal({ id: 'unknown_programs', severity: 'ok', title: 'Every top-level program is a recognized Solana program.', value: [], sources: ['transaction'] }));
  if (unresolved) {
    signals.push(signal({ id: 'lookup_tables', severity: 'warning', title: `${unresolved} account${unresolved === 1 ? '' : 's'} from address lookup tables could not be resolved, so the review is incomplete.`, value: unresolved, sources: ['solana.rpc.lookup_tables'] }));
  }
  // A plain payment holds only System or token transfers, compute budget settings, and token account creation.
  // Value leaves and nothing comes back, which is the point of a payment, so the swap-style return check does not apply.
  const payment = sim && !sim.err && instructions.some(({ kind }) => kind === 'sol_transfer' || kind === 'token_transfer')
    && instructions.every(({ kind, programId }) => PAYMENT_KINDS.has(kind) || programId === PROGRAMS.associatedToken);
  const outUsd = [...tokenRows, ...solRows].filter(({ valueUsd }) => valueUsd !== null && valueUsd < 0).reduce((total, { valueUsd }) => total - valueUsd, 0);
  const inUsd = [...tokenRows, ...solRows].filter(({ valueUsd }) => valueUsd !== null && valueUsd > 0).reduce((total, { valueUsd }) => total + valueUsd, 0);
  const unpricedOut = tokenRows.some(({ delta, valueUsd }) => delta !== null && delta < 0 && valueUsd === null);
  if (payment) {
    const shares = solChanges.filter(({ deltaLamports }) => deltaLamports < 0).map(({ owner, deltaLamports }) => {
      const before = preByAddress.get(owner);
      return before?.exists && before.lamports > 0 ? (-deltaLamports / before.lamports) * 100 : null;
    }).filter((share) => share !== null);
    const largestShare = shares.length ? round(Math.max(...shares)) : null;
    const { warning } = TX_PREFLIGHT_THRESHOLDS.paymentShareOfBalancePct;
    const sentLabel = outUsd >= 0.01 ? `${round(outUsd)} USD` : `${tokenRows.length + solRows.length} asset${tokenRows.length + solRows.length === 1 ? '' : 's'}`;
    signals.push(signal({
      id: 'balance_changes',
      severity: largestShare !== null && largestShare >= warning ? 'warning' : 'info',
      title: largestShare !== null && largestShare >= warning
        ? `This payment sends ${largestShare}% of a signer's SOL balance. Check the recipient before you sign.`
        : `This is a plain payment: signers send ${sentLabel} and receive nothing back, as expected.`,
      value: { outUsd: round(outUsd), inUsd: round(inUsd), payment: true, largestShareOfSolPct: largestShare },
      threshold: TX_PREFLIGHT_THRESHOLDS.paymentShareOfBalancePct, sources: ['solana.rpc.simulate', 'solana.rpc.pre_state', 'jupiter-price'],
    }));
  } else if (sim && !sim.err && (tokenRows.length || solRows.length)) {
    const returned = outUsd > 0 ? round((inUsd / outUsd) * 100) : null;
    const { warning, critical } = TX_PREFLIGHT_THRESHOLDS.valueReturnedPct;
    signals.push(signal({
      id: 'balance_changes',
      severity: returned === null || outUsd < 1 ? 'info' : returned < critical ? 'critical' : returned < warning ? 'warning' : 'ok',
      title: returned === null || outUsd < 1
        ? `Signers' balances change by ${tokenRows.length + solRows.length} asset${tokenRows.length + solRows.length === 1 ? '' : 's'}${unpricedOut ? ', some unpriced' : ''}.`
        : `Signers send ${round(outUsd)} USD and receive ${round(inUsd)} USD of priced assets (${returned}% returned).`,
      value: { outUsd: round(outUsd), inUsd: round(inUsd), returnedPct: returned },
      threshold: { warning, critical }, sources: ['solana.rpc.simulate', 'solana.rpc.pre_state', 'jupiter-price'],
    }));
  }
  const priorityFeeSol = priorityFeeLamports / LAMPORTS_PER_SOL;
  if (priorityFeeLamports || jitoTipLamports) {
    signals.push(signal({
      id: 'priority_fees', severity: priorityFeeSol + jitoTipLamports / LAMPORTS_PER_SOL >= TX_PREFLIGHT_THRESHOLDS.priorityFeeSol.warning ? 'warning' : 'info',
      title: `Priority fee up to ${formatSol(priorityFeeLamports)} SOL${jitoTipLamports ? ` plus a ${formatSol(jitoTipLamports)} SOL Jito tip` : ''}.`,
      value: { priorityFeeSol: formatSol(priorityFeeLamports), jitoTipSol: formatSol(jitoTipLamports) }, threshold: TX_PREFLIGHT_THRESHOLDS.priorityFeeSol, sources: ['transaction'],
    }));
  }

  const declaredDecimals = new Map(instructions.filter(({ kind, mint, decimals: places }) => kind === 'token_transfer' && mint && places !== undefined).map(({ mint, decimals: places }) => [mint, places]));
  const checks = mints.slice(0, 5).map((mint) => compareValues('decimals', {
    solana: decimals.get(mint) ?? null, jupiter: priceOf(mint)?.priced ? priceOf(mint).decimals : null, transaction: declaredDecimals.get(mint) ?? null,
  }, { subject: mint }));
  // What the instructions say leaves the signers, against what the simulation removed from them.
  if (sim && !sim.err) {
    const declaredLamports = instructions.filter(({ kind, from, to }) => kind === 'sol_transfer' && signerSet.has(from) && !signerSet.has(to))
      .reduce((total, { lamports }) => total + Number(lamports ?? 0), 0);
    const onlySolPayments = instructions.every(({ kind }) => kind === 'sol_transfer' || kind.startsWith('compute_'));
    if (declaredLamports > 0 && onlySolPayments) {
      const fees = BASE_FEE_LAMPORTS * Math.max(1, parsed.signers.length) + priorityFeeLamports;
      const simulatedLamports = -solChanges.reduce((total, { deltaLamports }) => total + deltaLamports, 0) - fees;
      checks.push(compareNumbers('sentSol', { transaction: declaredLamports / LAMPORTS_PER_SOL, simulation: simulatedLamports / LAMPORTS_PER_SOL }, {
        tolerancePct: 1, note: 'SOL the transfer instructions send, against what simulation removed from the signers after network fees.',
      }));
    }
    const declaredTokens = new Map();
    for (const { kind, authority, source, destination, amountRaw } of instructions) {
      if (kind !== 'token_transfer' || !signerSet.has(authority) || amountRaw === null) continue;
      const from = preToken.get(source);
      if (!from?.mint || signerSet.has(preToken.get(destination)?.owner)) continue;
      declaredTokens.set(from.mint, (declaredTokens.get(from.mint) ?? 0n) + BigInt(amountRaw));
    }
    for (const [mint, declared] of [...declaredTokens].slice(0, 5)) {
      const simulated = -tokenChanges.filter((change) => change.mint === mint && signerSet.has(change.owner)).reduce((total, { delta }) => total + delta, 0n);
      checks.push(compareNumbers('sentTokens', { transaction: Number(declared), simulation: Number(simulated) }, {
        tolerancePct: 0, subject: mint, note: 'Raw token units the transfer instructions send, against what simulation removed from the signers.',
      }));
    }
  }

  const coverage = [tables, pre, simulation, mintAccounts, prices].map(({ coverage: item }) => item).filter(({ reason }) => !['no_lookup_tables', 'no_token_changes', 'no_writable_accounts'].includes(reason));
  const status = !sim ? 'failed' : coverage.every(({ status: state }) => state === 'success') ? 'complete' : 'partial';
  return {
    status,
    subject: {
      network: 'solana', feePayer: parsed.feePayer, signers: parsed.signers, version: parsed.version, sizeBytes: bytes.length,
      transactionSha256: createHash('sha256').update(bytes).digest('hex'),
    },
    summary: {
      simulation: sim ? { ok: !sim.err, error: sim.err, unitsConsumed: sim.unitsConsumed, slot: sim.slot, logsTail: sim.logs.slice(-10) } : null,
      programs: [...programIds].map((id) => ({ id, label: KNOWN_PROGRAMS[id] ?? null })),
      instructions: instructions.map(({ program, programId, kind }) => ({ program: program ?? programId, kind })),
      balanceChanges: [...solRows, ...tokenRows],
      approvals, ownerChanges,
      fees: { priorityFeeSol: formatSol(priorityFeeLamports), jitoTipSol: formatSol(jitoTipLamports), computeUnitLimit: limit },
      accounts: { total: keys.length, writable: writable.length, simulated: simTargets.length, unresolved },
    },
    signals,
    checks,
    coverage,
    caveats: [
      'Simulation runs against current state with a fresh blockhash and no signature check. State can change before you sign.',
      `Balance changes cover signers' SOL and token accounts among the first ${MAX_SIM_ACCOUNTS} relevant writable accounts.`,
      'A clean simulation does not prove a program is honest. Unknown programs deserve a separate check.',
    ],
    details: { instructions, simulationLogs: sim?.logs ?? null, keys },
  };
}

export const TX_PREFLIGHT = {
  id: TX_PREFLIGHT_ID,
  kind: 'playbook',
  playbookVersion: 2,
  name: 'Transaction Preflight',
  description: 'Check a Solana transaction before you sign it. TracePier decodes it, simulates it against current state, and reports whether it fails, what each signer sends and receives in SOL and tokens with USD values from Jupiter, any token approvals or ownership changes (the patterns wallet drainers use), unknown programs, and priority fees and Jito tips.',
  tags: ['playbook', 'solana', 'transaction', 'simulate', 'simulation', 'preflight', 'before you sign', 'drainer', 'approval', 'security', 'agent wallet', 'what does this transaction do'],
  provider: 'tracepier',
  sourceProviders: ['solana', 'jupiter'],
  requiredSourceProviders: ['solana'],
  sourceSelection: true,
  maxProviderCalls: 5,
  endpoint: 'POST /v1/runs',
  required: ['transaction'],
  input: { transaction: 'string (base64 serialized transaction, signed or unsigned, legacy or v0)', format: 'compact (default) or full' },
  examples: [{ transaction: 'AQAB…(base64)' }],
  inputSchema: {
    type: 'object',
    properties: { transaction: { type: 'string', minLength: 100, maxLength: 1700, pattern: '^[A-Za-z0-9+/]+={0,2}$' }, format: FORMAT_SCHEMA },
    required: ['transaction'], additionalProperties: false,
  },
  composes: ['solana.rpc.simulate', 'solana.rpc.accounts', 'jup.price'],
  providerRequirements: () => ({ mode: 'all', providers: ['solana'] }),
  prepare(input) {
    ensureKeys(input, ['transaction', 'format']);
    const { transaction } = input;
    if (typeof transaction !== 'string' || transaction.length > 1_700 || !/^[A-Za-z0-9+/]+={0,2}$/.test(transaction)) throw invalid('transaction must be base64 text.');
    const bytes = new Uint8Array(Buffer.from(transaction, 'base64'));
    if (bytes.length < 64 || bytes.length > MAX_TX_BYTES) throw invalid(`A serialized transaction is 64 to ${MAX_TX_BYTES} bytes; this one is ${bytes.length}.`);
    const parsed = parseTransaction(bytes);
    if (!parsed) throw new AppError('transaction is not a valid legacy or v0 Solana transaction.', { code: 'INVALID_TRANSACTION', status: 400 });
    const format = readFormat(input.format);
    return async (client) => {
      if (!client.solana?.simulateTransaction) throw new AppError('Solana RPC is unavailable.', { code: 'SOLANA_RPC_NOT_CONFIGURED', status: 503 });
      return playbookResult(TX_PREFLIGHT, { ...(await assessTransaction({ bytes, parsed }, client)), format });
    };
  },
};
