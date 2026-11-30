import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { collectDialogue } from './collect.mjs';
import { stableQuoteId } from './contract.mjs';
import { startCli, opt, checkFlags, wantsHelp } from './console.mjs';
import { authoringSpecHash, finalizeStructure, evidenceIndexFromCollected, LAYERS, PROPOSITION_KINDS, PROVENANCE, RELATION_KINDS, TOPOLOGIES, validateStructure, visibleLen } from './knowledge-contract.mjs';
import { assertTrustedRelationAuditManifest, validateRelationsSemantics } from './relations.mjs';

export const AUTHORING_SCHEMA = 'knowledge-authored.v1';

function resolveEvidence(item, collected) {
  const utterance = (collected.utterances || []).find((entry) => entry.speaker === item.speaker && entry.turn_index === item.turn_index);
  if (!utterance) throw new Error(`找不到第 ${item.turn_index} 轮的${item.speaker}发言`);
  const text = String(item.text || '').trim();
  if (!text || !utterance.text.includes(text)) throw new Error(`evidence 不能逐字引回原文：${text}`);
  return {
    quote_id: stableQuoteId({ speaker: item.speaker, turnIndex: item.turn_index, text, documentId: collected.source_hash }),
    document_id: collected.source_hash,
    quote_id_scheme: 'quote-id.source-v1',
    speaker: item.speaker,
    turn_index: item.turn_index,
    verbatim: item.verbatim !== false,
  };
}

export function resolveAuthoring(authored, source) {
  if (!authored || typeof authored !== 'object' || Array.isArray(authored)) throw new Error('作者结构不是对象');
  if (authored.authoring_mode != null && authored.authoring_mode !== 'authored') throw new Error('authoring_mode 必须是 authored；自动候选不能伪装成作者稿。');
  if (authored.candidate_only === true) throw new Error('candidate_only=true 的自动候选不能作为 authored 作者稿。');
  const collected = collectDialogue(source);
  const evidenceIndex = evidenceIndexFromCollected(collected);
  const resolveIntoIndex = (item) => {
    const resolved = resolveEvidence(item, collected);
    const utterance = (collected.utterances || []).find((entry) => entry.speaker === item.speaker && entry.turn_index === item.turn_index);
    evidenceIndex.set(resolved.quote_id, { ...resolved, text: item.text, source_text: utterance?.text || item.text });
    return resolved;
  };
  const structure = {
    topic: authored.topic,
    headline: authored.headline || '',
    subhead: authored.subhead || '',
    weight_source: authored.weight_source || 'auto',
    backbone_source: authored.backbone_source || (authored.backbone?.length ? 'authored' : 'auto'),
    authoring_mode: 'authored',
    overview: authored.overview === true,
    propositions: (authored.propositions || []).map((proposition) => ({
      id: proposition.id,
      kind: proposition.kind,
      layer: proposition.layer || (proposition.kind === '例子' ? 'example' : 'main'),
      text: proposition.text,
      evidence: (proposition.evidence || []).map((item) => resolveIntoIndex(item)),
      weight: Number.isFinite(proposition.weight) ? proposition.weight : 0.5,
      provenance: proposition.provenance,
    })),
    relations: (authored.relations || []).map((relation) => ({
      id: relation.id,
      from: relation.from,
      to: relation.to,
      kind: relation.kind,
      evidence: (relation.evidence || []).map((item) => {
        const resolved = resolveIntoIndex(item);
        return { quote_id: resolved.quote_id, verbatim: true };
      }),
      strength: Number.isFinite(relation.strength) ? relation.strength : 0.5,
      review_hash: relation.review_hash || '',
      audit_status: 'unaudited',
      audit_reason: 'missing-external-audit',
    })),
    topo: authored.topo || 'network',
    topo_source: authored.topo ? 'authored' : 'auto',
    backbone: authored.backbone || [],
    gaps: authored.gaps || [],
    key_conclusions: authored.key_conclusions || [],
    views: authored.views,
  };
  structure.authoring_mode = 'authored';
  structure.authoring_spec = structuredClone(authored);
  structure.authoring_spec_hash = authoringSpecHash(structure.authoring_spec);
  return { structure: finalizeStructure(structure), collected, evidenceIndex };
}

