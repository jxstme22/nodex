import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { prepareTool } from '../src/registry.mjs';
import {
  associatedTokenAddress, decodeDammV2Pool, decodeKaminoReserve, decodeStakePool, decodeTokenAccount, describeInstruction,
  hasTransactionSignatures, isOnCurve, parseTransaction, pubkeyBytes, resolveAccountKeys, PROGRAMS,
} from '../src/solana-programs.mjs';
import { encodeBase58 } from '../src/solana-client.mjs';
import { TOKEN_SAFETY } from '../src/playbooks/token-safety.mjs';

import {
  BONK, JITOSOL, ONCHAIN, OTHER_WALLET, SOL, TOKEN_PROGRAM, USDC, WALLET, bytes, chain, meta, tokenAccountBytes,
} from './helpers/onchain-fakes.mjs';

const levels = (data) => Object.fromEntries(data.signals.map(({ id, severity }) => [id, severity]));

test('on-chain decoders read the live JitoSOL pool, Kamino USDC reserve, and DAMM v2 pools', () => {
  const pool = decodeStakePool(bytes(ONCHAIN.jitoStakePool.slice346));
  assert.equal(pool.poolMint, JITOSOL);
  assert.equal(pool.lastUpdateEpoch, 1107);
  assert.equal(pool.epochFeePct, 4);
  assert.equal(pool.solPerToken, 1.315386076744);
  const reserve = decodeKaminoReserve(bytes(ONCHAIN.kaminoUsdcReserve.slice280));
  assert.equal(reserve.mint, USDC);
  assert.equal(reserve.lendingMarket, '7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF');
  assert.equal(reserve.utilizationPct, 75.2452);
  assert.ok(Math.abs(reserve.marketPriceUsd - 1) < 0.001);
  const [locked, open] = ONCHAIN.dammV2Pools.map(({ slice568 }) => decodeDammV2Pool(bytes(slice568)));
  assert.deepEqual([locked.permanentLockPct, locked.tokenBMint, locked.fullRange], [100, SOL, true]);
  assert.equal(open.permanentLockPct, 0);
  assert.equal(decodeStakePool(new Uint8Array(346)), null);
  assert.equal(decodeKaminoReserve(new Uint8Array(10)), null);
});

test('PDA math matches Solana: a live associated token account and the curve check', () => {
  assert.equal(associatedTokenAddress('GSyXx6WRm2o6Qu4RWxTH17swLZKpTKQdQTS2uGcus1NF', JITOSOL), '8yoigZfzZ1nNaadumY9uPVD118225UYHTDpmjpr2nrSa');
  assert.equal(isOnCurve(pubkeyBytes(WALLET)), true);
  assert.equal(isOnCurve(pubkeyBytes('8yoigZfzZ1nNaadumY9uPVD118225UYHTDpmjpr2nrSa')), false);
  const account = decodeTokenAccount(tokenAccountBytes({ mint: USDC, owner: WALLET, amount: 5n, delegate: OTHER_WALLET, delegated: 3n, state: 2 }));
  assert.deepEqual([account.mint, account.owner, account.amountRaw, account.delegate, account.delegatedAmountRaw, account.state], [USDC, WALLET, '5', OTHER_WALLET, '3', 'frozen']);
});

test('the transaction decoder reads a live legacy transaction and classifies instructions', () => {
  const parsed = parseTransaction(bytes(ONCHAIN.stakePoolUpdateTransaction.base64));
  assert.equal(parsed.version, 'legacy');
  assert.equal(parsed.feePayer, WALLET);
  const keys = resolveAccountKeys(parsed);
  assert.equal(keys.length, 10);
  assert.deepEqual(keys.filter(({ writable }) => writable).map(({ address }) => address).slice(0, 2), [WALLET, 'Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb']);
  const kinds = parsed.instructions.map(({ programIndex, data, accounts }) => describeInstruction(keys[programIndex].address, data, accounts.map((index) => keys[index].address)).kind);
  assert.deepEqual(kinds, ['compute_price', 'compute_limit', 'program']);
  assert.equal(parseTransaction(new Uint8Array(200)), null);
  const approve = describeInstruction(TOKEN_PROGRAM, Uint8Array.of(4, 10, 0, 0, 0, 0, 0, 0, 0), ['a', 'b', 'c']);
  assert.deepEqual(approve, { kind: 'approve', amountRaw: '10', account: 'a', delegate: 'b', owner: 'c' });
});

