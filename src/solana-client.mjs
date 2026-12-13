import { randomUUID } from 'node:crypto';
import { ProviderLane } from './provider-lane.mjs';
import { AppError } from './errors.mjs';
import { validateTokenAddress } from './validation.mjs';

const TOKEN_PARSERS = new Map([
  ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'spl-token'],
  ['TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', 'spl-token-2022'],
]);
const MAX_U64 = (1n << 64n) - 1n;
const PUBKEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const SOLANA_SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const CONFIRMATION_LEVELS = new Set(['processed', 'confirmed', 'finalized']);

function isAuthority(value) {
  return value === null || (typeof value === 'string' && PUBKEY.test(value));
}

function validRawAmount(value) {
  return typeof value === 'string' && /^(?:0|[1-9]\d{0,19})$/.test(value) && BigInt(value) <= MAX_U64;
}

function providerError(message, code, details, status = 502) {
  return new AppError(message, { code, status, details });
}

function decodeMint(result, address, provenance) {
  const invalidResponse = () => providerError('Solana RPC returned an incomplete or invalid account response.', 'SOLANA_RPC_INVALID_RESPONSE', provenance);
  const slot = result?.context?.slot;
  const account = result?.value;
  if (!Number.isSafeInteger(slot) || slot < 0 || typeof account !== 'object') throw invalidResponse();
  if (account === null) throw providerError('The Solana mint account was not found.', 'SOLANA_ACCOUNT_NOT_FOUND', provenance, 404);

  const program = account.owner;
  const parser = TOKEN_PARSERS.get(program);
  if (!parser || account.executable === true) {
    throw providerError('The account is not an SPL Token or Token-2022 mint.', 'SOLANA_ACCOUNT_NOT_MINT', provenance, 422);
  }
  const { program: parsedProgram, parsed } = account.data ?? {};
  if (parsedProgram !== parser || !parsed || typeof parsed.type !== 'string') throw invalidResponse();
  if (parsed.type !== 'mint') {
    throw providerError('The account is not an SPL Token or Token-2022 mint.', 'SOLANA_ACCOUNT_NOT_MINT', provenance, 422);
  }

  const { supply, decimals, mintAuthority, freezeAuthority } = parsed.info ?? {};
  if (!validRawAmount(supply) || !validDecimals(decimals)
    || !isAuthority(mintAuthority) || !isAuthority(freezeAuthority)) throw invalidResponse();

  return { address, supplyRaw: supply, decimals, mintAuthority, freezeAuthority, program, slot, extensions: decodeExtensions(parsed.info.extensions) };
}

const MAX_EXTENSIONS = 32;

function pubkeyOrNull(value) {
  return typeof value === 'string' && PUBKEY.test(value) ? value : null;
}

function basisPoints(fee) {
  const bps = fee?.transferFeeBasisPoints;
  return Number.isInteger(bps) && bps >= 0 && bps <= 10_000 ? bps : null;
}

// Token-2022 extensions decoded by jsonParsed RPC. Only fields that change holder risk are kept.
function decodeExtensions(extensions) {
  if (!Array.isArray(extensions)) return [];
  return extensions.slice(0, MAX_EXTENSIONS).flatMap((entry) => {
    const type = typeof entry?.extension === 'string' ? entry.extension.slice(0, 64) : null;
    if (!type) return [];
    const state = entry.state && typeof entry.state === 'object' ? entry.state : {};
    switch (type) {
      case 'transferFeeConfig':
        return [{ type, feeBps: basisPoints(state.newerTransferFee), previousFeeBps: basisPoints(state.olderTransferFee), authority: pubkeyOrNull(state.transferFeeConfigAuthority) }];
      case 'transferHook':
        return [{ type, programId: pubkeyOrNull(state.programId), authority: pubkeyOrNull(state.authority) }];
      case 'permanentDelegate':
        return [{ type, delegate: pubkeyOrNull(state.delegate) }];
      case 'defaultAccountState':
        return [{ type, accountState: typeof state.accountState === 'string' ? state.accountState.slice(0, 32) : null }];
      case 'mintCloseAuthority':
        return [{ type, closeAuthority: pubkeyOrNull(state.closeAuthority) }];
      case 'pausableConfig':
        return [{ type, paused: state.paused === true, authority: pubkeyOrNull(state.authority) }];
      default:
        return [{ type }];
    }
  });
}

