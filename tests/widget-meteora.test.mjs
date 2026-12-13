import assert from 'node:assert/strict';
import test from 'node:test';
import { DLMM_PLAYBOOKS } from '../src/playbooks/dlmm.mjs';
import { LP_HISTORY_PLAYBOOKS } from '../src/playbooks/lp-history.mjs';
import { WALLET_TAPE_PLAYBOOKS } from '../src/playbooks/wallet-tape.mjs';
import { createSandbox } from '../src/sandbox.mjs';
import { pubkeyBytes } from '../src/solana-programs.mjs';
import { renderMeteora } from '../src/widget-meteora.mjs';

const [scan, ranges, reset, trade] = DLMM_PLAYBOOKS;
const [session, fees] = LP_HISTORY_PLAYBOOKS;
const keepUp = WALLET_TAPE_PLAYBOOKS.find(pb => pb.id === 'pb.solana.keep_up');
async function run(pb, args = pb.examples[0]) {
  return (await pb.prepare(args)(createSandbox().clientForRun())).data;
}

// A small DOM port exercises the real local handlers and action factories.
// Validate every follow-up with the actual Playbook's input reader.
function mount(data) {
  const elements = [];
  function node(tag, className, value) {
    const el = {
      tag, className, children: [], textContent: value, value: '', events: {},
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = nodes; },
      setAttribute(key, val) { this[key] = val; },
      setCustomValidity(message) { this.error = message; },
      addEventListener(type, handler) { this.events[type] = handler; },
      get valueAsNumber() { return Number(this.value); },
      reportValidity() {
        if (this.type === 'text') return this.value && !this.error;
        return this.value !== '' && this.value >= this.min && this.value <= this.max &&
          (this.step === 'any' || Number.isInteger(this.valueAsNumber));
      },
    };
    elements.push(el);
    return el;
  }
  const root = renderMeteora({
    data, node, toolId: data.playbook.id,
    action(label, id, args) { return Object.assign(node('button', 'nx-action', label), {id, args}); },
    address: value => typeof value === 'string' && pubkeyBytes(value) ? value : null,
    usd: String, shortAddress: String, units: String, percent: String,
  });
  const input = name => elements.find(el => el.name === name);
  const select = name => elements.find(el => el['aria-label'] === name);
  function request(pb) {
    const control = elements.find(el => el.id === pb.id);
    assert.ok(control, 'Missing action for ' + pb.name);
    const args = typeof control.args === 'function' ? control.args() : control.args;
    if (args) assert.doesNotThrow(() => pb.prepare(args));
    return args;
  }
  return { root, request, input, select, elements };
}

test('Meteora explorer filters and selects by pool address. Valid edits flow into both comparisons.', async () => {
  const data = structuredClone(await run(scan));
  const [pool] = data.summary.pools;
  const second = { ...pool, poolAddress: pool.tokenAddress, exit: { status: 'no_route' }, twoWayWindows: 0 };
  data.summary.pools.push(second);
  const initial = structuredClone(data);
  const { request, select, input, elements } = mount(data);
  const [firstButton, secondButton] = elements.filter(el => el.tag === 'button' && el.className === 'nx-lp-row');
  secondButton.events.click();
  assert.equal(request(trade).poolAddress, second.poolAddress);
  input('wallet').value = 'invalid_wallet';
  assert.equal(request(session), null);
  input('wallet').value = session.examples[0].wallet;
  assert.deepEqual(request(session), { ...session.examples[0], pool: second.poolAddress });
  const filter = select('Filter verified pools');
  filter.value = 'quote';
  filter.events.change();
  assert.equal(firstButton['aria-pressed'], 'true');
  assert.ok(secondButton.hidden);
  assert.equal(request(session).pool, pool.poolAddress);
  const scenario = { capitalSol: 5, widthPct: 0.2, movePct: 4.5, costBps: 0 };
  for (const [field, value] of Object.entries(scenario)) input(field).value = value;
  assert.deepEqual(request(ranges), { poolAddress: pool.poolAddress, ...scenario });
  assert.deepEqual(request(trade), request(ranges));
  assert.deepEqual(request(scan), { capitalSol: 5, limit: data.subject.limit });
  input('movePct').value = 100;
  assert.equal(request(ranges), null);
  input('capitalSol').value = '';
  assert.equal(request(scan), null);
  assert.deepEqual(data, initial);
});

