import type { DeliveryReceiptRequest } from '@anveld/acclimate-sdk';
import { prepareNativeFiles, type NativeInput } from '@anveld/acclimate-sdk/native-files';

export interface PreparedCodexVersion {
  cwd: string;
  versionId: string;
  digest: string;
  instructionPath: string | null;
  skillPaths: string[];
  memoryFiles: Array<{ path: string; text: string; absolutePath: string }>;
  /** Queue the delivery's start receipt when `prepare` received `client.prepare()` output; otherwise null. */
  reportStarted(): Readonly<DeliveryReceiptRequest> | null;
  /** Remove the prepared workspace, then release the delivery it came from. */
  cleanup(): Promise<void>;
}

/** Stage verified bundle resources where Codex natively discovers repository instructions and skills. */
export async function prepare(
  version: NativeInput,
  options: { approvedMemoryPaths?: readonly string[] } = {},
): Promise<PreparedCodexVersion> {
  const staged = await prepareNativeFiles(version, {
    mapping: {
      instructionPath: 'AGENTS.md',
      skillRoot: '.agents/skills',
      memoryRoot: '.acclimate/memory',
    },
    prefix: 'acclimate-codex-',
    target: 'codex',
    ...(options.approvedMemoryPaths !== undefined
      ? { approvedMemoryPaths: options.approvedMemoryPaths }
      : {}),
  });
  return {
    cwd: staged.cwd,
    versionId: staged.versionId,
    digest: staged.digest,
    instructionPath: staged.instructionPath,
    skillPaths: staged.skillPaths,
    memoryFiles: staged.memoryFiles,
    reportStarted: staged.reportStarted,
    cleanup: staged.cleanup,
  };
}
