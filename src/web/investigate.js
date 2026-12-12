import { client, investigate, liveRunner, recorded, compareSize, reference, ids } from './investigation-agent.js';

const $ = id => document.getElementById(id);
const live = new URLSearchParams(location.search).get('live') === '1';
const form = $('settings');
const money = n => Number.isFinite(n) ? n.toLocaleString('en-US',{style:'currency',currency:'USD'}) : '—';
const gap = n => Number.isFinite(n) ? (n/100).toFixed(2)+'%' : '—';
const time = date => new Date(date).toLocaleString('en-GB',{dateStyle:'medium',timeStyle:'medium',timeZone:'UTC'})+' UTC';
const short = address => address ? address.slice(0,4)+'…'+address.slice(-4) : 'Missing mint';
let request, scheduled, account;
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
const p = text => el('p',text,'muted');
const names = { liquidityUsd:'liquidity', mintAuthority:'mint authority', freezeAuthority:'freeze authority', priceUsd:'price', top10HolderPct:'top ten holder share' };
const fieldName = field => names[field] ?? field.replace(/([A-Z])/g,' $1').toLowerCase();
const box = cls => el('div',null,cls);
function receipt(label,run) {
  if (!run.runId) return el('span',label+' · '+time(run.generatedAt),'muted');
  const link = el('a',label+' · '+time(run.generatedAt));
  link.href = '/dashboard#usage/'+encodeURIComponent(run.runId);
  return link;
}
function action(text, handler, cls = 'button') {
  const button = el('button',text,cls);
  button.type = 'button';
  const error = el('span',null,'muted');
  error.setAttribute('role','alert');
  button.onclick = async () => {
    error.remove();
    button.disabled = true;
    try { await handler(button); }
    catch (e) { error.textContent = e.message; button.after(error); }
    finally { button.disabled = false; }
  };
  return button;
}
function evidence(row) {
  const details = el('details');
  details.append(el('summary','Sources and checks'), p('Solana token address · '+row.tokenAddress));
  for (const [name,data] of [['Exit Check',row.exit],['Token Safety',row.safety],['Pool Move',row.activity]]) {
    if (data === undefined) continue;
    if (!data) { details.append(p(name+' unavailable or unverified.')); continue; }
    const title = p('');
    title.append(receipt(name,data),' · '+data.status);
    const list = el('ul');
    for (const s of data.signals) list.append(el('li',s.severity+' · '+s.title));
    const fields = data.checks.map(c=>fieldName(c.field)+' '+(c.agree === true?'agrees':c.agree === false?'differs':'unknown'));
    details.append(title,list);
    if (fields.length) details.append(p(fields.join(' · ')));
  }
  return details;
}
function sizeComparison(target, result, row) {
  const pair = box('pair');
  for (const [label,run] of [['Original quantity',result.full],['One tenth',result.tenth]]) {
    const {position,exit} = run.summary;
    const pane = box('');
    pane.append(el('strong',label), el('span',Number.isFinite(exit.costBps)?gap(exit.costBps)+' gap':'No quote','gap'),
      p(money(position.notionalUsd)+' listed · '+money(exit.receivedUsd)+' quoted'),
      receipt(reference(run)+' reference',run));
    pair.append(pane);
  }
  target.replaceChildren(el('strong', 'Two new Jupiter quotes for the same token'),pair,
    p(row.safety?.signals.some(s=>s.severity==='critical') ? 'The token warning still applies at either size. It stays excluded.' :
      'Only the sale size changed. Review the token checks separately.'));
}
function detail(row, run) {
  const section = el('section',null,'detail framed');
  const title = box('bar');
  title.append(el('h3',row.pool.baseToken.symbol),el('span',row.decision,'decision '+row.decision));
  section.append(title);
  const pool = row.pool;
  section.append(el('p',pool.ageHours+' hours old · '+money(pool.liquidityUsd)+' in pool · '+money(pool.volume24hUsd)+' traded in 24h','context'));
  for (const issue of row.missing ?? []) section.append(p(issue));
  const flags = row.safety?.signals.filter(s=>['critical','warning'].includes(s.severity)) ?? [];
  section.append(el('p',flags.map(s=>s.title).join(' ') || row.reason || 'No critical token flags returned.'));
  if (row.exit) {
    const {position,exit,lastTradeAt} = row.exit.summary;
    section.append(p((position.tokens?.toLocaleString('en-US',{maximumFractionDigits:3}) ?? 'Unknown quantity')+' tokens · '+
      reference(row.exit)+' listed value '+money(position.notionalUsd)+' · Jupiter quote '+money(exit.receivedUsd)+' in USDC · '+time(row.exit.generatedAt)));
    section.append(p('Size penalty versus a small sale '+gap(exit.sizeSlippageBps)+' · '+(lastTradeAt?'Last trade '+time(lastTradeAt):'Last trade time unknown')));
  } else section.append(p('No verified exit result. The route is unknown.'));
  const conflicts = [...new Set([row.exit,row.safety].flatMap(r=>r?.checks.filter(c=>c.agree===false).map(c=>c.field) ?? []))];
  if (conflicts.length) section.append(p('Sources disagree on '+conflicts.map(fieldName).join(', ')+'. See the checks below.'));
  if (row.activity) {
    const confirmation = row.activity.signals.find(s=>s.id==='onchain_confirmation')?.value;
    const trades = row.activity.summary.trades;
    section.append(el('p','The activity flag prompted a closer look at the last closed hour.'));
    section.append(p((trades?.trades ?? 'Unknown')+' trades observed'+(trades?.complete?'':' in a partial sample')+'. '+
      (Number.isInteger(confirmation?.finalized) ? 'Solana confirmed '+confirmation.finalized+' of '+confirmation.sampled+' sampled transactions as final.' : 'Settlement could not be confirmed.')+
      ' This cannot establish genuine demand.'));
  } else if (row.activity === null) section.append(p('The extra activity check was unavailable.'));
  const actions = box('actions'), compare = box('compare');
  compare.setAttribute('aria-live','polite');
  if (row.exit?.summary.position.tokens && (live || row.pool.baseToken.symbol==='TOWN')) {
    actions.append(action('Try one tenth of the size', async button=>{
      compare.textContent = 'Comparing two quantities…';
      try {
        const result = await compareSize(row,run);
        sizeComparison(compare,result,row);
        button.remove();
      } catch { compare.textContent = 'Comparison unavailable. The original checks are unchanged.'; }
    },'button button-dark'));
  }
  if (row.recheck) {
    const later = row.recheck;
    const earlier = row.safety.signals.find(s=>s.id==='new_market');
    const next = later.signals.find(s=>s.id==='new_market');
    const message = box('compare');
    const organic = later.signals.find(s=>s.id==='organic_activity');
    message.append(el('strong','Safety rechecked · warnings unchanged'),
      p(time(row.safety.generatedAt)+' to '+time(later.generatedAt)),
      p('Pool age rose from '+earlier.value+' to '+next.value+' hours. It was still under 24 hours. Jupiter still reported low organic activity ('+organic.value+'/100).'));
    section.append(message);
  }
  if (scheduled && row.safety && row.decision !== 'Research') {
    actions.append(action('Recheck safety once in 15 min',async button=>{
      await request('/v1/watches',{toolId:ids.safety,arguments:{tokenAddress:row.tokenAddress},intervalMinutes:15,once:true,maxCostMicros:0});
      button.replaceWith(p('Scheduled. Manage this check below.'));
      await refreshWatches();
    }));
  }
  section.append(actions,compare,evidence(row));
  return section;
}

