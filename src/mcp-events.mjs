import { createHmac } from 'node:crypto';
import { CLIENT_CAPABILITIES_META_KEY, MissingRequiredClientCapabilityError, ProtocolError } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { verifyAttestation } from './attestations.mjs';
import { canonicalJson } from './canonical.mjs';
import { SANDBOX_PRICING_VERSION } from './gateway-store.mjs';
import { requireScope } from './key-scopes.mjs';
import { changes, DEFAULT_POOL_LIQUIDITY_THRESHOLD_BPS, eventTypes, matchesTool, POOL_LIQUIDITY_EVENT } from './mcp-event-signals.mjs';

export const EVENTS_EXTENSION = 'io.modelcontextprotocol/events';
const requiredCapabilities = {extensions:{[EVENTS_EXTENSION]:{}}};
const limit = 25;
const input = z.strictObject({ runId:z.string().min(1).max(128).describe('A signed receipt for the exact Playbook and arguments to follow. Repeat the check separately or use an existing watch.') });
const poolLiquidityInput = input.extend({
  thresholdBps:z.int().min(1).max(10000).optional()
    .describe('Minimum liquidity decline in basis points. 1 is 0.01%, 10 is 0.10%, and omission uses 2000 (20%). Keep the same threshold for every poll in this feed.'),
});
const params = z.object({
  name:z.string().min(1).max(100), arguments:poolLiquidityInput,
  cursor:z.string().max(256).nullable().optional(),
  maxAgeMs:z.int().nonnegative().optional(), maxEvents:z.int().positive().optional(),
});
const payload = z.object({
  runId:z.string(), previousRunId:z.string(), playbookId:z.string(), mode:z.enum(['live','test']),
  status:z.enum(['complete','partial','no_data']), evidence:z.record(z.string(),z.unknown()),
});
const events = Object.entries(eventTypes).map(([name,[title,description,tool]]) => ({
  name,title,description:description + (tool ? ' Use pb.solana.' + tool + '.' : '') + ' Reads settled runs only.',
  inputSchema:z.toJSONSchema(name === POOL_LIQUIDITY_EVENT ? poolLiquidityInput : input),
  payloadSchema:z.toJSONSchema(payload),delivery:['poll'],
}));
const invalid = () => new ProtocolError(-32602,'Invalid cursor or event arguments.');
const forbidden = () => new ProtocolError(-32024,'Receipt unavailable for this credential.');

function comparisonSubject(name, result) {
  if (name !== POOL_LIQUIDITY_EVENT || !result.subject) return result.subject;
  // An omitted cutoff is resolved to the current time on each Pool Move run.
  // The signed input hash already binds any explicit cutoff to the same value.
  const { before, ...pool } = result.subject;
  return pool;
}

