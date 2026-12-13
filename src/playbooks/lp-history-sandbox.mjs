// Artificial close / reset / close sequence for the test-key world. This never
// supplies data to live clients. All IDs and signatures are synthetic.
import { createHash } from 'node:crypto';
import { PROGRAMS, pubkeyBytes, WSOL } from '../solana-programs.mjs';
import { encodeBase58 } from '../solana-client.mjs';
import { USDC } from './sources.mjs';
import { DLMM_PROGRAM } from './dlmm-state.mjs';

const hash = (v) => createHash('sha256').update(v).digest();
const tag = (name) => hash(name).subarray(0, 8);
const id = (name) => encodeBase58(hash('NodeX DLMM sandbox ' + name));
const wallet = id('wallet');
const pool = id('pool');
const positions = [id('first'), id('second')];
const authority = 'D1ZN9Wj1fRSUQfCjhvnu1hqDMT7hzjzBBpi12nVniYD6';
const pair = Buffer.alloc(152);
tag('account:LbPair').copy(pair);
pair.writeInt32LE(-100000, 24);
pair.writeInt32LE(100000, 28);
pair.writeInt32LE(-2771, 76);
pair.writeUInt16LE(10, 80);
pair.set(pubkeyBytes(WSOL), 88);
pair.set(pubkeyBytes(USDC), 120);

function instruction(name, tail = Buffer.alloc(0)) {
  return { programIdIndex: 1, accounts: [2, 3, 0], data: encodeBase58(Buffer.concat([tag('global:' + name), tail])), stackHeight: 1 };
}

function balances(x, y) {
  return [WSOL, USDC].map((mint, i) => ({
    mint, owner: pool, uiTokenAmount: { amount: (100000000000n + [x, y][i]).toString() },
  }));
}

function fixture(index, offset, opening, lower, active, amountX, amountY, fees) {
  const position = positions[index];
  const slot = 478540000 + offset * 2;
  const blockTime = 1796774400 + offset;
  const signature = encodeBase58(createHash('sha512').update(position + offset).digest());
  const instructions = [];
  const innerInstructions = [];
  function emit(name, outer, chunks) {
    const index = instructions.push(outer) - 1;
    const data = encodeBase58(Buffer.concat([Buffer.from('e445a52e51cb9a1d', 'hex'), tag('event:' + name), ...chunks]));
    innerInstructions.push({ index, instructions: [{ programIdIndex: 1, accounts: [4], data, stackHeight: 2 }] });
  }
  const actorKeys = [pool, position, wallet].map(pubkeyBytes);
  if (opening) {
    const range = Buffer.alloc(8);
    range.writeInt32LE(lower);
    range.writeInt32LE(41, 4);
    emit('PositionCreate', instruction('initialize_position2', range), actorKeys);
  }
  const amounts = Buffer.alloc(20);
  amounts.writeBigUInt64LE(amountX);
  amounts.writeBigUInt64LE(amountY, 8);
  amounts.writeInt32LE(active, 16);
  emit(opening ? 'AddLiquidity' : 'RemoveLiquidity',
    opening ? instruction('add_liquidity_by_strategy2', Buffer.alloc(105)) : instruction('remove_liquidity_by_range2'),
    [actorKeys[0], actorKeys[2], actorKeys[1], amounts]);
  if (!opening) {
    const fee = Buffer.alloc(20);
    fee.writeBigUInt64LE(fees, 8);
    fee.writeInt32LE(active, 16);
    emit('ClaimFee', instruction('claim_fee2'), [...actorKeys, fee.subarray(0, 16)]);
    // Both event versions under the same invocation.
    const first = innerInstructions.pop();
    instructions.pop();
    emit('ClaimFee2', instruction('claim_fee2'), [...actorKeys, fee]);
    innerInstructions.at(-1).instructions.unshift(first.instructions[0]);
    emit('PositionClose', instruction('close_position2'), actorKeys.slice(1));
  }
  return {
    blockTime, slot, meta: {
      err: null, fee: 5000, innerInstructions,
      preTokenBalances: balances(0n, 0n),
      postTokenBalances: balances(opening ? amountX : -amountX, opening ? amountY : -(amountY + fees)),
    },
    transaction: { signatures: [signature], message: { accountKeys: [wallet, DLMM_PROGRAM, position, pool, authority], instructions } },
  };
}

const transactions = [
  fixture(0, 0, true, -2760, -2771, 1000000000n, 0n),
  fixture(0, 125, false, null, -2718, 0n, 63200000n, 100000n),
  fixture(1, 140, true, -2775, -2717, 0n, 63300000n),
  fixture(1, 310, false, null, -2779, 998000000n, 0n, 120000n),
].reverse();
const response = (data) => ({ data, meta: { fetchedAt: new Date().toISOString() } });

export function lpHistorySandbox(client) {
  const solana = client.solana;
  return { ...client, solana: { ...solana,
    async getSignaturesForAddress(address, options) {
      if (address !== wallet && !positions.includes(address)) return solana.getSignaturesForAddress?.(address, options) ?? response([]);
      return response(transactions.filter(t => t.transaction.message.accountKeys.includes(address))
        .slice(0, options.limit).map(t => ({ signature: t.transaction.signatures[0], slot: t.slot,
          err: null, confirmationStatus: 'finalized', blockTime: t.blockTime })));
    },
    async getTransaction(signature, options) {
      const tx = transactions.find(t => t.transaction.signatures[0] === signature);
      return tx ? response(structuredClone(tx)) : solana.getTransaction?.(signature, options) ?? response(null);
    },
    async getAccounts(addresses, options) {
      if (!addresses.includes(pool) && !(options?.toolId?.startsWith('pb.solana.') && addresses.every(k => [USDC, WSOL].includes(k))
          && options.length === 1024 && ['pb.solana.lp_session', 'pb.solana.fees_vs_hold'].includes(options.toolId))) {
        return solana.getAccounts(addresses, options);
      }
      return response({ slot: 478550000, accounts: addresses.map(address => {
        const mint = Buffer.alloc(82);
        mint[44] = address === WSOL ? 9 : 6;
        mint[45] = 1;
        return { address, owner: address === pool ? DLMM_PROGRAM : PROGRAMS.token, exists: [pool, WSOL, USDC].includes(address),
          executable: false, data: Buffer.from(address === pool ? pair : mint) };
      }) });
    },
  } };
}

