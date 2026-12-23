# Remote Agent: Mobile Companion for Desktop GitHub Copilot Sessions

## 1. Problem Statement & Motivation

When running complex engineering workflows in GitHub Copilot on a Desktop—such as local build/test pipelines, database/container orchestration, browser automation, 3D/CAD modeling, hardware debugging, or multi-repo worktree orchestration—the session depends heavily on **desktop-local resources**:

1. **Local MCP Servers & Native Software**: Local MCP servers configured in `~/.copilot/mcp-config.json`, native desktop applications, local serial/bus hardware, and local GPU/CPU toolchains only exist on the desktop machine.
2. **Rich Visual & 3D Artifacts**: Sessions generate high-resolution screenshots and renders (`.png`, `.jpg`), 3D meshes (`.stl`, `.obj`), inspection reports (`.md`, `.json`), and workspace diffs across both `~/.copilot/session-state/<id>/files/` and local Git worktrees.
3. **Enterprise Cloud Limitations**: Enterprise accounts may not have GitHub Cloud remote sessions enabled, and cloud-hosted sandboxes cannot access local desktop applications or hardware-bound MCPs.

**Goal**: Allow an Android phone or secondary computer (over LAN or WAN) to view **all running and historical desktop sessions in real time**, inspect generated images, 3D STL models, markdown artifacts, and Git diffs, and **steer/comment/annotate** remotely while all execution and MCP tool calls continue running natively on the Desktop.

---

## 2. System Discovery & Key Insights

Investigation of the local GitHub Copilot Desktop (`github.exe`) and CLI (`copilot.exe` / `@github/copilot-sdk`) environment revealed three complementary integration surfaces:

1. **GitHub Copilot Desktop App Loopback Bus (`~/.copilot/run/ws.port` & `ws.token`)**:
   - `github.exe` runs an authenticated loopback WebSocket server on `127.0.0.1:<ws.port>`.
   - Connecting with `ws://127.0.0.1:<ws.port>/?token=<ws.token>` (without a browser `Origin` header) provides a live bidirectional control channel to the Desktop App:
     - **Real-time Event Broadcast**: Streams `session_event` frames (`assistant.message_delta`, `assistant.reasoning_delta`, `tool.execution_start`, `tool.execution_complete`, `external_tool.requested`, `user_input_request`, `exit_plan_mode_request`, etc.) across all active sessions.
     - **Live Session Steering**: Accepts `send_message` (with `session_id`, `prompt`, `delivery_mode`: `"immediate"` | `"enqueue"`, `mode`: `"interactive"` | `"plan"` | `"autopilot"`, and `attachments`: `[{ type: "file", path }]`).
     - **Interactive Prompts & Plan Approvals**: Accepts `respond_to_user_input`, `respond_to_exit_plan_mode`, `respond_to_permission`, `set_session_mode`, `set_session_model`, `abort_session`, and `save_inline_review_comment`.
2. **On-Disk Session State & Databases (`~/.copilot/`)**:
   - `~/.copilot/session-state/<session-id>/events.jsonl`: Complete append-only JSONL event log for every session.
   - `~/.copilot/session-state/<session-id>/workspace.yaml`: Session metadata (`cwd`, `repository`, `branch`, `name`, timestamps).
   - `~/.copilot/session-state/<session-id>/files/` & `checkpoints/`: Persistent session artifacts (images, `.stl` meshes, `.md` reports, `.json` audits).
   - `~/.copilot/session-state/<session-id>/session.db`: Per-session SQLite database (`todos`, `todo_deps`).
   - `~/.copilot/data.db`: Desktop App SQLite database tracking `projects`, `workspaces`, `sessions`, `inline_review_comments`, and `review_threads`.
   - `~/.copilot/mcp-config.json`: User-configured local and remote MCP servers.
