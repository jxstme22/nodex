import { RECEIPT_ACTIONS, receiptMode } from './web/receipt-card.js';
import { canonicalJson } from './canonical-json.mjs';
export { receiptMode };

const object = x => x != null && typeof x === 'object' && !Array.isArray(x);
const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

// A Solana key decodes to exactly 32 bytes, including leading zero bytes.
export function isAddress(value) {
  if (typeof value !== 'string' || value.length < 32 || value.length > 44) return false;
  let n = 0n, bytes = 0;
  for (const char of value) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) return false;
    if (n === 0n && digit === 0) bytes++;
    n = n * 58n + BigInt(digit);
  }
  for (; n; n >>= 8n) bytes++;
  return bytes === 32;
}

export const address = value => isAddress(value) ? value : null;
export const canCall = capabilities => object(capabilities?.serverTools);

export function actionRequest(playbookId, args, idempotencyKey) {
  if (!RECEIPT_ACTIONS.includes(playbookId) || !object(args) ||
      typeof idempotencyKey !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(idempotencyKey)) return null;
  if (playbookId === 'pb.solana.what_changed' &&
    (!RECEIPT_ACTIONS.includes(args.playbookId) || args.playbookId === playbookId || !object(args.arguments) ||
      Object.hasOwn(args.arguments, 'format'))) return null;
  return { name: 'run_playbook', arguments: { playbookId, arguments: args, maxCostMicros: 0, idempotencyKey } };
}

export function actionPrompt(call, mode) {
  const { playbookId, arguments: args, idempotencyKey } = call.arguments;
  return 'Use TracePier ' + (mode === 'test' ? 'in the test sandbox only' : 'in live mode') +
    '. Run ' + playbookId + ' with ' + JSON.stringify(args) +
    ' via run_playbook. Set expectedMode to "' + mode + '", maxCostMicros to 0 and idempotencyKey to ' + idempotencyKey +
    '. Show the card and flag any missing evidence.';
}

// Correlate attached receipt fields with this request. Verifying the Ed25519
// signature itself remains a separate operation against the published keys.
async function matchesReceipt(run, args) {
  if (!run.attestation) return true;
  const payload = run.attestation.payload;
  if (payload?.runId !== run.id || payload.toolId !== run.toolId ||
      payload.status !== run.status || payload.chargedMicros !== 0 ||
      payload.pricingVersion !== run.billing.pricingVersion) return false;
  if (!globalThis.crypto?.subtle) return true;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(args)));
  return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('') === payload.inputHash;
}

// A failed transport can still represent a settled run. Reuse the key until
// the result is confirmed. A new host result invalidates all outstanding work.
export function createChain({ invoke, unpack, changed, uuid = () => crypto.randomUUID() }) {
  const stack = [];
  let active;
  function reset(result) {
    active = null;
    stack.length = 0;
    if (result) stack.push({ result, run: unpack(result)?.run, retries: new Map() });
  }
  function prepare(playbookId, args) {
    const current = stack.at(-1);
    if (!receiptMode(current?.run) || active) return null;
    const fingerprint = canonicalJson([playbookId, args]);
    const id = current.retries.get(fingerprint) ?? uuid();
    return actionRequest(playbookId, args, id);
  }
  async function execute(call) {
    const current = stack.at(-1);
    const mode = receiptMode(current?.run);
    if (active || !mode || call?.name !== 'run_playbook' || call.arguments?.maxCostMicros !== 0) return;
    const { playbookId, arguments: args, idempotencyKey } = call.arguments;
    const request = actionRequest(playbookId, args, idempotencyKey);
    if (!request) return;
    request.arguments.expectedMode = mode;
    const fingerprint = canonicalJson([playbookId, args]);
    current.retries.set(fingerprint, idempotencyKey);
    active = request;
    try {
      const result = await invoke(request);
      if (active !== request) return;
      const payload = unpack(result);
      const run = payload?.run;
      if (result?.isError || !run) throw new Error('No result', { cause: payload?.error?.code });
      if (run.toolId !== playbookId || receiptMode(run) !== mode || stack.some(entry => entry.run.id === run.id) ||
          !(await matchesReceipt(run, args))) {
        throw new Error('Mismatched result', { cause: 'INVALID_RECEIPT' });
      }
      if (active !== request) return;
      stack.push({ result, run, input: args, retries: new Map() });
      try {
        changed(stack.at(-1), current);
      } catch (error) {
        stack.pop();
        changed(current, stack.at(-2));
        throw error;
      }
      // Keep the starting point and the most recent cards. A different
      // unresolved retry on this card must keep its original key on Back.
      if (stack.length > 12) stack.splice(1, 1);
      current.retries.delete(fingerprint);
    } catch (error) {
      if (active !== request) return;
      throw error;
    } finally {
      if (active === request) active = null;
    }
  }
  function back(start = false) {
    if (active || stack.length < 2) return;
    stack.splice(start ? 1 : stack.length - 1);
    changed(stack.at(-1), stack.at(-2));
  }
  return { reset, prepare, execute, back, get current() { return stack.at(-1); },
    get depth() { return stack.length; }, get busy() { return !!active; } };
}

