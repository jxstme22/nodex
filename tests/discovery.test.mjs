import './helpers/skills-catalog.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverTools } from '../src/discovery.mjs';

test('discovery ranks token security and holder tools for due diligence', () => {
  const result = discoverTools('research token security and holder concentration on Solana');
  assert.equal(result.suggestedWorkflow, 'token_due_diligence');
  assert.ok(result.results.some((item) => item.toolId === 'cn.solana.holder_snapshot'));
  assert.ok(result.playbooks.some((item) => item.toolId === 'pb.solana.token_safety'));
});

test('discovery never offers raw source tools, which TracePier does not sell', () => {
  for (const query of ['token info price pools holders', 'top pools megafilter search', 'jupiter price lend raydium kamino stake']) {
    const { results, playbooks } = discoverTools(query);
    assert.ok([...results, ...playbooks].every((item) => item.class !== 'source'), query);
  }
});

test('discovery finds network pool tools', () => {
  const result = discoverTools('find top Solana pools by liquidity and volume');
  assert.equal(result.suggestedWorkflow, 'solana_pool_scout');
  assert.ok(result.results.some((item) => item.toolId === 'cn.solana.new_pool_screen'));
});
