import test from 'node:test';
import assert from 'node:assert/strict';
import { RESEARCH_IDS } from '../src/playbook-desks.mjs';
import { buildPlaybookSkill } from '../src/playbooks/skill.mjs';

process.env.CRYPTONODE_CATALOG = 'playbooks';
const { discoverTools } = await import('../src/discovery.mjs');
const { OFFERED_TOOLS, prepareTool } = await import('../src/registry.mjs');

const questions = {
  check_call: ['Someone called this on Telegram. Am I too late?', 'Check a Pump.fun coin link'],
  second_wave: ['Show launches where buyers came back after a dip', 'Which new pairs have a second wave of buying?'],
  still_in: ['Are the early buyers still holding?', 'Did the dev dump?'],
  price_exit: ['What would I get selling half my bag?', 'Can I scale out in 25% chunks?'],
  replay_trade: ['Why did my balance fall after my trade?', 'Reconcile this swap signature'],
  fee_pools: ['Find active fee earning Meteora pools', 'Which SOL pools are generating fees?'],
  compare_ranges: ['Compare wide and narrow bin ranges', 'Spot vs Curve vs Bid-Ask on DLMM'],
  lp_session: ['Did they leave the pool or reopen?', 'Show this wallet’s Meteora history'],
  reset_or_wait: ['I’m out of range, should I rebalance?', 'Should I recenter my DLMM position?'],
  fees_vs_hold: ['Did my fees outperform just holding?', 'Did LP fees cover impermanent loss?'],
  keep_up: ['If I copied this wallet 30 seconds late', 'Can I follow an LP position fast enough?'],
  trade_or_lp: ['Spot or LP or sit out?', 'Would buying be better than supplying Meteora liquidity?'],
  what_changed: ['What changed since the last check?', 'Rerun and compare my fee pools scan'],
};

test('research questions rank the specific Playbook first with and without the Solana filter', () => {
  assert.deepEqual(Object.keys(questions).map(k => 'pb.solana.' + k).sort(), [...RESEARCH_IDS].sort());
  for (const [key, phrases] of Object.entries(questions)) {
    for (const phrase of phrases) {
      for (const network of ['solana', undefined]) {
        const { playbooks, suggestedWorkflow, results } = discoverTools(phrase, network);
        assert.equal(playbooks[0]?.toolId, 'pb.solana.' + key, phrase);
        assert.ok(playbooks.length <= 5);
        assert.equal(suggestedWorkflow, null);
        assert.deepEqual(results, []);
      }
    }
  }
});

test('exact names and identifiers take precedence, including punctuation and curly apostrophes', () => {
  for (const tool of OFFERED_TOOLS) {
    for (const q of [tool.name, tool.id, tool.id.split('.').at(-1), tool.name.replaceAll('’', "'").replace(/[?,]/g, '')]) {
      assert.equal(discoverTools(q).playbooks[0]?.toolId, tool.id, q);
    }
  }
});

test('existing requests retain their specialized routes', () => {
  for (const [query, key] of Object.entries({
    'JUP 15m': 'market_outlook',
    'trenching': 'launch_triage',
    'Check my wallet for risky approvals': 'wallet_health',
    'Check the USDC peg': 'peg_health',
    'Is this token safe rug check': 'token_safety',
    'Should I swap SOL for this token before buying': 'pre_trade_check',
    'Check my watchlist for token safety': 'token_safety_batch',
    'Can I exit?': 'exit_check',
    'Do I have enough SOL to send to this recipient?': 'transfer_preflight',
    'How much SOL should I send to this recipient?': 'transfer_preflight',
  })) assert.equal(discoverTools(query).playbooks[0]?.toolId, 'pb.solana.' + key, query);
  assert.deepEqual(discoverTools('').playbooks, []);
});

test('every research guide carries a specific use case and a valid free example', () => {
  for (const id of RESEARCH_IDS) {
    const tool = OFFERED_TOOLS.find(t => t.id === id);
    const skill = buildPlaybookSkill(tool, { priceMicros: 0 });
    assert.doesNotMatch(skill, /the task matches the description below/);
    assert.match(skill, /Live runs are free/);
    const description = skill.match(/^description: (.+)$/m)[1];
    assert.ok(description.length <= 1024 && !description.includes(': '), id);
    const example = JSON.parse(skill.match(/^Example arguments: \`(.+)\`$/m)[1]);
    assert.doesNotThrow(() => prepareTool(id, example), id);
  }
});
