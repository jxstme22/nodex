#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { CoinGeckoClient } from './coingecko-client.mjs';
import { getConfig } from './config.mjs';
import { discoverTools } from './discovery.mjs';
import { AppError, asErrorResponse } from './errors.mjs';
import { platformClientFromEnv } from './platform-client.mjs';
import { executeTool, getToolDefinition, TOOL_DEFINITIONS } from './registry.mjs';
import { runResearch } from './research.mjs';
import { SolanaClient } from './solana-client.mjs';
import { validateNetwork } from './validation.mjs';
import { runSolanaTokenProfile } from './workflows/solana-token-profile.mjs';

const HELP = `TracePier tool catalog and research runner

Usage: node src/cli.mjs <command> [arguments]

  list                           List registered tools.
  discover <query>                Find tools by capability. Accepts --network <id>.
  inspect <tool-id>               Show a tool's arguments and provider docs.
  run <tool-id> '<json-object>'    Execute a registered tool.
  research <query> [options]      Run the matching research workflow.
  profile <token-address>        Combine Solana mint state and token market data.
  usage                          Show usage for the configured gateway key.
  balance                        Show the prepaid balance and reserved funds.
  quote <tool-id> '<json>'        Get a quote. Accepts --max-cost-micros <n>.
  paid-run <quote-id> '<json>'    Execute a quote. Requires --idempotency-key <key>.
  receipt <run-id>                Retrieve a settled or pending run receipt.
  runs                           List recent run receipts. Accepts --limit <n>.

Research options:
  --token <address>               Use a specific token mint or contract.
  --network <id>                  Research network (solana).
  --max-age-hours <n>              Pool age limit, 1 to 168 hours (default: 24).
  --min-liquidity-usd <n>          Liquidity floor, 1 to 100000000 USD (default: 25000).
  --limit <n>                     Maximum pool results, 1 to 5 (default: 5).

Set TRACEPIER_GATEWAY_URL and TRACEPIER_API_KEY to use a managed gateway.
Local provider calls read CG_API_KEY and SOLANA_RPC_URL from your environment or local .env.
Results are JSON on stdout. Command errors are JSON on stderr.
Failed research and paid-run reports appear on stdout with a nonzero exit status.
`;

const STRING_OPTION = { type: 'string' };
const FLAGS = {
  list: {},
  discover: { network: STRING_OPTION },
  inspect: {},
  run: {},
  profile: {},
  usage: {},
  balance: {},
  quote: { 'max-cost-micros': STRING_OPTION },
  'paid-run': { 'idempotency-key': STRING_OPTION },
  receipt: {},
  runs: { limit: STRING_OPTION },
  research: {
    token: STRING_OPTION,
    network: STRING_OPTION,
    'max-age-hours': STRING_OPTION,
    'min-liquidity-usd': STRING_OPTION,
    limit: STRING_OPTION,
  },
};

function usageError(message, code = 'INVALID_ARGUMENT') {
  return new AppError(message, { code, status: 400 });
}

function parseCommand(command, args) {
  if (!Object.hasOwn(FLAGS, command)) {
    throw usageError('Unknown command. Run with --help for available commands.');
  }
  try {
    return parseArgs({
      args,
      options: { ...FLAGS[command], help: { type: 'boolean', short: 'h' } },
      allowPositionals: true,
    });
  } catch (error) {
    throw usageError(error.message);
  }
}

async function createLocalClient() {
  try {
    const config = getConfig();
    const coinGecko = new CoinGeckoClient({ apiKey: config.apiKey, baseUrl: config.apiBaseUrl, keyHeader: config.apiKeyHeader });
    return {
      apiKey: config.apiKey,
      get: coinGecko.get.bind(coinGecko),
      solana: new SolanaClient({ rpcUrl: config.solanaRpcUrl, publicFallback: config.solanaPublicFallback }),
    };
  } catch {
    throw usageError('Check the local provider configuration.', 'INVALID_CONFIG');
  }
}

function getQuery(positionals) {
  const query = positionals.join(' ').trim();
  if (query.length < 2 || query.length > 256) throw usageError('query must contain between 2 and 256 characters.');
  return query;
}

function getRegisteredTool(toolId) {
  const tool = getToolDefinition(toolId);
  if (!tool) throw new AppError('Unknown tool ID. Use list to see registered tools.', { code: 'UNKNOWN_TOOL', status: 404 });
  return tool;
}

function parseRunArguments(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw usageError('Tool arguments must be valid JSON.', 'INVALID_JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw usageError('Tool arguments must be a JSON object.');
  }
  return parsed;
}

function integerOption(value, flag) {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw usageError(`--${flag} must be an integer.`);
  }
  return Number(value);
}

