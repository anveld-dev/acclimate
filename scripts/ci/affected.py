"""Select PR jobs from the paths changed in the tested merge commit."""
import os
from pathlib import PurePosixPath
import subprocess


FULL = frozenset({"full", "unit", "bdd"})
DOCS_SITE_FILES = {
    "CONTEXT.md",
    "docs/development.md",
    "docs/getting-started.md",
    "docs/releasing.md",
    "apps/console/README.md",
    "deploy/README.md",
    "deploy/sign-in.md",
    "deploy/keycloak/README.md",
}
DOC_FILES = DOCS_SITE_FILES | {
    "docs/site/build-info.json",
    "docs/site/site-manifest.json",
    "features/README.md",
    "README.md",
    "CHANGELOG.md",
    "CONTRIBUTING.md",
    "SECURITY.md",
    "CODE_OF_CONDUCT.md",
    "AGENTS.md",
    "docs/README.md",
    "apps/docs/README.md",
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
    if path.as_posix() in DOC_FILES or is_example_doc(path) or path.is_relative_to("docs/site/source"):
        return True
    if path.is_relative_to("docs/site"):
        return path.suffix == ".html"
    if path.is_relative_to("docs/site-src"):
        return path.suffix in {".md", ".html", ".css", ".js", ".json"}
    return path.suffix == ".md" and any(path.is_relative_to(section) for section in DOC_SECTIONS)


def is_docs_site_input(path):
    if path.as_posix() in DOCS_SITE_FILES:
        return True
    if path.is_relative_to("docs/site") or path.is_relative_to("docs/site-src"):
        return True
    return path.suffix == ".md" and any(path.is_relative_to(section) for section in DOC_SECTIONS)


def requires_docs_site(paths):
    return any(is_docs_site_input(PurePosixPath(path)) for path in paths)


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
    docs_site = requires_docs_site(paths)
    print("Selected checks:", ", ".join(sorted(jobs | ({"docs_site"} if docs_site else set()) | {"docs"})))
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        for name in sorted(FULL):
            print(f"{name}={str(name in jobs).lower()}", file=output)
        print(f"docs_site={str(docs_site).lower()}", file=output)
