import { generateKeyPairSync } from 'node:crypto';
import { signRelationAuditManifest } from './relations.mjs';
import { formalStructureHash } from './knowledge-contract.mjs';

const keys = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

export const relationAuditTestPublicKey = keys.publicKey;

export function useRelationAuditTestKey() {
  const previous = process.env.MI_RELATION_AUDIT_PUBLIC_KEY;
  process.env.MI_RELATION_AUDIT_PUBLIC_KEY = keys.publicKey;
  return () => {
    if (previous === undefined) delete process.env.MI_RELATION_AUDIT_PUBLIC_KEY;
    else process.env.MI_RELATION_AUDIT_PUBLIC_KEY = previous;
  };
}

export function signedRelationAudit(manifest, structure) {
  useRelationAuditTestKey();
  if (!structure) throw new Error('测试审计必须绑定正式结构语义哈希');
  return signRelationAuditManifest({ ...manifest, key_id: 'test-audit-key', structure_hash: formalStructureHash(structure) }, keys.privateKey);
}