function validDecimals(decimals) {
  return Number.isInteger(decimals) && decimals >= 0 && decimals <= 255;
}

function decodeLargestAccounts(result, address, provenance) {
  const invalidResponse = () => providerError('Solana RPC returned an incomplete or invalid largest accounts response.', 'SOLANA_RPC_INVALID_RESPONSE', provenance);
  const slot = result?.context?.slot;
  const rows = result?.value;
  if (!Number.isSafeInteger(slot) || slot < 0 || !Array.isArray(rows) || rows.length > 20) throw invalidResponse();

  const seen = new Set();
  const accounts = rows.map((row) => {
    const { address: accountAddress, amount, decimals } = row ?? {};
    if (typeof accountAddress !== 'string' || !PUBKEY.test(accountAddress) || seen.has(accountAddress)
      || !validRawAmount(amount) || !validDecimals(decimals)) throw invalidResponse();
    seen.add(accountAddress);
    return { address: accountAddress, amountRaw: amount, decimals };
  });
  accounts.sort((left, right) => {
    const difference = BigInt(right.amountRaw) - BigInt(left.amountRaw);
    return difference > 0n ? 1 : difference < 0n ? -1 : 0;
  });
  return { address, slot, accounts };
}

function decodeSignatureStatuses(result, signatures, provenance) {
  const invalidResponse = () => providerError('Solana RPC returned an invalid signature status response.', 'SOLANA_RPC_INVALID_RESPONSE', provenance);
  const contextSlot = result?.context?.slot;
  const rows = result?.value;
  if (!Number.isSafeInteger(contextSlot) || contextSlot < 0 || !Array.isArray(rows) || rows.length !== signatures.length) {
    throw invalidResponse();
  }

  const statuses = rows.map((row, index) => {
    const signature = signatures[index];
    if (row === null) return { signature, slot: null, confirmationStatus: 'unknown', outcome: 'unknown' };
    const { slot, confirmationStatus, err } = row ?? {};
    if (!Number.isSafeInteger(slot) || slot < 0 || slot > contextSlot
        || (confirmationStatus != null && !CONFIRMATION_LEVELS.has(confirmationStatus))
        || (err !== null && (!err || !['string', 'object'].includes(typeof err)))) {
      throw invalidResponse();
    }
    return { signature, slot, confirmationStatus: confirmationStatus ?? 'unknown', outcome: err === null ? 'succeeded' : 'failed' };
  });
  return { contextSlot, statuses };
}

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export const UPGRADEABLE_LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';
export const NON_UPGRADEABLE_LOADERS = new Set(['BPFLoader2111111111111111111111111111111111', 'BPFLoader1111111111111111111111111111111111']);
const MAX_ACCOUNT_SLICE = 64;

export function encodeBase58(bytes) {
  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);
  let text = '';
  while (value > 0n) {
    text = BASE58_ALPHABET[Number(value % 58n)] + text;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    text = `1${text}`;
  }
  return text;
}

// UpgradeableLoaderState::Program = u32 tag 2, then the 32-byte ProgramData address.
export function decodeUpgradeableProgram(data) {
  if (!(data instanceof Uint8Array) || data.length < 36) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (view.getUint32(0, true) !== 2) return null;
  return { programData: encodeBase58(data.subarray(4, 36)) };
}

// UpgradeableLoaderState::ProgramData = u32 tag 3, u64 deploy slot, Option<Pubkey> upgrade authority.
export function decodeProgramData(data) {
  if (!(data instanceof Uint8Array) || data.length < 13) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (view.getUint32(0, true) !== 3) return null;
  const slot = view.getBigUint64(4, true);
  const hasAuthority = data[12];
  if (slot > BigInt(Number.MAX_SAFE_INTEGER) || ![0, 1].includes(hasAuthority) || (hasAuthority && data.length < 45)) return null;
  return { lastDeploySlot: Number(slot), upgradeAuthority: hasAuthority ? encodeBase58(data.subarray(13, 45)) : null };
}

const MAX_MULTIPLE_ACCOUNTS = 100;
const MAX_MULTIPLE_SLICE = 10_240;
const MAX_SIMULATION_ACCOUNTS = 32;
const MAX_TOKEN_ACCOUNTS = 1_000;
const MAX_LOG_LINES = 60;
const MAX_LOG_CHARS = 300;

