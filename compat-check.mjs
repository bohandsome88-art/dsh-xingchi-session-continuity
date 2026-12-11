import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'xingchi-loader-check.'));
const cliEntry = join(root, 'cli/bin.js');
const basic = join(root, 'basic');
const put = (path, contents) => writeFileSync(path, contents);
const moduleAt = (path, contents) => {
  mkdirSync(path, { recursive: true });
  put(join(path, 'package.json'), JSON.stringify({ type: 'module', main: 'index.js' }));
  put(join(path, 'index.js'), contents);
};
try {
  mkdirSync(join(root, 'cli/node_modules/@deepseek-ai'), { recursive: true });
  put(cliEntry, '');
  moduleAt(basic, 'export default class Basic { static Config = { description: () => ({}) }; }');
  symlinkSync(basic, join(root, 'cli/node_modules/@deepseek-ai/dsh-compaction-basic'));
  const peers = join(basic, 'node_modules/@deepseek-ai');
  moduleAt(join(peers, 'dsh-compaction'), 'export const toolPairingBalancedBefore = () => true;');
  moduleAt(join(peers, 'dsh-session'), 'export const SessionSeq = value => value;');
  const cli = createRequire(cliEntry);
  assert.equal(cli.resolve('@deepseek-ai/dsh-compaction-basic'), join(basic, 'index.js'));
  assert.throws(() => cli.resolve('@deepseek-ai/dsh-compaction'), { code: 'MODULE_NOT_FOUND' });
  const guards = 'beforeFetch() {}, denyAuxiliary() {}, guardLlm() {}, guardFetch() {}';
  const plugin = new URL('./index.js', import.meta.url).href;
  for (const [label, extension, accepted] of [
    ['absent', 'export {};', true],
    ['present undefined', 'export const dshGoRecall = undefined;', false],
    ['complete v1', `export const dshGoRecall = { version: 1, ${guards} };`, true],
    ['partial v1', 'export const dshGoRecall = { version: 1, denyAuxiliary() {} };', false],
    ['unknown version', `export const dshGoRecall = { version: 2, ${guards} };`, false],
    ['null', 'export const dshGoRecall = null;', false]
  ]) {
    moduleAt(join(peers, 'dsh-llm'), extension);
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval',
      `process.argv[1] = ${JSON.stringify(cliEntry)}; await import(${JSON.stringify(plugin)});`
    ], { encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, accepted ? 0 : 1, `${label}: ${result.stderr}`);
    if (!accepted) assert.match(result.stderr, /Unsupported dsh-go recall extension/);
  }
  console.log('PASS: Basic-owned peers resolve without CLI hoisting; absent/complete recall accepted, partial/unknown/null recall rejected');
} finally {
  assert.equal(realpathSync(root), root);
  assert.ok(root.startsWith(join(tmpdir(), 'xingchi-loader-check.')));
  rmSync(root, { recursive: true });
}
