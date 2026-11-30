import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { startBridgeServer } from '../bridge/server.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
await import('../extension/trace-core.js');
const trace = globalThis.TraceCore.normalizeTrace('用户：请把这句话画成结构。\n助手：可以先保留证据，再生成结构。');

async function fixture(run) {
  const dir = await mkdtemp(join(tmpdir(), 'make-infographic-bridge-'));
  try { return await run(dir); } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
}

async function fakeSkill(dir, mode) {
  const scripts = join(dir, 'scripts');
  await mkdir(scripts, { recursive: true });
  await writeFile(join(scripts, 'make.mjs'), `import { mkdir, writeFile } from 'node:fs/promises';\nimport { join } from 'node:path';\nconst args = process.argv.slice(2);\nconst cwd = args[args.indexOf('--cwd') + 1];\nconst out = join(cwd, 'infographics');\nawait mkdir(out, { recursive: true });\nconst mode = ${JSON.stringify(mode)};\nif (mode === 'fallback') {\n  await writeFile(join(out, 'case.json'), JSON.stringify({ id: 's_1234567890abcdef', degradation: { failed: true } }));\n  await writeFile(join(out, 'case-fallback.html'), '<html>完整降级诊断</html>');\n  process.exitCode = 2;\n} else if (mode === 'ok') {\n  await writeFile(join(out, 'case.html'), '<html>ok</html>');\n} else {\n  process.exitCode = 1;\n}\n`);
  return dir;
}

async function withServer(skill, run) {
  const workspace = await mkdtemp(join(tmpdir(), 'make-infographic-bridge-workspace-'));
  const running = await startBridgeServer({ port: 0, workspace, skill, token: 'bridge-test-token' });
  try { return await run({ ...running, workspace }); }
  finally {
    await new Promise((resolvePromise) => running.server.close(resolvePromise));
    await rm(workspace, { recursive: true, force: true, maxRetries: 5 });
  }
}

const capture = (running) => fetch(`${running.url}/capture`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-mi-bridge-token': running.token },
  body: JSON.stringify(trace),
});

test('nonzero make with fallback returns structured degraded diagnostics instead of generic 400', async () => fixture(async (dir) => {
  const skill = await fakeSkill(dir, 'fallback');
  await withServer(skill, async (running) => {
    const response = await capture(running);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    assert.equal(body.status, 'degraded');
    assert.equal(body.degraded.exit_code, 2);
    assert.equal(body.degraded.report, body.artifacts.fallback);
    assert.match(await readFile(body.degraded.report, 'utf8'), /完整降级诊断/);
    assert.equal(body.degraded.trace.json, body.trace_path);
    await readFile(body.degraded.trace.markdown);
    assert.ok(body.degraded.suggestions.length >= 2);
  });
}));

test('nonzero make without artifacts remains an explicit failure', async () => fixture(async (dir) => {
  const skill = await fakeSkill(dir, 'none');
  await withServer(skill, async (running) => {
    const response = await capture(running);
    const body = await response.json();
    assert.equal(response.status, 400);
    assert.equal(body.ok, false);
    assert.equal(body.status, 'failed');
    assert.equal(body.degraded, undefined);
    assert.equal(body.exit_code, 1);
    assert.ok(body.trace.json);
  });
}));

test('popup displays degraded report, artifact and trace paths', async () => fixture(async (dir) => {
  const skill = await fakeSkill(dir, 'fallback');
  await withServer(skill, async (running) => {
    const body = await (await capture(running)).json();
    const elements = Object.fromEntries(['capture', 'download', 'copy', 'bridge', 'status', 'diagnostic', 'meta', 'token'].map((id) => [id, {
      id, disabled: false, hidden: false, textContent: '', value: '', className: '', handlers: {},
      addEventListener(event, handler) { this.handlers[event] = handler; },
      async click() { return this.handlers.click?.(); },
    }]));
    const document = { getElementById: (id) => elements[id] };
    const chrome = {
      storage: { local: { get: (_key, callback) => callback({ bridgeToken: running.token }), set: () => {} } },
      tabs: {
        query: (_query, callback) => callback([{ id: 1, url: 'https://chat.qwen.ai/', title: '测试会话' }]),
        sendMessage: (_tabId, _message, callback) => callback({ ok: true, trace }),
      },
      runtime: { lastError: null },
      downloads: { download: () => {} },
    };
    const context = {
      document, chrome, navigator: { clipboard: { writeText: async () => {} } }, console,
      fetch: async () => ({ ok: true, json: async () => body }),
    };
    vm.runInNewContext(await readFile(join(root, 'extension/popup.js'), 'utf8'), context);
    await elements.capture.click();
    await elements.bridge.click();
    assert.equal(elements.diagnostic.hidden, false);
    assert.match(elements.status.textContent, /已降级/);
    assert.ok(elements.diagnostic.textContent.includes(body.degraded.report));
    assert.ok(elements.diagnostic.textContent.includes(body.degraded.trace.json));
    assert.ok(elements.diagnostic.textContent.includes(body.degraded.suggestions[0]));
  });
}));