test('A token with no matching pool can launch an explicit bounded scan without the token filter', async () => {
  const data = await run(scan, { tokenAddress: session.examples[0].wallet, capitalSol: 1.75, limit: 2 });
  assert.equal(data.status, 'no_data');
  const unfiltered = mount(data).request(scan);
  assert.deepEqual(unfiltered, { capitalSol: 1.75, limit: 2 });
  assert.equal((await run(scan, unfiltered)).status, 'complete');
});

test('Discover, compare, and change decision using the same pool. Local gains use the settled budget.', async () => {
  const start = mount(await run(scan));
  start.input('capitalSol').value = 5;
  const view = await run(ranges, start.request(ranges));
  const { select, request, input, elements } = mount(view);
  const recorded = structuredClone(view);
  const table = elements.find(el => el.tag === 'tbody');
  input('capitalSol').value = 8;
  input('capitalSol').events.input();
  const basis = select('Compare in SOL');
  basis.value = 'change';
  basis.events.change();
  assert.ok(Math.abs(Number(table.children[0].children[1].title.split(' ')[0]) - (view.summary.ranges[0].downSol - 5)) < 1e-9);
  const decision = await run(trade, request(trade));
  assert.equal(decision.summary.capitalSol, 8);
  assert.equal(decision.subject.poolAddress, view.subject.poolAddress);
  assert.equal(mount(decision).request(ranges).capitalSol, 8);
  assert.deepEqual(view, recorded);
});

test('Position inventory and hypothetical bin ranges are mutually exclusive for reset scenarios', async () => {
  const example = await run(reset);
  const checked = mount(example).request(reset);
  assert.equal(checked.lowerBin, example.subject.lowerBin);
  assert.equal(checked.upperBin, example.subject.upperBin);
  assert.equal(checked.capitalSol, example.subject.capitalSol);
  const data = structuredClone(example);
  const positionAddress = data.summary.pools[0].tokenAddress;
  data.subject = { poolAddress: data.subject.poolAddress, positionAddress };
  const view = mount(data);
  assert.equal(view.input('capitalSol'), undefined);
  assert.deepEqual(view.request(reset), { poolAddress: data.subject.poolAddress, positionAddress, widthPct: 2, movePct: 10, costBps: 100 });
});

test('LP history links to the same wallet and position, respects replay limits and keeps the LP delay mode', async () => {
  const example = await run(session, { ...session.examples[0], limit: 12 });
  const view = mount(example);
  const original = view.request(fees);
  assert.deepEqual(original, { ...session.examples[0], limit: 12 });
  assert.equal((await run(fees, original)).summary.comparison.comparable, true);
  assert.equal(view.request(keepUp).limit, 8);
  const selected = view.select('Position for the next check');
  selected.value = '0';
  selected.events.change();
  const { pool, position } = example.summary.positions[0];
  assert.deepEqual(view.request(fees), { ...original, pool, position });
  assert.ok(!view.elements.some(el => el.id === reset.id), 'do not reset a closed position');
  view.input('delaySeconds').value = 0.5;
  assert.equal(view.request(keepUp), null);
  view.input('delaySeconds').value = 90;
  const args = view.request(keepUp);
  assert.deepEqual(args, { walletAddress: original.wallet, mode: 'lp', poolAddress: pool, positionAddress: position, limit: 8, delaySeconds: 90 });
  const delayed = await run(keepUp, args);
  assert.ok(delayed.summary.delays.some(entry => entry.seconds === 90));
  assert.deepEqual(mount(delayed).request(session), { ...original, pool, position, limit: 8 });
});

test('Workbench ignores trader delays, unavailable evidence and mismatched pool subjects', async () => {
  const view = await run(ranges);
  assert.equal(mount({ ...view, status: 'failed' }).root, null);
  assert.equal(mount({ ...view, status: 'no_data' }).root, null);
  assert.equal(mount({ ...view, subject: { poolAddress: view.summary.pools[0].tokenAddress } }).root, null);
  assert.equal(mount({ ...view, playbook: { id: keepUp.id }, subject: { mode: 'trader' } }).root, null);
});
