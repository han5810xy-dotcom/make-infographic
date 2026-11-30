import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startCli, opt, checkFlags, wantsHelp } from './console.mjs';
import { assertConceptIdentities, assertFormalArtifact, PROVENANCE, RELATION_KINDS, structureId } from './knowledge-contract.mjs';
import { assertTrustedRelationAuditManifest, relationAuditManifestHash, relationReviewHash } from './relations.mjs';

const usage = '用法：node scripts/publish.mjs --structure 作者稿结构.json --out 公开目录 --consent "我确认发布" [--relation-audit 外部审计.json] [--png 图片.png] [--site 站点根目录]';

export function scrubArtifact(structure, relationAudit = null, evidenceIndex = null) {
  if (!/^s_[a-f0-9]{16}$/.test(structure?.id || '') || !Array.isArray(structure.propositions)) throw new Error('这不是可发布的知识结构。');
  if (typeof structure.topic !== 'string' || !structure.topic.trim() || structure.topic.length > 60) throw new Error('发布主题必须是非空字符串，且不超过 60 字。');
  if ((structure.headline != null && typeof structure.headline !== 'string') || (structure.subhead != null && typeof structure.subhead !== 'string')) throw new Error('发布标题与副标题必须是字符串。');
  assertConceptIdentities(structure, '发布');
  if (structure.id !== structureId(structure)) throw new Error('发布边界的 structure.id 与内容哈希不一致。');
  assertFormalArtifact(structure, '发布');
  const byId = new Map(structure.propositions.map((item) => [item.id, item.concept_id]));
  if (byId.size !== structure.propositions.length || new Set(byId.values()).size !== byId.size) throw new Error('发布产物有重复命题或概念身份。');
  for (const item of structure.propositions) if (!PROVENANCE.includes(item.provenance)) throw new Error(`命题 ${item.id} 的来源标记不合法。`);
  const relationKeys = new Set();
  const relations = (structure.relations || []).filter((item) => item.from !== item.to && byId.has(item.from) && byId.has(item.to)).map((item) => {
    if (!RELATION_KINDS.includes(item.kind)) throw new Error(`关系 ${item.id || '未编号'} 的种类不合法。`);
    const key = `${item.from}|${item.to}|${item.kind}`;
    if (relationKeys.has(key)) throw new Error('发布产物有重复关系。');
    relationKeys.add(key);
    return { from: byId.get(item.from), to: byId.get(item.to), kind: item.kind };
  });
  if (!relationAudit) throw new Error('正式发布需要外部 --relation-audit v2 签名清单；自动候选、零关系草稿或行内自签都不能发布。');
  assertTrustedRelationAuditManifest(relationAudit);
  if (relations.length && !evidenceIndex) throw new Error('发布关系必须提供 .evidence.json 证据索引以重算当前内容哈希。');
  const manifestHash = relationAuditManifestHash(relationAudit);
  if (relationAudit.structure_hash !== structure.formal_content_hash) throw new Error('外部审计对应的正式结构语义哈希不一致。');
  if (!structure.relation_audit_manifest || relationAuditManifestHash(structure.relation_audit_manifest) !== manifestHash) throw new Error('发布输入与结构内嵌审计清单不一致。');
  for (const relation of (structure.relations || []).filter((item) => item.from !== item.to && byId.has(item.from) && byId.has(item.to))) {
    const currentHash = relationReviewHash(relation, evidenceIndex, structure);
    if (currentHash !== relation.audit_content_hash) throw new Error(`${relation.id}：当前关系内容哈希与签名审计不一致。`);
    const item = relationAudit.items.find((entry) => entry.relation_id === relation.id && entry.content_hash === currentHash)
      || relationAudit.items.find((entry) => entry.content_hash === currentHash);
    if (!item || item.result !== 'supported') throw new Error(`${relation.id}：外部审计清单没有支持当前关系内容。`);
    if (relation.audit_manifest_hash !== manifestHash) throw new Error(`${relation.id}：关系审计清单哈希与发布结构不一致。`);
  }
  return {
    schema_version: 'public-knowledge-artifact.v1',
    structure_id: structure.id,
    topic: structure.topic,
    headline: structure.headline || '',
    subhead: structure.subhead || '',
    propositions: structure.propositions.map((item) => ({ concept_id: item.concept_id, kind: item.kind, text: item.text, provenance: item.provenance })),
    relations,
  };
}

async function main(argv) {
  checkFlags(argv, ['structure', 'out', 'consent', 'relation-audit', 'png', 'site', 'help']);
  if (wantsHelp(argv) || !argv.length) { console.log(usage); return 0; }
  if (opt(argv, 'consent') !== '我确认发布') throw new Error('发布是可见操作。确认只公开知识产物后，加 --consent "我确认发布"。');
  const input = opt(argv, 'structure');
  const out = opt(argv, 'out');
  if (!input || !out) throw new Error(usage);
  const structure = JSON.parse(await readFile(resolve(input), 'utf8'));
  const auditPath = opt(argv, 'relation-audit');
  const relationAudit = auditPath ? JSON.parse(await readFile(resolve(auditPath), 'utf8')) : null;
  let evidenceIndex = null;
  if ((structure.relations || []).some((item) => item.from !== item.to)) {
    const sidecar = resolve(input).replace(/\.json$/i, '.evidence.json');
    const raw = JSON.parse(await readFile(sidecar, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('证据索引必须是对象。');
    evidenceIndex = new Map(Object.entries(raw));
  }
  const artifact = scrubArtifact(structure, relationAudit, evidenceIndex);
  const target = resolve(out);
  const site = opt(argv, 'site');
  const siteRoot = site ? resolve(site) : '';
  const siteImporter = siteRoot ? await import(pathToFileURL(join(siteRoot, 'tools/import-published.mjs')).href) : null;
  if (siteImporter && typeof siteImporter.importPublished !== 'function') throw new Error('站点导入器没有导出 importPublished。');
  await mkdir(target, { recursive: true });
  await writeFile(join(target, 'artifact.json'), `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
  const png = opt(argv, 'png');
  if (png) await writeFile(join(target, 'artifact.png'), await readFile(resolve(png)));
  if (siteImporter) await siteImporter.importPublished({ input: target, target: join(siteRoot, 'web'), prune: false });
  console.log(`公开产物已写出：${target}`);
  console.log('只包含命题、关系与可选图片；来源原句、证据 ID、学习事件与私有状态未导出。');
  return 0;
}

startCli(import.meta.url, 'publish', main);
