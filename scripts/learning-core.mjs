import { randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { withFileLock, writeAtomic } from './safeio.mjs';
import { assertConceptIdentities, fillMissingConceptIds, formalArtifactErrors, formalStructureHash, sha256, structureId } from './knowledge-contract.mjs';
import { resolveAuthoring } from './knowledge-authoring.mjs';
import { assertTrustedRelationAuditManifest, markRelationAuditStatus } from './relations.mjs';

export const LEARNING_SCHEMA = 'learning.v1';
export const ROUTES = Object.freeze(['recall', 'explain', 'apply', 'transfer']);
export const SELF_REPORTS = Object.freeze(['without_looking', 'with_hint', 'unsure', 'needs_review']);
export const INTERVALS_DAYS = Object.freeze([1, 3, 7, 21, 60]);
const DAY = 24 * 60 * 60 * 1000;
const dirs = (workspace) => {
  const root = resolve(workspace);
  return { root, knowledge: join(root, '.knowledge'), structures: join(root, '.knowledge', 'structures') };
};
const registryPath = (workspace) => join(dirs(workspace).knowledge, 'learning-registry.json');
const eventsPath = (workspace) => join(dirs(workspace).knowledge, 'learning-events.jsonl');
const aliasPath = (workspace) => join(dirs(workspace).knowledge, 'concept-aliases.json');
const mergeAuditPath = (workspace) => join(dirs(workspace).knowledge, 'concept-merge-audit.jsonl');
const suggestionPath = (workspace) => join(dirs(workspace).knowledge, 'concept-merge-suggestions.json');
const lockPath = (workspace) => join(dirs(workspace).knowledge, 'learning.lock');
const transactionsPath = (workspace) => join(dirs(workspace).knowledge, 'transactions');
const TRANSACTION_SCHEMA = 'learning-transaction.v1';
const MERGE_AUDIT_SCHEMA = 'concept-merge-audit.v1';
const SUGGESTION_SCHEMA = 'concept-merge-suggestions.v1';
const MANUAL_MERGE_METHODS = Object.freeze(['manual', 'human-confirmed', 'manual-review']);
const TRANSACTION_TARGETS = Object.freeze(['structures', 'learning-registry.json', 'learning-events.jsonl', 'concept-aliases.json', 'concept-merge-audit.jsonl']);

const compact = (value) => String(value ?? '').toLowerCase().replace(/[\s，。！？；：、,.!?;:"“”‘’'()（）《》〈〉「」『』\[\]—…]/g, '');
const cueOf = (proposition) => Number.isInteger(proposition.evidence?.[0]?.turn_index) ? `第 ${proposition.evidence[0].turn_index + 1} 轮` : '这条判断';
const resolveAlias = (id, aliases) => {
  const seen = new Set();
  let current = id;
  while (aliases[current] && !seen.has(current)) { seen.add(current); current = aliases[current]; }
  return current;
};

export function routeUnlocked(events, conceptId, route, aliases = {}) {
  const routeIndex = ROUTES.indexOf(route);
  if (routeIndex < 0) throw new Error(`route 只接受 ${ROUTES.join(' / ')}。`);
  if (routeIndex === 0) return true;
  const previousRoute = ROUTES[routeIndex - 1];
  return events.some((event) => resolveAlias(event.concept_id, aliases) === resolveAlias(conceptId, aliases) && event.route === previousRoute && event.self_report === 'without_looking');
}

export function probeFor(concept, route = 'recall', structure = null) {
  if (!ROUTES.includes(route)) throw new Error(`route 只接受 ${ROUTES.join(' / ')}。`);
  const cue = concept.cue || cueOf(concept.text);
  const prompts = {
    recall: `不看资料，回到「${concept.topic}」的${cue}。当时关于${concept.kind}，对话得出了什么判断？`,
    explain: `不看资料，回到「${concept.topic}」的${cue}，用自己的话解释当时的${concept.kind}。它为什么成立？什么情况下会失效？`,
    apply: `把「${concept.topic}」的${cue}中用到的判断，搬到一个你真实遇到的新情境。你会怎么判断，为什么？`,
    transfer: `换一个完全不同领域，为「${concept.topic}」的${cue}构造一个对应例子；指出哪里能照搬，哪里不能照搬。`,
  };
  const question = concept.probe_questions?.[route] || prompts[route];
  const material = JSON.stringify({ concept_id: concept.concept_id, route, text: concept.text, structure_id: structure?.id || concept.sources?.[0]?.structure_id || '' });
  return { prompt_id: `l_${sha256(material).slice(0, 16)}`, route, question, cue, instruction: '先写自己的话，再揭示原对话证据。系统不自动判分。' };
}

export function buildRegistry(structures, aliases = {}, evidenceByStructure = new Map()) {
  for (const structure of structures || []) {
    assertConceptIdentities(structure, '学习注册表');
    const qualityErrors = formalArtifactErrors(structure);
    if (qualityErrors.length) throw new Error(`学习注册表质量门拒绝：${qualityErrors.join('；')}`);
  }
  const concepts = new Map();
  const documents = new Map();
  const addConcept = (id) => {
    if (!concepts.has(id)) concepts.set(id, { concept_id: id, text: '', topic: '', kind: '', cue: '', sources: [], relations: [], probe_questions: {} });
    return concepts.get(id);
  };
  for (const structure of structures || []) {
    const documentId = structure.source_hash || structure.id;
    documents.set(`${documentId}:${structure.id}`, { document_id: documentId, structure_id: structure.id, topic: structure.topic, headline: structure.headline || '', source_file: structure.source_file || '' });
    const normalized = (structure.propositions || []).map((item) => ({ ...item }));
    const byId = new Map(normalized.map((item) => [item.id, item]));
    for (const proposition of normalized) {
      const originalId = proposition.concept_id;
      const conceptId = resolveAlias(originalId, aliases);
      const concept = addConcept(conceptId);
      if (!concept.text) {
        concept.text = proposition.text;
        concept.topic = structure.topic;
        concept.kind = proposition.kind;
        concept.cue = cueOf(proposition);
        concept.probe_questions = proposition.probe_questions || {};
      }
      concept.sources.push({
        structure_id: structure.id,
        proposition_id: proposition.id,
        document_id: documentId,
        source_hash: structure.source_hash || '',
        provenance: proposition.provenance,
        layer: proposition.layer,
        evidence: proposition.evidence || [],
        evidence_text: (proposition.evidence || []).map((item) => evidenceByStructure.get(structure.id)?.[item.quote_id]?.text || '').filter(Boolean),
      });
    }
    for (const relation of structure.relations || []) {
      const from = byId.get(relation.from);
      const to = byId.get(relation.to);
      if (!from || !to) continue;
      const fromId = resolveAlias(from.concept_id, aliases);
      const toId = resolveAlias(to.concept_id, aliases);
      if (fromId === toId) continue;
      addConcept(fromId);
      addConcept(toId);
      const target = concepts.get(fromId);
      const key = `${toId}|${relation.kind}|${structure.id}`;
      if (!target.relations.some((item) => item.key === key)) target.relations.push({ key, to: toId, kind: relation.kind, strength: relation.strength, structure_id: structure.id, evidence: relation.evidence || [] });
    }
  }
  return {
    schema_version: LEARNING_SCHEMA,
    generated_at: new Date().toISOString(),
    documents: [...documents.values()],
    concepts: [...concepts.values()].sort((a, b) => a.topic.localeCompare(b.topic, 'zh-CN') || a.concept_id.localeCompare(b.concept_id)),
  };
}

async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw new Error(`读不懂 ${path}；文件已保留，没有覆盖。`); }
}

export function validateAliases(data) {
  for (const [from, to] of Object.entries(data)) if (!/^c_[a-f0-9]{16}$/.test(from) || !/^c_[a-f0-9]{16}$/.test(to) || from === to) throw new Error('concept-aliases.json 含非法映射。');
  for (const id of Object.keys(data)) {
    const seen = new Set();
    let current = id;
    while (data[current]) {
      if (seen.has(current)) throw new Error('concept-aliases.json 含循环映射。');
      seen.add(current);
      current = data[current];
    }
  }
  return data;
}

export async function readAliases(workspace) {
  return validateAliases(await readJson(aliasPath(workspace), {}));
}

function mergeAuditMaterial(event) {
  const { audit_id, seq, ...material } = event;
  return material;
}

function mergeAuditId(event) {
  return `ma_${sha256(JSON.stringify(mergeAuditMaterial(event))).slice(0, 20)}`;
}

export function validateMergeAuditEvent(event) {
  if (!event || event.schema_version !== MERGE_AUDIT_SCHEMA) throw new Error('概念合并审计版本不合法。');
  if (!Number.isInteger(event.seq) || event.seq < 1) throw new Error('概念合并审计缺少合法 seq。');
  if (!/^c_[a-f0-9]{16}$/.test(event.from || '') || !/^c_[a-f0-9]{16}$/.test(event.to || '') || event.from === event.to) throw new Error('概念合并审计的 from/to 不合法。');
  if (typeof event.reason !== 'string' || event.reason.trim().length < 2 || event.reason.length > 2000) throw new Error('概念合并审计必须写明 2~2000 字的 reason。');
  if (!MANUAL_MERGE_METHODS.includes(event.method)) throw new Error('概念合并审计只接受人工确认 method。');
  if (event.confirmed !== true) throw new Error('概念合并审计必须 confirmed=true。');
  if (typeof event.at !== 'string' || !Number.isFinite(Date.parse(event.at))) throw new Error('概念合并审计缺少合法 at。');
  if (event.suggestion_id != null && !/^mcs_[a-f0-9]{16}$/.test(event.suggestion_id)) throw new Error('概念合并审计的 suggestion_id 不合法。');
  if (event.audit_id !== mergeAuditId(event)) throw new Error('概念合并审计哈希不一致。');
  return event;
}

export function replayMergeAudit(events) {
  const replayed = {};
  const ids = new Set();
  const seqs = new Set();
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    validateMergeAuditEvent(event);
    if (ids.has(event.audit_id) || seqs.has(event.seq)) throw new Error('概念合并审计含重复事件或序号。');
    ids.add(event.audit_id);
    seqs.add(event.seq);
    if (replayed[event.from] && replayed[event.from] !== event.to) throw new Error(`概念合并审计与现有别名冲突：${event.from}`);
    replayed[event.from] = event.to;
  }
  return validateAliases(replayed);
}