3. **GitHub Copilot SDK (`@github/copilot-sdk`)**:
   - Bundled locally at `%LOCALAPPDATA%\Programs\GitHub Copilot\copilot-sdk` and spawns `copilot.exe --server`.
   - Enables direct `CopilotClient` session resumption (`resumeSession(sessionId)`) and creation (`createSession(config)`) with full `~/.copilot/mcp-config.json` MCP server injection when the Desktop GUI (`github.exe`) is not running.

---

## 3. High-Level Architecture

```mermaid
flowchart TB
    subgraph Android["Android Phone (Mobile PWA)"]
        UI["Mobile Web UI (PWA)<br/>• Live Chat & Reasoning Stream<br/>• Inline & Gallery Image Viewer<br/>• Touch Image Markup / Annotation<br/>• Interactive 3D STL Mesh Viewer<br/>• Git Diff & Review Comment Queue<br/>• ask_user / Plan Approval Banner"]
    end

    subgraph Desktop["Windows Desktop Host (remote-agent)"]
        Bridge["Remote Agent Bridge Server (Node.js / TypeScript)<br/>• LAN HTTP + WebSocket Server (0.0.0.0:4321)<br/>• QR Code Pairing & Bearer Token Auth<br/>• Artifact & Image Indexer + Range Streamer<br/>• Review Batch & Annotated Image Stager"]
        
        subgraph Engines["Dual Execution & State Engines"]
            AppWS["Desktop App WS Bridge<br/>ws://127.0.0.1:ws.port/?token=ws.token"]
            SDK["@github/copilot-sdk Engine<br/>CopilotClient (Fallback / Headless)"]
            StateWatcher["Session State & SQLite Reader<br/>• ~/.copilot/session-state/*/events.jsonl<br/>• ~/.copilot/session-state/*/files/**<br/>• ~/.copilot/data.db & session.db"]
        end

        subgraph LocalEnv["Desktop Native Environment & MCPs"]
            TauriApp["GitHub Copilot Desktop (github.exe)"]
            CopilotCLI["copilot.exe --server --stdio"]
            LocalMCPs["Configured Local MCP Servers<br/>(~/.copilot/mcp-config.json)"]
            Worktrees["Local Git Worktrees & Build Outputs"]
        end
    end

    UI <-->|"Wi-Fi LAN / HTTPS WAN / Tailscale"| Bridge
    Bridge <--> AppWS
    Bridge <--> SDK
    Bridge --> StateWatcher
    AppWS <--> TauriApp
    TauriApp <--> CopilotCLI
    SDK <--> CopilotCLI
    CopilotCLI <--> LocalMCPs
    CopilotCLI <--> Worktrees
```

---

## 4. Core Subsystems

### 4.1 Desktop App WebSocket Bridge (`DesktopAppBridge`)
- Automatically discovers `~/.copilot/run/ws.port` and `~/.copilot/run/ws.token`.
- Maintains a persistent, auto-reconnecting WebSocket connection to `github.exe`.
- Forwards `workspace_list`, `user_input_request`, `exit_plan_mode_request`, and `session_state_result` messages to connected mobile clients. Session events reach phones in summarized form (see 4.1.1).
- Executes mobile-initiated actions directly inside the Desktop App:
  - **Send Prompt / Comment**: `send_message` with `delivery_mode: "immediate"` (steers active session at next turn boundary) or `"enqueue"` (waits for current turn to finish).
  - **Send Annotated Images / Camera Photos**: Writes base64 image uploads from mobile to `~/.copilot/attachments/remote-agent/<session-id>/<timestamp>.png` and attaches them via `attachments: [{ type: "file", path }]`.
  - **Answer Blocked Questions**: `respond_to_user_input` (`session_id`, `request_id`, `answer`, `was_freeform`).
  - **Approve / Reject Plans**: `respond_to_exit_plan_mode` (`session_id`, `request_id`, `approved`, `feedback`, `selected_action`).
  - **Switch Mode / Model / Abort**: `set_session_mode`, `set_session_model`, `abort_session`. Stop waits for a matching root `session.idle`; a successful WebSocket write or a sub-agent's idle event is not confirmation.

