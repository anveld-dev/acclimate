import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const roots = [
  'packages/sdk/src', 'packages/codex-plugin/src', 'packages/claude-plugin/src',
  'packages/pi-plugin/src', 'packages/cursor-plugin/src',
  'packages/ai-sdk-plugin/src', 'packages/openai-agents-plugin/src', 'packages/langchain-plugin/src',
  'python/acclimate',
  'examples/native-repository',
  'scripts/packaging', 'src', 'migrations', 'executor/provider-address', 'executor/protocol',
];
const manifests = [
  'LICENSE', 'python/LICENSE',
  'packages/sdk/LICENSE', 'packages/codex-plugin/LICENSE', 'packages/claude-plugin/LICENSE',
  'packages/pi-plugin/LICENSE', 'packages/cursor-plugin/LICENSE',
  'packages/ai-sdk-plugin/LICENSE', 'packages/openai-agents-plugin/LICENSE', 'packages/langchain-plugin/LICENSE',
  'package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.build.json',
  'packages/sdk/package.json', 'packages/codex-plugin/package.json',
  'packages/claude-plugin/package.json', 'packages/pi-plugin/package.json',
  'packages/cursor-plugin/package.json', 'packages/ai-sdk-plugin/package.json',
  'packages/openai-agents-plugin/package.json', 'packages/langchain-plugin/package.json',
  'python/pyproject.toml', 'Cargo.toml', 'Cargo.lock', 'build.rs',
  'packages/sdk/README.md', 'packages/codex-plugin/README.md',
  'packages/claude-plugin/README.md', 'packages/pi-plugin/README.md',
  'packages/codex-plugin/QUALIFICATION.md',
  'packages/cursor-plugin/README.md', 'packages/ai-sdk-plugin/README.md',
  'packages/openai-agents-plugin/README.md', 'packages/langchain-plugin/README.md', 'python/README.md',
  'scripts/build-packages.mjs', 'scripts/check-python-package.py',
  'scripts/productization/qualify.py', 'scripts/testing/production.py',
];
const excluded = new Set(['node_modules', '__pycache__', '.cache', '.local', 'dist', '.DS_Store']);

/** Hash explicit release inputs, never ambient configuration or worker state. */
export async function releaseSourceFingerprint(root) {
  const paths = [...manifests];
  async function walk(relative) {
    for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
      if (excluded.has(entry.name) || entry.name.endsWith('.pyc')) continue;
      const filename = `${relative}/${entry.name}`;
      if (entry.isDirectory()) await walk(filename);
      else if (entry.isFile()) paths.push(filename);
      else throw new Error('Release input contains an unsupported filesystem entry');
    }
  }
  for (const directory of roots) await walk(directory);
  const files = [];
  for (const path of [...new Set(paths)].sort()) {
    if (!(await lstat(join(root, path))).isFile()) throw new Error('Release input is not a regular file');
    const bytes = await readFile(join(root, path));
    files.push({ path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  return {
    schemaVersion: 1,
    scope: 'SDK/plugin/Python/service inputs, starter archives and distribution tooling; excludes console runtime and unrelated docs',
    sha256: createHash('sha256').update(JSON.stringify(files)).digest('hex'),
    files,
  };
}
