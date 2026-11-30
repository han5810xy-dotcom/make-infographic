import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { formalStructureHash, sha256, stableConceptId } from './knowledge-contract.mjs';
import { resolveAuthoring } from './knowledge-authoring.mjs';
import { signedRelationAudit } from './test-audit-key.mjs';
import { buildRegistry, probeFor, projectLearning, syncLearning, learningState, dueConcepts, recordAnswer, exportLearning, importLearning } from './learning-core.mjs';

const workspace = async (run) => {
  const dir = await mkdtemp(join(tmpdir(), 'make-infographic-learning-'));
  try { return await run(dir); } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
};
const sourceA = '助手：分数只说明测试跑通。';
const documentA = sha256(sourceA);
const structure = (topic, text, id, source = `助手：${text}。`) => {
  const resolved = resolveAuthoring({
    topic, headline: topic,
    propositions: [{ id: 'p1', kind: '主张', layer: 'main', text, evidence: [{ speaker: 'assistant', turn_index: 0, text: `${text}。`, verbatim: true }], weight: 0.9, provenance: 'summary' }],
    relations: [], topo: 'chain', backbone: ['p1'], gaps: [],
  }, source);
  resolved.structure.quality_status = { passed: true, errors: [] };
  resolved.structure.formal_content_hash = formalStructureHash(resolved.structure);
  resolved.structure.relation_audit_manifest = signedRelationAudit({
    auditor: 'test-external-auditor', audited_at: '2026-11-28T00:00:00.000Z', method: 'test fixture external review', items: [],
  }, resolved.structure);
  resolved.structure.publication_status = 'ready';
  Object.defineProperty(resolved.structure, '__evidence', { value: Object.fromEntries(resolved.evidenceIndex), enumerable: false });
  return resolved.structure;
};
const evidenceOf = (value) => value.__evidence;

