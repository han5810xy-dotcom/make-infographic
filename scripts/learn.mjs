import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { startCli, workdir, opt, checkFlags, wantsHelp, WORKDIR_FLAGS, WORKDIR_HELP } from './console.mjs';
import { syncLearning, learningState, dueConcepts, recordAnswer, revealConcept, exportLearning, importLearning, readAliases, routeUnlocked, refreshConceptSuggestions, mergeConcepts, ROUTES, SELF_REPORTS } from './learning-core.mjs';

const usage = `用法：node scripts/learn.mjs sync
     node scripts/learn.mjs due [--limit 3]
     node scripts/learn.mjs prompt <concept_id> [--route recall|explain|apply|transfer]
     node scripts/learn.mjs answer <concept_id> --route recall --prompt-id <题目编号> --self-report without_looking --answer "自己的话"
     node scripts/learn.mjs reveal <event_id>
     node scripts/learn.mjs status
     node scripts/learn.mjs concepts suggest
     node scripts/learn.mjs merge <旧concept_id> <保留concept_id> --reason "人工判断理由" --confirm [--method manual] [--suggestion 候选编号] [--reviewer 复核人]
     node scripts/learn.mjs export --out 学习包.json
     node scripts/learn.mjs import --in 学习包.json
     node scripts/learn.mjs serve [--port 5279]
　${WORKDIR_HELP}`;

