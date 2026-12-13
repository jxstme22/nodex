import { setTimeout as wait } from 'node:timers/promises';
import { readFileSync } from 'node:fs';
import { client, liveRunner, ids } from '../src/web/investigation-agent.js';
import { compareExits, reviewWallet } from './position-review.mjs';

async function main() {
  const [mode = '--replay',address,quantity,...extra] = process.argv.slice(2);
  if (mode === '--replay' && !address) {
    const pair = JSON.parse(readFileSync(new URL('./jup-replay.json',import.meta.url),'utf8'));
    return {mode:'Recorded JUP quotes, December 12, 2026. No live requests.', ...compareExits(...pair)};
  }
  if (!['--pair','--wallet'].includes(mode) || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address ?? '')
      || extra.length || (mode === '--wallet' ? quantity !== undefined
        : !(Number(quantity) > 0 && Number(quantity) <= 1e15)))
    throw Error('Use --replay, --pair MINT TOKEN_QUANTITY or --wallet PUBLIC_ADDRESS.');
  const key = process.env.TRACEPIER_API_KEY ?? process.env.NODEX_API_KEY;
  if (!key) throw Error('Set TRACEPIER_API_KEY privately to a live workspace key.');
  const run = liveRunner(client('https://tracepier.fun',
    {Authorization:'Bearer '+key}, AbortSignal.timeout(130000)));
  if (mode === '--wallet') return reviewWallet(address,run);
  const quote = () => run(ids.exit,{tokenAddress:address,amount:Number(quantity),exitTo:'USDC'});
  const first = await quote();
  console.error('First result received. Checking the same amount once in 65 seconds. Ctrl+C stops this process.');
  await wait(65000);
  return compareExits(first,await quote());
}

try {
  console.log(JSON.stringify(await main(),null,2));
} catch (error) {
  console.error(error.message.replace(/cnk_\S+/g, '[private]'));
  process.exitCode=1;
}