export function createAuthoringTemplate(source, { topic = '' } = {}) {
  const collected = collectDialogue(source);
  return {
    schema_version: AUTHORING_SCHEMA,
    authoring_mode: 'authored',
    completion_status: 'template',
    topic,
    source: { document_id: collected.source_hash, turn_count: collected.utterances?.length || 0 },
    propositions: [],
    relations: [],
    backbone: [],
    gaps: [],
    key_conclusions: [],
    views: [],
    instructions: [
      '这里只生成空契约，没有生成任何模型命题。请宿主模型阅读 --in 对话后填写。',
      '每条命题必须写 kind、text、provenance、weight 和 1~2 条逐字 evidence。',
      'evidence 写 speaker、turn_index、text、verbatim；脚本只核对原句，不判断语义真伪。',
      '关系写 from/to/kind/strength 和逐字 evidence；正式路径还必须提供外部 relation-audit。',
      '证据不足时写 gaps 或弃权，不要补造结论。',
    ],
  };
}

function authoredShapeErrors(authored, source) {
  const errors = [];
  const add = (path, message) => errors.push({ path, message });
  if (!authored || typeof authored !== 'object' || Array.isArray(authored)) { add('$', '作者稿必须是 JSON 对象'); return errors; }
  if (authored.schema_version != null && authored.schema_version !== AUTHORING_SCHEMA) add('$.schema_version', `必须是 ${AUTHORING_SCHEMA}`);
  if (authored.authoring_mode != null && authored.authoring_mode !== 'authored') add('$.authoring_mode', '必须是 authored');
  if (authored.candidate_only === true) add('$.candidate_only', '自动候选不能作为作者稿');
  if (typeof authored.topic !== 'string' || !authored.topic.trim() || visibleLen(authored.topic) > 60) add('$.topic', '必须是非空主题，且不超过 60 字');
  for (const field of ['headline', 'subhead']) if (authored[field] != null && typeof authored[field] !== 'string') add(`$.${field}`, '必须是字符串');
  if (!Array.isArray(authored.propositions) || !authored.propositions.length) add('$.propositions', '至少需要一条模型填写的命题');
  if (Array.isArray(authored.propositions) && authored.propositions.length > 30) add('$.propositions', '超过 30 条，请拆分主题');
  const collected = typeof source === 'string' ? collectDialogue(source) : { utterances: [] };
  const propositionIds = new Set();
  const evidenceError = (item, path) => {
    if (!item || typeof item !== 'object') { add(path, 'evidence 必须是对象'); return; }
    if (!['user', 'assistant'].includes(item.speaker)) add(`${path}.speaker`, '只能是 user 或 assistant');
    if (!Number.isInteger(item.turn_index) || item.turn_index < 0) add(`${path}.turn_index`, '必须是非负整数');
    if (typeof item.text !== 'string' || !item.text.trim()) add(`${path}.text`, '必须填写逐字原句');
    if (item.verbatim != null && typeof item.verbatim !== 'boolean') add(`${path}.verbatim`, '必须是布尔值');
    const utterance = collected.utterances?.find((entry) => entry.speaker === item.speaker && entry.turn_index === item.turn_index);
    if (!utterance && ['user', 'assistant'].includes(item.speaker) && Number.isInteger(item.turn_index) && item.turn_index >= 0) add(path, `找不到第 ${item.turn_index} 轮的${item.speaker}发言`);
    if (utterance && item.text && !utterance.text.includes(item.text)) add(`${path}.text`, '不能逐字引回 --in 来源');
  };
  for (let index = 0; index < (authored.propositions || []).length; index++) {
    const proposition = authored.propositions[index];
    const path = `$.propositions[${index}]`;
    if (!proposition || typeof proposition !== 'object' || Array.isArray(proposition)) { add(path, '命题必须是对象'); continue; }
    if (!/^p\d+(?:_[a-f0-9]{8})?$/.test(proposition.id || '')) add(`${path}.id`, '必须形如 p1 或 p1_abcd1234');
    if (propositionIds.has(proposition.id)) add(`${path}.id`, '命题 id 重复');
    propositionIds.add(proposition.id);
    if (!PROPOSITION_KINDS.includes(proposition.kind)) add(`${path}.kind`, `只接受 ${PROPOSITION_KINDS.join(' / ')}`);
    if (typeof proposition.text !== 'string' || !proposition.text.trim() || visibleLen(proposition.text) > 60) add(`${path}.text`, '必须是非空命题，且不超过 60 字');
    if (!Array.isArray(proposition.evidence) || !proposition.evidence.length) add(`${path}.evidence`, '至少需要一条逐字证据');
    if (Array.isArray(proposition.evidence) && proposition.evidence.length > 2) add(`${path}.evidence`, '最多两条证据');
    for (let evidenceIndex = 0; evidenceIndex < (proposition.evidence || []).length; evidenceIndex++) evidenceError(proposition.evidence[evidenceIndex], `${path}.evidence[${evidenceIndex}]`);
    if (!Number.isFinite(proposition.weight) || proposition.weight < 0 || proposition.weight > 1) add(`${path}.weight`, '模型必须填写 0~1 的权重');
    if (!PROVENANCE.includes(proposition.provenance)) add(`${path}.provenance`, `只接受 ${PROVENANCE.join(' / ')}`);
    if (proposition.layer != null && !LAYERS.includes(proposition.layer)) add(`${path}.layer`, `只接受 ${LAYERS.join(' / ')}`);
    if (proposition.candidate_only === true) add(`${path}.candidate_only`, '作者稿命题不能标成自动候选');
  }
  if (authored.relations != null && !Array.isArray(authored.relations)) add('$.relations', '必须是数组');
  const relationIds = new Set();
  const relationKeys = new Set();
  for (let index = 0; index < (authored.relations || []).length; index++) {
    const relation = authored.relations[index];
    const path = `$.relations[${index}]`;
    if (!relation || typeof relation !== 'object' || Array.isArray(relation)) { add(path, '关系必须是对象'); continue; }
    if (!/^r\d+(?:_[a-f0-9]{8})?$/.test(relation.id || '')) add(`${path}.id`, '必须形如 r1 或 r1_abcd1234');
    if (relationIds.has(relation.id)) add(`${path}.id`, '关系 id 重复');
    relationIds.add(relation.id);
    if (!propositionIds.has(relation.from)) add(`${path}.from`, '起点命题不存在');
    if (!propositionIds.has(relation.to)) add(`${path}.to`, '终点命题不存在');
    if (relation.from === relation.to) add(`${path}.to`, '不能连接自身');
    if (!RELATION_KINDS.includes(relation.kind)) add(`${path}.kind`, `只接受 ${RELATION_KINDS.join(' / ')}`);
    if (!Array.isArray(relation.evidence) || !relation.evidence.length) add(`${path}.evidence`, '至少需要一条讲述关系的逐字原句');
    for (let evidenceIndex = 0; evidenceIndex < (relation.evidence || []).length; evidenceIndex++) {
      evidenceError(relation.evidence[evidenceIndex], `${path}.evidence[${evidenceIndex}]`);
      if (relation.evidence[evidenceIndex]?.verbatim === false) add(`${path}.evidence[${evidenceIndex}].verbatim`, '关系证据必须逐字引用');
    }
    if (!Number.isFinite(relation.strength) || relation.strength < 0 || relation.strength > 1) add(`${path}.strength`, '模型必须填写 0~1 的关系强度');
    if (relation.candidate_only === true) add(`${path}.candidate_only`, '作者稿关系不能标成自动候选');
    const key = `${relation.from}|${relation.to}|${relation.kind}`;
    if (relationKeys.has(key)) add(path, '关系重复');
    relationKeys.add(key);
  }
  if (authored.topo != null && !TOPOLOGIES.includes(authored.topo)) add('$.topo', `只接受 ${TOPOLOGIES.join(' / ')}`);
  if (authored.backbone != null && !Array.isArray(authored.backbone)) add('$.backbone', '必须是命题 id 数组');
  if (Array.isArray(authored.backbone)) for (let index = 0; index < authored.backbone.length; index++) if (!propositionIds.has(authored.backbone[index])) add(`$.backbone[${index}]`, '指向不存在的命题');
  if (authored.gaps != null && !Array.isArray(authored.gaps)) add('$.gaps', '必须是数组');
  for (let index = 0; index < (authored.gaps || []).length; index++) {
    const gap = authored.gaps[index];
    if (!gap || typeof gap.missing !== 'string' || typeof gap.why !== 'string') add(`$.gaps[${index}]`, '必须填写 missing 和 why');
  }
  if (authored.key_conclusions != null && (!Array.isArray(authored.key_conclusions) || authored.key_conclusions.some((item) => typeof item !== 'string'))) add('$.key_conclusions', '必须是字符串数组');
  if (authored.views != null && !Array.isArray(authored.views)) add('$.views', '必须是数组');
  return errors;
}

