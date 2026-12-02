import { describe, expect, it } from 'vitest';
import { evaluate, type FieldSet, type Operation } from '../src/index.js';
import {
  INSTALL,
  NOW,
  USER,
  delegatedInstall,
  grant,
  installCaller,
  userCaller,
} from './helpers.js';

const OPS: Operation[] = ['read', 'create', 'update', 'delete'];
const FIELDS = ['a', 'b', 'c', 'd', 'e'];
const RESOURCE = 'db/crm/table/customers';

function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function pickOps(rng: () => number): Operation[] {
  const out: Operation[] = [];
  for (const op of OPS) {
    if (rng() < 0.5) out.push(op);
  }
  return out.length > 0 ? out : ['read'];
}

function pickFields(rng: () => number): string[] | null {
  if (rng() < 0.2) return null;
  const out: string[] = [];
  for (const f of FIELDS) {
    if (rng() < 0.5) out.push(f);
  }
  return out.length > 0 ? out : ['a'];
}

function fieldSubset(a: FieldSet, b: FieldSet): boolean {
  if (b === 'all') return true;
  if (a === 'all') return false;
  const bs = new Set(b);
  return a.every((f) => bs.has(f));
}

describe('delegation safety invariant', () => {
  it('delegated access is never greater than either side (property)', () => {
    for (let seed = 1; seed <= 100; seed++) {
      const rng = mulberry32(seed);
      const grants = [
        grant({
          id: `u_${seed}`,
          subject: { kind: 'user', id: USER },
          resource: RESOURCE,
          operations: pickOps(rng),
          fields: pickFields(rng),
        }),
        grant({
          id: `i_${seed}`,
          subject: { kind: 'installation', id: INSTALL },
          resource: RESOURCE,
          operations: pickOps(rng),
          fields: pickFields(rng),
        }),
      ];

      for (const op of OPS) {
        const request = { resource: RESOURCE, operation: op };
        const del = evaluate({
          caller: delegatedInstall(),
          request,
          grants,
          now: NOW,
        });
        if (!del.allow) continue;

        const u = evaluate({
          caller: userCaller(),
          request,
          grants,
          now: NOW,
        });
        const i = evaluate({
          caller: installCaller(),
          request,
          grants,
          now: NOW,
        });

        expect(u.allow, `seed=${seed} op=${op} user must allow`).toBe(true);
        expect(i.allow, `seed=${seed} op=${op} install must allow`).toBe(true);
        expect(fieldSubset(del.fields, u.fields), `seed=${seed} fields ⊆ user`).toBe(true);
        expect(fieldSubset(del.fields, i.fields), `seed=${seed} fields ⊆ install`).toBe(true);
      }
    }
  });
});
