import { createHash } from 'node:crypto';
import {
  canonicalJson,
  type RevisionOrigin,
  type RunPolicy,
  type WorkflowDefinition,
} from '@pocket-agent/protocol';

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The hash a revision is identified and approved by (plan §3). State is never part of it. */
export function revisionHash(input: {
  workflowId: string;
  rev: number;
  origin: RevisionOrigin;
  definition: WorkflowDefinition;
}): string {
  return sha256Hex(
    canonicalJson({
      workflowId: input.workflowId,
      rev: input.rev,
      origin: input.origin,
      definition: input.definition,
    }),
  );
}

export function policyHash(policy: RunPolicy): string {
  return sha256Hex(canonicalJson(policy));
}

/** A skill's content hash: its name and files, canonically. */
export function skillHash(name: string, files: Record<string, string>): string {
  return sha256Hex(canonicalJson({ name, files }));
}
