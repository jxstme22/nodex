import { validateTokenAddress } from '../validation.mjs';
import {
  KNOWN_PROGRAMS, LAMPORTS_PER_SOL, PROGRAMS, RENT_EXEMPT_SYSTEM_ACCOUNT, RENT_EXEMPT_TOKEN_ACCOUNT, TOKEN_PROGRAMS, WSOL,
  associatedTokenAddress, decodeTokenAccount, isOnCurve, pubkeyBytes,
} from '../solana-programs.mjs';
import { compareValues, ensureKeys, invalid, playbookResult, readFormat, round, signal, FORMAT_SCHEMA } from './contract.mjs';
import { formatSol, fromRaw, readAccounts, readJupiterPrices, readJupiterToken, readMint, skipped, toRaw } from './sources.mjs';

export const TRANSFER_PREFLIGHT_ID = 'pb.solana.transfer_preflight';
const BASE_FEE_LAMPORTS = 5_000;

function recipientSignals(recipient, account, onCurve) {
  const sources = ['solana.rpc.accounts'];
  if (!account) return [signal({ id: 'recipient', core: true, severity: 'unknown', title: 'The recipient account could not be read.', sources })];
  if (!account.exists) {
    return onCurve
      ? [signal({ id: 'recipient', core: true, severity: 'info', title: 'The recipient address has never held SOL. That is normal for a new wallet, but check it character by character.', value: 'new_wallet', sources })]
      : [signal({ id: 'recipient', core: true, severity: 'warning', title: 'The recipient is a program-derived address with no account yet. No private key exists for it, so only its program could ever move funds sent here.', value: 'program_address', sources })];
  }
  if (account.executable) {
    return [signal({ id: 'recipient', core: true, severity: 'critical', title: `The recipient is a program (${KNOWN_PROGRAMS[recipient] ?? 'executable account'}), not a wallet. Funds sent to it are usually lost.`, value: 'program', sources })];
  }
  if (TOKEN_PROGRAMS.has(account.owner)) {
    const tokenAccount = decodeTokenAccount(account.data);
    if (tokenAccount) {
      return [signal({ id: 'recipient', core: true, severity: 'critical', title: `The recipient is a token account, not a wallet. Send to its owner ${tokenAccount.owner} instead.`, value: { kind: 'token_account', owner: tokenAccount.owner, mint: tokenAccount.mint }, sources })];
    }
    return [signal({ id: 'recipient', core: true, severity: 'critical', title: 'The recipient is a token mint, not a wallet. Funds sent here are usually lost.', value: 'mint', sources })];
  }
  if (account.owner !== PROGRAMS.system) {
    return [signal({ id: 'recipient', core: true, severity: 'warning', title: `The recipient is an account owned by ${KNOWN_PROGRAMS[account.owner] ?? account.owner}, not a wallet.`, value: { kind: 'program_account', owner: account.owner }, sources })];
  }
  return onCurve
    ? [signal({ id: 'recipient', core: true, severity: 'ok', title: `The recipient is an active wallet holding ${formatSol(account.lamports)} SOL.`, value: 'wallet', sources })]
    : [signal({ id: 'recipient', core: true, severity: 'warning', title: 'The recipient is a program-derived address. Only its program can move funds sent here.', value: 'program_address', sources })];
}

function controlSignals(mint) {
  const signals = [];
  const sources = ['solana.rpc.mint'];
  if (mint.freezeAuthority) signals.push(signal({ id: 'freeze_authority', severity: 'info', title: 'The issuer can freeze token accounts, including the recipient’s.', value: mint.freezeAuthority, sources }));
  for (const extension of mint.extensions ?? []) {
    if (extension.type === 'nonTransferable') signals.push(signal({ id: 'non_transferable', severity: 'critical', title: 'The token is non-transferable. The transfer will fail.', sources }));
    if (extension.type === 'pausableConfig' && extension.paused) signals.push(signal({ id: 'transfers_paused', severity: 'critical', title: 'The issuer has paused transfers. The transfer will fail.', sources }));
    if (extension.type === 'transferFeeConfig' && extension.feeBps) signals.push(signal({ id: 'transfer_fee', severity: 'warning', title: `The token takes a ${extension.feeBps / 100}% fee on every transfer, so the recipient receives less.`, value: extension.feeBps, sources }));
    if (extension.type === 'transferHook' && extension.programId) signals.push(signal({ id: 'transfer_hook', severity: 'warning', title: 'Every transfer runs a custom program that can block it or need extra accounts.', value: extension.programId, sources }));
    if (extension.type === 'defaultAccountState' && extension.accountState === 'frozen') signals.push(signal({ id: 'default_frozen', severity: 'warning', title: 'New token accounts start frozen, so a new recipient cannot use the tokens until the issuer thaws them.', sources }));
    if (extension.type === 'permanentDelegate' && extension.delegate) signals.push(signal({ id: 'permanent_delegate', severity: 'warning', title: 'A permanent delegate can move or burn the tokens after they arrive.', value: extension.delegate, sources }));
  }
  return signals;
}

