import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {createGateway} from '../src/gateway.mjs';
import {GatewayStore} from '../src/gateway-store.mjs';
import {createPayPerUse,parseRateCard} from '../src/pay-per-use.mjs';
import {prepareTool} from '../src/registry.mjs';
import {createSandbox, SANDBOX_WORLD} from '../src/sandbox.mjs';
import {WSOL} from '../src/solana-programs.mjs';
import {address, createChain, receiptMode} from '../src/widget-actions.mjs';
import {exitAmount, renderTrenching} from '../src/widget-trenching.mjs';

const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const playbook = slug => 'pb.solana.' + slug;
async function sample(slug) {
  const id = playbook(slug);
  const args = SANDBOX_WORLD.playbookExamples.find(e => e.toolId === id).arguments;
  const {data} = await prepareTool(id, args).run(createSandbox().clientForRun());
  return data;
}

// Keep the widget test independent of a browser or credentials. Simulate
// controls and insist that every submitted payload passes the actual registry.
function node(tag, className, textContent) {
  const children = [], handlers = {};
  return {
    tag, className, textContent, children, value:'', classList:{add() {}},
    get childElementCount() { return children.length; },
    append(...items) { children.push(...items); },
    replaceChildren(...items) { children.splice(0, children.length, ...items); },
    setAttribute(key, value) { this[key] = value; },
    addEventListener(type, fn) { handlers[type] = fn; },
    click() { handlers.click?.(); },
    select(value) { this.value = value; handlers.change(); },
    setCustomValidity(value) { this.error = value; },
    reportValidity() { return !this.error; },
    all(tag) { return [this, ...children.flatMap(n => n.all(tag))].filter(n => n.tag === tag); },
  };
}

function render(slug, data) {
  const calls = [];
  const action = (label, id, args) => {
    const button = node('button','nx-action',label);
    button.addEventListener('click', () => {
      const input = typeof args === 'function' ? args() : args;
      if (!input) return;
      prepareTool(id, input);
      calls.push({id, input});
    });
    return button;
  };
  const number = value => Number.isFinite(value) ? String(value) : null;
  const root = renderTrenching({
    node, data, action, toolId:playbook(slug), units:number, percent:number,
    address,
    shortAddress:value => value.slice(0,5),
  });
  return {
    root, calls,
    button:label => root.all('button').find(n => n.textContent === label),
    choices:() => root.all('button').filter(n => n.className === 'nx-trench-row'),
    input:() => root.all('input')[0],
  };
}

test('raw and decimal positions round-trip without unsafe floating point conversions', () => {
  for (const value of ['0', '', ' ', '123.4', '1e3', '-10', '1,000', '18446744073709551616', undefined]) {
    assert.equal(exitAmount(value, null), null);
  }
  assert.equal(exitAmount('0.00000001', 7), null);
  assert.equal(exitAmount('.00000001', 8), '1');
  assert.equal(exitAmount('1.23000', 2), '123');
  assert.equal(exitAmount('18446744073.709551615', 9), '18446744073709551615');
  assert.equal(exitAmount('18446744073.709551616', 9), null);
  assert.equal(exitAmount('0001', 0), '1');
});

