# BAC fork maintenance

## What this directory is

`bac/` contains the fork's upstream inventory, dependency security floors, maintenance tools and [release-sync procedure](SYNC.md). `UPSTREAM_BASE.json` identifies the upstream release against which differences are reviewed.

## Compatibility rules

**Wire:** preserve upstream `bat-remote/v2` channels, events, payloads, errors, limits and `serverVersion`. Extensions use only `bac:*` plus one additive `bac` capability; send extension events only to clients that opt in.

**Data:** keep upstream file formats unchanged. Store extension data under `<data-dir>/bac/` so a host can switch back to the same upstream version.

**Merges:** put features in our own modules, crates and i18n namespace. Keep changes in upstream files small and explained. Never reformat, rename, reorder, clean up or fix unrelated upstream code, hand-edit locks, or reshape existing IPC contracts.

## Workspace and host controls

- **Dashboard** beside **GitHub** shows only the selected workspace. Filter its sessions by activity, pending actions or worktrees, jump to a session, or open Git from the current branch and recent commits. This view reads BAT data and does not scan the fleet or start Central.
- Choose **Project work map** in that tab to open the signed-in Connector Dashboard for one bound project. Opening the tab alone stays local. The map needs a running local BAT server or a direct connected profile and a Connector launcher advertising `pm_work_map_v1`. For a disconnected or chained host, an older launcher, or a missing binding, use the workspace summary. The lower-left **Dashboard** opens the authorized fleet map even before a BAT host is configured in Central. Existing editing views stay in place.
- The native client checks the active window and connection. Its route contains a digest of the certificate pin, host profile ID and workspace ID. The digest grants no access. Connector checks the signed-in account and requires one explicit BAT workspace to repository binding and one matching authorized PM project and workspace. If that match is ambiguous or revoked, the scoped map shows no project. Opening a handoff preview leaves sessions and checkouts untouched.
- Recently visited session panels stay mounted within a workspace. Each terminal remembers its own **You**, **Message**, **Tool** and **Thinking** filters while that workspace is mounted. Up to eight idle panels are cached alongside active sessions, prompts and terminals.
- Open **Agent accounts** in the upper right to check Claude, Codex, Antigravity and Grok on the selected host. Choose **Sign in** to start the provider flow. For Antigravity, open the Google page and return its code to this dialog. For Grok, enter the displayed device code on the provider page. Cancelling stops the pending login. Upgrade both ends for remote ACP sign-in and mode changes.
- Use the same-device import on first launch or in Profiles. If there are no remote profiles, it creates inactive aliases for pairings from the original BAT. For existing profiles it fills missing tokens only for unambiguous matches by TLS fingerprint and remote profile. Existing credentials and the original BAT store are preserved. For an unmatched profile, select it and enter its token or matching WSS connection URL in the masked pairing dialog. The saved destination and fingerprint are retained.

- 左下角 **Dashboard** 直接開啟全機隊總覽，旁邊的齒輪可管理中央服務。**GitHub** 右側的 **Dashboard** 只讀取目前工作區的工作階段、待處理項目、工作樹與 Git 資訊，點選項目可直接切回對應畫面。
- 在這個分頁按 **專案工作地圖**，即可在已登入的 Connector Dashboard 查看單一綁定專案。此功能需要運作中的本機 BAT 伺服器或已連線的直連設定檔，並使用支援 `pm_work_map_v1` 的 Connector。離線、經由另一台主機轉接、使用舊版啟動程式或未綁定時，仍可查看工作區摘要。即使 Central 尚未設定 BAT 主機，左下角 **Dashboard** 仍可開啟已授權的全機隊地圖。若已在編輯其他頁面，會保留目前畫面。
- 桌面程式核對視窗與連線，僅在路由帶入憑證指紋、主機設定檔 ID 與工作區 ID 組合後的雜湊值。Connector 會重新核對登入者權限、工作區明確綁定的儲存庫，以及唯一對應的 PM 專案與工作區。對應不明或撤權時不顯示專案。查看接續預覽不會更動工作階段或工作樹。
- 同一工作區會保留最近使用的工作階段。每個終端機各自記住 You、Message、Tool、Thinking 的顯示設定。最多快取八個閒置面板，執行中與等待回覆的工作階段另外保留。
- 右上角的帳號區會查詢目標主機上的 Claude、Codex、Antigravity 與 Grok。點選登入，再依畫面指示完成授權。Antigravity 使用 Google 授權碼，Grok 使用裝置碼。遠端 ACP 登入及權限切換需要桌面和主機兩端一起升級。
- 首次啟動或在設定檔面板可一鍵補齊原版 BAT 同機配對資料。未設定任何遠端主機時會一併加入設定檔，並維持離線。已有遠端主機時只填入 TLS 指紋和遠端設定檔能唯一對應的缺漏項目，保留原版資料和既有憑證。仍缺憑證時，點選該主機即可在遮蔽輸入框貼上 token 或指紋相符的 WSS 連線網址。

