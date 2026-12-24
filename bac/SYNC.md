# Merge an upstream release

Use a dedicated sync branch and retain review evidence outside the repository. Tests must use disposable homes, data directories and loopback listeners, never live sessions or real provider turns. Commands below assume Bash, Node 24, the pinned pnpm and the Rust toolchain used by CI.

## Procedure

1. **Record the starting revisions and fetch the release tag.** Start from a clean worktree. Replace `vX.Y.Z` with the selected release; do not merge a moving upstream branch.

   ```sh
   test -z "$(git status --porcelain)"
   old_fork=$(git rev-parse HEAD)
   old_base=$(node -p "require('./bac/UPSTREAM_BASE.json').commit")
   sync_tag=vX.Y.Z
   sync_review=$(mktemp -d)
   git fetch upstream tag "$sync_tag"
   new_upstream=$(git rev-parse "${sync_tag}^{commit}")
   printf '%s\n' "$old_base" "$old_fork" "$new_upstream" > "$sync_review/revisions.txt"
   git merge --no-ff --no-commit "$new_upstream"
   ```

   Keep a real merge commit; never rebase or cherry-pick the upstream release. Read the inventory plans and open/backported floor entries before resolving conflicts.

2. **Resolve conflicts and review automatic merges.** Capture the unresolved paths and inspect both changes from the old base:

   ```sh
   git diff --name-only --diff-filter=U > "$sync_review/conflicts.txt"
   git diff "$old_base" "$old_fork" > "$sync_review/fork.patch"
   git diff "$old_base" "$new_upstream" > "$sync_review/upstream.patch"
   ```

   When both sides contain the same fix, upstream's text wins. Our features adapt to upstream, never the reverse. Preserve upstream IPC, session ownership and ordering; trace shared types and consumers beyond conflict markers. Keep only explicitly reviewed fork behavior. Do not reformat or fix unrelated code.