#### 4.1.1 Live progress to phones
The desktop emits megabytes of events a minute (token deltas, Fusion `assistant.fusion_phase_activity` ticks, shell output). Phones get a summary instead of the raw stream:
- **Watch**: a phone sends `{ type: "watch", sessionId }` for the session it shows and immediately receives that session's current `session_live` state. Phones that never send `watch` keep receiving events for every session.
- **`session_live`**: `LiveActivityTracker` folds root-agent events (`assistant.message_delta`/`reasoning_delta`, whole `model.message`/`assistant.reasoning`, `assistant.intent`, Fusion phases) into one snapshot per session: `{ intent, phase, content, reasoning, textSeq }`. Updates go out at most every 350 ms, include text only when it changed, and are ordered by `seq` so phones drop stale ones. `live: null` means the turn ended.
- **Compact `session_event`**: only events a phone reacts to (messages, turn boundaries, tool start/complete, idle/error/abort, sub-agent lifecycle, title/model changes, compaction start/complete) are forwarded. Each carries only short scalar fields, and the phone refetches session detail for content. Slash commands (`GET/POST /api/sessions/:id/commands`) use the desktop's `list_session_commands` and `execute_session_command`; a command's printed reply arrives only as an ephemeral `assistant.message` tagged with its `commandRequestId`, so the bridge collects it for the HTTP response.
- **Backpressure**: sockets with more than 2 MB buffered skip live frames rather than queue more.
- **Busy status**: root `session.idle`/turn events update the session's running state at once, and the sessions list is pushed as `sessions_updated` (coalesced over 250 ms).
- **Refresh budget**: session files and event logs change continuously while agents work. These changes mark cached session lists, counts and details stale instead of discarding them. A stale entry is rebuilt no sooner than five times its last build time: at least 1 s, at most 10 s for lists and 1.5–15 s for details. Clients get a trailing `sessions_updated` or `session_file_updated` notice so they still converge. Event-only changes reuse the last walk of `files/`. File changes re-walk it, reusing path resolutions whose size and modification time the walk's own `stat` confirms. Background index scans announce a session only when its agent counts or pending permissions change. List refreshes check a session's `events.jsonl` only after the watcher reports a change, or every 15 s as a safety check. Cached file counts are rescanned when stale (at most every 5 s; a list built with counts still waiting stays stale and requests a trailing refresh), or after a jittered 5 min safety TTL so sessions do not all expire together. Transcript-image directories are re-indexed at most every 10 s. The event index is persisted at most every 15 s. Explicit actions such as a model, mode or creation change still invalidate the list at once.
- Session detail responses include the current `streaming` snapshot and `liveSeq`. JSON bodies over 8 KB are gzip-compressed for clients that accept it.

#### 4.1.2 Remote session creation

`SessionCreationService` coordinates native desktop creation without writing to the desktop database or sending a kickoff prompt:
- `GET /api/creation-options` reads the desktop's registered local repositories/folders, project storage location and configured GitHub accounts.
- `POST /api/session-creations` accepts a client-generated UUID `requestId`, `kind` (`chat` or `project`), a name, a required `permissionMode` (`manual` or `allow-all`), and project-source fields. It returns an operation immediately; `GET /api/session-creations/:id` provides progress and the resulting `sessionId`.
- Blank projects create a new, non-existing child directory under the desktop storage root, then use `init_project_from_path`. Clone and existing-folder registration use `create_project_from_clone` and `create_project_from_folder`.
- Repository sessions use `create_worktree_workspace`; folder sessions use `create_folder_workspace`. The bridge waits for workspace readiness, not just `workspace_create_accepted`, before issuing `create_session`. Standalone chats use `create_session` with the native `general_chat` type and app-managed working directory.
- `create_session` carries `permission_mode` with `permission_mode_inherited: false`, as the desktop's own explicit creation does. Without it the runtime starts in its default mode (often `manual`), which then propagates to every session and agent that session starts. After creation, `ensureSessionPermissionMode` reads the enforced mode and applies the requested one if the runtime started otherwise. If that can't be confirmed, the operation still completes, with a `warning` the phone shows.
- Model choices, MCP loading, account handling and repository trust remain owned by the desktop. The existing composer configures and sends the first prompt after the confirmed session is opened.

