import { canonicalJson } from '../canonical.mjs';
import { FORMAT_SCHEMA, ensureKeys, invalid, readFormat } from './contract.mjs';

export const RECHECK_ID = 'pb.solana.what_changed';

// Save a small, deterministic set of observations, never entire provider payloads.
// Numeric changes matter even if they didn't cross a policy threshold.
export function observations(data) {
  const out = new Map();
  const rows = list => Array.isArray(list) ? list.filter(item => item && typeof item === "object") : [];
  const add = (label, value) => {
    if (typeof label !== 'string' || !label || out.size >= 64) return;
    if (value == null || !['string','boolean','number'].includes(typeof value)) return;
    out.set(label.slice(0,100), String(value).slice(0,160));
  };
  add('Coverage', data.status);
  add('Risk level', data.riskLevel);
  const s = data.summary ?? {};
  for (const { label, value } of rows(s.highlights)) add(label, value);
  for (const quote of rows(s.quotes)) add('Exit ' + quote.percent + '% · SOL', quote.solOut ?? quote.status);
  for (const row of rows(s.options)) add(row.action + ' · flat SOL', row.flatSol);
  for (const row of rows(s.ranges)) add(row.shape + ' ' + row.widthPct + '% · flat SOL', row.flatSol);
  for (const p of rows(s.pools)) add(p.poolAddress, p.accepted ?? p.volumeUsd);
  for (const w of rows(s.owners)) add(w.walletAddress, w.remainingRaw);
  for (const r of rows(s.positions)) add(r.position, r.closedAt || 'Open or incomplete');
  // Keep price levels even when every venue moves in lockstep.
  add('Spot USD', s.market?.spotUsd ?? s.market?.priceUsd ?? s.price?.endUsd);
  add('Liquidity USD', s.liquidity?.totalUsd ?? s.market?.liquidityUsd ?? s.liquidityUsd);
  add('Top 10 holders %', s.holders?.top10Pct);
  add('Holders', s.holders?.count);
  add('Price change %', s.price?.changePct);
  add('Liquidity removed USD', s.liquidity?.removedUsd);
  add('Position vs holding USD', s.comparison?.vsHoldUsd);
  add('Claimed fees USD', s.comparison?.claimedFeesUsd);
  add('Inventory change USD', s.comparison?.inventoryDriftUsd);
  add('Exit quote SOL', s.exit?.solOut);
  add('Exit value USD', s.exit?.receivedUsd);
  add('Exit SOL per token', s.exit?.solPerToken);
  add('Swap output in raw units', s.trade?.outAmount);
  add('Swap output USD', s.valuation?.outputValueUsd);
  add('Annual rate %', s.market?.totalApyPct);
  add('Available to withdraw', s.market?.withdrawable);
  add('SOL per stake token', s.stakePool?.solPerToken);
  for (const [venue,price] of Object.entries(s.prices ?? s.listedPricesUsd ?? {})) add(venue + ' price USD',price);
  for (const pool of rows(s.pools)) {
    add('Liquidity USD · ' + pool.poolAddress, pool.reserveUsd);
    add('Active bin · ' + pool.poolAddress, pool.activeId);
    add('Exit SOL · ' + pool.poolAddress, pool.exit?.solOut);
  }
  for (const row of rows(s.candidates)) add('Pool USD · ' + row.poolAddress,row.reserveUsd);
  for (const row of rows(s.shortlist)) add('Rank · ' + row.poolAddress,row.rank);
  for (const row of rows(s.tokens)) add('Risk · ' + row.tokenAddress,row.riskLevel);
  for (const row of rows(s.holdings)) add('Balance · ' + row.account,row.amount);
  add('Trend', s.bias);
  for (const [k,v] of Object.entries(s)) {
    if (k.endsWith('AgeSeconds') || k === 'elapsedSeconds' || k === 'liquidityUsd') continue;
    if (typeof v === 'number' || typeof v === 'boolean') add(k, v);
  }
  for (const x of rows(data.signals)) {
    const value = typeof x.value === 'object' && x.value ? canonicalJson(x.value) : x.value;
    add(x.id, value == null ? x.severity : x.severity + ' · ' + value);
  }
  for (const c of rows(data.checks)) add([c.field, c.subject].filter(Boolean).join(' · ') + ' agreement', c.agree ?? 'unknown');
  return Array.from(out, ([label,value]) => ({ label,value }));
}

