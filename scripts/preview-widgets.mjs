// Disposable MCP Apps host. No .env, provider requests, wallet or production login.
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The registry reads .env relative to its own file at import time. Import the
// candidate from a disposable copy, with only its public configuration.
const root = fileURLToPath(new URL('../', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'tracepier-widgets-'));
process.on('exit', () => rmSync(work, {recursive:true, force:true}));
process.once('SIGINT', () => process.exit());
process.once('SIGTERM', () => process.exit());
for (const name of ['src','package.json','config/rate-card-v1.json']) {
  cpSync(join(root, name), join(work, name), {recursive:true, filter:p => p !== join(root, 'src/web/media')});
}
symlinkSync(join(root, 'node_modules'), join(work, 'node_modules'), 'junction');
process.env.TRACEPIER_CATALOG = 'playbooks';
const load = name => import(pathToFileURL(join(work, 'src', name + '.mjs')));
const { GatewayStore } = await load('gateway-store');
const { createGateway } = await load('gateway');
const { createPayPerUse, parseRateCard } = await load('pay-per-use');
const { createAttestor } = await load('attestations');
const { createSandbox, SANDBOX_WORLD } = await load('sandbox');
const { handleMcpHttp } = await load('mcp-http');
const { createMcpTasks } = await load('mcp-tasks');
const { createEventFeed } = await load('mcp-events');
const { RUN_CARD_HTML } = await load('mcp-apps');
const { OFFERED_TOOLS } = await load('registry');

const store = new GatewayStore(':memory:', { allowTestKeys: true });
const { session } = store.createRegisteredAccount({ name:'Widget preview', email:'local@example.test', passwordHash:'disabled', monthlyLimit:1000 });
const key = store.createIntegrationKey(session.id, {mode:'test'});
const sandbox = createSandbox();
const access = Object.fromEntries(['solana','coingecko','raydium','jupiter'].map(name => [name, {name, enabled:true, configured:true}]));
const gateway = createGateway({ store, client:sandbox.clientForRun(), access });
const rateCard = parseRateCard(readFileSync(join(work,'config/rate-card-v1.json'),'utf8'));
const attestor = createAttestor();
const billing = createPayPerUse({ store, gateway, sandbox, rateCard, attestor });
const deps = { authorization:'Bearer ' + key.token, catalog:'playbooks', billing };
const tasks = createMcpTasks({store});
const research = {
  ...deps, listTools:() => OFFERED_TOOLS,
  eventFeed:createEventFeed(store,attestor),
  authorizeResearch:() => store.authorize(deps.authorization,'playbooks:run'),
  // Slow only the demo so progress and cancellation can be tried with fast fixtures.
  researchTasks:{...tasks, create(owner, plan) {
    return tasks.create(owner, {...plan, async runStep(step, context) {
      await wait(1350, undefined, {signal:context.signal});
      return plan.runStep(step, context);
    }});
  }},
};
const methods = new Set(['server/discover','skills/list','skills/get','resources/read','tools/list',
  'tools/call','tasks/get','tasks/cancel','tasks/update','events/list','events/poll']);