test('Launch Triage uses the selected mint and never carries over position sizes between pools', async () => {
  const data = await sample('launch_triage');
  const before = structuredClone(data);
  const {root, input, button, calls, choices} = render('launch_triage', data);
  assert.equal(choices().length, 2);
  input().value = '12345';
  const [sort, filter] = root.all('select');
  sort.select('liquidity');
  filter.select('High');
  assert.equal(choices().length, 1);
  assert.equal(input().value, '');
  assert.equal(calls.length, 0);
  const pool = data.summary.shortlist.find(row => row.riskLevel === 'high');
  const tokenAddress = pool.baseToken.address;
  for (const label of ['Check This Call','Token Safety','Who’s Still In?','Find Fee-Paying Pools','Market Outlook']) {
    button(label).click();
  }
  assert.deepEqual(calls.map(c => c.id), ['check_call','token_safety','still_in','fee_pools','market_outlook'].map(playbook));
  assert.equal(calls[0].input.query, tokenAddress);
  assert.ok(calls.slice(1).every(c => c.input.tokenAddress === tokenAddress));
  assert.deepEqual(calls[2].input, {tokenAddress});
  assert.equal(calls[4].input.timeframe, '15m');
  input().value = '0.5';
  button('Price My Exit').click();
  assert.equal(calls.length, 5);
  input().value = '21';
  button('Price My Exit').click();
  assert.deepEqual(calls.at(-1), {id:playbook('price_exit'),input:{tokenAddress,amountRaw:'21'}});
  assert.deepEqual(data,before);
});

test('second wave includes the reason for rejecting a similarly named pool and selects its own mint', async () => {
  const data = await sample('second_wave');
  const {root, button, calls, choices} = render('second_wave', data);
  const rejectedIndex = data.summary.pools.findIndex(row => !row.accepted);
  const rejected = data.summary.pools[rejectedIndex];
  choices()[rejectedIndex].click();
  assert.equal(choices()[rejectedIndex]['aria-pressed'],'true');
  assert.equal(calls.length,0);
  assert.ok(root.all('p').some(n => n.textContent === rejected.reason));
  button('Token Safety').click();
  assert.equal(calls[0].input.tokenAddress,rejected.mint);
});

test('both scans chain every selected action with a free test key and retain the selected asset', async t => {
  const store = new GatewayStore(':memory:', { allowTestKeys: true });
  t.after(() => store.close());
  const {session} = store.createRegisteredAccount({name:'Trench',email:'trench@example.test',passwordHash:'test',monthlyLimit:200});
  const key = store.createIntegrationKey(session.id,{label:'local', mode:'test'});
  const access = Object.fromEntries(['solana','coingecko','jupiter','raydium'].map(name => [name,{name,configured:true,enabled:true}]));
  const sandbox = createSandbox();
  const gateway = createGateway({store,client:sandbox.clientForRun(),access});
  const rateCard = parseRateCard(readFileSync(new URL('../config/rate-card-v1.json',import.meta.url),'utf8'));
  const billing = createPayPerUse({store,gateway,rateCard,sandbox});
  const invoke = async ({arguments:{playbookId:toolId,arguments:args,maxCostMicros,idempotencyKey}}) => {
    assert.equal(maxCostMicros,0);
    const result = await billing.runPlaybook('Bearer '+key.token,idempotencyKey,{toolId,arguments:args,maxCostMicros});
    assert.equal(receiptMode(result.run),'test',toolId);
    assert.equal(result.run.usage.attemptedProviderCalls,0);
    return result;
  };
  const chain = createChain({invoke,unpack:result => result,changed(){}});
  for (const slug of ['launch_triage','second_wave']) {
    const example = SANDBOX_WORLD.playbookExamples.find(e => e.toolId === playbook(slug));
    const start = await invoke({arguments:{playbookId:example.toolId,arguments:example.arguments,maxCostMicros:0,idempotencyKey:crypto.randomUUID()}});
    chain.reset(start);
    const data = start.run.result.data;
    const {button, input, calls, choices} = render(slug, data);
    const entries = data.summary.pools ?? data.summary.shortlist;
    for (const [index, choice] of choices().entries()) {
      choice.click();
      const mint = entries[index].mint ?? entries[index].baseToken.address;
      button('Explain pool move').click();
      const pool = calls.pop();
      assert.deepEqual(pool.input, {poolAddress:entries[index].poolAddress,lookbackHours:6});
      await chain.execute(chain.prepare(pool.id,pool.input));
      assert.equal(chain.current.run.toolId,playbook('pool_move_explain'));
      assert.equal(chain.current.run.result.data.subject.poolAddress,entries[index].poolAddress);
      chain.back();
      input().value = '10000000000';
      for (const label of ['Check This Call','Token Safety','Who’s Still In?','Find Fee-Paying Pools','Market Outlook','Price My Exit']) {
        button(label).click();
        const call = calls.pop();
        await chain.execute(chain.prepare(call.id,call.input));
        assert.equal(chain.current.run.toolId,call.id);
        const follow = chain.current.run.result.data;
        assert.equal(follow.subject.tokenAddress, mint, label);
        assert.ok(['partial','complete','no_data'].includes(follow.status), label);
        if (label === 'Price My Exit') assert.deepEqual(follow.summary.quotes.map(q => q.percent), [25,50,100]);
        if (slug === 'second_wave' && label === 'Market Outlook') assert.equal(follow.status, 'no_data');
        if (mint === BONK && label === 'Who’s Still In?') assert.equal(follow.status,'complete');
        chain.back();
        assert.equal(chain.current.run.id,start.run.id);
      }
    }
  }
});