function decodeTokenAccounts(result, programId, provenance) {
  const invalidResponse = () => providerError('Solana RPC returned an invalid token accounts response.', 'SOLANA_RPC_INVALID_RESPONSE', provenance);
  const slot = result?.context?.slot;
  const rows = result?.value;
  if (!Number.isSafeInteger(slot) || slot < 0 || !Array.isArray(rows)) throw invalidResponse();
  const accounts = rows.slice(0, MAX_TOKEN_ACCOUNTS).map((row) => {
    const info = row?.account?.data?.parsed?.info;
    const amount = info?.tokenAmount;
    if (!PUBKEY.test(row?.pubkey ?? '') || !info || !PUBKEY.test(info.mint ?? '') || !PUBKEY.test(info.owner ?? '')
      || !validRawAmount(amount?.amount) || !validDecimals(amount?.decimals)) throw invalidResponse();
    const delegated = info.delegatedAmount?.amount;
    return {
      address: row.pubkey, mint: info.mint, owner: info.owner, program: programId,
      amountRaw: amount.amount, decimals: amount.decimals,
      state: ['initialized', 'frozen'].includes(info.state) ? info.state : 'unknown',
      delegate: pubkeyOrNull(info.delegate),
      delegatedAmountRaw: validRawAmount(delegated) ? delegated : '0',
      closeAuthority: pubkeyOrNull(info.closeAuthority),
      isNative: info.isNative === true,
      lamports: Number.isSafeInteger(row.account.lamports) ? row.account.lamports : null,
    };
  });
  return { slot, programId, accounts, truncated: rows.length > MAX_TOKEN_ACCOUNTS };
}

function decodeSimulation(result, addresses, provenance) {
  const invalidResponse = () => providerError('Solana RPC returned an invalid simulation response.', 'SOLANA_RPC_INVALID_RESPONSE', provenance);
  const slot = result?.context?.slot;
  const value = result?.value;
  if (!Number.isSafeInteger(slot) || slot < 0 || !value || typeof value !== 'object') throw invalidResponse();
  const logs = Array.isArray(value.logs) ? value.logs.filter((line) => typeof line === 'string') : [];
  const posted = Array.isArray(value.accounts) ? value.accounts : [];
  if (addresses.length && posted.length !== addresses.length && value.err === null) throw invalidResponse();
  return {
    slot,
    err: value.err ?? null,
    logs: logs.slice(0, MAX_LOG_LINES).map((line) => line.slice(0, MAX_LOG_CHARS)),
    logsTruncated: logs.length > MAX_LOG_LINES,
    unitsConsumed: Number.isSafeInteger(value.unitsConsumed) ? value.unitsConsumed : null,
    accounts: addresses.map((address, index) => {
      const account = posted[index];
      if (!account) return { address, exists: false, owner: null, lamports: null, data: null };
      const [encoded, encoding] = Array.isArray(account.data) ? account.data : [];
      return {
        address, exists: true, owner: PUBKEY.test(account.owner ?? '') ? account.owner : null,
        lamports: Number.isSafeInteger(account.lamports) ? account.lamports : null,
        data: encoding === 'base64' && typeof encoded === 'string' ? new Uint8Array(Buffer.from(encoded, 'base64')) : null,
      };
    }),
  };
}

function decodeAccountMeta(result, address, length, provenance) {
  const slot = result?.context?.slot;
  const account = result?.value;
  if (!Number.isSafeInteger(slot) || slot < 0 || typeof account !== 'object') {
    throw providerError('Solana RPC returned an incomplete or invalid account response.', 'SOLANA_RPC_INVALID_RESPONSE', provenance);
  }
  if (account === null) return { address, exists: false, slot, owner: null, executable: null, lamports: null, data: null };
  const [encoded, encoding] = Array.isArray(account.data) ? account.data : [];
  const bytes = encoding === 'base64' && typeof encoded === 'string' ? Buffer.from(encoded, 'base64') : null;
  if (!PUBKEY.test(account.owner ?? '') || typeof account.executable !== 'boolean' || !bytes || bytes.length > length) {
    throw providerError('Solana RPC returned an incomplete or invalid account response.', 'SOLANA_RPC_INVALID_RESPONSE', provenance);
  }
  return {
    address, exists: true, slot, owner: account.owner, executable: account.executable,
    lamports: Number.isSafeInteger(account.lamports) ? account.lamports : null,
    data: new Uint8Array(bytes),
  };
}

