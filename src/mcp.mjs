import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';
import packageInfo from '../package.json' with { type: 'json' };
import { getConfig } from './config.mjs';
import { CoinGeckoClient } from './coingecko-client.mjs';
import { AppError, asErrorResponse } from './errors.mjs';
import { MCP_APPS_SERVER_CAPABILITIES, PLAYBOOK_PRESENTATION, registerRunCard, RUN_CARD_TOOL_META } from './mcp-apps.mjs';
import { executeTool, getToolDefinition, TOOL_DEFINITIONS } from './registry.mjs';
import { discoverTools } from './discovery.mjs';
import { IDEMPOTENCY_KEY_PATTERN, platformClientFromEnv } from './platform-client.mjs';
import { runResearch, WORKFLOW_DEFINITIONS } from './research.mjs';
import { SolanaClient } from './solana-client.mjs';
import { runSolanaPoolScout } from './workflows/solana-pool-scout.mjs';
import { runSolanaTokenProfile } from './workflows/solana-token-profile.mjs';
import { runTokenDueDiligence } from './workflows/token-due-diligence.mjs';

const platform = platformClientFromEnv();
const client = platform ? null : await localClient();

async function localClient() {
  const config = getConfig();
  const coinGecko = new CoinGeckoClient({ apiKey: config.apiKey, baseUrl: config.apiBaseUrl, keyHeader: config.apiKeyHeader });
  return {
    get: coinGecko.get.bind(coinGecko),
    solana: new SolanaClient({ rpcUrl: config.solanaRpcUrl, publicFallback: config.solanaPublicFallback }),
  };
}

const scoutInput = {
  maxAgeHours: z.number().int().min(1).max(168).optional(),
  minLiquidityUsd: z.number().int().min(1).max(100_000_000).optional(),
  limit: z.number().int().min(1).max(5).optional(),
};

function textResult(value, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    structuredContent: value,
    ...(isError ? { isError } : {}),
  };
}

async function callTool(call, failed = (value) => value.status === 'failed') {
  try {
    const value = await call();
    return textResult(value, failed(value));
  } catch (error) {
    return textResult(asErrorResponse(error).body, true);
  }
}