// Use the immutable settlement order, including when two runs finish in the
// same millisecond or a slow run settles after one that started later.
export function createEventFeed(store, attestor) {
  const select = `SELECT e.id AS seq, r.id, r.result_omitted AS expired, q.tool_id AS tool, q.input_hash AS hash
    FROM gateway_quotes q JOIN gateway_paid_runs r ON r.quote_id=q.id AND r.key_id=q.key_id
    JOIN gateway_balance_events e ON e.run_id=r.id AND e.key_id=r.key_id AND e.kind='settle'
    WHERE q.key_id=? AND (q.pricing_version=?)=? AND r.status IN ('complete','partial') AND r.charged_micros=0`;
  const byId = store.db.prepare(select + ' AND r.id=?');
  const question = select + ' AND q.tool_id=? AND q.input_hash=?';
  const latest = store.db.prepare(question + ' ORDER BY e.id DESC LIMIT 1');
  const subsequent = store.db.prepare(question + ' AND e.id>? ORDER BY e.id LIMIT ?');
  return function poll({ authorization, billing, authorizeResearch }, request) {
    const { name, arguments:{runId,thresholdBps}, cursor, maxAgeMs, maxEvents=limit } = params.parse(request);
    if (!Object.hasOwn(eventTypes,name)) throw new ProtocolError(-32023,'Unknown event.',{kind:'event'});
    if (thresholdBps !== undefined && name !== POOL_LIQUIDITY_EVENT) throw invalid();
    let owner;
    try { owner = requireScope(authorizeResearch(),'runs:read'); } catch { throw forbidden(); }
    const mode = owner.mode ?? 'live';
    const scope = [owner.id,SANDBOX_PRICING_VERSION,Number(mode === 'test')];
    const seed = byId.get(...scope,runId);
    if (!seed || !matchesTool(name,seed.tool)) throw forbidden();
    const filter = [...scope,seed.tool,seed.hash];
    const read = row => {
      const run = billing.getRun(authorization,row.id);
      const proof = run.attestation?.payload;
      if (!proof || proof.runId !== row.id || proof.inputHash !== seed.hash || proof.toolId !== seed.tool ||
          proof.finishedAt !== run.finishedAt || proof.chargedMicros !== 0 || run.resultOmitted ||
          (proof.pricingVersion === SANDBOX_PRICING_VERSION) !== (mode === 'test') ||
          (run.mode ?? 'live') !== mode || run.result?.data?.playbook?.id !== seed.tool ||
          !['complete','partial','no_data'].includes(run.result.data.status)) throw forbidden();
      const verified = verifyAttestation(run.attestation,attestor.publicKeys().keys,run.result);
      if (!verified.valid || !verified.resultMatches) throw forbidden();
      return run;
    };
    // The cursor carries only a run ID and a binding to this question and
    // credential. Always authorize and validate the referenced row separately.
    const binding = ['nodex.events.v1',owner.id,owner.integrationKeyId ?? null,mode,name,runId];
    // Existing cursors remain valid at the default threshold. Other thresholds have independent cursors.
    const custom = thresholdBps !== undefined && thresholdBps !== DEFAULT_POOL_LIQUIDITY_THRESHOLD_BPS;
    const encode = id => id + '.' + createHmac('sha256',authorization)
      .update(canonicalJson(custom ? [...binding,id,thresholdBps] : [...binding,id]))
      .digest('base64url');
    const now = store.now().getTime();
    const floor = now - (maxAgeMs ?? Number.MAX_SAFE_INTEGER);
    const result = { resultType:'complete',events:[],truncated:false,hasMore:false,nextPollMs:60000 };
    if (cursor == null) {
      read(seed);
      const last = latest.get(...filter);
      if (last.id !== seed.id) read(last);
      return {...result,cursor:encode(last.id)};
    }
    const id = cursor.split('.')[0];
    if (encode(id) !== cursor) throw invalid();
    const start = byId.get(...scope,id);
    if (!start || start.hash !== seed.hash || start.tool !== seed.tool || start.seq < seed.seq) throw invalid();
    const count = Math.min(maxEvents,limit);
    const rows = subsequent.all(...filter,start.seq,limit+1);
    // A purged result cannot form one side of a comparison. Reset at a
    // verifiable checkpoint. Access restrictions still fail closed in read().
    if (start.expired || rows.some(row => row.expired)) {
      const last = latest.get(...filter);
      if (!last.expired) read(last);
      return {...result,truncated:true,cursor:encode(last.id)};
    }
    let previous = read(start);
    result.cursor = cursor;
    for (const row of rows.slice(0,limit)) {
      const current = read(row);
      const a = previous.result.data, b = current.result.data;
      // A newly created pool has positive evidence in the current receipt,
      // even when the preceding launch scan had no matching pools.
      const compatible = (a.status !== 'no_data' || name === 'pool.new_launch') && b.status !== 'no_data' &&
        a.playbook.version === b.playbook.version &&
        canonicalJson(comparisonSubject(name,a)) === canonicalJson(comparisonSubject(name,b));
      if (Date.parse(current.finishedAt) < floor || (!compatible && name !== 'playbook.completed')) {
        result.truncated = true;
      } else {
        const evidence = changes(name,previous,current,thresholdBps);
        if (evidence) result.events.push({
          eventId:current.id,name,timestamp:current.finishedAt,
          data:{runId:current.id,previousRunId:previous.id,playbookId:seed.tool,mode,status:b.status,evidence},
        });
      }
      result.cursor = encode(row.id);
      previous = current;
      if (result.events.length === count) break;
    }
    result.hasMore = rows.length > 0 && previous.id !== rows.at(-1).id;
    return result;
  };
}

export function registerEvents(server, dependencies) {
  server.server.registerCapabilities(requiredCapabilities);
  const requireClient = ctx => {
    const ext = ctx.mcpReq.envelope?.[CLIENT_CAPABILITIES_META_KEY]?.extensions?.[EVENTS_EXTENSION];
    if (!ext || typeof ext !== 'object' || Array.isArray(ext)) throw new MissingRequiredClientCapabilityError({requiredCapabilities});
  };
  server.server.setRequestHandler('events/list',{params:z.object({cursor:z.string().optional()})},(args,ctx) => {
    requireClient(ctx);
    if (args.cursor !== undefined) throw invalid();
    return {resultType:'complete',events};
  });
  server.server.setRequestHandler('events/poll',{params},(args,ctx) => {
    requireClient(ctx);
    try { return dependencies.eventFeed(dependencies,args); }
    catch (error) {
      if (error instanceof ProtocolError) throw error;
      throw new ProtocolError(-32603,'Event history unavailable.');
    }
  });
}