function contractErrorPath(message, structure) {
  const id = message.match(/^(p\d+(?:_[a-f0-9]{8})?|r\d+(?:_[a-f0-9]{8})?)/)?.[1];
  if (id) {
    const propositionIndex = structure.propositions.findIndex((item) => item.id === id);
    if (propositionIndex >= 0) return `$.propositions[${propositionIndex}]`;
    const relationIndex = structure.relations.findIndex((item) => item.id === id);
    if (relationIndex >= 0) return `$.relations[${relationIndex}]`;
  }
  if (message.startsWith('topic')) return '$.topic';
  if (message.startsWith('topo')) return '$.topo';
  if (message.startsWith('backbone')) return '$.backbone';
  if (message.startsWith('gaps')) return '$.gaps';
  return '$';
}

export function validateAuthoredContract(authored, source, { relationAudit = null } = {}) {
  const errors = authoredShapeErrors(authored, source);
  const warnings = [];
  let structure = null;
  let evidenceIndex = null;
  if (!errors.length) {
    try {
      const resolved = resolveAuthoring(authored, source);
      structure = resolved.structure;
      evidenceIndex = resolved.evidenceIndex;
      const contract = validateStructure(structure, { evidenceIndex, stage: 'm1' });
      for (const message of contract.errors) errors.push({ path: contractErrorPath(message, structure), message });
      for (const message of contract.warnings) warnings.push({ path: '$', message });
    } catch (error) {
      errors.push({ path: '$', message: error.message });
    }
  }
  if (structure && relationAudit) {
    try {
      assertTrustedRelationAuditManifest(relationAudit);
      for (const message of validateRelationsSemantics(structure, evidenceIndex, relationAudit)) {
        const id = message.match(/^(r\d+(?:_[a-f0-9]{8})?)/)?.[1];
        const index = structure.relations.findIndex((item) => item.id === id);
        errors.push({ path: `$.relations[${Math.max(0, index)}]`, message });
      }
    } catch (error) {
      errors.push({ path: '$.relationAudit', message: error.message });
    }
  } else if (structure?.relations?.length && !relationAudit) {
    warnings.push({ path: '$.relations', message: '契约可通过，但没有外部 relation audit；不能作为正式发布或学习路径。' });
  }
  return {
    schema_version: 'authored-validation.v1',
    errors, warnings,
    formal_ready: errors.length === 0 && !!relationAudit,
    ...(structure ? { structure, evidenceIndex } : {}),
  };
}

