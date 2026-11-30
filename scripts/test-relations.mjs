import assert from 'node:assert/strict';
import { collectDialogue } from './collect.mjs';
import { evidenceIndexFromCollected } from './knowledge-contract.mjs';
import { stableQuoteId } from './contract.mjs';
import { resolveAuthoring } from './knowledge-authoring.mjs';
import { assertTrustedRelationAuditManifest, extractRelations, markRelationAuditStatus, relationReviewHash, validateRelationAuditManifest, validateRelationsSemantics } from './relations.mjs';
import { signedRelationAudit } from './test-audit-key.mjs';

const source = `用户：我以为分数高就说明学习有效。
助手：因为分数只说明测试跑通，所以要用真实作答判断理解。`;
const authored = {
  topic: '分数与理解',
  propositions: [
    { id: 'p1', kind: '主张', text: '分数高说明学习有效', evidence: [{ speaker: 'user', turn_index: 0, text: '我以为分数高就说明学习有效。', verbatim: true }], provenance: 'summary' },
    { id: 'p2', kind: '因果', text: '分数只说明测试跑通', evidence: [{ speaker: 'assistant', turn_index: 1, text: '因为分数只说明测试跑通', verbatim: true }], provenance: 'quote' },
    { id: 'p3', kind: '步骤', text: '用真实作答判断理解', evidence: [{ speaker: 'assistant', turn_index: 1, text: '所以要用真实作答判断理解。', verbatim: true }], provenance: 'summary' },
  ],
  relations: [],
  gaps: [],
};
const { structure, collected, evidenceIndex } = resolveAuthoring(authored, source);
const extracted = extractRelations(structure, collected, evidenceIndex);
assert.ok(extracted.relations.length >= 1, JSON.stringify(extracted));
const byId = new Map(structure.propositions.map((item) => [item.id, item.text]));
assert.ok(byId.get(extracted.relations[0].from).includes('分数'));
assert.ok(byId.get(extracted.relations[0].to).includes('真实作答'));
assert.ok(extracted.relations.every((relation) => relation.evidence.length && relation.strength >= 0.5));
const withRelations = { ...structure, relations: extracted.relations };
assert.deepEqual(validateRelationsSemantics(withRelations, evidenceIndex), []);
const reversed = structuredClone(withRelations);
reversed.relations[0].from = extracted.relations[0].to;
reversed.relations[0].to = extracted.relations[0].from;
assert.ok(validateRelationsSemantics(reversed, evidenceIndex).some((error) => error.includes('方向')));
const unrelatedSource = `${source}\n用户：今天天气很好。`;
const unrelatedCollected = collectDialogue(unrelatedSource);
const unrelatedIndex = evidenceIndexFromCollected(unrelatedCollected);
const unrelated = structuredClone(withRelations);
unrelated.relations[0].evidence = [{ quote_id: stableQuoteId({ speaker: 'user', turnIndex: 2, text: '今天天气很好。', documentId: unrelatedCollected.source_hash }), verbatim: true }];
unrelated.relations[0].review_hash = relationReviewHash(unrelated.relations[0], unrelatedIndex, unrelated);
assert.ok(validateRelationsSemantics(unrelated, unrelatedIndex).some((error) => error.includes('覆盖')), '行内自签 hash 不能绕过证据覆盖');
const oldStatus = markRelationAuditStatus(unrelated.relations[0], unrelated, unrelatedIndex, null);
assert.equal(oldStatus.status, 'unaudited');
assert.equal(oldStatus.reason, 'inline-review-hash-is-not-audit');

const reviewed = structuredClone(withRelations);
reviewed.relations[0].review_hash = relationReviewHash(reviewed.relations[0], evidenceIndex, reviewed);
const auditManifest = signedRelationAudit({
  auditor: 'independent-test-auditor',
  audited_at: '2026-11-28T00:00:00.000Z',
  method: 'manual-contract-test',
  items: [{ relation_id: reviewed.relations[0].id, content_hash: relationReviewHash(reviewed.relations[0], evidenceIndex, reviewed), result: 'supported' }],
}, reviewed);
assert.deepEqual(validateRelationsSemantics(reviewed, evidenceIndex, auditManifest), []);
const externallyConfirmed = structuredClone(reversed);
const confirmation = signedRelationAudit({
  auditor: auditManifest.auditor,
  audited_at: auditManifest.audited_at,
  method: auditManifest.method,
  items: [{ relation_id: externallyConfirmed.relations[0].id, content_hash: relationReviewHash(externallyConfirmed.relations[0], evidenceIndex, externallyConfirmed), result: 'supported' }],
}, externallyConfirmed);
assert.deepEqual(validateRelationsSemantics(externallyConfirmed, evidenceIndex, confirmation), [], '只有显式外部清单才能确认启发式无法判定的方向');
const remapped = structuredClone(reviewed);
remapped.propositions = remapped.propositions.map((item) => ({ ...item, id: `new_${item.id}` }));
remapped.relations[0].from = `new_${reviewed.relations[0].from}`;
remapped.relations[0].to = `new_${reviewed.relations[0].to}`;
const remappedAudit = signedRelationAudit({
  auditor: auditManifest.auditor,
  audited_at: auditManifest.audited_at,
  method: auditManifest.method,
  items: [{ relation_id: remapped.relations[0].id, content_hash: relationReviewHash(remapped.relations[0], evidenceIndex, remapped), result: 'supported' }],
}, remapped);
assert.deepEqual(validateRelationsSemantics(remapped, evidenceIndex, remappedAudit), [], '外部审计按内容哈希兼容编号重排');
const mutated = structuredClone(reviewed);
const changedEndpoint = mutated.propositions.find((item) => item.id === mutated.relations[0].from);
changedEndpoint.text = '偷换后的命题';
assert.notEqual(mutated.relations[0].review_hash, relationReviewHash(mutated.relations[0], evidenceIndex, mutated), '修改端点后旧复核必须失效');
const changedStatus = markRelationAuditStatus(mutated.relations[0], mutated, evidenceIndex, auditManifest);
assert.equal(changedStatus.audited, false, '内容变化后必须重新审计');
assert.equal(changedStatus.reason, 'content-changed-since-audit');
for (const field of ['auditor', 'audited_at', 'method']) {
  const missing = structuredClone(auditManifest);
  delete missing[field];
  assert.throws(() => validateRelationAuditManifest(missing), new RegExp(field));
}
const missingHash = structuredClone(auditManifest);
delete missingHash.items[0].content_hash;
assert.throws(() => validateRelationAuditManifest(missingHash), /content_hash/);
const rejected = signedRelationAudit({
  auditor: auditManifest.auditor,
  audited_at: auditManifest.audited_at,
  method: auditManifest.method,
  items: [{ relation_id: reviewed.relations[0].id, content_hash: relationReviewHash(reviewed.relations[0], evidenceIndex, reviewed), result: 'rejected' }],
}, reviewed);
assert.ok(validateRelationsSemantics(reviewed, evidenceIndex, rejected).some((error) => error.includes('外部关系审计已拒绝')));
const legacy = { ...auditManifest, schema_version: 'relation-audit.v1' };
delete legacy.signature;
delete legacy.key_id;
assert.throws(() => validateRelationsSemantics(reviewed, evidenceIndex, legacy), /旧版无签名/);
const tampered = structuredClone(auditManifest);
tampered.items[0].result = 'rejected';
assert.throws(() => assertTrustedRelationAuditManifest(tampered), /签名验证失败/);
console.log(JSON.stringify(extracted.relations, null, 2));
console.log('relations OK');
