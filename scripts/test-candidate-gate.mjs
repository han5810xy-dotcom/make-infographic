import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finalizeStructure, formalStructureHash, sha256, validateStructure } from './knowledge-contract.mjs';
import { runKnowledgeWorkflow } from './workflow.mjs';
import { buildStructureSvg } from './render-structure.mjs';
import { relationReviewHash } from './relations.mjs';
import { scrubArtifact } from './publish.mjs';
import { importLearning, learningState, syncLearning } from './learning-core.mjs';
import { signedRelationAudit } from './test-audit-key.mjs';

const source = `用户：我以为分数高就说明学习有效。
助手：因为分数只说明测试跑通，所以要用真实作答判断理解。真实作答才能说明理解。`;
const authored = {
  topic: '分数与理解',
  propositions: [
    { id: 'p1', kind: '主张', text: '分数高说明学习有效', evidence: [{ speaker: 'user', turn_index: 0, text: '我以为分数高就说明学习有效。', verbatim: true }], provenance: 'summary', weight: 0.7 },
    { id: 'p2', kind: '因果', text: '分数只说明测试跑通', evidence: [{ speaker: 'assistant', turn_index: 1, text: '因为分数只说明测试跑通', verbatim: true }], provenance: 'quote', weight: 0.9 },
    { id: 'p3', kind: '步骤', text: '用真实作答判断理解', evidence: [{ speaker: 'assistant', turn_index: 1, text: '所以要用真实作答判断理解。', verbatim: true }], provenance: 'summary', weight: 0.8 },
  ],
  relations: [{ id: 'r1', from: 'p2', to: 'p3', kind: '支持', evidence: [{ speaker: 'assistant', turn_index: 1, text: '因为分数只说明测试跑通，所以要用真实作答判断理解。', verbatim: true }], strength: 0.9 }],
  gaps: [], key_conclusions: ['分数只说明测试跑通', '用真实作答判断理解'],
};

async function writeStructure(dir, workflow, name) {
  await mkdir(join(dir, 'infographics'), { recursive: true });
  for (let index = 0; index < workflow.structures.length; index++) {
    const structure = workflow.structures[index];
    structure.source_hash = sha256(source);
    await writeFile(join(dir, 'infographics', `${name}-${index}.json`), JSON.stringify(structure));
    await writeFile(join(dir, 'infographics', `${name}-${index}.source.md`), source);
    await writeFile(join(dir, 'infographics', `${name}-${index}.evidence.json`), JSON.stringify(Object.fromEntries(workflow.evidenceIndex)));
  }
}

test('automatic propositions and relations are explicit candidates and cannot pollute learning or publishing', async () => {
  const workflow = await runKnowledgeWorkflow(source);
  assert.ok(workflow.stats.candidate_structures >= 1);
  for (const structure of workflow.structures) {
    assert.equal(structure.authoring_mode, 'auto-candidate');
    assert.equal(structure.candidate_only, true);
    assert.equal(structure.publication_status, 'candidate_only');
    assert.ok(structure.propositions.every((item) => item.candidate_only === true));
    assert.ok(structure.relations.every((item) => item.candidate_only === true));
    assert.deepEqual(validateStructure(structure, { evidenceIndex: workflow.evidenceIndex }).errors, []);
    const svg = buildStructureSvg(structure, structure.views[0]);
    assert.match(svg, /自动候选 · 非正式 · 待人工复核/);
    assert.ok(!svg.includes('>结论<'), '候选图不能把候选结论标成正式结论');
    assert.throws(() => scrubArtifact(structure), /自动候选|候选命题/);
  }
  const forged = finalizeStructure({
    ...workflow.structures[0],
    authoring_mode: 'authored', candidate_only: false, publication_status: 'ready',
    propositions: workflow.structures[0].propositions.map((item) => ({ ...item, candidate_only: false })),
    relations: workflow.structures[0].relations.map((item) => ({ ...item, candidate_only: false })),
  });
  forged.formal_content_hash = formalStructureHash(forged);
  assert.throws(() => scrubArtifact(forged), /作者稿来源/);
  const dir = await mkdtemp(join(tmpdir(), 'make-infographic-candidate-gate-'));
  try {
    await writeStructure(dir, workflow, 'auto');
    const registry = await syncLearning(dir);
    assert.equal(registry.concepts.length, 0);
    const bundle = { schema_version: 'learning.v1', registry: { schema_version: 'learning.v1', concepts: [] }, events: [], aliases: {}, assets: workflow.structures.map((structure) => ({ structure, evidence: Object.fromEntries(workflow.evidenceIndex), source })) };
    await assert.rejects(() => importLearning(dir, bundle), /质量门拒绝|候选/);
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('authored plus external relation audit is the formal path; unaudited authoring stays out', async () => {
  const draft = await runKnowledgeWorkflow(source, { authored });
  assert.equal(draft.structure.authoring_mode, 'authored');
  assert.equal(draft.structure.publication_status, 'needs_relation_audit');
  assert.ok(draft.structure.propositions.every((item) => item.candidate_only === false));
  assert.ok(draft.structure.relations.every((item) => item.candidate_only === false && item.audit_status === 'unaudited'));
  assert.match(buildStructureSvg(draft.structure, draft.structure.views[0]), /作者稿 · 关系待外部审计/);
  const relation = draft.structure.relations[0];
  const manifest = signedRelationAudit({
    auditor: 'independent-test-auditor', audited_at: '2026-11-28T00:00:00.000Z', method: 'manual-contract-test',
    items: [
      { relation_id: relation.id, content_hash: relationReviewHash(relation, draft.evidenceIndex, draft.structure), result: 'supported' },
      { relation_id: 'r_fake', content_hash: 'a'.repeat(64), result: 'supported' },
    ],
  }, draft.structure);
  const audited = await runKnowledgeWorkflow(source, { authored, relationAudit: manifest });
  assert.equal(audited.structure.publication_status, 'ready');
  assert.equal(audited.structure.relations[0].audit_status, 'audited');
  assert.equal(scrubArtifact(audited.structure, manifest, audited.evidenceIndex).relations.length, 1);
  const swappedHash = structuredClone(audited.structure);
  swappedHash.relations[0].audit_content_hash = 'a'.repeat(64);
  assert.throws(() => scrubArtifact(swappedHash, manifest, audited.evidenceIndex), /当前关系内容哈希/);
  const preview = structuredClone(audited.structure);
  preview.audit_preview = true;
  assert.throws(() => scrubArtifact(preview, manifest), /审计预览/);
  assert.throws(() => scrubArtifact(audited.structure), /需要外部 --relation-audit/);

  const dir = await mkdtemp(join(tmpdir(), 'make-infographic-authored-gate-'));
  try {
    await writeStructure(dir, draft, 'draft');
    assert.equal((await syncLearning(dir)).concepts.length, 0, '未外部审计的作者稿关系不能进入正式学习库');
    await writeStructure(dir, audited, 'audited');
    const registry = await syncLearning(dir);
    assert.equal(registry.concepts.length, 3);
    const forged = structuredClone(audited.structure);
    forged.relation_audit_manifest.items[0].result = 'rejected';
    await writeStructure(dir, { ...audited, structures: [forged] }, 'forged-audit');
    await assert.rejects(() => syncLearning(dir), /签名验证失败/);
    assert.equal((await learningState(dir)).registry.concepts.length, 3);
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
});