export async function assessTransfer({ recipient, tokenAddress, amount, sender }, client) {
  const toolId = TRANSFER_PREFLIGHT_ID;
  const native = tokenAddress === null;
  const priceMint = native ? WSOL : tokenAddress;
  const [mint, prices, jupiterToken] = await Promise.all([
    native ? Promise.resolve(skipped({ id: 'solana.rpc.mint', provider: 'solana' }, 'native_sol')) : readMint(client, tokenAddress, toolId),
    readJupiterPrices(client, [priceMint], toolId),
    native ? Promise.resolve(skipped({ id: 'jupiter-token', provider: 'jupiter' }, 'native_sol')) : readJupiterToken(client, tokenAddress, toolId),
  ]);
  const program = mint.data?.program ?? null;
  const ata = (owner) => (program && TOKEN_PROGRAMS.has(program) ? associatedTokenAddress(owner, tokenAddress, program) : null);
  const recipientAta = native ? null : ata(recipient);
  const senderAta = native || !sender ? null : ata(sender);
  const addresses = [recipient, recipientAta, sender, senderAta].filter((address, index, list) => address && list.indexOf(address) === index);
  const accounts = await readAccounts(client, addresses, { length: 165 }, toolId);
  const byAddress = new Map((accounts.data?.accounts ?? []).map((item) => [item.address, item]));
  const recipientAccount = byAddress.get(recipient) ?? null;
  const onCurve = isOnCurve(pubkeyBytes(recipient));
  const signals = recipientSignals(recipient, recipientAccount, onCurve);

  const price = prices.data?.get(priceMint);
  const valueUsd = amount !== null && price?.priced ? amount * price.usdPrice : null;
  if (native) {
    const lamports = amount === null ? null : Math.round(amount * LAMPORTS_PER_SOL);
    if (recipientAccount && !recipientAccount.exists && lamports !== null && lamports < RENT_EXEMPT_SYSTEM_ACCOUNT) {
      signals.push(signal({ id: 'rent_minimum', severity: 'critical', title: `A new account needs at least ${formatSol(RENT_EXEMPT_SYSTEM_ACCOUNT)} SOL. Sending ${amount} SOL to it will fail.`, value: amount, threshold: { minimumSol: formatSol(RENT_EXEMPT_SYSTEM_ACCOUNT) }, sources: ['solana.rpc.accounts'] }));
    }
    if (sender && lamports !== null) {
      const senderAccount = byAddress.get(sender);
      const needed = lamports + BASE_FEE_LAMPORTS;
      if (senderAccount) {
        const balance = senderAccount.exists ? senderAccount.lamports ?? 0 : 0;
        signals.push(signal({
          id: 'sender_balance', severity: balance < needed ? 'critical' : 'ok',
          title: balance < needed ? `The sender holds ${formatSol(balance)} SOL, less than the ${formatSol(needed)} SOL this transfer and its fee need.` : `The sender holds ${formatSol(balance)} SOL, enough for the transfer and fee.`,
          value: formatSol(balance), sources: ['solana.rpc.accounts'],
        }));
      }
    }
  } else if (mint.data) {
    signals.push(...controlSignals(mint.data));
    const destination = byAddress.get(recipientAta);
    const destinationState = destination?.exists ? decodeTokenAccount(destination.data) : null;
    if (destination && !destination.exists) {
      signals.push(signal({ id: 'recipient_token_account', severity: 'info', title: `The recipient has no account for this token yet. The sender pays about ${formatSol(RENT_EXEMPT_TOKEN_ACCOUNT)} SOL rent to create it.`, value: { address: recipientAta, exists: false }, sources: ['solana.rpc.accounts'] }));
    } else if (destinationState?.state === 'frozen') {
      signals.push(signal({ id: 'recipient_token_account', severity: 'critical', title: 'The recipient’s token account is frozen. The transfer will fail.', value: { address: recipientAta, state: 'frozen' }, sources: ['solana.rpc.accounts'] }));
    } else if (destinationState) {
      signals.push(signal({ id: 'recipient_token_account', severity: 'ok', title: 'The recipient already has an account for this token.', value: { address: recipientAta, exists: true }, sources: ['solana.rpc.accounts'] }));
    }
    if (sender && amount !== null) {
      const source = byAddress.get(senderAta);
      const sourceState = source?.exists ? decodeTokenAccount(source.data) : null;
      const needed = toRaw(amount, mint.data.decimals);
      const balance = sourceState ? fromRaw(sourceState.amountRaw, mint.data.decimals) : 0;
      if (source) {
        const short = !sourceState || (needed && BigInt(sourceState.amountRaw) < BigInt(needed));
        signals.push(signal({
          id: 'sender_balance', severity: short ? 'critical' : sourceState.state === 'frozen' ? 'critical' : 'ok',
          title: !sourceState ? 'The sender has no account for this token at its associated address.'
            : short ? `The sender holds ${balance}, less than the ${amount} to send.`
              : sourceState.state === 'frozen' ? 'The sender’s token account is frozen.' : `The sender holds ${balance}, enough to send ${amount}.`,
          value: balance, sources: ['solana.rpc.accounts'],
        }));
      }
      const senderSol = byAddress.get(sender);
      const solNeeded = BASE_FEE_LAMPORTS + (destination && !destination.exists ? RENT_EXEMPT_TOKEN_ACCOUNT : 0);
      if (senderSol && (senderSol.exists ? senderSol.lamports ?? 0 : 0) < solNeeded) {
        signals.push(signal({ id: 'sender_fee_balance', severity: 'critical', title: `The sender needs ${formatSol(solNeeded)} SOL for the fee${solNeeded > BASE_FEE_LAMPORTS ? ' and the recipient’s new token account' : ''} and holds less.`, value: formatSol(senderSol.lamports ?? 0), sources: ['solana.rpc.accounts'] }));
      }
    }
    if (jupiterToken.data?.audit.isSus) signals.push(signal({ id: 'jupiter_suspicious', severity: 'warning', title: 'Jupiter flags this token as suspicious. Sending it may pass on a scam token.', value: true, sources: ['jupiter-token'] }));
  }
  if (valueUsd !== null) {
    signals.push(signal({ id: 'value', severity: 'info', title: `The transfer is worth about ${round(valueUsd)} USD at Jupiter’s price.`, value: round(valueUsd), sources: ['jupiter-price'] }));
  }

  const checks = native ? [] : [compareValues('decimals', { solana: mint.data?.decimals ?? null, jupiter: price?.priced ? price.decimals : null }, { subject: tokenAddress })];
  if (!native && jupiterToken.data && mint.data) {
    checks.push(compareValues('freezeAuthority', { solana: mint.data.freezeAuthority === null ? 'revoked' : 'active', jupiter: jupiterToken.data.audit.freezeAuthorityDisabled === null ? null : jupiterToken.data.audit.freezeAuthorityDisabled ? 'revoked' : 'active' }, { subject: tokenAddress }));
  }
  if (native) checks.push(compareValues('recipientIsWallet', { addressFormat: onCurve, account: recipientAccount ? (!recipientAccount.exists || recipientAccount.owner === PROGRAMS.system) : null }, { note: 'Whether the address can have a private key, versus who owns the account on-chain.' }));

  const coverage = [accounts, mint, prices, jupiterToken].map(({ coverage: item }) => item).filter(({ reason }) => reason !== 'native_sol');
  const status = !accounts.data ? 'failed' : coverage.every(({ status: state }) => state === 'success') ? 'complete' : 'partial';
  const destination = recipientAta ? byAddress.get(recipientAta) : null;
  return {
    status,
    subject: { network: 'solana', recipient, asset: native ? 'SOL' : tokenAddress, ...(amount !== null && { amount }), ...(sender && { sender }) },
    summary: {
      recipient: {
        address: recipient, canHavePrivateKey: onCurve, exists: recipientAccount?.exists ?? null,
        owner: recipientAccount?.owner ?? null, ownerLabel: recipientAccount?.owner ? KNOWN_PROGRAMS[recipientAccount.owner] ?? null : null,
        solBalance: recipientAccount?.exists ? formatSol(recipientAccount.lamports) : recipientAccount ? 0 : null,
      },
      token: native ? null : {
        mint: tokenAddress, program, decimals: mint.data?.decimals ?? null, symbol: jupiterToken.data?.symbol ?? null,
        recipientTokenAccount: recipientAta, recipientTokenAccountExists: destination ? destination.exists : null,
        extensions: (mint.data?.extensions ?? []).map(({ type }) => type),
      },
      valueUsd: valueUsd === null ? null : round(valueUsd),
    },
    signals,
    checks,
    coverage,
    caveats: [
      'This checks the destination and the token, not who controls the recipient. Confirm the address with the recipient through another channel.',
      'Balances are read at confirmed commitment and can change before you send.',
    ],
    details: { accounts: (accounts.data?.accounts ?? []).map(({ data, ...rest }) => rest), mint: mint.data, jupiterToken: jupiterToken.data },
  };
}

