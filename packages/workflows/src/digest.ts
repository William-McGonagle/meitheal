import { digestJson, type Digest } from '@meitheal/contracts';
import type { WorkflowIR } from './types.js';

/**
 * Content digest of a WorkflowIR: `sha256:` over canonical JSON.
 * Equal semantic IR always yields the same digest.
 */
export async function workflowDigest(ir: WorkflowIR): Promise<Digest> {
  return digestJson(ir);
}