3. **Restore dependency floors after taking upstream's manifests and locks.** Start from upstream's dependency graph, then restore necessary fork constraints. Run the floor check immediately; use targeted package-manager updates for any regression, never textual lockfile edits or a general refresh.

   ```sh
   node bac/tools/check-security-floor.mjs
   # For each reviewed package or crate that fell below its floor:
   pnpm update PACKAGE --depth Infinity --lockfile-only
   pnpm --dir node-sidecar update PACKAGE --depth Infinity --lockfile-only
   # For Rust crates, follow "Raise a Rust dependency floor" below.
   pnpm install --frozen-lockfile
   pnpm --dir node-sidecar install --frozen-lockfile
   node bac/tools/check-security-floor.mjs
   python3 scripts/verify-vendored-glib.py
   ```

   `pnpm update` also rewrites the range of a direct dependency in `package.json`. Unless the range itself has to move, restore the manifest and run `pnpm install --lockfile-only`, which keeps the new resolution. Name a transitive package in a command of its own: named together with a direct dependency, it stays at its locked version.

   Substitute actual names/versions only where an update is needed. Both backport checks are required: the floor validates the exact version, local source and patch table, while the verifier validates source bytes. Never lower an advisory floor to represent a backport. Review every open entry and record its disposition.

   For Rust updates, follow [Raise a Rust dependency floor](#raise-a-rust-dependency-floor): compare the lock by parsed records, allow only the intended packages to differ, then require `--locked` resolution to pass.

4. **Commit the merge and audit what it carries.** Stage only reviewed resolutions and verify there are no unresolved paths, then create the merge commit. Run both audits again after any integration follow-up commits.

   ```sh
   git diff --check
   test -z "$(git diff --name-only --diff-filter=U)"
   git commit
   node bac/tools/merge-audit.mjs "$old_base" "$old_fork" "$new_upstream" HEAD > "$sync_review/merge-audit.md"
   node bac/tools/compare-locks.mjs "$old_fork" "$new_upstream" HEAD > "$sync_review/lock-comparison.md"
   ```

   Review all four merge-audit categories: lost fork additions, additions absorbed by upstream, lines written during the merge, and upstream lines removed without a matching old fork removal. The audit includes deleted, own, vendor and lock paths and checks upstream content before calling a line absorbed. Trimmed line sets ignore order and duplicate counts; they are a review checklist, not semantic proof. `--json` supports filtering large output without discarding evidence.

   The lock comparison shows old-fork, upstream and merged versions for lowered maximums, newly introduced lower parallel versions and disappeared packages. Existing older parallel versions are not new regressions. Every reported row needs review, including packages with no advisory floor.

5. **Update the base and inventory.** Write the release identity, preserving the base file's shape:

   ```sh
   node --input-type=module - "$sync_tag" "$new_upstream" <<'JS'
   import { writeFileSync } from 'node:fs';
   const [tag, commit] = process.argv.slice(2);
   writeFileSync('bac/UPSTREAM_BASE.json', JSON.stringify({
     repository: 'https://github.com/tony1223/better-agent-terminal', tag, commit,
   }) + '\n');
   JS
   node bac/tools/check-upstream-inventory.mjs --update
   node bac/tools/check-upstream-inventory.mjs
   git diff -- bac/UPSTREAM_BASE.json bac/upstream-inventory.json
   ```

   Remove stale entries only after reviewing why they disappeared; reconcile own-directory collisions explicitly. Review every changed digest, reason, plan and hook declaration. `--update` cannot add a human explanation or resolve an ownership conflict. Lock counts remain informational, with native consistency and floor checks replacing digest pins.

   Set `ref` of the `upstream-baseline` entry in `.github/workflows/pm-runtime-offline.yml` to the same commit; `bac-ci.yml` fails while it differs from `bac/UPSTREAM_BASE.json`. That entry's `skipped_rust_test` names one upstream test whose result on Linux depended on timing at v3.2.18 (`docs/design/pm-runtime-offline-verification.md`). Decide it again for the new base: read `DeadlineTcpStream::read` in the release's `src-tauri/src/remote_server.rs`, and remove the entry when that read no longer returns the socket's own timeout while a deadline is set. The job fails by itself when the named test no longer exists.

6. **Run validation with an isolated home.** Prepare dependencies first. Keep package-manager/toolchain caches available when changing HOME; the example preserves standard cache locations without using the real home for application state.

   ```sh
   pnpm exec tsc --noEmit --pretty false
   pnpm run compile
   pnpm run build:tauri-sidecar
   node bac/tools/check-upstream-inventory.mjs
   node bac/tools/check-security-floor.mjs
   python3 scripts/verify-vendored-glib.py
   test_home=$(mktemp -d)
   mkdir -p "$test_home/tmp"
   COREPACK_HOME="${COREPACK_HOME:-${XDG_CACHE_HOME:-$HOME/.cache}/node/corepack}" \
   CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}" \
   HOME="$test_home" USERPROFILE="$test_home" TMPDIR="$test_home/tmp" \
   XDG_CONFIG_HOME="$test_home/.config" XDG_DATA_HOME="$test_home/.local/share" bash <<'SH'
   set -e
   node --test bac/tools/tests/*.test.mjs
   node --test bac/tests/sidecar/*.test.mjs
   node bac/tools/run-upstream-tests.mjs
   pnpm exec tsx tests/projects-sidebar.test.ts
   pnpm run test:fast-mode
   pnpm run test:session-reload
   cargo check --manifest-path src-tauri/Cargo.toml --workspace --locked
   pnpm run check:tauri-rust --locked --no-default-features --features headless
   pnpm run test:tauri-rust --locked --no-default-features --features headless --no-fail-fast -- --test-threads=1
   glib_test_dir=$(mktemp -d)
   cp -R src-tauri/vendor/glib-0.18.5/. "$glib_test_dir/"
   cargo test --manifest-path "$glib_test_dir/Cargo.toml" --release --lib variant_iter::tests
   SH
   validation_status=$?
   rm -rf "$test_home"
   test "$validation_status" -eq 0
   ```

   The test runner derives every `test:*` invocation in `verify:tauri-pre-ci`, always includes `test:sidecar`, and then runs each `tests/*.test.ts` and `tests/*.test.mjs` file that no package script names, with `tsx` or `node` as the scripts do. It continues after failures and reports each exit code. `--list` previews the selection. `--wrapper EXECUTABLE` invokes that executable with each script name as its sole argument instead of `pnpm run NAME`, and with `--` followed by the command for a test file; use it for an environment-isolating test launcher.

   Compare the merged tree's wire behavior with the new release. Step 5 has made `bac/UPSTREAM_BASE.json` name it, so the comparison builds that release's `bat-server` and ours from the committed merge and runs the same client script against both (it rejects uncommitted changes to runtime sources; `bac/tests/differential/README.md` describes scratch space and options):

   ```sh
   node bac/tests/differential/self-test.mjs
   node bac/tests/differential/run.mjs --same-binary --repeat 3 \
     --scratch "$HOME/.cache/bac-differential" --report "$sync_review/wire-stability"
   node bac/tests/differential/run.mjs \
     --scratch "$HOME/.cache/bac-differential" --report "$sync_review/wire-comparison"
   ```

   A difference the release introduces between upstream's behavior and ours is a regression in the merge, not a new allowance: `allowed-differences.json` records existing debt only. An allowance that upstream's change made unnecessary fails the run as stale; remove it in the sync PR. Scenarios cover the channels of the recorded base, so read the release's changes to `bat-remote/v2` and add scenarios for new channels, events or errors before trusting a clean result.

   Run regression filters for behavior affected by the merge and the supported-platform packaging checks. Desktop and headless feature sets are separate gates. Namespace-dependent tests require a capable host; do not weaken their guards. Record failures and skips explicitly. `bac-ci.yml` covers inventory/floors, renderer, upstream script tests and Linux desktop checks; `bac-differential.yml` runs the wire comparison; `pm-runtime-offline.yml` covers headless checks/tests, and `dependency-checks.yml` covers optimized GLib tests. Desktop CI has a provisional 30-minute timeout until hosted timing is measured.

7. **Review code scanning and prepare the PR.** Compare a flagged file with the new upstream tree:

   ```sh
   git diff --exit-code "$new_upstream" -- PATH_TO_FLAGGED_FILE
   git show -s --format='%H %P' HEAD
   git diff --stat "$new_upstream" HEAD
   ```

   The same alert number already open on main, paired with a file byte-identical to the new base, can identify a moved pre-existing alert. Compare the statement and previous/current locations too; changed line numbers alone prove neither novelty nor safety. A genuinely new alert in our own or modified code blocks merging. Existing alerts require an explicit owner disposition and are never dismissed automatically. Keep individual finding analysis in access-controlled review material until the owner authorizes disclosure.

   The PR description includes old fork/base/new upstream/final SHAs, merge-parent evidence, conflict decisions, automatic-merge review, audit dispositions, inventory totals and changed digests, manifest/floor decisions, validation commands with exit codes and skips, CI timing and remaining integration risks. Do not publish credentials, private deployment data or undisclosed finding details.

8. **Merge the sync PR with a merge commit, never squash or rebase.** Upstream commits must remain ancestors of main. After the PR is merged, refresh the tracking branch and verify ancestry:

   ```sh
   git fetch origin main
   git merge-base --is-ancestor "$sync_tag" origin/main
   ```

   Record exit 0 in the merge record. A clean content comparison cannot replace ancestry verification. Retain the review directory securely, then remove temporary copies when no longer needed.

## Dashboard window hooks

Keep the nine marked sites together when merging. Run `node --test bac/tools/tests/dashboard.test.mjs` and review new window enumerations, generated handlers and capability patterns for exposure of `bac-dashboard-*`.

| File | Markers and behaviour to keep |
| --- | --- |
| `src-tauri/src/lib.rs` | `dashboard-module` includes the policy for desktop and tests. `dashboard-lifecycle` registers state and the last-window listener only with a GUI. `dashboard-guard` wraps the entire generated handler, including `dashboard-command`. |
| `src-tauri/src/commands/app.rs` | `dashboard-active` and `dashboard-cycle` exclude Dashboard windows from active window selection and focus cycling. |
| `src-tauri/src/commands/notification.rs` | `dashboard-notifications` excludes these windows before local notification fan-out. |
| `renderer/src/components/Sidebar.tsx` | `dashboard-import` and `dashboard-entry` mount the local control beside Profiles and Settings, including in a remote profile. |

Run the headless Rust tests filtered to `bac_dashboard`, the renderer tests and the browser checks in English and Traditional Chinese. On desktop, verify the real file sign-in and last-window behaviour with an isolated installation. On Linux also run the ignored display test under a virtual display: `xvfb-run -a cargo test --locked --lib bac_dashboard::webview_tests::a_page_reaches_native_code_only_while_its_channel_exists -- --ignored --exact` in `src-tauri`. It fails if wry renames or adds a page message handler. Run `bac_dashboard::webview_tests::a_link_that_leaves_the_dashboard_goes_to_the_opener_and_opens_no_window` the same way; it fails if a link that leaves the Dashboard no longer reaches the new-window handler or opens a window. The Dashboard window opens links through `commands::shell::shell_open_external` without a hook; if upstream renames or changes that function, keep the Dashboard on the app's one opener. Its download notice reads the app's language through `settings_load_impl`, the same reader the Dock badge uses, and shows a native message through the dialog plugin; both are used without a hook. Keep this command out of remote dispatch and the Dashboard window out of the application window registry.

## Local host sharing hooks

Sharing with the Connector on this computer (see the README) keeps the two files in `<data-dir>/bac/` current through three marked sites. `src-tauri/src/bac/local_host.rs` holds everything else.

| File | Markers and behaviour to keep |
| --- | --- |
| `src-tauri/src/lib.rs` | `local-host-module` includes the module in every build, headless included. |
| `src-tauri/src/remote_server.rs` | `local-host-start` runs right after a successful start has stored the running server. It hands over the held lock so the module can release it before it reads `connection_info()`. `local-host-rotation` runs right after `rotate_token` has persisted the new token and passes that token. The server lock is still held there, so the module must not read the connection. |

Both hooks do nothing outside Unix or while no descriptor exists, log a failure through `commands::app::log_tauri` and never fail the start or the rotation. If upstream moves the start or the rotation, keep each hook after the point where the new facts are stored. If upstream changes `RemoteConnectionInfo`, its `AA:BB:…` fingerprint, `bound_host_for_interface` or the token format, review the module's conversions against the contract table in the README. Then run the Rust tests filtered to `bac_local_host`, `remote_server` and `bac_dashboard`. The `remote_server::profile_context_integration_tests::local_host_sharing` tests start a real server and connect with only the two files.

## Claude turn hooks

`bac:claude-turn` (see the README) names Claude turns through three marked sites. `node-sidecar/src/bac/claude-turns.mjs` holds the records and the answer.

| File | Markers and behaviour to keep |
| --- | --- |
| `node-sidecar/src/handlers/claude-send.mjs` | `claude-turn-import` imports the module. `claude-turn-handoff` runs right after `live.push` has taken the prompt, where the send produces `accepted: true`, and only while the live query is open. |
| `node-sidecar/src/lib/protocol.mjs` | `event-observers` tells every observer about each event in `sendEvent`, before it is written. The event is written unchanged. |

If upstream moves the handoff, keep the hook at the one point where a prompt reaches the SDK; if upstream adds another emit function, every `claude:turn-end` must still pass the observers. Then run `node --test bac/tests/sidecar/claude-turns.test.mjs` and the Rust tests filtered to `claude_turn`.

## Codex rollout history hooks

A resumed Codex thread offers its whole rollout through the session's `remote_history::History`, as upstream does, but reads the rollout one line at a time. Four marked sites in `src-tauri/src/codex_app_server.rs` connect it; `src-tauri/src/bac/codex_rollout_history.rs` holds the reader, the batching and the install, and `src-tauri/src/bac/codex_rollout_history_tests.rs` its tests.

| File | Markers and behaviour to keep |
| --- | --- |
| `src-tauri/src/codex_app_server.rs` | `codex-rollout-module` declares the module. `codex-history-continue` is the history converter in a form that carries its pairing and tool state between calls; `codex_history_items_from_content_at` calls it once with fresh state, so pages and the rollout reader share one converter. `codex-resume-history` in `resume_session_locked` replaces the one-page history build after `thread/resume`: it returns the newest page for the `claude:history` event and the reply, and installs the whole rollout; when reading the rollout fails, it installs that newest page instead, as the one-page build did. `codex-rollout-tests` includes the tests in the file's test module. |

If upstream changes the converter loop, merge the change into the continuing form and keep `codex_history_items_from_content_at` a call to it; never keep a second copy. If upstream moves the history build of a resume, keep the hook after the session is stored with its `thread_id`, and keep the newest-page event and reply bounded. The install checks, under the sessions lock, that the session still holds the same history index and thread it had when the read began; keep that check if upstream changes stop, reset or account-change handling. If upstream changes `remote_history::History` or `MSG_BUFFER_CAP`, review the batching. Then run the headless Rust tests filtered to `rollout`, `codex_history`, `ingestion_never` and `claude_history_event_of`, and once the ignored `resumed_rollout_measurements_500mb` with `--nocapture` and a disk-backed `TMPDIR`.

## Raise a Rust dependency floor

Choose the advisory's fixed version and the lowest companion versions its packaged manifests require, retaining the current minor lines unless a requirement forces a reviewed exception. Record the starting manifests and lock outside the repository, along with the intended package changes. Update `security-floor.json` with the advisory and enforced minimum after resolving the lock.

A targeted `cargo update --manifest-path src-tauri/Cargo.toml -p CRATE --precise VERSION` is a reasonable first attempt when the crate's dependants use exact or caret requirements. The parsed comparison decides whether to accept it, not the command: Cargo can unlock transitive dependencies and reattach other packages' edges to different already-locked versions when wide ranges admit several choices, without changing those packages' own versions. Caret requirements can also select newer companion minor releases. Cargo's update summary does not list every edge change.

If that attempt changes anything outside the intended records, discard only its generated lock changes using the recorded starting state. To constrain resolution together:

1. Temporarily replace the affected existing normal and build requirements with exact `=VERSION` requirements, preserving their other settings. Add each required companion as an exact, optional dependency without enabling it in the application's features.
2. Resolve once with an ordinary command, for example `cargo tree --manifest-path src-tauri/Cargo.toml --target x86_64-unknown-linux-gnu -e normal --depth 0`.
3. Restore the original manifest byte-for-byte, then run the same command again to remove the temporary root edges. Do not hand-edit the lock or retain temporary pins in a lock-only update.
4. Parse both locks and compare complete package records, including dependency lists, sources and checksums. Only the intended packages may differ; explain every intended change and reject unrelated edge changes, additions or removals. Require `cargo tree --manifest-path src-tauri/Cargo.toml --locked --target TARGET` to pass on every supported target, then run the floor, inventory, lock-consistency and relevant build/test checks. Review the lock record refreshed by `node bac/tools/check-upstream-inventory.mjs --update` before committing.

This procedure preserves the reviewed graph only when those checks agree; a small text diff or a successful resolver invocation is not sufficient evidence.

## Record of the v3.2.18 merge

The old base was `b7419892fbc9946799b64cca24c2ec8c7fa15c42`, old fork `8cfaca253098c3f5eb01514a325cb12a4ae107fa`, upstream `07e80f56275075195d05d58cf67a208934874557`, and reviewed merged tree `86c65909cafd214ebf23622a2a2057fa607fa9f0`. There were 18 conflict files and 13 automatically merged files needing semantic review.

The history-page, message-dedupe, resume-recovery and transcript-window production helpers became byte-identical to upstream; complementary regression tests were retained. Shared history helpers had content conflicts despite earlier descriptions of add/add conflicts. Upstream Fast policy, runtime/catalog, rate-limit resume, translated recovery, legacy payload/args handling, archive queue ordering and start/end envelopes were preserved. The PM constructor needed a new upstream field initialized, and an unused App retry backoff remained after automatic merging until follow-up review removed it.

Taking upstream locks initially lost lock-only npm and Rust version raises. Targeted updates restored Hono/adapter, fast-uri, proxy-addr, qs, body-parser, ip-address, quinn-proto, rustls, serde_with and webpki while keeping runtime packages at upstream versions. Three defmt crates disappeared with optional jiff edges; they were documented rather than blindly restored. Root direct Zod was removed after import/peer-resolution checks, while its override retained 4.6.7.

Upstream's unmodified openai-direct-cleanup test had failed on fork main, demonstrating the need to run the upstream script list on every PR. Bounded archive/Codex reads, native-input accounting and transport regressions required explicit retention decisions. These integration lessons explain the audit and validation steps above; they do not authorize unrelated changes during the next merge.

## Periodic release proposals

Run `node bac/tools/sync-release.mjs` to check the latest published stable release.
The private installation runs a trusted copy once a day with `--publish` using
the owner's GitHub CLI. It needs Git 2.43 or newer, Node 24 and an authenticated
GitHub CLI with push and PR access to the fork. It uses a disposable bare
repository, never executes code from a new release, and creates a draft PR
against the fork only. Repeating a check for an existing PR is a no-op.
A new release never replaces an installed binary.

The draft preserves both parents, fork workflows and maintenance tools. If a
merge conflicts, the draft retains the fork version of those files and the old
upstream pin. Compare the two parents with `git merge-tree --write-tree`, resolve
each change explicitly and review the new pin before refreshing the inventory.
Inspect upstream changes under `.github/` and `bac/` separately. Check CI, including
the wire comparison, and request review only after reconciliation. Merge manually.