export function compareObservations(previous, current) {
  if (!previous) return [];
  const map = rows => new Map(rows.map(({label,value}) => [label,value]));
  const before = map(previous), after = map(current);
  return [...new Set([...before.keys(), ...after.keys()])].flatMap(label =>
    before.get(label) === after.get(label) ? [] :
      [{ label, before:before.get(label) ?? null, after:after.get(label) ?? null }]);
}

export function recheckDefinition(playbooks) {
  // Signature and transaction checks are one-off. Never run Guard through a different scope.
  const targets = new Map(playbooks.filter(p => !['pb.solana.guard','pb.solana.tx_preflight','pb.solana.transfer_preflight',RECHECK_ID].includes(p.id)).map(p => [p.id,p]));
  const select = input => {
    const target = targets.get(input.playbookId);
    if (!target) throw invalid('Choose an eligible research Playbook.');
    return target;
  };
  const required = ['playbookId', 'arguments'];
  return {
    id:RECHECK_ID, name:'What Changed?', kind:'playbook', playbookVersion:1,
    description:'Repeat the same research question and compare its observations with your latest matching run in this workspace. Requires history access. The first run sets a baseline.',
    tags:['recheck','changed','since','previous','history','compare','receipt','difference'],
    provider:'cryptonode', endpoint:'POST /v1/runs', sourceSelection:true,
    sourceProviders:[...new Set([...targets.values()].flatMap(p=>p.sourceProviders))],
    maxProviderCalls:Math.max(...[...targets.values()].map(p=>p.maxProviderCalls)),
    composes:[...targets.keys()], required,
    input:{playbookId:'Research Playbook ID to repeat',arguments:'Exactly the original arguments, without format',format:'compact or full'},
    inputSchema:{type:'object',required,additionalProperties:false,properties:{
      playbookId:{type:'string', enum:[...targets.keys()]}, arguments:{type:'object'},format:FORMAT_SCHEMA,
    }},
    examples:[{playbookId:'pb.solana.token_safety',arguments:{tokenAddress:'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'}}],
    estimateProviderCalls(input) {
      const target = select(input);
      return target.estimateProviderCalls?.(input.arguments) ?? target.maxProviderCalls;
    },
    providerRequirements(input) {
      const target = select(input);
      return target.providerRequirements?.(input.arguments) ?? {providers:target.sourceProviders,mode:'all'};
    },
    prepare(input) {
      ensureKeys(input, [...required,'format']);
      const target = select(input);
      const args = structuredClone(input.arguments);
      if (!args || typeof args !== 'object' || Array.isArray(args) || Object.hasOwn(args,'format')) throw invalid('Use an arguments object without a nested format.');
      const format = readFormat(input.format);
      const execute = target.prepare({...args,format:'compact'});
      const subject = {playbookId:target.id, arguments:args};
      return async client => {
        const prev = client.previousObservation?.(subject) ?? null;
        const result = await execute(client);
        const {data} = result;
        const current = observations(data);
        const valid = ['complete','partial'].includes(data.status);
        const baseline = valid && prev?.version === data.playbook.version ? prev : null;
        const changes = compareObservations(baseline?.observations,current);
        const comparison = !valid ? 'unavailable' : baseline ? changes.length ? 'changed':'unchanged'
          : client.previousObservation ? 'baseline' : 'history_unavailable';
        const summary = {
          name:target.name, comparison, previousRunId:baseline?.runId ?? null, previousAt:baseline?.createdAt ?? null,
          current, targetVersion:data.playbook.version, changes,
          highlights:[{label:'Question',value:target.name},{label:'Compared fields',value:current.length},{label:'Differences',value:baseline ? changes.length : '—'}],
        };
        return {...result, data:{ ...data, subject, format, playbook:{...data.playbook,id:RECHECK_ID,name:'What Changed?',version:1},summary,
          caveats:['Only measured fields are compared. A missing row can mean reduced coverage. Check source times and partial results.', ...data.caveats],
          ...(format === 'full' && {details:{latest:data.summary}}),
        }};
      };
    },
  };
}
