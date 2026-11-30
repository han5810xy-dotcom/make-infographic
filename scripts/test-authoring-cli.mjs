import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuthoringTemplate, resolveAuthoring, validateAuthoredContract } from './knowledge-authoring.mjs';
import { signedRelationAudit } from './test-audit-key.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const cli = join(root, 'scripts/knowledge-authoring.mjs');
const source = `用户：我以为分数高就说明学习有效。
助手：因为分数只说明测试跑通，所以要用真实作答判断理解。真实作答才能说明理解。`;
const valid = {
  schema_version: 'knowledge-authored.v1', authoring_mode: 'authored', topic: '分数与理解',
  propositions: [
    { id: 'p1', kind: '主张', text: '分数只说明测试跑通', evidence: [{ speaker: 'assistant', turn_index: 1, text: '因为分数只说明测试跑通', verbatim: true }], provenance: 'quote', weight: 0.9 },
    { id: 'p2', kind: '步骤', text: '用真实作答判断理解', evidence: [{ speaker: 'assistant', turn_index: 1, text: '所以要用真实作答判断理解。', verbatim: true }], provenance: 'summary', weight: 0.8 },
    { id: 'p3', kind: '主张', text: '真实作答才能说明理解', evidence: [{ speaker: 'assistant', turn_index: 1, text: '真实作答才能说明理解。', verbatim: true }], provenance: 'quote', weight: 0.7 },
  ],
  relations: [], backbone: [], gaps: [], key_conclusions: [],
};

test('template is an empty contract and never fabricates model propositions', () => {
  const template = createAuthoringTemplate(source, { topic: '模板主题' });
  assert.equal(template.schema_version, 'knowledge-authored.v1');
  assert.equal(template.completion_status, 'template');
  assert.deepEqual(template.propositions, []);
  assert.deepEqual(template.relations, []);
  assert.ok(template.instructions.some((line) => line.includes('没有生成任何模型命题')));
});

test('CLI validates authored JSON with human-readable item paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'make-infographic-authoring-cli-'));
  try {
    const sourcePath = join(dir, 'source.md');
    const templatePath = join(dir, 'template.json');
    const specPath = join(dir, 'authored.json');
    const reportPath = join(dir, 'report.json');
    await writeFile(sourcePath, source);
    const generated = spawnSync(process.execPath, [cli, 'template', '--in', sourcePath, '--out', templatePath], { encoding: 'utf8', windowsHide: true });
    assert.equal(generated.status, 0, generated.stderr + generated.stdout);
    assert.deepEqual(JSON.parse(await readFile(templatePath, 'utf8')).propositions, []);
    await writeFile(specPath, JSON.stringify(valid));
    const accepted = spawnSync(process.execPath, [cli, 'validate', '--in', sourcePath, '--spec', specPath, '--out', reportPath], { encoding: 'utf8', windowsHide: true });
    assert.equal(accepted.status, 0, accepted.stderr + accepted.stdout);
    assert.match(accepted.stdout, /作者稿契约通过/);
    const report = JSON.parse(await readFile(reportPath, 'utf8'));
    assert.deepEqual(report.errors, []);
    assert.equal(report.formal_ready, false);
    const resolved = resolveAuthoring(valid, source);
    resolved.structure.quality_status = { passed: true, errors: [] };
    const audit = signedRelationAudit({
      auditor: 'test-external-auditor', audited_at: '2026-11-28T00:00:00.000Z', method: 'test fixture external review', items: [],
    }, resolved.structure);
    const auditPath = join(dir, 'audit.json');
    await writeFile(auditPath, JSON.stringify(audit));
    const formal = spawnSync(process.execPath, [cli, 'validate', '--in', sourcePath, '--spec', specPath, '--relation-audit', auditPath, '--out', reportPath], { encoding: 'utf8', windowsHide: true });
    assert.equal(formal.status, 0, formal.stderr + formal.stdout);
    assert.equal(JSON.parse(await readFile(reportPath, 'utf8')).formal_ready, true);

    const bad = structuredClone(valid);
    bad.propositions[0].evidence[0].text = '原句里没有这句话';
    bad.propositions[1].weight = '很高';
    await writeFile(specPath, JSON.stringify(bad));
    const rejected = spawnSync(process.execPath, [cli, 'validate', '--in', sourcePath, '--spec', specPath, '--out', reportPath], { encoding: 'utf8', windowsHide: true });
    assert.equal(rejected.status, 2);
    assert.match(rejected.stderr, /propositions\[0\]\.evidence\[0\]\.text/);
    assert.match(rejected.stderr, /propositions\[1\]\.weight/);
    const failed = JSON.parse(await readFile(reportPath, 'utf8'));
    assert.ok(failed.errors.length >= 2);
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('authored validation rejects examples as main conclusions and self-report as causal evidence', () => {
  const example = structuredClone(valid);
  example.propositions = [{ id: 'p1', kind: '主张', text: '小王背单词一定提高词汇量', evidence: [{ speaker: 'assistant', turn_index: 2, text: '例如，小王每天背单词，所以他的词汇量提高了。', verbatim: true }], provenance: 'summary', weight: 0.8 }];
  const exampleReport = validateAuthoredContract(example, `${source}\n助手：例如，小王每天背单词，所以他的词汇量提高了。`);
  assert.ok(exampleReport.errors.some((error) => error.path === '$.propositions[0]' && error.message.includes('例子')));

  const selfSource = '用户：我觉得我已经完全掌握了。\n助手：这种自述不能证明理解。';
  const selfReport = {
    topic: '自述与证据', propositions: [
      { id: 'p1', kind: '主张', text: '用户自述已经掌握', evidence: [{ speaker: 'user', turn_index: 0, text: '我觉得我已经完全掌握了。', verbatim: true }], provenance: 'quote', weight: 0.8 },
      { id: 'p2', kind: '主张', text: '自述证明理解', evidence: [{ speaker: 'assistant', turn_index: 1, text: '这种自述不能证明理解。', verbatim: true }], provenance: 'summary', weight: 0.8 },
    ], relations: [{ id: 'r1', from: 'p1', to: 'p2', kind: '支持', evidence: [{ speaker: 'user', turn_index: 0, text: '我觉得我已经完全掌握了。', verbatim: true }], strength: 0.9 }],
  };
  const report = validateAuthoredContract(selfReport, selfSource);
  assert.ok(report.errors.some((error) => error.path === '$.relations[0]' && error.message.includes('自述')));
});
