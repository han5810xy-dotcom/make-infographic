import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { formalStructureHash, stableConceptId } from './knowledge-contract.mjs';
import { resolveAuthoring } from './knowledge-authoring.mjs';
import { signedRelationAudit } from './test-audit-key.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const tool = join(root, '../site/tools/import-published.mjs');
const firstConcept = stableConceptId({ kind: '主张', text: '自己的话才留下学习证据' });
const secondConcept = stableConceptId({ kind: '主张', text: '重复阅读只增加熟悉感' });
const artifact = {
  schema_version: 'public-knowledge-artifact.v1', structure_id: 's_1234567890abcdef', topic: '学习', headline: '公开的判断', subhead: '一件主动公开的作品',
  propositions: [
    { concept_id: firstConcept, kind: '主张', text: '自己的话才留下学习证据', provenance: 'summary' },
    { concept_id: secondConcept, kind: '主张', text: '重复阅读只增加熟悉感', provenance: 'summary' },
  ],
  relations: [{ from: secondConcept, to: firstConcept, kind: '支持' }],
};
const workspace = async (run) => {
  const dir = await mkdtemp(join(tmpdir(), 'make-infographic-published-'));
  try { return await run(dir); } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
};
const runImport = (input, out, extra = []) => spawnSync(process.execPath, [tool, '--in', input, '--out', out, ...extra], { encoding: 'utf8', windowsHide: true });

test('published import renders only whitelisted artifact fields', async () => workspace(async (dir) => {
  const input = join(dir, 'input');
  const out = join(dir, 'web');
  await mkdir(input);
  await writeFile(join(input, 'artifact.json'), JSON.stringify(artifact));
  const result = runImport(input, out);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(await readFile(join(out, 'data/published.json'), 'utf8'));
  assert.equal(data.items.length, 1);
  const detail = await readFile(join(out, 'published/s_1234567890abcdef.html'), 'utf8');
  assert.match(detail, /自己的话才留下学习证据/);
  assert.doesNotMatch(detail, /evidence|events|source_hash|mastery/);
  assert.doesNotMatch(detail, /c_[a-f0-9]{16}/);
  assert.match(detail, /重复阅读只增加熟悉感/);
  assert.match(await readFile(join(out, 'published.html'), 'utf8'), /公开的判断/);
}));

test('published import rejects private fields and preserves unrelated files', async () => workspace(async (dir) => {
  const input = join(dir, 'input');
  const out = join(dir, 'web');
  await mkdir(input);
  await mkdir(join(out, 'published'), { recursive: true });
  await writeFile(join(out, 'published/user-notes.txt'), 'keep');
  await writeFile(join(input, 'artifact.json'), JSON.stringify({ ...artifact, evidence: [{ text: 'private quote' }] }));
  const rejected = runImport(input, out);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /私有字段/);
  await writeFile(join(input, 'artifact.json'), JSON.stringify(artifact));
  const accepted = runImport(input, out);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(await readFile(join(out, 'published/user-notes.txt'), 'utf8'), 'keep');
  await rm(join(input, 'artifact.json'));
  const emptied = runImport(input, out);
  assert.equal(emptied.status, 0, emptied.stderr);
  await assert.rejects(() => access(join(out, 'published/s_1234567890abcdef.html')));
  assert.equal(await readFile(join(out, 'published/user-notes.txt'), 'utf8'), 'keep');
}));

test('published cleanup rejects Windows backslash traversal and preserves outside files', async () => workspace(async (dir) => {
  const input = join(dir, 'input');
  const out = join(dir, 'web');
  const victim = join(dir, 'victim.txt');
  await mkdir(input);
  await mkdir(out, { recursive: true });
  await writeFile(join(input, 'artifact.json'), JSON.stringify(artifact));
  await writeFile(victim, 'keep', 'utf8');
  await writeFile(join(out, 'app.js'), 'keep-app', 'utf8');
  await writeFile(join(out, '.published-manifest.json'), JSON.stringify({ files: ['published\\..\\..\\victim.txt', 'published/../app.js'] }), 'utf8');
  const result = runImport(input, out);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(victim, 'utf8'), 'keep');
  assert.equal(await readFile(join(out, 'app.js'), 'utf8'), 'keep-app');
}));

