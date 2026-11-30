import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startCli, checkFlags } from '../scripts/console.mjs';

await import('../extension/trace-core.js');
const TraceCore = globalThis.TraceCore;
const here = dirname(fileURLToPath(import.meta.url));

function arg(argv, name, fallback = '') {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`--${name} 后面要写一个值。`);
  return value;
}

async function readBody(request, limit = 5 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error('请求超过 5MB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function authorized(request, token) {
  const supplied = String(request.headers['x-mi-bridge-token'] || '');
  const left = Buffer.from(supplied);
  const right = Buffer.from(token);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function render(make, args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [make, ...args], {
      encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, MI_KEEP_CODEPAGE: '1' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) { resolvePromise(stdout); return; }
      const error = new Error(stderr || stdout || `本机出图失败（退出码 ${code}）`);
      error.exit_code = code;
      error.stdout = stdout;
      error.stderr = stderr;
      reject(error);
    });
  });
}

export async function collectArtifacts(outDir) {
  let names;
  try { names = await readdir(outDir); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
  const latest = (suffix) => names.filter((name) => name.endsWith(suffix)).sort().at(-1);
  const fallbacks = names.filter((name) => name.endsWith('-fallback.html')).sort();
  const fallback = fallbacks.at(-1);
  if (fallback) {
    const stem = fallback.slice(0, -'-fallback.html'.length);
    const path = (suffix) => names.includes(`${stem}${suffix}`) ? join(outDir, `${stem}${suffix}`) : '';
    return {
      fallback: join(outDir, fallback),
      html: join(outDir, fallback),
      json: path('.json'),
      evidence: path('.evidence.json'),
      source: path('.source.md'),
      fallbacks: fallbacks.map((name) => join(outDir, name)),
    };
  }
  const artifacts = {};
  for (const extension of ['png', 'svg', 'html', 'json']) {
    const name = latest(`.${extension}`);
    if (name) artifacts[extension] = join(outDir, name);
  }
  return artifacts;
}

async function degradedDiagnostic(error, artifacts, tracePaths) {
  if (!artifacts.fallback || !artifacts.json || error.exit_code == null) return null;
  let structure;
  try { structure = JSON.parse(await readFile(artifacts.json, 'utf8')); }
  catch { return null; }
  if (structure.degradation?.failed !== true) return null;
  return {
    status: 'degraded',
    exit_code: error.exit_code,
    message: '本机出图未通过，但已保留可打开的降级诊断报告；没有把它报成合格图片。',
    artifacts,
    report: artifacts.fallback,
    trace: tracePaths,
    suggestions: [
      `先打开诊断报告查看失败项与建议：${artifacts.fallback}`,
      `需要人工排查时保留 Trace 与输出目录：${tracePaths.json}`,
      '按报告修正来源或作者结构后重新发送；不要直接把降级页当作合格成品。',
    ],
    output: error.stdout || error.stderr || '',
  };
}

export async function startBridgeServer({ port = 5278, workspace, skill, token: suppliedToken, allowOrigins } = {}) {
  workspace = resolve(workspace || join(here, '../../eval/bridge'));
  skill = resolve(skill || join(here, '..'));
  const origins = new Set((allowOrigins || `http://127.0.0.1:${port}`).split(',').map((item) => item.trim()).filter(Boolean));
  await mkdir(join(workspace, 'traces'), { recursive: true });
  let token = suppliedToken;
  if (!token) {
    const tokenPath = join(workspace, '.bridge-token');
    try { token = (await readFile(tokenPath, 'utf8')).trim(); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      token = randomBytes(24).toString('hex');
      await writeFile(tokenPath, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
    }
  }

  let queue = Promise.resolve();
  const server = createServer(async (request, response) => {
    const origin = String(request.headers.origin || '');
    const cors = origins.has(origin);
    response.setHeader('vary', 'Origin');
    if (cors) {
      response.setHeader('access-control-allow-origin', origin);
      response.setHeader('access-control-allow-headers', 'content-type,x-mi-bridge-token');
      response.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
    }
    const json = (code, value) => {
      response.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(value, null, 2));
    };
    if (request.method === 'OPTIONS') {
      response.writeHead(cors ? 204 : 403);
      response.end();
      return;
    }
    if (request.method === 'GET' && request.url === '/health') {
      json(200, { ok: true, service: 'make-infographic-bridge', workspace, token_file: join(workspace, '.bridge-token') });
      return;
    }
    if (request.method !== 'POST' || request.url !== '/capture') {
      json(404, { ok: false, error: 'not found' });
      return;
    }
    if (!authorized(request, token)) {
      json(401, { ok: false, error: '缺少或错误的桥接令牌。请复制工作目录 .bridge-token 的内容到扩展弹窗。' });
      return;
    }
    const job = queue.then(async () => {
      const tracePaths = { json: '', markdown: '' };
      try {
        if (!String(request.headers['content-type'] || '').startsWith('application/json')) throw new Error('请求必须是 application/json');
        const trace = TraceCore.normalizeTrace(await readBody(request), { type: 'qwen-extension' });
        const errors = TraceCore.validateTrace(trace);
        if (errors.length) throw new Error(errors.join('；'));
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const captureDir = join(workspace, 'captures', `${stamp}-${trace.id}`);
        tracePaths.json = join(captureDir, 'trace.json');
        tracePaths.markdown = join(captureDir, 'trace.md');
        await mkdir(captureDir, { recursive: true });
        await writeFile(tracePaths.json, `${JSON.stringify(trace, null, 2)}\n`, 'utf8');
        await writeFile(tracePaths.markdown, `${TraceCore.traceToMarkdown(trace)}\n`, 'utf8');
        let output;
        try {
          output = await render(join(skill, 'scripts/make.mjs'), ['--in', tracePaths.markdown, '--cwd', captureDir, '--out', trace.source.title || trace.id]);
        } catch (error) {
          const artifacts = await collectArtifacts(join(captureDir, 'infographics'));
          const degraded = await degradedDiagnostic(error, artifacts, tracePaths);
          if (degraded) {
            json(200, { ok: true, status: 'degraded', trace_id: trace.id, turns: trace.turns.length, trace_path: tracePaths.json, trace: tracePaths, artifacts, output: error.stdout || '', degraded });
            return;
          }
          json(400, {
            ok: false,
            status: 'failed',
            error: error?.message || 'bridge failed',
            exit_code: error?.exit_code,
            trace_id: trace.id,
            trace_path: tracePaths.json,
            trace: tracePaths,
            artifacts,
            output: error?.stdout || '',
          });
          return;
        }
        const artifacts = await collectArtifacts(join(captureDir, 'infographics'));
        if (!Object.keys(artifacts).length) {
          json(400, { ok: false, status: 'failed', error: 'make 已退出但没有任何产物；请检查 Trace 与本机输出。', trace_id: trace.id, trace_path: tracePaths.json, trace: tracePaths, artifacts, output });
          return;
        }
        json(200, { ok: true, status: 'ok', trace_id: trace.id, turns: trace.turns.length, trace_path: tracePaths.json, trace: tracePaths, artifacts, output });
      } catch (error) {
        json(400, { ok: false, status: 'failed', error: error?.message || 'bridge failed', trace: tracePaths });
      }
    });
    queue = job.catch(() => {});
    await job;
  });
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolvePromise);
  });
  return { server, workspace, skill, token, url: `http://127.0.0.1:${server.address().port}` };
}

async function main(argv) {
  checkFlags(argv, ['port', 'workspace', 'skill', 'token', 'allow-origin']);
  const port = Number(arg(argv, 'port', '5278'));
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('--port 必须是 1024~65535 的整数');
  const running = await startBridgeServer({
    port,
    workspace: arg(argv, 'workspace', join(here, '../../eval/bridge')),
    skill: arg(argv, 'skill', join(here, '..')),
    token: arg(argv, 'token'),
    allowOrigins: arg(argv, 'allow-origin', `http://127.0.0.1:${port}`),
  });
  console.log(`本机桥接已启动：${running.url}/health`);
  console.log(`工作目录：${running.workspace}`);
  console.log(`令牌文件：${join(running.workspace, '.bridge-token')}（将文件内容粘贴到扩展弹窗；不要分享）`);
  console.log('BRIDGE OK');
}

startCli(import.meta.url, 'bridge', main);
