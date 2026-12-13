import { client, investigate, liveRunner, recorded, compareSize, reference } from '../src/web/investigation-agent.js';
import { sample } from '../src/web/investigation-sample.js';

async function main() {
  const [mode = '--replay', size = '1000', comparison] = process.argv.slice(2);
  if (!['--replay','--live'].includes(mode) || (mode === '--replay' && size !== '1000') || (comparison && comparison !== '--compare')) {
    throw Error('Usage: node scripts/investigate.mjs [--replay | --live] [1000] [--compare]');
  }
  const live = mode === '--live';
  const key = process.env.TRACEPIER_API_KEY ?? process.env.NODEX_API_KEY ?? process.env.CRYPTONODE_API_KEY;
  if (live && !key) throw Error('Set TRACEPIER_API_KEY to your live workspace key. Omit --live for the recorded case.');
  const run = live ? liveRunner(client('https://tracepier.fun', {Authorization:'Bearer '+key},AbortSignal.timeout(60000))) : recorded(sample);
  console.log(live ? 'Live · signed receipts required · zero fee cap' : 'Recorded · 12 December 2026 · no network calls');
  const report = await investigate({sizeUsd:Number(size)},run,console.log);
  console.log(report.discovery.summary.scannedPoolCount,'pools screened ·', report.investigated,'investigated ·',report.qualified,'passed',report.incomplete?'· incomplete evidence':'');
  console.table(report.rows.map(r=>({
    token:r.pool.baseToken?.symbol, decision:r.decision, listedBy:reference(r.exit), quoteUSD:r.exit?.summary.exit.receivedUsd,
    gapBps:r.exit?.summary.exit.costBps, reason:r.reason, quotedAt:r.exit?.generatedAt,
  })));
  if (report.discovery.runId) for (const r of [report.discovery,...report.rows.flatMap(x=>[x.exit,x.safety,x.activity])]) {
    if (r) console.log(r.playbook.id,'https://tracepier.fun/dashboard#usage/'+r.runId);
  }
  const first = report.rows.find(r=>r.exit?.summary.position.tokens);
  if (comparison && first) {
    const {full,tenth} = await compareSize(first,run);
    console.table([full,tenth].map(r=>({quantity:r.summary.position.tokens,listed:r.summary.position.notionalUsd,quoted:r.summary.exit.receivedUsd,at:r.generatedAt})));
    console.log('Only the quantity changed. The safety result still applies.');
  }
}
main().catch(error=>{console.error(error.message); process.exitCode=1;});
