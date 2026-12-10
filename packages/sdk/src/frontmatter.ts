const KEY_LINE = /^([A-Za-z0-9_][A-Za-z0-9_.-]*):(.*)$/s;
const BLOCK_SCALAR = /^[>|](?:[-+][1-9]?|[1-9][-+]?)?(?:[ \t]+#.*)?[ \t]*$/s;
const QUOTED = /^(["']).*\1$/s;

export interface FrontmatterEntry {
  key: string;
  value: string;
  continuation: string[];
}

export interface FrontmatterProblem {
  reason: 'missing' | 'indented' | 'invalid_line';
  lineNumber?: number;
}

export interface ParsedFrontmatterBlock {
  entries: FrontmatterEntry[];
  body: string;
  problem?: FrontmatterProblem;
}

/** Returns the text inside one pair of matching quotes, ignoring trailing spaces or tabs. */
export function unquoteFrontmatterValue(value: string): string | undefined {
  const trimmed = value.replace(/[ \t]+$/, '');
  return QUOTED.test(trimmed) ? trimmed.slice(1, -1) : undefined;
}

export function isBlockScalarHeader(inlineValue: string): boolean {
  return BLOCK_SCALAR.test(inlineValue.replace(/^[ \t]+/, ''));
}

/**
 * Scan YAML-style `---` frontmatter into key entries and body text.
 * Blank lines inside a block scalar continuation are preserved as empty lines.
 */
export function scanFrontmatter(text: string): ParsedFrontmatterBlock {
  const normalized = text.replaceAll('\r\n', '\n');
  if (!normalized.startsWith('---\n')) {
    return { entries: [], body: normalized, problem: { reason: 'missing' } };
  }
  const rest = normalized.slice(4).split('\n');
  const end = rest.indexOf('---');
  if (end < 0) {
    return { entries: [], body: normalized, problem: { reason: 'missing' } };
  }
  const entries: FrontmatterEntry[] = [];
  let problem: FrontmatterProblem | undefined;
  for (const [index, line] of rest.slice(0, end).entries()) {
    if (/^\s*$/.test(line)) {
      const previous = entries.at(-1);
      if (previous && isBlockScalarHeader(previous.value)) {
        previous.continuation.push('');
      }
      continue;
    }
    if (line.startsWith('#')) continue;
    const lineNumber = index + 2;
    if (line.startsWith(' ') || line.startsWith('\t')) {
      const previous = entries.at(-1);
      if (!previous) {
        problem ??= { reason: 'indented', lineNumber };
        continue;
      }
      previous.continuation.push(line);
      continue;
    }
    const match = line.match(KEY_LINE);
    if (!match) {
      problem ??= { reason: 'invalid_line', lineNumber };
      continue;
    }
    entries.push({ key: match[1]!, value: match[2]!, continuation: [] });
  }
  const body = rest
    .slice(end + 1)
    .join('\n')
    .replace(/^\n+/, '');
  return { entries, body, problem };
}

/** Read a scalar entry (inline, quoted, or block scalar), preserving quoted whitespace. */
export function readFrontmatterScalar(entry: FrontmatterEntry): string | undefined {
  const inline = entry.value.replace(/^[ \t]+/, '');
  if (isBlockScalarHeader(inline)) {
    const nonEmpty = entry.continuation.filter((line) => /\S/.test(line));
    if (!nonEmpty.length) return undefined;
    const minIndent = Math.min(
      ...nonEmpty.map((line) => line.match(/^[ \t]*/)?.[0].length ?? 0),
    );
    const dedented = entry.continuation.map((line) =>
      /\S/.test(line) ? line.slice(minIndent) : '',
    );
    if (inline.startsWith('|')) {
      return dedented.join('\n').trim() || undefined;
    }
    return (
      dedented
        .map((line) => line.trim())
        .filter(Boolean)
        .join(' ')
        .trim() || undefined
    );
  }
  return (unquoteFrontmatterValue(inline) ?? inline.trim()) || undefined;
}
