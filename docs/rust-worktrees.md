# Rust worktree builds

The root Cargo workspace contains the service, the executor and two libraries they share, `executor/protocol` and `executor/provider-address`. The service requires Rust 1.89 and CI selects stable. The repository has no toolchain pin and no Cargo config. `Cargo.toml` reduces debug information in the dev and release profiles, and `.vscode/settings.json` points rust-analyzer at the wrapper; [Build and storage policy](#build-and-storage-policy) describes both. Before this setup neither existed, the machine default was Rust 1.89.0, and Cargo used each checkout's `target/`: three sibling targets reported 3.0, 1.9 and 7.2 GiB with `du -sh`.

## Setup

The macOS/Linux wrapper needs Python 3.9+, Git and Cargo. On this Apple silicon machine the verified kache 2.4.0 release pair is installed under the clone's Git common directory. Fresh agents in linked worktrees find it there, including sessions without a login shell. For another Apple silicon clone, run this from its root with builds idle. On Linux or Intel macOS select the matching stable release archive.

```sh
(
  set -eu
  dest="$(git rev-parse --path-format=absolute --git-common-dir)/acclimate-rust/bin"
  stage="$(mktemp -d)"
  trap 'rm -rf "$stage"' EXIT
  cd "$stage"
  archive=kache-aarch64-apple-darwin.tar.gz
  url="https://github.com/kunobi-ninja/kache/releases/download/v2.4.0/$archive"
  curl -fsSLO "$url"
  curl -fsSLO "$url.sha256"
  shasum -a 256 -c "$archive.sha256"
  tar -xzf "$archive" kache kache-engine
  mkdir -p "$dest"
  install -m 755 kache kache-engine "$dest/"
)
scripts/cargo-agent cache stats
```

The wrapper also accepts kache on PATH and reports when it falls back to ordinary Cargo. An explicit `RUSTC_WRAPPER` takes precedence. We inspected `kache init --check`. Its plan included user Cargo config, shell PATH, Cargo/native compiler and rustdoc shims, a test runner, completions, and a login service. This setup uses the compiler wrapper and on-demand daemon scoped to the clone. Compiling kache from source requires a newer compiler than this repository's minimum. [Installation](https://ninja.kunobi.com/docs/kache/getting-started/installation)

## Build and storage policy

- One wrapped invocation runs at a time across the clone, with up to four Cargo jobs. The 10-logical-CPU, 32-GiB development Mac has room left for editors, databases and other agents. The lock covers tests and linking. CI's separate machines have independent locks.
- Fresh linked worktrees get a `target` link to a newly allocated, generated-only directory under `$(git rev-parse --git-common-dir)/acclimate-rust/targets`. Each gets private fingerprints, writable compiler state and binaries, including when a checkout path is reused. The primary checkout and existing ordinary target directories continue using local storage. Keep source, notes and data outside build targets.
- The wrapper selects the per-worktree target even when the shell sets `CARGO_TARGET_DIR`. It selects the clone's `cache/` store and supplies the absolute project config path to dependency compiles too. Only matching inputs, toolchain, target, features, profile and flags can hit. Kache tracks build-script inputs, including the service's migration directory declared by `build.rs`. [Worktree guide](https://ninja.kunobi.com/docs/kache/getting-started/worktrees)
- Development uses line tables. The test profile inherits dev. Backtraces retain filenames and lines, while full variable/type debug information costs more space. For a debugger session use `CARGO_PROFILE_DEV_DEBUG=2 scripts/cargo-agent build --locked -p acclimate-service`. Keep Cargo's default incremental policy for local edits. The measured workflow restored cross-worktree artifacts with that policy. Rust 1.89 predates kache's incremental-session import support. sccache normally bypasses incremental crates and has limitations for linked outputs. [Cargo profiles](https://doc.rust-lang.org/cargo/reference/profiles.html) · [sccache Rust support](https://github.com/mozilla/sccache/blob/main/docs/Rust.md)
- VS Code retains rust-analyzer's native diagnostics, macro expansion and build-script support. Its initial Cargo check uses the wrapper and the worktree target. Check-on-save is disabled. Run a package check for compiler diagnostics as needed. [rust-analyzer configuration](https://rust-analyzer.github.io/book/configuration.html)

## Disk and cleanup

Run `scripts/cargo-agent cache stats` for local hits, misses, registered blobs, target sharing and cache pressure. The 3-GiB budget and 1-GiB recovery floor apply to the local store. Linked or cloned output retained by a target can outlive a cache entry. For physical growth, sample free or used blocks before and after on a quiet volume. Adding separate target and cache sizes double-counts shared blocks. [Storage guide](https://ninja.kunobi.com/docs/kache/getting-started/storage)

Run `scripts/cargo-agent cleanup` to preview and `scripts/cargo-agent cleanup --apply` to reclaim managed targets unused by the wrapper for 14 days. Both take the build lock and fail fast during a wrapped build. Cleanup checks the ownership record under this clone, handles removed worktrees, and preserves live links. Existing ordinary targets and arbitrary external targets have no ownership record and are outside its deletion scope. Kache's automatic target recovery and orphan removal are disabled.

## Measurements

On the development Mac, two detached worktrees at `53e930a9` ran `scripts/cargo-agent test --locked -p acclimate-provider-address` with distinct empty targets. The original-profile baseline used the same command through ordinary Cargo with four jobs. Each run had a populated Cargo registry. The first wrapped build started with an empty kache store. The compiler, target and features were identical.

| Run | Elapsed | New local hits | New misses | Additional physical allocation |
| --- | ---: | ---: | ---: | ---: |
| Original full debug, cold target, no compiler cache | 41.90 s | — | — | 197.4 MiB |
| Line tables, cold target and cold kache | 37.82 s | 0 | 90 | 181.1 MiB |
| Line tables, second empty target, warm kache | 10.55 s | 84 | 0 | 3.2 MiB |

Allocation is the change in used blocks on a dedicated APFS sparse volume, including store, targets and filesystem metadata. The baseline was measured against the empty volume after removing its target. For the wrapped pair we sampled after checkout setup and after each build. Kache reported 117.2 MiB restored without byte copies on the warm run. Counts are deltas from cumulative stats and exclude Cargo Fresh work. These are single package runs under normal machine load.

Adding a test only to the second checkout produced two passing tests in 2.84 s from a minimal noninteractive environment. The first checkout's binary still listed one test and retained its SHA-256. A separate disposable panic resolved to the correct Rust source line in the backtrace under kache's normalized `/kache/workspace` prefix.

Two simultaneous wrapper processes in different worktrees ran their Cargo commands sequentially, each with four jobs. Cleanup refused while the lock was held. Aging only the second checkout's ownership record by 15 days selected that target in the preview. Applying the cleanup preserved its uncommitted source change and the first checkout's binary.

## Rollback

For one comparison run, use `KACHE_DISABLED=1 scripts/cargo-agent check --locked -p acclimate-service`. For full rollback, finish builds and run `scripts/cargo-agent cache daemon stop` before reverting the workflow changes. In each managed checkout inspect `readlink target`, then run `unlink target` only for links pointing into this clone's managed targets. Plain Cargo recreates a local target on its next build. When every managed link is retired, the clone's `acclimate-rust` directory contains only this workflow's tools, cache, lock and managed build outputs and can be removed while agents are idle.