## Dashboard window

Open **Dashboard** on the lower left for the fleet. One click opens or focuses the window. While it opens, further clicks are disabled. Use the gear beside it for service controls and **Choose…** to select a trusted Connector program. Prefer `batc` from the Connector package or installer. The installer keeps `~/.local/bin/batc` pointing to the current version, so the saved path survives updates. The app passes the `managed-runtime` subcommand itself. It can also run `batc-managed-runtime` directly from the data directory where Connector Desktop unpacks it. That path can change when Connector Desktop updates. On Windows both names require `.exe` and ignore ASCII case.

Choosing runs the program to check its protocol and support for the embedded Dashboard. The app saves only the chosen program path in `<application data>/bac/dashboard.json`. Use **Check again** to inspect the current choice and any stop record without starting a service. No stop record alone can prove that the central is running.

On POSIX systems `<application data>/bac/` is the app's own folder and only the account can write to it. Every writer creates it with mode 0700. When it was created writable by the group or others, for example by an earlier build under a umask of 002, the app makes it private (mode 0700) the next time it reads or writes the Dashboard choice or the files shared with the Connector, then uses it. A link, a file or another account's directory in its place is refused and left as it is. The rule lives in `bac_host_contracts::folder`. The host identity in the same folder keeps its own stricter rule: it refuses such a folder until one of these steps has made it private.

The controls always apply to this computer, including in a window connected to another host. Connector chooses its standard per-user data directory through `describe` and shares that installation with Connector Desktop. **Open Dashboard** can create or start it. Use **Start** to lift an explicit stop. The launcher decides whether an installation can be started or upgraded. Confirming **Stop central** asks once on behalf of all programs using the service. Active work can prevent the stop. The app never forces the service to quit.

The central serves the Dashboard in a private app window. Reopening focuses it. Closing it or the last regular window leaves the central alone. The app uses the one-use sign-in file, never reads the installation's credentials, never passes a bearer to the page, a URL, a command line or a log, and denies the Dashboard access to application commands.

The runtime is installed separately. After sign-in the window allows layout links with query strings at the central's own Dashboard address. It refuses navigation to another path, port or site. Dashboards on other computers are outside these controls. File sign-in on WebView2 and WKWebView has been reviewed in source only.

A link that the Dashboard opens in a new window, such as a pull request, never gets a window of the app. After sign-in, the app hands its address to the system's default browser in the same way it opens other links when the address is an `https` or `http` page with a host, without a user name or password, up to 2,048 characters long and not at the central's own origin. Everything else is refused as before: links before sign-in has finished, the central's own pages, `file:`, `javascript:`, `data:`, `blob:` and other schemes, and malformed or longer addresses. A plain link that asks the window itself to go to another site, such as the Setup guide or the agents documents in About, gets the same treatment: after sign-in, an address that passes the same rule is refused in the window, which stays at the Dashboard, and handed once to the system's default browser. The central's own Dashboard pages stay normal navigation in the window, and every other refused navigation stays silent. The rule is the same on every platform; it has been run on Linux only.

