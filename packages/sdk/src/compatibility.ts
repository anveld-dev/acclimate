import { DeliveryError } from './errors.js';
import {
  isBlockScalarHeader,
  scanFrontmatter,
  unquoteFrontmatterValue,
} from './frontmatter.js';
import type { BundlePayload, CompatibilityTarget } from './types.js';

export interface CompatibilityIssue {
  code: string;
  path?: string;
  package?: string;
  message: string;
}

const SAFE_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** Explains why a SKILL.md frontmatter block is unusable, without quoting file text. */
function metadataProblem(text: string, name: string): string | undefined {
  const scanned = scanFrontmatter(text);
  if (scanned.problem) {
    if (scanned.problem.reason === 'missing') {
      return 'SKILL.md must start with a --- frontmatter block closed by ---';
    }
    if (scanned.problem.reason === 'indented') {
      return `SKILL.md frontmatter line ${scanned.problem.lineNumber} is indented but follows no key`;
    }
    return `SKILL.md frontmatter line ${scanned.problem.lineNumber} is not a key, an indented continuation, a comment or blank`;
  }
  const names = scanned.entries.filter((entry) => entry.key === 'name');
  if (names.length !== 1)
    return `SKILL.md frontmatter needs exactly one name: ${name} (found ${names.length} name keys)`;
  const declaredValue = names[0]!.value.replace(/^[ \t]+/, '');
  const declared = unquoteFrontmatterValue(declaredValue) ?? declaredValue.trim();
  if (declared !== name)
    return SAFE_NAME.test(declared)
      ? `SKILL.md frontmatter needs exactly one name: ${name} (found "${declared}")`
      : `SKILL.md frontmatter needs exactly one name: ${name}`;
  const descriptions = scanned.entries.filter((entry) => entry.key === 'description');
  if (descriptions.length !== 1)
    return `SKILL.md frontmatter needs exactly one non-empty description (found ${descriptions.length})`;
  const description = descriptions[0]!;
  const inline = description.value.replace(/^[ \t]+/, '');
  if (isBlockScalarHeader(inline)) {
    if (!description.continuation.some((line) => /\S/.test(line)))
      return 'SKILL.md frontmatter needs exactly one non-empty description; the block scalar has no indented text';
    return undefined;
  }
  const value = unquoteFrontmatterValue(inline) ?? inline.trim();
  if (!/^\S/.test(value) || value.length < 2)
    return 'SKILL.md frontmatter needs exactly one non-empty description of at least 2 characters';
  return undefined;
}

/** Native preparation rules only. Generic payload validation remains independent. */
export function compatibilityIssues(
  payload: BundlePayload,
  target: CompatibilityTarget,
): CompatibilityIssue[] {
  const issues: CompatibilityIssue[] = [];
  if (target === 'generic') return issues;
  if (!['codex', 'claude', 'pi', 'cursor'].includes(target))
    return [
      {
        code: 'unknown_target',
        message: 'Unknown compatibility target; use generic, codex, claude, pi or cursor',
      },
    ];
  const add = (code: string, message: string, path?: string, packageName?: string) =>
    issues.push({
      code,
      ...(path === undefined ? {} : { path }),
      ...(packageName === undefined ? {} : { package: packageName }),
      message,
    });
  const instructions = payload.files.filter((file) => file.kind === 'instruction');
  if (instructions.length > 1)
    add(
      'instruction_count',
      `Native mapping supports at most one instruction file; found ${instructions.length}: ${instructions.map((file) => file.path).join(', ')}`,
    );
  const names = new Map<string, string>();
  const skills = payload.files.filter((file) => file.kind === 'skill');
  for (const file of skills) {
    const [root, name, child] = file.path.split('/');
    if (root !== 'skills' || !name || !SAFE_NAME.test(name) || !child) {
      add(
        'skill_path',
        'Skill files must be under skills/<name>/<file>, where <name> uses letters, digits, _ or - (max 64)',
        file.path,
      );
      continue;
    }
    if (target === 'cursor' && !/^[a-z0-9-]{1,64}$/.test(name))
      add(
        'skill_name',
        `Cursor skill names require lowercase letters, digits or - (max 64); rename "${name}"`,
        file.path,
        name,
      );
    const folded = name.toLowerCase();
    const existing = names.get(folded);
    if (existing && existing !== name)
      add(
        'skill_case_collision',
        `Skill names differ only by case: "${name}" and "${existing}"; use one spelling`,
        file.path,
        name,
      );
    else names.set(folded, name);
  }
  for (const [folded, name] of names) {
    const manifest = skills.find((file) => file.path.toLowerCase() === `skills/${folded}/skill.md`);
    const manifestPath = `skills/${name}/SKILL.md`;
    if (!manifest || manifest.path !== manifestPath) {
      add(
        'skill_manifest',
        `Skill package requires an exact SKILL.md manifest at ${manifestPath}${manifest ? ` (found ${manifest.path})` : ''}`,
        manifestPath,
        name,
      );
      continue;
    }
    const problem = metadataProblem(manifest.text, name);
    if (problem) add('skill_metadata', problem, manifest.path, name);
  }
  return issues;
}

export function assertCompatible(payload: BundlePayload, target: CompatibilityTarget): void {
  const issues = compatibilityIssues(payload, target);
  if (issues.length) {
    throw new DeliveryError(
      'invalid_payload',
      issues.map((issue) => `${issue.path ?? target}: [${issue.code}] ${issue.message}`).join('; '),
      { issues },
    );
  }
}