function display(report, run) {
  const {discovery,rows,investigated,incomplete,qualified,sizeUsd} = report;
  const root = $('report'), area = el('section',null,'framed');
  const title = discovery.status==='no_data' && !discovery.summary.scannedPoolCount ? 'No pools returned' : investigated ? qualified+' of '+investigated+' passed the deeper checks' :
    incomplete ? 'Screening incomplete' : rows.length ? 'None passed the first screen' : 'No matching pools';
  const policy = discovery.subject.policy;
  area.append(el('h2',title),p(money(sizeUsd)+' sale · Under '+policy.maxAgeHours+' hours old · At least '+money(policy.minLiquidityUsd)+' in the pool'));
  if (incomplete) area.append(p('Some evidence is missing. An incomplete check cannot qualify a token.'));
  const funnel = box('funnel');
  for (const [n,name] of [[discovery.summary.scannedPoolCount,'pools screened'],[rows.length,'shortlisted'],[investigated,'tokens investigated'],[rows.length-investigated,'skipped']]) {
    const stat = el('span'); stat.append(el('strong',n ?? '—'),name); funnel.append(stat);
  }
  area.append(funnel);
  if (rows.length) area.append(p(rows.filter(r=>r.pool.riskLevel==='low').length+' of '+rows.length+' passed the initial screen. NodeX checks up to two distinct tokens in depth.'));
  const labels = ['Token','Sell quote','Gap','Decision','Main reason'];
  if (rows.length) {
    const header = box('line labels');
    header.append(...labels.map(l=>el('span',l)));
    area.append(header);
  }
  for (const {pool,exit,decision,reason} of rows) {
    const row = box('line');
    const token = box('cell');
    token.append(el('strong',pool.baseToken?.symbol || 'Unknown'),el('small',short(pool.baseToken?.address)));
    const noRoute = exit?.signals.some(s=>s.id==='exit_route'&&s.severity==='critical');
    const fields = [token,el('span',noRoute?'No route':money(exit?.summary.exit.receivedUsd),'cell figure'),
      el('span',gap(exit?.summary.exit.costBps),'cell figure'),el('span',decision,'cell decision '+decision),
      el('span',reason || (decision==='Research'?'Checks agreed.':'Evidence needs review.'),'cell')];
    fields.forEach((f,i)=>f.dataset.label=labels[i]);
    row.append(...fields);
    area.append(row);
  }
  const stamp = p(''); stamp.classList.add('stamp'); stamp.append(receipt('Launch Triage',discovery),live?' · Open a timestamp for its signed receipt.':' · Recorded results. Prices have changed.');
  area.append(stamp,p('Gap compares the quote with listed value. A 3% gap or 2% size penalty triggers review. Critical flags exclude a token. Passing only qualifies it for more research.'));
  root.replaceChildren(area,...rows.filter(r=>r.tokenAddress).map(r=>detail(r,run)));
  if (scheduled && investigated) root.append(p('Rechecks require an active live key. They check token safety once and stop. You can cancel a pending check below.'));
}

