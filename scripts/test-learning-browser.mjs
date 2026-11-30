import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formalStructureHash, sha256 } from './knowledge-contract.mjs';
import { resolveAuthoring } from './knowledge-authoring.mjs';
import { syncLearning } from './learning-core.mjs';
import { startLearningServer } from './learn-server.mjs';
import { launchBrowser, closeBrowser } from './browser.mjs';
import { markRelationAuditStatus, relationAuditManifestHash, relationReviewHash } from './relations.mjs';
import { signedRelationAudit } from './test-audit-key.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const outDir = join(root, 'eval/learning-browser');
await mkdir(outDir, { recursive: true });
const workspace = await mkdtemp(join(tmpdir(), 'make-infographic-learn-browser-'));
let running;
let browser;
try {
  const source = '助手：重读只让文字更熟悉。先独立回忆再看答案。能独立回忆才是掌握。';
  const authored = {
    topic: '理解与熟悉', headline: '熟悉不是理解',
    propositions: [
      { id: 'p1', kind: '主张', layer: 'main', text: '重读只让文字更熟悉', evidence: [{ speaker: 'assistant', turn_index: 0, text: '重读只让文字更熟悉。', verbatim: true }], weight: 0.9, provenance: 'quote' },
      { id: 'p2', kind: '步骤', layer: 'main', text: '先独立回忆再看答案', evidence: [{ speaker: 'assistant', turn_index: 0, text: '先独立回忆再看答案。', verbatim: true }], weight: 0.8, provenance: 'quote' },
      { id: 'p3', kind: '主张', layer: 'branch', text: '能独立回忆才是掌握', evidence: [{ speaker: 'assistant', turn_index: 0, text: '能独立回忆才是掌握。', verbatim: true }], weight: 0.7, provenance: 'quote' },
    ],
    relations: [{ id: 'r1', from: 'p2', to: 'p3', kind: '支持', evidence: [{ speaker: 'assistant', turn_index: 0, text: '先独立回忆再看答案。', verbatim: true }], strength: 0.9 }],
    topo: 'chain', backbone: ['p1', 'p2', 'p3'], gaps: [],
  };
  const resolved = resolveAuthoring(authored, source);
  const structure = resolved.structure;
  structure.quality_status = { passed: true, errors: [] };
  structure.formal_content_hash = formalStructureHash(structure);
  const evidence = Object.fromEntries(resolved.evidenceIndex);
  const relation = structure.relations[0];
  const relationAudit = signedRelationAudit({
    auditor: 'test-external-auditor', audited_at: '2026-11-28T00:00:00.000Z', method: 'test fixture external review',
    items: [{ relation_id: relation.id, content_hash: relationReviewHash(relation, resolved.evidenceIndex, structure), result: 'supported' }],
  }, structure);
  markRelationAuditStatus(relation, structure, resolved.evidenceIndex, relationAudit);
  structure.relation_audit_manifest = relationAudit;
  relation.audit_manifest_hash = relationAuditManifestHash(relationAudit);
  structure.source_hash = sha256(source);
  await mkdir(join(workspace, 'infographics'), { recursive: true });
  await writeFile(join(workspace, 'infographics/a.json'), JSON.stringify(structure));
  await writeFile(join(workspace, 'infographics/a.source.md'), source);
  await writeFile(join(workspace, 'infographics/a.evidence.json'), JSON.stringify(evidence));
  await syncLearning(workspace);
  running = await startLearningServer({ workspace, port: 0 });
  browser = await launchBrowser();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => { errors.push(error.message); console.error('PAGEERROR', error.message); });
  page.on('console', (message) => { if (message.type() === 'error') { errors.push(message.text()); console.error('CONSOLE', message.text()); } });
  let apiRequests = 0;
  page.on('request', (request) => { if (request.url().includes('/api/')) apiRequests++; });
  for (const width of [375, 1080]) {
    await page.setViewport({ width, height: 900 });
    await page.goto(running.url.replace('/#', `/?v=${width}#`), { waitUntil: 'networkidle0' });
    await page.waitForFunction(() => document.querySelector('#answer') || document.querySelector('#review-content .empty'));
    assert.ok(await page.$('#answer'), await page.$eval('#review-content', (element) => element.textContent));
    assert.equal(new URL(page.url()).hash, '');
    const prompt = await page.$eval('#prompt-title', (element) => element.textContent);
    assert.ok(!prompt.includes('重读只让文字更熟悉'));
    assert.ok(!prompt.includes('先独立回忆再看答案'));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert.ok(overflow <= 1, `学习工作台 ${width} 横向溢出 ${overflow}`);
    if (width === 375) {
      await page.type('#answer', '重读之后我觉得更熟了，但这不等于能脱离材料回忆。');
      await page.click('#answer-form button[type=submit]');
      await page.waitForSelector('.reveal');
      const reveal = await page.$eval('.reveal', (element) => element.textContent);
      assert.ok(reveal.includes('原对话里的判断'));
      assert.ok(reveal.includes('来源证据'));
      assert.ok(reveal.includes('重读只让文字更熟悉') || reveal.includes('先独立回忆再看答案') || reveal.includes('能独立回忆才是掌握'));
      await page.click('#tab-graph');
      await page.waitForSelector('.graph-node');
      assert.equal(await page.$$eval('.graph-node', (nodes) => nodes.length), 3);
      await page.click('#tab-explanations');
      await page.waitForSelector('.timeline li');
      assert.match(await page.$eval('.timeline', (element) => element.textContent), /重读之后我觉得更熟了/);
      await page.click('#tab-archive');
      await page.waitForSelector('.counts');
      assert.match(await page.$eval('.counts', (element) => element.textContent), /学习记录/);
    }
    await page.screenshot({ path: join(outDir, `learn-${width}.png`), fullPage: true });
  }
  const beforeInvalid = apiRequests;
  await page.goto(running.url.replace('/#', '/?invalid=1#').replace('#token=', '#token=bad'), { waitUntil: 'networkidle0' });
  assert.equal(await page.$eval('#workbench', (element) => element.hidden), true);
  assert.equal(await page.$eval('#fatal', (element) => element.hidden), false);
  assert.equal(apiRequests, beforeInvalid, '非法令牌不能发起 API 请求');
  assert.deepEqual(errors, []);
} finally {
  await closeBrowser(browser);
  if (running) await new Promise((resolvePromise) => running.server.close(resolvePromise));
  await rm(workspace, { recursive: true, force: true, maxRetries: 5 });
}
console.log(JSON.stringify({ pass: true, widths: [375, 1080], flow: 'prompt → own answer → evidence → graph → timeline → archive' }, null, 2));
console.log('LEARNING BROWSER OK');
