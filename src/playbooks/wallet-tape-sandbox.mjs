// Fictional SOLANA transaction history for the TracePier test world only.
// Keep examples out of the live readers, including partial provider paths.
import { createHash } from 'node:crypto';
import { encodeBase58 } from '../solana-client.mjs';
import { PROGRAMS, associatedTokenAddress } from '../solana-programs.mjs';
import { USDC } from './sources.mjs';

const OWNER = 'CRnkKQTxctQ7LHVN3yssdgJyEksBJeBrDdwZAxBtsJoZ';
const TOKEN = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const SLOT = 478_550_000;
const POOL = encodeBase58(createHash('sha256').update('nodex-sandbox-pool:' + TOKEN).digest());
const DEX = 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK';
const SIG = (i) => encodeBase58(createHash('sha512').update('wallet-tape-' + i).digest());
const token = (accountIndex, mint, units, decimals) => ({
  accountIndex, mint, owner: OWNER, programId: PROGRAMS.token,
  uiTokenAmount: { amount: String(BigInt(units) * 10n ** BigInt(decimals)), decimals },
});
const tape = [
  // A complete round trip, a second entry, a failed trade, then a smaller sale.
  // No BONK left in this wallet. Use only the published test wallet and mint.
  [300, 0, 1000000, 250, 248], [280, 1000000, 0, 248, 251],
  [240, 0, 2000000, 251, 246], [230, 2000000, 2000000, 246, 246, true],
  [190, 2000000, 1000000, 246, 248], [135, 1000000, 0, 248, 250],
];
export function walletTapeSandbox(client) {
  const end = Math.floor(Date.now() / 1000);
  const transactions = tape.map(([age, start, finish, usd0, usd1, failed], i) => ({
    slot: SLOT - age, blockTime: end - age,
    transaction: { signatures: [SIG(i)], message: {
      header: { numRequiredSignatures: 1 },
      accountKeys: [OWNER, associatedTokenAddress(OWNER, TOKEN), associatedTokenAddress(OWNER, USDC), DEX, POOL, TOKEN],
      instructions: [{ programIdIndex: 3, accounts: [0,1,2,4,5], data: '2' }],
    } },
    meta: {
      fee: 5000, err: failed ? { InstructionError: [0, 'InvalidArgument'] } : null,
      preBalances: [12000000000 + (6-i)*5000,2039280,2039280,1,1,1],
      postBalances: [12000000000 + (5-i)*5000,2039280,2039280,1,1,1],
      preTokenBalances: [token(1,TOKEN,start,5),token(2,USDC,usd0,6)],
      postTokenBalances: [token(1,TOKEN,finish,5),token(2,USDC,usd1,6)],
      innerInstructions: [],
    },
  })).reverse();
  const ok = (data) => ({ data, meta: { requestId: 'sandbox-wallet-history', fetchedAt: new Date(end * 1000).toISOString() } });
  return {
    ...client,
    async get(path, query, options) {
      if (path === '/onchain/networks/solana/pools/' + POOL + '/trades' && /^pb\.solana\.(still_in|keep_up|replay_trade)$/.test(options?.toolId)) {
        return ok({ data: transactions.filter((tx) => !tx.meta.err).map((tx) => {
          const buy = BigInt(tx.meta.postTokenBalances[0].uiTokenAmount.amount) > BigInt(tx.meta.preTokenBalances[0].uiTokenAmount.amount);
          return { attributes: {
            tx_hash: tx.transaction.signatures[0], tx_from_address: OWNER, block_number: tx.slot,
            block_timestamp: new Date(tx.blockTime*1000).toISOString(),
            from_token_address: buy ? USDC : TOKEN, to_token_address: buy ? TOKEN : USDC,
            price_from_in_usd: buy ? '1' : '0.000002', price_to_in_usd: buy ? '0.000002' : '1',
          } };
        }) });
      }
      return client.get(path, query, options);
    },
    solana: {
      ...client.solana,
      async getSignaturesForAddress(address, options) {
        if (address !== OWNER) return client.solana.getSignaturesForAddress?.(address, options) ?? ok([]);
        const start = options?.before ? transactions.findIndex(x=>x.transaction.signatures[0]===options.before)+1 : 0;
        if (options?.before && !start) return ok([]);
        return ok(transactions.slice(start).slice(0,options?.limit).map((tx) => ({
          signature: tx.transaction.signatures[0], slot: tx.slot, err: tx.meta.err, blockTime: tx.blockTime, confirmationStatus: 'finalized',
        })));
      },
      async getTransaction(signature, options) {
        const tx = transactions.find((x) => x.transaction.signatures[0] === signature);
        return tx ? ok(structuredClone(tx)) : client.solana.getTransaction?.(signature, options) ?? ok(null);
      },
    },
  };
}
