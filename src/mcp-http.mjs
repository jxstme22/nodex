import { createMcpHandler, isLegacyRequest, McpServer, readRequestBody, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import packageInfo from '../package.json' with { type: 'json' };
import { AppError, asErrorResponse } from './errors.mjs';
import { MCP_APPS_SERVER_CAPABILITIES, PLAYBOOK_PRESENTATION, registerRunCard, RUN_CARD_TOOL_META } from './mcp-apps.mjs';
import { IDEMPOTENCY_KEY_PATTERN } from './platform-client.mjs';
import { registerSkills } from './mcp-skills.mjs';
import { registerResearch } from './mcp-research.mjs';
import { registerEvents } from './mcp-events.mjs';

const TOOL_ARGUMENTS = z.record(z.string(), z.unknown());
const TOOL_ID = z.string().min(1).max(128);
const REQUEST_BODY_LIMIT = 64 * 1024;
const READ_ONLY = { readOnlyHint: true, openWorldHint: false };

function toolResult(value, isError) {
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    structuredContent: value,
    ...(isError && { isError: true }),
  };
}

async function callTool(callback, failed = () => false) {
  try {
    const value = await callback();
    return toolResult(value, failed(value));
  } catch (error) {
    return toolResult(asErrorResponse(error).body, true);
  }
}

