import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formalStructureHash, sha256 } from './knowledge-contract.mjs';
import { resolveAuthoring } from './knowledge-authoring.mjs';
import { signedRelationAudit } from './test-audit-key.mjs';
import { dueConcepts, exportLearning, importLearning, learningState, mergeConcepts, readMergeAudit, recordAnswer, refreshConceptSuggestions, syncLearning } from './learning-core.mjs';

const workspace = async (run) => {
  const dir = await mkdtemp(join(tmpdir(), 'make-infographic-resolution-'));
  try { return await run(dir); } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
};

const structure = (text, index) => {
  const resolved = resolveAuthoring({
    topic: '概念消解', headline: '',
    propositions: [{ id: 'p1', kind: '主张', layer: 'main', text, evidence: [{ speaker: 'assistant', turn_index: 0, text: `${text}。`, verbatim: true }], weight: 0.8, provenance: 'summary' }],
    relations: [], topo: 'chain', backbone: ['p1'], gaps: [],
  }, `助手：${text}。`);
  resolved.structure.quality_status = { passed: true, errors: [] };
  resolved.structure.formal_content_hash = formalStructureHash(resolved.structure);
  resolved.structure.relation_audit_manifest = signedRelationAudit({
    auditor: 'test-external-auditor', audited_at: '2026-11-28T00:00:00.000Z', method: 'test fixture external review', items: [],
  }, resolved.structure);
  resolved.structure.publication_status = 'ready';
  Object.defineProperty(resolved.structure, '__evidence', { value: Object.fromEntries(resolved.evidenceIndex), enumerable: false });
  return resolved.structure;
};

async function install(dir, entries) {
  await mkdir(join(dir, 'infographics'), { recursive: true });
  for (let index = 0; index < entries.length; index++) {
    const text = entries[index];
    const source = `助手：${text}。`;
    const value = structure(text, index);
    value.source_hash = sha256(source);
    await writeFile(join(dir, 'infographics', `${index}.json`), JSON.stringify(value));
    await writeFile(join(dir, 'infographics', `${index}.source.md`), source);
    await writeFile(join(dir, 'infographics', `${index}.evidence.json`), JSON.stringify(value.__evidence));
  }
}

test('similarity and cross-language hints only create needs_review suggestions', async () => workspace(async (dir) => {
  await install(dir, ['分数只说明测试跑通', '分数只说明测试已经跑通', '学习', 'learning']);
  const registry = await syncLearning(dir);
  assert.equal(registry.concepts.length, 4);
  const before = await readFile(join(dir, '.knowledge', 'concept-aliases.json'), 'utf8').catch(() => '');
  const suggestions = await refreshConceptSuggestions(dir);
  assert.ok(suggestions.items.length >= 2);
  assert.ok(suggestions.items.every((item) => item.status === 'needs_review' && item.needs_review === true && item.auto_merge_allowed === false));
  const cross = suggestions.items.find((item) => item.cross_language);
  assert.ok(cross, '跨语言提示必须显式标出');
  assert.equal(cross.method, 'bilingual-hint');
  assert.equal(await readFile(join(dir, '.knowledge', 'concept-aliases.json'), 'utf8').catch(() => ''), before, '建议不得自动写别名');
  assert.equal((await learningState(dir)).registry.concepts.length, 4);
}));

test('manual merge is audited, replayed through events/projection, and survives export/import', async () => workspace(async (dir) => {
  await install(dir, ['分数只说明测试跑通', '分数只说明测试已经跑通']);
  const registry = await syncLearning(dir);
  const from = registry.concepts.find((item) => item.text === '分数只说明测试跑通').concept_id;
  const to = registry.concepts.find((item) => item.text === '分数只说明测试已经跑通').concept_id;
  const due = await dueConcepts(dir);
  const probe = due.find((item) => item.concept_id === from).probe;
  const answer = await recordAnswer(dir, { concept_id: from, route: 'recall', answer: '合并前写下的原话', self_report: 'without_looking', prompt_id: probe.prompt_id });
  await assert.rejects(() => mergeConcepts(dir, { from, to, reason: '还没确认' }), /--confirm/);
  assert.deepEqual(await readMergeAudit(dir), []);
  const merged = await mergeConcepts(dir, { from, to, reason: '人工逐字核对后确认同义', method: 'manual', confirmed: true, reviewer: '测试复核人', at: '2026-11-28T00:00:00.000Z' });
  assert.equal(merged.registry.concepts.length, 1);
  assert.equal(merged.event.from, from);
  assert.equal(merged.event.to, to);
  assert.equal(merged.event.reason, '人工逐字核对后确认同义');
  assert.equal(merged.event.method, 'manual');
  assert.equal(merged.event.at, '2026-11-28T00:00:00.000Z');
  const state = await learningState(dir);
  assert.equal(state.events[0].concept_id, from, '历史事件不得静默改写');
  assert.equal(state.projection.rows.length, 1);
  assert.equal(state.projection.rows[0].concept_id, to);
  assert.equal(state.projection.rows[0].routes.recall.attempts, 1);
  assert.equal(state.projection.rows[0].routes.recall.last_answer, answer.event.answer);
  const auditPath = join(dir, '.knowledge', 'concept-merge-audit.jsonl');
  const firstLine = (await readFile(auditPath, 'utf8')).split('\n')[0];
  assert.equal((await readMergeAudit(dir))[0].audit_id, merged.event.audit_id);

  const bundle = await exportLearning(dir);
  const other = await mkdtemp(join(tmpdir(), 'make-infographic-resolution-import-'));
  try {
    await importLearning(other, bundle);
    const restored = await learningState(other);
    assert.equal(restored.aliases[from], to);
    assert.deepEqual(restored.merge_audit, state.merge_audit);
    assert.equal(restored.registry.concepts.length, 1);
    assert.equal(restored.projection.rows[0].routes.recall.attempts, 1);
    const bad = structuredClone(bundle);
    bad.merge_audit[0].reason = '篡改审计理由';
    await assert.rejects(() => importLearning(other, bad), /合并审计哈希不一致/);
    assert.equal((await readFile(auditPath, 'utf8')).split('\n')[0], firstLine, '审计历史必须保持 append-only');
  } finally { await rm(other, { recursive: true, force: true, maxRetries: 5 }); }
}));
