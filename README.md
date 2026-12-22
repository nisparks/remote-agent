# Copilot Remote Agent (`remote-agent`)

**Native Android & Web Companion for Desktop GitHub Copilot Sessions**

Monitor, inspect (high-res images, 3D `.stl` meshes, Markdown docs, and Git diffs), annotate, and steer all of your running **Desktop GitHub Copilot** sessions (`github.exe` Desktop App & `@github/copilot-sdk` CLI sessions) from your **Android Phone**, **Chromebook**, or **Secondary Laptop**—while keeping all execution, local toolchains, and configured Desktop MCP servers (`~/.copilot/mcp-config.json`, local Git worktrees) running natively on your Desktop.

---

## 🌟 Highlights & Capabilities

| Feature | What It Does |
| :--- | :--- |
| **New chats and development projects** | Start a standalone chat, a blank local Git project, a new session in an existing desktop project, a repository clone, or a folder-backed session from the phone. Execution and MCPs stay on the selected desktop. |
| **🔌 Live Desktop App & SDK Bridge** | Reconnects to GitHub Copilot Desktop's local WebSocket after a disconnect or failed handshake. When Desktop is disconnected, the SDK uses Desktop's matching runtime on Windows, or the installed `copilot` CLI if no match is available. `COPILOT_CLI_PATH` overrides this selection. Dynamically discovers your configured MCP servers from `~/.copilot/mcp-config.json` and streams live tokens, reasoning traces, tool executions, and MCP calls in real time. |
| **🔍 Transparent Native CLI Step Stream** | Mirrors the native GitHub Copilot CLI/Desktop timeline with borderless `💭 Thought`, `>_` shell, `TS`/`JS`/`PY` file view/edit, and `MCP` rows. Toggle between **Trace: Smart** (active turn expanded, older multi-step batches folded) and **Trace: Full** with 1 tap. |
| **📜 Smart Sticky Auto-Scroll** | Automatically scrolls as new tokens and tool steps stream in when you are at the bottom; pauses auto-scroll the moment you scroll up to read history and shows a floating **`↓ Latest activity`** button. |
| **⏳ Queued Steering Visibility** | Prompts sent while a session is busy (`Immediate Steer` or `Queue for Next Turn`) appear immediately in the stream as **`You • ⏳ QUEUED STEERING • WILL ADMIT AT NEXT STEP`** until admitted by the Desktop agent. |
| **✅ Delivery Confirmation** | Every message (and any answer, plan response or review batch that has to wake an idle session) waits up to 20 s for the Desktop app to confirm it took it, loading the session first if needed. If the Desktop refuses it, the phone says why and puts your text and attachments back in the composer to resend; if it doesn't answer in time, the message stays marked **Desktop hasn't confirmed this yet**. |
| **🖼️ Pinch-to-Zoom Lightbox & Touch Markup Studio** | Tap any image or CAD render to open in **🔍 Zoom / Pan Mode** (2-finger pinch-zoom up to `8×`, 1-finger pan, double-tap `2.5×`). Tap **`✏️ Annotate`** to draw freehand redlines and send the annotated PNG straight into the active Copilot session. |
| **Video, audio & published replies** | Desktop `publish_chat_update` replies retain their message, attachment titles, images, videos, documents, comparison images and links in the Stream. Tap a video or audio card for native playback with seeking and download. MP4/WebM/MOV and MP3/WAV/M4A/OGG/FLAC are recognized; actual playback depends on the device's codecs. New files take priority in large galleries. |
| **Desktop Panels** | The **Panels** tab shows open editor files, browser links, text-based canvases, and read-only widgets. Editor files use the same media, Markdown, image, STL and document viewers as artifacts. Canvas events refresh the phone and open panels are recovered from Desktop's persisted state after reconnect. |
| **Full Desktop window view** | **Panels → View Copilot Desktop window** displays opt-in, read-only window snapshots, including custom canvases, browser previews, terminals, diagrams and any other UI currently visible in Copilot. Captures only the connected GitHub Copilot window, never the screen or another application. No clicks/keys are forwarded. |
| **🧊 Interactive 3D `.stl` CAD Viewer** | View binary and ASCII STL files with all facets intact. Drag to orbit, use two fingers to zoom and pan, or tap **Reset View** to fit the whole part. Wireframe and snapshot annotation are available. Dimensions are in the file's native units (STL does not specify units). |
| **📲 1-Tap Over-The-Air `.apk` / `.exe` Updates** | Automatically indexes build outputs (`releases/`, `app/build/outputs/apk/`) per session and renders **`⬇ INSTALL APK`** cards inline in chat and in the Artifacts tab. |
| **🎛️ Full Model, Reasoning & Context Control** | The composer's model picker mirrors the desktop app's own: the **Copilot Fusion** toggle and effort levels (`Standard` / `High` / `Max`), individual models, reasoning efforts, and long-context windows come live from the desktop app for each session (`GET /api/sessions/:id/models`), so new models appear without an update. Switch them, plus Execution Mode (`Interactive`, `Plan`, `Autopilot`), from the mobile composer bar (`POST /api/sessions/:id/config`). |
| **📊 Monthly Copilot Quota & Session Telemetry** | Displays live monthly GitHub Copilot Premium Interactions quota (`% remaining`, used vs. entitlement, reset date) and per-session token/AIU breakdown in the **Plan & Quota** tab, drawer, and status bar. |
| **🔄 Live UI Hot-Reload & Cache-Busting** | Automatically versions `/styles.css` and `/app.js` by content SHA-1 (`?v=<uiVersion>`) and broadcasts `ui_reload` over WebSocket whenever `src/public/*` changes, plus a 1-tap `↻` Reload button in the mobile top bar. |
| **🔐 Rolling 6-Digit MFA & 1-Tap Phone Push Login** | Temporarily pair any new desktop, laptop, or Chromebook on LAN or WAN without typing a long token: enter the **6-digit RFC 6238 TOTP code** (from your paired Android app or **Google / Microsoft Authenticator**), **or** click **Request 1-Tap Approval on Paired Phone** to approve a time-limited session (`1h`, `8h`, `24h`, `30d`) with 1 tap on your phone. |
| **🖥️ Multi-Desktop & Multi-Account Switcher** | Control multiple workstations or servers (e.g., primary Windows CAD desktop + 64-core build/inference server) across multiple GitHub accounts (`@account` badges) from a single header bar. |
| **🔒 Single-Port HTTP + Let's Encrypt HTTPS** | Multiplexes both `http://` (`ws://`) and `https://` (`wss://`) on port `4321` via first-byte TLS inspection (`src/tls.ts`), supporting both local LAN Wi-Fi and encrypted WAN access. |