function buildServer({ authorization, catalog = 'skills', billing, listTools, inspectTool, discoverTools, diffRun, getApproval, sandboxWorld }) {
  // V1 (catalog "playbooks") keeps the tools a person or agent needs to get an answer: find a Playbook, run it,
  // ask Agent Guard, and read receipts and approvals. Data-tool listings and bookkeeping tools are left out.
  const full = catalog !== 'playbooks';
  const server = new McpServer({ name: 'tracepier', title: 'TracePier', version: packageInfo.version }, { capabilities: MCP_APPS_SERVER_CAPABILITIES });
  registerRunCard(server);

  if (full) {
    server.registerTool('list_data_tools', {
      title: 'List TracePier skills',
      description: 'List the catalog with price and source availability. Each entry has a class: source (one provider, its data), computed (TracePier math, no verdict), or playbook (cross-checked answer). Pass kind to list only tools or only playbooks.',
      inputSchema: z.object({ kind: z.enum(['tool', 'playbook']).optional() }), annotations: READ_ONLY,
    }, ({ kind } = {}) => callTool(async () => ({ tools: (await listTools()).filter((tool) => !kind || tool.kind === kind) })));
  }

  server.registerTool('list_playbooks', {
    title: 'List TracePier Playbooks',
    description: 'List Playbooks: server-run checks over two or more independent sources that return graded signals, cross-source checks, and a risk level instead of raw provider data. Each entry has its input schema and price. Run one with run_playbook.',
    inputSchema: z.object({}), annotations: READ_ONLY,
  }, () => callTool(async () => ({ playbooks: (await listTools()).filter((tool) => tool.kind === 'playbook') })));

  server.registerTool('discover_tools', {
    title: full ? 'Find TracePier skills' : 'Find a TracePier Playbook',
    description: full
      ? 'Search the catalog by task. Returns ranked tools in results and matching Playbooks in a separate playbooks list.'
      : 'Search the Playbooks by task, such as "is this token safe" or "can I sell this". Returns the best matches in playbooks.',
    inputSchema: z.object({ query: z.string().trim().min(2).max(256), network: z.string().max(32).optional() }), annotations: READ_ONLY,
  }, ({ query, network }) => callTool(() => discoverTools(query, network)));

  if (full) {
    server.registerTool('inspect_tool', {
      title: 'Inspect a TracePier data tool',
      description: 'Read the input schema, provider, availability, and pricing for a tool.',
      inputSchema: z.object({ toolId: TOOL_ID }), annotations: READ_ONLY,
    }, ({ toolId }) => callTool(async () => {
      const tool = await inspectTool(toolId);
      if (!tool) throw new AppError('Tool not found.', { code: 'UNKNOWN_TOOL', status: 404 });
      return { tool };
    }));
  }

  server.registerTool('run_playbook', {
    title: 'Run a TracePier Playbook',
    description: 'Get one cross-checked answer in one call: TracePier quotes the Playbook, runs it at the quoted price, and returns its summary, graded signals, cross-source checks, risk level, and a signed receipt. Pick the Playbook with list_playbooks or discover_tools. maxCostMicros caps the price; omit it to accept the listed price. Supply an idempotencyKey and reuse it when retrying the same run. Calls without a key start a new run. For an action your agent is about to take, use guard_action instead. ' + PLAYBOOK_PRESENTATION,
    inputSchema: z.object({
      playbookId: TOOL_ID, arguments: TOOL_ARGUMENTS,
      maxCostMicros: z.number().int().nonnegative().optional(),
      idempotencyKey: z.string().regex(IDEMPOTENCY_KEY_PATTERN).optional(),
      expectedMode: z.enum(['test', 'live']).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    _meta: RUN_CARD_TOOL_META,
  }, ({ playbookId, arguments: args, maxCostMicros, idempotencyKey, expectedMode }) => callTool(async () => {
    const { run, replayed } = await billing.runPlaybook(authorization, idempotencyKey, { toolId: playbookId, arguments: args, maxCostMicros, expectedMode });
    return { run, replayed };
  }, ({ run }) => run.status === 'failed' || run.status === 'abandoned'));

  server.registerTool('quote_tool', {
    title: 'Quote a TracePier run',
    description: 'Create a quote for a Playbook with specific inputs. Returns the maximum cost in USD micros, the provider-call cap, and an expiry. run_playbook does this and the run in one call.',
    inputSchema: z.object({ toolId: TOOL_ID, arguments: TOOL_ARGUMENTS, maxCostMicros: z.number().int().nonnegative().optional() }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, (input) => callTool(async () => ({ quote: await billing.quote(authorization, input) })));

  server.registerTool('run_quoted_tool', {
    title: 'Execute a prepaid TracePier run',
    description: 'Execute an accepted quote using exactly the quoted inputs. This may debit the prepaid balance. Supply a unique idempotency key for the run and reuse it with identical inputs when retrying. ' + PLAYBOOK_PRESENTATION,
    inputSchema: z.object({ quoteId: z.string().uuid(), arguments: TOOL_ARGUMENTS, idempotencyKey: z.string().regex(IDEMPOTENCY_KEY_PATTERN) }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    _meta: RUN_CARD_TOOL_META,
  }, ({ idempotencyKey, ...input }) => callTool(async () => {
    const { run, replayed } = await billing.run(authorization, idempotencyKey, input);
    return { run, replayed };
  }, ({ run }) => run.status === 'failed' || run.status === 'abandoned'));

  server.registerTool('guard_action', {
    title: 'Check an action before your agent takes it',
    description: (!full
      ? 'Agent Guard in one call: before signing a Solana transaction, sending SOL or a token, or placing a swap, TracePier runs the matching preflight and returns verdict allow, review, or deny with reasons, the evidence, and a signed receipt. TracePier only checks: it never signs or sends anything. On review, show the user the reasons and ask before acting. Never act on deny.'
      : 'Agent Guard in one call: before signing a Solana transaction, sending SOL or a token, or placing a swap, TracePier runs the matching preflight and returns verdict allow, review, or deny with reasons, the evidence, and a signed receipt. With an agent key, the action is also valued in USD and checked against the key\'s daily limit and approval threshold. On review TracePier opens an approval request for a person: tell the user, then check it with get_approval (or call guard_action again with the same idempotency key) and act only once it is approved. Never act on deny. This debits the prepaid balance (price shown by inspect_tool for pb.solana.guard).') + ' ' + PLAYBOOK_PRESENTATION,
    inputSchema: z.object({
      action: z.enum(['sign', 'transfer', 'swap']),
      transaction: z.string().max(1700).optional(),
      recipient: z.string().optional(), tokenAddress: z.string().optional(), amount: z.union([z.number(), z.string()]).optional(), sender: z.string().optional(),
      inputMint: z.string().optional(), outputMint: z.string().optional(), slippageBps: z.number().int().optional(),
      maxCostMicros: z.number().int().nonnegative(),
      idempotencyKey: z.string().regex(IDEMPOTENCY_KEY_PATTERN),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    _meta: RUN_CARD_TOOL_META,
  }, ({ idempotencyKey, ...input }) => callTool(async () => {
    const { decision, approval, run, replayed } = await billing.guard(authorization, idempotencyKey, Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)));
    return { decision, ...(approval && { approval }), run, replayed };
  }));

  if (getApproval) {
    server.registerTool('get_approval', {
      title: 'Check an approval request',
      description: 'Read an approval request that guard_action opened: pending, approved, denied, or expired (after 30 minutes), who decided, and the signed approval bound to the exact action. Act only when status is approved and the action is the one you checked.',
      inputSchema: z.object({ approvalId: z.string().uuid() }), annotations: READ_ONLY,
    }, ({ approvalId }) => callTool(async () => ({ approval: await getApproval(approvalId) })));
  }

  if (full) server.registerTool('get_allowance', {
    title: 'Read this key\'s limits',
    description: 'Read what the current key is: secret or agent, live or test. For an agent key, also today\'s daily limit in USD micros, how much is spent, what remains, the approval threshold, and when the day resets (UTC).',
    inputSchema: z.object({}), annotations: READ_ONLY,
  }, () => callTool(() => billing.allowance(authorization)));

  if (sandboxWorld?.()) {
    server.registerTool('get_test_world', {
      title: 'Read the test-key sandbox',
      description: 'Test keys run free against a small recorded world instead of live providers. This lists its tokens (including a planted scam token), wallets, and ready-made guard_action examples.',
      inputSchema: z.object({}), annotations: READ_ONLY,
    }, () => callTool(async () => sandboxWorld()));
  }

  server.registerTool('get_run_receipt', {
    title: 'Get a TracePier run receipt',
    description: 'Read a prepaid run result, its source attempts, the actual charge, and its signed attestation. ' + PLAYBOOK_PRESENTATION,
    inputSchema: z.object({ runId: z.string().uuid() }), annotations: READ_ONLY, _meta: RUN_CARD_TOOL_META,
  }, ({ runId }) => callTool(async () => ({ run: await billing.getRun(authorization, runId) })));

  if (full && diffRun) {
    server.registerTool('diff_playbook_run', {
      title: 'Compare a Playbook run with the previous one',
      description: 'For a settled Playbook run, report what changed since the previous run of the same Playbook on the same subject: risk level, added, removed, and changed signals, and cross-source checks.',
      inputSchema: z.object({ runId: z.string().uuid() }), annotations: READ_ONLY,
    }, ({ runId }) => callTool(async () => ({ diff: await diffRun(runId) })));
  }

  if (full) {
    server.registerTool('list_run_receipts', {
      title: 'List TracePier run receipts',
      description: 'Read recent prepaid run statuses, provider-call counts, and charges.',
      inputSchema: z.object({ limit: z.number().int().min(1).max(50).optional() }), annotations: READ_ONLY,
    }, ({ limit }) => callTool(async () => ({ runs: await billing.listRuns(authorization, limit) })));

    server.registerTool('gateway_balance', {
      title: 'Get the prepaid balance',
      description: 'Read available and reserved funds for the current TracePier key.',
      inputSchema: z.object({}), annotations: READ_ONLY,
    }, () => callTool(() => billing.balance(authorization)));
  }

  return server;
}

// The HTTP caller must validate authorization and Origin before forwarding the request.
export async function handleMcpHttp(webRequest, dependencies) {
  if (webRequest.method !== 'POST') {
    return Response.json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }, {
      status: 405, headers: { allow: 'POST', 'cache-control': 'no-store' },
    });
  }

  // The modern SDK validates the per-request capability envelope and MCP
  // headers. Keep the existing 2025 transport and its tool catalog intact.
  const limits = { maxRequestBodySize: REQUEST_BODY_LIMIT };
  const playbooks = dependencies.catalog === 'playbooks';
  // The SDK consumes inputResponses before custom handlers see them. Keep
  // the bounded JSON for that shape check, classification and dispatch.
  let parsedBody;
  if (playbooks) {
    const body = await readRequestBody(webRequest.clone(), REQUEST_BODY_LIMIT);
    if (!body.tooLarge) {
      try { parsedBody = JSON.parse(body.text); } catch { /* SDK returns the protocol parse error. */ }
    }
  }
  if (playbooks && !await isLegacyRequest(webRequest, parsedBody, limits)) {
    // SDK 2.4's header table covers core and Tasks, but omits Events.
    if (dependencies.eventFeed && parsedBody?.method === 'events/poll' &&
        webRequest.headers.get('mcp-name') !== parsedBody.params?.name) {
      return Response.json({jsonrpc:'2.0',id:parsedBody.id ?? null,
        error:{code:-32020,message:'Mcp-Name must match the event name.'}},
        {status:400,headers:{'cache-control':'no-store'}});
    }
    let adjust;
    const handler = createMcpHandler(() => {
      const modern = buildServer(dependencies);
      registerSkills(modern, { listResources:true });
      if (dependencies.researchTasks) adjust = registerResearch(modern, dependencies, parsedBody);
      if (dependencies.eventFeed) registerEvents(modern, dependencies);
      return modern;
    }, { ...limits, legacy:'reject', maxSubscriptions:0 });
    let response = await handler.fetch(webRequest, { parsedBody });
    if (adjust) response = await adjust(response);
    response.headers.set('cache-control', 'no-store');
    return response;
  }
  const server = buildServer(dependencies);
  if (playbooks) registerSkills(server);
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true, maxRequestBodySize: REQUEST_BODY_LIMIT });
  try {
    await server.connect(transport);
    const response = await transport.handleRequest(webRequest, { parsedBody });
    response.headers.set('cache-control', 'no-store');
    return response;
  } finally {
    await server.close();
  }
}