test('consent-based publish merges whitelisted artifacts into site manifests and query routes', async () => workspace(async (dir) => {
  const site = join(dir, 'site');
  const web = join(site, 'web');
  await mkdir(join(site, 'tools'), { recursive: true });
  const importer = pathToFileURL(join(root, '../site/tools/import-published.mjs')).href;
  await writeFile(join(site, 'tools/import-published.mjs'), `export { importPublished } from ${JSON.stringify(importer)};\n`);
  const makeStructure = (id, headline, first, second) => {
    const source = `助手：${first}。${second}。`;
    const structure = resolveAuthoring({
      topic: '学习', headline, subhead: '主动公开的测试作品',
      propositions: [
        { id: 'p1', kind: '主张', layer: 'main', text: first, evidence: [{ speaker: 'assistant', turn_index: 0, text: `${first}。`, verbatim: true }], provenance: 'summary', weight: 0.9 },
        { id: 'p2', kind: '主张', layer: 'main', text: second, evidence: [{ speaker: 'assistant', turn_index: 0, text: `${second}。`, verbatim: true }], provenance: 'summary', weight: 0.8 },
      ],
      relations: [], topo: 'chain', backbone: ['p1', 'p2'], gaps: [],
    }, source).structure;
    structure.quality_status = { passed: true, errors: [] };
    structure.formal_content_hash = formalStructureHash(structure);
    structure.relation_audit_manifest = signedRelationAudit({
      auditor: 'test-external-auditor', audited_at: '2026-11-28T00:00:00.000Z', method: 'test fixture external review', items: [],
    }, structure);
    structure.source_hash = 'PRIVATE-SOURCE';
    structure.events = [{ answer: 'PRIVATE-ANSWER' }];
    structure.private_quote = 'PRIVATE-QUOTE';
    return structure;
  };
  const publish = async (name, structure, consent = true) => {
    const source = join(dir, `${name}.json`);
    const audit = join(dir, `${name}-audit.json`);
    const out = join(dir, name);
    await writeFile(source, JSON.stringify(structure));
    await writeFile(audit, JSON.stringify(structure.relation_audit_manifest));
    const args = [join(root, 'scripts/publish.mjs'), '--structure', source, '--out', out, '--site', site, '--relation-audit', audit];
    if (consent) args.push('--consent', '我确认发布');
    return { out, result: spawnSync(process.execPath, args, { encoding: 'utf8', windowsHide: true }) };
  };
  const firstStructure = makeStructure('s_1234567890abcdef', '第一件公开作品', '自己的话才留下学习证据', '重复阅读只增加熟悉感');
  const first = await publish('first', firstStructure);
  assert.equal(first.result.status, 0, first.result.stderr + first.result.stdout);
  const second = await publish('second', makeStructure('s_fedcba0987654321', '第二件公开作品', '解释能暴露理解漏洞', '反馈应当指向可观察行为'));
  assert.equal(second.result.status, 0, second.result.stderr + second.result.stdout);
  const denied = await publish('denied', makeStructure('s_aaaaaaaaaaaaaaaa', '不应发布', '没有同意不能公开', '私有状态必须保留'), false);
  assert.notEqual(denied.result.status, 0);
  assert.match(denied.result.stderr, /--consent/);
  await assert.rejects(() => access(denied.out));

  const published = JSON.parse(await readFile(join(web, 'data/published.json'), 'utf8'));
  assert.equal(published.items.length, 2, '增量发布不能删除已有作品');
  const structures = JSON.parse(await readFile(join(web, 'data/structures.json'), 'utf8'));
  const cards = JSON.parse(await readFile(join(web, 'data/library.json'), 'utf8'));
  assert.equal(structures.items.length, 2);
  assert.equal(cards.items.length, 2);
  assert.ok(cards.items.every((item) => item.href.startsWith('structure.html?id=') && item.public));
  const publicText = JSON.stringify({ published, structures, cards });
  for (const forbidden of ['PRIVATE-SOURCE', 'PRIVATE-ANSWER', 'PRIVATE-QUOTE', 'evidence', 'weight', 'events']) assert.ok(!publicText.includes(forbidden), forbidden);
  const list = await readFile(join(web, 'published.html'), 'utf8');
  assert.ok(list.includes(`structure.html?id=${firstStructure.id}`));
  assert.match(list, /第二件公开作品/);
  const svgs = JSON.parse(await readFile(join(web, 'data/structure-svgs.json'), 'utf8'));
  assert.ok(svgs[`${firstStructure.id}:overview`]);
  assert.deepEqual(await readdir(first.out), ['artifact.json']);
}));
