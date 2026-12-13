import { RESEARCH_IDS } from '../playbook-desks.mjs';
import { TRENCH_PLAYBOOKS } from './trench.mjs';
import { WALLET_TAPE_PLAYBOOKS } from './wallet-tape.mjs';
import { DLMM_PLAYBOOKS } from './dlmm.mjs';
import { LP_HISTORY_PLAYBOOKS } from './lp-history.mjs';
import { recheckDefinition } from './recheck.mjs';
import { EXIT_CHECK } from './exit-check.mjs';
import { GUARD } from './guard.mjs';
import { LAUNCH_TRIAGE } from './launch-triage.mjs';
import { LST_HEALTH } from './lst-health.mjs';
import { MARKET_OUTLOOK } from './market-outlook.mjs';
import { PEG_HEALTH } from './peg-health.mjs';
import { POOL_MOVE_EXPLAIN } from './pool-move-explain.mjs';
import { PRE_TRADE } from './pre-trade.mjs';
import { PRICE_SANITY } from './price-sanity.mjs';
import { TOKEN_SAFETY } from './token-safety.mjs';
import { TOKEN_SAFETY_BATCH } from './token-safety-batch.mjs';
import { TRANSFER_PREFLIGHT } from './transfer-preflight.mjs';
import { TX_PREFLIGHT } from './tx-preflight.mjs';
import { WALLET_HEALTH } from './wallet-health.mjs';
import { YIELD_CHECK } from './yield-check.mjs';

import { PLAYBOOK_CONTRACT_REVISION, PLAYBOOK_OUTPUT_SCHEMA } from './contract.mjs';

export { PLAYBOOK_CONTRACT_REVISION, PLAYBOOK_CONTRACT_VERSION, SEVERITIES } from './contract.mjs';
export { buildPlaybookSkill, playbookSkillName } from './skill.mjs';

// Playbooks are registered as tools so quotes, idempotent runs, receipts, budgets, and
// provider metering apply unchanged. kind: 'playbook' separates them in the catalog.
export const PLAYBOOK_TOOLS = [
  TOKEN_SAFETY, PRE_TRADE, LAUNCH_TRIAGE, PRICE_SANITY, PEG_HEALTH, YIELD_CHECK, POOL_MOVE_EXPLAIN,
  TRANSFER_PREFLIGHT, TX_PREFLIGHT, EXIT_CHECK, WALLET_HEALTH, LST_HEALTH, TOKEN_SAFETY_BATCH, GUARD, MARKET_OUTLOOK,
];

const research = [...TRENCH_PLAYBOOKS, ...WALLET_TAPE_PLAYBOOKS, ...DLMM_PLAYBOOKS, ...LP_HISTORY_PLAYBOOKS];
research.push(recheckDefinition([...PLAYBOOK_TOOLS, ...research]));
export const RESEARCH_PLAYBOOKS = RESEARCH_IDS.map(id => research.find(tool => tool.id === id));
if (research.length !== RESEARCH_IDS.length || RESEARCH_PLAYBOOKS.includes(undefined)) {
  throw new Error('Invalid research Playbook catalog.');
}

export const PLAYBOOK_CONTRACT = Object.freeze({
  version: 1,
  revision: PLAYBOOK_CONTRACT_REVISION,
  rule: 'A Playbook reads at least two independent sources, cross-checks at least one field between them, and returns one graded answer with its evidence. Tools return data; Playbooks return an answer.',
  fields: {
    playbook: 'id, name, playbook version, and contract version',
    status: 'complete, partial, no_data, or failed. failed and no_data settle at zero charge.',
    subject: 'the validated inputs the run is about',
    riskLevel: 'high, elevated, unknown, or low, derived from signal severities',
    summary: 'typed, normalized facts for the subject',
    signals: 'graded findings: id, severity (critical, warning, unknown, info, ok), title, value, threshold, sources',
    checks: 'cross-source checks (revision 2): field, the value each source reported, agree (true, false, or null when fewer than two answered), spreadPct and tolerancePct for numbers',
    coverage: 'one entry per source attempt with provider, status, request ID, and fetch time',
    caveats: 'limits of the data and method',
    details: 'normalized source data, only when format is full',
  },
  formats: ['compact', 'full'],
  schema: PLAYBOOK_OUTPUT_SCHEMA,
});
