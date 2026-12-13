import { CLIENT_CAPABILITIES_META_KEY, MissingRequiredClientCapabilityError, ProtocolError } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { AppError, asErrorResponse } from './errors.mjs';
import { requireScope } from './key-scopes.mjs';
import { IDEMPOTENCY_KEY_PATTERN } from './platform-client.mjs';
import { INVESTIGATION_SCHEMA, planInvestigation, summarizeInvestigation } from './mcp-investigation.mjs';

export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
const requiredCapabilities = { extensions: { [TASKS_EXTENSION]: {} } };
const inputSchema = INVESTIGATION_SCHEMA.extend({
  idempotencyKey: z.string().regex(IDEMPOTENCY_KEY_PATTERN).describe('Fresh key for this investigation. Reuse only to recover this same task.'),
  expectedMode: z.enum(['test', 'live']).optional().describe('Reject a different credential mode before starting.'),
  maxCostMicros: z.literal(0).optional().describe('Only free Playbook runs are allowed.'),
});

function isMap(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function supportsTasks(meta) {
  return isMap(meta?.[CLIENT_CAPABILITIES_META_KEY]?.extensions?.[TASKS_EXTENSION]);
}

function complete(value, isError = false) {
  return { resultType:'complete', content:[{ type:'text', text:JSON.stringify(value) }],
    structuredContent:value, ...(isError && { isError:true }) };
}

// This extension is registered only for modern, free V1 gateway requests.
// Authorization, expiry and pause checks still apply on every step and poll.
export function registerResearch(server, { researchTasks, authorizeResearch, authorization, billing }, request) {
  server.server.registerCapabilities(requiredCapabilities);
  // This server instance serves just one request. Discovery advertises the
  // extension, but ordinary clients must never be steered to a task-only tool.
  if (request.method === 'tools/list' && !supportsTasks(request.params?._meta)) return;
  const current = () => requireScope(authorizeResearch(), 'runs:read');
  function readTask(owner, taskId) {
    const task = researchTasks.get(owner, taskId);
    const value = task.result?.structuredContent;
    if (!value?.report) return task;
    // An operator can reduce retention or withdraw access to managed
    // provider results after the investigation finished. A retained
    // summary must observe the same restrictions as every source receipt.
    const mode = owner.mode ?? 'live';
    for (const row of value.report.wallets) {
      for (const { runId, toolId } of row.receipts) {
        if (!runId) continue;
        const run = billing.getRun(authorization, runId);
        if (value.dataMode !== mode || (run.mode ?? 'live') !== mode || run.id !== runId ||
            run.toolId !== toolId || run.resultOmitted) {
          throw new AppError('The underlying research is no longer available.', { code:'TASK_RESULT_UNAVAILABLE', status:404 });
        }
      }
    }
    return task;
  }
  function start({ idempotencyKey, expectedMode, maxCostMicros, ...question }) {
    const owner = current();
    const mode = owner.mode ?? 'live';
    if (expectedMode !== undefined && mode !== expectedMode) {
      throw new AppError('Reconnect in the requested mode.', { code:'MODE_MISMATCH', status:409 });
    }
    const plan = planInvestigation(question);
    const { steps, maxProviderCalls, ...input } = plan;
    return researchTasks.create(owner, {
      idempotencyKey, input, steps,
      async runStep(step, context) {
        const actor = current();
        if (actor.id !== owner.id || actor.integrationKeyId !== owner.integrationKeyId || (actor.mode ?? 'live') !== mode) {
          throw new AppError('The original credential is unavailable.', { code:'INVALID_GATEWAY_KEY', status:401 });
        }
        const { run } = await billing.runPlaybook(authorization, context.idempotencyKey, {
          ...step, expectedMode:mode, maxCostMicros:0,
        });
        if ((run.mode ?? 'live') !== mode || run.billing?.priceMicros !== 0 || run.billing.chargedMicros !== 0 ||
            run.billing.maxCostMicros !== 0 || run.toolId !== step.toolId) {
          throw new Error('Mismatched research receipt');
        }
        return run;
      },
      finish(runs) {
        const report = summarizeInvestigation(plan, runs);
        return complete({ report, dataMode:mode, maxProviderCalls, chargedMicros:0 }, report.status === 'failed');
      },
    });
  }

  // The SDK wraps tool exceptions as ordinary CallToolResults. Signal a
  // missing extension separately so the transport can send the required
  // JSON-RPC capability error after the SDK validates headers and arguments.
  let missing = false;
  server.registerTool('investigate_wallets', {
    title: 'Investigate Solana wallets',
    description: 'Compare recent classic Meteora DLMM sessions and fees versus holding, or inspect trading in one mint. Check what was still open after a delay. Samples 1–8 recent transaction references per wallet for 1–5 wallets. Runs two free checks per wallet, consuming quota. Requires MCP Tasks. Poll tasks/get using the same credential. No trading.',
    inputSchema,
    annotations:{readOnlyHint:false, destructiveHint:false, idempotentHint:true, openWorldHint:true},
  }, (args, ctx) => {
    if (!supportsTasks(ctx.mcpReq.envelope)) {
      missing = true;
      return { content:[], isError:true };
    }
    try {
      // SDK 2.4 requires a content array even for a task handle.
      return { content:[], ...start(args) };
    } catch (error) {
      return complete(asErrorResponse(error).body, true);
    }
  });

  for (const name of ['get','cancel','update']) {
    const params = z.object({taskId:z.string().min(1).max(128)});
    server.server.setRequestHandler('tasks/' + name, { params }, ({ taskId }, ctx) => {
      if (!supportsTasks(ctx.mcpReq.envelope)) throw new MissingRequiredClientCapabilityError({ requiredCapabilities });
      // SDK 2.4 lifts inputResponses from the wire into the request context.
      // This worker never asks for input, so all response IDs are unmatched.
      if (name === 'update' && !isMap(request.params?.inputResponses)) {
        throw new ProtocolError(-32602, 'tasks/update requires inputResponses.');
      }
      try {
        const owner = current();
        return name === 'get' ? readTask(owner, taskId) : researchTasks[name](owner, taskId);
      } catch (error) {
        if (!(error instanceof AppError)) throw new ProtocolError(-32603, 'Task unavailable.');
        throw new ProtocolError(error.status === 503 ? -32603 : -32602, error.message, { code:error.code });
      }
    });
  }
  return async response => {
    if (!missing || !response.ok) return response;
    const { id } = await response.json();
    return Response.json({ jsonrpc:'2.0', id, error:{code:-32021, message:'Missing required client capability',
      data:{requiredCapabilities}} }, {status:400});
  };
}