async function writeJson(path, value) {
  const target = resolve(path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function main(argv) {
  checkFlags(argv, ['limit', 'route', 'prompt-id', 'self-report', 'answer', 'out', 'in', 'port', 'reason', 'confirm', 'method', 'suggestion', 'reviewer', 'json', 'help', ...WORKDIR_FLAGS]);
  const workspace = workdir(argv);
  if (wantsHelp(argv) || !argv.length) { console.log(usage); return 0; }
  const command = argv[0];
  if (command === 'sync') {
    const registry = await syncLearning(workspace);
    console.log(`概念已同步：${registry.concepts.length} 个，来源 ${registry.documents.length} 段对话。`);
    return 0;
  }
  if (command === 'due') {
    const limit = Number(opt(argv, 'limit', '3'));
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('--limit 必须是 1~20 的整数。');
    const due = await dueConcepts(workspace, { limit });
    if (!due.length) { console.log('当前没有到期概念。'); return 0; }
    for (const item of due) console.log(`${item.concept_id}  [${item.route}]  ${item.topic}\n${item.probe.question}\n`);
    return 0;
  }
  if (command === 'prompt') {
    const state = await learningState(workspace);
    const concept = state.projection.rows.find((item) => item.concept_id === argv[1]);
    if (!concept) throw new Error('找不到这个概念，请先运行 learn sync。');
    const route = opt(argv, 'route', ROUTES.find((item) => concept.routes[item].due) || 'recall');
    if (!routeUnlocked(state.events, concept.concept_id, route, state.aliases)) throw new Error(`先完成「${ROUTES[ROUTES.indexOf(route) - 1]}」的独立回忆，再进入「${route}」；不能跳级。`);
    const { probeFor } = await import('./learning-core.mjs');
    const probe = probeFor(concept, route);
    console.log(`${probe.question}\n${probe.instruction}\nprompt_id: ${probe.prompt_id}`);
    return 0;
  }
  if (command === 'answer') {
    const conceptId = argv[1];
    const route = opt(argv, 'route', 'recall');
    const selfReport = opt(argv, 'self-report', 'without_looking');
    const answer = opt(argv, 'answer');
    const promptId = opt(argv, 'prompt-id');
    if (!promptId) throw new Error('answer 需要 --prompt-id；先用 learn prompt 取题。');
    if (!ROUTES.includes(route)) throw new Error(`--route 只接受 ${ROUTES.join(' / ')}。`);
    if (!SELF_REPORTS.includes(selfReport)) throw new Error(`--self-report 只接受 ${SELF_REPORTS.join(' / ')}。`);
    const result = await recordAnswer(workspace, { concept_id: conceptId, route, answer, self_report: selfReport, prompt_id: promptId });
    console.log(`已保存你的原话：${result.event.event_id}`);
    console.log('这里不自动判分。用 learn reveal 查看原对话证据，或在本机工作台继续。');
    return 0;
  }
  if (command === 'reveal') {
    const state = await learningState(workspace);
    const event = state.events.find((item) => item.event_id === argv[1]);
    if (!event) throw new Error('找不到这次作答记录。');
    let conceptId = event.concept_id;
    const seen = new Set();
    while (state.aliases[conceptId] && !seen.has(conceptId)) { seen.add(conceptId); conceptId = state.aliases[conceptId]; }
    const reveal = revealConcept(state.registry, conceptId);
    console.log(`你的原话：\n${event.answer}\n\n对话里的判断：\n${reveal.text}\n\n原句证据：\n${reveal.sources.flatMap((source) => source.evidence_text || []).join('\n')}\n\n来源：${reveal.sources.map((source) => `${source.structure_id} / ${source.proposition_id}`).join('；')}`);
    return 0;
  }
  if (command === 'status') {
    const state = await learningState(workspace);
    const p = state.projection;
    console.log(`概念 ${p.counts.concepts} · 到期 ${p.counts.due} · 学习记录 ${p.counts.events} · 自己的解释 ${p.counts.explanations}`);
    for (const row of p.rows) console.log(`${row.concept_id}  ${row.topic}  证据到${['未接触', '回忆', '解释', '应用', '迁移'][row.evidence_stage]}  ${row.due ? '待复习' : '未到期'}`);
    return 0;
  }
  if (command === 'concepts' && argv[1] === 'suggest') {
    const suggestions = await refreshConceptSuggestions(workspace);
    if (argv.includes('--json')) console.log(JSON.stringify(suggestions, null, 2));
    else if (!suggestions.items.length) console.log('没有需要人工复核的相似概念候选。');
    else for (const item of suggestions.items) console.log(`${item.suggestion_id}  ${item.score}  ${item.status}${item.cross_language ? '  跨语言' : ''}\n${item.from} ${item.from_text}\n${item.to} ${item.to_text}\n${item.reason}\n`);
    console.log('候选只用于排序，全部 needs_review；没有自动改写别名。');
    return 0;
  }
  if (command === 'merge') {
    const [from, to] = argv.slice(1, 3);
    if (!from || !to || from === to) throw new Error('merge 后面要写旧 concept_id 和保留 concept_id。');
    const result = await mergeConcepts(workspace, {
      from, to,
      reason: opt(argv, 'reason'),
      confirmed: argv.includes('--confirm'),
      method: opt(argv, 'method', 'manual'),
      suggestion_id: opt(argv, 'suggestion', null),
      reviewer: opt(argv, 'reviewer', ''),
    });
    console.log(`已人工确认合并：${from} → ${to}；审计 ${result.event.audit_id}。`);
    console.log('历史学习事件保留原 ID，注册表与投影已重放；合并审计只追加，不回写历史。');
    return 0;
  }
  if (command === 'export') {
    const out = opt(argv, 'out');
    if (!out) throw new Error(usage);
    await writeJson(out, await exportLearning(workspace));
    console.log(`学习包已导出：${resolve(out)}`);
    return 0;
  }
  if (command === 'import') {
    const input = opt(argv, 'in');
    if (!input) throw new Error(usage);
    const result = await importLearning(workspace, JSON.parse(await readFile(resolve(input), 'utf8')));
    console.log(`导入 ${result.imported} 条，去重后共 ${result.total} 条学习记录。`);
    return 0;
  }
  if (command === 'serve') {
    const port = Number(opt(argv, 'port', '5279'));
    const { startLearningServer } = await import('./learn-server.mjs');
    await startLearningServer({ workspace, port });
    return 0;
  }
  throw new Error(`不认识的学习命令：${command}\n${usage}`);
}

startCli(import.meta.url, 'learn', main);