Downloads that the signed-in Dashboard starts, such as a report, an artifact revision or a diagnostics export, end up in the Downloads folder that the platform reports for the person, or in `Downloads` in the home directory when the platform reports none; a missing folder is created. Only an object URL that the Dashboard page created or an `http` address of the central's own origin is accepted, and only after sign-in; every other download is refused as before. WebKitGTK asks to open the object URL in the window before it starts the download, so after sign-in the window also accepts a navigation to an object URL of the central's own origin. The suggested name loses any directory part, separators, characters that Windows does not allow, control characters and leading dots, gets a leading underscore when it would name a Windows device (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, in any letter case and with any extension), is cut at a character boundary to 200 bytes of UTF-8 with its extension kept, and is never empty (`download`). The webview writes each download into a new directory of its own that the app creates below its data directory (`bac/dashboard-downloads/`, readable only by the person on Unix); nothing is written into the Downloads folder while the download runs. When it has finished, the file gets a name in the Downloads folder that nothing has taken: the first free one of `name.ext`, `name (1).ext`, `name (2).ext`, …, made as a second link to the file or, where the filesystem cannot link it there, as a new file filled with a copy. An existing file is never replaced or removed, even one that appears while the download runs. The staging directory is removed afterwards in every outcome, and when the window closes with downloads still running; a crash of the app can leave a staging directory behind in the app's data directory. Nothing is opened or run afterwards. A native message beside the Dashboard window says where the file was saved, that the download failed, or that no Downloads folder could be found; a failed download never creates anything in the Downloads folder. The message follows the app's language in English or Traditional Chinese and uses English for the other languages. Linux reports a Downloads folder only when `user-dirs.dirs` has an `XDG_DOWNLOAD_DIR` entry, which minimal installations lack; there the download goes to `Downloads` in the home directory. Only when no home directory is known either is nothing saved, and the message says that no Downloads folder could be found. These rules are platform-neutral; they have been run on Linux only.

On Linux the Dashboard window has no native message channel: its page cannot send anything to the app. On Windows and macOS the channel is still there, and refusing application commands from the window is the only layer that keeps the page away from them.

## Sharing with the Connector on this computer

The Connector on the same computer can work with this application's workspaces and sessions without a pasted Connection URL. The **Dashboard** dialog shows whether they are shared and offers **Share with this computer's Connector…**. On Windows it says instead that this sharing is not available there yet and offers no button (see the limits below). Nothing is written until the person confirms. The confirmation says exactly what allowing does: once sharing is in effect, the application's server starts each time the application starts, and the Connector on this computer can read the server's connection token from a file that only this account can read; then choose **This computer** in the Dashboard's setup. The texts exist in English and Traditional Chinese, and in the app's other languages.

After the confirmation, a stopped server is started through the same call that Settings uses, with the saved port and interface and the same defaults (9876, localhost). A running server is never restarted, and the chosen port and interface never change. Then the app writes two files in `<application data>/bac/`. Only when the app answers that they are shared does the dialog turn on the existing **start the server with the application** setting; every other answer leaves the setting as it was. Two cases end before anything is changed, with a notice in the dialog and the sharing shown as it is. A stopped server whose saved interface is Tailscale is not started, because the page cannot know whether it would listen on the tailnet; the notice asks for localhost or All interfaces in Settings → Remote. A start that fails, for example because another program uses the port, asks no file to be written; the notice says that the server could not be started and to start it in Settings → Remote, without the error text. In a window connected to another host the dialog still applies to this computer.

What is shared is the server's address on this computer, its certificate pin and its current connection token: the same facts as a Connection URL. Nothing else is shared. The server's own token and certificate files, the wire protocol, the profiles list and the settings stay as they are.

The file contract is the Connector's, from its design document `docs/design/local-host.md`, section *Application sharing contract*:

**`local-host.json`**: UTF-8 JSON, one object, at most 4096 bytes, with exactly these keys:

| Key | Value |
| --- | --- |
| `schema` | the integer `1` |
| `url` | `wss://127.0.0.1:<port>`, exactly this form: decimal port 1–65535 without leading zeros, nothing after it (no slash, path, query or user information) |
| `fingerprint` | exactly 64 characters `0-9A-F`: the SHA-256 of the server certificate (DER), upper case, no separators |

**`local-host.token`**: the server's current connection token: 8–4096 printable ASCII characters without whitespace (`!`…`~`), optionally followed by one line feed, and nothing else.

