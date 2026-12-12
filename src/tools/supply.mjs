import { AppError } from '../errors.mjs';
import { validateTokenAddress } from '../validation.mjs';

const SUPPLY_TOOL_ID = 'cn.solana.supply_distribution';
const MINT_TOOL = 'solana.rpc.mint';
const ACCOUNTS_TOOL = 'solana.rpc.largest_token_accounts';
const mintSchema = { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' };

function validate(input) {
  if (Object.keys(input).some((name) => name !== 'tokenAddress')) {
    throw new AppError('Supply distribution accepts tokenAddress.', { code: 'INVALID_ARGUMENT', status: 400 });
  }
  return validateTokenAddress(input.tokenAddress);
}

async function readSource(toolId, query) {
  try {
    const { data, meta } = await query();
    return { data, coverage: { ...meta, toolId, status: 'success' } };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return {
      data: null, error,
      coverage: { ...error.details, toolId, provider: 'solana', status: 'failed', error: error.code, message: error.message },
    };
  }
}

function shareBasisPoints(mint, accounts, sampledAmount) {
  if (!mint || !accounts || mint.slot !== accounts.slot) return null;
  const supply = BigInt(mint.supplyRaw);
  if (supply === 0n || sampledAmount > supply || accounts.accounts.some((row) => row.decimals !== mint.decimals)) return null;
  return Number(sampledAmount * 10_000n / supply);
}

export const SUPPLY_TOOLS = [
  {
    id: ACCOUNTS_TOOL,
    name: 'Largest Solana token accounts',
    description: 'Get finalized balances for up to 20 of a mint’s largest token accounts with exact raw amounts.',
    tags: ['solana', 'token', 'accounts', 'holdings', 'concentration', 'rpc'],
    provider: 'solana',
    maxProviderCalls: 1,
    endpoint: 'Solana RPC getTokenLargestAccounts',
    required: ['tokenAddress'],
    input: { tokenAddress: 'string (Solana mint)' },
    inputSchema: { type: 'object', properties: { tokenAddress: mintSchema }, required: ['tokenAddress'], additionalProperties: false },
    docsUrl: 'https://solana.com/docs/rpc/http/gettokenlargestaccounts',
    prepare(input) {
      const address = validate(input);
      return (client) => {
        if (!client.solana) throw new AppError('Solana RPC is unavailable.', { code: 'SOLANA_RPC_NOT_CONFIGURED', status: 503 });
        return client.solana.getLargestAccounts(address, { toolId: ACCOUNTS_TOOL });
      };
    },
  },
  {
    id: SUPPLY_TOOL_ID,
    name: 'Solana supply distribution',
    description: 'Read finalized mint supply and the largest token accounts together, with exact balances and slot-aligned concentration when available.',
    tags: ['solana', 'token', 'mint', 'supply', 'accounts', 'concentration', 'distribution'],
    provider: 'cryptonode',
    sourceProviders: ['solana'],
    maxProviderCalls: 2,
    endpoint: 'POST /v1/execute',
    required: ['tokenAddress'],
    input: { tokenAddress: 'string (Solana mint)' },
    inputSchema: { type: 'object', properties: { tokenAddress: mintSchema }, required: ['tokenAddress'], additionalProperties: false },
    docsUrl: 'https://solana.com/docs/rpc/http/gettokenlargestaccounts',
    prepare(input) {
      const address = validate(input);
      return async (client) => {
        if (!client.solana) throw new AppError('Solana RPC is unavailable.', { code: 'SOLANA_RPC_NOT_CONFIGURED', status: 503 });
        const [mint, accounts] = await Promise.all([
          readSource(MINT_TOOL, () => client.solana.getMint(address, { toolId: MINT_TOOL })),
          readSource(ACCOUNTS_TOOL, () => client.solana.getLargestAccounts(address, { toolId: ACCOUNTS_TOOL })),
        ]);
        if (mint.error && accounts.error) throw mint.error;
        const rows = accounts.data?.accounts ?? null;
        const total = rows?.reduce((sum, row) => sum + BigInt(row.amountRaw), 0n) ?? null;
        const shareBps = shareBasisPoints(mint.data, accounts.data, total);
        const status = mint.data && accounts.data ? 'complete' : 'partial';
        const data = {
          network: 'solana', tokenAddress: address, status,
          mint: mint.data, largestTokenAccounts: rows, accountsSlot: accounts.data?.slot ?? null,
          sampledAmountRaw: total?.toString() ?? null, shareBps,
          sampleType: 'token_accounts',
          coverage: [mint.coverage, accounts.coverage],
          notes: ['Accounts can share an owner or belong to pools or custodians.', 'The share uses matching finalized slots and is rounded down to a whole basis point.'],
        };
        return { data, status, meta: { provider: 'cryptonode', fetchedAt: new Date().toISOString() } };
      };
    },
  },
];