#### 4.1.3 Native permission approvals

- `permission.requested` / `permission.completed` events drive a per-request pending set. A request lives only as long as the runtime that raised it, so the session's own `session.start` or `session.shutdown` clears the set (the app re-asks in the new runtime, under a new request ID, and no longer knows the old one). `session.resume` doesn't: a resumed runtime can log its first request just before the resume. The incremental event index persists unresolved requests separately from the bounded conversation/metadata windows; hook-resolved requests are not presented. Session details also replay the recent log tail so newly raised requests appear before background indexing finishes.
- Agent mode is separate from permission approval. Mode changes use native `set_session_mode` and wait for a matching `session_mode_changed.new_mode` or `session_mode_result.mode`; `session_state_result.mode` also refreshes observed state. The companion never writes the desktop's mode database column. Confirmed native modes override lagging list/detail snapshots until reconnect, and `session_mode_updated` keeps phone controls current. Normal message sends omit mode; an explicitly supplied legacy message mode must be confirmed before the message is dispatched. Client mode-request revisions discard stale reads, and model rollback never restores a mode.
- Authenticated session list/detail responses expose `pendingPermissions` and a first-request `awaitingPermission` compatibility field. Compact permission event notifications refresh the mobile action panel and badges, including requests from sub-agents.
- `POST /api/sessions/:id/respond-permission` requires an exact pending request ID and an explicit approval boolean, verifies fresh history, and prevents duplicate submissions. The optional `scope` defaults to `once`; one-time decisions use `respond_to_permission` with `approve-once` or `reject` and wait for the matching native `approved` or `denied-interactively-by-user` completion. Sub-agent and child-execution requests are answered on the session that emitted them.
- Session list/detail responses derive `canApproveWritesForSession` from the native write prompt's explicit `canOfferSessionApproval` capability, including requests loaded from older indexes. The separate phone disclosure explains the broad, session-only write scope before its approval button is available. `approved: true, scope: "session"` is accepted only for a fresh, eligible write request. The server constructs `approval: { kind: "write" }` itself, sends `approve-for-session`, and requires `approved-for-session` with a matching write approval. Arbitrary client rule payloads, unsupported scopes and denied requests are rejected. The native rule is not a file/repository path restriction, does not approve shell or MCP tools, and is not a persistent location rule.
- Disconnects, rejection and missing or mismatched confirmation remain visible errors; there is no synthetic user message, agent-mode change, permission-mode change, or automatic standing-approval fallback.
- Atomic receipts in `~/.copilot/remote-agent-cache/creation/` deduplicate matching requests, including across bridge restarts. An unfinished receipt after restart is reported as interrupted; it is never blindly replayed. Partial resources remain intact and their known IDs/paths are returned.
- All routes use the existing authentication and peer proxy. The browser retains the pending request per desktop and polls in short requests, so repository cloning does not depend on one long-lived WAN HTTP response.

#### 4.1.4 Tool-permission modes