Both are regular files owned by the person. On POSIX systems they have mode 0600, the app creates a missing `bac/` directory with mode 0700, and the files are never links. The app replaces each file atomically: it writes a new file in the same directory and then renames it. When `bac/` or either name is a link, a directory where a file belongs, or `bac/` is not a directory or belongs to another account, the app writes nothing and the dialog reports a failure. The token file is written first, then the descriptor. The pin is the server's own fingerprint without its colons.

The descriptor exists exactly while the person allows the sharing. The app keeps the files current at two moments, and only when the descriptor exists. After a start, it rewrites the token file and then the descriptor. After a token rotation in Settings, it rewrites the token file, and the Connector stays connected with no setup step. A failure to write is logged and never fails the start or the rotation.

The dialog reports one of six states: not shared; shared; shared but the server is stopped; the server does not listen on this computer's loopback address; failed (the files could not be written or no longer match the server); not available on this system (every system that is not a Unix one, Windows included).

To stop, choose **Stop sharing** in the dialog. It asks for no confirmation and removes the descriptor first, then the token file. Stopping twice is harmless. The server keeps running, and the dialog says that it can be stopped in Settings → Remote. No setting changes. The Connector's setup then names the host and says that the application no longer shares its connection.

Limits:

- **Loopback only.** The files are written only when the server listens on `127.0.0.1` (interface localhost) or on `0.0.0.0` (all interfaces), and the address in the descriptor is always `wss://127.0.0.1:<port>`. A server bound only to a Tailscale address is not shared; the dialog asks for localhost or All interfaces in Settings → Remote. Use the Connection URL for other cases.
- **No headless confirmation.** The headless server has no confirmation screen and never creates the files. When the descriptor already exists in its data directory, its start and its rotation keep the files current there as well.
- **Not on Windows yet.** The files must be readable by the person alone, and the app makes them so only with Unix modes. On Windows they would inherit the access list of the data directory, which the Connector's reader refuses (it accepts only the person and SYSTEM) and which can let other accounts read the token. So outside Unix the dialog says that sharing with the Connector on this computer is not available on Windows yet and offers no button, the app writes neither file, and the server's start and token rotation refresh nothing. The native removal still deletes both files where they exist, but the dialog offers no button for it there. Use the Connection URL on Windows. macOS has not been run.
- **An address change needs a new host in the Connector.** A start on another port rewrites the descriptor, but the Connector keeps the address and pin it set up, so a changed port needs a new host there.

## Checks

Run from the repository root with Node 24, the pinned pnpm, Rust and installed dependencies:

```sh
node bac/tools/check-upstream-inventory.mjs
node bac/tools/check-security-floor.mjs
python3 scripts/verify-vendored-glib.py
node --test bac/tools/tests/*.test.mjs
node --test bac/tests/sidecar/*.test.mjs
pnpm exec tsc --noEmit --pretty false -p bac/tests/renderer
pnpm exec tsx --test bac/tests/renderer/*.test.ts
```

The inventory rejects unlisted differences, stale entries, changed diff digests, hook-marker inconsistencies and own-path collisions. It checks staged and unstaged content. `--update` refreshes counts and digests only for existing entries; review every resulting change.

The tests in `bac/tests/sidecar/` run the sidecar's runtime for the agents that work through their own programs against a scripted agent, and Claude's sending against a stand-in for Claude's SDK. They start no installed agent and need no account.

### Interactive agent safety

New profiles use ordinary permission prompts. Codex starts in `workspace-write` with `on-request`. A remembered mode still applies, including an explicit bypass. Check existing profiles before handing over work.

In Antigravity and Grok terminals, choose **BAT permissions** and **Apply**. **Ask** shows every ACP permission request. **Auto-accept edits** allows reads, searches and edits. **Refuse requests** declines requests that offer a one-time refusal. **All permissions allowed** automatically approves one-time requests, including commands. Use it only in trusted projects. Applying a mode while requests are waiting also acts on eligible pending requests. BAT leaves permanent choices to you. An agent's own mode and any rules it has already saved remain separate.