function requirePlatform(platform) {
  if (!platform) throw usageError('Set TRACEPIER_GATEWAY_URL to use the managed gateway.', 'GATEWAY_URL_REQUIRED');
  return platform;
}

function writeJson(stream, payload, secret) {
  const json = JSON.stringify(payload, (_key, value) => {
    if (secret && typeof value === 'string') return value.replaceAll(secret, '[redacted]');
    return value;
  }, 2);
  stream.write(`${json}\n`);
}

export async function runCli(argv, {
  stdout = process.stdout,
  stderr = process.stderr,
  createClient = createLocalClient,
  getPlatform = platformClientFromEnv,
} = {}) {
  const [command, ...args] = argv;
  let client;
  try {
    if (!command || command === '--help' || command === '-h') {
      stdout.write(HELP);
      return 0;
    }
    const { values, positionals } = parseCommand(command, args);
    if (values.help) {
      stdout.write(HELP);
      return 0;
    }

    const platform = getPlatform();
    let result;
    switch (command) {
      case 'list':
        if (positionals.length) throw usageError('list takes no arguments.');
        result = platform ? await platform.list() : { tools: TOOL_DEFINITIONS };
        break;
      case 'discover': {
        const query = getQuery(positionals);
        const network = values.network === undefined ? undefined : validateNetwork(values.network.trim());
        result = platform ? await platform.discover({ query, network }) : discoverTools(query, network);
        break;
      }
      case 'inspect':
        if (positionals.length !== 1) throw usageError('Usage: inspect <tool-id>');
        result = platform ? await platform.inspect(positionals[0]) : { tool: getRegisteredTool(positionals[0]) };
        break;
      case 'run': {
        if (positionals.length !== 2) throw usageError("Usage: run <tool-id> '<json-object>'");
        const [toolId] = positionals;
        const toolArgs = parseRunArguments(positionals[1]);
        if (platform) result = await platform.execute(toolId, toolArgs);
        else {
          const tool = getRegisteredTool(toolId);
          client = await createClient();
          result = await executeTool(tool.id, toolArgs, client);
        }
        break;
      }
      case 'research': {
        const query = getQuery(positionals);
        const researchArgs = {
          query,
          tokenAddress: values.token?.trim(),
          network: values.network?.trim(),
          maxAgeHours: integerOption(values['max-age-hours'], 'max-age-hours'),
          minLiquidityUsd: integerOption(values['min-liquidity-usd'], 'min-liquidity-usd'),
          limit: integerOption(values.limit, 'limit'),
        };
        if (platform) result = await platform.research(researchArgs);
        else {
          client = await createClient();
          result = await runResearch(researchArgs, client);
        }
        break;
      }
      case 'profile': {
        if (positionals.length !== 1) throw usageError('Usage: profile <token-address>');
        const input = { tokenAddress: positionals[0].trim() };
        if (platform) result = await platform.tokenProfile(input);
        else {
          client = await createClient();
          result = await runSolanaTokenProfile(input, client);
        }
        break;
      }
      case 'usage':
        if (positionals.length) throw usageError('usage takes no arguments.');
        result = await requirePlatform(platform).usage();
        break;
      case 'balance':
        if (positionals.length) throw usageError('balance takes no arguments.');
        result = await requirePlatform(platform).balance();
        break;
      case 'quote': {
        if (positionals.length !== 2) throw usageError("Usage: quote <tool-id> '<json-object>' [--max-cost-micros <n>]");
        const [toolId, raw] = positionals;
        result = await requirePlatform(platform).quote(toolId, parseRunArguments(raw), integerOption(values['max-cost-micros'], 'max-cost-micros'));
        break;
      }
      case 'paid-run': {
        if (positionals.length !== 2 || !values['idempotency-key']) {
          throw usageError("Usage: paid-run <quote-id> '<json-object>' --idempotency-key <key>");
        }
        const [quoteId, raw] = positionals;
        result = await requirePlatform(platform).paidRun(quoteId, parseRunArguments(raw), values['idempotency-key']);
        break;
      }
      case 'receipt':
        if (positionals.length !== 1) throw usageError('Usage: receipt <run-id>');
        result = await requirePlatform(platform).receipt(positionals[0]);
        break;
      case 'runs':
        if (positionals.length) throw usageError('Usage: runs [--limit <n>]');
        result = await requirePlatform(platform).runs(integerOption(values.limit, 'limit'));
        break;
    }

    writeJson(stdout, result, client?.apiKey || process.env.CG_API_KEY);
    const status = command === 'paid-run' ? result.run?.status : result.status;
    return status === 'failed' || status === 'abandoned' ? 1 : 0;
  } catch (error) {
    writeJson(stderr, asErrorResponse(error).body, client?.apiKey || process.env.CG_API_KEY);
    return 1;
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  process.exitCode = await runCli(process.argv.slice(2));
}