---

### Mobile viewing boundaries

Published files are read from the receiving session's captured Library, not a child session's original worktree. Videos stream with HTTP byte ranges (including through a peer desktop), so seeking does not download the whole file into server memory. Playback continues through conversation refreshes and stops when the viewer closes. Android inline playback uses the existing app; fullscreen playback requires the updated APK.

Native content viewers are session-specific. For anything that cannot be rendered natively, the **Full Desktop view** shows the actual Copilot window as JPEG snapshots about every two seconds. It requires the updated Windows helper and an open, non-minimized Copilot window; Windows capture errors are shown explicitly, without whole-screen fallback. It shows whichever session/panel is currently visible on Desktop, does not select a session for you, and is not smooth video streaming. Capture starts only when you tap View, pauses when the page is hidden, and stops on close or a session switch. Frames are not retained on disk after the response.

Custom extension controls, terminal input, browser login/cookie state, and widget editing remain in Desktop. Public browser links open on the phone; desktop-local URLs such as `127.0.0.1` are labelled rather than incorrectly opened on the phone (use Full Desktop view to see them). Published browser screenshots remain viewable. Unsupported or missing attachments display a notice instead of vanishing.

Markdown previews render text, tables and images; local image/link targets must stay inside the document's directory. HTML is a **script-disabled, sandboxed** preview, not an embedded app. PDF preview depends on the browser (Download is always available). Other binary/CAD formats download rather than being decoded as text. Files with unsupported codecs can be downloaded for another player.

## ⚡ 5-Minute Onboarding Guide

