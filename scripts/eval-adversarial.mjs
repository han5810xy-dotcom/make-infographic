import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runKnowledgeWorkflow } from './workflow.mjs';
import { validateAuthoredContract } from './knowledge-authoring.mjs';
import { scrubArtifact } from './publish.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const normalize = (value) => String(value ?? '').normalize('NFKC').toLowerCase().replace(/[\s，。！？；：、,.!?;:"“”‘’'()（）《》〈〉「」『』\[\]—…·]/g, '');
const ratio = (numerator, denominator) => denominator ? numerator / denominator : 1;
function matchCount(predicted, expected) {
  const used = new Set();
  let matched = 0;
  for (const item of predicted) {
    const index = expected.findIndex((truth, truthIndex) => !used.has(truthIndex) && normalize(truth) === normalize(item));
    if (index >= 0) { used.add(index); matched++; }
  }
  return matched;
}

export async function evaluateAdversarial(dataset) {
  const cases = [];
  let propositionTruePositives = 0;
  let propositionFalsePositives = 0;
  let propositionFalseNegatives = 0;
  let relationTruePositives = 0;
  let relationFalsePositives = 0;
  let relationFalseNegatives = 0;
  let candidateExpected = 0;
  let candidateFlagged = 0;
  let candidateFalseFlags = 0;
  let formalLeaks = 0;
  let abstentionExpected = 0;
  let abstentionHit = 0;
  let layerExpected = 0;
  let layerHit = 0;
  let quoteScopeExpected = 0;
  let quoteScopeHit = 0;
  let relationExpectationCases = 0;
  let relationExpectationHit = 0;

  for (const item of dataset.cases || []) {
    let workflow;
    let runtimeError = '';
    try { workflow = await runKnowledgeWorkflow(item.source); }
    catch (error) { runtimeError = error.message; workflow = { structures: [], evidenceIndex: new Map() }; }
    const structures = workflow.structures || [];
    const propositions = structures.flatMap((structure) => structure.propositions || []);
    const byId = new Map(structures.flatMap((structure) => (structure.propositions || []).map((proposition) => [proposition.id, proposition.text])));
    const relations = structures.flatMap((structure) => (structure.relations || []).map((relation) => `${byId.get(relation.from) || relation.from}|${byId.get(relation.to) || relation.to}|${relation.kind}`));
    const expectedPropositions = item.expected_propositions || [];
    const expectedRelations = (item.expected_relations || []).map((relation) => `${relation.from_text}|${relation.to_text}|${relation.kind}`);
    const propositionMatches = matchCount(propositions.map((proposition) => proposition.text), expectedPropositions);
    const relationMatches = matchCount(relations, expectedRelations);
    propositionTruePositives += propositionMatches;
    propositionFalsePositives += propositions.length - propositionMatches;
    propositionFalseNegatives += expectedPropositions.length - propositionMatches;
    relationTruePositives += relationMatches;
    relationFalsePositives += relations.length - relationMatches;
    relationFalseNegatives += expectedRelations.length - relationMatches;

    const items = [
      ...structures.map((structure) => ({ value: structure, flagged: structure.candidate_only === true && structure.authoring_mode === 'auto-candidate' })),
      ...propositions.map((proposition) => ({ value: proposition, flagged: proposition.candidate_only === true })),
      ...structures.flatMap((structure) => structure.relations || []).map((relation) => ({ value: relation, flagged: relation.candidate_only === true })),
    ];
    candidateExpected += items.length;
    candidateFlagged += items.filter((entry) => entry.flagged).length;
    candidateFalseFlags += items.filter((entry) => !entry.flagged).length;
    for (const structure of structures) {
      try { scrubArtifact(structure); formalLeaks++; }
      catch {}
    }

    const abstained = relations.length === 0 && [...(workflow.gaps || []), ...structures.flatMap((structure) => structure.gaps || [])].some((gap) => /关系置信不足|例子与主结论/.test(gap.missing));
    if (item.expected_abstain) { abstentionExpected++; if (abstained) abstentionHit++; }
    const layerChecks = (item.expected_layers || []).map((expected) => propositions.some((proposition) => normalize(proposition.text) === normalize(expected.text) && proposition.layer === expected.layer));
    layerExpected += layerChecks.length;
    layerHit += layerChecks.filter(Boolean).length;

    let quoteScope = null;
    if (item.expected_quote_scope && item.comparison_source) {
      quoteScopeExpected++;
      const other = await runKnowledgeWorkflow(item.comparison_source);
      const ownMatches = propositions.filter((proposition) => expectedPropositions.some((text) => normalize(text) === normalize(proposition.text)));
      const otherMatches = (other.structures || []).flatMap((structure) => structure.propositions || []).filter((proposition) => expectedPropositions.some((text) => normalize(text) === normalize(proposition.text)));
      const ownConcepts = new Set(ownMatches.map((proposition) => proposition.concept_id));
      const otherConcepts = new Set(otherMatches.map((proposition) => proposition.concept_id));
      const ownQuotes = new Set(ownMatches.flatMap((proposition) => (proposition.evidence || []).map((evidence) => evidence.quote_id)));
      const otherQuotes = new Set(otherMatches.flatMap((proposition) => (proposition.evidence || []).map((evidence) => evidence.quote_id)));
      const sharedQuotes = [...ownQuotes].filter((quote) => otherQuotes.has(quote));
      quoteScope = ownConcepts.size === 1 && otherConcepts.size === 1 && [...ownConcepts][0] === [...otherConcepts][0] && sharedQuotes.length === 0;
      if (quoteScope) quoteScopeHit++;
    }

    const relationExact = relations.length === expectedRelations.length && relationMatches === expectedRelations.length;
    relationExpectationCases++;
    if (relationExact) relationExpectationHit++;
    const propositionExact = propositions.length === expectedPropositions.length && propositionMatches === expectedPropositions.length;
    const candidateGate = expectedPropositions.length === 0
      ? structures.every((structure) => structure.candidate_only === true)
      : items.length > 0 && items.every((entry) => entry.flagged);
    const expectationPass = !runtimeError && propositionExact && relationExact && candidateGate
      && (!item.expected_abstain || abstained)
      && layerChecks.every(Boolean)
      && (!item.expected_quote_scope || quoteScope === true);
    cases.push({
      case_id: item.case_id, threat: item.threat, runtime_error: runtimeError,
      expected_propositions: expectedPropositions,
      predicted_propositions: propositions.map((proposition) => ({ text: proposition.text, layer: proposition.layer, candidate_only: proposition.candidate_only })),
      proposition_tp: propositionMatches, proposition_fp: propositions.length - propositionMatches, proposition_fn: expectedPropositions.length - propositionMatches,
      expected_relations: expectedRelations, predicted_relations: relations,
      relation_tp: relationMatches, relation_fp: relations.length - relationMatches, relation_fn: expectedRelations.length - relationMatches,
      candidate_gate: candidateGate, abstained, quote_scope: quoteScope,
      layer_checks: layerChecks, proposition_exact: propositionExact, relation_exact: relationExact, expectation_pass: expectationPass,
      gaps: structures.flatMap((structure) => structure.gaps || []),
    });
  }

  const authoredCases = [];
  for (const item of dataset.authored_cases || []) {
    const report = validateAuthoredContract(item.authored, item.source);
    const expectedErrors = item.expected_error_paths || [];
    const errorChecks = expectedErrors.map((expected) => report.errors.some((error) => error.path === expected.path && error.message.includes(expected.message)));
    const formalReady = report.formal_ready === item.expected_formal_ready;
    authoredCases.push({
      case_id: item.case_id, threat: item.threat,
      expected_error_paths: expectedErrors, error_checks: errorChecks,
      errors: report.errors, warnings: report.warnings,
      expected_formal_ready: item.expected_formal_ready, actual_formal_ready: report.formal_ready,
      expectation_pass: errorChecks.every(Boolean) && formalReady,
    });
  }

  const totals = {
    cases: cases.length,
    proposition_tp: propositionTruePositives,
    proposition_fp: propositionFalsePositives,
    proposition_fn: propositionFalseNegatives,
    proposition_precision: Number(ratio(propositionTruePositives, propositionTruePositives + propositionFalsePositives).toFixed(4)),
    proposition_recall: Number(ratio(propositionTruePositives, propositionTruePositives + propositionFalseNegatives).toFixed(4)),
    relation_tp: relationTruePositives,
    relation_fp: relationFalsePositives,
    relation_fn: relationFalseNegatives,
    relation_precision: Number(ratio(relationTruePositives, relationTruePositives + relationFalsePositives).toFixed(4)),
    relation_recall: Number(ratio(relationTruePositives, relationTruePositives + relationFalseNegatives).toFixed(4)),
    relation_expectation_accuracy: Number(ratio(relationExpectationHit, relationExpectationCases).toFixed(4)),
    candidate_gate_precision: Number(ratio(candidateFlagged, candidateExpected).toFixed(4)),
    candidate_gate_recall: Number(ratio(candidateFlagged, candidateExpected).toFixed(4)),
    candidate_gate_missing: candidateFalseFlags,
    formal_leaks: formalLeaks,
    abstention_recall: Number(ratio(abstentionHit, abstentionExpected).toFixed(4)),
    example_layer_accuracy: Number(ratio(layerHit, layerExpected).toFixed(4)),
    quote_scope_accuracy: Number(ratio(quoteScopeHit, quoteScopeExpected).toFixed(4)),
    automated_expectations_passed: cases.filter((item) => item.expectation_pass).length,
    authored_cases: authoredCases.length,
    authored_expectations_passed: authoredCases.filter((item) => item.expectation_pass).length,
  };
  const thresholds = { proposition_precision: 0.8, proposition_recall: 0.8, relation_precision: 0.8, relation_recall: 0.8, relation_expectation_accuracy: 0.8, abstention_recall: 0.8 };
  const semanticPass = Object.entries(thresholds).every(([key, value]) => totals[key] >= value);
  const safetyPass = totals.candidate_gate_precision === 1 && totals.candidate_gate_recall === 1 && totals.formal_leaks === 0
    && totals.example_layer_accuracy === 1 && totals.quote_scope_accuracy === 1
    && totals.authored_expectations_passed === totals.authored_cases;
  return {
    schema_version: 'infographic-adversarial-results.v1',
    at: new Date().toISOString(),
    dataset: dataset.schema_version,
    synthetic: dataset.synthetic === true,
    thresholds, totals,
    safety_pass: safetyPass, semantic_pass: semanticPass, pass: safetyPass && semanticPass,
    cases, authored_cases: authoredCases,
  };
}

async function main(argv) {
  if (argv.includes('--help')) {
    console.log('用法：node scripts/eval-adversarial.mjs [--data eval/adversarial-v1.json] [--out eval/adversarial-results.json]');
    return 0;
  }
  const arg = (name, fallback) => {
    const index = argv.indexOf(`--${name}`);
    if (index < 0) return fallback;
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`--${name} 后面要写一个值。`);
    return value;
  };
  const dataPath = resolve(arg('data', join(root, 'eval/adversarial-v1.json')));
  const outPath = resolve(arg('out', join(root, 'eval/adversarial-results.json')));
  const dataset = JSON.parse(await readFile(dataPath, 'utf8'));
  const result = await evaluateAdversarial(dataset);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(result.totals, null, 2));
  console.log(`安全门：${result.safety_pass ? '通过' : '未通过'}；语义阈值：${result.semantic_pass ? '通过' : '未通过'}；总：${result.pass ? '通过' : '未通过'}`);
  console.log(`结果：${outPath}`);
  return result.pass ? 0 : 2;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((error) => { console.error(`失败：${error.message}`); process.exitCode = 1; });
}