const usage = `用法：node scripts/knowledge-authoring.mjs template --in 对话.md --out authored.json [--topic 主题]
     node scripts/knowledge-authoring.mjs validate --in 对话.md --spec authored.json [--relation-audit 外部审计.json] [--out 校验报告.json]`;

async function main(argv) {
  checkFlags(argv, ['in', 'out', 'topic', 'spec', 'relation-audit', 'help']);
  if (wantsHelp(argv) || !argv.length) { console.log(usage); return 0; }
  const input = opt(argv, 'in');
  const out = opt(argv, 'out');
  if (!input || !out) throw new Error(usage);
  const source = await readFile(resolve(input), 'utf8');
  if (!source.trim()) throw new Error('--in 对话来源为空，请先提供非空文本。');
  if (argv[0] === 'template') {
    const target = resolve(out);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, `${JSON.stringify(createAuthoringTemplate(source, { topic: opt(argv, 'topic', '') }), null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    console.log(`空作者稿契约已生成：${target}`);
    console.log('脚本没有生成模型命题；请宿主模型阅读来源后填写，再运行 validate。');
    return 0;
  }
  if (argv[0] !== 'validate') throw new Error(`不认识作者稿命令：${argv[0]}\n${usage}`);
  const spec = opt(argv, 'spec');
  if (!spec) throw new Error(usage);
  const authored = JSON.parse(await readFile(resolve(spec), 'utf8'));
  const auditPath = opt(argv, 'relation-audit');
  const relationAudit = auditPath ? JSON.parse(await readFile(resolve(auditPath), 'utf8')) : null;
  const report = validateAuthoredContract(authored, source, { relationAudit });
  const { structure, evidenceIndex, ...serializable } = report;
  await mkdir(dirname(resolve(out)), { recursive: true });
  await writeFile(resolve(out), `${JSON.stringify({ ...serializable, at: new Date().toISOString(), source_hash: collectDialogue(source).source_hash }, null, 2)}\n`, 'utf8');
  if (report.errors.length) {
    for (const error of report.errors) console.error(`${error.path}：${error.message}`);
    console.error(`共 ${report.errors.length} 项错误；没有生成或伪造模型稿。逐项报告：${resolve(out)}`);
    return 2;
  }
  console.log(`作者稿契约通过：${report.structure.propositions.length} 条命题，${report.structure.relations.length} 条关系。`);
  for (const warning of report.warnings) console.log(`${warning.path}：${warning.message}`);
  console.log(report.formal_ready ? '外部签名审计满足，可进入正式路径。' : '契约通过，但未满足外部签名审计，不是正式路径。');
  console.log(`逐项报告：${resolve(out)}`);
  return 0;
}

startCli(import.meta.url, 'knowledge-authoring', main);
