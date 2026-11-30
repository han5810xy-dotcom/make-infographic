import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { assertTrustedRelationAuditManifest } from './relations.mjs';
import { formalStructureHash } from './knowledge-contract.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('built-in demo preserves authored relations, forms a backbone and syncs learning', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mi-demo-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = spawnSync(process.execPath, [join(root, 'scripts/make.mjs'), '--demo', '--html-only', '--workspace', dir], {
    cwd: root, encoding: 'utf8', windowsHide: true,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.match(run.stdout, /8 条命题，4 条关系，3 条主干/);
  assert.match(run.stdout, /不是独立人工评审/);

  const registry = JSON.parse(await readFile(join(dir, '.knowledge/learning-registry.json'), 'utf8'));
  assert.ok(registry.concepts.length >= 1);
  const structureDir = join(dir, '.knowledge/structures');
  const names = (await readdir(structureDir)).filter((name) => name.endsWith('.json') && !name.endsWith('.evidence.json'));
  assert.equal(names.length, 1);
  const structure = JSON.parse(await readFile(join(structureDir, names[0]), 'utf8'));
  assert.equal(structure.relations.length, 4);
  assert.ok(structure.backbone.length >= 1);
  assert.equal(structure.publication_status, 'ready');
  assert.equal(structure.relation_audit_manifest.auditor, 'bundled-demo-fixture');
  assert.equal(structure.relation_audit_manifest.structure_hash, formalStructureHash(structure));

  const publicKey = await readFile(join(root, 'examples/knowledge-ioed-audit-public.pem'), 'utf8');
  assertTrustedRelationAuditManifest(structure.relation_audit_manifest, publicKey);
});