class RpcLane extends ProviderLane {
  constructor(url) {
    const helius = url.origin === 'https://mainnet.helius-rpc.com';
    const publicRpc = url.origin === 'https://api.mainnet-beta.solana.com';
    super({ spacing: helius ? 130 : publicRpc ? 350 : 0, name: 'Solana RPC', code: 'SOLANA_RPC_RATE_LIMITED' });
    this.url = url;
    this.helius = helius;
  }
}

export class SolanaClient {
  #primary;
  #backup;
  #meter = (invoke) => invoke();

  constructor({ rpcUrl, fetchImpl = fetch, timeoutMs = 15_000, publicFallback = false } = {}) {
    if (rpcUrl) {
      let url;
      try {
        url = new URL(rpcUrl);
      } catch {
        throw new AppError('SOLANA_RPC_URL must be a valid HTTPS URL.', { code: 'SOLANA_RPC_INVALID_CONFIG', status: 503 });
      }
      if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
        throw new AppError('SOLANA_RPC_URL must use HTTPS without userinfo or a fragment.', { code: 'SOLANA_RPC_INVALID_CONFIG', status: 503 });
      }
      this.#primary = new RpcLane(url);
      if (publicFallback) {
        if (!this.#primary.helius) throw new AppError('Public fallback requires Helius mainnet.', { code: 'SOLANA_RPC_INVALID_CONFIG', status: 503 });
        this.#backup = new RpcLane(new URL('https://api.mainnet-beta.solana.com/'));
      }
    }
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  // Bind each attempt to this run while sharing endpoint backpressure across runs.
  withMeter(meter) {
    const scoped = new SolanaClient({ fetchImpl: this.fetchImpl, timeoutMs: this.timeoutMs });
    scoped.#primary = this.#primary;
    scoped.#backup = this.#backup;
    scoped.#meter = meter;
    return scoped;
  }

  async getMint(tokenAddress) {
    const address = validateTokenAddress(tokenAddress);
    return this.#request({
      method: 'getAccountInfo', params: [address, { encoding: 'jsonParsed', commitment: 'finalized' }],
      sourceUrl: `https://explorer.solana.com/address/${address}`, subject: 'the mint account',
      decode: (result, meta) => decodeMint(result, address, meta),
    });
  }

  async getLargestAccounts(tokenAddress) {
    const address = validateTokenAddress(tokenAddress);
    return this.#request({
      method: 'getTokenLargestAccounts', params: [address, { commitment: 'finalized' }],
      sourceUrl: `https://explorer.solana.com/address/${address}`, subject: 'the largest token accounts',
      decode: (result, meta) => decodeLargestAccounts(result, address, meta),
    });
  }

  // Owner, executable flag, and the first `length` bytes (0–64) of any account.
  async getAccountMeta(accountAddress, { length = 0 } = {}) {
    const address = validateTokenAddress(accountAddress);
    if (!Number.isInteger(length) || length < 0 || length > MAX_ACCOUNT_SLICE) {
      throw new AppError(`length must be 0–${MAX_ACCOUNT_SLICE}.`, { code: 'INVALID_ARGUMENT', status: 400 });
    }
    return this.#request({
      method: 'getAccountInfo', params: [address, { encoding: 'base64', commitment: 'finalized', dataSlice: { offset: 0, length } }],
      sourceUrl: `https://explorer.solana.com/address/${address}`, subject: 'the account',
      decode: (result, meta) => decodeAccountMeta(result, address, length, meta),
    });
  }

  async getSlot() {
    return this.#request({
      method: 'getSlot', params: [{ commitment: 'confirmed' }],
      sourceUrl: 'https://solana.com/docs/rpc/http/getslot', subject: 'the current slot',
      decode: (result, meta) => {
        if (!Number.isSafeInteger(result) || result < 0) throw providerError('Solana RPC returned an invalid slot.', 'SOLANA_RPC_INVALID_RESPONSE', meta);
        return { slot: result, commitment: 'confirmed' };
      },
    });
  }

  // Several accounts in one call: owner, lamports, and a byte slice of each (base64, confirmed).
  async getAccounts(addresses, { offset = 0, length = 0 } = {}) {
    if (!Array.isArray(addresses) || addresses.length < 1 || addresses.length > MAX_MULTIPLE_ACCOUNTS
      || new Set(addresses).size !== addresses.length) {
      throw new AppError(`Provide 1–${MAX_MULTIPLE_ACCOUNTS} different account addresses.`, { code: 'INVALID_ARGUMENT', status: 400 });
    }
    const requested = addresses.map((address) => validateTokenAddress(address));
    if (!Number.isInteger(offset) || offset < 0 || offset > 16_384 || !Number.isInteger(length) || length < 0 || length > MAX_MULTIPLE_SLICE) {
      throw new AppError(`length must be 0–${MAX_MULTIPLE_SLICE}.`, { code: 'INVALID_ARGUMENT', status: 400 });
    }
    return this.#request({
      method: 'getMultipleAccounts', params: [requested, { encoding: 'base64', commitment: 'confirmed', dataSlice: { offset, length } }],
      sourceUrl: 'https://solana.com/docs/rpc/http/getmultipleaccounts', subject: 'the accounts',
      decode: (result, meta) => {
        const slot = result?.context?.slot;
        if (!Number.isSafeInteger(slot) || slot < 0 || !Array.isArray(result?.value) || result.value.length !== requested.length) {
          throw providerError('Solana RPC returned an invalid accounts response.', 'SOLANA_RPC_INVALID_RESPONSE', meta);
        }
        return { slot, accounts: result.value.map((account, index) => decodeAccountMeta({ context: { slot }, value: account }, requested[index], length, meta)) };
      },
    });
  }

  // Token accounts owned by a wallet under one token program (jsonParsed, confirmed).
  async getTokenAccountsByOwner(ownerAddress, programId) {
    const owner = validateTokenAddress(ownerAddress);
    if (!TOKEN_PARSERS.has(programId)) throw new AppError('programId must be a token program.', { code: 'INVALID_ARGUMENT', status: 400 });
    return this.#request({
      method: 'getTokenAccountsByOwner', params: [owner, { programId }, { encoding: 'jsonParsed', commitment: 'confirmed' }],
      sourceUrl: `https://explorer.solana.com/address/${owner}/tokens`, subject: 'the token accounts',
      decode: (result, meta) => decodeTokenAccounts(result, programId, meta),
    });
  }

  async getEpochInfo() {
    return this.#request({
      method: 'getEpochInfo', params: [{ commitment: 'confirmed' }],
      sourceUrl: 'https://solana.com/docs/rpc/http/getepochinfo', subject: 'the epoch',
      decode: (result, meta) => {
        const { epoch, slotIndex, slotsInEpoch, absoluteSlot } = result ?? {};
        if (![epoch, slotIndex, slotsInEpoch, absoluteSlot].every((value) => Number.isSafeInteger(value) && value >= 0)) {
          throw providerError('Solana RPC returned an invalid epoch.', 'SOLANA_RPC_INVALID_RESPONSE', meta);
        }
        return { epoch, slotIndex, slotsInEpoch, slot: absoluteSlot };
      },
    });
  }

  // Simulates a serialized transaction without signatures. Returns the error, logs, units, and post-state
  // of the requested accounts. Never submits anything.
  async simulateTransaction(transactionBase64, { accounts = [] } = {}) {
    if (typeof transactionBase64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(transactionBase64) || transactionBase64.length > 2_000) {
      throw new AppError('transaction must be base64 text.', { code: 'INVALID_ARGUMENT', status: 400 });
    }
    if (!Array.isArray(accounts) || accounts.length > MAX_SIMULATION_ACCOUNTS) {
      throw new AppError(`Request at most ${MAX_SIMULATION_ACCOUNTS} accounts.`, { code: 'INVALID_ARGUMENT', status: 400 });
    }
    const addresses = accounts.map((address) => validateTokenAddress(address));
    return this.#request({
      method: 'simulateTransaction',
      params: [transactionBase64, {
        encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed',
        ...(addresses.length && { accounts: { encoding: 'base64', addresses } }),
      }],
      sourceUrl: 'https://solana.com/docs/rpc/http/simulatetransaction', subject: 'the simulation',
      decode: (result, meta) => decodeSimulation(result, addresses, meta),
    });
  }

  // Short, caller-bounded windows. A reference to an account alone is not a swap.
  async getSignaturesForAddress(account, { limit = 12, before } = {}) {
    const address = validateTokenAddress(account, 'solana');
    if (!Number.isInteger(limit) || limit < 1 || limit > 50
      || (before !== undefined && (typeof before !== 'string' || !SOLANA_SIGNATURE.test(before)))) {
      throw new AppError('Use a limit of 1–50 and a valid optional signature cursor.', { code: 'INVALID_ARGUMENT', status: 400 });
    }
    return this.#request({
      method: 'getSignaturesForAddress', params: [address, { limit, ...(before && { before }), commitment: 'finalized' }],
      sourceUrl: 'https://solana.com/docs/rpc/http/getsignaturesforaddress', subject: 'the account history',
      decode(rows, meta) {
        if (!Array.isArray(rows) || rows.length > limit ||
            rows.some((row, i) => typeof row?.signature !== 'string' || !SOLANA_SIGNATURE.test(row.signature)
              || !Number.isSafeInteger(row.slot) || row.slot < 0 || !Object.hasOwn(row, 'err')
              || (row.confirmationStatus != null && row.confirmationStatus !== 'finalized')
              || (row.blockTime != null && !Number.isSafeInteger(row.blockTime))
              || (i > 0 && rows[i-1].slot < row.slot))
            || new Set(rows.map(row => row.signature)).size !== rows.length) {
          throw providerError('Solana RPC returned inconsistent account history.', 'SOLANA_RPC_INVALID_RESPONSE', meta);
        }
        return rows;
      },
    });
  }

  async getTransaction(signature) {
    if (typeof signature !== 'string' || !SOLANA_SIGNATURE.test(signature)) {
      throw new AppError('Provide a Solana transaction signature.', { code: 'INVALID_ARGUMENT', status: 400 });
    }
    return this.#request({
      method: 'getTransaction', params: [signature, { encoding: 'json', commitment: 'finalized', maxSupportedTransactionVersion: 1 }],
      sourceUrl: 'https://solana.com/docs/rpc/http/gettransaction', subject: 'the finalized transaction',
      decode(tx, meta) {
        if (tx === null) throw providerError('Transaction history unavailable.', 'SOLANA_TRANSACTION_UNAVAILABLE', meta, 404);
        const message = tx?.transaction?.message;
        const info = tx?.meta;
        if (!Array.isArray(tx?.transaction?.signatures) || tx.transaction.signatures[0] !== signature
          || !Number.isSafeInteger(tx.slot) || tx.slot < 0 || (tx.blockTime != null && !Number.isSafeInteger(tx.blockTime))
          || !Array.isArray(message?.accountKeys) || !message.accountKeys.length || !Array.isArray(message.instructions)
          || !info || !Object.hasOwn(info, 'err') || !Number.isSafeInteger(info.fee) || info.fee < 0
          || !Array.isArray(info.preBalances) || !Array.isArray(info.postBalances)
          || info.preBalances.length !== info.postBalances.length || info.preBalances.length < message.accountKeys.length
          || ['preTokenBalances','postTokenBalances','innerInstructions','logMessages'].some(k=>info[k] != null && !Array.isArray(info[k]))) {
          throw providerError('Solana RPC returned an invalid transaction.', 'SOLANA_RPC_INVALID_RESPONSE', meta);
        }
        return tx;
      },
    });
  }

  async getSignatureStatuses(signatures) {
    if (!Array.isArray(signatures) || signatures.length < 1 || signatures.length > 256
        || [...signatures].some((signature) => typeof signature !== 'string' || !SOLANA_SIGNATURE.test(signature))) {
      throw new AppError('Provide 1–256 Solana transaction signatures.', { code: 'INVALID_ARGUMENT', status: 400 });
    }
    const requested = [...signatures];
    return this.#request({
      method: 'getSignatureStatuses', params: [requested, { searchTransactionHistory: true }],
      sourceUrl: 'https://solana.com/developers/docs/rpc/http/getsignaturestatuses', subject: 'the transaction signature statuses',
      decode: (result, meta) => decodeSignatureStatuses(result, requested, meta),
    });
  }

  async #request(request) {
    if (!this.#primary) {
      throw new AppError('Solana RPC is not configured.', { code: 'SOLANA_RPC_NOT_CONFIGURED', status: 503 });
    }

    // Never send a caller's serialized transaction to another operator.
    const read = request.method !== 'simulateTransaction';
    const backup = read ? this.#backup : undefined;
    const deadline = performance.now() + this.timeoutMs;
    const first = backup && this.#primary.cooling && !backup.cooling ? backup : this.#primary;
    const attempt = (lane, timeoutCap = this.timeoutMs) => lane.dispatch(deadline, remaining =>
      this.#meter(() => this.#fetch(lane, request, Math.min(remaining, timeoutCap))));
    try {
      return await attempt(first, backup && first === this.#primary ? 8000 : this.timeoutMs);
    } catch (error) {
      // Failed fetches count too. A second reservation may reject without making a request.
      if (!read || performance.now() >= deadline) throw error;
      const alternate = first === this.#primary ? backup : this.#primary;
      // A concurrent 429 may have cooled the primary while this read was still queued.
      const canSwitch = alternate && !alternate.cooling;
      if (!error.transientRpc && !(canSwitch && error.code === 'SOLANA_RPC_RATE_LIMITED')) throw error;
      const retry = canSwitch ? alternate : first;
      try {
        return await attempt(retry);
      } catch (second) {
        if (second.code === 'RUN_CALL_LIMIT_EXCEEDED') throw error;
        throw second;
      }
    }
  }

  async #fetch(lane, { method, params, sourceUrl, subject, decode }, timeout) {
    const requestId = randomUUID();
    const startedAt = Date.now();
    let response;
    let payload;
    const provenance = () => ({
      provider: 'solana',
      requestId,
      fetchedAt: new Date().toISOString(),
      latencyMs: Date.now() - startedAt,
      sourceUrl,
      upstreamStatus: response?.status,
    });

    const transient = error => {
      if (lane.spacing) {
        lane.cool(response?.headers?.get?.('retry-after'));
        Object.defineProperty(error, 'transientRpc', { value: true });
      }
      return error;
    };
    try {
      response = await this.fetchImpl(lane.url.href, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: requestId,
          method,
          params,
        }),
        signal: AbortSignal.timeout(timeout),
        redirect: 'error',
      });
      if (response.ok) payload = JSON.parse(await response.text());
      else void response.body?.cancel().catch(() => {});
    } catch (error) {
      if (response?.ok && error instanceof SyntaxError) {
        throw providerError('Solana RPC returned invalid JSON.', 'SOLANA_RPC_INVALID_RESPONSE', provenance());
      }
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw transient(providerError('Solana RPC request timed out.', 'SOLANA_RPC_TIMEOUT', provenance()));
      }
      throw transient(providerError('Could not connect to Solana RPC.', 'SOLANA_RPC_NETWORK_ERROR', provenance()));
    }

    const meta = provenance();
    if (response.status === 429) {
      throw transient(providerError('Solana RPC rate limit reached.', 'SOLANA_RPC_RATE_LIMITED', meta, 429));
    }
    if (!response.ok) {
      const error = providerError('Solana RPC returned HTTP ' + response.status + '.', 'SOLANA_RPC_REQUEST_FAILED', meta);
      throw [408, 500, 502, 503, 504].includes(response.status) ? transient(error) : error;
    }

    if (payload?.jsonrpc !== '2.0' || payload.id !== requestId) {
      throw providerError('Solana RPC returned an invalid JSON-RPC response.', 'SOLANA_RPC_INVALID_RESPONSE', meta);
    }
    if (payload.error) {
      if (payload.error.code === 429 || payload.error.code === -32429) {
        throw transient(providerError('Solana RPC rate limit reached.', 'SOLANA_RPC_RATE_LIMITED', meta, 429));
      }
      if (payload.error.code === -32005) {
        throw transient(providerError('Solana RPC node is behind.', 'SOLANA_RPC_REQUEST_FAILED', meta));
      }
      throw providerError(`Solana RPC could not retrieve ${subject}.`, 'SOLANA_RPC_REQUEST_FAILED', meta);
    }

    return { data: decode(payload.result, meta), meta };
  }
}
