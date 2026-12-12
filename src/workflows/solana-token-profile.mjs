import { AppError } from '../errors.mjs';
import { executeTool } from '../registry.mjs';
import { validateTokenAddress } from '../validation.mjs';
import { runTokenDueDiligence } from './token-due-diligence.mjs';

const MINT_TOOL = 'solana.rpc.mint';

function compareAuthority(name, rpc, coinGecko) {
  const fromChain = rpc ? (rpc[name] === null ? 'no' : 'yes') : null;
  const fromCoinGecko = ['yes', 'no'].includes(coinGecko?.[name]) ? coinGecko[name] : null;
  const status = fromChain === null || fromCoinGecko === null ? 'unavailable'
    : fromChain === fromCoinGecko ? 'match' : 'disagree';
  return { field: name, status, solana: fromChain, coingecko: fromCoinGecko, sources: [MINT_TOOL, 'cg.onchain.token_info'] };
}

export async function runSolanaTokenProfile({ tokenAddress } = {}, client) {
  const address = validateTokenAddress(tokenAddress, 'solana');
  const [mint, review] = await Promise.all([
    executeTool(MINT_TOOL, { tokenAddress: address }, client).then(
      ({ data, meta }) => ({ data, coverage: { ...meta, toolId: MINT_TOOL, source: 'Solana', status: 'success' } }),
      (error) => ({
        data: null,
        coverage: {
          ...error?.details,
          provider: 'solana', toolId: MINT_TOOL, source: 'Solana', status: 'failed',
          error: error instanceof AppError ? error.code : 'UPSTREAM_ERROR',
          message: error instanceof AppError ? error.message : 'Solana RPC is unavailable.',
        },
      }),
    ),
    runTokenDueDiligence({ tokenAddress: address, network: 'solana' }, client),
  ]);
  const crossChecks = ['mintAuthority', 'freezeAuthority'].map((name) => compareAuthority(name, mint.data, review.securitySignals));
  const status = mint.data && review.status === 'complete' ? 'complete'
    : mint.data || review.status !== 'failed' ? 'partial' : 'failed';
  return {
    workflow: 'solana_token_profile', status, network: 'solana', tokenAddress: address,
    generatedAt: new Date().toISOString(),
    mint: mint.data,
    market: review.market,
    token: review.token,
    holders: review.holders,
    securitySignals: review.securitySignals,
    topPools: review.topPools,
    crossChecks,
    coverage: [mint.coverage, ...review.coverage],
    attribution: { label: 'Market data powered by CoinGecko API', url: 'https://www.coingecko.com/en/api/' },
  };
}
