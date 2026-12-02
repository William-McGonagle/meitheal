import { resolve } from 'node:path';
import { CompilerError, diagnostic } from './errors.js';
import { computeSourceDigest, resolveProject, type ProjectLayout } from './project.js';

const trustBrand = Symbol('TrustApproval');

/**
 * Branded trust approval. Only {@link approveTrust} can construct this value.
 * Bound to a source-tree digest so edits invalidate prior approval.
 */
export interface TrustApproval {
  readonly [trustBrand]: true;
  readonly projectDir: string;
  readonly reason: string;
  readonly sourceDigest: string;
  readonly approvedAtEpochMs: number;
}

export interface ApproveTrustInput {
  readonly projectDir: string;
  readonly reason: string;
}

/**
 * Explicitly approve executing project sources for manifest extraction.
 * Records a digest of the project's source tree; later extraction fails if sources change.
 */
export async function approveTrust(input: ApproveTrustInput): Promise<TrustApproval> {
  if (typeof input.reason !== 'string' || input.reason.trim().length === 0) {
    throw new CompilerError('VALIDATION_FAILED', 'trust approval requires a non-empty reason', {
      diagnostics: [diagnostic('error', 'TRUST_REASON_REQUIRED', 'reason is required')],
    });
  }
  if (input.reason.length > 2000) {
    throw new CompilerError('VALIDATION_FAILED', 'trust approval reason too long', {
      diagnostics: [diagnostic('error', 'TRUST_REASON_TOO_LONG', 'reason exceeds 2000 characters')],
    });
  }
  const project = resolveProject(input.projectDir);
  const sourceDigest = await computeSourceDigest(project);
  return {
    [trustBrand]: true,
    projectDir: project.rootDir,
    reason: input.reason.trim(),
    sourceDigest,
    approvedAtEpochMs: Date.now(),
  };
}

export function isTrustApproval(value: unknown): value is TrustApproval {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { [trustBrand]?: unknown })[trustBrand] === true
  );
}

/**
 * Ensure approval matches the current project source digest and directory.
 */
export async function assertTrustValid(
  project: ProjectLayout,
  trusted: TrustApproval,
): Promise<void> {
  if (!isTrustApproval(trusted)) {
    throw new CompilerError('PERMISSION_DENIED', 'explicit TrustApproval required', {
      diagnostics: [
        diagnostic(
          'error',
          'TRUST_REQUIRED',
          'extractManifest refuses to run without approveTrust({ projectDir, reason })',
        ),
      ],
    });
  }
  const approvedRoot = resolve(trusted.projectDir);
  if (approvedRoot !== project.rootDir) {
    throw new CompilerError('PERMISSION_DENIED', 'trust approval is for a different project', {
      diagnostics: [
        diagnostic('error', 'TRUST_PROJECT_MISMATCH', 'TrustApproval projectDir does not match'),
      ],
    });
  }
  const current = await computeSourceDigest(project);
  if (current !== trusted.sourceDigest) {
    throw new CompilerError(
      'PERMISSION_DENIED',
      'trust approval invalidated: project sources changed',
      {
        diagnostics: [
          diagnostic(
            'error',
            'TRUST_STALE',
            'source digest no longer matches; call approveTrust again after reviewing changes',
          ),
        ],
        details: { expected: trusted.sourceDigest, actual: current },
      },
    );
  }
}
