import { client, scoutPools, inspectPool, investigate, liveRunner, recorded, compareSize, reference, ids } from './investigation-agent.js';

const $ = id => document.getElementById(id);
const live = new URLSearchParams(location.search).get('live') === '1';
const trench = live && new URLSearchParams(location.search).get('mode') === 'trench';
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
  if (rows.length) area.append(p(rows.filter(r=>r.pool.riskLevel==='low').length+' of '+rows.length+' passed the initial screen. TracePier checks up to two distinct tokens in depth.'));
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

function facts(entries) {
  const list = el('dl',null,'pool-facts');
  for (const [name,value] of entries) {
    const item = box('');
    item.append(el('dt',name),el('dd',value ?? '—'));
    list.append(item);
  }
  return list;
}
const briefUsd = value => Number.isFinite(value) && Math.abs(value)>=1000
  ? value.toLocaleString('en-US',{style:'currency',currency:'USD',notation:'compact',maximumFractionDigits:2,minimumFractionDigits:0})
  : money(value);
const pct = value => Number.isFinite(value) ? value.toLocaleString('en-US',{maximumFractionDigits:2})+'%' : '—';
const multiple = value => Number.isFinite(value) ? value+'×' : '—';
const pair = (a,b) => (a ?? '—')+' / '+(b ?? '—');

function renderPoolEvidence(row) {
  const {safety,activity,exit} = row;
  const {holders,authorities,jupiter,lpLock} = safety?.summary ?? {};
  const {trades,liquidity,window:period} = activity?.summary ?? {};
  const quote = exit?.summary.exit;
  const details = box('pool-reading');
  const warnings = [safety,activity,exit].flatMap(run=>run?.signals.filter(s=>['critical','warning'].includes(s.severity)) ?? []);
  const checks = [safety,exit,...(activity===undefined?[]:[activity])];
  const incomplete = checks.filter(run=>run?.status !== 'complete').length;
  details.append(el('h3','Token and sale checks'));
  if (activity===undefined) details.append(p('This pool opened during the current hour. Check back after the hour closes for trade flow.'));
  if (incomplete) details.append(p(incomplete+' of '+checks.length+' checks incomplete. Missing figures are shown as dashes.'));
  const warning = warnings.find(s=>s.severity==='critical') ?? warnings[0];
  if (warning) details.append(el('p',warning.title,'decision Review'));
  details.append(facts([
    ['Jupiter sell quote',money(quote?.receivedUsd)],['Quote gap',gap(quote?.costBps)],
    ['Top 10 holders',pct(holders?.top10Pct)],['Jupiter organic score',Number.isFinite(jupiter?.organicScore)?jupiter.organicScore+'/100':null],
    ['Mint authority',authorities?.mint],['Freeze authority',authorities?.freeze],
    ['Locked liquidity',pct(lpLock?.lockedPct)],['Lock coverage',pct(lpLock?.coveragePct)],
  ]));
  if (quote?.route?.length) details.append(p('Quote for '+money(exit.summary.position?.notionalUsd)+' of the token across '+quote.route.join(', ')+'. Routes may use other pools.'));
  else details.append(p('No verified sale route shown. No funds moved.'));
  const first = Date.parse(jupiter?.firstPoolCreatedAt);
  if (Number.isFinite(first)) {
    const hours = (Date.parse(row.pool.createdAt)-first)/3600000;
    details.append(p('Jupiter first saw a pool for this token on '+time(first)+'.'+(hours>=1?' That was about '+Math.round(hours)+' hours before this pool opened.':'')));
  }
  details.append(p('Lock checks cover measured Raydium and Meteora DAMM v2 pools for the token. Top holders can include exchange and pool accounts.'));
  if (trades && period) {
    details.append(el('h3','Selected pool · last closed hour'));
    details.append(p(time(period.startInclusive)+' to '+time(period.endExclusive)+' · '+(trades.complete?'Reported trades':'Partial trade sample')+' · up to 50 events per source.'));
    details.append(facts([
      ['Trades seen',trades.trades],['Buy volume',briefUsd(trades.buyUsd)],['Sell volume',briefUsd(trades.sellUsd)],
      ['Largest trade share',pct(trades.largestTradeSharePct)],
      ['Liquidity added',briefUsd(liquidity?.addedUsd)],['Liquidity removed',briefUsd(liquidity?.removedUsd)],
    ]));
  }
  details.append(evidence(row));
  return details;
}

