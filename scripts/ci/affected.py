"""Select PR jobs from the paths changed in the tested merge commit."""
import os
from pathlib import PurePosixPath
import subprocess


FULL = frozenset({"full", "unit", "bdd"})
DOC_FILES = {
    "README.md",
    "CHANGELOG.md",
    "CONTRIBUTING.md",
    "SECURITY.md",
    "CODE_OF_CONDUCT.md",
    "AGENTS.md",
    "CONTEXT.md",
    "docs/README.md",
    "docs/development.md",
    "docs/getting-started.md",
    "docs/releasing.md",
    "apps/console/README.md",
    "apps/docs/README.md",
    "deploy/README.md",
    "deploy/sign-in.md",
    "deploy/keycloak/README.md",
    "features/README.md",
}
DOC_SECTIONS = {"docs/architecture", "docs/design"}


def is_example_doc(path):
    return (
        len(path.parts) == 3
        and path.parts[0] == "examples"
        and path.parts[1] != "native-repository"
        and path.name == "README.md"
    )


def documentation(path):
    """Whether a path selects no job. The workflow checks Markdown links on every run."""
    if path.as_posix() in DOC_FILES or is_example_doc(path):
        return True
    return path.suffix == ".md" and any(path.is_relative_to(section) for section in DOC_SECTIONS)


def required_jobs(paths):
    if not paths:
        return FULL
    jobs = set()
    for path in map(PurePosixPath, paths):
        if documentation(path):
            continue
        if path.is_relative_to("apps/docs/content/docs/operate"):
            return FULL
        if path.parts[:3] == ("apps", "docs", "content") and path.suffix in {".mdx", ".json"}:
            # SDK reference pages are checked against TypeScript and Python.
            jobs.add("unit")
        elif (path.parent == PurePosixPath("features") and path.suffix == ".feature"
              or path.as_posix() == "scripts/bdd/inventory.json"):
            jobs.add("bdd")
        else:
            return FULL
    return jobs


def changed_paths(base):
    if not base:
        return []
    # Include both paths of moves so an old runtime path cannot disappear from scope.
    result = subprocess.run(
        ["git", "diff", "--no-renames", "--name-only", "-z", base, "HEAD", "--"],
        capture_output=True,
    )
    if result.returncode:
        print("Could not compare the PR base with the checked-out commit. Running all jobs.")
        return []
    return os.fsdecode(result.stdout).split("\0")[:-1]


if __name__ == "__main__":
    base = os.environ.get("PR_BASE_SHA") if os.environ["GITHUB_EVENT_NAME"] == "pull_request" else None
    paths = changed_paths(base)
    jobs = required_jobs(paths)
    print("Selected checks:", ", ".join(sorted(jobs | {"docs"})))
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        for name in sorted(FULL):
            print(f"{name}={str(name in jobs).lower()}", file=output)