### Prerequisites
- **Windows 10/11 Desktop** with [GitHub Copilot Desktop](https://github.com/features/copilot) (`github.exe`) installed and signed in.
- **Node.js 22+** (for running the server from source or building).
- *(Optional for rebuilding binaries)*: .NET 8 SDK (`dotnet`) for the Windows Desktop tray app, and Android SDK Build-Tools 33 + JDK 17+ for rebuilding the Android `.apk`.

---

### Step 1: Clone & Start the Desktop Bridge

#### Option A: One-Click Windows Installer or Portable Control Center (No CLI Required)
1. Run the installer or portable app from [`releases/`](./releases):
   ```powershell
   # Install with Desktop & Start Menu shortcuts:
   .\releases\RemoteAgent-Desktop-Setup.exe

   # Or run the standalone Control Center + System Tray app directly:
   .\releases\RemoteAgentDesktop.exe
   ```
2. The Windows Control Center automatically starts the bridge server on port `4321` and displays **two side-by-side QR codes**:
   - **Left QR Code**: Pair & authenticate your phone or browser.
   - **Right QR Code**: Download and install `RemoteAgent-android.apk` onto your Android phone.

#### Option B: Run from Terminal (`npm`)
```powershell
git clone https://github.com/nisparks/remote-agent.git
cd remote-agent
npm install

# (Optional) Run the interactive 1-minute onboarding wizard (WAN mode, Windows auto-start, or multi-machine join):
npm run setup

# Start on port 4321 (prints LAN/WAN URLs + scannable ASCII QR code in terminal):
npm start

# Or start with automatic zero-config Cloudflare HTTPS WAN tunnel enabled:
npm run start:wan
```

---

### Step 2: Connect from Your Android Phone, Chromebook, or Another Computer

#### 📱 On Android (Native App or PWA)
1. **Install the Native Android App**:
   - Scan the **Download APK QR Code** in `RemoteAgentDesktop.exe`, **or** open `http://<your-desktop-lan-ip>:4321` in Chrome on your phone, tap the **QR / WAN** button in the top-right, and tap **`🤖 Download Android App (.APK)`**.
2. **Pair & Connect**:
   - Open **Copilot Remote** on your Android phone.
   - Enter your Desktop's LAN URL (e.g. `http://192.168.1.100:4321`) or WAN HTTPS URL and your **Pairing Token** (found in `~/.copilot/remote-agent-auth.json` or the Desktop Control Center), or simply scan the **Pairing QR Code** with your phone's camera!
   - Once paired, your token and last-verified endpoint are persisted on-device for **0ms instant startup** and automatic wake-up reconnection.

#### 💻 On a Chromebook, MacBook, or Secondary PC
No installation is needed—the full companion UI runs in any modern browser:
1. Open the pairing URL shown in the Desktop Control Center or terminal:
   ```text
   https://<your-wan-domain>:4321/?token=<YOUR_PAIRING_TOKEN>
   # or on local Wi-Fi:
   http://<your-desktop-lan-ip>:4321/?token=<YOUR_PAIRING_TOKEN>
   ```
2. The server validates your token, stores an authenticated session cookie + `localStorage` token, and strips `?token=` from the address bar so your URL stays clean.
3. *(Optional)* On Chromebook/Chrome, click the **Install icon (`⊕`)** in the address bar to install **Copilot Remote Agent** as a standalone desktop window.

---

### Start a New Chat or Project

Open the sessions drawer and tap **+ New chat or project**. Select the desktop first if you have more than one paired.

- **Standalone chat** creates a fresh chat with the desktop's tools and MCPs.
- **Blank local Git project** creates a new folder under the desktop Copilot app's configured project storage location and initializes Git. It does not publish a GitHub repository or overwrite an existing folder.
- **Existing desktop project** starts a new isolated worktree for a repository, or another folder session for a folder-backed project.
- **Clone a repository** accepts `owner/repo` or an HTTPS repository URL, using the selected desktop account and credentials. Embedded credentials in URLs are not accepted.
- **Existing desktop folder** opens an absolute path on the desktop, not a folder on your phone.

Every new session also needs a **Tool permissions** choice:

- **Always ask**: every tool, file and URL request waits for your approval. Autopilot can't ask, so it rejects those requests.
- **Approve all**: tool, file and URL requests are approved without asking. Unattended Autopilot needs this.

The choice applies to the session and to the sessions and agents it starts. The phone remembers your last choice but never picks one for you. After creation, the bridge confirms the mode the desktop actually enforces. If it can't, the session still opens with a warning to check **Tools** before using Autopilot.

Repository trust is a separate prerequisite: an untrusted repository forces **Always ask** even when **Approve all** was requested. Creating a session never grants repository trust. Use the explicit trust review in **Tools** if you want to grant it.

After creation, the new session opens automatically. Choose the model, reasoning level and execution mode in the normal composer, then send your first message. No prompt runs merely because you created a session.

Creation continues on the desktop if you close the dialog or lose connectivity. Reopen **New** to check the same request; retries do not create duplicates. If the bridge restarts mid-creation, it reports an interrupted result and any known project/workspace path instead of automatically recreating it. Existing files are left intact on failure. The GitHub Copilot desktop app must be running; creation uses its native session lifecycle rather than the SDK fallback.

### Step 3: Set Up Remote WAN Access (Control from Anywhere on 5G / LTE)

`remote-agent` supports three WAN modes (all configurable in the GUI Installer `RemoteAgent-Desktop-Setup.exe`, `npm run setup`, or the in-app `⚙️` modal):

| WAN Mode | Router Port Forward Needed? | Permanent Across Unattended Reboots? | Best For |
| :--- | :--- | :--- | :--- |
| **1. Cloudflare Quick Tunnel (`trycloudflare.com`)** | **No** (outbound tunnel) | **No** (URL rotates if PC reboots while away; auto-syncs when on home Wi-Fi) | Instant 1-click testing with zero router/account setup |
| **2. Tailscale / WireGuard VPN (`100.x.y.z`)** | **No** (peer-to-peer mesh) | **Yes** (`100.x.y.z` IP never changes) | Zero-router permanent access across all devices |
| **3. Custom Domain / Dynamic DNS + Port `4321`** | **Yes** (1 rule on router for Primary PC; 0 rules for additional PCs via `/api/peer-proxy`) | **Yes** (permanent domain + Let's Encrypt TLS) | Fastest direct connection with no VPN or third-party tunnel |

#### Path 1: Built-In 1-Click Cloudflare HTTPS Tunnel (Zero Router Setup)
- Select **Zero-Config Cloudflare HTTPS Tunnel** in the installer (or click **Cloudflare Tunnel** in the `⚙️` modal, or run `npm run start:wan`).
- `remote-agent` downloads Cloudflare's official standalone `cloudflared.exe` on demand to `~/.copilot/bin/cloudflared.exe` (nothing is bundled unless enabled) and opens an outbound HTTPS/WSS tunnel.
- *Persistence Note*: Free Quick Tunnels (`*.trycloudflare.com`) require no account, but generate a new URL if the PC reboots while you are away on 5G. (If you have a free Cloudflare account, you can set `"cloudflareTunnelToken"` in `~/.copilot/remote-agent-wan.json` for a permanent subdomain.)

#### Path 2: Custom Domain / Dynamic DNS + Let's Encrypt TLS + Router Port Forwarding (Permanent Direct WAN)
1. **Router Port-Forwarding**: On your router, forward external **TCP port `4321` → `<your-desktop-lan-ip>:4321`**. Reserve that LAN IP in your router's DHCP settings so it never changes.
   - **Dual-NIC backup route (optional):** If your desktop has both Wi-Fi and Ethernet, reserve an IP for each adapter, forward `4321 → <wifi-ip>:4321` and `4322 → <ethernet-ip>:4321`. The Android app automatically falls back to `https://remote.example.com:4322` (WAN port + 1) and to every LAN address the desktop reports, so losing one adapter doesn't drop the connection.
2. **Enable Hairpin NAT (NAT Loopback)**: Enable Hairpin NAT on your router so the exact same `https://remote.example.com:4321` URL works seamlessly whether your phone is on 5G cellular or home Wi-Fi.
3. **Windows Firewall**: Click **🛡️ Allow LAN Firewall** in `RemoteAgentDesktop.exe` (or check the Firewall box in the installer) to allow inbound TCP port `4321`.
4. **TLS Certificate**: Place your Let's Encrypt certificate (`fullchain.pem` → `~/.copilot/tls/cert.pem`) and private key (`privkey.pem` → `~/.copilot/tls/key.pem`) in `~/.copilot/tls/`. *(If none is present, `src/tls.ts` generates a fallback ECDSA certificate on startup.)*
5. Because `src/server.ts` uses a single-port TCP first-byte multiplexer (`0x16` TLS ClientHello → `httpsServer`, otherwise → `httpServer`), **both** `https://remote.example.com:4321` and `http://192.168.1.x:4321` work simultaneously on port `4321`!

#### Path 3: Tailscale / WireGuard Mesh VPN
- Install [Tailscale](https://tailscale.com/) on your Desktop and Android phone.
- `remote-agent` automatically detects `100.x.y.z` Tailscale interfaces and lists them in the Pairing modal with zero router configuration.

---

### Step 4: Controlling Multiple Desktops & Multiple GitHub Accounts

If you run GitHub Copilot across multiple machines (for example, a primary Windows CAD workstation and a secondary desktop or 64-core server, with either the same or different GitHub accounts):
1. Clone and start `remote-agent` on the second machine (`npm start` or `RemoteAgentDesktop.exe`).
2. **Link both machines in one step (Bi-Directional Auto-Discovery)**:
   - **From the CLI on Machine #2**: Run `npm run join -- "<Primary_Machine_Pairing_URL>"`
   - **Or from the Mobile/Web UI**: Open the **Sessions Drawer (`☰`)**, tap **`+ Desktop`**, and paste the second machine's **Pairing URL** (`http://192.168.x.x:4321/?token=...` or `https://.../?token=...`).
3. `remote-agent` automatically queries the second machine's `/api/status`, discovers its hostname, `@github-account`, LAN URL, and WAN URL, and **registers both machines with each other**.
4. **Automatic LAN-to-WAN Hub Reverse Proxy (`/api/peer-proxy/:peerId/*`)**:
   - You only need **one** machine exposed to the WAN (via your router's port `4321` or Cloudflare Tunnel).
   - Every additional desktop or server on your local network can stay on **Local LAN Mode (`http://192.168.x.x:4321`)**: when you tap that machine's pill in the mobile drawer while on 5G WAN, your primary desktop transparently reverse-proxies all API calls, artifacts, images, 3D `.stl` models, and steering prompts to the second desktop over your local network with **zero extra router ports or TLS certs required**.

### Step 5: Auto-Start, Reliability & Unattended Reboot Recovery

1. **Install as an always-on runtime (recommended)**:
   ```powershell
   npm install
   npm run build:desktop
   npm run deploy:local
   ```
   - `deploy:local` copies the bridge to `%LOCALAPPDATA%\CopilotRemoteAgent\runtime`, points the `CopilotRemoteAgent` login entry (`HKCU\...\Run`) at it, and starts the tray app through the recovery scheduled task. Running from a stable folder means deleting or archiving a clone/worktree never takes the bridge offline. Starting through Task Scheduler means the bridge does not die with the shell that deployed it (Copilot agent shells run children in a kill-on-close job). Re-run it after pulling updates.
2. **One supervisor, no duplicates**:
   - Deployment installs a per-user recovery task that relaunches a missing tray supervisor within one minute while signed in. It has no execution time limit and does not stop on battery power. **Quit Copilot Remote Agent** pauses recovery; manually launching the app resumes it. Supervisor starts, exits, and errors, and the bridge's exit codes, are recorded in `~\.copilot\logs\remote-agent-supervisor.log`.
   - If the tray app is launched inside a kill-on-close job (for example from a Copilot agent shell), it hands off to the recovery task and exits, so the supervisor outlives that shell.
   - `RemoteAgentDesktop.exe` is the only process that starts the bridge server. It is single-instance, checks `/api/health` every 5 seconds, restarts the server only after ~20 seconds of failed checks (with backoff), and never starts a second server while another process owns port `4321`.
   - When it starts, it also launches `github.exe` (GitHub Copilot Desktop) if it is not already running.
3. **Finish setup: replace old admin servers + sign in after Windows Update restarts (UAC)**:
   - Right-click the tray icon → **`Finish setup: replace old admin server & enable restart sign-in (UAC)...`**, or run `scripts\enable-update-auto-signin.ps1` from an Administrator PowerShell. This removes legacy `CopilotRemoteAgent-*` scheduled tasks (and any orphaned server they started) from older versions that could hold the port or start competing servers, then enables Windows ARSO + `RestartApps` so the tray app (and bridge) come back after unattended reboots.
   - If an older server started with administrator rights is still holding port 4321, the tray app shows a notification; click it and approve the prompt to switch to the updated server.
4. **Diagnosing disconnects**:
   - The server logs startups, crashes, event-loop stalls (with the request routes that preceded them), requests that take a second or longer to handle (`slow request`, with method, path and duration), memory (`rssMB`, `heapMB`, `externalMB`, `arrayBuffersMB` every 10 minutes), and WebSocket connects/disconnects (never tokens) to `~\.copilot\logs\remote-agent-server.log` (rotated at 5 MB). Fatal Node.js errors that bypass that log, such as running out of memory, write a diagnostic report to `~\.copilot\logs\node-reports`.
   - Requests from internet (non-LAN) clients go to `~\.copilot\remote-agent-access.log` (paths only, never tokens), along with connection-level failures that never reach HTTP: TLS handshake errors, secure connections closed without a request, and connections that send nothing. Use it to tell "the phone never reached the desktop" apart from "it connected but something failed".
   - The phone/web app shows a banner while reconnecting and retries with backoff; the Android app prefers the remote HTTPS URL (which also works at home via your router's hairpin NAT) so it does not reload when you move between Wi-Fi and cellular.
   - Some networks (often business or guest Wi-Fi) reset or stall the browser engine's TLS connections while letting other apps through. When the Android app can reach an endpoint but the page fails to load directly (or shows nothing for 15 seconds), or the loaded page's live connection stays down for 20 seconds (or keeps dropping right after connecting), it reloads through a built-in loopback relay (`http://127.0.0.1:47321`) that carries the page over the app's own certificate- and hostname-verified TLS connection. If a relayed load fails, the next attempt goes direct again.
   - Downloads started inside the Android app (for example the **INSTALL APK** artifact card) use Android's download service instead of the browser, so app updates arrive intact on those networks too. They land in **Downloads**; open the file there to install it. Downloads from a home-LAN address still open in the browser.

---

## 📱 Mobile UI & Gesture Reference

- **Portrait-First Header**: Tap the session title at the top of the screen (or `☰`) to open the **Sessions Drawer**, grouped into **Project Folders** (with child/forked sessions indented beneath their parent) and **General Chats**.
- **Collapsing sub-sessions**: In **Group: Folders**, tap `▾` beside a parent to hide all of its nested sessions. Tap `▸ N` to show them again. A collapsed parent shows `⚠ N` when hidden sessions are waiting for permission, input, or plan approval, and a blue edge when the open session is inside it. **Collapse all sub-sessions** / **Expand all sub-sessions** at the top of the list acts on every group. Collapsed groups are saved with your pins, so they persist across reloads and devices. Search still finds hidden sessions.
- **Child chats and sub-agents**: In a parent session, the bar above the stream lists child chats and task agents together, most recently updated first. Tap **Active (N)** to jump straight to a running agent without swiping the bar. The same picker lists other agents below; when none are running it reads **Jump to agent**. **Agents** in the status bar jumps to the timestamped list in **Plan & Quota**. Use **Main Lead** to return from a task stream or **Parent** to return from a child chat.
- **Stream Tab**:
  - Tap any `💭 Thought`, `>_` shell command, `TS`/`JS` file action, or `MCP` row to inspect full reasoning text, JSON arguments, and command output.
  - Tap **`Trace: Smart / Full`** above the composer to toggle between auto-folding older step batches and expanding every step in the session.
  - Scroll up anytime without losing your place; tap **`↓ Latest activity`** to snap back to the bottom.
- **Composer**: **Enter/Return** adds a new line. Send with the send button, or **Ctrl+Enter** (**⌘+Enter** on Mac).
- **Slash commands**: type **/** in the composer to list the session's commands, then tap one or keep typing (arrow keys and Tab also work). Sending `/name args` runs it through the desktop app the way its own composer does, waiting for the current turn to end if Copilot is busy.
  - The phone offers the runtime commands the desktop composer runs (`/compact`, `/init`, `/chronicle`, `/review`, `/security-review`, `/blame`, `/rubber-duck`), read-only reports (`/context`, `/usage`, `/env`, `/list-dirs`) and the session's skills. A report's output opens in a sheet. Commands that change what the desktop app manages (model, mode, permissions, name, directories) use the phone's own controls instead.
  - If the command list fails to load, the phone keeps your draft instead of sending a command as chat. Resolve any pending permission request or reconnect Desktop, then tap **Retry** to reload the list or **Send** to try the draft again.
  - File paths and names that aren't in the session's command list are sent as ordinary messages.
  - A finished compaction appears in the transcript as **Conversation compacted · 620K → 107K tokens**.
- **Artifacts**: Times are local to your device. **Published** is when Copilot shared a captured file; **Recorded** is when an image first appeared as a transcript asset. Restoring a session doesn't make those artifacts new. If the original event time is unavailable, the card omits the date rather than showing the cache's write time. Other files show **Modified**, their last write time on disk.
- **Image Lightbox & Markup**:
  - Opens in **🔍 Zoom / Pan Mode** by default (2-finger pinch-zoom, 1-finger drag, double-tap `2.5×`).
  - Tap **`✏️ Annotate`** to draw redline feedback on the image and send it directly to Copilot or add it to your Review Queue.
- **Copy, Save or Share an Image**: press and hold any image for about half a second. This works on stream thumbnails, the Artifacts gallery, images inside documents, the full-screen viewer (in zoom/pan mode, not while annotating) and **Full Desktop view** snapshots. The menu offers **Copy image**, **Save image** and **Share image…**.
  - In the Android app (1.3.0 or newer), **Save image** puts the original file in **Pictures › Copilot Remote** (non-gallery formats such as SVG go to **Download › Copilot Remote**). **Copy image** puts it on the clipboard so you can paste it into other apps, and **Share image…** opens Android's share sheet. Nothing opens in the browser, and no storage permission is needed (Android 10 or newer).
  - Older app versions show **Get the update** in the menu and hide **Copy image**, because the old app's web view can't put images on the clipboard; until you update, **Save image** uses the desktop download link as before. In a browser, the menu uses the browser's clipboard, download and share features where available.
- **Android Back-Swipe Gesture**:
  - Swiping back from the edge of your Android screen cleanly closes any open image menu, image lightbox, 3D `.stl` viewer, document viewer, QR modal, or session drawer before exiting the app.
- **Stop** (in the header) stops the current conversation turn. **Stopping…** waits for Desktop to report that session idle. If confirmation fails, the phone shows an error rather than assuming the turn ended. The **Active** agent count is separate: it includes background work and child sessions, not failed tasks.
- **Model Picker** (below the composer):
  - Uses the desktop's live per-session model catalog, including availability, policy reasons, Fusion levels, reasoning efforts, and context choices. Session-published values override account-wide cached details; only omitted details are inherited. There are no model-specific allowlists or effort overrides.
  - Refreshes on catalog notifications, when an option control receives focus, on reconnect, and periodically while the phone is connected and visible. Older in-flight responses cannot replace newer offerings or another desktop's catalog. Each switch is checked against freshly requested session capabilities, including changes queued during a turn.
  - **Featured**, **More models**, and **Disabled models** are organized from catalog metadata and desktop preferences. These sections are a best-effort presentation, not a copy of the desktop's private UI implementation: exact grouping/order and future UI-only overrides cannot be guaranteed by the catalog API.
  - Turn on **Copilot Fusion** to reveal **Effort level**. Its levels (currently **Standard**, **High**, **Max**) are whatever the session publishes, including unavailable ones (disabled, with the reason); levels the desktop hides are listed only while in use. These are routing tiers, not individual models' reasoning settings.
  - Turn Fusion off to return to the last individual model and its effort/context settings selected in this mobile view, or else the desktop's most recently used model. Choices are kept separate for each session and desktop. Sessions without Fusion retain plain **Auto**.
  - The effort picker shows only published efforts, labelled as on the desktop (e.g. **Extra High**). The context picker uses explicit supported context tiers when supplied, otherwise the available pricing windows (e.g. `200K` / `1M context`). New identifiers are retained rather than dropped. Switching models keeps the closest supported effort and respects explicit or remembered context choices. Otherwise, a long-context conversation stays on long context when it exceeds the new model's default window, fits the long window, and both windows have the same published token rates.
  - If the desktop cannot confirm the catalog, **Cached options** is shown and model changes are refused until capabilities can be refreshed. Retired current selections remain visible as disabled placeholders, not available choices.
  - Switches made from the phone don't update the desktop's recent-models list.
  - The level picker shows **Level?** when the desktop app hasn't recorded the session's level (it doesn't record level-only changes); pick a level to set it.
  - Changes made while Copilot is mid-turn are held and shown with a dashed outline and **Applies after this turn**; they take effect when the turn ends (a steer joins the current turn, so it doesn't end it), and the newest choice wins.
  - **Switching model…** means Desktop is still loading the session or confirming the change. The requested model stays visible, and **Send** keeps your draft instead of sending it to the previous model. If Desktop declines the change, the phone shows its reason.
  - When account policy supplies the model, the desktop leaves a new session's model unset and Copilot starts on **Auto** with the first message. Until then the session shows **Auto**, and any model chosen (Auto included) is sent in one step, so the first turn already uses it. A session without turns is never treated as mid-turn, even while its first log writes make it look running, so choices made before the first message apply immediately.
  - Turning on Fusion while long context is on first switches the current model back to its standard window, because Copilot refuses routing levels with long context. If the session is busy, both steps run once the turn ends.
  - If the conversation is too large for the chosen model (e.g. a 620K-token conversation and a 229K model), the choice waits and shows **Next message compacts first** with a **Compact now** button. Tap **Compact now** or send `/compact` to compact the conversation now; the model changes as soon as it fits. Alternatively, your next message compacts it first, then the model changes and the message runs, as in the desktop app.
  - Compacting a large conversation can take several minutes, especially on a local model, which does the compacting itself. Meanwhile the picker shows **Compacting conversation…** and the desktop holds your messages, which show **Runs once the conversation is compacted**. Choosing the same model again sends nothing, and a different choice waits until the desktop has answered. A second change sent while the desktop is still working would reload the session after the first and drop the message it had just released.
  - If the desktop app ever reports that it is "waiting to confirm an earlier model change", that session won't accept changes or messages until the GitHub Copilot app is restarted on the desktop.
- **Session Modes**: changing **Interactive / Plan / Autopilot** waits for the desktop to confirm the mode. The selector stays locked while confirmation is pending; failures remain visible rather than being saved directly into the desktop database. Ordinary messages do not resend the dropdown's mode, and stale refreshes or failed model changes cannot restore an older selection. A later mode change made by the desktop or a coordinator still takes precedence; selecting Autopilot does not approve tools.
- **Tool Permissions**: the **Tools** pill in the session status bar shows the permission mode the desktop enforces (**Always ask**, **Approve all**, or **Assisted** where the desktop offers it). Tap it to change the mode. The change is the same request as the desktop's own permission picker, and the phone shows it only after the desktop confirms the enforced mode.
  - Agent mode and tool permissions are separate. In **Autopilot** with **Always ask**, every tool request is rejected, so the pill turns into a leading **Always ask · blocks Autopilot** warning. Switching to Autopilot in that state shows the same warning.
  - **Assisted** is experimental and is not a security boundary.
  - Sessions started by the desktop or a coordinator inherit their creator's mode. To fix a coordinator whose children keep stopping for approval, change the coordinator and each existing child.
  - Mismatches (requested but not enforced), conflicts and disconnects stay visible as errors. The companion never switches to Approve all on its own.
- **Repository Trust**: open **Tools** to see whether the desktop trusts the session's repository. An untrusted repository overrides your requested tool-permission mode and forces **Always ask**.
  - Review the displayed repository path and current configuration, check **I trust this repository and its future changes**, then tap **Trust repository and future changes** only if you accept that scope. This is persistent, repository-wide trust: current and future configuration, hooks and extensions can run code without review across its environments. It is not a one-time tool approval; revoking app trust does not revoke plugin or MCP server folder trust.
  - The phone rechecks the exact repository, workspace and configuration hash before submitting the desktop's native trust action. Changed snapshots require another review and a new explicit consent; acceptance is never retried automatically.
  - Trust does not submit a tool-permission change. After confirmation, inspect **Desktop enforces** and, if needed, select **Approve all** and tap **Apply**. You do not need to switch to Interactive just to review or grant repository trust.
- **Native Permission Approvals**: sessions with unanswered tool permissions show a **Permission** badge and an action panel above the composer. Review the command, path or tool arguments (and expandable full details), then choose **Approve once** or **Deny** for each request.
  - File-write requests show the target filename directly and provide a **Proposed file changes** section containing the native diff, or the proposed contents when no diff is supplied.
  - When the native write prompt supports it, expand **Session-wide file-write approval** and explicitly choose **Allow file writes for this session** to avoid approving each later file separately. This native rule covers file writes for the rest of that session, not only the displayed file or repository. It does not approve shell commands or MCP tools, persist for other sessions, or change the agent mode; native policy restrictions still apply. The companion does not expose persistent location approvals.
  - Pending requests survive reconnects and bridge restarts, including multiple requests raised in parallel. Only native permission lifecycle events create or dismiss these controls; an agent saying it needs permission does not.
  - Responses are checked against fresh session history and remain pending until the desktop confirms the exact decision and scope. Stale, duplicate, unsupported, disconnected and unconfirmed responses show an error rather than pretending approval succeeded. **Approve once** never creates a standing rule; only the separate session-wide choice does. Neither sends a steering prompt or switches the permission mode to allow-all.
  - Sub-agent requests (including those owned by a child execution session) are answered like the desktop's own prompt does: on the session that emitted the request, with the explicit decision you chose.
  - Autopilot is not permission approval. If the native runtime immediately denies an action with `denied-no-approval-rule-and-could-not-request-from-user`, that request is already resolved and cannot be approved afterward. Switch the affected session to **Interactive** and request a fresh native prompt; review and answer it before continuing. The companion never converts a completed denial into an approvable request or changes permission policy automatically. Alternatively, change the session to **Approve all** from **Tools** if you want Autopilot to run unattended.
- **AI Credit Rates**: tap the tag icon in the composer toolbar, **View rates** in the **Plan & Quota** tab, or **AI credit rates per model** on the drawer's quota card.
  - Lists input, cached input, cache write and output rates per 1M tokens for each model, taken from the desktop's live catalog (`billing.tokenPrices` in `GET /api/models` / `GET /api/sessions/:id/models`). Nothing is hardcoded, so new models and price changes appear automatically.
  - Models with different long-prompt pricing show both tiers (e.g. `≤ 200K` / `> 200K`). Copilot Fusion / Auto has no fixed rate: its card lists the available levels and any active discounts.
  - Toggle between AI credits and USD (1 credit = $0.01). Unavailable models are listed with their reason. [GitHub's pricing reference](https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing) is linked for billing details.

---

## 🛠️ Building & Testing from Source

```powershell
# 1. Type-check TypeScript
npm run build

# 2. Rebuild signed Android APK (outputs releases/RemoteAgent-android.apk)
npm run build:apk

# 3. Rebuild Windows Desktop Control Center & Installer (outputs releases/*.exe)
npm run build:desktop

# 4. Run the integration test suite (12 end-to-end tests)
npm test
```

See [`ARCHITECTURE.md`](./ARCHITECTURE.md) for deep technical details on the loopback WebSocket protocol, SQLite schemas, artifact ownership isolation, and multi-tier server offload architecture.
