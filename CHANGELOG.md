# Changelog

All notable changes to **Codex Supervisor** are documented in this file.

## [1.5.5] - 2026-12-29

- **Consistent `truncated: true` Propagation & Double-Truncation Fix (`bridge-daemon.mjs`, [#11](https://github.com/cxgit12138/codex-supervisor/issues/11))**:
  - Recorded exact boolean `truncated` flags on `turn_completed`, `turn_error`, and `supervisor_question` events and unified truncation checks across `buildCompactNotifData()` (`inbox`), `compactRequest()`, `inbox` 16 KiB oversized-item downgrades, and all `buildWaitPayload()` branches (`turn_completed`, `turn_interrupted`, `turn_error`, `daemon_error`, `supervisor_question`, `cursor_gap` with truncated pending requests, batched `supervisor_message`, batched `agent_message`, and `terminalEvents` / `earlierTerminalEvents`).
  - Prevented double-truncation in both regular `buildCompactNotifData()` and 16 KiB budget downgrade paths (preserving accurate omitted-character counts) and eliminated false positives on short messages that literally quote `...[truncated `.
- **Offline `codex-ctl.mjs result` Subcommand (`lib/thread-result.mjs`, `lib/fs-security.mjs`, `codex-ctl.mjs`, [#11](https://github.com/cxgit12138/codex-supervisor/issues/11))**:
  - Added strictly offline, read-only `codex-ctl.mjs result <threadId> [--turn-id <id>] [--offset N] [--limit N]` to paginate untruncated completed `final_answer` text (plus legacy `phase: null` completed turns) directly from local `.jsonl` thread logs without spawning Bridge (`--limit` default `16000`, max `200000`, `nextOffset` + `--turn-id` pinning across pages).
  - Enforces strict turn-status & phase validation (tracking early accepted server requests before `turn/started`, rejecting in-progress, failed, interrupted, daemon-errored, or commentary-only turns rather than silently falling back to older turns), O(1)-memory surrogate-safe code-point pagination, detached single-turn error/text retention, 64 MiB hard line-length cap, consistent structured JSON error codes with `logPath`, and cross-platform `{ bigint: true }` `dev/ino` + directory-chain TOCTOU checks (`verifyPathAncestorsClean`).
- **Windows PowerShell 5.1 Prompt Encoding Docs (`skills/codex-supervisor/SKILL.md`, [#11](https://github.com/cxgit12138/codex-supervisor/issues/11))**:
  - Updated `start`, `steer`, and `send` Windows PowerShell examples to use full-path UTF-8 `--prompt-file` with `try/finally` cleanup, documented PowerShell 5.1's `$OutputEncoding` `--stdin` caveat and `.ps1` BOM note, and documented the new `result` command alongside `logPath` fallback guidance.
- **Upgrade Notes**:
  - If an older Bridge daemon is currently running, finish active tasks and run `codex-ctl.mjs stop` so the upgraded `bridge-daemon.mjs` loads the consistent `truncated: true` and 16 KiB downgrade fixes.
  - Disable and re-enable `codex-supervisor` in Antigravity's **Plugins Manager** (or restart Antigravity) after upgrading to reload the Sidecar and skill files. On Windows, exit Antigravity (or disable the plugin) before running `agy plugin install` or extracting `codex-supervisor.zip`.

## [1.5.4] - 2026-12-27

- **Offline Usage Page Resilience & Semantic Store Proof (`lib/toml.mjs`, `lib/codex-store.mjs`, `lib/session-management.mjs`, `sidecars/codex_panel/*`)**:
  - Added a zero-dependency strict RFC 1.0 (+ TOML 1.1) TOML parser (`lib/toml.mjs`) and upgraded `store_startup_proofs.fingerprint` to `v2:` store-routing semantic proofs across user, system, `requirements.toml`, and ancestor `.codex/config.toml` layers (falling back safely to legacy `v1` byte-stamp hashes when needed, while keeping online `sameStartupConfig` TOCTOU checks unchanged). Benign `config.toml` edits (e.g. changing default model or trusting new projects while Bridge is offline) no longer break offline Usage, Home/History snapshots, or `apply_draft`.
  - Classified offline catalog proof failures into transient (`409 PANEL_RETRYABLE`, e.g. `sqlite_busy`, `pending_lineage`, mid-save config capture) vs. persistent (`409 USAGE_REVERIFY_REQUIRED` with `reason` and `canAutoStartBridge`), added `readPersistedStartupCwd` for `startManagementBridge()`, and blocked online `read_usage` from falling through on `!backfillComplete`.
  - Eliminated the infinite `正在读取用量…` silent retry hang in Sidecar **Usage**: capped `PANEL_RETRYABLE` auto-retries to 5 backed-off attempts (preserving remaining budget across `visibilitychange`), stopped immediately on `USAGE_REVERIFY_REQUIRED` with actionable status text, and added an `X-Sidecar-Token`-gated `verify_usage` action (**启动 Bridge 并核实用量**) + **重试** button with per-request abort cancellation and focus accessibility.
- **Usage Heatmap Narrow-Pane Layout Polish (`sidecars/codex_panel/*`)**:
  - Upgraded the 365-day Token Usage heatmap from squeezed fluid columns to fixed `12×12px` squares (`3px` gap) inside a horizontally scrollable track that auto-scrolls to the latest dates on load, with a pinned weekday axis (`一/三/五`), aligned month labels, a compact color-scale legend (`少 … 多`), default selection on today, and hover-preview / click-to-pin day details.
- **Redesigned Plugin Icon & Sidecar Mascot Artwork**:
  - Replaced `assets/logo.svg` with a high-contrast `256x256` anti-aliased transparent squircle PNG (`assets/logo.png`) combining the OpenAI/Codex 6-loop knot and Antigravity rainbow arch for instant legibility from 16–20px toolbar buttons up to plugin manager detail cards; updated `plugin.json`, `README.md`, and `.github/workflows/release-package.yml`.
  - Added a frameless transparent chibi supervisor sticker (`assets/mascot.png`, `368x304`, with adaptive dark-theme CSS outline lighting) integrated into the Sidecar **Home** unbound placeholder (`#unbound::before`, preserving dynamic `controls.js` text/visibility updates) and the **Settings** About card (`.about-card`, displaying the synced plugin version alongside update controls).
  - Removed the redundant in-panel top-bar brand icon in `sidecars/codex_panel/index.html` (leaving clean text-only `Codex Supervisor` so it no longer repeats the adjacent host toolbar and Aux Pane tab logos).
  - Hardened Sidecar static asset serving in `sidecars/codex_panel/main.mjs` to stream raw binary `Buffer` responses with `404` on `ENOENT` and logged `500` on unexpected read errors, updated `renderSidecarHtml` to substitute all `<!-- VERSION -->` placeholders via `replaceAll`, and added live HTTP binary-asset regression tests in `tests/sidecar.test.mjs`.
- **Upgrade Notes**:
  - After upgrading, disable and re-enable `codex-supervisor` in Antigravity's **Plugins Manager** (or restart Antigravity) to reload the Sidecar backend, updated icon (`assets/logo.png`), and mascot artwork (`assets/mascot.png`).
  - If the Usage page reports a config change while Bridge is offline on first open after upgrading from `v1.5.3` or earlier, click **启动 Bridge 并核实用量** once to migrate your local store proof to `v2:` semantic fingerprints; subsequent benign `config.toml` edits will stay readable offline. On Windows, exit Antigravity (or disable the plugin) before running `agy plugin install` or extracting `codex-supervisor.zip`.

## [1.5.3] - 2026-12-25

- **Native Antigravity Titlebar Shortcut Button (`show_in_toolbar: true`, [#9](https://github.com/cxgit12138/codex-supervisor/issues/9))**:
  - Enabled Antigravity's native `show_in_toolbar: true` declaration on the `AUX_PANE` view in `sidecars/codex_panel/sidecar.json`—providing a built-in conversation titlebar toggle icon with active-state highlighting, tooltip, and 4-state panel open/switch/collapse behavior across both regular and draft conversations, with zero CDP injection or host DOM patching.
  - Refined `assets/logo.svg` stroke contrast and inner bubble/symbol proportions for crisp legibility at 16–18px toolbar icon sizes across both light and dark themes.
- **Draft-Conversation Model/Effort/Speed Pre-Selection & Global Defaults Access ([#10](https://github.com/cxgit12138/codex-supervisor/issues/10))**:
  - **Global Defaults Available in Draft Mode**: Opened the Sidecar **Settings** view (`#prefs-nav`) in new draft conversations (while keeping conversation-scoped **Usage** hidden until started), enabling reading and saving global default model, reasoning effort, speed tier, `openDesktop`, and update checks/ignores without forcing Bridge startup. Added Bearer-authenticated `POST /global/models` and `POST /global/settings` endpoints (advertised via `/health` `capabilities.globalPreferences: true`) with safe legacy-Bridge fallback (`409` on writes instead of bypassing live validation; cached read without poisoning `onlineRetryAt`).
  - **Workspace-Scoped Draft Pre-Selection with Automatic First-Turn Apply**: Added `lib/draft-selection.mjs` and Sidecar `read_draft` / `save_draft` / `apply_draft` endpoints so users can pre-select model, reasoning effort, and speed tier in a draft conversation (staged in Sidecar memory per canonicalized workspace with a 5-minute TTL, revision conflict retry, and fail-closed handling for workspace-less drafts).
  - **Five-Gate Fail-Closed Auto-Sync**: When the first message starts a new conversation (including when the side pane is collapsed on the Codex Supervisor tab), the panel automatically applies the staged draft selection before the first Codex dispatch after verifying: (1) matching non-expired workspace bucket, (2) loopback-only `ConversationService/GetConversation` proof that the conversation is a freshly created root thread (non-subagent, non-fork, `createTime >= updatedAt - 250ms` within 60s; never mutating existing conversations), (3) clean target state (unbound, no prior `bindings_v2` / legacy binding history, and no existing `session-settings` file, checked under `withSessionLock` offline and double-checked online), (4) atomic `pending -> claiming -> consumed / release` state machine (expired claims are deleted fail-closed rather than rolled back), and (5) transparent toast feedback (deferred until visible when collapsed) if a turn raced ahead or a selection became invalid.
- **Upgrade Notes**:
  - After upgrading, disable and re-enable `codex-supervisor` in Antigravity's **Plugins Manager** (or restart Antigravity) so the host reloads `sidecar.json` (activating the native titlebar shortcut on Antigravity v2.43.1+) and restarts the Sidecar backend.
  - Finish active tasks and restart the local Bridge daemon (`codex-ctl.mjs stop`) if you want draft-mode global default writes while Bridge is already online (`capabilities.globalPreferences: true`). On Windows, exit Antigravity (or disable the plugin) before running `agy plugin install` or extracting a release ZIP.

## [1.5.2] - 2026-12-05

- **Session Management (Archive / Unarchive / Rename) with Bidirectional Codex Sync**:
  - Added full session lifecycle management for verified supervised root sessions in both the Sidecar panel and CLI (`codex-ctl.mjs archive <threadId>`, `unarchive <threadId>`, `rename <threadId> --name <name>`), syncing bidirectionally with Codex (`thread/archive`, `thread/unarchive`, `thread/name/set`, and `~/.codex/state_5.sqlite`) across both `legacy` (`threads.title`) and `paginated` (`threads.name`) history modes.
  - Preserves all local supervised logs and verified lineage (`session-mgmt.sqlite`), keeping the **365-day Token Usage heatmap** invariant across archive, unarchive, rename, and upgrades (no physical delete).
  - Automatically backfills and syncs pre-upgrade Codex-archived/renamed sessions on first start, follows online and offline Codex Desktop changes, and invalidates stale bindings cleanly when a bound thread is archived.
  - Built crash-safe, single-transaction state persistence (`lib/codex-store.mjs`, `lib/session-management.mjs`, `lib/process-generation.mjs`, `lib/thread-lock.mjs`) with startup-controlled Store binding & `config/read` drift detection, OS process-generation exit verification, `fork_source` fences, 4-way late RPC settlement (including `thread/archive` writer-lock partial handling), 5-tuple consistent dual-store reads, and 4-gate downgrade safety checks.
- **Sleek Sidecar Session Drawer, Offline Browsing & On-Demand Bridge Startup**:
  - Moved the `未归档 | 已归档` view switcher cleanly inline into the drawer header next to `会话`, kept resting session rows uncluttered with full-width titles, and revealed crisp hover-swap SVG action icons (Rename / Archive / Unarchive) right over the timestamp slot.
  - Made the keyboard-accessible action bar visually hidden at rest (revealing cleanly on `Tab` focus with deduplicated status text), added a top-level `#rename-dialog` (`F2` shortcut) with same-source synchronous validation (`/session-name.js`), tucked Home `解除绑定` and `已归档` links neatly into section headers, and upgraded `#panel-toast` above the drawer (`z-index: 80`) with auto-dismiss timers, a `×` close button, focus restoration, and concurrent sync isolation. Archiving stays in `未归档` for uninterrupted batch cleanup.
  - Fixed offline Sidecar browsing so both `未归档` and `已归档` views open immediately without Bridge running, enabled on-demand detached Bridge startup on authenticated (`X-Sidecar-Token`) management actions (with fast-fail on abnormal child exit), and enabled managing idle bound root sessions and unbinding from Home in Antigravity's shared Sidecar mode while enforcing full local + upstream Codex idle checks.
- **Manual Update Check UX & Windows Reliability**:
  - Clicking **检查更新** in Sidecar Settings now opens the update dialog immediately when a newer stable release is found, adds an inline **查看更新** button (including for ignored versions), and preserves cross-conversation sync and race safety.
  - Hardened Windows `daemon.lock` recovery (`win-pipe-v2` with NTFS atomic `linkSync` publishing and padded in-place takeover under the OS-kernel named pipe) so hard-killed Bridge daemons (e.g., after Antigravity plugin reload/restart) recover automatically without manual lock deletion, while preserving mixed-version safety for legacy locks.
  - Documented the Windows Sidecar directory-lock requirement (exit Antigravity or disable the plugin before CLI/ZIP upgrade) in `README.md` and the update dialog.
- **Upgrade Notes**:
  - On Windows, exit Antigravity (or disable `codex-supervisor` in Plugins Manager) before running `agy plugin install` or extracting a release ZIP, then re-enable/reopen Antigravity.

## [1.5.1] - 2026-12-03

- **Per-Conversation & Global Service Tier Controls (Fast / Ultra Fast / Future Speed Tiers)**:
  - Added data-driven speed tier selectors in Sidecar **Home** (isolated per Antigravity conversation, taking effect on the next turn) and **Settings** (global default for new threads), dynamically populated from each model's `serviceTiers` catalog (with legacy `additionalSpeedTiers` fallback). Different conversations can independently enable Fast/Ultra Fast or explicitly select standard speed (`default`) to override a global Fast default.
  - Added `--service-tier <default|fast|...>` to `codex-ctl.mjs` (`start`, `resume`, `fork`, `send`, and `steer --fallback-send`), persisting for subsequent turns on the thread. Switching to a model that does not support the current acceleration tier previews and automatically downgrades at dispatch time without overwriting user preferences.
  - Separates requested vs. upstream-confirmed tiers across `thread/start|resume|fork`, `turn/start`, `thread/settings/updated`, RPC timeout/disconnect handling, and offline cold replay (`scopedSettingsFormat: 2`), displaying confirmed acceleration tags in header chips, session cards/tooltips, and per-turn bubbles without fabricating unconfirmed Fast status.
  - Upgraded the offline model catalog cache to `schemaVersion: 2` with cross-process SQLite locking (`catalog-writer.sqlite`), Bridge instance-aware ETag refreshes, and safe offline-to-online preference write handoff.
- **Compact Two-Row Sidecar Thread Header**:
  - Merged the session switcher row into the top bar on the thread view and hid duplicate `Codex Supervisor` branding (already shown in Antigravity's native sidecar tab), condensing the thread header from three rows down to two.
  - Turned the `主页` button into a compact icon button on the thread view (while keeping icon + text on Settings and Usage), unified header button sizing (`28×28`) with a subtle divider before navigation controls, and shortened sandbox chips (`danger-full-access` → `full-access`, `workspace-write` → `workspace`) while preserving the full sandbox value in tooltips.
  - Kept the metadata bar single-line at narrow widths (`<= 480px`) with keyboard-scrollable chips (`#meta-chips`), fixed unclipped `返回主会话` navigation, modal drawer isolation across the merged header/footer with safe focus handoff, and crisp top borders on wide (`>= 720px`) pinned drawers in both light and dark themes.
- **Sidecar Auto-Collapse Reliability Across Conversation & View Switches**:
  - Fixed long chat bubbles failing to auto-collapse after switching to another Antigravity conversation or Sidecar view and returning at the same panel width. Hidden/zero-size renders now preserve collapse state and defer measurement and scrolling until visible again, while keeping manually expanded bubbles and reading scroll position intact.
- **Upgrade Notes**:
  - Finish active tasks and run `codex-ctl.mjs stop` so the local Bridge daemon restarts with v1.5.1 (`capabilities.serviceTier: true`), then reopen or refresh the Sidecar panel.

## [1.5.0]

- **Native Local Sidecar Panel (`sidecars/codex_panel`)**. The previous MCP App loaded through Antigravity's remote `*.scf.usercontent.goog` sandbox, where the panel was reported to stay blank for over 20 seconds during startup. The native Sidecar renders on `127.0.0.1` from local logs and settings and connects to the live Bridge when available. It keeps the three-level session tree with paged navigation and full-index search, read-only subagent timelines, formatted Markdown, diff and JSON replies with native `fileView` links, and the v1.4.2 color palette.
- **Conversation Isolation and Model Controls**. Conversation binding, next-turn model and reasoning effort selection, and notification routing stay isolated per Antigravity conversation. The Home recent list, Session Tree drawer, and yearly usage heatmap show all locally supervised sessions, including pre-1.5.0 logs. Opening Codex Desktop is opt-in.
- **Model Selection on Cold Start**. Home and Settings can use a saved model catalog while Bridge is offline. With an empty cache, the panel opens immediately and loads the catalog in the background, then enables the model and reasoning effort controls automatically.
- **Yearly Usage Heatmap**: Summarizes supervised token totals across all recorded local supervised logs, weighted cache hit rates, and a 365-day daily heatmap.
- **Release Checks & Packaging**: The panel links to stable releases and lets users ignore a version. Stable Git tags produce a plugin ZIP and SHA-256 checksum.

Thanks to [MaLinYu](https://github.com/MaLinYu) for the unified panel and session tree, Home and Settings with model sync, the usage heatmap, update checks, conversation reconnect, and reply formatting. [#2](https://github.com/cxgit12138/codex-supervisor/pull/2), [#3](https://github.com/cxgit12138/codex-supervisor/pull/3), [#4](https://github.com/cxgit12138/codex-supervisor/pull/4), [#5](https://github.com/cxgit12138/codex-supervisor/pull/5), [#7](https://github.com/cxgit12138/codex-supervisor/pull/7), [#8](https://github.com/cxgit12138/codex-supervisor/pull/8).

## [1.4.2] - 2026-11-28

### Added
- **Right-Side Slide-Out 3-Level Session Tree Drawer (`sidecars/codex_panel/*`)**:
  - Replaces the top session dropdown with a minimalist right-side slide-out drawer organizing supervised threads into a clean 3-level hierarchy: **Project → Main Session → Subagent**.
  - Displays live running indicators, expandable/collapsible project folders and subagent branches (strictly honoring explicit user collapse even for the currently viewed session), dedicated subagent visual badges and inline `运行中` status pills, instant keyword filtering across projects/sessions/subagents, and full keyboard navigation (`Arrow` / `Home` / `End` / `Escape`).
  - Uses `overflow: clip` on outer shells and vertical-only tree scroll adjustment (no `scrollIntoView()` horizontal shift) so opening the drawer never jolts the underlying chat column.
- **Live & Historical Codex Subagent Tracking + Strict Admission Isolation (`skills/codex-supervisor/scripts/session-source.mjs`, `bridge-daemon.mjs`, `sidecars/codex_panel/main.mjs`)**:
  - Added shared `session-source.mjs` (`parseSessionSource`) supporting both `codex app-server` camelCase `source` payloads and `~/.codex/state_5.sqlite` JSON source records, distinguishing top-level roots, `thread_spawn` subagents, and internal/MCP threads.
  - Admits real-time Codex subagents spawned by supervised root sessions via `codex app-server 0.169.1` `subAgentActivity(kind: "started")`, `collabAgentToolCall(spawnAgent)`, and `thread/started`, replaying buffered early events and writing dedicated per-subagent `.jsonl` logs so clicking any subagent displays its full timeline live or offline.
  - Strictly isolates subagents from supervisor routing: subagent events never leak into `Hook`/`Inbox`/`wait` wakeups (`ownerConversationId: null`), and direct control endpoints (`/send`, `/steer`, `/interrupt`, `/fork`, `/respond`) reject known subagents, ignored threads, and unverified provisional roots with HTTP `409`.
  - Enforces observation-only isolation on provisional roots (`sourceVerified === false`) until positive root evidence arrives, backed by monotonic `routingGen` fencing, cold-eviction anti-replay guards, and terminal stdout write guards.
  - Hydrates sidecar session metadata from `~/.codex/state_5.sqlite` (read-only) with dynamic `PRAGMA table_info` column fallback, SQLite lock backoff, 40-root sliding window with full descendant expansion, fail-closed cycle/orphan protection, and bounded log caching.
- **Portable 12-Group Session Tree & Subagent Verification Suite (`tests/verify-session-tree.mjs`)**:
  - Covers `parseSessionSource`, early-event buffering, `subAgentActivity(kind: "started")` live admission, grandchild unlocking, cycle/internal dropping, HTTP `409` control/fork guards, cold-eviction anti-replay, provisional root isolation, sidecar SQLite schema fallback & lock backoff, and drawer UI/a11y regressions.

### Upgrade Notes
- Finish active tasks and run `codex-ctl.mjs stop`, then restart **Antigravity** once so the v1.4.2 bridge daemon (`subAgentActivity` live subagent admission) and Sidecar Session Tree drawer take effect.

---

## [1.4.1] - 2026-11-27

### Added
- **Activity-Aware Stall Watchdog (`watchdog-core.mjs`, `bridge-daemon.mjs`, `codex-ctl.mjs`)**:
  - Replaces blind fixed-interval heartbeat polling with dual-threshold activity-aware stall detection: **10 min (`600s`) silence stall threshold** + **30 min (`1800s`) hard ceiling** by default.
  - Tracks real Codex progress (`item/started`, `item/completed`, streaming text/reasoning/command/file deltas, `plan/updated` & `patchUpdated` schema-bounded digests, and blocking approvals/questions) using three orthogonal monotonic (`performance.now()`) clocks (`turnRunningSince`, `lastProgress`, `lastDeliveredContact`) that refresh cleanly after every confirmed supervisor wakeup.
  - Added `--stall-timeout <sec>` (`0..1800`, `0` disables silence detection) to `codex-ctl.mjs wait`, with strict `/health` `capabilities.stallWatchdog === true` negotiation and bidirectional compatibility with older v1.4.0 daemons.
  - Includes sanitized diagnostic metadata (`timeoutReason: "stall" | "max_wait"`, `silentSec`, `lastActivityKind`, `lastActivityAt`, allowlisted `activeItems`, and sanitized `lastNonRetryableError.code`) in timeout wakeups and `status` summaries.
- **Unwaited Hook / Inbox Background Watchdog**:
  - Runs an independent background watchdog (`CODEX_BRIDGE_BG_STALL_SEC=600`, `CODEX_BRIDGE_BG_MAX_RUN_SEC=1800`) for active turns with no attached foreground `wait`, delivering deduplicated `inboxOnly` `turn_watchdog` notifications via existing `PreInvocation` / `Stop` hooks and `codex-ctl.mjs inbox` (without modifying the fixed security-isolated hook templates).
  - Enforces a single-writer alert slot per turn with `fg_timeout_receipt` lease confirmation (`auto` 5s / `manual` 30s), seamlessly handing off failed foreground `EPIPE` deliveries to the background inbox without duplicate storms.
- **Portable 11-Group Watchdog Verification Suite (`tests/verify-watchdog.mjs`)**:
  - Covers unit scheduling/sanitization, active streaming suppression, silent stall detection, `EPIPE` handoff, multi-waiter slot contention, full-queue self-eviction, turn isolation & `0.169.1` cancel payloads, unwaited Hook/Inbox delivery, `--force` rescheduling, and mixed-version compatibility.

### Changed
- **Sidecar Panel UX Polish: Custom Session Picker, Spring Animations & Seamless Streaming (`sidecars/codex_panel/*`, `bridge-daemon.mjs`)**:
  - Replaced native OS `<select>` with a custom accessible session dropdown featuring live status dots, dynamic relative timestamps, two-line workspace/model/count metadata, full keyboard navigation, viewport height clamping, and poll-stable menu focus/scroll.
  - Added O(1) incremental DOM bubble appends (skipping redundant DOM rebuilds when hidden tool writes don't affect visible messages), GPU-composited directional spring pop-in animations, synchronized `easeOutQuart` bottom push-up scrolling (untouched while reading history; immediately cancellable by wheel/touch/pointer/keyboard), smooth reversible `max-height` expand/collapse transitions, and `prefers-reduced-motion` support.
  - Added exact `itemId` correlation (`inFlightDraftItemIds` / `completedMessageItemIds`) and `activeTurnFinalized` tracking so streaming drafts settle in-place without replaying entrance animations or flashing brief post-`final_answer` ghost "running" bubbles.
- **Sidecar Panel Collapsible Long Bubbles (`sidecars/codex_panel/app.js`, `styles.css`, `index.html`)**:
  - Caps tall non-tool chat bubbles at `260px` (with a `56px` hysteresis buffer so short overflows stay natural) using a theme-aware bottom fade mask and a minimalist `显示更多` / `收起` toggle with zero inner scrollbars.
  - Preserves expanded bubble state and keyboard focus across poll re-renders, anchors scroll cleanly on collapse (keeping the toggle visible in short viewports), links buttons via `aria-controls`, and adapts smoothly to panel width/height resizes.
- **Codex `0.169.1` App-Server Protocol Hardening**:
  - Strict `threadId + turnId` scoping prevents late notifications or superseded turns from resurrecting completed turns or poisoning active stall timers.
  - Enforces single-reply authority on server requests with exact `0.169.1` retirement/cancel payloads (`{ permissions: {}, scope: "turn" }` for permissions, `{ decision: "abort" }` for legacy approvals, `{ decision: "cancel" }` for v2 approvals, `-32602` on malformed requests) and distinguishes non-blocking `item/tool/requestUserInput` (`isBlocking: false`).
  - Upgraded `POST /wait` validation to strict non-coercing JSON integers and two-phase disconnect cleanup across multi-thread teardown.

### Fixed
- **Per-Turn Reasoning Effort Tracking & Sidecar Display (`bridge-daemon.mjs`, `sidecars/codex_panel/main.mjs`, `sidecars/codex_panel/app.js`)**:
  - Tracks thread-level `(model, effort)` separately from active-turn snapshots (`activeTurnModel`, `activeTurnEffort`), reading `reasoningEffort` from `thread/start|resume|fork`, clearing stale effort on cross-model switches, and preventing same-turn appends or rejected `turn/start` responses from relabeling an already-running turn.
  - Upgraded sidecar log parsing to a two-pass per-turn index with explicit `effortExplicit`/`committed`/`turnConfigApplied` handling, atomic live-bubble scope resolution, and ETag inclusion of `effort` / `lastModelSub` so follow-up turns and legacy logs consistently display their true reasoning effort.

### Upgrade Notes
- Finish active tasks and run `codex-ctl.mjs stop` so the bridge restarts on the v1.4.1 daemon advertising `capabilities.stallWatchdog: true`.

---

## [1.4.0] - 2026-11-26

### Added
- **Between-Turn Automatic Hook Notifications (`hooks.json`, `hooks/codex-hook.mjs`)**:
  - Added plugin-root `PreInvocation` and conditional `Stop` lifecycle hooks so Antigravity receives timely `[Codex Supervisor]` reminders between tool turns even when busy with other work and not holding an active `wait`.
  - Fixed-template high-privilege notifications (zero Codex free text in `systemMessage` / `Stop.reason`) to prevent prompt-injection privilege escalation.
  - Zero-HTTP fast path via per-instance conversation flag files (`hooks/<instanceId>/`), PID liveness guard (avoiding Windows loopback TCP `ECONNREFUSED` stalls), strict fail-open behavior, and isolated least-privilege `hook-daemon.json` (`hookToken`).
- **Reliable Inbox & Lease/ACK Protocol (`codex-ctl.mjs inbox`, `inbox ack`)**:
  - Added `POST /inbox`, `POST /inbox/ack`, and `POST /hook/poll` in `bridge-daemon.mjs`, plus `codex-ctl.mjs inbox [threadId] [--limit N] [--no-ack]` and `codex-ctl.mjs inbox ack <batchId>`.
  - Unconditionally buffers target non-blocking/terminal critical events in bounded per-thread `hookNotifications` with monotonic overflow watermarks (`overflowTotal` / `overflowAckedThrough`) and unified 30s batch leases shared across `/inbox` and `/wait` (stdout-complete auto-ACK by default, optional `--no-ack` for manual confirmation).
  - Enforces a strict 16 KiB UTF-8 serialized payload budget and 10-thread cap per inbox page with non-starving pagination.
- **Strict Auto-Notification Routing & Explicit Ownership Transfer (`resume --claim`)**:
  - Routes background notifications per `ANTIGRAVITY_CONVERSATION_ID` (`ownerGen` + `threadOwners` preserved across idle thread eviction); `wait`/`send`/`steer` never silently hijack ownership; cross-conversation transfer requires explicit clean `resume <threadId> --claim`.
- **Portable 26-Scenario E2E Verification Suite (`tests/verify-hooks-e2e.mjs`)**:
  - Zero-dependency end-to-end tests covering routing, lease/ACK, `EPIPE`, overflow watermarks, 16 KiB pagination, prompt-injection isolation, Windows SID DACL hardening, reparse-point guards, and concurrent startup locking.

### Changed
- **Hardened Single-Instance Locking & Windows ACL**:
  - Windows ACL hardening now uses pure .NET `SecurityIdentifier` APIs via a static PowerShell script with environment-variable data passing (eliminating locale/text parsing and `$`/backtick quoting issues) and full ancestor+descendant `ReparsePoint` verification; POSIX uses an explicit OS-prefix symlink allowlist.
  - Windows single-instance locking uses a kernel-released exclusive named pipe keyed by physical directory identity (`realpathSync.native` + NTFS `dev:ino`) combined with the shared `wx` lockfile protocol for mixed-version safety.
  - `codex-ctl.mjs` no longer pre-creates `STATE_DIR` before daemon path validation and now surfaces early daemon startup failures immediately.
- **Explicit `message_supervisor` Requests**:
  - Updated `SUPERVISOR_DEV_INSTRUCTIONS` so Codex honors explicit supervisor instructions in the prompt to call `message_supervisor` while remaining quiet on routine operations.

### Upgrade Notes
- Restart **Antigravity** once after updating so the host registers `hooks.json`.
- If an older `bridge-daemon.mjs` is already running, finish active tasks and run `codex-ctl.mjs stop` to switch to the v1.4.0 daemon (`protocolVersion: 2`).

---

## [1.3.2] - 2026-11-25

### Added
- Support for `--mode plan|default` collaboration mode on `start`, `resume`, `fork`, and `send`.
- Expanded thread logging and Sidecar panel rendering for `commandActions` (read/search/list classification), plans, review mode transitions, and context compaction items.
- Updated `SKILL.md` and `README.md` with `--mode` and `--cwd` guidance.

---

## [1.3.1] - 2026-11-25

### Added
- Initial open-source release of **Codex Supervisor for Antigravity**:
  - Persistent local `127.0.0.1` `codex app-server --stdio` bridge (`bridge-daemon.mjs`) and thin CLI (`codex-ctl.mjs`) with zero external npm dependencies.
  - Zero-polling reactive `wait`, mid-turn `steer`, `interrupt`, approval/user-input `respond`, and `resume`/`fork`.
  - Native dynamic `message_supervisor(message, wait_for_reply)` bidirectional communication tool.
  - Native Antigravity Aux Pane Sidecar live chat viewer (`sidecars/codex_panel`) with 3-tier detail filtering and ETag polling.
