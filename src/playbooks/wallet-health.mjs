import { validateTokenAddress } from '../validation.mjs';
import { KNOWN_PROGRAMS, LAMPORTS_PER_SOL, PROGRAMS, WSOL } from '../solana-programs.mjs';
import { compareValues, ensureKeys, playbookResult, readFormat, round, signal, FORMAT_SCHEMA } from './contract.mjs';
import { formatSol, fromRaw, readAccounts, readJupiterPrices, readTokenAccounts } from './sources.mjs';

export const WALLET_HEALTH_ID = 'pb.solana.wallet_health';
const MAX_PRICED = 49;

export const WALLET_HEALTH_THRESHOLDS = Object.freeze({
  solBalanceSol: { warning: 0.01 },
  emptyAccounts: { info: 1 },
  delegatedValueUsd: { critical: 1_000 },
});

function tokenUnits(account) {
  return fromRaw(account.amountRaw, account.decimals) ?? 0;
}

export async function assessWallet({ walletAddress }, client) {
  const toolId = WALLET_HEALTH_ID;
  const [wallet, classic, token2022] = await Promise.all([
    readAccounts(client, [walletAddress], { length: 0 }, toolId, 'solana.rpc.wallet'),
    readTokenAccounts(client, walletAddress, PROGRAMS.token, toolId, 'solana.rpc.token_accounts'),
    readTokenAccounts(client, walletAddress, PROGRAMS.token2022, toolId, 'solana.rpc.token_2022_accounts'),
  ]);
  const accounts = [...(classic.data?.accounts ?? []), ...(token2022.data?.accounts ?? [])];
  const holdings = accounts.filter((account) => account.amountRaw !== '0');
  // Price the largest raw positions first; the rest are reported as unpriced.
  const mints = [...new Set(holdings.sort((a, b) => tokenUnits(b) - tokenUnits(a)).map(({ mint }) => mint))];
  const priced = mints.slice(0, MAX_PRICED);
  const prices = await readJupiterPrices(client, [WSOL, ...priced.filter((mint) => mint !== WSOL)], toolId);
  const priceOf = (mint) => prices.data?.get(mint);
  const value = (account) => {
    const price = priceOf(account.mint);
    return price?.priced ? tokenUnits(account) * price.usdPrice : null;
  };

  const account = wallet.data?.accounts[0] ?? null;
  const lamports = account?.exists ? account.lamports ?? 0 : account ? 0 : null;
  const solBalance = lamports === null ? null : lamports / LAMPORTS_PER_SOL;
  const solUsd = solBalance !== null && priceOf(WSOL)?.priced ? solBalance * priceOf(WSOL).usdPrice : null;
  const signals = [];

  if (account && account.exists && account.owner !== PROGRAMS.system) {
    signals.push(signal({ id: 'wallet_owner', severity: 'warning', title: `This address is owned by ${KNOWN_PROGRAMS[account.owner] ?? account.owner}, not the System Program, so it is not a regular wallet.`, value: account.owner, sources: ['solana.rpc.wallet'] }));
  }
  if (solBalance === null) {
    signals.push(signal({ id: 'sol_balance', core: true, severity: 'unknown', title: 'The SOL balance could not be read.', sources: ['solana.rpc.wallet'] }));
  } else {
    const low = solBalance < WALLET_HEALTH_THRESHOLDS.solBalanceSol.warning;
    signals.push(signal({
      id: 'sol_balance', core: true, severity: low ? 'warning' : 'ok',
      title: low ? `Only ${solBalance} SOL is left for fees and rent. A new token account alone needs about 0.002 SOL.` : `${round(solBalance, 6)} SOL covers fees and rent.`,
      value: round(solBalance, 9), threshold: WALLET_HEALTH_THRESHOLDS.solBalanceSol, sources: ['solana.rpc.wallet'],
    }));
  }

  const delegated = accounts.filter((item) => item.delegate && item.delegatedAmountRaw !== '0');
  if (delegated.length) {
    const delegatedUsd = delegated.reduce((total, item) => {
      const price = priceOf(item.mint);
      return total + (price?.priced ? (fromRaw(item.delegatedAmountRaw, item.decimals) ?? 0) * price.usdPrice : 0);
    }, 0);
    signals.push(signal({
      id: 'open_approvals', severity: delegatedUsd >= WALLET_HEALTH_THRESHOLDS.delegatedValueUsd.critical ? 'critical' : 'warning',
      title: `${delegated.length} token account${delegated.length === 1 ? ' has' : 's have'} an open approval. The delegate can move up to ${round(delegatedUsd)} USD of priced tokens without asking. Revoke approvals you no longer use.`,
      value: delegated.slice(0, 20).map(({ address, mint, delegate, delegatedAmountRaw, decimals }) => ({ account: address, mint, delegate, amount: fromRaw(delegatedAmountRaw, decimals) })),
      threshold: WALLET_HEALTH_THRESHOLDS.delegatedValueUsd, sources: ['solana.rpc.token_accounts', 'solana.rpc.token_2022_accounts', 'jupiter-price'],
    }));
  } else if (classic.data || token2022.data) {
    signals.push(signal({ id: 'open_approvals', severity: 'ok', title: 'No token account has an open approval.', value: 0, sources: ['solana.rpc.token_accounts', 'solana.rpc.token_2022_accounts'] }));
  }
  const frozen = accounts.filter(({ state }) => state === 'frozen');
  if (frozen.length) {
    signals.push(signal({ id: 'frozen_accounts', severity: 'warning', title: `${frozen.length} token account${frozen.length === 1 ? ' is' : 's are'} frozen by the issuer and cannot move tokens.`, value: frozen.slice(0, 20).map(({ address, mint }) => ({ account: address, mint })), sources: ['solana.rpc.token_accounts', 'solana.rpc.token_2022_accounts'] }));
  }
  const foreignClose = accounts.filter(({ closeAuthority }) => closeAuthority && closeAuthority !== walletAddress);
  if (foreignClose.length) {
    signals.push(signal({ id: 'foreign_close_authority', severity: 'warning', title: `${foreignClose.length} token account${foreignClose.length === 1 ? ' lets' : 's let'} another address close it once empty and take its rent.`, value: foreignClose.slice(0, 20).map(({ address, closeAuthority }) => ({ account: address, closeAuthority })), sources: ['solana.rpc.token_accounts', 'solana.rpc.token_2022_accounts'] }));
  }
  const empty = accounts.filter((item) => item.amountRaw === '0' && !item.isNative);
  if (empty.length) {
    const reclaimable = empty.reduce((total, item) => total + (item.lamports ?? 0), 0);
    signals.push(signal({ id: 'empty_accounts', severity: 'info', title: `${empty.length} empty token account${empty.length === 1 ? ' holds' : 's hold'} ${formatSol(reclaimable)} SOL of rent you can reclaim by closing them.`, value: { count: empty.length, reclaimableSol: formatSol(reclaimable) }, sources: ['solana.rpc.token_accounts', 'solana.rpc.token_2022_accounts'] }));
  }
  const holdingRows = holdings.map((item) => ({ account: item.address, mint: item.mint, program: item.program, amount: tokenUnits(item), valueUsd: value(item) }));
  const pricedRows = holdingRows.filter(({ valueUsd }) => valueUsd !== null);
  const unpriced = holdingRows.filter(({ valueUsd }) => valueUsd === null);
  if (unpriced.length) {
    signals.push(signal({ id: 'unpriced_tokens', severity: 'info', title: `${unpriced.length} token holding${unpriced.length === 1 ? '' : 's'} could not be priced by Jupiter. Unpriced tokens are often spam airdrops; do not interact with links they carry.`, value: unpriced.length, sources: ['jupiter-price'] }));
  }
  const tokenValue = pricedRows.reduce((total, row) => total + row.valueUsd, 0);
  const totalUsd = tokenValue + (solUsd ?? 0);
  const largest = [...pricedRows].sort((a, b) => b.valueUsd - a.valueUsd)[0];
  if (largest && totalUsd > 0) {
    signals.push(signal({ id: 'largest_position', severity: 'info', title: `The largest priced token position is ${round((largest.valueUsd / totalUsd) * 100)}% of priced value.`, value: { mint: largest.mint, valueUsd: round(largest.valueUsd) }, sources: ['jupiter-price'] }));
  }
  if (token2022.data?.accounts.length) {
    signals.push(signal({ id: 'token_2022_holdings', severity: 'info', title: `${token2022.data.accounts.length} Token-2022 account${token2022.data.accounts.length === 1 ? '' : 's'}. Check their mints for transfer fees or hooks before moving them.`, value: token2022.data.accounts.length, sources: ['solana.rpc.token_2022_accounts'] }));
  }

  const topByValue = [...pricedRows].sort((a, b) => b.valueUsd - a.valueUsd).slice(0, 5);
  const decimalsByMint = new Map(accounts.map((item) => [item.mint, item.decimals]));
  const checks = topByValue.map((row) => compareValues('decimals', { solana: decimalsByMint.get(row.mint) ?? null, jupiter: priceOf(row.mint)?.decimals ?? null }, { subject: row.mint }));

  const coverage = [wallet, classic, token2022, prices].map(({ coverage: item }) => item);
  const status = !wallet.data && !classic.data && !token2022.data ? 'failed' : coverage.every(({ status: state }) => state === 'success') ? 'complete' : 'partial';
  return {
    status,
    subject: { network: 'solana', walletAddress },
    summary: {
      exists: account ? account.exists : null,
      solBalance: solBalance === null ? null : round(solBalance, 9),
      pricedValueUsd: round(totalUsd),
      tokenAccounts: { total: accounts.length, withBalance: holdings.length, empty: empty.length, frozen: frozen.length, withApprovals: delegated.length, token2022: token2022.data?.accounts.length ?? 0 },
      holdings: [...pricedRows].sort((a, b) => b.valueUsd - a.valueUsd).slice(0, 20).map((row) => ({ ...row, valueUsd: round(row.valueUsd) })),
      unpricedCount: unpriced.length,
      truncated: Boolean(classic.data?.truncated || token2022.data?.truncated || mints.length > MAX_PRICED),
    },
    signals,
    checks,
    coverage,
    caveats: [
      `Values use Jupiter prices for SOL and up to ${MAX_PRICED} token mints with the largest balances. Unpriced tokens count as zero.`,
      'Approvals are SPL Token delegations on token accounts. Program-level permissions and NFT approvals are not covered.',
    ],
    details: { tokenAccounts: accounts },
  };
}