function assertAliasesMatchAudit(aliases, events) {
  const replayed = replayMergeAudit(events);
  const actualEntries = Object.entries(validateAliases(aliases)).sort(([a], [b]) => a.localeCompare(b));
  const auditEntries = Object.entries(replayed).sort(([a], [b]) => a.localeCompare(b));
  if (JSON.stringify(actualEntries) !== JSON.stringify(auditEntries)) throw new Error('别名必须逐条来自概念合并审计；不允许审计外别名。');
}

export async function readMergeAudit(workspace) {
  let text = '';
  try { text = await readFile(mergeAuditPath(workspace), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return text.split('\n').filter(Boolean).map((line, index) => {
    try {
      const event = JSON.parse(line);
      validateMergeAuditEvent(event);
      if (event.seq !== index + 1) throw new Error(`序号应为 ${index + 1}`);
      return event;
    } catch (error) {
      throw new Error(`概念合并审计第 ${index + 1} 行损坏；文件已保留，没有覆盖。${error.message ? `（${error.message}）` : ''}`);
    }
  });
}

const conceptTextKey = (value) => String(value ?? '').normalize('NFKC').toLowerCase().replace(/[\s，。！？；：、,.!?;:"“”‘’'()（）《》〈〉「」『』\[\]—…·]/g, '');
const conceptScript = (value) => /[\u3400-\u9fff]/.test(value) ? 'han' : /[a-z]/.test(value) ? 'latin' : 'other';
const englishStem = (value) => String(value ?? '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').trim().split(/\s+/).map((token) => token.replace(/(?:ies|ing|ed|es|s)$/, '')).join(' ');
const bigramSet = (value) => {
  const chars = [...value];
  return new Set(chars.slice(0, -1).map((_, index) => chars[index] + chars[index + 1]));
};
const diceScore = (left, right) => {
  const a = bigramSet(left);
  const b = bigramSet(right);
  if (!a.size || !b.size) return 0;
  let hit = 0;
  for (const gram of a) if (b.has(gram)) hit++;
  return 2 * hit / (a.size + b.size);
};
const BILINGUAL_HINTS = Object.freeze({
  学习: 'learning', 证据: 'evidence', 关系: 'relation', 命题: 'proposition', 知识: 'knowledge', 理解: 'understanding', 复习: 'review', 测试: 'test',
});

export function suggestConceptMergePairs(registry, aliases = {}) {
  const concepts = (registry?.concepts || []).filter((concept) => !aliases[concept.concept_id]);
  const items = [];
  for (let leftIndex = 0; leftIndex < concepts.length; leftIndex++) {
    for (let rightIndex = leftIndex + 1; rightIndex < concepts.length; rightIndex++) {
      const left = concepts[leftIndex];
      const right = concepts[rightIndex];
      if (left.kind !== right.kind || resolveAlias(left.concept_id, aliases) === resolveAlias(right.concept_id, aliases)) continue;
      const a = conceptTextKey(left.text);
      const b = conceptTextKey(right.text);
      if (!a || !b) continue;
      const leftScript = conceptScript(a);
      const rightScript = conceptScript(b);
      let score = 0;
      let method = 'character-bigram';
      let reason = '字符相似度仅用于排序，必须人工确认';
      let crossLanguage = false;
      if (leftScript !== rightScript) {
        const hint = leftScript === 'han' ? BILINGUAL_HINTS[a] === b : rightScript === 'han' ? BILINGUAL_HINTS[b] === a : false;
        if (!hint) continue;
        score = 0.55;
        method = 'bilingual-hint';
        reason = '跨语言词典提示，不是翻译或同一性证明';
        crossLanguage = true;
      } else {
        score = Math.max(diceScore(a, b), a === b ? 1 : 0, leftScript === 'latin' && englishStem(a) === englishStem(b) ? 0.9 : 0);
        if (a === b) method = 'text-normalization';
        else if (leftScript === 'latin' && englishStem(a) === englishStem(b)) method = 'english-inflection';
        if (score < 0.72) continue;
        const negatedA = /不|没|无|非|未|\b(?:not|no|never)\b/.test(a);
        const negatedB = /不|没|无|非|未|\b(?:not|no|never)\b/.test(b);
        if (negatedA !== negatedB) continue;
      }
      const [from, to] = left.concept_id.localeCompare(right.concept_id) < 0 ? [left, right] : [right, left];
      const suggestion_id = `mcs_${sha256(JSON.stringify([from.concept_id, to.concept_id, from.text, to.text, method])).slice(0, 16)}`;
      items.push({
        suggestion_id, from: from.concept_id, to: to.concept_id,
        from_text: from.text, to_text: to.text, kind: from.kind,
        score: Number(score.toFixed(3)), method, reason,
        cross_language: crossLanguage, status: 'needs_review', needs_review: true, auto_merge_allowed: false,
      });
    }
  }
  return items.sort((a, b) => b.score - a.score || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}

export async function refreshConceptSuggestions(workspace) {
  return withFileLock(lockPath(workspace), async () => {
    await recoverLearningTransactions(workspace);
    const state = await learningState(workspace);
    const suggestions = {
      schema_version: SUGGESTION_SCHEMA,
      generated_at: new Date().toISOString(),
      policy: '相似度只排序；所有候选 needs_review；脚本不会自动合并。',
      items: suggestConceptMergePairs(state.registry, state.aliases || {}),
    };
    await mkdir(dirs(workspace).knowledge, { recursive: true });
    await writeAtomic(suggestionPath(workspace), `${JSON.stringify(suggestions, null, 2)}\n`);
    return suggestions;
  }, { label: '概念候选建议' });
}

export async function mergeConcepts(workspace, input) {
  const { from, to, reason, method = 'manual', confirmed = false, suggestion_id = null, reviewer = '', at = new Date().toISOString() } = input || {};
  return withFileLock(lockPath(workspace), async () => {
    await recoverLearningTransactions(workspace);
    const state = await learningState(workspace);
    if (!/^c_[a-f0-9]{16}$/.test(from || '') || !/^c_[a-f0-9]{16}$/.test(to || '') || from === to) throw new Error('merge 需要两个不同且合法的 concept_id。');
    if (!state.registry.concepts.some((item) => item.concept_id === from) || !state.registry.concepts.some((item) => item.concept_id === to)) throw new Error('两个 concept_id 都必须已存在于学习注册表。');
    if (confirmed !== true) throw new Error('这是不可逆的身份合并，请加 --confirm 明确人工确认。');
    if (typeof reason !== 'string' || reason.trim().length < 2) throw new Error('请用 --reason 写明为什么这两个概念相同。');
    if (!MANUAL_MERGE_METHODS.includes(method)) throw new Error('合并 method 只能表示人工确认，不能使用自动方法。');
    if (resolveAlias(from, state.aliases || {}) === resolveAlias(to, state.aliases || {})) throw new Error('这两个概念已经在同一别名链中。');
    if (suggestion_id) {
      const suggestions = await readJson(suggestionPath(workspace), { items: [] });
      const suggestion = (suggestions.items || []).find((item) => item.suggestion_id === suggestion_id);
      if (!suggestion || suggestion.from !== from || suggestion.to !== to) throw new Error('suggestion_id 与本次合并两端不一致，请重新运行 concepts suggest。');
    }
    const audit = [...(state.merge_audit || [])];
    const event = {
      schema_version: MERGE_AUDIT_SCHEMA,
      seq: (audit.at(-1)?.seq || 0) + 1,
      audit_id: '',
      from, to, reason: reason.trim(), method, at,
      confirmed: true,
      ...(suggestion_id ? { suggestion_id } : {}),
      ...(reviewer ? { reviewer: String(reviewer).slice(0, 120) } : {}),
    };
    event.audit_id = mergeAuditId(event);
    validateMergeAuditEvent(event);
    const aliases = replayMergeAudit([...audit, event], state.aliases || {});
    assertAliasesMatchAudit(aliases, [...audit, event]);
    const { structures } = dirs(workspace);
    const records = mergeLearningRecords(await loadLearningRecords(workspace, [structures, join(resolve(workspace), 'infographics')]));
    const registry = buildRegistry([...records.values()].map((item) => item.structure), aliases, new Map([...records.values()].map((item) => [item.structure.id, item.evidence])));
    const nextAudit = [...audit, event];
    await commitLearningSnapshot(workspace, {
      'learning-registry.json': `${JSON.stringify(registry, null, 2)}\n`,
      'concept-aliases.json': `${JSON.stringify(aliases, null, 2)}\n`,
      'concept-merge-audit.jsonl': `${nextAudit.map((item) => JSON.stringify(item)).join('\n')}\n`,
    });
    return { event, aliases, registry };
  }, { label: '人工确认概念合并' });
}

async function pathExists(path) {
  try { await stat(path); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function removePath(path) {
  await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

async function renamePath(from, to) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try { await rename(from, to); return; }
    catch (error) {
      if (!['EBUSY', 'EPERM'].includes(error.code) || attempt === 19) throw error;
      await new Promise((ok) => setTimeout(ok, 50));
    }
  }
}

const liveTarget = (workspace, name) => {
  if (name === 'structures') return dirs(workspace).structures;
  if (name === 'learning-registry.json') return registryPath(workspace);
  if (name === 'learning-events.jsonl') return eventsPath(workspace);
  if (name === 'concept-aliases.json') return aliasPath(workspace);
  if (name === 'concept-merge-audit.jsonl') return mergeAuditPath(workspace);
  throw new Error(`学习事务含未知目标：${name}`);
};

function validateTransaction(journal) {
  if (!journal || journal.schema_version !== TRANSACTION_SCHEMA || !['staging', 'committing', 'committed', 'rolled_back'].includes(journal.status)) throw new Error('学习事务日志损坏；文件已保留，没有自动猜测提交状态。');
  if (!Array.isArray(journal.targets) || !journal.targets.length) throw new Error('学习事务日志缺少目标。');
  const seen = new Set();
  for (const target of journal.targets) {
    if (!TRANSACTION_TARGETS.includes(target.name) || typeof target.existed !== 'boolean' || seen.has(target.name)) throw new Error('学习事务日志目标不合法。');
    seen.add(target.name);
  }
  return journal;
}

async function rollbackTransaction(tx) {
  const journal = validateTransaction(JSON.parse(await readFile(join(tx, 'journal.json'), 'utf8')));
  for (const target of [...journal.targets].reverse()) {
    const live = liveTarget(resolve(tx, '../../..'), target.name);
    const backup = join(tx, 'backup', target.name);
    if (await pathExists(backup)) {
      if (await pathExists(live)) await removePath(live);
      await renamePath(backup, live);
    } else if (!target.existed && await pathExists(live)) {
      await removePath(live);
    }
  }
  journal.status = 'rolled_back';
  journal.rolled_back_at = new Date().toISOString();
  await writeAtomic(join(tx, 'journal.json'), `${JSON.stringify(journal, null, 2)}\n`);
  await removePath(tx);
}

// 崩溃恢复只在学习锁内运行：staging 未动live；committing 一律回滚；committed 只清理暂存。
export async function recoverLearningTransactions(workspace) {
  const root = transactionsPath(workspace);
  let names;
  try { names = await readdir(root); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const recovered = [];
  for (const name of names.filter((item) => item.startsWith('tx-')).sort()) {
    const tx = join(root, name);
    let raw;
    try { raw = await readFile(join(tx, 'journal.json'), 'utf8'); }
    catch (error) {
      // 进程可能在 mkdir(tx) 与第一份 journal 之间被 killed；此时提交尚未开始。
      if (error.code === 'ENOENT') { await removePath(tx); recovered.push(name); continue; }
      throw error;
    }
    const journal = validateTransaction(JSON.parse(raw));
    if (journal.status === 'committing') await rollbackTransaction(tx);
    else if (['staging', 'committed', 'rolled_back'].includes(journal.status)) await removePath(tx);
    recovered.push(name);
  }
  return recovered;
}

async function commitLearningSnapshot(workspace, updates) {
  const { structures, knowledge } = dirs(workspace);
  await mkdir(knowledge, { recursive: true });
  await mkdir(transactionsPath(workspace), { recursive: true });
  const tx = join(transactionsPath(workspace), `tx-${process.pid}-${randomUUID()}`);
  await mkdir(tx);
  const targetNames = [...(updates.structures ? ['structures'] : []), 'learning-registry.json', ...Object.keys(updates).filter((name) => name !== 'structures' && name !== 'learning-registry.json')];
  const journal = {
    schema_version: TRANSACTION_SCHEMA,
    id: join(tx, 'journal.json'),
    status: 'staging',
    created_at: new Date().toISOString(),
    targets: await Promise.all([...new Set(targetNames)].map(async (name) => ({ name, existed: await pathExists(liveTarget(workspace, name)) }))),
  };
  await writeAtomic(join(tx, 'journal.json'), `${JSON.stringify(journal, null, 2)}\n`);
  try {
    const stage = join(tx, 'stage');
    await mkdir(stage);
    if (updates.structures) {
      const stagedStructures = join(stage, 'structures');
      if (await pathExists(structures)) await cp(structures, stagedStructures, { recursive: true, force: false, errorOnExist: true });
      else await mkdir(stagedStructures);
      for (const [name, text] of updates.structures) {
        if (!/^s_[a-f0-9]{16}\.(?:json|evidence\.json|source\.md)$/.test(name)) throw new Error(`学习事务含不安全资产名：${name}`);
        await writeAtomic(join(stagedStructures, name), text);
      }
    }
    for (const [name, text] of Object.entries(updates)) {
      if (name === 'structures') continue;
      if (!TRANSACTION_TARGETS.includes(name) || typeof text !== 'string') throw new Error(`学习事务更新不合法：${name}`);
      await writeAtomic(join(stage, name), text);
    }
  } catch (error) {
    await removePath(tx).catch(() => {});
    throw error;
  }

  journal.status = 'committing';
  await writeAtomic(join(tx, 'journal.json'), `${JSON.stringify(journal, null, 2)}\n`);
  try {
    for (const target of journal.targets) {
      const live = liveTarget(workspace, target.name);
      const staged = join(tx, 'stage', target.name);
      const backup = join(tx, 'backup', target.name);
      if (target.existed) {
        await mkdir(join(tx, 'backup'), { recursive: true });
        await renamePath(live, backup);
      }
      // Windows 不能 rename 覆盖已存在目录，所以严格按 backup -> staged 两步切换。
      await renamePath(staged, live);
    }
  } catch (error) {
    try { await rollbackTransaction(tx); }
    catch (rollbackError) {
      throw new Error(`学习事务提交失败：${error.message}；自动回滚也未完成：${rollbackError.message}。事务日志保留在 ${tx}，修复文件占用后下次会在锁内重试回滚。`);
    }
    throw error;
  }
  try {
    journal.status = 'committed';
    journal.committed_at = new Date().toISOString();
    await writeAtomic(join(tx, 'journal.json'), `${JSON.stringify(journal, null, 2)}\n`);
  } catch (error) {
    try { await rollbackTransaction(tx); }
    catch (rollbackError) {
      throw new Error(`学习事务提交确认失败：${error.message}；自动回滚也未完成：${rollbackError.message}。事务日志保留在 ${tx}。`);
    }
    throw error;
  }
  await removePath(tx).catch(() => {});
}

function isInside(base, file) {
  const rel = relative(resolve(base), resolve(file));
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function assertAuthoringProvenance(structure, evidence, source, label) {
  const resolved = resolveAuthoring(structure.authoring_spec, source);
  const propositionShape = (item) => ({
    concept_id: item.concept_id,
    kind: item.kind,
    layer: item.layer,
    text: item.text,
    provenance: item.provenance,
    probe_questions: item.probe_questions && typeof item.probe_questions === 'object' ? item.probe_questions : null,
    evidence: (item.evidence || []).map((entry) => [entry.quote_id, entry.speaker, entry.turn_index, entry.verbatim]),
  });
  const relationShape = (value, idToConcept) => (value.relations || []).map((relation) => JSON.stringify([
    idToConcept.get(relation.from), idToConcept.get(relation.to), relation.kind, relation.strength,
    (relation.evidence || []).map((entry) => entry.quote_id),
  ])).sort();
  const actualIds = new Map(structure.propositions.map((item) => [item.id, item.concept_id]));
  const expectedIds = new Map(resolved.structure.propositions.map((item) => [item.id, item.concept_id]));
  const actualProps = structure.propositions.map(propositionShape).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const expectedProps = resolved.structure.propositions.map(propositionShape).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  if (JSON.stringify(actualProps) !== JSON.stringify(expectedProps)
    || JSON.stringify(relationShape(structure, actualIds)) !== JSON.stringify(relationShape(resolved.structure, expectedIds))) {
    throw new Error(`${label}：作者稿来源与正式结构语义不一致。`);
  }
  const index = new Map(Object.entries(evidence || {}));
  for (const relation of structure.relations || []) {
    for (const item of relation.evidence || []) if (!index.has(item.quote_id)) throw new Error(`${label}：关系证据不在作者稿证据索引中。`);
  }
}

function validateLearningStructure(structure, label, evidence, source) {
  assertConceptIdentities(structure, label);
  const qualityErrors = formalArtifactErrors(structure);
  if (qualityErrors.length) throw new Error(`${label}：${qualityErrors.join('；')}`);
  assertAuthoringProvenance(structure, evidence, source, label);
  const manifest = assertTrustedRelationAuditManifest(structure.relation_audit_manifest);
  if (manifest.structure_hash !== formalStructureHash(structure)) throw new Error(`${label}：签名审计对应的正式结构语义哈希不一致。`);
  const index = new Map(Object.entries(evidence || {}));
  for (const relation of structure.relations || []) {
    const status = markRelationAuditStatus(relation, structure, index, manifest);
    if (!status.audited) throw new Error(`${label}：关系 ${relation.id} 没有有效签名审计。`);
  }
  if (!/^s_[a-f0-9]{16}$/.test(structure.id || '')) throw new Error(`${label}：structure.id 不合法。`);
  if (!Array.isArray(structure.relations)) throw new Error(`${label}：relations 必须是数组。`);
  const expected = structureId(structure);
  if (structure.id !== expected) throw new Error(`${label}：structure.id 与内容哈希不一致，应为 ${expected}。`);
}

async function loadLearningRecords(workspace, directories) {
  const records = [];
  for (const dir of directories) {
    let names;
    try { names = await readdir(dir); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const name of names.filter((item) => item.endsWith('.json') && !item.endsWith('.evidence.json')).sort()) {
      const path = join(dir, name);
      const data = JSON.parse(await readFile(path, 'utf8'));
      if (data?.degradation?.failed) continue;
      if (!data || !(/^s_/.test(data.id || '') || Array.isArray(data.propositions))) continue;
      fillMissingConceptIds(data);
      assertConceptIdentities(data, path);
      if (formalArtifactErrors(data).length) continue;
      const stem = name.slice(0, -5);
      const requestedSource = data.source_file ? (isAbsolute(data.source_file) ? data.source_file : resolve(dir, data.source_file)) : join(dir, `${stem}.source.md`);
      if (!isInside(dir, requestedSource)) throw new Error(`${path}：source_file 越出结构目录，已拒绝读取。`);
      const sourcePath = await realpath(requestedSource);
      if (!isInside(await realpath(dir), sourcePath)) throw new Error(`${path}：source_file 通过链接越出结构目录，已拒绝读取。`);
      const source = await readFile(sourcePath, 'utf8');
      let evidence = {};
      try { evidence = JSON.parse(await readFile(join(dir, `${stem}.evidence.json`), 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw new Error(`证据索引损坏：${join(dir, `${stem}.evidence.json`)}`); }
      if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) throw new Error(`${path}：证据索引必须是对象。`);
      const sourceHash = sha256(source);
      if (data.source_hash && data.source_hash !== sourceHash) throw new Error(`${path}：source_hash 与来源文件不一致。`);
      data.source_hash = sourceHash;
      data.source_file = sourcePath;
      validateLearningStructure(data, path, evidence, source);
      records.push({ structure: data, evidence, source });
    }
  }
  return records;
}

function mergeLearningRecords(records) {
  const unique = new Map();
  for (const record of records) {
    const { source_file, ...semantic } = record.structure;
    const signature = JSON.stringify({ structure: semantic, evidence: record.evidence, source: record.source });
    const previous = unique.get(record.structure.id);
    if (previous) {
      const { source_file: previousSourceFile, ...previousSemantic } = previous.structure;
      const previousSignature = JSON.stringify({ structure: previousSemantic, evidence: previous.evidence, source: previous.source });
      if (signature !== previousSignature) throw new Error(`学习结构重名且内容冲突：${record.structure.id}`);
      continue;
    }
    unique.set(record.structure.id, record);
  }
  return unique;
}

function structureUpdates(workspace, records) {
  const { structures } = dirs(workspace);
  const updates = new Map();
  for (const record of records.values()) {
    const id = record.structure.id;
    record.structure.source_file = join(structures, `${id}.source.md`);
    updates.set(`${id}.json`, `${JSON.stringify(record.structure, null, 2)}\n`);
    updates.set(`${id}.evidence.json`, `${JSON.stringify(record.evidence, null, 2)}\n`);
    updates.set(`${id}.source.md`, record.source);
  }
  return updates;
}

export async function syncLearning(workspace) {
  return withFileLock(lockPath(workspace), async () => {
    await recoverLearningTransactions(workspace);
    const { structures } = dirs(workspace);
    const records = mergeLearningRecords(await loadLearningRecords(workspace, [structures, join(resolve(workspace), 'infographics')]));
    const aliases = await readAliases(workspace);
    const mergeAudit = await readMergeAudit(workspace);
    assertAliasesMatchAudit(aliases, mergeAudit);
    const registry = buildRegistry([...records.values()].map((item) => item.structure), aliases, new Map([...records.values()].map((item) => [item.structure.id, item.evidence])));
    await commitLearningSnapshot(workspace, {
      structures: structureUpdates(workspace, records),
      'learning-registry.json': `${JSON.stringify(registry, null, 2)}\n`,
    });
    return registry;
  }, { label: '学习库同步' });
}

export async function readEvents(workspace) {
  let text = '';
  try { text = await readFile(eventsPath(workspace), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return text.split('\n').filter(Boolean).map((line, index) => {
    try { const event = JSON.parse(line); validateEvent(event); return event; }
    catch (error) { throw new Error(`学习账本第 ${index + 1} 行损坏或哈希不一致；文件已保留，没有覆盖。${error.message ? `（${error.message}）` : ''}`); }
  });
}

function eventHash(event) {
  const { event_id, seq, ...material } = event;
  return `e_${sha256(JSON.stringify(material)).slice(0, 20)}`;
}

function validateEvent(event) {
  if (event.schema_version !== LEARNING_SCHEMA) throw new Error('学习事件版本不合法。');
  if (!/^c_[a-f0-9]{16}$/.test(event.concept_id)) throw new Error('学习事件缺少合法 concept_id。');
  if (!ROUTES.includes(event.route)) throw new Error('学习事件 route 不合法。');
  if (!SELF_REPORTS.includes(event.self_report)) throw new Error('学习事件 self_report 不合法。');
  if (!event.answer?.trim()) throw new Error('学习事件答案不能为空。');
  if (event.answer.length > 10000) throw new Error('单次答案超过 10000 字。');
  if (event.event_id !== eventHash(event)) throw new Error('学习事件哈希不一致。');
}

export function projectLearning(registry, events, { now = Date.now(), aliases = {} } = {}) {
  const grouped = new Map();
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    const key = `${resolveAlias(event.concept_id, aliases)}|${event.route}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(event);
  }
  const rows = [];
  for (const concept of registry.concepts) {
    const stages = new Set();
    const routes = {};
    for (let routeIndex = 0; routeIndex < ROUTES.length; routeIndex++) {
      const route = ROUTES[routeIndex];
      const attempts = grouped.get(`${concept.concept_id}|${route}`) || [];
      const last = attempts.at(-1);
      const prerequisite = routeIndex > 0 && !events.some((event) => (resolveAlias(event.concept_id, aliases)) === concept.concept_id && event.route === ROUTES[routeIndex - 1] && event.self_report === 'without_looking');
      if (!last) { routes[route] = { attempts: 0, due: !prerequisite, interval_days: 0, stage: prerequisite ? 'locked' : 'not_attempted' }; continue; }
      if (last.self_report === 'without_looking') stages.add(ROUTES.indexOf(route) + 1);
      const previous = attempts.slice(0, -1).filter((event) => event.self_report === 'without_looking').length;
      const intervalIndex = last.self_report === 'without_looking' ? Math.min(INTERVALS_DAYS.length - 1, previous) : 0;
      const dueAt = new Date(last.at).getTime() + INTERVALS_DAYS[intervalIndex] * DAY;
      routes[route] = { attempts: attempts.length, due: dueAt <= now, due_at: new Date(dueAt).toISOString(), interval_days: INTERVALS_DAYS[intervalIndex], stage: last.self_report, last_answer: last.answer };
    }
    rows.push({ ...concept, routes, evidence_stage: Math.max(0, ...stages), due: ROUTES.some((route) => routes[route].due) });
  }
  const due = rows.filter((row) => row.due).sort((a, b) => {
    const rank = (row) => row.sources.some((source) => source.layer === 'main') ? 0 : 1;
    return rank(a) - rank(b) || a.topic.localeCompare(b.topic, 'zh-CN') || a.concept_id.localeCompare(b.concept_id);
  });
  return { rows, due, by_route: Object.fromEntries(ROUTES.map((route) => [route, events.filter((event) => event.route === route).length])), counts: { concepts: rows.length, due: due.length, events: events.length, explanations: events.filter((event) => event.route === 'explain').length } };
}

export async function learningState(workspace, { now = Date.now() } = {}) {
  const registry = await readJson(registryPath(workspace), null);
  const aliases = await readAliases(workspace);
  const mergeAudit = await readMergeAudit(workspace);
  assertAliasesMatchAudit(aliases, mergeAudit);
  if (!registry) return { registry: { schema_version: LEARNING_SCHEMA, concepts: [], documents: [] }, projection: projectLearning({ concepts: [] }, [], { now }), events: [], aliases, merge_audit: mergeAudit };
  const events = await readEvents(workspace);
  return { registry, events, aliases, merge_audit: mergeAudit, projection: projectLearning(registry, events, { now, aliases }) };
}

export async function dueConcepts(workspace, { now = Date.now(), limit = 3 } = {}) {
  const state = await learningState(workspace, { now });
  return state.projection.due.slice(0, limit).map((concept) => {
    const route = ROUTES.find((item) => concept.routes[item].due) || 'recall';
    const source = state.registry.documents.find((document) => document.structure_id === concept.sources[0]?.structure_id);
    return { concept_id: concept.concept_id, topic: concept.topic, kind: concept.kind, route, probe: probeFor(concept, route, source) };
  });
}

export async function recordAnswer(workspace, input) {
  const { concept_id, route = 'recall', answer, self_report = 'without_looking', prompt_id } = input;
  return withFileLock(lockPath(workspace), async () => {
    await recoverLearningTransactions(workspace);
    const latest = await learningState(workspace);
    const resolvedId = resolveAlias(concept_id, latest.aliases);
    const concept = latest.registry.concepts.find((item) => item.concept_id === resolvedId);
    if (!concept) throw new Error('找不到这个概念，请先运行 learn sync。');
    if (!prompt_id) throw new Error('缺少 prompt_id；请先取题，再带着题目编号作答。');
    const events = latest.events;
    if (!routeUnlocked(events, resolvedId, route, latest.aliases)) throw new Error(`先完成「${ROUTES[ROUTES.indexOf(route) - 1]}」的独立回忆，再进入「${route}」；不能跳级。`);
    const probe = probeFor(concept, route);
    if (prompt_id !== probe.prompt_id) throw new Error('题目已变化，请重新取题后再答。');
    const event = {
      schema_version: LEARNING_SCHEMA,
      seq: (events.at(-1)?.seq || 0) + 1,
      event_id: '',
      concept_id: resolvedId,
      route,
      answer: String(answer || '').trim(),
      self_report,
      prompt_id: probe.prompt_id,
      at: new Date().toISOString(),
      source: { structure_id: concept.sources[0]?.structure_id || '', proposition_id: concept.sources[0]?.proposition_id || '', document_id: concept.sources[0]?.document_id || '' },
    };
    event.event_id = eventHash(event);
    validateEvent(event);
    const text = `${events.length ? `${events.map((item) => JSON.stringify(item)).join('\n')}\n` : ''}${JSON.stringify(event)}\n`;
    await mkdir(dirs(workspace).knowledge, { recursive: true });
    await writeAtomic(eventsPath(workspace), text);
    return { event, reveal: revealConcept(latest.registry, resolvedId) };
  });
}

export function revealConcept(registry, conceptId) {
  const concept = registry.concepts.find((item) => item.concept_id === conceptId);
  if (!concept) throw new Error('找不到这个概念。');
  return { concept_id: concept.concept_id, text: concept.text, topic: concept.topic, kind: concept.kind, sources: concept.sources };
}

export async function exportLearning(workspace) {
  const state = await learningState(workspace);
  const assets = [];
  const structureRoot = await realpath(dirs(workspace).structures).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
  for (const document of structureRoot ? state.registry.documents : []) {
    if (!/^s_[a-f0-9]{16}$/.test(document.structure_id || '')) throw new Error(`学习注册表 structure_id 不合法：${document.structure_id}`);
    const base = join(structureRoot, document.structure_id);
    let structure;
    let evidence = {};
    let source = '';
    try {
      const paths = await Promise.all([`${base}.json`, `${base}.evidence.json`, `${base}.source.md`].map(async (path) => {
        if (!isInside(structureRoot, path)) throw new Error('学习导出路径越出结构目录');
        const real = await realpath(path);
        if (!isInside(structureRoot, real)) throw new Error('学习导出路径通过链接越出结构目录');
        return real;
      }));
      structure = JSON.parse(await readFile(paths[0], 'utf8'));
      evidence = JSON.parse(await readFile(paths[1], 'utf8'));
      source = await readFile(paths[2], 'utf8');
      if (structure.id !== document.structure_id) throw new Error('学习导出结构与注册表 ID 不一致');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      continue;
    }
    assets.push({ structure, evidence, source });
  }
  return { schema_version: LEARNING_SCHEMA, exported_at: new Date().toISOString(), registry: state.registry, aliases: state.aliases, merge_audit: state.merge_audit || [], events: state.events, assets };
}

export async function importLearning(workspace, bundle) {
  return withFileLock(lockPath(workspace), async () => {
    await recoverLearningTransactions(workspace);
    if (bundle?.schema_version !== LEARNING_SCHEMA || bundle.registry?.schema_version !== LEARNING_SCHEMA || !Array.isArray(bundle.events) || !bundle.registry || !Array.isArray(bundle.registry.concepts)) throw new Error('学习包结构不合法。');
    if (bundle.registry.concepts.length && !Array.isArray(bundle.assets)) throw new Error('学习包缺少可恢复的来源结构。');
    const existingAliases = await readAliases(workspace);
    const existingMergeAudit = await readMergeAudit(workspace);
    if (bundle.merge_audit != null && !Array.isArray(bundle.merge_audit)) throw new Error('学习包 merge_audit 必须是数组。');
    const mergedAudit = new Map(existingMergeAudit.map((event) => [event.audit_id, event]));
    for (const event of bundle.merge_audit || []) {
      validateMergeAuditEvent(event);
      const previous = mergedAudit.get(event.audit_id);
      if (previous && JSON.stringify(mergeAuditMaterial(previous)) !== JSON.stringify(mergeAuditMaterial(event))) throw new Error(`概念合并审计冲突：${event.audit_id}`);
      mergedAudit.set(event.audit_id, event);
    }
    const orderedAudit = [...mergedAudit.values()].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime() || a.audit_id.localeCompare(b.audit_id)).map((event, index) => ({ ...event, seq: index + 1 }));
    const aliases = replayMergeAudit(orderedAudit, { ...validateAliases(bundle.aliases || {}), ...existingAliases });
    assertAliasesMatchAudit(aliases, orderedAudit);
    const assets = (bundle.assets || []).map((asset) => {
      if (!/^s_[a-f0-9]{16}$/.test(asset.structure?.id || '') || !Array.isArray(asset.structure.propositions) || typeof asset.source !== 'string' || !asset.source.trim() || !asset.evidence || typeof asset.evidence !== 'object' || Array.isArray(asset.evidence)) throw new Error('学习包中的来源结构不合法。');
      const structure = structuredClone(asset.structure);
      fillMissingConceptIds(structure);
      if (structure.degradation?.failed) throw new Error(`学习包包含失败结构，拒绝导入：${structure.id}`);
      const sourceHash = sha256(asset.source);
      if (structure.source_hash && structure.source_hash !== sourceHash) throw new Error(`学习包来源哈希不一致：${structure.id}`);
      structure.source_hash = sourceHash;
      structure.source_file = join(dirs(workspace).structures, `${structure.id}.source.md`);
      validateLearningStructure(structure, `学习包 ${structure.id}`, asset.evidence, asset.source);
      return { structure, evidence: structuredClone(asset.evidence), source: asset.source };
    });
    const existing = await readEvents(workspace);
    const merged = new Map(existing.map((event) => [event.event_id, event]));
    for (const event of bundle.events) {
      validateEvent(event);
      const previous = merged.get(event.event_id);
      if (previous && JSON.stringify(previous) !== JSON.stringify(event)) throw new Error(`学习事件冲突：${event.event_id}`);
      merged.set(event.event_id, event);
    }
    const ordered = [...merged.values()].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime() || a.event_id.localeCompare(b.event_id)).map((event, index) => ({ ...event, seq: index + 1 }));
    const { structures } = dirs(workspace);
    const records = mergeLearningRecords([
      ...await loadLearningRecords(workspace, [structures, join(resolve(workspace), 'infographics')]),
      ...assets,
    ]);
    const updates = structureUpdates(workspace, records);
    const registry = buildRegistry([...records.values()].map((item) => item.structure), aliases, new Map([...records.values()].map((item) => [item.structure.id, item.evidence])));
    await commitLearningSnapshot(workspace, {
      structures: updates,
      'learning-registry.json': `${JSON.stringify(registry, null, 2)}\n`,
      'learning-events.jsonl': ordered.length ? `${ordered.map((event) => JSON.stringify(event)).join('\n')}\n` : '',
      'concept-aliases.json': `${JSON.stringify(aliases, null, 2)}\n`,
      'concept-merge-audit.jsonl': orderedAudit.length ? `${orderedAudit.map((event) => JSON.stringify(event)).join('\n')}\n` : '',
    });
    return { imported: bundle.events.length, total: ordered.length };
  }, { label: '学习包导入' });
}