Under **Settings → Agent**, save a default for each agent. It applies on this device to new terminals and worktrees in the selected profile. Remote defaults are bound to the selected connection and host profile. Existing terminals retain their own choices. Changes require confirmation from the session host before the terminal saves them.

On Linux with a systemd user manager, its D-Bus socket, cgroup v2 and the systemd command-line tools, each interactive Codex session uses its own transient scope. Abort and close wait for that scope to empty. Aborting a turn keeps its conversation available to resume. This guarantee covers processes in that scope. It cannot undo writes made before cancellation or stop work delegated outside the scope. Other environments retain the host's normal interrupt behavior. Check the target files before retrying. These controls do not change PM ownership or recovery.

A hard Claude abort emits one terminal for the running send. A denied ACP tool request followed by an empty end of turn is reported as `interrupted`. When the agent replies, check individual tool outcomes before treating the requested changes as complete.

新設定預設要求正常授權。Codex 預設使用 `workspace-write` 與 `on-request`，既有設定仍會保留。使用舊設定前，請檢查是否曾選擇略過授權。

在 Antigravity 或 Grok 終端機的「BAT 權限」中選擇模式，再按「套用」。「逐次詢問」會顯示每個 ACP 權限請求。「自動允許編輯」允許讀取、搜尋與編輯。「拒絕請求」會在有單次拒絕選項時自動拒絕。「全部自動允許」會核准所有單次權限請求，包含執行指令，請只在信任的專案使用。切換時也會處理符合條件的待處理請求。永久授權仍需手動確認。代理程式自己的模式和已儲存的規則維持原狀。

「設定」的代理程式頁面可分別儲存各代理程式的預設值。設定只套用至這部裝置上目前設定檔的新終端機與工作樹。遠端設定會綁定連線和主機設定檔。既有終端機保留各自的選擇，權限變更要等主機確認才會儲存。

Linux 若具備 systemd 使用者服務、D-Bus、cgroup v2 與 systemd 指令，每個互動式 Codex 工作會使用獨立的程序群組。中止或關閉時會等待群組清空。中止後仍能續接對話。中止前的寫入及群組外的工作無法撤銷。其他環境沿用主機的中止行為，重試前請確認檔案。PM 的所有權與復原規則維持原樣。

Claude 強制中止執行中的請求時只送出一次結束事件。ACP 工具請求遭拒且沒有文字回覆時，狀態為 `interrupted`。若模型仍有回覆，請檢查各項工具的結果。

For Antigravity and Grok, `features.agentTurnIds` in `bac:hello` tells clients that each prompt handed to the program has a unique `payload.turnId` (`batp-` followed by 32 lowercase hexadecimal characters) only in its `claude:turn-end` event. This includes interruptions, aborts and errors after handoff. A terminal without a sent prompt has no identifier. Reading the retained event again returns the same identifier.