export const WALLET_HEALTH = {
  id: WALLET_HEALTH_ID,
  kind: 'playbook',
  playbookVersion: 1,
  name: 'Wallet Health',
  description: 'A health check for a Solana wallet: open token approvals that let someone else move your tokens, frozen accounts, accounts another address can close, SOL left for fees, rent you can reclaim from empty accounts, unpriced spam tokens, and a priced balance from Jupiter.',
  tags: ['playbook', 'solana', 'wallet', 'approvals', 'delegate', 'revoke', 'allowance', 'security', 'rent', 'reclaim', 'spam', 'portfolio', 'is my wallet safe'],
  provider: 'cryptonode',
  sourceProviders: ['solana', 'jupiter'],
  requiredSourceProviders: ['solana'],
  sourceSelection: true,
  maxProviderCalls: 4,
  endpoint: 'POST /v1/runs',
  required: ['walletAddress'],
  input: { walletAddress: 'string (Solana wallet address)', format: 'compact (default) or full' },
  examples: [{ walletAddress: 'CRnkKQTxctQ7LHVN3yssdgJyEksBJeBrDdwZAxBtsJoZ' }],
  inputSchema: {
    type: 'object',
    properties: { walletAddress: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' }, format: FORMAT_SCHEMA },
    required: ['walletAddress'], additionalProperties: false,
  },
  composes: ['solana.rpc.accounts', 'solana.rpc.token_accounts', 'jup.price'],
  providerRequirements: () => ({ mode: 'all', providers: ['solana'] }),
  prepare(input) {
    ensureKeys(input, ['walletAddress', 'format']);
    const walletAddress = validateTokenAddress(input.walletAddress, 'solana');
    const format = readFormat(input.format);
    return async (client) => playbookResult(WALLET_HEALTH, { ...(await assessWallet({ walletAddress }, client)), format });
  },
};