- Tool-permission mode (`manual` / `assisted` / `allow-all`) is independent of agent mode. Autopilot cannot ask the user, so with an effective `manual` mode the runtime denies every tool request (`denied-no-approval-rule-and-could-not-request-from-user`).
- The bridge tracks each session's `{effective, requested?, available}` from `command_result` replies, `session_permission_mode_changed` (whose `permission_mode` is only the request; only `effective_permission_mode` counts as enforced) and `session_permission_projection` (ordered by `incarnation`/`revision`; stale revisions are ignored). State is cleared on disconnect.
- `GET /api/sessions/:id/permission-mode` sends native `get_session_permission_mode`. `POST` accepts exactly `{ mode }` and sends `set_session_auto_approve { auto_approve: mode === "allow-all", permission_mode }`, the same request as the desktop picker. It succeeds only when the desktop reports `mode` as enforced. Concurrent changes and modes the desktop doesn't offer return 409; refusals and mismatches return 502 with the last known state; disconnected returns 503; unknown sessions return 404.
- List/detail responses include `permissionMode` when known. A detail request for a session whose mode is unknown queries it in the background (at most every 30 s per session); changes are pushed to clients as `session_permission_updated`. The phone shows a **Tools** pill, which becomes a leading warning when Autopilot is combined with an effective `manual` mode.
- Nothing changes permission mode automatically; every change comes from an explicit creation choice or **Tools** action.

#### 4.1.5 Repository trust

- Repository trust is independent of both agent mode and tool-permission mode. Native enforcement holds untrusted repositories at `manual`, even when `allow-all` is requested. Session creation and permission changes never grant repository trust.
- `GET /api/sessions/:id/repository-trust` reads `list_projects { prefer_hydrated: true }`, waits for a hydrated project list and requires the local host's explicit `hasTrustGrant`. The unhydrated list can misleadingly report `absent`. Project sessions also read `get_workspace_run_config` and validate its project/workspace identity and trust key before presenting the workspace's configuration snapshot. Standalone chats return `repositoryTrust: null`.
- `POST` requires explicit `trustAllFutureChanges: true` together with the reviewed `projectId`, `workspaceId` (or null), `repositoryPath` and SHA-256. Session identity determines the native scope. The bridge serializes trust decisions per project and rereads the snapshot before sending `accept_repo_config` with `host_id: "local"` and `trust_all_future_changes: true`. It never queues or retries uncertain trust writes. Success requires a fresh native read confirming both the persistent grant and a trusted/absent snapshot.
- The phone shows the native summary as text and requires a separate checkbox/button for persistent trust across the repository's environments and future configuration, hooks and extensions. Refreshes and failures clear consent; stale replies and desktop switches cannot authorize another target. Unavailable or unreviewed trust blocks elevated permission changes, not a change back to Manual. Trust acceptance only rereads permissions; it never changes agent mode or submits a permission choice.

