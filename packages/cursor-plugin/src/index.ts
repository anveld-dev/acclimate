import type { DeliveryReceiptRequest } from '@anveld/acclimate-sdk';
import { prepareNativeFiles, type NativeInput } from '@anveld/acclimate-sdk/native-files';

export interface PreparedCursorVersion {
  cwd: string;
  versionId: string;
  digest: string;
  settingSources: ['project'];
  instructionPath: string | null;
  skillPaths: string[];
  /** Available to the host for explicit selection; never automatically added to a prompt. */
  memoryFiles: Array<{ path: string; text: string; absolutePath: string }>;
  /** Queue the delivery's start receipt when `prepare` received `client.prepare()` output; otherwise null. */
  reportStarted(): Readonly<DeliveryReceiptRequest> | null;
  /** Remove the prepared workspace, then release the delivery it came from. */
  cleanup(): Promise<void>;
}

/** Prepare native project resources in a private, owned workspace for a fresh local agent. */
export async function prepare(
  version: NativeInput,
  options: { approvedMemoryPaths?: string[] } = {},
): Promise<PreparedCursorVersion> {
  const staged = await prepareNativeFiles(version, {
    mapping: {
      instructionPath: 'AGENTS.md',
      skillRoot: '.cursor/skills',
      memoryRoot: '.acclimate/memory',
    },
    prefix: 'acclimate-cursor-',
    target: 'cursor',
    approvedMemoryPaths: options.approvedMemoryPaths ?? [],
  });
  return {
    cwd: staged.cwd,
    versionId: staged.versionId,
    digest: staged.digest,
    settingSources: ['project'],
    instructionPath: staged.instructionPath,
    skillPaths: staged.skillPaths,
    memoryFiles: staged.memoryFiles,
    reportStarted: staged.reportStarted,
    cleanup: staged.cleanup,
  };
}