async function refreshWatches() {
  const {watches} = await request('/v1/watches');
  const once = watches.filter(w=>w.once && w.toolId===ids.safety);
  $('follow').hidden = !once.length;
  $('watches').replaceChildren();
  for (const w of once) {
    const entry = box('watch');
    const active = w.status==='active';
    const head = box('bar');
    const state = active ? 'Due '+time(w.nextRunAt) : w.lastOutcome || 'Stopped · '+w.pauseReason;
    head.append(el('strong',short(w.arguments.tokenAddress)+' · '+state),action(active?'Cancel':'Remove',async()=>{
      await request('/v1/watches/'+encodeURIComponent(w.id),null,'DELETE');
      await refreshWatches();
    }));
    entry.append(head);
    $('watches').append(entry);
    if (w.lastRunId) {
      const href = el('a','Open safety receipt'); href.href = '/dashboard#usage/'+encodeURIComponent(w.lastRunId);
      try {
        const {diff} = await request('/v1/runs/'+encodeURIComponent(w.lastRunId)+'/diff');
        const changes = [...diff.signals.added.map(s=>'Added '+s.id),...diff.signals.removed.map(s=>'Removed '+s.id),
          ...diff.signals.changed.filter(s=>s.severityChanged).map(s=>s.id+' '+s.from.severity+' to '+s.to.severity)];
        entry.append(p(diff.previousRunId ? (diff.changed?'Changed':'Unchanged')+' since '+time(diff.previousAt)+' · '+diff.riskLevel.from+' to '+diff.riskLevel.to+' · '+changes.join(', ') : 'No prior safety check for comparison.'));
      } catch { entry.append(p('No comparison available.')); }
      entry.append(href);
    }
  }
}
const status = text => $('status').textContent = text;
$('refresh').onclick = () => refreshWatches().catch(e=>status(e.message));
form.onsubmit = async event => {
  event.preventDefault();
  const input = Object.fromEntries([...new FormData(form)].map(([key,value])=>[key,Number(value)]));
  const execute = liveRunner(client('',account,AbortSignal.timeout(60000)));
  $('report').replaceChildren();
  for (const field of form.elements) field.disabled = true;
  try {
    const report = await investigate(input,execute,status);
    display(report,liveRunner(request));
    status('Checked at '+time(report.discovery.generatedAt)+' · $0 charged');
  } catch (e) { status(e.message+' No further checks will run.'); }
  finally { for (const field of form.elements) field.disabled = false; }
};
async function init() {
  if (!live) {
    const {sample} = await import('./investigation-sample.js');
    const run = recorded(sample);
    const report = await investigate({},run);
    report.rows.find(row=>row.tokenAddress===sample.follow.subject.tokenAddress).recheck=sample.follow;
    display(report,run);
    return;
  }
  $('switch').href='/investigate';
  $('switch').textContent='Replay a real check';
  $('mode').textContent='SOLANA / NEW CHECK';
  const guest = client('',{'X-CryptoNode-Client':'dashboard'});
  const {customer} = await guest('/v1/customer/session');
  form.hidden = false;
  if (!customer) {
    $('login').hidden=false;
    for (const field of form.elements) field.disabled = true;
    return;
  }
  const {features} = await guest('/health');
  if (!features.freeRuns || !features.attestations) throw Error('Free signed runs are unavailable here. Try the recorded check.');
  account = {'X-CryptoNode-Client':'dashboard','X-CryptoNode-Account':customer.id};
  request = client('',account);
  scheduled = features.watches;
  form.querySelector('button').disabled=false;
  if (scheduled) await refreshWatches().catch(()=>status('Scheduled checks unavailable.'));
}
init().catch(e=>status(e.message));