### 4.2 Session State Watcher & Artifact Indexer (`SessionStateStore`)
- Reads `~/.copilot/data.db` (read-only) and scans `~/.copilot/session-state/` to build a unified list of all sessions (active, idle, project worktrees, and general chats).
- Parses `events.jsonl` into structured conversation turns (`user.message`, `assistant.message`, `reasoningText`, `toolRequests`, `toolResults`, `usage`, sub-agent calls, and pending `ask_user` / `exit_plan_mode` states).
- Watches active `events.jsonl` files for byte-offset incremental tailing so even if a session runs outside `github.exe`, mobile clients receive real-time events.
- **Deep Artifact Discovery**:
  1. Recursively scans `~/.copilot/session-state/<id>/files/` and `checkpoints/`.
  2. Extracts file paths referenced in `events.jsonl` tool calls (`view`, `create`, `edit`, `powershell`, and MCP tool calls) and assistant messages (e.g., `.png` screenshots/renders, `.stl` meshes, or `.apk`/`.exe` binaries written into workspace folders).
  3. Scans recent modified/untracked media and document files in the session's workspace worktree.
  4. Validates all artifact paths against an allowlist of root directories (`~/.copilot/` and the user's configured project/worktree roots) before serving them over HTTP.

### 4.3 `@github/copilot-sdk` Standalone Fallback (`CopilotSdkEngine`)
- Dynamically loads `@github/copilot-sdk` from `%LOCALAPPDATA%\Programs\GitHub Copilot\copilot-sdk`.
- With current Windows Desktop SDKs, uses the `copilot-runtime.exe` matching the SDK's declared CLI build under `%LOCALAPPDATA%\copilot-sdk\cli`. The independent CLI on `PATH` can speak a different protocol. An explicit `COPILOT_CLI_PATH` takes precedence. If the paired runtime is absent, the bridge uses the installed CLI (`PATH` or WinGet) when available.
- Uses the SDK's `forSpawnedStdio` factory with `mode: "coding-agent"` and the `runtime` option; older SDKs use `forStdio` and `connection`.
- When a target session is not managed by a running `github.exe` instance (or if `github.exe` is closed), uses `CopilotClient` to `resumeSession(sessionId)` with `~/.copilot/mcp-config.json` MCP servers enabled.

### 4.4 Mobile Companion PWA (Android-First Web Client)
- **Zero-Friction Pairing**:
  - Server prints LAN URLs and a scannable QR code on startup, and exposes a `/pair` screen on desktop.
  - Scanning the QR code on Android opens `http://<desktop-lan-ip>:4321/?token=<pairing-token>`, stores the token in `localStorage` + `HttpOnly` cookie, and strips it from the URL bar.
- **Mobile-Optimized Views**:
  1. **Sessions List**: Live status badges (`Running / Busy`, `Needs Input`, `Plan Review`, `Idle`), project/branch badges, token/context meter, and dynamically discovered Desktop MCP server indicators from `~/.copilot/mcp-config.json`.
  2. **Live Conversation & Tool Stream**:
     - Renders Markdown, code blocks, and collapsible reasoning traces.
     - Displays compact, expandable **MCP & Tool Call Pills** (`powershell`, `view`, `edit`, and any configured MCP server tools).
     - **Inline Visual Cards**: Automatically embeds clickable image previews and 3D `.stl` preview cards directly inside the chat turn whenever a tool call or message references or generates a file!
     - **Interactive Prompt & Plan Banner**: When a session is waiting on `ask_user` or plan approval, presents one-tap choice buttons or freeform reply right above the composer.
  3. **Artifacts & 3D/Media Gallery**:
     - Category filters: `All`, `Images`, `3D / CAD (.stl)`, `Docs (.md)`, `Data / Code`.
     - **Interactive 3D STL Viewer**: WebGL2 draws the full mesh with a depth buffer; a software depth buffer provides the same visibility on WebViews without WebGL2. The viewer supports touch orbit, pinch-to-zoom, pan, wireframe overlay, and shaded snapshots.
     - **Image Lightbox & Touch Annotation Studio**: Pinch-zoom image viewer with a built-in drawing canvas (freehand pen, arrow, rectangle, text label, color picker). Tap **"Send Markup to Copilot"** to rasterize the annotated image and send it with your comment directly into the Desktop session!
     - **Press-and-hold image menu**: A 500 ms hold on any image (moving more than 10 px cancels it) opens Copy / Save / Share. The page downloads the image itself and passes the bytes to the Android app's `AndroidNative.saveImage` / `copyImage` / `shareImage` bridge as base64 (up to 40 MB). That works the same over LAN, WAN, the TLS relay, peer desktops and in-page `blob:` snapshots. Saving uses MediaStore (`Pictures/Copilot Remote`). Copy and share hand other apps a `content://` URI from the non-exported `SharedImageProvider`, which serves read-only files from the app cache and removes them after a day. Without the bridge (older app or a browser), the menu falls back to the desktop's `download=1` link or the browser's clipboard, download and share APIs.
  4. **Git Diff & Review Comment Queue**:
     - Inspect modified files and unified diffs in the session's worktree.
     - Tap any diff line or artifact to add a **Review Comment** to a persistent mobile review batch (or save directly to Desktop `inline_review_comments`).
     - Tap **"Send Review Feedback (N)"** to format all queued comments with file/line/artifact context and dispatch them as a single steering turn to the Desktop agent.

---

## 5. Security & WAN Evolution Roadmap

### Phase 1: Local Network (LAN) — Implemented
- **Network Binding**: Listens on `0.0.0.0:4321` (configurable via `PORT` / `HOST`).
- **Authentication**: 256-bit random bearer token persisted in `~/.copilot/remote-agent-auth.json`. Required on all `/api/*` HTTP endpoints and `/ws` WebSocket upgrades.
- **Path Traversal Protection**: Artifact serving (`GET /api/sessions/:id/artifact`) resolves canonical real paths and strictly enforces that the file resides within `~/.copilot/session-state`, `~/.copilot/attachments`, or a registered workspace/project directory from `data.db`.

### Phase 2: Wide Area Network (WAN) & Single-Port TLS Multiplexing — Implemented
- **Single-Port HTTP + HTTPS Multiplexer (`src/server.ts` + `src/tls.ts`)**:
  - A raw TCP front listener (`net.createServer`) on port `4321` inspects the first byte of each incoming connection:
    - `0x16` (TLS ClientHello) is piped to the internal `https.Server` (`~/.copilot/tls/cert.pem` & `key.pem`, supporting publicly trusted Let's Encrypt certificates as well as auto-generated fallback certs).
    - All other bytes (`G`, `P`, `O`, `D`, `H` HTTP methods) are piped to the internal `http.Server`.
  - Both `https://<wan-domain>:4321` (`wss://`) and `http://<lan-ip>:4321` (`ws://`) operate simultaneously on port `4321`.
- **Option A: Built-In 1-Click Cloudflare HTTPS Tunnel (`src/wan-tunnel.ts`)**:
  - Automatically downloads `cloudflared.exe` (`~/.copilot/bin/cloudflared.exe`) and spawns `cloudflared tunnel --url http://127.0.0.1:4321`.
  - Never bypasses token authentication when proxy headers (`CF-Connecting-IP`, `X-Forwarded-For`, `X-Forwarded-Proto`) are present.
- **Option B: Direct Router Port-Forwarding + Dynamic DNS + Hairpin NAT**:
  - Forwarding TCP `4321 -> <desktop-lan-ip>:4321` with Hairpin NAT allows the exact same `https://remote.example.com:4321` URL to work seamlessly on both home Wi-Fi and cellular 5G.
- **Option C: Overlay Mesh VPN (Tailscale / WireGuard)**:
  - Automatically detects `100.x.y.z` Tailscale IPv4 addresses and includes them in `/api/pair-info`.

---

## 5.5 Performance, Isolation & Multi-Desktop Architecture

1. **Strict Per-Session Artifact Isolation (`isPathOwnedBySession`)**:
   - Every artifact discovered from `files/`, `checkpoints/`, or `events.jsonl` tool references is validated against the owning session's `~/.copilot/session-state/<id>`, `~/.copilot/attachments/remote-agent/<id>`, or that session's dedicated worktree `cwd`. Artifacts from other sessions never bleed across sessions.
2. **Large `events.jsonl` Fast-Path & In-Memory Caching**:
   - `getSessionConversationAndArtifacts()` skips multi-megabyte non-conversation records (`session.binary_asset`, `hook.start`, `hook.end`, `session.usage_record`) prior to `JSON.parse()`, parsing 30+ MB session logs in ~80ms cold and `0ms` warm via `sessionDetailCache` keyed by `(eventsSize, eventsMtimeMs)`.
   - The background event index reads binary image envelopes without decoding their base64 bodies. For an open gallery, the bridge matches restored `files/transcript-images` copies by content SHA-256, deduplicates them, and ranks them by the original event time. Their cache filenames and filesystem dates are not image identities or recording times.
   - On the client (`src/public/app.js`), Frame-1 `localStorage` hydration + background prefetching of top sessions (`schedulePrefetchTopSessions`) makes switching sessions instantaneous.
3. **Multi-Desktop & Multi-Account Support**:
   - Reads configured GitHub accounts (`accounts` table in `~/.copilot/data.db`) and tags each session with its `@accountLogin`.
   - Stores peer desktop hosts in `~/.copilot/remote-agent-peers.json` (`GET/POST/DELETE /api/peers`) and renders a 1-tap `#hostSwitcherStrip` in the mobile drawer.
4. **Full Model / Reasoning / Context Switching & Interrupted Prompt Recovery**:
   - `POST /api/sessions/:id/config` dispatches `set_session_model` / `set_session_mode`; Desktop owns persistence. A model change still in progress after 50 seconds returns HTTP 202 with `switching: true`. The bridge keeps the request correlated for up to ten minutes, reports the eventual verdict over WebSocket, and exposes `pendingModel` on session detail.
   - `src/model-catalog.ts` normalizes each catalog model's `billing.tokenPrices` (credits per `batchSize` tokens) into `pricing` tiers of per-1M-token rates (`input`, `cachedInput`, `cacheWrite`, `output`; a long-context tier only when its rates differ, split at `maxPromptTokens` or legacy `contextMax`). Session catalogs override account-wide pricing only when they publish `tokenPrices`. The phone's AI credit rates view renders these tiers in credits or USD, with no client-side price list.
   - When answering an `ask_user` or `exit_plan_mode` prompt on a session that was previously interrupted or idle, `POST /api/sessions/:id/respond-input` and `respond-plan` automatically dispatch `send_message` alongside `respond_to_user_input` so the interrupted session wakes up and resumes immediately with the user's answer.
5. **Live UI Hot-Reload & Asset Versioning**:
   - Computes a content SHA-1 (`uiVersion`) across `src/public/{index.html,styles.css,app.js}`, injects `?v=<uiVersion>` into served HTML with `Cache-Control: no-store`, and broadcasts `{ type: "ui_reload", uiVersion }` over WebSocket whenever `src/public/` files are updated.

---

## 6. Multi-Machine & Remote Compute Server Topology

When operating across multiple machines—such as a primary interactive Desktop alongside one or more secondary desktops or headless compute/GPU servers—the architecture scales into a **3-Tier Hybrid Topology**:

```mermaid
flowchart LR
    Phone["📱 Android Phone / Laptop<br/>(Mobile & Web Client)<br/>• Zero local compute<br/>• Touch 3D STL & Image Markup<br/>• Rolling MFA & Push Approval"]
    
    Desktop["🖥️ Primary Desktop Node<br/>• github.exe + Remote Agent Hub<br/>• Interactive GUI MCPs & Local IDEs<br/>• LAN-to-WAN Peer Reverse Proxy"]
    
    Server["⚡ Secondary Workstation / Compute Server<br/>• Linked Peer Host (/api/peer-proxy)<br/>• Headless Copilot SDK Sessions<br/>• Optional Local LLM / Build / GPU MCPs"]

    Phone <-->|"HTTPS WAN / LAN"| Desktop
    Desktop <-->|"LAN Peer Proxy & Remote MCP"| Server
```

### Multi-Node Capabilities:
1. **Primary Desktop Hosts Interactive GUI Sessions**:
   - Interactive desktop applications and GUI-bound MCP servers remain on the primary workstation while being steerable from mobile.
2. **LAN-to-WAN Peer Reverse Proxy (`/api/peer-proxy/:peerId/*`)**:
   - Additional desktops or headless servers on the local network register with the primary desktop hub (`POST /api/peers` or `npm run join`).
   - Mobile clients connected to the primary desktop over a single WAN port (`4321`) can switch between all linked machines in one tap without requiring separate router port-forwards or TLS certificates per machine.
3. **Optional Local Model & Compute Offload**:
   - Compute-heavy or GPU-backed servers can also host custom model providers (`llama.cpp`, `vLLM`, `Ollama`) or remote HTTP/SSE MCP servers registered in `~/.copilot/mcp-config.json`.