serveStdio(() => {
  const server = new McpServer({ name: 'tracepier', title: 'TracePier', version: packageInfo.version }, { capabilities: MCP_APPS_SERVER_CAPABILITIES });
  registerRunCard(server);

  server.registerTool('list_data_tools', {
    title: 'List crypto data tools',
    description: 'List registered data tools, input schemas, and provider documentation.',
    inputSchema: z.object({}),
  }, () => callTool(() => platform ? platform.list() : { tools: TOOL_DEFINITIONS }));

  server.registerTool('discover_tools', {
    title: 'Discover crypto data tools',
    description: 'Search registered crypto data tools by task. Returns ranked matches and suggested workflows.',
    inputSchema: z.object({ query: z.string().min(2).max(256), network: z.string().optional() }),
  }, ({ query, network }) => callTool(() => platform ? platform.discover({ query, network }) : discoverTools(query, network)));

  server.registerTool('inspect_tool', {
    title: 'Inspect a crypto data tool',
    description: 'Show a registered tool’s required inputs, endpoint, and provider documentation.',
    inputSchema: z.object({ toolId: z.string().min(1) }),
  }, ({ toolId }) => callTool(() => {
    if (platform) return platform.inspect(toolId);
    const tool = getToolDefinition(toolId);
    if (!tool) throw new AppError(`Unknown tool: ${toolId}.`, { code: 'UNKNOWN_TOOL', status: 404 });
    return { tool };
  }));

  server.registerTool('execute_tool', {
    title: 'Execute a crypto data tool',
    description: 'Execute a registered crypto data tool. Use discover_tools first when you are unsure which tool fits the task. ' + PLAYBOOK_PRESENTATION,
    inputSchema: z.object({ toolId: z.string(), arguments: z.record(z.string(), z.unknown()).optional() }),
    _meta: RUN_CARD_TOOL_META,
  }, ({ toolId, arguments: args = {} }) => callTool(() => platform ? platform.execute(toolId, args) : executeTool(toolId, args, client)));

  server.registerTool('token_due_diligence', {
    title: 'Run token due diligence',
    description: 'Run a bundled review of a token: metadata, GeckoTerminal verification and security signals, holder concentration, top DEX pools, liquidity, price, and 24-hour market data. Returns source coverage and timestamps; it does not provide an investment recommendation.',
    inputSchema: z.object({ tokenAddress: z.string().min(16).max(128), network: z.string().optional().default('solana') }),
  }, (input) => callTool(() => platform ? platform.tokenDueDiligence(input) : runTokenDueDiligence(input, client)));

  server.registerTool('solana_pool_scout', {
    title: 'Scout recent Solana pools',
    description: 'Screen recent Solana DEX pools by age and liquidity, rank matches by activity, and check base-token signals.',
    inputSchema: z.object(scoutInput),
  }, (input) => callTool(() => platform ? platform.poolScout(input) : runSolanaPoolScout(input, client)));

  server.registerTool('solana_token_profile', {
    title: 'Build a Solana token profile',
    description: 'Combine Solana mint state with token market data and compare the mint and freeze authority signals from both sources.',
    inputSchema: z.object({ tokenAddress: z.string().min(32).max(44) }),
  }, (input) => callTool(() => platform ? platform.tokenProfile(input) : runSolanaTokenProfile(input, client)));

  server.registerTool('run_research', {
    title: 'Run Solana research',
    description: 'Ask to review a Solana token by mint or scout recent Solana pools. The agent can follow up on the most active candidate and cite every reported claim.',
    inputSchema: z.object({
      query: z.string().min(2).max(256),
      tokenAddress: z.string().optional(),
      network: z.string().optional(),
      ...scoutInput,
    }),
  }, (input) => callTool(() => platform ? platform.research(input) : runResearch(input, client)));

  server.registerTool('list_workflows', {
    title: 'List available workflows',
    description: 'List bundled crypto research workflows available through TracePier.',
    inputSchema: z.object({}),
  }, () => callTool(() => platform ? platform.listWorkflows() : { workflows: WORKFLOW_DEFINITIONS }));

  if (platform) {
    server.registerTool('gateway_usage', {
      title: 'Show managed gateway usage',
      description: 'Get current usage and quota for the configured TracePier key.',
      inputSchema: z.object({}),
    }, () => callTool(() => platform.usage()));

    server.registerTool('gateway_balance', {
      title: 'Show prepaid TracePier balance',
      description: 'Get available and reserved prepaid funds for the configured TracePier key.',
      inputSchema: z.object({}),
    }, () => callTool(() => platform.balance()));

    server.registerTool('quote_tool', {
      title: 'Quote a TracePier tool run',
      description: 'Check the maximum USD cost and provider-call count for specific tool inputs on a prepaid gateway. Creating a quote does not charge the balance.',
      inputSchema: z.object({
        toolId: z.string().min(1),
        arguments: z.record(z.string(), z.unknown()),
        maxCostMicros: z.number().int().nonnegative().optional(),
      }),
    }, ({ toolId, arguments: args, maxCostMicros }) => callTool(() => platform.quote(toolId, args, maxCostMicros)));

    server.registerTool('run_quoted_tool', {
      title: 'Execute a prepaid TracePier run',
      description: 'Execute an accepted quote using exactly the quoted inputs. This may debit the prepaid balance. Reuse the same idempotency key with identical inputs when retrying. ' + PLAYBOOK_PRESENTATION,
      inputSchema: z.object({
        quoteId: z.string().min(1),
        arguments: z.record(z.string(), z.unknown()),
        idempotencyKey: z.string().regex(IDEMPOTENCY_KEY_PATTERN),
      }),
      _meta: RUN_CARD_TOOL_META,
    }, ({ quoteId, arguments: args, idempotencyKey }) => callTool(
      () => platform.paidRun(quoteId, args, idempotencyKey),
      (value) => value.run?.status === 'failed' || value.run?.status === 'abandoned',
    ));

    server.registerTool('get_run_receipt', {
      title: 'Get a TracePier run receipt',
      description: 'Retrieve a prepaid run, its status, recorded result, source attempts, and actual charge. ' + PLAYBOOK_PRESENTATION,
      inputSchema: z.object({ runId: z.string().min(1) }),
      _meta: RUN_CARD_TOOL_META,
    }, ({ runId }) => callTool(() => platform.receipt(runId)));

    server.registerTool('list_run_receipts', {
      title: 'List TracePier run receipts',
      description: 'List recent prepaid runs with their statuses, provider call counts, and charges.',
      inputSchema: z.object({ limit: z.number().int().min(1).max(50).optional() }),
    }, ({ limit }) => callTool(() => platform.runs(limit)));
  }

  return server;
});
