import { createHash } from 'node:crypto';

export const TURN_KINDS = Object.freeze(['口诀', '画面', '反例']);
export const SPEAKERS = Object.freeze(['user', 'assistant', 'inferred']);

export const sha256 = (value) => createHash('sha256').update(String(value), 'utf8').digest('hex');
export const QUOTE_ID_SCHEME = 'quote-id.source-v1';
export const LEGACY_QUOTE_ID_SCHEME = 'quote-id.legacy-v1';

// 旧 ID 只用于识别历史证据；它没有文档作用域，不能再用于生成新证据。
export function legacyQuoteId({ speaker, turnIndex, text }) {
  return `q_${sha256(`${turnIndex}\u0000${speaker}\u0000${text}`).slice(0, 12)}`;
}

export function stableQuoteId({ speaker, turnIndex, text, source, sourceId, documentId, document } = {}) {
  if (typeof speaker !== 'string' || !speaker) throw new Error('quote_id 缺少 speaker。');
  if (!Number.isInteger(turnIndex) || turnIndex < 0) throw new Error('quote_id 的 turnIndex 必须是非负整数。');
  if (typeof text !== 'string' || !text) throw new Error('quote_id 缺少原句 text。');
  const scopedDocument = documentId ?? document ?? sourceId;
  if (source == null && (scopedDocument == null || String(scopedDocument) === '')) {
    throw new Error('stableQuoteId 必须提供 source 或 documentId；旧结构请用 legacyQuoteId 显式兼容，不能静默生成跨会话碰撞的 ID。');
  }
  const scope = {
    document_id: scopedDocument == null ? null : String(scopedDocument),
    source_sha256: source == null ? null : sha256(String(source).replace(/\r\n/g, '\n')),
  };
  const material = [QUOTE_ID_SCHEME, JSON.stringify(scope), turnIndex, speaker, text].join('\u0000');
  return `q_${sha256(material).slice(0, 12)}`;
}

// 兼容映射是显式数据，不改写历史 quote_id：旧证据继续保留旧身份，新证据使用 scoped_id。
export function quoteIdCompatibility(input) {
  const scopedDocument = input.documentId ?? input.document ?? input.sourceId;
  return {
    schema_version: 'quote-id-compatibility.v1',
    method: `${LEGACY_QUOTE_ID_SCHEME}->${QUOTE_ID_SCHEME}:explicit-no-rewrite`,
    legacy_id: legacyQuoteId(input),
    scoped_id: stableQuoteId(input),
    scope: {
      document_id: scopedDocument == null ? null : String(scopedDocument),
      source_sha256: input.source == null ? null : sha256(String(input.source).replace(/\r\n/g, '\n')),
    },
    historical_identity_preserved: true,
  };
}

export function stableTurnId(turn) {
  const material = [
    turn.prior?.quote || turn.prior?.text || '',
    turn.collision?.quote || turn.collision?.text || '',
    turn.revised?.quote || turn.revised?.text || '',
    turn.takeaway?.text || '',
  ].join('\u0000');
  return `t_${sha256(material).slice(0, 16)}`;
}

export function sourceHash(source) {
  return sha256(String(source ?? '').replace(/\r\n/g, '\n'));
}

export function visibleLen(value) {
  return [...String(value ?? '').replace(/\s/g, '')].length;
}

export function clipAtBoundary(value, limit) {
  const text = String(value ?? '').trim();
  if (visibleLen(text) <= limit) return text;
  const chars = [...text];
  let cut = Math.max(1, limit);
  const window = chars.slice(Math.max(0, cut - 14), cut);
  const boundary = Math.max(
    window.lastIndexOf('。'),
    window.lastIndexOf('！'),
    window.lastIndexOf('？'),
    window.lastIndexOf('；'),
    window.lastIndexOf('，'),
    window.lastIndexOf(':'),
    window.lastIndexOf('：'),
  );
  if (boundary >= 0) cut = Math.max(1, cut - 13 + boundary);
  const isWord = (char) => !!char && /[A-Za-z0-9_]/.test(char);
  if (isWord(chars[cut - 1]) && isWord(chars[cut])) {
    let left = cut;
    while (left > 0 && isWord(chars[left - 1])) left--;
    let right = cut;
    while (right < chars.length && isWord(chars[right])) right++;
    if (left > 0) cut = left;
    else if (right <= limit) cut = right;
  }
  return chars.slice(0, cut).join('').replace(/[，。！？；：、,.!?;:\s]+$/g, '');
}

export function exactQuote(quote, source) {
  const q = String(quote ?? '');
  return !!q && String(source ?? '').includes(q);
}

export function validateTurn(turn, source = '') {
  const errors = [];
  if (!turn || typeof turn !== 'object') return ['Turn 不是对象。'];
  if (!turn.id || !/^t_[a-f0-9]{16}$/.test(turn.id)) errors.push('id 不是稳定的转弯编号。');
  if (!turn.title || visibleLen(turn.title) > 24) errors.push('标题超过 24 字。');
  for (const key of ['prior', 'collision', 'revised']) {
    const block = turn[key];
    if (!block || typeof block !== 'object') {
      errors.push(`${key} 缺失。`);
      continue;
    }
    if (!block.text) errors.push(`${key}.text 为空。`);
    if (!SPEAKERS.includes(block.source)) errors.push(`${key}.source 不合法。`);
    if (!Number.isFinite(block.confidence) || block.confidence < 0 || block.confidence > 1)
      errors.push(`${key}.confidence 不在 0 到 1 之间。`);
    if (key === 'prior' && block.source === 'inferred') {
      if (!block.quote && !block.inference) errors.push('推断的 prior 必须写清推断依据。');
    } else if (!exactQuote(block.quote, source)) {
      errors.push(`${key}.quote 不能逐字指回原文。`);
    }
  }
  if (!turn.takeaway || !turn.takeaway.text || visibleLen(turn.takeaway.text) > 40)
    errors.push('takeaway 为空或超过 40 字。');
  if (!TURN_KINDS.includes(turn.takeaway?.kind)) errors.push('takeaway.kind 不合法。');
  if (!Array.isArray(turn.evidence) || !turn.evidence.length) errors.push('evidence 为空。');
  for (const item of turn.evidence || []) {
    if (!item.quote_id || !['user', 'assistant'].includes(item.speaker))
      errors.push('evidence 缺少 quote_id 或 speaker。');
    if (!Number.isInteger(item.turn_index) || item.turn_index < 0)
      errors.push('evidence.turn_index 不是非负整数。');
    if (!exactQuote(item.text, source)) errors.push(`证据「${item.text}」不能逐字指回原文。`);
  }
  if (!['corpus', 'model'].includes(turn.provenance)) errors.push('provenance 不合法。');
  if (!turn.created_at || !turn.source_hash) errors.push('created_at 或 source_hash 缺失。');
  return errors;
}