For Claude sessions, `features.claudeTurnIds` in `bac:hello` tells clients that `bac:claude-turn` with `{sessionId, clientMessageId}` names the turn a prompt became once the sidecar handed it to Claude's SDK: `unknown`, `open` with its `turnId` (the same shape), or `ended` with the `reason` and `sdkSessionId` of that turn's first `claude:turn-end`. Claude's own events, replies, metadata and history stay as upstream sends them. The answers come from the sidecar's memory: a record stays 15 minutes after its turn ended (the host's replay keeps the terminal for 10), 24 hours while open, at most 256 per session and 8,192 in all. The contract describes the rules.

The tests in `bac/tests/renderer/` run the page's side of those agents against a stand-in for the app: what the page knows of the agents a host offers, how a terminal gets its session, the timeline, the settings form and the texts in the app's four languages. They start no app and no agent.

`bac/tests/browser/agent-screens.mjs` runs the screens of those agents from end to end: the built page in a browser, the sidecar's runtime behind it and the scripted agent in place of the real programs. It follows a terminal from the menu to its session, a turn with a tool call and a question, the stop, the restart, the earlier conversations, the settings, the close and what a window of a remote host shows, in any of the app's languages. The app does not depend on a browser driver, so this check is run by hand and is not part of CI. It needs the built page and a Playwright package with its Chromium from elsewhere:

```sh
pnpm run compile
BAC_PLAYWRIGHT=/path/to/node_modules/playwright node bac/tests/browser/agent-screens.mjs zh-TW
```

The four basic rejection cases are an edit to an uninventoried upstream file, an inventoried file restored to upstream, an unacknowledged edit to an inventoried file, and a resolved dependency below its enforced floor. Tests cover each case; none can be accepted by silently adding an inventory reason.

The wire comparison in `bac/tests/differential/` is the check for the first compatibility rule: it runs one client script against the recorded upstream release's `bat-server` and ours, and fails on any difference that `allowed-differences.json` does not explain and on any allowance that is no longer needed. Its README describes the run; it builds both servers, so it is slower than the checks above.

Lock digests are not pinned. The inventory validates manifests with offline, frozen pnpm checks on scratch copies and `cargo metadata --locked --offline`; missing caches must be populated through the normal locked install/build. The floor reader checks every resolved version, rejects unsupported package-record formats, and enforces exact local backport provenance. The separate GLib verifier checks the patched source bytes. Open floor entries are reported explicitly.

## Desktop updates

This build does not update itself. The upstream release channel would replace it with the official Better Agent Terminal application and remove this build's additions.

`src-tauri/src/bac/updates.rs` defines the policy. The marked hooks in `update_check`, `update_check_native` and `update_install` consult it before any update work. Remote requests use the same commands. The `update-plugin` hook in `src-tauri/src/lib.rs` also checks the policy before registering the updater plugin.

BAT Suite uses its own identifier `com.tedh.bat-suite` and private Linux packages.
The installer switches between verified local versions. It preserves the original
application, existing Dashboard choices and the separate suite profile. Only install
an archive from your own build after checking its external checksum. Extract it and
run `python3 -I suite-install.py` to install or update. Use
`python3 -I suite-install.py --rollback` to restore the previous package and restart
the app. The private bundle includes the frozen Connector runtime. Source builds
still use **Choose…**. A signed in-app updater is unavailable. [Upstream sync](SYNC.md)
opens a reviewable pull request and never installs upstream binaries.

BAT Suite 使用獨立的應用程式識別碼與私人 Linux 安裝包，保留原版程式、個別設定與已選用的
Dashboard 執行檔。核對自己的建置檔摘要後，解壓縮並執行 `python3 -I suite-install.py`。
更新後如需回復，執行 `python3 -I suite-install.py --rollback` 並重開程式。私人套件內含
Connector。原始碼建置仍可自行選擇執行檔。上游新版會建立待審查的 PR，應用程式內簽章更新尚未開放。

The standalone installers in this repository still point to upstream. The running application does not use them.

## Add a hook

Put the implementation and tests in our own files first. Leave only the necessary call or registration in the upstream lifecycle, with a comment `bac-hook: <id>`. Use a unique ID matching `[a-z0-9][a-z0-9-]*`, declare it in that file's optional `hooks` list, and add its feature, kind, reason, plan and planReason to `upstream-inventory.json`.

Every marker must be declared, every declared ID must appear once, and IDs cannot be reused across files. Existing unmarked entries have no `hooks` list; the summary distinguishes marked and unmarked hook entries. Run `--update` and inspect the patch before committing. Larger existing changes remain `legacy-patch`; an inventory entry is not a compatibility certification.

## Add an own file

Add a file path and feature to the inventory's `own` list, or use an existing directory entry that covers it. Directory entries end in `/`, cover all files below them and collide if upstream adds any path beneath them. `bac/` is explicitly owned this way.

Use a directory entry only when the whole directory is ours. Do not nest ownership entries or list a file beneath an owned directory: each path has one owner. Empty directory entries are invalid. If upstream adopts an owned path, reconcile the implementations and ownership before accepting the new base.

## Private desktop migration

An all-in-one build can pin the packaged managed Central by setting
`BAT_SUITE_RUNTIME_SHA256` at build time. If no program is selected, the app checks
the file named `batc-managed-runtime` (`.exe` on Windows) under its native resource
directory. A saved program takes priority. Invalid saved state or an unexpected
packaged file stops the launch. Builds without a pin retain the program picker.

Before moving from standalone Dashboard, finish active jobs, back up its managed
data directory with the service stopped and keep the previous app available.
Launch Suite alongside the original terminal. Open Dashboard and confirm the
server identity, projects, history and one read-only session before closing the
old client. Do not re-enroll a second Central against the same database or copy
tokens between profiles. Reopening the standalone app is supported only when its
runtime can read the same journal. Never downgrade a newer managed installation.

On Linux, after the first successful start, the optional
[`bat-suite-central.service`](tools/bat-suite-central.service) is a systemd user unit.
It expects the per-user Suite install path and default managed data location.
Install it in `~/.config/systemd/user/` and run
`systemctl --user daemon-reload && systemctl --user enable --now bat-suite-central.service`
when no competing unit owns that name. An enabled user manager starts at login
unless lingering is enabled. An explicit Stop in Dashboard is honored across
restarts. To remove autostart, disable the unit without stopping active work.

## 私用版遷移

先結束作業、停止舊中央並備份資料，再並排開啟 Suite。內嵌 Dashboard
會優先沿用已選程式，首次啟動可使用通過套件摘要檢查的內嵌中央。
確認伺服器身分、專案、歷史與唯讀工作階段後才關閉舊介面。請保留原版
BAT，避免重新註冊中央或複製權杖。舊桌面版必須能讀取同一版日誌才能切回。
Linux 使用者服務會保留 Dashboard 手動停止的狀態。開機自動啟動需要
使用者管理程式啟用 linger。上方命令適用於預設安裝路徑。

### Use Fleet profiles in Suite

Opt in by placing a trusted, token-free `fleet-profiles.json` in the Suite
data directory, next to `profiles/`. When the desktop lists profiles, it adds
missing entries without selecting them. Each entry is an ordinary BAT remote
profile. For an SSH route, set `sshTarget` to an existing OpenSSH alias and use
the server's own loopback endpoint. Suite opens its tunnel on demand and reuses
the native connection across windows. Direct profiles omit `sshTarget`.
Credentials stay in BAT's local credential store. On a fresh installation,
authenticate once per profile using the normal BAT interface. The headless
server and Connector's separate authenticated API have independent lifecycles.

Use a version 1 object with a `profiles` array. Each entry requires `id`, `name`,
`remoteHost`, `remotePort`, `remoteProfileId` and the full colon-separated
SHA-256 `remoteFingerprint`. Suite rejects unknown fields, duplicate identities,
different pins and route conflicts as a group. Review the local profile before
changing a pin. Remove the file to stop importing. Removing entries never
deletes an existing profile or session.

### 在 Suite 共用 Fleet 主機設定

將確認過且不含權杖的 `fleet-profiles.json` 放在 Suite 的資料目錄，與
`profiles/` 同層。桌面版列出主機時只會加入缺少的項目，不會自動切換。
SSH 主機使用既有別名與伺服器的本機位址，開啟視窗時才建立通道。同一
profile 的多個視窗共用連線。首次使用請透過 BAT 登入。中央服務仍會獨立
驗證自己的 API 連線。指紋或路由衝突時不匯入整批清單。移除清單後停止
匯入，保留現有 profile 和工作階段。

### Preserve a headless identity during a version change

For an existing headless service only, set `BAT_EXPECT_EXISTING_TLS` to the
previously verified uppercase colon-separated SHA-256 certificate fingerprint.
Keep the service account, data directory and token source unchanged. Before
binding, the server requires its stored certificate and nonempty persisted
token. The fingerprint and any supplied token must match. A missing, unreadable
or mismatched identity stops startup without generating replacements. Leave
the variable unset for new installations. Desktop startup is unaffected.

既有無介面服務升級時可設定 `BAT_EXPECT_EXISTING_TLS`，填入已核對的大寫、
以冒號分隔的 SHA-256 憑證指紋。維持原服務帳號、資料目錄和權杖來源。
無法讀取或比對失敗時，服務會停止啟動，不會重建憑證或權杖。
全新安裝不要設定此值。桌面端的啟動方式維持不變。
