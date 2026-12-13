import { createHash, randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { AppError } from './errors.mjs';

const NETWORKS = {
  'mainnet-beta': {
    mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    genesis: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  },
  devnet: {
    mint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
    genesis: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
  },
};
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const USDC_DECIMALS = 6;
const MICROS = 1_000_000n;
const TOPUP_MIN_MICROS = 1_000_000;
const TOPUP_MAX_MICROS = 100_000_000;
const TOPUP_TTL_MS = 30 * 60_000;
const CHECK_INTERVAL_SECONDS = 10;
const MAX_CONCURRENT_CHECKS = 8;
const MAX_REFERENCE_CANDIDATES = 6;
const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function isBase58Bytes(value, bytes) {
  if (typeof value !== 'string' || value.length < bytes || value.length > Math.ceil(bytes * 1.366)) return false;
  let number = 0n;
  for (const character of value) {
    const digit = BASE58.indexOf(character);
    if (digit < 0) return false;
    number = number * 58n + BigInt(digit);
  }
  const leadingZeroes = value.match(/^1*/)[0].length;
  return leadingZeroes + (number ? Math.ceil(number.toString(16).length / 2) : 0) === bytes;
}

function invalidProof() {
  return new AppError('The finalized transaction does not match this USDC top-up.', { code: 'TOPUP_PROOF_MISMATCH', status: 422 });
}

function memoFor(id) {
  return `TracePier:${id}`;
}

function referenceFor(id) {
  const bytes = createHash('sha256').update(`cryptonode/solana-pay/v1/${id}`).digest();
  let number = BigInt(`0x${bytes.toString('hex')}`);
  let encoded = '';
  while (number > 0n) {
    encoded = BASE58[Number(number % 58n)] + encoded;
    number /= 58n;
  }
  const firstNonZero = bytes.findIndex((byte) => byte !== 0);
  return '1'.repeat(firstNonZero === -1 ? bytes.length : firstNonZero) + encoded;
}

function amountText(amountMicros) {
  const amount = BigInt(amountMicros);
  const fraction = (amount % MICROS).toString().padStart(USDC_DECIMALS, '0').replace(/0+$/, '');
  return fraction ? `${amount / MICROS}.${fraction}` : String(amount / MICROS);
}

function tokenAmount(balance, topup) {
  const amount = balance?.uiTokenAmount?.amount;
  if (balance?.mint !== topup.mint || balance.owner !== topup.recipient || balance.uiTokenAmount?.decimals !== USDC_DECIMALS ||
      (balance.programId && balance.programId !== TOKEN_PROGRAM) || typeof amount !== 'string' || !/^\d{1,20}$/.test(amount)) throw invalidProof();
  return BigInt(amount);
}

function verifyProof(transaction, topup, signature) {
  if (transaction === null) {
    throw new AppError('The transaction is not available at finalized commitment. Retry after it finalizes.', { code: 'TOPUP_NOT_FINALIZED', status: 409 });
  }
  const { meta, blockTime } = transaction ?? {};
  const message = transaction?.transaction?.message;
  if (meta?.err !== null || transaction?.transaction?.signatures?.[0] !== signature || !Number.isSafeInteger(blockTime) ||
      blockTime < Math.floor(Date.parse(topup.createdAt) / 1000) || blockTime >= Date.parse(topup.expiresAt) / 1000 ||
      !Array.isArray(message?.instructions) || !Array.isArray(message?.accountKeys) ||
      !Array.isArray(meta.preTokenBalances) || !Array.isArray(meta.postTokenBalances)) throw invalidProof();

  const transfer = message.instructions.at(-1);
  const memo = message.instructions.at(-2);
  if (memo?.programId !== MEMO_PROGRAM || ![memoFor(topup.id), `CryptoNode:${topup.id}`].includes(memo.parsed) || transfer?.programId !== TOKEN_PROGRAM) throw invalidProof();
  const { type, info } = transfer.parsed ?? {};
  if (!info || !['transfer', 'transferChecked'].includes(type) || !info.source || !info.destination || info.source === info.destination) throw invalidProof();
  const declaredAmount = type === 'transferChecked' ? info.tokenAmount?.amount : info.amount;
  if (declaredAmount !== String(topup.amountMicros) ||
      (type === 'transferChecked' && (info.mint !== topup.mint || info.tokenAmount.decimals !== USDC_DECIMALS))) throw invalidProof();

  const accountIndex = message.accountKeys.findIndex((entry) => entry?.pubkey === info.destination && entry.writable === true);
  if (accountIndex < 0) throw invalidProof();
  const pre = meta.preTokenBalances.find((record) => record.accountIndex === accountIndex);
  const post = meta.postTokenBalances.find((record) => record.accountIndex === accountIndex);
  if (tokenAmount(post, topup) - (pre ? tokenAmount(pre, topup) : 0n) !== BigInt(topup.amountMicros)) throw invalidProof();
  return type;
}

function referenceAccount(transaction, reference) {
  return transaction.transaction.message.accountKeys.findIndex((account) =>
    account?.pubkey === reference && account.signer === false && account.writable === false);
}

function verifyTransferReference(raw, parsed, signature, referenceIndex, type) {
  const message = raw?.transaction?.message;
  const { writable = [], readonly = [] } = raw?.meta?.loadedAddresses ?? {};
  if (!Array.isArray(message?.accountKeys) || !Array.isArray(message.instructions) ||
      !Array.isArray(writable) || !Array.isArray(readonly)) throw invalidProof();
  const instruction = message.instructions.at(-1);
  const accountKeys = [...message.accountKeys, ...writable, ...readonly];
  const baseAccounts = type === 'transferChecked' ? 4 : 3;
  // Parsed SPL instructions can omit their account list. The compiled message binds the reference to this transfer.
  if (raw?.transaction?.signatures?.[0] !== signature || raw.meta?.err !== null ||
      raw.slot !== parsed.slot || raw.blockTime !== parsed.blockTime ||
      accountKeys[instruction?.programIdIndex] !== TOKEN_PROGRAM ||
      accountKeys[referenceIndex] !== parsed.transaction.message.accountKeys[referenceIndex].pubkey ||
      !Array.isArray(instruction?.accounts) || !instruction.accounts.slice(baseAccounts).includes(referenceIndex)) {
    throw invalidProof();
  }
}

// onCredited(keyId, result) runs once a payment is applied to the balance (webhooks use it).
export function createSolanaTopups({ store, network, recipient, rpcUrl, fetchImpl = fetch, onCredited = () => {} }) {
  const chain = Object.hasOwn(NETWORKS, network) && NETWORKS[network];
  if (!chain || !isBase58Bytes(recipient, 32) || recipient === '11111111111111111111111111111111' || !rpcUrl) {
    throw new Error('Top-ups require a Solana network, merchant wallet and payment RPC URL.');
  }
  const url = new URL(rpcUrl);
  const isLoopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(isLoopback && url.protocol === 'http:')) || url.username || url.password || url.hash) {
    throw new Error('The Solana payment RPC URL must use HTTPS or loopback HTTP and contain no URL credentials.');
  }
  store.bindFundingNetwork(network);

  let verifiedChain;
  let verificationMinute;
  let verificationCount = 0;
  const verificationsByKey = new Map();
  const activeChecks = new Map();
  const lastCheckByTopup = new Map();

  function limitVerification(keyId) {
    const minute = Math.floor(store.now().getTime() / 60_000);
    if (minute !== verificationMinute) {
      verificationMinute = minute;
      verificationCount = 0;
      verificationsByKey.clear();
      const cutoff = store.now().getTime() - CHECK_INTERVAL_SECONDS * 1000;
      for (const [id, checkedAt] of lastCheckByTopup) {
        if (checkedAt <= cutoff) lastCheckByTopup.delete(id);
      }
    }
    const count = verificationsByKey.get(keyId) ?? 0;
    if (count >= 12 || verificationCount >= 120) {
      throw new AppError('Payment verification is temporarily rate limited.', { code: 'TOPUP_VERIFICATION_LIMIT', status: 429 });
    }
    verificationsByKey.set(keyId, count + 1);
    verificationCount++;
  }

  async function rpc(method, params) {
    const id = randomUUID();
    try {
      const response = await fetchImpl(url, {
        method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }), signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error('RPC HTTP error');
      const payload = await response.json();
      if (payload?.id !== id || payload.error || !Object.hasOwn(payload, 'result')) throw new Error('RPC response error');
      return payload.result;
    } catch {
      throw new AppError('Solana payment verification is temporarily unavailable.', { code: 'TOPUP_RPC_UNAVAILABLE', status: 503 });
    }
  }

  function verifyNetwork() {
    verifiedChain ??= rpc('getGenesisHash', []).then((genesis) => {
      if (genesis !== chain.genesis) throw new AppError('The Solana payment RPC is connected to the wrong network.', { code: 'TOPUP_NETWORK_MISMATCH', status: 503 });
    }).catch((error) => {
      verifiedChain = undefined;
      throw error;
    });
    return verifiedChain;
  }

  function present(topup) {
    const memo = memoFor(topup.id);
    const reference = referenceFor(topup.id);
    const amountUsdc = amountText(topup.amountMicros);
    const state = topup.paidAt ? 'funded' : Date.parse(topup.expiresAt) > store.now().getTime() ? 'pending' : 'expired';
    const query = new URLSearchParams({ amount: amountUsdc, 'spl-token': topup.mint, reference, label: 'TracePier', memo });
    return { ...topup, amountUsdc, memo, reference, state, ...(state === 'pending' && { paymentUrl: `solana:${topup.recipient}?${query}` }) };
  }

  function ownedTopup(keyId, id) {
    if (!UUID.test(id)) throw new AppError('Provide a valid top-up ID.', { code: 'INVALID_ARGUMENT', status: 400 });
    const topup = store.getTopup(keyId, id);
    if (!topup) throw new AppError('Top-up not found.', { code: 'TOPUP_NOT_FOUND', status: 404 });
    return topup;
  }

  function statusFor(keyId, topup) {
    return {
      topup: present(topup), applied: false, balance: store.getBalance(keyId),
      ...(!topup.signature && { retryAfterSeconds: CHECK_INTERVAL_SECONDS }),
    };
  }

  function getTransaction(signature, encoding) {
    return rpc('getTransaction', [signature, { commitment: 'finalized', encoding, maxSupportedTransactionVersion: 0 }]);
  }

  async function reconcile(keyId, topup) {
    await verifyNetwork();
    const reference = referenceFor(topup.id);
    const entries = await rpc('getSignaturesForAddress', [reference, { commitment: 'finalized', limit: MAX_REFERENCE_CANDIDATES }]);
    if (!Array.isArray(entries)) {
      throw new AppError('Solana payment verification is temporarily unavailable.', { code: 'TOPUP_RPC_UNAVAILABLE', status: 503 });
    }
    for (const entry of entries.slice(0, MAX_REFERENCE_CANDIDATES)) {
      if (entry?.err !== null || !isBase58Bytes(entry.signature, 64)) continue;
      const { signature } = entry;
      try {
        const parsed = await getTransaction(signature, 'jsonParsed');
        const type = verifyProof(parsed, topup, signature);
        const referenceIndex = referenceAccount(parsed, reference);
        if (referenceIndex === -1) continue;
        const raw = await getTransaction(signature, 'json');
        if (raw === null) continue;
        verifyTransferReference(raw, parsed, signature, referenceIndex, type);
      } catch (error) {
        if (['TOPUP_PROOF_MISMATCH', 'TOPUP_NOT_FINALIZED'].includes(error.code)) continue;
        throw error;
      }
      const current = ownedTopup(keyId, topup.id);
      if (current.signature) return statusFor(keyId, current);
      try {
        const result = store.confirmTopup(keyId, topup.id, signature);
        if (result.applied) onCredited(keyId, result);
        return { ...result, topup: present(result.topup) };
      } catch (error) {
        if (error.code !== 'TOPUP_ALREADY_USED') throw error;
        const settled = ownedTopup(keyId, topup.id);
        if (!settled.signature) throw error;
        return statusFor(keyId, settled);
      }
    }
    return statusFor(keyId, ownedTopup(keyId, topup.id));
  }

  return {
    settings: { network, minMicros: TOPUP_MIN_MICROS, maxMicros: TOPUP_MAX_MICROS },
    async create(authorization, body) {
      const { id: keyId } = store.authenticate(authorization);
      const { amountMicros } = body;
      if (Object.keys(body).some((field) => field !== 'amountMicros') || !Number.isSafeInteger(amountMicros) ||
          amountMicros < TOPUP_MIN_MICROS || amountMicros > TOPUP_MAX_MICROS) {
        throw new AppError('Provide an amountMicros between 1000000 and 100000000.', { code: 'INVALID_ARGUMENT', status: 400 });
      }
      await verifyNetwork();
      const expiresAt = new Date(store.now().getTime() + TOPUP_TTL_MS).toISOString();
      return present(store.createTopup({ keyId, network, recipient, mint: chain.mint, amountMicros, expiresAt }));
    },
    list(authorization) {
      return store.listTopups(store.authenticate(authorization).id).map(present);
    },
    async qr(authorization, id) {
      const { id: keyId } = store.authenticate(authorization);
      const topup = present(ownedTopup(keyId, id));
      if (!topup.paymentUrl) {
        throw new AppError('This payment request has ended.', { code: 'TOPUP_CHECKOUT_CLOSED', status: 409 });
      }
      return QRCode.toBuffer(topup.paymentUrl, { type: 'png', width: 320, margin: 4, errorCorrectionLevel: 'M' });
    },
    async check(authorization, id) {
      const { id: keyId } = store.authenticate(authorization);
      const topup = ownedTopup(keyId, id);
      if (topup.signature) return statusFor(keyId, topup);
      const existing = activeChecks.get(id);
      if (existing) {
        const result = await existing;
        return { ...result, applied: false };
      }
      const now = store.now().getTime();
      const checkedAt = lastCheckByTopup.get(id) ?? -Infinity;
      if (activeChecks.size >= MAX_CONCURRENT_CHECKS || now - checkedAt < CHECK_INTERVAL_SECONDS * 1000) {
        return statusFor(keyId, topup);
      }
      limitVerification(keyId);
      lastCheckByTopup.set(id, now);
      const pending = reconcile(keyId, topup);
      activeChecks.set(id, pending);
      try {
        return await pending;
      } finally {
        activeChecks.delete(id);
      }
    },
    async confirm(authorization, id, body) {
      const { id: keyId } = store.authenticate(authorization);
      const { signature } = body;
      if (!UUID.test(id) || Object.keys(body).some((field) => field !== 'signature') || !isBase58Bytes(signature, 64)) {
        throw new AppError('Provide the top-up ID and a valid Solana transaction signature.', { code: 'INVALID_ARGUMENT', status: 400 });
      }
      const topup = ownedTopup(keyId, id);
      if (topup.signature && topup.signature !== signature) {
        throw new AppError('This top-up already has a payment.', { code: 'TOPUP_ALREADY_USED', status: 409 });
      }
      if (!topup.signature) {
        limitVerification(keyId);
        await verifyNetwork();
        const transaction = await getTransaction(signature, 'jsonParsed');
        verifyProof(transaction, topup, signature);
      }
      const result = store.confirmTopup(keyId, id, signature);
      if (result.applied) onCredited(keyId, result);
      return { ...result, topup: present(result.topup) };
    },
  };
}