export const TRANSFER_PREFLIGHT = {
  id: TRANSFER_PREFLIGHT_ID,
  kind: 'playbook',
  playbookVersion: 1,
  name: 'Transfer Preflight',
  description: 'Check a Solana transfer before you sign it: is the recipient a real wallet or a program, mint, or token account where funds get stuck; does a new account meet the rent minimum; does the recipient need a token account; can the token be frozen, paused, or charged a transfer fee; and does the sender hold enough.',
  tags: ['playbook', 'solana', 'transfer', 'send', 'payment', 'recipient', 'address check', 'preflight', 'before you sign', 'token account', 'rent', 'is this address safe'],
  provider: 'cryptonode',
  sourceProviders: ['solana', 'jupiter'],
  requiredSourceProviders: ['solana'],
  sourceSelection: true,
  maxProviderCalls: 4,
  endpoint: 'POST /v1/runs',
  required: ['recipient'],
  input: {
    recipient: 'string (address you plan to send to)',
    tokenAddress: 'string (mint to send; omit to send SOL)',
    amount: 'number in token units (optional)',
    sender: 'string (your wallet, optional, to check balances)',
    format: 'compact (default) or full',
  },
  examples: [{ recipient: 'CRnkKQTxctQ7LHVN3yssdgJyEksBJeBrDdwZAxBtsJoZ', tokenAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', amount: 250 }],
  inputSchema: {
    type: 'object',
    properties: {
      recipient: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' },
      tokenAddress: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' },
      amount: { type: 'number', exclusiveMinimum: 0, maximum: 1e15 },
      sender: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' },
      format: FORMAT_SCHEMA,
    },
    required: ['recipient'], additionalProperties: false,
  },
  composes: ['solana.rpc.accounts', 'solana.rpc.mint', 'jup.price', 'jupiter.tokens.v2'],
  providerRequirements: () => ({ mode: 'all', providers: ['solana'] }),
  prepare(input) {
    ensureKeys(input, ['recipient', 'tokenAddress', 'amount', 'sender', 'format']);
    const recipient = validateTokenAddress(input.recipient, 'solana');
    if (!pubkeyBytes(recipient)) throw invalid('recipient must be a 32-byte Solana address.');
    const tokenAddress = input.tokenAddress === undefined ? null : validateTokenAddress(input.tokenAddress, 'solana');
    const sender = input.sender === undefined ? null : validateTokenAddress(input.sender, 'solana');
    if (sender && sender === recipient) throw invalid('sender and recipient are the same address.');
    const amount = input.amount ?? null;
    if (amount !== null && (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 || amount > 1e15)) throw invalid('amount must be a positive number.');
    const format = readFormat(input.format);
    return async (client) => playbookResult(TRANSFER_PREFLIGHT, { ...(await assessTransfer({ recipient, tokenAddress, amount, sender }, client)), format });
  },
};