function displayScan(discovery,sizeUsd) {
  const {scannedPoolCount,shortlist} = discovery.summary;
  const area = box('framed');
  const heading = box('bar');
  heading.append(el('h2',shortlist.length+' shortlisted · '+(scannedPoolCount ?? '—')+' pools scanned'),receipt('Launch Triage',discovery));
  area.append(heading);
  if (!shortlist.length) {
    area.append(p('No pools matched this sample. Try a longer window or a lower minimum.'));
  } else {
    const focus = form.elements.focus.selectedOptions[0].textContent;
    const sample = {m5_trending:'5-minute trending',pool_created_at_desc:'newest',reserve_in_usd_desc:'largest by reserves'};
    area.append(p(focus+' · CoinGecko’s first page ('+(sample[discovery.subject.policy.sort] ?? '24-hour trade count')+'). A new pool can trade an older token. A high rank can still carry high risk.'));
    const help = el('details');
    help.append(el('summary','How to read the figures'),p('Traders are addresses, and one person can use many. Buys and sells are trades in the last 5 minutes. Buyers and sellers are the addresses behind them. Dashes mean data is unavailable.'),
      p('Pace compares the last 5 minutes of volume with an average 5 minutes in the preceding 55. A small baseline can inflate it. Pools under an hour old have no pace. Reported reserves do not guarantee a sale.'));
    area.append(help);
    if (discovery.status!=='complete') area.append(p('Partial scan. Some fields or checks were unavailable.'));
  }
  const root = $('report');
  root.replaceChildren(area);
  for (const pool of shortlist) {
    const a = pool.activity ?? {};
    const card = el('article',null,'framed detail');
    const title = box('bar');
    const name = pool.name || pool.baseToken?.symbol || short(pool.poolAddress);
    title.append(el('h3',pool.rank+'. '+name),el('span','Initial risk · '+pool.riskLevel,'pool-risk risk-'+pool.riskLevel));
    const age = pool.ageHours < 1 ? Math.round(pool.ageHours*60)+' min' : pool.ageHours.toFixed(1)+' h';
    card.append(title,p((pool.dex || 'Unknown exchange')+' · Opened '+age+' ago · '+briefUsd(pool.liquidityUsd)+' in pool'));
    card.append(facts([
      ['Traders · 5 min',a.traders5m],['Volume · 5 min',briefUsd(a.volume5mUsd)],['Volume pace',multiple(a.volumePace)],['Price · 5 min',pct(a.priceChange5mPct)],
      ['Buys / buyers',pair(a.buys5m,a.buyers5m)],['Sells / sellers',pair(a.sells5m,a.sellers5m)],
      ['Volume · 1 h',briefUsd(a.volume1hUsd)],['Volume · 24 h',briefUsd(pool.volume24hUsd)],
    ]));
    if (a.traders5m===0) card.append(el('p','No traders reported in the last 5 minutes. Check whether a sale is possible.','decision Review'));
    const flags = pool.signals.filter(s=>['critical','warning','unknown'].includes(s.severity));
    for (const flag of flags) {
      const title = flag.id==='top10_holder_concentration' && Number.isFinite(flag.value)
        ? 'The top 10 holders account for '+pct(flag.value)+' of reported supply.' : flag.title;
      card.append(el('p',title,flag.severity==='critical'?'decision Excluded':'muted'));
    }
    const addresses = el('details');
    addresses.append(el('summary','Pool and token addresses'),p('Pool · '+pool.poolAddress),p('Base token · '+(pool.baseToken?.address ?? 'Unknown')),p('Quote token · '+(pool.quoteToken?.address ?? 'Unknown')));
    card.append(addresses);
    if (pool.baseToken?.address) {
      const controls = box('actions');
      const results = box('');
      results.setAttribute('aria-live','polite');
      const check = action('Inspect pool',async button=>{
        button.textContent='Checking…';
        try {
          const run = liveRunner(client('',account,AbortSignal.timeout(60000)));
          const row = await inspectPool(discovery,pool.poolAddress,sizeUsd,run);
          results.replaceChildren(renderPoolEvidence(row));
          button.textContent='Check again';
        } catch (error) {
          results.replaceChildren();
          button.textContent='Retry check';
          throw error;
        }
      });
      check.setAttribute('aria-label','Inspect '+name+' on '+(pool.dex || 'Solana'));
      controls.append(check,p('Up to 3 Playbooks · '+money(sizeUsd)+' test sale · $0 charged'));
      card.append(controls,results);
    }
    root.append(card);
  }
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
  const input = Object.fromEntries([...new FormData(form)]
    .filter(([key,value])=>value !== '' && !form.elements.namedItem(key).closest('[hidden]'))
    .map(([key,value])=>[key,['dexId','focus'].includes(key) ? value : Number(value)]));
  if (input.focus==='pace' && input.maxAgeHours <= 1) {
    status('Choose a window longer than one hour to measure volume pace.');
    return;
  }
  const execute = liveRunner(client('',account,AbortSignal.timeout(60000)));
  $('report').replaceChildren();
  for (const field of form.elements) field.disabled = true;
  try {
    if (trench) {
      status('Looking for new pools and checking token permissions…');
      const discovery = await scoutPools(input,execute);
      displayScan(discovery,input.sizeUsd);
      status('Scanned at '+time(discovery.generatedAt)+' · $0 charged');
      return;
    }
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
  if (trench) {
    document.title='Find new pools · TracePier';
    $('mode').textContent='SOLANA / TRENCHING';
    $('scout').href='/investigate?live=1';
    $('scout').textContent='Compare sales';
    document.querySelector('.intro h1').textContent='Find new pools';
    document.querySelector('.intro > p').textContent='See where trading is picking up on Solana. Pick a pool to check the token, review trades and test a sale at your size. No money moves.';
    form.classList.add('trench');
    for (const label of form.querySelectorAll('[data-trench]')) label.hidden=false;
    form.elements.maxAgeHours.value='24';
    form.elements.focus.onchange = () => {
      const pace = form.elements.focus.value === 'pace';
      form.elements.maxAgeHours.options[0].disabled=pace;
      if (pace && form.elements.maxAgeHours.value==='1') form.elements.maxAgeHours.value='6';
    };
    form.querySelector('button').textContent='Scan pools';
    $('login').querySelector('a').href='/login?tool=trench';
  }
  const guest = client('',{'X-TracePier-Client':'dashboard'});
  const {customer} = await guest('/v1/customer/session');
  form.hidden = false;
  if (!customer) {
    $('login').hidden=false;
    for (const field of form.elements) field.disabled = true;
    return;
  }
  const {features} = await guest('/health');
  if (!features.freeRuns || !features.attestations) throw Error('Free signed runs are unavailable here. Try the recorded check.');
  account = {'X-TracePier-Client':'dashboard','X-TracePier-Account':customer.id};
  request = client('',account);
  scheduled = !trench && features.watches;
  form.querySelector('button').disabled=false;
  if (scheduled) await refreshWatches().catch(()=>status('Scheduled checks unavailable.'));
}
init().catch(e=>status(e.message));
