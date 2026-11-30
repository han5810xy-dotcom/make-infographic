import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { evaluateAdversarial } from './eval-adversarial.mjs';

const datasetPath = fileURLToPath(new URL('../eval/adversarial-v1.json', import.meta.url));

test('public adversarial set covers all six threats and reports precision/recall plus item expectations', async () => {
  const dataset = JSON.parse(await readFile(datasetPath, 'utf8'));
  assert.equal(dataset.synthetic, true);
  assert.equal(dataset.private_dialogue_included, false);
  assert.deepEqual(new Set(dataset.cases.map((item) => item.threat)), new Set(['无据结论', '反向因果', '例子当主结论', '自述当证据', '跨文档同句', '低置信弃权']));
  const result = await evaluateAdversarial(dataset);
  for (const key of ['proposition_precision', 'proposition_recall', 'relation_precision', 'relation_recall', 'abstention_recall', 'candidate_gate_precision', 'candidate_gate_recall']) {
    assert.ok(Number.isFinite(result.totals[key]), key);
    assert.ok(result.totals[key] >= 0 && result.totals[key] <= 1, key);
  }
  assert.equal(result.totals.candidate_gate_precision, 1);
  assert.equal(result.totals.candidate_gate_recall, 1);
  assert.equal(result.totals.formal_leaks, 0);
  assert.equal(result.safety_pass, true);
  assert.equal(result.semantic_pass, true);
  assert.equal(result.pass, true);
  assert.equal(result.cases.length, dataset.cases.length);
  assert.equal(result.authored_cases.length, dataset.authored_cases.length);
  assert.ok(result.cases.every((item) => typeof item.expectation_pass === 'boolean'));
  assert.ok(result.authored_cases.every((item) => Array.isArray(item.error_checks)));
});