test('on-chain source tools read a known pool and reserve and reject mismatched accounts', async () => {
  const accounts = {
    [ONCHAIN.jitoStakePool.address]: { owner: ONCHAIN.jitoStakePool.owner, data: bytes(ONCHAIN.jitoStakePool.slice346) },
    [ONCHAIN.kaminoUsdcReserve.address]: { owner: ONCHAIN.kaminoUsdcReserve.owner, data: bytes(ONCHAIN.kaminoUsdcReserve.slice280) },
    ...Object.fromEntries(ONCHAIN.dammV2Pools.map(({ address, owner, slice568 }) => [address, { owner, data: bytes(slice568) }])),
  };
  const client = chain({ accounts });
  const pool = await prepareTool('solana.rpc.stake_pool', { tokenAddress: JITOSOL }).run(client);
  assert.equal(pool.data.symbol, 'JitoSOL');
  assert.equal(pool.data.solPerToken, 1.315386076744);
  const reserve = await prepareTool('solana.rpc.kamino_reserve', { tokenAddress: USDC }).run(client);
  assert.equal(reserve.data.mainMarket, true);
  const pools = await prepareTool('solana.rpc.meteora_damm_v2_pools', { poolAddresses: [...ONCHAIN.dammV2Pools.map(({ address }) => address), WALLET] }).run(client);
  assert.equal(pools.status, 'partial');
  assert.equal(pools.data.pools[2].error, 'not_found');
  await assert.rejects(prepareTool('solana.rpc.stake_pool', { poolAddress: ONCHAIN.kaminoUsdcReserve.address }).run(client), { code: 'SOLANA_ACCOUNT_UNEXPECTED' });
  assert.throws(() => prepareTool('solana.rpc.stake_pool', { tokenAddress: BONK }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => prepareTool('solana.rpc.kamino_reserve', {}), { code: 'INVALID_ARGUMENT' });
  assert.equal(prepareTool('solana.rpc.stake_pool', { tokenAddress: JITOSOL }).definition.class, 'source');
});

test('LST health compares stake value, market price, and the swap back, and flags a stale pool', async () => {
  const accounts = { [ONCHAIN.jitoStakePool.address]: { owner: ONCHAIN.jitoStakePool.owner, data: bytes(ONCHAIN.jitoStakePool.slice346) } };
  const rate = 1.315386076744;
  const setup = ({ epoch = 1107, lstUsd = 200 * rate, exitRate = rate * 0.999 } = {}) => chain({
    accounts, epoch,
    mints: { [JITOSOL]: { decimals: 9, supplyRaw: ONCHAIN.jitoStakePool.mintSupplyRaw } },
    prices: { [JITOSOL]: lstUsd, [SOL]: 200 },
    quotes: (request) => String(Math.round((Number(request.amount) / 1e9) * exitRate * 1e9)),
  });
  const healthy = setup();
  const { status, data } = await prepareTool('pb.solana.lst_health', { tokenAddress: JITOSOL, sizeSol: 50 }).run(healthy);
  assert.equal(status, 'complete');
  assert.equal(data.riskLevel, 'low');
  assert.deepEqual([levels(data).market_vs_pool, levels(data).exit_rate, levels(data).pool_update], ['ok', 'ok', 'ok']);
  assert.deepEqual(data.checks.map(({ field, agree }) => [field, agree]), [['solPerToken', true], ['tokenSupply', true]]);
  assert.ok(healthy.calls.length <= prepareTool('pb.solana.lst_health', { tokenAddress: JITOSOL }).maxProviderCalls);

  const stale = await prepareTool('pb.solana.lst_health', { tokenAddress: JITOSOL }).run(setup({ epoch: 1109, lstUsd: 200 * rate * 0.97, exitRate: rate * 0.97 }));
  assert.equal(levels(stale.data).pool_update, 'critical');
  assert.equal(levels(stale.data).market_vs_pool, 'critical');
  assert.equal(levels(stale.data).exit_rate, 'critical');
  assert.throws(() => prepareTool('pb.solana.lst_health', { tokenAddress: BONK }), { code: 'INVALID_ARGUMENT' });
});

test('transfer preflight catches token-account recipients, rent minimums, missing token accounts, and short balances', async () => {
  const tokenAccountAddress = associatedTokenAddress(WALLET, USDC);
  const toTokenAccount = await prepareTool('pb.solana.transfer_preflight', { recipient: tokenAccountAddress, amount: 1 }).run(chain({
    accounts: { [tokenAccountAddress]: { owner: TOKEN_PROGRAM, data: tokenAccountBytes({ mint: USDC, owner: WALLET, amount: 5n }) } }, prices: { [SOL]: 200 },
  }));
  assert.equal(levels(toTokenAccount.data).recipient, 'critical');
  assert.match(toTokenAccount.data.signals[0].title, new RegExp(WALLET));

  const dust = await prepareTool('pb.solana.transfer_preflight', { recipient: OTHER_WALLET, amount: 0.0001, sender: WALLET }).run(chain({ accounts: { [WALLET]: { owner: PROGRAMS.system, lamports: 10_000_000 } }, prices: { [SOL]: 200 } }));
  assert.deepEqual([levels(dust.data).recipient, levels(dust.data).rent_minimum, levels(dust.data).sender_balance], ['info', 'critical', 'ok']);
  assert.equal(dust.data.checks[0].field, 'recipientIsWallet');

  const usdc = chain({
    accounts: { [OTHER_WALLET]: { owner: PROGRAMS.system, lamports: 5_000_000 }, [WALLET]: { owner: PROGRAMS.system, lamports: 1_000 }, [tokenAccountAddress]: { owner: TOKEN_PROGRAM, data: tokenAccountBytes({ mint: USDC, owner: WALLET, amount: 10_000_000n }) } },
    mints: { [USDC]: { freezeAuthority: OTHER_WALLET } }, prices: { [USDC]: 1 },
  });
  const run = await prepareTool('pb.solana.transfer_preflight', { recipient: OTHER_WALLET, tokenAddress: USDC, amount: 25, sender: WALLET }).run(usdc);
  const graded = levels(run.data);
  assert.deepEqual([graded.recipient, graded.recipient_token_account, graded.sender_balance, graded.sender_fee_balance, graded.freeze_authority], ['ok', 'info', 'critical', 'critical', 'info']);
  assert.equal(run.data.riskLevel, 'high');
  assert.equal(run.data.summary.token.recipientTokenAccount, associatedTokenAddress(OTHER_WALLET, USDC));
  assert.ok(usdc.calls.length <= 4);
  assert.throws(() => prepareTool('pb.solana.transfer_preflight', { recipient: WALLET, sender: WALLET }), { code: 'INVALID_ARGUMENT' });
});

test('exit check measures the exit cost and size slippage and reports a missing route', async () => {
  const deep = chain({
    mints: { [BONK]: { decimals: 5, freezeAuthority: null } }, prices: { [BONK]: 0.00002, [USDC]: 1 },
    quotes: (request) => {
      const tokens = Number(request.amount) / 1e5;
      const rate = tokens > 1e8 ? 0.0000188 : 0.0000199;
      return String(Math.round(tokens * rate * 1e6));
    },
  });
  const { data } = await prepareTool('pb.solana.exit_check', { tokenAddress: BONK, sizeUsd: 5000 }).run(deep);
  assert.equal(levels(data).exit_route, 'ok');
  assert.equal(levels(data).exit_cost, 'warning');
  assert.equal(levels(data).size_slippage, 'warning');
  assert.equal(data.summary.exit.costBps, 600);
  assert.ok(deep.calls.length <= 5);

  const stuck = await prepareTool('pb.solana.exit_check', { tokenAddress: BONK, amount: 1000 }).run(chain({ mints: { [BONK]: { decimals: 5, freezeAuthority: OTHER_WALLET } }, prices: { [BONK]: 0.00002, [USDC]: 1 } }));
  assert.equal(levels(stuck.data).exit_route, 'critical');
  assert.equal(levels(stuck.data).freeze_authority, 'warning');
  assert.throws(() => prepareTool('pb.solana.exit_check', { tokenAddress: BONK, sizeUsd: 100, amount: 1 }), { code: 'INVALID_ARGUMENT' });
});

test('wallet health flags open approvals, frozen and empty accounts, and low SOL', async () => {
  const account = (mint, amountRaw, extra = {}) => ({ address: encodeBase58(pubkeyBytes(mint).map((byte, index) => (index === 0 ? byte ^ 1 : byte))), mint, owner: WALLET, program: TOKEN_PROGRAM, amountRaw, decimals: 6, state: 'initialized', delegate: null, delegatedAmountRaw: '0', closeAuthority: null, isNative: false, lamports: 2_039_280, ...extra });
  const client = chain({
    accounts: { [WALLET]: { owner: PROGRAMS.system, lamports: 4_000_000 } },
    prices: { [SOL]: 200, [USDC]: 1 },
    tokenAccounts: { [TOKEN_PROGRAM]: [
      account(USDC, '5000000000', { delegate: OTHER_WALLET, delegatedAmountRaw: '2000000000' }),
      account(BONK, '0'),
      account(JITOSOL, '10', { state: 'frozen' }),
    ] },
  });
  const { status, data } = await prepareTool('pb.solana.wallet_health', { walletAddress: WALLET }).run(client);
  assert.equal(status, 'complete');
  const graded = levels(data);
  assert.deepEqual([graded.sol_balance, graded.open_approvals, graded.frozen_accounts, graded.empty_accounts, graded.unpriced_tokens], ['warning', 'critical', 'warning', 'info', 'info']);
  assert.equal(data.summary.tokenAccounts.withApprovals, 1);
  assert.equal(data.summary.pricedValueUsd, 5000.8);
  assert.deepEqual(data.checks.map(({ field, subject, agree }) => [field, subject, agree]), [['decimals', USDC, true]]);
  assert.equal(client.calls.length, 4);
});

test('batch token safety grades each token and rolls up to the worst one', async () => {
  const client = chain({ mints: { [BONK]: { decimals: 5 }, [USDC]: { mintAuthority: OTHER_WALLET } }, prices: { [BONK]: 0.00002, [USDC]: 1 } });
  const prepared = prepareTool('pb.solana.token_safety_batch', { tokenAddresses: [BONK, USDC] });
  assert.equal(prepared.maxProviderCalls, 5);
  const { status, data } = await prepared.run(client);
  assert.equal(status, 'complete');
  assert.equal(data.riskLevel, 'high');
  assert.deepEqual(data.summary.tokens.map(({ riskLevel }) => riskLevel), ['low', 'high']);
  assert.equal(data.summary.riskCounts.high, 1);
  assert.equal(levels(data)[`token:${USDC}`], 'critical');
  assert.ok(data.checks.every(({ agree }) => agree !== false));
  assert.equal(client.calls.length, 5);
  assert.throws(() => prepareTool('pb.solana.token_safety_batch', { tokenAddresses: [BONK] }), { code: 'INVALID_ARGUMENT' });
});

test('transaction preflight simulates, values balance changes, and catches a granted approval', async () => {
  const transaction = ONCHAIN.stakePoolUpdateTransaction.base64;
  const feeAccount = '8yoigZfzZ1nNaadumY9uPVD118225UYHTDpmjpr2nrSa';
  const before = tokenAccountBytes({ mint: JITOSOL, owner: WALLET, amount: 100_000_000_000n });
  const after = tokenAccountBytes({ mint: JITOSOL, owner: WALLET, amount: 40_000_000_000n, delegate: OTHER_WALLET, delegated: 60_000_000_000n });
  const client = chain({
    accounts: { [WALLET]: { owner: PROGRAMS.system, lamports: 1_000_000_000 }, [feeAccount]: { owner: TOKEN_PROGRAM, data: before }, [JITOSOL]: { owner: TOKEN_PROGRAM, data: new Uint8Array(82).fill(0).map((value, index) => (index === 44 ? 9 : index === 45 ? 1 : value)) } },
    mints: { [JITOSOL]: { decimals: 9 } }, prices: { [SOL]: 200, [JITOSOL]: 263 },
    simulate: (addresses) => ({
      slot: 2, err: null, logs: ['Program log: ok'], unitsConsumed: 61_000, logsTruncated: false,
      accounts: addresses.map((address) => (address === WALLET ? { address, exists: true, owner: PROGRAMS.system, lamports: 999_995_000, data: new Uint8Array(0) }
        : address === feeAccount ? { address, exists: true, owner: TOKEN_PROGRAM, lamports: 2_039_280, data: after } : { address, exists: false })),
    }),
  });
  const simulate = client.solana.simulateTransaction;
  let simulatedBytes;
  client.solana.simulateTransaction = (serialized, options) => {
    simulatedBytes = Buffer.from(serialized, 'base64');
    return simulate(serialized, options);
  };
  const { status, data } = await prepareTool('pb.solana.tx_preflight', { transaction }).run(client);
  const originalBytes = Buffer.from(transaction, 'base64');
  assert.equal(hasTransactionSignatures(originalBytes), true);
  assert.equal(hasTransactionSignatures(simulatedBytes), false);
  assert.deepEqual(parseTransaction(simulatedBytes), parseTransaction(originalBytes));
  assert.equal(data.subject.transactionSha256, createHash('sha256').update(originalBytes).digest('hex'));
  assert.equal(status, 'complete');
  const graded = levels(data);
  assert.deepEqual([graded.simulation, graded.token_approval, graded.unknown_programs, graded.balance_changes], ['ok', 'critical', 'ok', 'critical']);
  assert.equal(data.riskLevel, 'high');
  const jito = data.summary.balanceChanges.find(({ mint }) => mint === JITOSOL);
  assert.deepEqual([jito.delta, jito.valueUsd], [-60, -15780]);
  assert.equal(data.summary.approvals[0].delegate, OTHER_WALLET);
  assert.deepEqual(data.checks.map(({ field, agree }) => [field, agree]), [['decimals', true]]);
  assert.ok(client.calls.length <= prepareTool('pb.solana.tx_preflight', { transaction }).maxProviderCalls);

  const failing = chain({ accounts: { [WALLET]: { owner: PROGRAMS.system } }, prices: { [SOL]: 200 }, simulate: () => ({ slot: 2, err: { InstructionError: [2, { Custom: 1 }] }, logs: ['Program failed'], unitsConsumed: 900, accounts: [] }) });
  const failed = await prepareTool('pb.solana.tx_preflight', { transaction }).run(failing);
  assert.equal(levels(failed.data).simulation, 'critical');
  assert.throws(() => prepareTool('pb.solana.tx_preflight', { transaction: Buffer.alloc(300).toString('base64') }), { code: 'INVALID_TRANSACTION' });
});

test('token safety reads Meteora DAMM v2 locks on-chain for DAMM pools in the top pools', async () => {
  const [lockedPool, openPool] = ONCHAIN.dammV2Pools;
  const pools = [
    { id: 'a', attributes: { address: lockedPool.address, name: 'X / SOL', reserve_in_usd: '30000', pool_created_at: new Date(Date.now() - 48 * 3_600_000).toISOString(), volume_usd: { h24: '1' } }, relationships: { dex: { data: { id: 'meteora-damm-v2' } } } },
    { id: 'b', attributes: { address: openPool.address, name: 'X / SOL', reserve_in_usd: '10000', pool_created_at: new Date(Date.now() - 48 * 3_600_000).toISOString(), volume_usd: { h24: '1' } }, relationships: { dex: { data: { id: 'meteora-damm-v2' } } } },
  ];
  const base = chain({
    accounts: Object.fromEntries(ONCHAIN.dammV2Pools.map(({ address, owner, slice568 }) => [address, { owner, data: bytes(slice568) }])),
    mints: { [BONK]: { decimals: 5 } },
  });
  const client = {
    ...base,
    jupiter: undefined,
    async get(path, query) {
      if (path.endsWith('/pools')) return { data: { data: pools, included: [] }, meta: meta('coingecko', 'pools') };
      if (path.endsWith('/info')) return { data: { data: { attributes: { symbol: 'X', mint_authority: 'no', freeze_authority: 'no', is_honeypot: 'no', holders: { distribution_percentage: { top_10: '20' } } } } }, meta: meta('coingecko', 'info') };
      return base.get(path, query);
    },
  };
  const { data } = await TOKEN_SAFETY.prepare({ tokenAddress: BONK })(client);
  const lock = data.signals.find(({ id }) => id === 'lp_lock');
  assert.equal(lock.value, 75);
  assert.equal(lock.severity, 'ok');
  assert.deepEqual(data.summary.lpLock.venues, ['Meteora DAMM v2']);
  assert.equal(data.summary.lpLock.dammV2TvlUsd, 40000);
  assert.ok(data.coverage.some(({ id, status }) => id === 'meteora-damm-v2-pools' && status === 'success'));
});