function researchRequest(origin, {method, id, params = {}}) {
  if (!methods.has(method) || !Number.isSafeInteger(id)) throw new Error('Invalid request');
  const version = '2026-07-28';
  const headers = { accept:'application/json, text/event-stream', 'content-type':'application/json',
    'mcp-protocol-version':version, 'mcp-method':method };
  if (method === 'tools/call') {
    if (params.name === 'run_playbook') {
      const example = SANDBOX_WORLD.playbookExamples.find(p => p.toolId === 'pb.solana.token_safety');
      params.arguments = {playbookId:example.toolId,arguments:example.arguments,idempotencyKey:params.arguments.idempotencyKey};
    } else if (params.name !== 'investigate_wallets') throw new Error('Unknown research tool');
    params.arguments = {...params.arguments, expectedMode:'test', maxCostMicros:0};
    headers['mcp-name'] = params.name;
  }
  if (method.startsWith('tasks/')) headers['mcp-name'] = params.taskId;
  if (method === 'events/poll') headers['mcp-name'] = params.name;
  if (method === 'resources/read') headers['mcp-name'] = params.uri;
  params._meta = {
    'io.modelcontextprotocol/protocolVersion':version,
    'io.modelcontextprotocol/clientInfo':{name:'tracepier-local', version:'1'},
    'io.modelcontextprotocol/clientCapabilities':{extensions:{
      'io.modelcontextprotocol/skills':{}, 'io.modelcontextprotocol/tasks':{}, 'io.modelcontextprotocol/events':{},
    }},
  };
  return new Request(origin+'/mcp', {method:'POST', headers, body:JSON.stringify({jsonrpc:'2.0', id, method, params})});
}
const examples = SANDBOX_WORLD.playbookExamples.map(({ toolId, arguments:args }) => ({
  name:OFFERED_TOOLS.find(t => t.id === toolId)?.name ?? toolId,
  id:toolId, args:toolId==='pb.solana.launch_triage' ? {...args, focus:'traders5m'} : args,
}));
const page = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>TracePier · Local widget preview</title>
<style>
  *{box-sizing:border-box}body{max-width:700px;margin:28px auto;padding:0 16px;background:#fafafa;color:#171717;font:14px system-ui}
  a{color:inherit;text-underline-offset:3px}
  header,nav{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:0 2px 14px} header{justify-content:space-between}
  strong{font-size:17px}span{color:#626262;font-size:13px}button,select{font:inherit;color:inherit;padding:8px 11px;border:1px solid #ddd;border-radius:8px;background:white;cursor:pointer;max-width:100%}
  select{flex:1;min-width:128px;appearance:none;padding-inline-end:32px;
    background-image:linear-gradient(45deg,transparent 42%,#575757 42% 58%,transparent 58%),linear-gradient(-45deg,transparent 42%,#575757 42% 58%,transparent 58%);
    background-repeat:no-repeat;background-size:5px 5px;background-position:right 17px center,right 13px center}
  @media(forced-colors:active){select{appearance:auto;background-image:none;padding-inline-end:8px}}
  button[aria-pressed=true]{color:white;background:#171717;border-color:#171717}
  iframe{width:100%;border:none;display:block}p{margin:8px 2px}
  @media(max-width:500px){body{padding:0 6px;margin:16px auto}nav select{flex-basis:100%}}
</style>
<header><strong>TracePier</strong><a href="/research">Skills &amp; research</a><span>Local sandbox · Sample data · $0</span></header>
<nav><button data-id="launch_triage">Trenching Terminal</button><button data-id="fee_pools">Meteora LP Workbench</button>
<select aria-label="Choose a Playbook"></select></nav><p role="status"></p><main></main>
<script type="module">
const examples = ${JSON.stringify(examples).replaceAll('<','\\u003c')};
const select = document.querySelector('select');
const note = document.querySelector('p');
let seq=0;
for(const e of examples) select.add(new Option(e.name,e.id));
function mount(example){
  note.textContent='';
  const frame=document.createElement('iframe');
  frame.sandbox='allow-scripts';
  frame.title='TracePier Playbook';
  frame.src='/frame';
  frame.height=340;
  document.querySelector('main').replaceChildren(frame);
  select.value=example.id;
  for(const button of document.querySelectorAll('button'))button.setAttribute('aria-pressed',example.id.endsWith('.'+button.dataset.id));
  const post = msg=>frame.contentWindow?.postMessage({jsonrpc:'2.0',...msg},'*');
  async function call(params){
    const r=await fetch('/call',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++seq,method:'tools/call',params})});
    if(!r.ok) throw Error();
    const body=await r.json();
    if(!body.result)throw Error();
    return body.result;
  }
  const copyOnly=new URLSearchParams(location.search).has('copy');
  window.onmessage=async ({data:m,origin,source})=>{
    if(origin!=='null'||!source||source!==frame.contentWindow||m?.jsonrpc!=='2.0')return;
    if(m.method==='ui/initialize')post({id:m.id,result:{protocolVersion:m.params.protocolVersion,hostInfo:{name:'Local TracePier preview',version:'1'},hostContext:{},hostCapabilities:copyOnly?{}:{serverTools:{}}}});
    if(m.method==='ui/notifications/size-changed'&&Number.isFinite(m.params.height))frame.height=Math.min(4800,Math.max(140,m.params.height));
    if(m.method==='ui/notifications/initialized'){
      const guard=example.id==='pb.solana.guard';
      const args=guard?example.args:{playbookId:example.id,arguments:example.args};
      try {
        const result=await call({name:guard?'guard_action':'run_playbook',arguments:{...args,maxCostMicros:0,idempotencyKey:crypto.randomUUID()}});
        post({method:'ui/notifications/tool-result',params:result});
      } catch { if(frame.isConnected)note.textContent='Restart the local preview and try again.'; }
    }
    if(m.method==='tools/call'&&!copyOnly){
      try {post({id:m.id,result:await call(m.params)})}
      catch {post({id:m.id,error:{code:-32000,message:'Check failed.'}})}
    }
  };
}
function open(){
  const id='pb.solana.'+location.hash.slice(1);
  mount(examples.find(e=>e.id===id)??examples.find(e=>e.id==='pb.solana.launch_triage'));
}
for(const button of document.querySelectorAll('button'))button.onclick=()=>location.hash.slice(1)===button.dataset.id?open():location.hash=button.dataset.id;
select.onchange=()=>location.hash=select.value.slice(10);
window.onhashchange=open;
open();
</script></html>`;

const server = createServer(async (req,res) => {
  const origin = 'http://127.0.0.1:' + server.address().port;
  res.setHeader('cache-control','no-store');
  if (req.headers.host !== new URL(origin).host) return res.writeHead(403).end();
  if (req.method === 'GET' && req.url === '/frame') {
    return res.writeHead(200,{'content-type':'text/html; charset=utf-8','content-security-policy':
      "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'"}).end(RUN_CARD_HTML);
  }
  if (req.method === 'GET' && ['/', '/research'].includes(req.url.split('?')[0])) {
    const html = req.url.startsWith('/research') ? readFileSync(join(root,'scripts/research-preview.html')) : page;
    return res.writeHead(200,{'content-type':'text/html; charset=utf-8','content-security-policy':
      "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'"}).end(html);
  }
  if (req.method !== 'POST' || !['/call','/research/mcp'].includes(req.url) || req.headers.origin !== origin || req.headers['content-type'] !== 'application/json') return res.writeHead(403).end();
  try {
    let body='';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      body+=chunk;
      if (body.length>65536) return res.writeHead(413).end();
    }
    const message=JSON.parse(body);
    if (req.url === '/research/mcp') {
      const reply = await handleMcpHttp(researchRequest(origin,message),research);
      return res.writeHead(reply.status,{'content-type':'application/json'}).end(await reply.text());
    }
    if (message.method!=='tools/call'||!['run_playbook','guard_action'].includes(message.params?.name)||message.params.arguments?.maxCostMicros!==0) return res.writeHead(400).end();
    const reply = await handleMcpHttp(new Request(origin+'/mcp', {method:'POST',body,headers:{
      'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':'2025-11-25',
    }}),deps);
    res.writeHead(reply.status,{'content-type':'application/json'}).end(await reply.text());
  } catch { res.writeHead(400).end(); }
});
server.listen(Number(process.argv[2] ?? 0),'127.0.0.1',()=>console.log('TracePier sandbox http://127.0.0.1:'+server.address().port+'/'));
