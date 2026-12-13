import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('the registry loads the catalog from .env before building tool definitions', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'nodex-catalog-config-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(new URL('../src/', import.meta.url), join(root, 'src'), { recursive: true });
  writeFileSync(join(root, '.env'), 'CRYPTONODE_CATALOG=skills\n');
  const query = `
    import { CATALOG_MODE, OFFERED_TOOLS } from './src/registry.mjs';
    console.log(JSON.stringify({ mode: CATALOG_MODE, tools: OFFERED_TOOLS.length }));
  `;
  const load = (env) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', query], { cwd: root, env, encoding: 'utf8' }));
  assert.deepEqual(load({}), { mode: 'skills', tools: 37 });
  assert.deepEqual(load({ TRACEPIER_CATALOG: 'compatibility' }), { mode: 'compatibility', tools: 53 });
  assert.deepEqual(load({ CRYPTONODE_CATALOG: 'compatibility' }), { mode: 'compatibility', tools: 53 });
});