// Actions for existing cards without a specialized workbench. Keep wallet and
// position addresses in their original roles and never derive inputs from labels.
export function relatedActions(toolId, data) {
  const s = data?.subject ?? {};
  const mint = address(s.tokenAddress);
  const wallet = address(s.walletAddress);
  const actions = [];
  const add = (label, name, args) => actions.push([label, 'pb.solana.' + name, args]);
  switch (toolId) {
    case 'pb.solana.replay_trade':
    case 'pb.solana.keep_up':
      if (s.mode === 'lp') break;
      if (wallet && mint && toolId.endsWith('.replay_trade')) {
        add('Test a 60s delay', 'keep_up', { mode: 'trader', tokenAddress: mint, walletAddress: wallet, delaySeconds: 60 });
      }
      if (wallet && mint) add('Check current holdings', 'still_in', { tokenAddress: mint, walletAddress: wallet });
      break;
    case 'pb.solana.wallet_health':
      if (wallet) add('Replay LP sessions', 'lp_session', { wallet });
      break;
    case 'pb.solana.pre_trade_check':
      if (address(s.outputMint)) add('Check output token', 'token_safety', { tokenAddress: s.outputMint });
      break;
    case 'pb.solana.yield_check':
      if (address(s.assetAddress)) add('Check asset price', 'price_sanity', { tokenAddress: s.assetAddress });
      break;
    case 'pb.solana.pool_move_explain': {
      const base = address(data.summary?.pool?.baseTokenAddress);
      if (base) {
        add('Check base token', 'token_safety', { tokenAddress: base });
        add('Market Outlook', 'market_outlook', { tokenAddress: base, timeframe:'15m' });
      }
      break;
    }
    case 'pb.solana.exit_check':
    case 'pb.solana.price_sanity':
    case 'pb.solana.peg_health':
    case 'pb.solana.lst_health':
      if (mint) {
        add('Token Safety', 'token_safety', { tokenAddress: mint });
        add('Market Outlook', 'market_outlook', { tokenAddress: mint, timeframe: '15m' });
      }
      break;
    case 'pb.solana.token_safety_batch':
      for (const tokenAddress of (Array.isArray(s.tokenAddresses) ? s.tokenAddresses : []).slice(0, 5).filter(isAddress)) {
        add('Inspect ' + tokenAddress.slice(0, 4) + '…' + tokenAddress.slice(-4), 'token_safety', { tokenAddress });
      }
      break;
    case 'pb.solana.what_changed':
      if (RECEIPT_ACTIONS.includes(s.playbookId) && s.playbookId !== toolId && object(s.arguments)) {
        add('Compare again', 'what_changed', { playbookId: s.playbookId, arguments: s.arguments });
      }
      break;
  }
  return actions;
}