test('a ticker requires explicit selection and offers only an identity check', () => {
  const data = {status:'partial', subject:{query:'BONK'}, summary:{resolution:'unresolved',
    candidates:[{label:'BONK',mint:BONK},{label:'BONK',mint:JUP}]}};
  const {button, choices, calls} = render('check_call',data);
  assert.equal(button('Check This Call'),undefined);
  choices()[1].click();
  assert.equal(button('Token Safety'),undefined);
  assert.equal(calls.length,0);
  button('Check This Call').click();
  assert.deepEqual(calls,[{id:playbook('check_call'),input:{query:JUP}}]);
});

test('holder, safety, call and price results preserve validated sizes and allow wallet delay research', async () => {
  for (const slug of ['check_call','token_safety','still_in','price_exit']) {
    const data = await sample(slug);
    const {button, input, calls} = render(slug,data);
    if (data.subject.amountRaw) assert.equal(exitAmount(input().value,5),data.subject.amountRaw);
    input().value = '2.5';
    button('Price My Exit').click();
    assert.equal(calls[0].input.amountRaw,'250000');
    assert.equal(calls[0].input.tokenAddress, BONK);
    if (slug === 'still_in') {
      button('Test a 60s delay').click();
      assert.deepEqual(calls[1].input, {mode:'trader',tokenAddress:BONK,walletAddress:data.subject.walletAddress,delaySeconds:60});
    }
  }
  const conflict = await sample('price_exit');
  conflict.checks.find(c => c.field === 'decimals').agree = false;
  assert.equal(render('price_exit',conflict).input().value,conflict.subject.amountRaw);
});

test('timeframes send one identifier and hide unsupported 15m for native BTC and aggregated coins', () => {
  for (const subject of [{coinId:'bitcoin',network:'bitcoin'},{coinId:'dogecoin',market:'aggregated'},
    {coinId:'jupiter-exchange-solana',tokenAddress:JUP}, {tokenAddress:WSOL}]) {
    const {button,calls} = render('market_outlook',{subject,summary:{timeframe:'4h'}});
    assert.equal(Boolean(button('15m')),Boolean(subject.tokenAddress));
    assert.equal(button('4h').disabled, true);
    button('1d').click();
    assert.deepEqual(calls, [{id:playbook('market_outlook'),input:subject.tokenAddress
      ? {tokenAddress:subject.tokenAddress,timeframe:'1d'} : {coinId:subject.coinId,timeframe:'1d'}}]);
  }
  const sol = render('token_safety',{subject:{tokenAddress:WSOL},summary:{}});
  assert.equal(sol.button('Price My Exit'),undefined);
  assert.equal(sol.button('Check This Call'),undefined);
  assert.equal(sol.button('Who’s Still In?'),undefined);
  assert.equal(render('token_safety',{subject:{tokenAddress:'invalid'},summary:{}}).root,null);
});
