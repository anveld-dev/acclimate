"""Native harness compatibility validation matching TypeScript `compatibility.ts`."""

from __future__ import annotations

from dataclasses import dataclass
import re

from .delivery import DeliveryError
from .skills import _BLOCK_SCALAR, _KEY_LINE, _unquote
from .types import BundleFile, BundlePayload, CompatibilityTarget

_SAFE_NAME = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_CURSOR_NAME = re.compile(r"^[a-z0-9-]{1,64}$")


@dataclass(frozen=True)
class CompatibilityIssue:
    code: str
    message: str
    path: str | None = None
    package: str | None = None


def _metadata_problem(text: str, name: str) -> str | None:
    """Explain why a SKILL.md frontmatter block is unusable, without quoting file text."""
    missing = "SKILL.md must start with a --- frontmatter block closed by ---"
    normalized = text.replace("\r\n", "\n")
    if not normalized.startswith("---\n"):
        return missing
    rest = normalized[4:].split("\n")
    try:
        end = rest.index("---")
    except ValueError:
        return missing
    entries: list[tuple[str, str, list[str]]] = []
    for index, line in enumerate(rest[:end]):
        if not line.strip() or line.startswith("#"):
            continue
        line_number = index + 2
        if line.startswith((" ", "\t")):
            if not entries:
                return f"SKILL.md frontmatter line {line_number} is indented but follows no key"
            entries[-1][2].append(line)
            continue
        match = _KEY_LINE.match(line)
        if not match:
            return (
                f"SKILL.md frontmatter line {line_number} is not a key, "
                "an indented continuation, a comment or blank"
            )
        entries.append((match.group(1), match.group(2), []))

    names = [entry for entry in entries if entry[0] == "name"]
    if len(names) != 1:
        return f"SKILL.md frontmatter needs exactly one name: {name} (found {len(names)} name keys)"
    declared_value = names[0][1].lstrip(" \t")
    unquoted_name = _unquote(declared_value)
    declared = unquoted_name if unquoted_name is not None else declared_value.rstrip(" \t")
    if declared != name:
        if _SAFE_NAME.match(declared):
            return f'SKILL.md frontmatter needs exactly one name: {name} (found "{declared}")'
        return f"SKILL.md frontmatter needs exactly one name: {name}"

    descriptions = [entry for entry in entries if entry[0] == "description"]
    if len(descriptions) != 1:
        return f"SKILL.md frontmatter needs exactly one non-empty description (found {len(descriptions)})"
    inline = descriptions[0][1].lstrip(" \t")
    if _BLOCK_SCALAR.match(inline):
        if not any(line.strip() for line in descriptions[0][2]):
            return (
                "SKILL.md frontmatter needs exactly one non-empty description; "
                "the block scalar has no indented text"
            )
        return None
    unquoted_desc = _unquote(inline)
    value = unquoted_desc if unquoted_desc is not None else inline
    # Match JavaScript UTF-16 code-unit length so single-codepoint emojis (length 2 in UTF-16) pass.
    if not value or value[0].isspace() or len(value.encode("utf-16-le")) // 2 < 2:
        return "SKILL.md frontmatter needs exactly one non-empty description of at least 2 characters"
    return None


def compatibility_issues(
    payload: BundlePayload,
    target: CompatibilityTarget,
) -> list[CompatibilityIssue]:
    """Native preparation rules only. Generic payload validation remains independent."""
    if target == "generic":
        return []
    if target not in ("codex", "claude", "pi", "cursor"):
        return [
            CompatibilityIssue(
                code="unknown_target",
                message="Unknown compatibility target; use generic, codex, claude, pi or cursor",
            )
        ]
    issues: list[CompatibilityIssue] = []

    def add(
        code: str,
        message: str,
        path: str | None = None,
        package: str | None = None,
    ) -> None:
        issues.append(CompatibilityIssue(code=code, message=message, path=path, package=package))

    instructions = [file for file in payload["files"] if file["kind"] == "instruction"]
    if len(instructions) > 1:
        paths = ", ".join(file["path"] for file in instructions)
        add(
            "instruction_count",
            f"Native mapping supports at most one instruction file; found {len(instructions)}: {paths}",
        )

    names: dict[str, str] = {}
    skills: list[BundleFile] = [file for file in payload["files"] if file["kind"] == "skill"]
    for file in skills:
        parts = file["path"].split("/")
        root = parts[0] if len(parts) > 0 else ""
        name = parts[1] if len(parts) > 1 else ""
        child = parts[2] if len(parts) > 2 else ""
        if root != "skills" or not name or not _SAFE_NAME.match(name) or not child:
            add(
                "skill_path",
                "Skill files must be under skills/<name>/<file>, where <name> uses letters, digits, _ or - (max 64)",
                file["path"],
            )
            continue
        if target == "cursor" and not _CURSOR_NAME.match(name):
            add(
                "skill_name",
                f'Cursor skill names require lowercase letters, digits or - (max 64); rename "{name}"',
                file["path"],
                name,
            )
        folded = name.lower()
        existing = names.get(folded)
        if existing and existing != name:
            add(
                "skill_case_collision",
                f'Skill names differ only by case: "{name}" and "{existing}"; use one spelling',
                file["path"],
                name,
            )
        else:
            names[folded] = name

    for folded, name in names.items():
        manifest = next(
            (file for file in skills if file["path"].lower() == f"skills/{folded}/skill.md"),
            None,
        )
        manifest_path = f"skills/{name}/SKILL.md"
        if manifest is None or manifest["path"] != manifest_path:
            suffix = f" (found {manifest['path']})" if manifest is not None else ""
            add(
                "skill_manifest",
                f"Skill package requires an exact SKILL.md manifest at {manifest_path}{suffix}",
                manifest_path,
                name,
            )
            continue
        problem = _metadata_problem(manifest["text"], name)
        if problem:
            add("skill_metadata", problem, manifest["path"], name)

    return issues


def assert_compatible(payload: BundlePayload, target: CompatibilityTarget) -> None:
    """Raise ``DeliveryError('invalid_payload', ..., issues=...)`` if ``payload`` has issues for ``target``."""
    issues = compatibility_issues(payload, target)
    if issues:
        message = "; ".join(
            f"{issue.path if issue.path is not None else target}: [{issue.code}] {issue.message}"
            for issue in issues
        )
        raise DeliveryError("invalid_payload", message, issues=issues)


__all__ = ["CompatibilityIssue", "assert_compatible", "compatibility_issues"]