async function makeBundle(topic, text, id) {
  const dir = await mkdtemp(join(tmpdir(), 'make-infographic-bundle-source-'));
  try {
    const source = `助手：${text}。`;
    const s = structure(topic, text, id);
    s.source_hash = sha256(source);
    await mkdir(join(dir, 'infographics'), { recursive: true });
    await writeFile(join(dir, 'infographics/a.json'), JSON.stringify(s));
    await writeFile(join(dir, 'infographics/a.source.md'), source);
    await writeFile(join(dir, 'infographics/a.evidence.json'), JSON.stringify(evidenceOf(s)));
    await syncLearning(dir);
    const due = await dueConcepts(dir);
    await recordAnswer(dir, { concept_id: due[0].concept_id, route: 'recall', answer: '自己的解释', self_report: 'without_looking', prompt_id: due[0].probe.prompt_id });
    return await exportLearning(dir);
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
}

async function names(path) {
  try { return (await readdir(path)).sort(); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

async function runImportChild(bundlePath, target, { hook = '', env = {} } = {}) {
  const runner = join(target, '..', `${process.pid}-${Math.random().toString(16).slice(2)}-import.mjs`);
  const coreUrl = new URL('./learning-core.mjs', import.meta.url).href;
  await writeFile(runner, `import { readFile } from 'node:fs/promises';\nimport { importLearning } from ${JSON.stringify(coreUrl)};\nconst bundle = JSON.parse(await readFile(process.argv[2], 'utf8'));\nawait importLearning(process.argv[3], bundle);\n`);
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [runner, bundlePath, target], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MI_NO_RUNLOG: '1', ...(hook ? { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` } : {}), ...env } });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  } finally { await rm(runner, { force: true }); }
}

test('concept identity survives proposition renumbering and repeated dialogues', () => {
  const a = structure('学习', '分数只说明测试跑通', 'a');
  const b = structure('另一段对话', '分数只说明测试跑通', 'b', '助手：分数只说明测试跑通。\n用户：另一段对话。');
  assert.equal(a.propositions[0].concept_id, b.propositions[0].concept_id);
  assert.notEqual(a.propositions[0].id, b.propositions[0].id);
  assert.equal(a.propositions[0].concept_id, stableConceptId(a.propositions[0]));
  const registry = buildRegistry([a, b]);
  assert.equal(registry.concepts.length, 1);
  assert.equal(registry.concepts[0].sources.length, 2);
});

test('due prompt hides the answer and reveal requires a recorded attempt', async () => workspace(async (dir) => {
  const s = structure('学习', '分数只说明测试跑通', 'a');
  s.source_hash = documentA;
  await mkdir(join(dir, 'infographics'), { recursive: true });
  await writeFile(join(dir, 'infographics/a.json'), JSON.stringify(s));
  await writeFile(join(dir, 'infographics/a.source.md'), sourceA);
  await writeFile(join(dir, 'infographics/a.evidence.json'), JSON.stringify(evidenceOf(s)));
  await syncLearning(dir);
  const due = await dueConcepts(dir);
  assert.equal(due.length, 1);
  assert.ok(!due[0].probe.question.includes('分数只说明测试跑通'));
  const before = await learningState(dir);
  assert.equal(before.events.length, 0);
  const result = await recordAnswer(dir, { concept_id: due[0].concept_id, route: due[0].route, answer: '它只证明测试通过，不能证明理解。', self_report: 'without_looking', prompt_id: due[0].probe.prompt_id });
  assert.equal(result.event.answer, '它只证明测试通过，不能证明理解。');
  assert.equal(result.reveal.text, '分数只说明测试跑通');
  const state = await learningState(dir);
  assert.equal(state.projection.counts.events, 1);
  assert.equal(state.projection.rows[0].evidence_stage, 1);
  assert.equal(state.projection.rows[0].routes.recall.due, false);
  assert.equal(state.projection.rows[0].routes.explain.due, true);
  assert.equal(state.events[0].source.document_id, documentA);
}));

test('self-report is preserved, never converted into a correctness score', async () => workspace(async (dir) => {
  const registry = buildRegistry([structure('学习', '分数只说明测试跑通', 'a')]);
  const base = { schema_version: 'learning.v1', concept_id: registry.concepts[0].concept_id, route: 'recall', answer: '不确定', self_report: 'unsure', prompt_id: 'l_test', at: new Date().toISOString(), source: {} };
  const projection = projectLearning(registry, [{ ...base, seq: 1, event_id: 'e_test' }]);
  assert.equal(projectionSafe(projection), true);
  assert.equal(projection.rows[0].evidence_stage, 0);
  assert.equal(projection.rows[0].routes.recall.interval_days, 1);
  assert.equal(projection.rows[0].routes.explain.due, false, '未独立回忆前不能跳到解释题');
  assert.ok(!JSON.stringify(projection).includes('accuracy'));
}));
function projectionSafe(value) { return value && value.counts.concepts === 1; }

test('export/import is idempotent and tampering is rejected', async () => workspace(async (dir) => {
  const s = structure('学习', '分数只说明测试跑通', 'a');
  s.source_hash = documentA;
  await mkdir(join(dir, 'infographics'), { recursive: true });
  await writeFile(join(dir, 'infographics/a.json'), JSON.stringify(s));
  await writeFile(join(dir, 'infographics/a.source.md'), sourceA);
  await writeFile(join(dir, 'infographics/a.evidence.json'), JSON.stringify(evidenceOf(s)));
  await syncLearning(dir);
  const due = await dueConcepts(dir);
  await recordAnswer(dir, { concept_id: due[0].concept_id, route: 'recall', answer: '自己的解释', self_report: 'with_hint', prompt_id: due[0].probe.prompt_id });
  const bundle = await exportLearning(dir);
  const other = await mkdtemp(join(tmpdir(), 'make-infographic-learning-import-'));
  try {
    assert.deepEqual(await importLearning(other, bundle), { imported: 1, total: 1 });
    assert.deepEqual(await importLearning(other, bundle), { imported: 1, total: 1 });
    const restored = await learningState(other);
    assert.equal(restored.events.length, 1);
    assert.equal(restored.registry.concepts.length, 1);
    assert.equal(restored.registry.concepts[0].sources[0].evidence_text[0], '分数只说明测试跑通。');
    const bad = structuredClone(bundle);
    bad.events[0].answer = '篡改';
    await assert.rejects(() => importLearning(other, bad), /哈希不一致/);
  } finally { await rm(other, { recursive: true, force: true, maxRetries: 5 }); }
}));

test('prompt identity changes when the underlying proposition changes', () => {
  const registry = buildRegistry([structure('学习', '分数只说明测试跑通', 'a')]);
  const changed = structuredClone(registry);
  changed.concepts[0].text = '分数说明理解';
  assert.notEqual(probeFor(registry.concepts[0]).prompt_id, probeFor(changed.concepts[0]).prompt_id);
});

test('one source with multiple structures exports every structure', async () => workspace(async (dir) => {
  const sharedSource = '助手：第一条有证据的判断。第二条有证据的判断。';
  const first = structure('主题甲', '第一条有证据的判断', 'a', sharedSource);
  const second = structure('主题乙', '第二条有证据的判断', 'a', sharedSource);
  first.source_hash = second.source_hash = sha256(sharedSource);
  await mkdir(join(dir, 'infographics'), { recursive: true });
  await writeFile(join(dir, 'infographics/one.json'), JSON.stringify(first));
  await writeFile(join(dir, 'infographics/two.json'), JSON.stringify(second));
  await writeFile(join(dir, 'infographics/one.source.md'), sharedSource);
  await writeFile(join(dir, 'infographics/two.source.md'), sharedSource);
  await writeFile(join(dir, 'infographics/one.evidence.json'), JSON.stringify(evidenceOf(first)));
  await writeFile(join(dir, 'infographics/two.evidence.json'), JSON.stringify(evidenceOf(second)));
  await syncLearning(dir);
  const state = await learningState(dir);
  assert.equal(state.registry.documents.length, 2);
  const bundle = await exportLearning(dir);
  assert.equal(bundle.assets.length, 2);
}));

test('answering a later route before its prerequisite is rejected', async () => workspace(async (dir) => {
  const s = structure('学习', '分数只说明测试跑通', 'a');
  s.source_hash = documentA;
  await mkdir(join(dir, 'infographics'), { recursive: true });
  await writeFile(join(dir, 'infographics/a.json'), JSON.stringify(s));
  await writeFile(join(dir, 'infographics/a.source.md'), sourceA);
  await syncLearning(dir);
  const due = await dueConcepts(dir);
  await assert.rejects(() => recordAnswer(dir, { concept_id: due[0].concept_id, route: 'explain', answer: '跳过回忆', self_report: 'without_looking', prompt_id: due[0].probe.prompt_id }), /先完成|不能跳级/);
  await assert.rejects(() => recordAnswer(dir, { concept_id: due[0].concept_id, route: 'recall', answer: '没有题目编号' }), /prompt_id/);
}));

test('failed structures do not enter the learning registry', () => workspace(async (dir) => {
  const s = structure('失败结构', '不应进入学习库', 'a');
  s.degradation = { failed: true };
  await mkdir(join(dir, 'infographics'), { recursive: true });
  await writeFile(join(dir, 'infographics/a.json'), JSON.stringify(s));
  await writeFile(join(dir, 'infographics/a.source.md'), '助手：不应进入学习库。');
  const registry = await syncLearning(dir);
  assert.equal(registry.concepts.length, 0);
}));

test('import validates every concept before writing assets and rejects conflicting duplicate names', async () => workspace(async (dir) => {
  const bundle = await makeBundle('事务验证', '先验证再写资产', 'validate');
  const bad = structuredClone(bundle);
  bad.assets[0].structure.propositions[0].concept_id = 'c_0000000000000000';
  await assert.rejects(() => importLearning(dir, bad), /concept_id 与语义哈希不一致/);
  assert.deepEqual(await names(join(dir, '.knowledge/structures')), []);
  assert.deepEqual(await names(join(dir, '.knowledge/transactions')), []);

  const publicArtifact = structuredClone(bundle);
  delete publicArtifact.assets[0].structure.propositions[0].concept_id;
  await importLearning(dir, publicArtifact);
  const restored = await learningState(dir);
  assert.equal(restored.registry.concepts.length, 1);
  assert.equal(restored.registry.concepts[0].concept_id, stableConceptId(publicArtifact.assets[0].structure.propositions[0]));
  const beforeRegistry = await readFile(join(dir, '.knowledge/learning-registry.json'), 'utf8');
  const beforeAssets = await names(join(dir, '.knowledge/structures'));

  const conflict = structuredClone(bundle);
  conflict.assets.push({ ...structuredClone(conflict.assets[0]), evidence: { q_conflict: { quote_id: 'q_conflict', text: '冲突证据' } } });
  await assert.rejects(() => importLearning(dir, conflict), /重名且内容冲突/);
  assert.equal(await readFile(join(dir, '.knowledge/learning-registry.json'), 'utf8'), beforeRegistry);
  assert.deepEqual(await names(join(dir, '.knowledge/structures')), beforeAssets);
}));

test('corrupt evidence aborts sync without replacing the registry or structures', async () => workspace(async (dir) => {
  const bundle = await makeBundle('损坏回归', '损坏证据不能覆盖学习库', 'corrupt');
  await importLearning(dir, bundle);
  const registryPath = join(dir, '.knowledge/learning-registry.json');
  const before = await readFile(registryPath, 'utf8');
  const structureDir = join(dir, '.knowledge/structures');
  const assetName = (await names(structureDir)).find((name) => name.endsWith('.evidence.json'));
  await writeFile(join(structureDir, assetName), '{broken', 'utf8');
  await assert.rejects(() => syncLearning(dir), /证据索引损坏/);
  assert.equal(await readFile(registryPath, 'utf8'), before);
  assert.deepEqual(await names(join(dir, '.knowledge/transactions')), []);
}));

test('sync rejects forged concept identities without polluting the existing library', async () => workspace(async (dir) => {
  const bundle = await makeBundle('同步边界', '伪造概念不能进入注册表', 'sync-forged');
  await importLearning(dir, bundle);
  const registryPath = join(dir, '.knowledge/learning-registry.json');
  const before = await readFile(registryPath, 'utf8');
  const forged = structuredClone(bundle.assets[0].structure);
  forged.propositions[0].concept_id = 'c_0000000000000000';
  await mkdir(join(dir, 'infographics'), { recursive: true });
  await writeFile(join(dir, 'infographics/forged.json'), JSON.stringify(forged));
  await writeFile(join(dir, 'infographics/forged.source.md'), bundle.assets[0].source);
  await assert.rejects(() => syncLearning(dir), /concept_id 与语义哈希不一致/);
  assert.equal(await readFile(registryPath, 'utf8'), before);
  assert.equal((await learningState(dir)).registry.concepts.length, 1);
}));

test('rename failure rolls back the whole import on Windows directory semantics', async () => workspace(async (dir) => {
  const first = await makeBundle('回滚基线', '提交失败保留旧库', 'rollback-a');
  await importLearning(dir, first);
  const registryPath = join(dir, '.knowledge/learning-registry.json');
  const eventsPath = join(dir, '.knowledge/learning-events.jsonl');
  const beforeRegistry = await readFile(registryPath, 'utf8');
  const beforeEvents = await readFile(eventsPath, 'utf8');
  const beforeAssets = await names(join(dir, '.knowledge/structures'));
  const second = await makeBundle('回滚新增', '新资产不能半提交', 'rollback-b');
  const bundlePath = join(dir, 'second-bundle.json');
  await writeFile(bundlePath, JSON.stringify(second));
  const hook = join(dir, 'fail-rename.mjs');
  await writeFile(hook, `import fs from 'node:fs/promises';\nimport { syncBuiltinESMExports } from 'node:module';\nconst rename = fs.rename;\nfs.rename = async (from, to, ...args) => {\n  const source = String(from).replaceAll('\\\\', '/');\n  const target = String(to).replaceAll('\\\\', '/');\n  if (source.includes('/stage/structures') && target.endsWith('/.knowledge/structures')) throw new Error('injected directory rename failure');\n  return rename(from, to, ...args);\n};\nsyncBuiltinESMExports();\n`);
  const result = await runImportChild(bundlePath, dir, { hook });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /injected directory rename failure/);
  assert.equal(await readFile(registryPath, 'utf8'), beforeRegistry);
  assert.equal(await readFile(eventsPath, 'utf8'), beforeEvents);
  assert.deepEqual(await names(join(dir, '.knowledge/structures')), beforeAssets);
  assert.deepEqual(await names(join(dir, '.knowledge/transactions')), []);
}));

test('cross-process imports serialize without losing concepts or events', async () => workspace(async (dir) => {
  const target = join(dir, 'target');
  const first = await makeBundle('并发甲', '并发导入甲', 'parallel-a');
  const second = await makeBundle('并发乙', '并发导入乙', 'parallel-b');
  const firstPath = join(dir, 'parallel-a.json');
  const secondPath = join(dir, 'parallel-b.json');
  await writeFile(firstPath, JSON.stringify(first));
  await writeFile(secondPath, JSON.stringify(second));
  const results = await Promise.all([runImportChild(firstPath, target), runImportChild(secondPath, target)]);
  for (const result of results) assert.equal(result.code, 0, result.stderr + result.stdout);
  const state = await learningState(target);
  assert.equal(state.registry.concepts.length, 2);
  assert.equal(state.events.length, 2);
  assert.deepEqual(state.events.map((event) => event.seq), [1, 2]);
}));

test('source_file cannot read or export text outside the structure directory', async () => workspace(async (dir) => {
  const bundle = await makeBundle('路径边界', '来源不能越界', 'path-boundary');
  await importLearning(dir, bundle);
  const registryPath = join(dir, '.knowledge/learning-registry.json');
  const before = await readFile(registryPath, 'utf8');
  const structurePath = join(dir, '.knowledge/structures', `${bundle.assets[0].structure.id}.json`);
  const structure = JSON.parse(await readFile(structurePath, 'utf8'));
  const outside = join(dir, 'outside-secret.md');
  await writeFile(outside, '这段文本不属于学习结构。', 'utf8');
  structure.source_file = outside;
  await writeFile(structurePath, JSON.stringify(structure), 'utf8');
  await assert.rejects(() => syncLearning(dir), /越出结构目录/);
  assert.equal(await readFile(registryPath, 'utf8'), before);
  assert.equal((await exportLearning(dir)).assets.length, 1);
}));

test('probe answers cannot be injected outside the signed authoring semantics', async () => workspace(async (dir) => {
  const bundle = await makeBundle('题干边界', '题干不能夹带答案', 'probe-boundary');
  const forged = structuredClone(bundle);
  forged.assets[0].structure.propositions[0].probe_questions = { recall: '这里是答案' };
  forged.assets[0].structure.formal_content_hash = formalStructureHash(forged.assets[0].structure);
  await assert.rejects(() => importLearning(dir, forged), /作者稿来源与正式结构语义不一致|语义哈希不一致|签名审计清单/);
  assert.deepEqual(await names(join(dir, '.knowledge/structures')), []);
}));

test('failed quality status cannot be hidden by deleting degradation flags', async () => workspace(async (dir) => {
  const bundle = await makeBundle('质量边界', '失败结构不能洗白', 'quality-boundary');
  await importLearning(dir, bundle);
  const before = await readFile(join(dir, '.knowledge/learning-registry.json'), 'utf8');
  const failed = structuredClone(bundle.assets[0].structure);
  failed.quality_status = { passed: false, errors: [{ id: 'evidence-edges', message: '失败' }] };
  failed.degradation = { failed: true };
  await mkdir(join(dir, 'infographics'), { recursive: true });
  await writeFile(join(dir, 'infographics/failed.json'), JSON.stringify(failed));
  await writeFile(join(dir, 'infographics/failed.source.md'), bundle.assets[0].source);
  await writeFile(join(dir, 'infographics/failed.evidence.json'), JSON.stringify(bundle.assets[0].evidence));
  assert.equal((await syncLearning(dir)).concepts.length, 1);
  const after = JSON.parse(await readFile(join(dir, '.knowledge/learning-registry.json'), 'utf8'));
  const beforeValue = JSON.parse(before);
  delete beforeValue.generated_at;
  delete after.generated_at;
  assert.deepEqual(after, beforeValue);
}));

test('export rejects registry structure ids that could escape the structure directory', async () => workspace(async (dir) => {
  const bundle = await makeBundle('导出边界', '注册表不能越界', 'export-boundary');
  await importLearning(dir, bundle);
  const registryPath = join(dir, '.knowledge/learning-registry.json');
  const registry = JSON.parse(await readFile(registryPath, 'utf8'));
  registry.documents[0].structure_id = '../outside-secret';
  await writeFile(registryPath, JSON.stringify(registry), 'utf8');
  await assert.rejects(() => exportLearning(dir), /structure_id 不合法/);
}));

test('aliases outside the append-only merge audit are rejected', async () => workspace(async (dir) => {
  const bundle = await makeBundle('别名边界', '别名必须有审计', 'alias-boundary');
  await importLearning(dir, bundle);
  await writeFile(join(dir, '.knowledge/concept-aliases.json'), JSON.stringify({ c_1111111111111111: bundle.assets[0].structure.propositions[0].concept_id }), 'utf8');
  await assert.rejects(() => learningState(dir), /审计外别名/);
  await assert.rejects(() => syncLearning(dir), /审计外别名/);
}));

test('a killed staging process is recovered under the learning lock without partial assets', async () => workspace(async (dir) => {
  const bundle = await makeBundle('崩溃恢复', '崩溃不能留下半成品', 'crash');
  const bundlePath = join(dir, 'crash-bundle.json');
  await writeFile(bundlePath, JSON.stringify(bundle));
  const hook = join(dir, 'slow-stage.mjs');
  await writeFile(hook, `import fs from 'node:fs/promises';\nimport { syncBuiltinESMExports } from 'node:module';\nconst writeFile = fs.writeFile;\nfs.writeFile = async (path, ...args) => {\n  if (String(path).replaceAll('\\\\', '/').includes('/stage/structures/')) await new Promise((ok) => setTimeout(ok, 5000));\n  return writeFile(path, ...args);\n};\nsyncBuiltinESMExports();\n`);
  const runner = join(dir, 'crash-import.mjs');
  await writeFile(runner, `import { readFile } from 'node:fs/promises';\nimport { importLearning } from ${JSON.stringify(new URL('./learning-core.mjs', import.meta.url).href)};\nawait importLearning(process.argv[3], JSON.parse(await readFile(process.argv[2], 'utf8')));\n`);
  const child = spawn(process.execPath, [runner, bundlePath, dir], { windowsHide: true, stdio: 'ignore', env: { ...process.env, MI_NO_RUNLOG: '1', NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` } });
  try {
    const transactionDir = join(dir, '.knowledge/transactions');
    let journal = '';
    for (let attempt = 0; attempt < 250; attempt++) {
      const pending = (await names(transactionDir)).filter((name) => name.startsWith('tx-'));
      if (pending.length) { journal = join(transactionDir, pending[0], 'journal.json'); break; }
      await new Promise((ok) => setTimeout(ok, 20));
    }
    assert.ok(journal, '没有进入暂存阶段');
    child.kill();
    await new Promise((resolve) => child.once('exit', resolve));
  } finally {
    if (child.exitCode == null) child.kill();
    await rm(join(dir, '.knowledge/learning.lock.lock'), { force: true });
  }
  await syncLearning(dir);
  assert.deepEqual(await names(join(dir, '.knowledge/transactions')), []);
  assert.equal((await names(join(dir, '.knowledge/structures'))).some((name) => name.startsWith(bundle.assets[0].structure.id)), false);
}));
