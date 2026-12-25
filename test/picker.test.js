import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';

// Runs the checkbox picker in a process that believes its pipes are a terminal, and types `keys` into it.
// Resolves to the frames it wrote and what was picked.
async function runPicker(keys, { rows = 40, count = 20 } = {}) {
  const code = `
    Object.assign(process.stdout, { isTTY: true, rows: ${rows}, columns: 100 });
    Object.assign(process.stdin, { isTTY: true, setRawMode() {} });
    const { pickTargets } = await import(${JSON.stringify(new URL('../src/interactive.js', import.meta.url).href)});
    const targets = Array.from({ length: ${count} }, (_, i) => ({ kind: 'process', port: 3000 + i, protocol: 'tcp', pid: 100 + i, name: 'node', address: '*' }));
    const picked = await pickTargets(targets, { children: false, tree: false });
    process.stderr.write(JSON.stringify(picked.targets.map((t) => t.port)), () => process.exit());`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { timeout: 10_000, env: { ...process.env, NO_COLOR: '1' } });
  let out = '';
  let err = '';
  let sent = 0;
  child.stderr.on('data', (d) => (err += d));
  child.stdout.on('data', (d) => {
    out += d;
    while (sent < keys.length && out.split('\x1b[?2026l').length - 1 > sent) child.stdin.write(keys[sent++]); // one key per finished frame
  });
  await new Promise((resolve) => child.on('close', resolve));
  return { frames: out.split('\x1b[?2026l').slice(0, -1), picked: JSON.parse(err) };
}

const DOWN = '\x1b[B';

test('picker: moving redraws only the lines that changed, and never clears the screen', async () => {
  const { frames } = await runPicker([DOWN, DOWN, 'q']);
  assert.equal(frames.length, 3);
  for (const frame of frames.slice(1)) {
    assert.doesNotMatch(frame, /\x1b\[[023]?J/);
    assert.equal(frame.match(/\x1b\[K/g).length, 2, 'the row left and the row entered');
  }
});

test('picker: every frame fits a short terminal', async () => {
  for (const rows of [6, 10, 12, 24]) {
    const { frames, picked } = await runPicker([DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, ' ', '\r'], { rows });
    for (const frame of frames) assert.ok(frame.split('\n').length <= rows, `${frame.split('\n').length} lines in ${rows} rows`);
    assert.deepEqual(picked, [3008], `the highlighted row is the one ticked (${rows} rows)`);
  }
});

test('picker: Enter with nothing ticked explains itself instead of closing', async () => {
  const { frames, picked } = await runPicker(['\r', ' ', '\r']);
  assert.match(frames[1], /Nothing is ticked yet/);
  assert.doesNotMatch(frames[2], /Nothing is ticked yet/);
  assert.deepEqual(picked, [3000]);
});
