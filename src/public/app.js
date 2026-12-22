// Copilot Remote Agent — Android Mobile Companion PWA Client

const state = {
  token: "",
  activePeerId: null,
  hubHostname: null,
  hubPeerHosts: [],
  hostStatus: null,
  sessions: [],
  activeSessionId: null,
  activeSession: null,
  turns: [],
  artifacts: [],
  subAgents: [],
  detachedShells: [],
  activeSubAgentId: null,
  activeDetachedShellId: null,
  todos: [],
  reviews: [],
  diff: null,
  streaming: null,
  streamingSeq: 0,
  pendingSteering: [],
  revealedTimestampTurnIds: new Set(),
  sessionCache: new Map(),
  uiPrefs: (() => {
    try {
      const saved = JSON.parse(localStorage.getItem("ra_ui_prefs_v1") || "null");
      if (saved && typeof saved === "object") {
        return {
          pinnedSessionIds: Array.isArray(saved.pinnedSessionIds) ? saved.pinnedSessionIds : [],
          sessionOrderIds: Array.isArray(saved.sessionOrderIds) ? saved.sessionOrderIds : [],
          collapsedParentIds: Array.isArray(saved.collapsedParentIds) ? saved.collapsedParentIds : [],
          groupBy: saved.groupBy || "project",
          sortBy: saved.sortBy || "custom",
        };
      }
    } catch {}
    return {
      pinnedSessionIds: [],
      sessionOrderIds: [],
      collapsedParentIds: [],
      groupBy: "project",
      sortBy: "custom",
    };
  })(),
  overlayDepth: 0,
  stickToBottom: true,
  expandAllTrace: localStorage.getItem("ra_expand_all_trace") === "1",
  uiVersion: null,
  activeTab: "stream",
  artifactFilter: "all",
  stagedAttachments: [],
  ws: null,
  // Image viewer & annotation state
  currentImageArtifact: null,
  baseImageObj: null,
  imageMode: "view",
  imgZoom: 1.0,
  imgPanX: 0,
  imgPanY: 0,
  imgBaseW: 320,
  imgBaseH: 240,
  imgFillWidthZoom: 1.0,
  strokes: [],
  currentStroke: null,
  // 3D STL state
  stlMesh: null,
  stlRotationX: -0.65,
  stlRotationZ: 0.6,
  stlZoom: 1.0,
  stlPanX: 0,
  stlPanY: 0,
  stlWireframe: false,
  currentStlArtifact: null,
  currentDocArtifact: null,
  canvases: [],
  widgets: [],
  panelsError: null,
  desktopView: null,
};

  // Token & API Helpers
async function initTokenFromUrl() {
  const existingToken = (localStorage.getItem("ra_token") || "").trim();
  const params = new URLSearchParams(window.location.search);
  const urlToken = (params.get("token") || "").trim();
  if (urlToken) {
    params.delete("token");
    const cleanUrl =
      window.location.pathname + (params.toString() ? `?${params.toString()}` : "");
    window.history.replaceState({}, "", cleanUrl);

    // If user entered a 6-digit MFA code in the Android app or URL, exchange it for a 30-day session token
    if (/^\d{6}$/.test(urlToken.replace(/[\s-]/g, ""))) {
      try {
        const r = await fetch("/api/auth/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: urlToken, durationHours: 720, label: "Paired Device" }),
        });
        const d = await r.json();
        if (r.ok && d.token) {
          localStorage.setItem("ra_token", d.token);
          state.token = d.token;
          if (window.AndroidNative && typeof window.AndroidNative.syncEndpoints === "function") {
            const lan = localStorage.getItem("ra_lan_url") || "";
            const wan = localStorage.getItem("ra_wan_url") || "";
            window.AndroidNative.syncEndpoints(lan, wan, d.token);
          }
          return;
        }
      } catch {}
      // If the 6-digit code in the URL was expired from an earlier launch, keep any existing valid token!
      if (existingToken) {
        state.token = existingToken;
        return;
      }
    }

    // If localStorage already has a different token (e.g. a 30-day tmp_ token), check if urlToken is actually valid before overwriting
    if (existingToken && existingToken !== urlToken) {
      try {
        const checkUrl = await fetch("/api/health", {
          headers: { Authorization: `Bearer ${urlToken}` },
        });
        const checkData = await checkUrl.json();
        if (!checkData.authenticated) {
          const checkExisting = await fetch("/api/health", {
            headers: { Authorization: `Bearer ${existingToken}` },
          });
          const existingData = await checkExisting.json();
          if (existingData.authenticated) {
            state.token = existingToken;
            if (window.AndroidNative && typeof window.AndroidNative.syncEndpoints === "function") {
              const lan = localStorage.getItem("ra_lan_url") || "";
              const wan = localStorage.getItem("ra_wan_url") || "";
              window.AndroidNative.syncEndpoints(lan, wan, existingToken);
            }
            return;
          }
        }
      } catch {}
    }

    localStorage.setItem("ra_token", urlToken);
    state.token = urlToken;
  } else {
    state.token = existingToken;
  }
}

function resolvePeerPath(url) {
  if (
    state.activePeerId &&
    url.startsWith("/api/") &&
    !url.startsWith("/api/peers") &&
    !url.startsWith("/api/pair-info") &&
    !url.startsWith("/api/wan/") &&
    !url.startsWith("/api/auth/") &&
    !url.startsWith("/api/peer-proxy/")
  ) {
    return `/api/peer-proxy/${encodeURIComponent(state.activePeerId)}${url}`;
  }
  return url;
}

function withTokenUrl(url) {
  const routed = resolvePeerPath(url);
  const parsed = new URL(routed, window.location.href);
  if (parsed.host !== window.location.host || !["http:", "https:", "ws:", "wss:"].includes(parsed.protocol)) return routed;
  if (!state.token) return routed;
  const sep = routed.includes("?") ? "&" : "?";
  return `${routed}${sep}token=${encodeURIComponent(state.token)}`;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function apiFetch(path, options = {}) {
  const routedPath = resolvePeerPath(path);
  const { timeoutMs = 15_000, ...fetchOptions } = options;
  const headers = {
    ...(fetchOptions.headers || {}),
  };
  if (state.token) {
    headers["Authorization"] = `Bearer ${state.token}`;
  }
  if (fetchOptions.body && typeof fetchOptions.body === "object") {
    headers["Content-Type"] = "application/json";
    fetchOptions.body = JSON.stringify(fetchOptions.body);
  }
  let res;
  try {
    // Requests on a dead mobile connection can otherwise hang for minutes after a network switch.
    res = await fetchWithTimeout(routedPath, { ...fetchOptions, headers }, timeoutMs);
  } catch (err) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      setConnectionState("reconnecting");
      reconnectNow("request-failed");
    }
    throw new Error(
      err && err.name === "AbortError"
        ? "The desktop took too long to respond. Check your connection and try again."
        : "Can't reach your desktop right now. Reconnecting…"
    );
  }
  if (res.status === 401) {
    setConnectionState("auth");
    openQrModal(true);
    throw new Error("Unauthorized — please scan the pairing QR code or enter your token.");
  }
  const data = await res.json();
  if (!res.ok) {
    const error = new Error(data.error || `HTTP ${res.status}`);
    error.status = res.status;
    error.data = data;
    throw error;
  }
  return data;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderMarkdown(rawText, artifact = null) {
  if (!rawText) return "";
  const codeBlocks = [];
  let text = String(rawText).replace(/```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g, (_m, lang, code) => {
    const idx = codeBlocks.length;
    const cleanLang = escapeHtml(lang || "code");
    const escapedCode = escapeHtml(code.replace(/\n$/, ""));
    codeBlocks.push(
      `<div class="code-block-wrap"><div class="code-block-header"><span>${cleanLang}</span></div><pre><code>${escapedCode}</code></pre></div>`
    );
    return `@@CODE_BLOCK_${idx}@@`;
  });

  const media = [];
  text = text.replace(/(!?)\[([^\]]*)\]\((?:<([^>]+)>|([^\s)]+))\)/g, (match, image, title, quoted, plain) => {
    const target = quoted || plain;
    const external = safeContentUrl(target);
    let url = external;
    if (!url && artifact && !/^[a-z][a-z\d+.-]*:/i.test(target) && !target.startsWith("//")) {
      url = withTokenUrl(`${artifact.url}&relative=${encodeURIComponent(target)}`);
    }
    if (!url) return match;
    const html = image
      ? `<img class="document-image" src="${escapeHtml(url)}" alt="${escapeHtml(title)}" loading="lazy" referrerpolicy="no-referrer" />`
      : `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(title)}</a>`;
    media.push(html);
    return `@@DOCUMENT_MEDIA_${media.length - 1}@@`;
  });
  text = escapeHtml(text);

  // Inline code
  text = text.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  // Bold & Italic
  text = text.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, "$1<em>$2</em>");

  // Process lines for headings, tables & lists
  const lines = text.split(/\r?\n/);
  const out = [];
  let inList = false;
  let tableRows = [];

  const flushTable = () => {
    if (tableRows.length === 0) return;
    if (tableRows.length >= 2 && /^[\s|:-]+$/.test(tableRows[1].replace(/\|/g, ""))) {
      const parseCells = (row) =>
        row
          .trim()
          .replace(/^\||\|$/g, "")
          .split("|")
          .map((c) => c.trim());
      const headers = parseCells(tableRows[0]);
      const bodyRows = tableRows.slice(2).map(parseCells);
      out.push(
        `<div class="table-wrap"><table><thead><tr>${headers
          .map((h) => `<th>${h}</th>`)
          .join("")}</tr></thead><tbody>${bodyRows
          .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`)
          .join("")}</tbody></table></div>`
      );
    } else {
      for (const r of tableRows) out.push(`<p>${r}</p>`);
    }
    tableRows = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length > 2) {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
      tableRows.push(trimmed);
      continue;
    } else if (tableRows.length > 0) {
      flushTable();
    }

    if (/^@@CODE_BLOCK_\d+@@$/.test(trimmed)) {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
      out.push(trimmed);
      continue;
    }
    const hMatch = line.match(/^(#{1,4})\s+(.*)$/);
    if (hMatch) {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
      const level = hMatch[1].length;
      out.push(`<h${level}>${hMatch[2]}</h${level}>`);
      continue;
    }
    const liMatch = line.match(/^\s*[-*]\s+(.*)$/);
    if (liMatch) {
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      out.push(`<li>${liMatch[1]}</li>`);
      continue;
    }
    if (inList) {
      out.push("</ul>");
      inList = false;
    }
    if (!trimmed) {
      out.push("<div style='height:6px'></div>");
    } else {
      out.push(`<p>${line}</p>`);
    }
  }
  if (tableRows.length > 0) flushTable();
  if (inList) out.push("</ul>");

  let result = out.join("");
  result = result.replace(/@@DOCUMENT_MEDIA_(\d+)@@/g, (_m, i) => media[Number(i)] || "");
  result = result.replace(/@@CODE_BLOCK_(\d+)@@/g, (_m, i) => codeBlocks[Number(i)] || "");
  return result;
}

function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTimeAgo(iso) {
  if (!iso) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return "just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

function formatShortClockTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const isToday =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const timeStr = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (isToday) return timeStr;
  const dateStr = d.toLocaleDateString([], { month: "short", day: "numeric" });
  return `${dateStr}, ${timeStr}`;
}

function formatFullMessageTimestamp(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const isToday =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const timeStr = d.toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
  const datePart = isToday
    ? "Today"
    : d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  const rel = formatTimeAgo(iso);
  return `${datePart} at ${timeStr}${rel ? ` · ${rel}` : ""}`;
}

// --- WebSocket Live Connection, Heartbeat & Reconnect State Machine ---
const conn = {
  state: "connecting", // connecting | online | reconnecting | offline | auth
  attempt: 0,
  reconnectTimer: null,
  heartbeatTimer: null,
  pongTimer: null,
  openTimer: null,
  offlineSince: 0,
  nextRetryAt: 0,
  serverStartedAt: null,
  hadSuccessfulConnection: false,
  needsFullRefresh: false,
};

function setConnectionState(next) {
  if (next === "online") {
    conn.offlineSince = 0;
  } else if (!conn.offlineSince) {
    conn.offlineSince = Date.now();
  }
  if (conn.state === next) {
    renderConnectionBanner();
    return;
  }
  conn.state = next;
  renderConnectionBanner();
  updateHostBanner();
  try {
    if (window.AndroidNative && typeof window.AndroidNative.reportConnectionState === "function") {
      window.AndroidNative.reportConnectionState(next);
    }
  } catch {}
}

let connectionBannerTicker = null;
function renderConnectionBanner() {
  const banner = document.getElementById("connectionBanner");
  if (!banner) return;
  const showFor = ["reconnecting", "offline", "auth"];
  if (!showFor.includes(conn.state) || (conn.state === "reconnecting" && Date.now() - conn.offlineSince < 2500)) {
    banner.hidden = true;
    if (conn.state === "reconnecting" && !connectionBannerTicker) {
      connectionBannerTicker = setInterval(renderConnectionBanner, 1000);
    }
    if (conn.state === "online" && connectionBannerTicker) {
      clearInterval(connectionBannerTicker);
      connectionBannerTicker = null;
    }
    return;
  }
  if (!connectionBannerTicker) connectionBannerTicker = setInterval(renderConnectionBanner, 1000);
  const secs = Math.max(0, Math.ceil((conn.nextRetryAt - Date.now()) / 1000));
  let text = "Reconnecting to your desktop…";
  if (conn.state === "offline") {
    text = secs > 0 ? `Desktop unreachable — retrying in ${secs}s` : "Desktop unreachable — retrying…";
  } else if (conn.state === "auth") {
    text = "This device needs to be paired again";
  }
  banner.className = `connection-banner ${conn.state}`;
  banner.innerHTML = `<span class="connection-banner-dot"></span><span>${escapeHtml(text)}</span>${
    conn.state === "auth"
      ? '<button type="button" class="btn btn-sm" data-conn-action="pair">Pair</button>'
      : '<button type="button" class="btn btn-sm" data-conn-action="retry">Retry now</button>'
  }`;
  banner.hidden = false;
  banner.querySelector("[data-conn-action]")?.addEventListener("click", (e) => {
    const action = e.currentTarget.getAttribute("data-conn-action");
    if (action === "pair") {
      openQrModal(true);
    } else {
      reconnectNow("manual");
    }
  });
}

function clearSocketTimers() {
  for (const key of ["heartbeatTimer", "pongTimer", "openTimer"]) {
    if (conn[key]) {
      clearTimeout(conn[key]);
      clearInterval(conn[key]);
      conn[key] = null;
    }
  }
}

function scheduleReconnect() {
  if (conn.reconnectTimer) clearTimeout(conn.reconnectTimer);
  // Exponential backoff with jitter: 1s, 2s, 4s ... capped at 20s so mobile recovery stays quick.
  const base = Math.min(20_000, 1000 * 2 ** Math.min(conn.attempt, 5));
  const delay = Math.round(base * (0.75 + Math.random() * 0.5));
  conn.attempt += 1;
  conn.nextRetryAt = Date.now() + delay;
  conn.reconnectTimer = setTimeout(() => {
    conn.reconnectTimer = null;
    connectWebSocket();
  }, delay);
  renderConnectionBanner();
}

function reconnectNow(reason) {
  conn.attempt = 0;
  if (conn.reconnectTimer) {
    clearTimeout(conn.reconnectTimer);
    conn.reconnectTimer = null;
  }
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    // The socket may be half-open after sleep or a network switch; verify it with a quick ping.
    sendHeartbeat(5000);
    return;
  }
  connectWebSocket(true, reason);
}

function sendHeartbeat(timeoutMs = 10_000) {
  const ws = state.ws;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (document.visibilityState !== "hidden") {
    void loadModelCatalog();
    void loadSessionModelCatalog(state.activeSessionId);
  }
  try {
    ws.send(JSON.stringify({ type: "ping" }));
  } catch {
    return;
  }
  if (conn.pongTimer) clearTimeout(conn.pongTimer);
  conn.pongTimer = setTimeout(() => {
    conn.pongTimer = null;
    if (state.ws === ws) {
      // A dead link may never finish the close handshake (Chromium waits up to 60s for it), so
      // abandon this socket and open a fresh one right away instead of waiting for onclose.
      connectWebSocket(true);
    }
  }, timeoutMs);
}

async function probeServerAfterDisconnect() {
  try {
    const headers = state.token ? { Authorization: `Bearer ${state.token}` } : {};
    const res = await fetchWithTimeout(resolvePeerPath("/api/health"), { headers }, 6000);
    if (!res.ok) return "unreachable";
    const data = await res.json();
    return data.authenticated ? "reachable" : "auth";
  } catch {
    return "unreachable";
  }
}

let refreshAfterReconnectTimer = null;
function refreshAfterReconnect() {
  if (refreshAfterReconnectTimer) clearTimeout(refreshAfterReconnectTimer);
  refreshAfterReconnectTimer = setTimeout(() => {
    refreshAfterReconnectTimer = null;
    loadHostStatus();
    void loadModelCatalog(true);
    void loadSessionModelCatalog(state.activeSessionId, true);
    loadSessionsList(!state.activeSessionId);
    if (state.activeSessionId) {
      loadSessionDetail(state.activeSessionId, state.stickToBottom);
    }
  }, 150);
}

function connectWebSocket(force = false) {
  if (
    !force &&
    state.ws &&
    (state.ws.readyState === WebSocket.CONNECTING || state.ws.readyState === WebSocket.OPEN)
  ) {
    return;
  }
  if (state.ws) {
    const old = state.ws;
    state.ws = null;
    old.onopen = old.onmessage = old.onclose = old.onerror = null;
    try {
      old.close();
    } catch {}
  }
  clearSocketTimers();
  if (conn.state !== "auth") {
    setConnectionState(conn.hadSuccessfulConnection ? "reconnecting" : "connecting");
  }

  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = withTokenUrl(`${proto}//${window.location.host}/ws`);
  let ws;
  try {
    ws = new WebSocket(wsUrl);
  } catch {
    scheduleReconnect();
    return;
  }
  state.ws = ws;

  // A connect attempt on a dead mobile network can hang for minutes; fail fast and retry instead.
  conn.openTimer = setTimeout(() => {
    if (state.ws === ws && ws.readyState === WebSocket.CONNECTING) {
      try {
        ws.close();
      } catch {}
    }
  }, 10_000);

  ws.onopen = () => {
    if (state.ws !== ws) return;
    if (conn.openTimer) {
      clearTimeout(conn.openTimer);
      conn.openTimer = null;
    }
    const wasDisconnected = (conn.hadSuccessfulConnection && conn.state !== "online") || conn.needsFullRefresh;
    conn.needsFullRefresh = false;
    conn.attempt = 0;
    conn.hadSuccessfulConnection = true;
    setConnectionState("online");
    conn.heartbeatTimer = setInterval(() => sendHeartbeat(10_000), 15_000);
    sendWatch();
    if (wasDisconnected) refreshAfterReconnect();
  };

  ws.onmessage = (ev) => {
    if (state.ws !== ws) return;
    // Any traffic on the current socket proves the link works (e.g. after a brief offline blip).
    if (conn.state !== "online") setConnectionState("online");
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === "pong") {
        if (conn.pongTimer) {
          clearTimeout(conn.pongTimer);
          conn.pongTimer = null;
        }
        return;
      }
      handleLiveWsMessage(msg);
    } catch {}
  };

  ws.onerror = () => {
    // onclose follows and owns reconnect scheduling
  };

  ws.onclose = async () => {
    if (state.ws !== ws) return;
    state.ws = null;
    clearSocketTimers();
    if (conn.attempt >= 2) {
      // Repeated failures: distinguish an expired pairing from a network/server outage.
      const probe = await probeServerAfterDisconnect();
      // A newer attempt (Retry, network change, wake) may have started while probing; it owns the state.
      if (state.ws || conn.reconnectTimer) return;
      if (probe === "auth") {
        setConnectionState("auth");
        openQrModal(true);
        return;
      }
      setConnectionState(probe === "reachable" ? "reconnecting" : "offline");
    } else {
      setConnectionState("reconnecting");
    }
    scheduleReconnect();
  };
}

let refreshTimer = null;
let refreshDue = 0;
// Throttle, not debounce: a busy session emits events faster than any debounce window, which used to
// postpone the refresh indefinitely. A pending refresh is only ever moved earlier.
function scheduleActiveSessionRefresh(delay = 300) {
  const due = Date.now() + delay;
  if (refreshTimer && refreshDue <= due) return;
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshDue = due;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    scheduleSessionsListRefresh(0);
    if (state.activeSessionId) {
      loadSessionDetail(state.activeSessionId, false);
    }
  }, delay);
}

let listRefreshTimer = null;
let listRefreshDue = 0;
let lastListRefreshAt = 0;
// Every active session reports file writes about once a second; refetch the list at most every 1.5s.
function scheduleSessionsListRefresh(delay = 250) {
  const due = Math.max(Date.now() + delay, lastListRefreshAt + 1500);
  if (listRefreshTimer && listRefreshDue <= due) return;
  if (listRefreshTimer) clearTimeout(listRefreshTimer);
  listRefreshDue = due;
  listRefreshTimer = setTimeout(() => {
    listRefreshTimer = null;
    lastListRefreshAt = Date.now();
    loadSessionsList(false);
  }, Math.max(0, due - Date.now()));
}

/** Tells the server which session this phone has open, so it only streams that one. */
function sendWatch() {
  const ws = state.ws;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify({ type: "watch", sessionId: state.activeSessionId || "" }));
  } catch {}
}

function applyLiveUpdate(msg) {
  const seq = Number(msg.seq) || 0;
  if (seq < (state.streamingSeq || 0)) return;
  state.streamingSeq = seq;
  const live = msg.live;
  if (!live) {
    state.streaming = null;
  } else {
    const prev = state.streaming;
    const hasText = live.content !== undefined || live.reasoning !== undefined;
    if (!hasText && (prev?.textSeq || 0) !== (live.textSeq || 0)) {
      // We missed a frame that carried text (slow link); ask for a full snapshot.
      sendWatch();
    }
    state.streaming = {
      intent: live.intent || "",
      phase: live.phase || null,
      updatedAt: live.updatedAt,
      textSeq: hasText ? live.textSeq || 0 : prev?.textSeq || 0,
      content: hasText ? live.content || "" : prev?.content || "",
      reasoning: hasText ? live.reasoning || "" : prev?.reasoning || "",
    };
  }
  renderStreamingTurn();
}

function handleLiveWsMessage(msg) {
  if (msg.type === "connected" && msg.serverStartedAt) {
    // The desktop server restarted while we were away; refetch anything we may have missed.
    if (conn.serverStartedAt && conn.serverStartedAt !== msg.serverStartedAt) {
      refreshAfterReconnect();
    }
    if (conn.serverStartedAt !== msg.serverStartedAt) {
      // Live sequence numbers restart with the server.
      state.streamingSeq = 0;
    }
    conn.serverStartedAt = msg.serverStartedAt;
  }
  if (msg.type === "connected" || msg.type === "ui_reload") {
    if (msg.uiVersion) {
      if (state.uiVersion && state.uiVersion !== msg.uiVersion) {
        // Server UI assets changed — immediately hot-reload with cache-busting query!
        const url = new URL(window.location.href);
        url.searchParams.set("_v", msg.uiVersion);
        window.location.replace(url.toString());
        return;
      }
      state.uiVersion = msg.uiVersion;
    }
  }

  if (msg.type === "desktop_status") {
    if (state.hostStatus) {
      state.hostStatus.desktopAppConnected = msg.connected;
      updateHostBanner();
    }
    if (msg.connected) {
      sessionModelCatalog = null;
      void loadModelCatalog(true);
      void loadSessionModelCatalog(state.activeSessionId);
    }
  } else if (msg.type === "session_mode_updated") {
    if (typeof msg.sessionId === "string" && ["interactive", "plan", "autopilot"].includes(msg.mode)) {
      applySessionModeConfirmation(msg.sessionId, msg.mode);
      const request = sessionModeRequests.get(JSON.stringify([state.activePeerId || "", msg.sessionId]));
      if (request) request.latestMode = msg.mode;
      if (msg.sessionId === state.activeSessionId) renderSessionHeader();
      scheduleSessionsListRefresh(150);
    }
  } else if (msg.type === "session_permission_updated") {
    if (typeof msg.sessionId === "string") applyPermissionModeConfirmation(msg.sessionId, msg.permissionMode);
  } else if (msg.type === "model_switch_failed") {
    clearFailedModelSwitch(msg.sessionId);
    if (msg.sessionId === state.activeSessionId) {
      showToast(`Couldn't change the model: ${msg.error}`, "error", 8000);
      scheduleActiveSessionRefresh(300);
    }
  } else if (msg.type === "model_switch_notice") {
    sessionConfigRevision++;
    state.sessionCache.delete(msg.sessionId);
    if (msg.sessionId === state.activeSessionId) {
      showToast(msg.message, msg.applied ? "ok" : "warn", 10000);
      if (msg.applied) void loadSessionModelCatalog(state.activeSessionId, true);
      scheduleActiveSessionRefresh(300);
    }
  } else if (msg.type === "session_command") {
    // A command running in the session; /compact is the one with visible progress.
    if (msg.sessionId === state.activeSessionId && msg.commandName === "compact") {
      if (msg.phase === "started") compactingSessions.add(modelControlKey());
      else compactingSessions.delete(modelControlKey());
      renderModelCatalogStatus();
      if (msg.phase === "complete" && (msg.outcome === "failed" || msg.outcome === "canceled")) {
        showToast(msg.outcome === "failed" ? "Compacting the conversation failed." : "Compaction was cancelled.", "warn", 8000);
      }
      scheduleActiveSessionRefresh(300);
    }
  } else if (msg.type === "models_updated") {
    // The desktop's offering changed (models, levels, or policy): redraw from the server's fresh copy.
    modelCatalogLoadedAt = 0;
    void loadModelCatalog(true);
    if (state.activeSessionId && (!msg.sessionId || msg.sessionId === state.activeSessionId)) {
      if (sessionModelCatalog) sessionModelCatalog.loadedAt = 0;
      void loadSessionModelCatalog(state.activeSessionId, true);
    }
  } else if (msg.type === "wan_status") {
    if (state.hostStatus && msg.wan) {
      state.hostStatus.wan = msg.wan;
      updateHostBanner();
    }
    if (document.getElementById("qrModal")?.classList.contains("open")) {
      refreshQrModalInfo();
    }
  } else if (msg.type === "login_approval_request" && msg.request) {
    renderLoginApprovalBanner(msg.request);
  } else if (msg.type === "login_approval_resolved") {
    const banner = document.getElementById("loginApprovalBanner");
    if (banner) {
      banner.style.display = "none";
      banner.innerHTML = "";
    }
  } else if (msg.type === "ui_prefs_updated" && msg.uiPrefs) {
    state.uiPrefs = msg.uiPrefs;
    localStorage.setItem("ra_ui_prefs_v1", JSON.stringify(state.uiPrefs));
    syncArrangeSelects();
    renderSessionsList();
  } else if (msg.type === "sessions_updated") {
    scheduleSessionsListRefresh(150);
    if (state.activeSession?.pendingModel?.switching) scheduleActiveSessionRefresh(300);
  } else if (msg.type === "steering_queued") {
    if (msg.sessionId === state.activeSessionId && msg.steeringItem) {
      const exists = state.pendingSteering.some((x) => x.id === msg.steeringItem.id || x.prompt === msg.steeringItem.prompt);
      if (!exists) {
        state.pendingSteering.push(msg.steeringItem);
        renderTurns(true);
      }
    }
  } else if (msg.type === "steering_failed" || msg.type === "steering_unconfirmed" || msg.type === "steering_held") {
    if (msg.sessionId === state.activeSessionId) {
      if (msg.type === "steering_failed") {
        state.pendingSteering = state.pendingSteering.filter((x) => x.id !== msg.steeringItemId);
      } else {
        const item = state.pendingSteering.find((x) => x.id === msg.steeringItemId);
        if (item && msg.type === "steering_held") item.waitsForCompaction = true;
        else if (item) item.unconfirmed = true;
        if (msg.type === "steering_held") {
          compactingSessions.add(modelControlKey());
          renderModelCatalogStatus();
        }
      }
      renderTurns(false);
    }
  } else if (msg.type === "session_file_updated") {
    if (msg.sessionId === state.activeSessionId) {
      scheduleActiveSessionRefresh(250);
    } else {
      scheduleSessionsListRefresh();
    }
  } else if (msg.type === "session_live") {
    if (msg.sessionId === state.activeSessionId) applyLiveUpdate(msg);
  } else if (msg.type === "session_event") {
    const { sessionId, event } = msg;
    if (event?.type === "permission.requested" || event?.type === "permission.completed") {
      scheduleSessionsListRefresh(150);
      if (sessionId === state.activeSessionId) scheduleActiveSessionRefresh(150);
      return;
    }
    if (sessionId !== state.activeSessionId || !event) return;
    const evType = event.type || "";
    if (evType.startsWith("session.canvas.") || evType.startsWith("session.widget.")) {
      scheduleActiveSessionRefresh(200);
      return;
    }
    if (!event.agentId && (evType === "session.compaction_start" || evType === "session.compaction_complete")) {
      if (evType === "session.compaction_start") compactingSessions.add(modelControlKey());
      else compactingSessions.delete(modelControlKey());
      renderModelCatalogStatus();
      if (evType === "session.compaction_complete" && event.data?.success === false) {
        const reason = typeof event.data.error === "string" ? event.data.error : "";
        showToast(`Compacting the conversation failed${reason ? `: ${reason}` : "."}`, "warn", 8000);
      }
      scheduleActiveSessionRefresh(300);
      return;
    }
    if (!event.agentId && evType === "session.idle" && compactingSessions.delete(modelControlKey())) {
      renderModelCatalogStatus();
    }
    if (!event.agentId && ["assistant.turn_start", "user.message", "session.idle"].includes(evType)) {
      const running = evType !== "session.idle";
      const session = state.activeSession;
      if (session?.id === sessionId && session.isRunning !== running) {
        sessionConfigRevision++;
        session.isRunning = running;
        session.activityStatus = running ? "busy" : "idle";
        renderSessionHeader();
      }
    }
    if (!event.agentId && evType === "session.model_change") {
      sessionConfigRevision++;
      scheduleActiveSessionRefresh(800);
      return;
    }
    if (event.agentId) {
      // Sub-agent progress: refresh its stream at a calmer pace; it never touches the root's live card.
      if (/^(assistant\.message|assistant\.turn_end|tool\.execution_complete|subagent\.)/.test(evType)) {
        scheduleActiveSessionRefresh(1500);
      }
      return;
    }
    if (
      evType === "assistant.message" ||
      evType === "user.message" ||
      evType === "tool.execution_complete" ||
      evType === "assistant.turn_end" ||
      evType === "session.idle" ||
      evType === "session.error" ||
      evType === "abort" ||
      evType.startsWith("subagent.")
    ) {
      scheduleActiveSessionRefresh(200);
    } else if (evType === "tool.execution_start" || evType === "session.title_changed") {
      scheduleActiveSessionRefresh(800);
    }
  }
}

// --- Back Gesture / History Overlay Management ---
// The image action sheet comes first: it opens over the image viewer, so Back and Escape must close it first.
const OVERLAY_MODALS = ["imageActionSheet", "newSessionModal", "permissionModeModal", "modelRatesModal", "commandOutputModal", "imageModal", "stlModal", "docModal", "mediaModal", "qrModal"];
// Full-screen dialogs that keep focus and screen readers out of the app behind them.
const INERT_MODALS = new Set(["newSessionModal", "permissionModeModal", "modelRatesModal", "commandOutputModal"]);

function pushOverlayHistory(name) {
  state.overlayDepth += 1;
  window.history.pushState({ overlay: name, depth: state.overlayDepth }, "");
}

function closeAnyOpenOverlay() {
  for (const id of OVERLAY_MODALS) {
    const el = document.getElementById(id);
    if (el && el.classList.contains("open")) {
      el.classList.remove("open");
      releaseViewer(id);
      if (INERT_MODALS.has(id)) document.querySelector(".app-shell")?.removeAttribute("inert");
      return true;
    }
  }
  const drawer = document.getElementById("sessionsPanel");
  if (drawer && drawer.classList.contains("mobile-open")) {
    drawer.classList.remove("mobile-open");
    return true;
  }
  if (state.activeSubAgentId || state.activeDetachedShellId) {
    state.activeSubAgentId = null;
    state.activeDetachedShellId = null;
    renderAgentHierarchyBar();
    renderTurns(false);
    return true;
  }
  if (state.activeTab !== "stream") {
    document.querySelector('.view-tab[data-tab="stream"]')?.click();
    return true;
  }
  return false;
}

// Set while closeModalWithHistory drops a modal's own history entry, so that popstate closes nothing else.
let skipOverlayPopstate = false;

function closeModalWithHistory(modalId) {
  const el = document.getElementById(modalId);
  if (el && el.classList.contains("open")) {
    el.classList.remove("open");
    releaseViewer(modalId);
    if (INERT_MODALS.has(modalId)) document.querySelector(".app-shell")?.removeAttribute("inert");
    if (state.overlayDepth > 0 && window.history.state?.overlay) {
      state.overlayDepth = Math.max(0, state.overlayDepth - 1);
      skipOverlayPopstate = true;
      window.history.back();
    }
  }
}

window.addEventListener("popstate", () => {
  if (skipOverlayPopstate) {
    skipOverlayPopstate = false;
    return;
  }
  if (state.overlayDepth > 0) {
    state.overlayDepth = Math.max(0, state.overlayDepth - 1);
  }
  closeAnyOpenOverlay();
});

window.__handleAndroidBack = () => {
  return closeAnyOpenOverlay();
};

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    for (const id of OVERLAY_MODALS) {
      const el = document.getElementById(id);
      if (el && el.classList.contains("open")) {
        e.preventDefault();
        closeModalWithHistory(id);
        return;
      }
    }
    const drawer = document.getElementById("sessionsPanel");
    if (drawer && drawer.classList.contains("mobile-open")) {
      e.preventDefault();
      drawer.classList.remove("mobile-open");
    }
  }
});

// Instant resume when phone wakes up, changes networks, or switches back to the app
function ensureLiveConnectionOnWake() {
  reconnectNow("wake");
  refreshAfterReconnect();
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    ensureLiveConnectionOnWake();
  }
});
window.addEventListener("online", ensureLiveConnectionOnWake);
window.addEventListener("offline", () => setConnectionState("offline"));
window.__onAppResume = ensureLiveConnectionOnWake;
window.__onNetworkChanged = () => reconnectNow("network");

// --- Data Loading & Instant Client Cache ---
let sessionConfigRevision = 0;
let prefetchScheduled = false;
function schedulePrefetchTopSessions() {
  if (prefetchScheduled) return;
  prefetchScheduled = true;
  setTimeout(async () => {
    const candidates = state.sessions
      .filter((s) => s.id !== state.activeSessionId && !state.sessionCache.has(s.id))
      .slice(0, 3);
    for (const s of candidates) {
      // Prefetch is a nicety; never compete with the active session while reconnecting.
      if (conn.state !== "online") break;
      try {
        const peer = state.activePeerId;
        const revision = sessionConfigRevision;
        const data = await apiFetch(`/api/sessions/${encodeURIComponent(s.id)}`);
        if (state.activePeerId !== peer || sessionConfigRevision !== revision) continue;
        state.sessionCache.set(s.id, {
          ...data,
          cachedAt: Date.now(),
        });
      } catch {
        // Ignore background prefetch errors
      }
    }
  }, 1500);
}

async function loadHostStatus() {
  try {
    state.hostStatus = await apiFetch("/api/status");
    if (state.hostStatus?.uiPrefs) {
      // Merge server uiPrefs if non-empty or adopt server state
      const sp = state.hostStatus.uiPrefs;
      if (
        (sp.pinnedSessionIds && sp.pinnedSessionIds.length > 0) ||
        (sp.sessionOrderIds && sp.sessionOrderIds.length > 0) ||
        (sp.collapsedParentIds && sp.collapsedParentIds.length > 0) ||
        state.uiPrefs.pinnedSessionIds.length === 0
      ) {
        state.uiPrefs = sp;
        localStorage.setItem("ra_ui_prefs_v1", JSON.stringify(state.uiPrefs));
        syncArrangeSelects();
        renderSessionsList();
      }
    }
    if (!state.activePeerId && state.hostStatus) {
      state.hubHostname = state.hostStatus.hostname;
      state.hubPeerHosts = state.hostStatus.peerHosts || [];
    } else if (state.activePeerId && state.hubPeerHosts.length === 0) {
      try {
        const pr = await apiFetch("/api/peers");
        state.hubPeerHosts = pr.peers || [];
      } catch {}
    }
    void loadModelCatalog();
    updateHostBanner();
    renderMcpStrip();
    renderHostSwitcherStrip();
    renderQuotaDrawerCard();
    renderWorkspaceStatusBar();
    renderTodosAndMcps();
    const lan = (state.hostStatus.lanUrls && state.hostStatus.lanUrls[0]) || "";
    const wan =
      state.hostStatus.wan?.publicUrl ||
      (state.hostStatus.tailscaleUrls && state.hostStatus.tailscaleUrls[0]) ||
      "";
    if (lan) localStorage.setItem("ra_lan_url", lan);
    if (wan) localStorage.setItem("ra_wan_url", wan);
    if (window.AndroidNative && typeof window.AndroidNative.syncEndpoints === "function") {
      window.AndroidNative.syncEndpoints(lan, wan, state.token || "");
    }
    if (window.AndroidNative && typeof window.AndroidNative.syncLanAlternates === "function") {
      window.AndroidNative.syncLanAlternates((state.hostStatus.lanUrls || []).join(","));
    }
  } catch {}
}

function renderHostSwitcherStrip() {
  const strip = document.getElementById("hostSwitcherStrip");
  if (!strip || !state.hostStatus) return;

  const hs = state.hostStatus;
  const hubName = state.hubHostname || hs.hostname;
  const acctBadge = hs.primaryAccount
    ? `<span class="host-pill-acct">@${escapeHtml(hs.primaryAccount)}</span>`
    : "";

  const currentHostHtml = `
    <div class="host-pill ${!state.activePeerId ? "active" : ""} hub-host-btn" title="Primary Hub Desktop">
      <span class="status-dot online"></span>
      <span>🖥️ ${escapeHtml(hubName)}</span>
      ${!state.activePeerId ? acctBadge : ""}
    </div>
  `;

  // Merge server-saved peerHosts + localStorage saved hosts
  let localPeers = [];
  try {
    localPeers = JSON.parse(localStorage.getItem("ra_saved_hosts") || "[]");
  } catch {}
  const basePeers = state.hubPeerHosts.length > 0 ? state.hubPeerHosts : hs.peerHosts || [];
  const allPeers = [...basePeers];
  for (const lp of localPeers) {
    if (!allPeers.some((p) => p.lanUrl === lp.lanUrl)) {
      allPeers.push(lp);
    }
  }

  const peersHtml = allPeers
    .filter((p) => p.name.toLowerCase() !== hubName.toLowerCase())
    .map(
      (p) => `
      <div class="host-pill peer-host-btn ${state.activePeerId === p.id ? "active" : ""}" data-peer-id="${escapeHtml(p.id)}">
        <span>🖥️ ${escapeHtml(p.name)}</span>
        ${p.accountLogin ? `<span class="host-pill-acct">@${escapeHtml(p.accountLogin.replace(/^@/, ""))}</span>` : ""}
      </div>
    `
    )
    .join("");

  const addHostBtnHtml = `
    <button id="addPeerHostBtn" class="host-pill" style="color: var(--accent);" title="Add another Desktop or Server">+ Desktop</button>
  `;

  strip.innerHTML = currentHostHtml + peersHtml + addHostBtnHtml;

  strip.querySelector(".hub-host-btn")?.addEventListener("click", async () => {
    if (!state.activePeerId) return;
    state.activePeerId = null;
    state.activeSessionId = null;
    state.sessionCache.clear();
    await Promise.all([loadHostStatus(), loadSessionsList(true)]);
  });

  strip.querySelectorAll(".peer-host-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const peerId = btn.getAttribute("data-peer-id") || "";
      if (!peerId || state.activePeerId === peerId) return;
      state.activePeerId = peerId;
      state.activeSessionId = null;
      state.sessionCache.clear();
      await Promise.all([loadHostStatus(), loadSessionsList(true)]);
    });
  });

  document.getElementById("addPeerHostBtn")?.addEventListener("click", async () => {
    const pairingUrl = window.prompt(
      "Paste the Pairing URL from your other Desktop/Server (e.g. http://192.168.1.50:4321/?token=... or https://.../?token=...):"
    );
    if (!pairingUrl || !pairingUrl.trim()) return;

    let name = "";
    let token = "";
    if (!pairingUrl.includes("?token=")) {
      token = window.prompt("Pairing Token for that Desktop (optional if already paired):") || "";
      name = window.prompt("Machine Name (optional — auto-detected if reachable):") || "";
    }

    try {
      const res = await apiFetch("/api/peers", {
        method: "POST",
        body: {
          pairingUrl: pairingUrl.trim(),
          name: name.trim() || undefined,
          token: token.trim() || undefined,
        },
      });
      localStorage.setItem("ra_saved_hosts", JSON.stringify(res.peers || []));
      await loadHostStatus();
    } catch (err) {
      alert(`Failed to add desktop host: ${err.message}`);
    }
  });
}

let creationView = null;
let creationViewSequence = 0;

function renderCreationFields() {
  const project = document.getElementById("newSessionKind").value === "project";
  const source = document.getElementById("newProjectSource").value;
  document.getElementById("newProjectFields").hidden = !project;
  for (const [id, value] of [["newProjectExistingFields", "existing"], ["newProjectCloneFields", "clone"], ["newProjectFolderFields", "folder"]]) {
    document.getElementById(id).hidden = source !== value;
  }
  const blank = project && source === "blank";
  document.getElementById("newSessionNameLabel").textContent = blank ? "Project name" : "Name (optional)";
  document.getElementById("newSessionName").required = blank;
  document.getElementById("newSessionHelp").textContent = !project
    ? "A standalone chat with this desktop's tools and MCPs. Choose your model and send the first message after creation."
    : blank
      ? `Creates a new Git repository in ${creationView?.options?.storagePath || "the desktop's project directory"}. Nothing is published to GitHub.`
      : source === "existing"
        ? "Repositories get an isolated worktree. Folder projects use their existing folder."
        : source === "clone"
          ? "Clones to the desktop's project directory using its configured credentials, then opens an isolated worktree."
          : "Uses an existing folder on the desktop, not on your phone. No files are moved or overwritten.";
  if (!creationView?.busy) document.getElementById("createSessionBtn").textContent = project ? "Create project session" : "Create chat";
}

function creationStatus(message, error = false) {
  const status = document.getElementById("newSessionStatus");
  status.textContent = message;
  status.classList.toggle("error", error);
}

function creationStillVisible(view) {
  return creationView === view && state.activePeerId === view.peer &&
    document.getElementById("newSessionModal").classList.contains("open");
}

async function openNewSession() {
  const peer = state.activePeerId;
  const view = { peer, key: `ra_creation_v1:${peer || "local"}`, sequence: ++creationViewSequence, options: null, request: null, busy: false };
  creationView = view;
  const modal = document.getElementById("newSessionModal");
  if (!modal.classList.contains("open")) { modal.classList.add("open"); pushOverlayHistory("newSessionModal"); }
  document.querySelector(".app-shell")?.setAttribute("inert", "");
  document.getElementById("newSessionHost").textContent = `Runs on ${state.hostStatus?.hostname || "the selected desktop"}, with its tools and MCPs.`;
  document.getElementById("newSessionFields").disabled = true;
  document.getElementById("createSessionBtn").disabled = true;
  creationStatus("Loading desktop projects...");
  try {
    const saved = localStorage.getItem(view.key);
    if (saved) {
      view.request = JSON.parse(saved);
      await monitorCreation(view);
      return;
    }
    view.options = await apiFetch("/api/creation-options", { timeoutMs: 25_000 });
    if (!creationStillVisible(view)) return;
    document.getElementById("newProjectId").innerHTML = `<option value="">Choose a project</option>` +
      view.options.projects.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${escapeHtml(p.containerKind)})</option>`).join("");
    document.getElementById("newProjectAccount").innerHTML = `<option value="">Desktop default account</option>` +
      view.options.accounts.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.login)}${a.host ? ` (${escapeHtml(a.host)})` : ""}</option>`).join("");
    const rememberedPermission = localStorage.getItem(NEW_SESSION_PERMISSION_KEY);
    document.getElementById("newSessionPermissionMode").value =
      rememberedPermission === "manual" || rememberedPermission === "allow-all" ? rememberedPermission : "";
    renderNewSessionPermissionHelp();
    document.getElementById("newSessionFields").disabled = false;
    document.getElementById("createSessionBtn").disabled = false;
    creationStatus("");
    renderCreationFields();
    document.getElementById("newSessionKind").focus();
  } catch (error) {
    if (!creationStillVisible(view)) return;
    creationStatus(error.message, true);
    document.getElementById("createSessionBtn").textContent = "Retry";
    document.getElementById("createSessionBtn").disabled = false;
  }
}

function creationRequestId() {
  // crypto.randomUUID is unavailable on the Android app's plain-HTTP LAN origin.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function submitNewSession(event) {
  event.preventDefault();
  const view = creationView;
  if (!view || view.busy) return;
  if (!creationStillVisible(view)) {
    creationStatus("The selected desktop changed. Close and reopen New.", true);
    return;
  }
  if (!view.options && !view.request) return openNewSession();
  if (!view.request) {
    const value = (id) => document.getElementById(id).value.trim();
    const kind = value("newSessionKind");
    const permissionMode = value("newSessionPermissionMode");
    if (permissionMode !== "manual" && permissionMode !== "allow-all") {
      creationStatus("Choose the new session's tool permissions.", true);
      document.getElementById("newSessionPermissionMode").focus();
      return;
    }
    try {
      localStorage.setItem(NEW_SESSION_PERMISSION_KEY, permissionMode);
    } catch {
      // The choice just won't be preselected next time.
    }
    view.request = {
      requestId: creationRequestId(), kind, name: value("newSessionName"), permissionMode,
      ...(kind === "project" ? {
        source: value("newProjectSource"), projectId: value("newProjectId"),
        url: value("newProjectUrl"), path: value("newProjectPath"), accountId: value("newProjectAccount"),
      } : {}),
    };
  }
  await monitorCreation(view);
}

async function monitorCreation(view) {
  view.busy = true;
  document.getElementById("newSessionFields").disabled = true;
  document.getElementById("createSessionBtn").disabled = true;
  document.getElementById("createSessionBtn").textContent = "Creating...";
  creationStatus("Starting on the desktop...");
  try {
    localStorage.setItem(view.key, JSON.stringify(view.request));
    let response = await apiFetch("/api/session-creations", { method: "POST", body: view.request });
    while (creationStillVisible(view)) {
      const op = response.operation;
      creationStatus(op.message + (op.path ? `\n${op.path}` : ""), op.status === "failed" || op.status === "interrupted");
      if (op.status === "complete") {
        localStorage.removeItem(view.key);
        view.request = null;
        closeModalWithHistory("newSessionModal");
        await loadSessionsList(false);
        if (state.activePeerId === view.peer) {
          await selectSession(op.sessionId);
          document.querySelector('.view-tab[data-tab="stream"]')?.click();
          document.getElementById("promptInput")?.focus();
          showToast(op.message, op.warning ? "warn" : "info", op.warning ? 10_000 : 4000);
        }
        return;
      }
      if (op.status !== "running") {
        localStorage.removeItem(view.key);
        view.request = null;
        // Keep the failure visible; another attempt must be an explicit new action.
        document.getElementById("createSessionBtn").textContent = "Start another";
        view.options = null;
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1200));
      if (!creationStillVisible(view)) return;
      response = await apiFetch(`/api/session-creations/${encodeURIComponent(view.request.requestId)}`);
    }
  } catch (error) {
    if (!creationStillVisible(view)) return;
    if ([400, 409, 429, 503].includes(error.status)) {
      localStorage.removeItem(view.key);
      view.request = null;
    }
    creationStatus(`${error.message}${view.request ? "\nRetry checks the same request; it will not create a duplicate." : ""}`, true);
    document.getElementById("createSessionBtn").textContent = "Retry";
  } finally {
    view.busy = false;
    if (creationStillVisible(view)) {
      document.getElementById("newSessionFields").disabled = Boolean(view.request) || !view.options;
      document.getElementById("createSessionBtn").disabled = false;
    }
  }
}

function familySignature(sessions, sessionId) {
  const parentId = sessions.find((s) => s.id === sessionId)?.parentSessionId;
  return JSON.stringify([parentId, sessions.filter((s) => s.id === parentId || s.parentSessionId === sessionId)
    .map((s) => [s.id, s.title, s.isRunning, s.branch, s.model, s.updatedAt])]);
}

async function loadSessionsList(autoSelectFirst = true) {
  const peer = state.activePeerId;
  const revision = sessionConfigRevision;
  try {
    const data = await apiFetch("/api/sessions");
    if (state.activePeerId !== peer) return;
    if (sessionConfigRevision !== revision) {
      scheduleSessionsListRefresh(150);
      return;
    }
    const previous = state.sessions;
    state.sessions = data.sessions || [];
    try {
      localStorage.setItem("ra_persisted_sessions_v1", JSON.stringify(state.sessions.slice(0, 25)));
    } catch {}
    renderSessionsList();
    const active = state.activeSession;
    if (active && familySignature(previous, active.id) !== familySignature(state.sessions, active.id)) {
      active.parentSessionId = state.sessions.find((s) => s.id === active.id)?.parentSessionId;
      renderAgentHierarchyBar();
      renderWorkspaceStatusBar();
      renderTodosAndMcps();
    }
    if (autoSelectFirst && !state.activeSessionId && state.sessions.length > 0) {
      const savedId = localStorage.getItem("ra_active_session_id");
      const match = savedId && state.sessions.find((s) => s.id === savedId);
      await selectSession(match ? match.id : state.sessions[0].id);
    }
    schedulePrefetchTopSessions();
  } catch {}
}

function applySessionPayload(data, scrollBottom = false) {
  const switchedSession = state.activeSession?.id !== data.session?.id;
  state.activeSession = data.session;
  state.turns = data.turns || [];
  state.artifacts = data.artifacts || [];
  state.canvases = data.canvases || [];
  state.widgets = data.widgets || [];
  state.panelsError = data.panelsError || null;
  state.subAgents = data.subAgents || [];
  state.detachedShells = data.detachedShells || [];
  if (switchedSession) {
    releaseViewer("mediaModal");
    document.getElementById("mediaModal")?.classList.remove("open");
    state.activeSubAgentId = null;
    state.activeDetachedShellId = null;
  }
  state.todos = data.todos || [];
  state.reviews = data.reviews || [];
  state.pendingSteering = data.pendingSteering || [];
  adoptDetailStreaming(data);

  try {
    localStorage.setItem(
      "ra_persisted_active_detail_v1",
      JSON.stringify({
        session: data.session,
        turns: (data.turns || []).slice(-60),
        artifacts: (data.artifacts || []).slice(0, 40),
        canvases: data.canvases || [],
        widgets: data.widgets || [],
        panelsError: data.panelsError,
        subAgents: [...state.subAgents].sort((a, b) => subAgentActivity(b) - subAgentActivity(a)).slice(0, 20),
        detachedShells: data.detachedShells || [],
        todos: data.todos || [],
        reviews: data.reviews || [],
        pendingSteering: data.pendingSteering || [],
      })
    );
  } catch {}

  renderSessionHeader();
  renderAgentHierarchyBar();
  renderActionBanner();
  renderWorkspaceStatusBar();
  renderTurns(scrollBottom);
  renderArtifactsGallery();
  renderPanels();
  renderReviewsQueue();
  renderTodosAndMcps();
  if (scrollBottom || state.stickToBottom) {
    scrollStreamToBottomIfSticky(scrollBottom);
  }
}

async function selectSession(sessionId) {
  if (state.activeSessionId !== sessionId) {
    releaseViewer("mediaModal");
    document.getElementById("mediaModal")?.classList.remove("open");
    releaseViewer("docModal");
    document.getElementById("docModal")?.classList.remove("open");
    releaseViewer("stlModal");
    document.getElementById("stlModal")?.classList.remove("open");
  }
  state.activeSessionId = sessionId;
  state.activeSubAgentId = null;
  state.activeDetachedShellId = null;
  state.stickToBottom = true;
  updateJumpToBottomButton();
  localStorage.setItem("ra_active_session_id", sessionId);
  state.streaming = null;
  state.streamingSeq = 0;
  sendWatch();
  state.diff = null;
  document.getElementById("sessionsPanel")?.classList.remove("mobile-open");
  renderSessionsList();

  // 1. Instant 0ms render from client cache if available!
  const cached = state.sessionCache.get(sessionId);
  if (cached) {
    applySessionPayload(cached, true);
    // Revalidate in background and ensure we scroll to bottom of fresh turns
    loadSessionDetail(sessionId, true);
  } else {
    // Immediately update header from state.sessions summary so title switches in 0ms
    const summary = state.sessions.find((s) => s.id === sessionId);
    if (summary) {
      state.activeSession = summary;
      renderSessionHeader();
    } else {
      state.activeSession = null;
    }
    renderActionBanner();
    state.turns = [];
    state.artifacts = [];
    state.canvases = [];
    state.widgets = [];
    state.panelsError = null;
    renderPanels();
    state.subAgents = [];
    state.detachedShells = [];
    state.todos = [];
    state.reviews = [];
    state.pendingSteering = [];
    renderAgentHierarchyBar();
    const container = document.getElementById("turnsContainer");
    if (container) {
      container.innerHTML = `<div style="text-align:center;padding:28px;color:var(--text-secondary);">Loading session...</div>`;
    }
    await loadSessionDetail(sessionId, true);
  }

  if (state.activeTab === "reviews") {
    await loadSessionDiff(sessionId);
  }
}

/** Takes the detail's live snapshot unless a newer session_live already arrived over the socket. */
function adoptDetailStreaming(data) {
  // Cached copies are old by definition; the socket's watch reply brings the current live state.
  if (!data || data.cachedAt) return;
  if (data.session?.id && data.session.id !== state.activeSessionId) return;
  const seq = Number(data.liveSeq) || 0;
  if (seq < (state.streamingSeq || 0)) return;
  state.streamingSeq = seq;
  state.streaming = data.streaming || null;
}

// Cheap fingerprint of what the stream renders, so unchanged refreshes skip the DOM rebuild while
// tool status flips, longer replies, and sub-agent progress still redraw.
function detailSignature(d) {
  const turns = d?.turns || [];
  const recent = turns
    .slice(-4)
    .map((t) =>
      [
        t.id,
        (t.content || "").length,
        (t.reasoningText || "").length,
        (t.artifacts || []).length,
        (t.toolCalls || []).map((c) => `${c.status || ""}${c.resultPreview ? 1 : 0}${(c.artifacts || []).length}`).join(""),
      ].join(":")
    )
    .join("|");
  const subs = (d?.subAgents || []).map((a) =>
    `${a.toolCallId}:${a.name}:${a.status}:${a.turns?.length || 0}:${subAgentActivity(a)}`).join(",");
  return [
    turns.length,
    recent,
    (d?.artifacts || []).map((a) => `${a.id}:${a.publishedAt || ""}:${a.recordedAt || ""}:${a.updatedAt || ""}`).join(","),
    subs,
    (d?.detachedShells || []).map((s) => `${s.state || ""}${(s.logPreview || "").length}`).join(","),
    (d?.pendingSteering || []).map((p) => `${p.id}${p.unconfirmed ? 1 : 0}${p.waitsForCompaction ? 1 : 0}`).join(","),
    (d?.todos || []).map((t) => t.status).join(""),
    (d?.reviews || []).length,
  ].join("#");
}

// One detail request per session at a time. Asks that arrive mid-flight coalesce into a single
// follow-up, spaced so a busy session can't keep the phone downloading back to back.
const DETAIL_MIN_INTERVAL_MS = 700;
const detailLoads = new Map();

function loadSessionDetail(sessionId, scrollBottom = false) {
  const inflight = detailLoads.get(sessionId);
  if (inflight) {
    inflight.dirty = true;
    inflight.followUpScroll = inflight.followUpScroll || scrollBottom;
    return inflight.promise;
  }
  const entry = { dirty: false, followUpScroll: false, promise: null };
  detailLoads.set(sessionId, entry);
  const startedAt = Date.now();
  entry.promise = fetchSessionDetail(sessionId, scrollBottom).finally(() => {
    detailLoads.delete(sessionId);
    if (entry.dirty && state.activeSessionId === sessionId) {
      const wait = Math.max(0, DETAIL_MIN_INTERVAL_MS - (Date.now() - startedAt));
      setTimeout(() => loadSessionDetail(sessionId, entry.followUpScroll), wait);
    }
  });
  return entry.promise;
}

async function fetchSessionDetail(sessionId, scrollBottom) {
  const peer = state.activePeerId;
  const revision = sessionConfigRevision;
  try {
    const data = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}`);
    if (state.activePeerId !== peer) return;
    if (sessionConfigRevision !== revision) {
      if (state.activeSessionId === sessionId) scheduleActiveSessionRefresh(150);
      return;
    }
    const prevCached = state.sessionCache.get(sessionId);
    state.sessionCache.set(sessionId, { ...data, cachedAt: Date.now() });
    if (state.activeSessionId !== sessionId) return;

    // If we already rendered from cache and nothing changed, skip full DOM rebuild
    if (!scrollBottom && prevCached && detailSignature(prevCached) === detailSignature(data)) {
      state.activeSession = data.session;
      state.todos = data.todos || [];
      state.reviews = data.reviews || [];
      adoptDetailStreaming(data);
      renderSessionHeader();
      renderActionBanner();
      renderStreamingTurn();
      if (state.stickToBottom) {
        scrollStreamToBottomIfSticky(false);
      }
      return;
    }

    applySessionPayload(data, scrollBottom || state.stickToBottom);
  } catch (err) {
    console.error("Failed to load session detail:", err);
  }
}

async function loadSessionDiff(sessionId) {
  const container = document.getElementById("diffContainer");
  if (!container) return;
  container.innerHTML = `<div style="color: var(--text-secondary);">Loading workspace Git diff...</div>`;
  try {
    const data = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/diff`);
    if (state.activeSessionId !== sessionId) return;
    state.diff = data.diff;
    renderDiff();
  } catch (err) {
    if (state.activeSessionId !== sessionId) return;
    container.innerHTML = `<div style="color: var(--danger);">Failed to load diff: ${escapeHtml(err.message)}</div>`;
  }
}

// --- UI Rendering ---
function updateHostBanner() {
  const dot = document.getElementById("hostStatusDot");
  const text = document.getElementById("hostStatusText");
  if (!dot || !text || !state.hostStatus) return;

  const hs = state.hostStatus;
  if (conn.state !== "online" && conn.state !== "connecting") {
    dot.className = conn.state === "offline" ? "status-dot" : "status-dot warning";
    return;
  }
  if (hs.desktopAppConnected) {
    dot.className = "status-dot online";
    text.textContent = `${hs.hostname} • ${hs.activeSessionsCount} active`;
  } else if (hs.sdkAvailable) {
    dot.className = "status-dot warning";
    text.textContent = `${hs.hostname} • SDK (${hs.activeSessionsCount} active)`;
  } else {
    dot.className = "status-dot";
    text.textContent = `${hs.hostname} • Watcher`;
  }
}

// --- Model picker: the desktop app's live models, Copilot Fusion levels, efforts, and context windows ---
// The server groups the live catalog; availability and supported options remain catalog-driven.
const EFFORT_LABELS = { none: "None", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra High", max: "Max" };
let modelCatalogLoadedAt = 0;
let modelCatalogHost = null;
let modelCatalogRequest = null;
let modelCatalogError = "";
const MODEL_CATALOG_REFRESH_MS = 30_000;
// The open session's own list: which models and Auto levels it accepts (sessions can use other accounts).
let sessionModelCatalog = null;
const catalogSignature = (c) =>
  JSON.stringify([c?.models || [], c?.autoTiers || [], c?.defaultAutoTier || "", c?.picker || null, c?.stale]);
const rememberedModelSelections = new Map();
const modelConfigRequests = new Map();
const stoppingSessions = new Set();
const modelControlKey = () => JSON.stringify([state.activePeerId || "", state.activeSessionId]);
const sessionModeRequests = new Map();

function clearFailedModelSwitch(sessionId) {
  // A detail refresh may already have copied the in-flight selection into the session.
  sessionConfigRevision++;
  const active = state.activeSession?.id === sessionId ? state.activeSession : null;
  const listed = state.sessions.find((session) => session.id === sessionId);
  for (const session of [active, listed, state.sessionCache.get(sessionId)?.session]) {
    if (session?.pendingModel?.switching) delete session.pendingModel;
  }
  if (active) renderModelControls();
}

// --- Slash commands: the session's runtime commands and skills, run the way the desktop composer runs them ---
const sessionCommandLists = new Map();
const SESSION_COMMANDS_REFRESH_MS = 60_000;
// Sessions compacting their conversation right now, by session key.
const compactingSessions = new Set();
let slashMenuIndex = 0;

/** A failed lookup isn't an empty command list: the composer can't safely send the draft as chat. */
async function loadSessionCommands(sessionId = state.activeSessionId, force = false) {
  if (!sessionId) return { error: "Choose a session first." };
  const key = JSON.stringify([state.activePeerId || "", sessionId]);
  const cached = sessionCommandLists.get(key);
  if (cached?.request) return cached.request;
  if (!force && cached?.commands && Date.now() - cached.loadedAt < SESSION_COMMANDS_REFRESH_MS) return cached;
  const request = apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/commands${force ? "?refresh=1" : ""}`, { timeoutMs: 80_000 })
    .then((result) => {
      if (!Array.isArray(result?.commands)) throw new Error("Desktop didn't return a command list.");
      return { commands: result.commands, loadedAt: Date.now() };
    })
    .catch((err) => ({ error: err.message || "Couldn't load commands." }));
  sessionCommandLists.set(key, { request });
  const list = await request;
  sessionCommandLists.set(key, list);
  if (key === modelControlKey() && !document.getElementById("slashCommandMenu")?.hidden) renderSlashMenu();
  return list;
}

function cachedSessionCommands() {
  return sessionCommandLists.get(modelControlKey()) || null;
}

/** "/name args" in the composer, or null for anything else (including paths like "/home/x is broken"). */
function parseSlashCommand(text) {
  const match = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return match ? { name: match[1], args: (match[2] || "").trim() } : null;
}

/** Offers the matching commands while the composer holds only "/" and part of a command's name. */
function renderSlashMenu() {
  const menu = document.getElementById("slashCommandMenu");
  const input = document.getElementById("promptInput");
  if (!menu || !input) return;
  const match = /^\/(\S*)$/.exec(input.value);
  if (!match || !state.activeSessionId || document.activeElement !== input) {
    menu.hidden = true;
    return;
  }
  const typed = match[1].toLowerCase();
  const list = cachedSessionCommands();
  // Keep failures visible until Retry or Send; rendering the error must not start another lookup.
  if (!list) void loadSessionCommands();
  const commands = (list?.commands || [])
    .filter((c) => c.name.toLowerCase().includes(typed))
    .sort((a, b) => Number(!a.name.toLowerCase().startsWith(typed)) - Number(!b.name.toLowerCase().startsWith(typed)) ||
      Number(a.kind === "skill") - Number(b.kind === "skill") || a.name.localeCompare(b.name));
  slashMenuIndex = Math.min(slashMenuIndex, Math.max(0, commands.length - 1));
  if (commands.length === 0) {
    const note = list?.error ? `Commands unavailable: ${list.error}`
      : list?.commands ? `No command matches /${typed}.` : "Loading commands…";
    menu.innerHTML = `<div class="slash-menu-note" role="status">${escapeHtml(note)}</div>` +
      (list?.error ? '<button type="button" class="btn" data-retry-commands>Retry</button>' : "");
    menu.hidden = false;
    return;
  }
  menu.innerHTML = commands.map((c, i) => {
    const hint = c.hint ? `<span class="slash-item-hint">${escapeHtml(c.hint)}</span>` : "";
    const desc = c.kind === "skill" ? `Skill · ${c.description || ""}` : c.description || "";
    return `<button type="button" class="slash-item${i === slashMenuIndex ? " active" : ""}" role="option" aria-selected="${i === slashMenuIndex}" data-command="${escapeHtml(c.name)}">
      <span class="slash-item-name">/${escapeHtml(c.name)}${hint}</span>
      <span class="slash-item-desc">${escapeHtml(desc)}</span>
    </button>`;
  }).join("");
  menu.hidden = false;
}

function chooseSlashCommand(name) {
  const input = document.getElementById("promptInput");
  if (!input) return;
  input.value = `/${name} `;
  slashMenuIndex = 0;
  resizeComposer(input);
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  renderSlashMenu();
}

/**
 * Runs a slash command in the session through the desktop app. Its reply (e.g. /context) opens in a sheet;
 * /compact reports its progress through the session's compaction events. Throws when it couldn't run.
 */
async function runSessionCommand(sessionId, name, args = "") {
  const key = modelControlKey();
  const result = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/commands`, {
    method: "POST",
    body: { name, args },
    timeoutMs: 150_000,
  });
  if (modelControlKey() !== key) return result;
  const output = (result.output || "").trim();
  if (output) {
    openCommandOutput(`/${name}`, output);
  } else if (result.outcome === "continued_as_turn") {
    showToast(`/${name} started.`, "ok");
  } else if (name === "compact") {
    compactingSessions.add(modelControlKey());
    renderModelCatalogStatus();
    showToast(
      state.activeSession?.isRunning ? "The conversation compacts when the current turn ends." : "Compacting the conversation…",
      "info",
      6000
    );
  } else if (result.outcome === "queued") {
    showToast(`/${name} runs when the current turn ends.`, "ok");
  } else {
    showToast(`/${name} done.`, "ok");
  }
  scheduleActiveSessionRefresh(500);
  return result;
}

function openCommandOutput(title, text) {
  const modal = document.getElementById("commandOutputModal");
  if (!modal) return;
  document.getElementById("commandOutputTitle").textContent = title;
  document.getElementById("commandOutputText").textContent = text;
  if (!modal.classList.contains("open")) {
    modal.classList.add("open");
    pushOverlayHistory("commandOutputModal");
  }
  document.querySelector(".app-shell")?.setAttribute("inert", "");
  document.getElementById("closeCommandOutputBtn")?.focus();
}

function applySessionModeConfirmation(sessionId, mode) {
  sessionConfigRevision++;
  if (state.activeSession?.id === sessionId) state.activeSession.mode = mode;
  const listed = state.sessions.find((session) => session.id === sessionId);
  if (listed) listed.mode = mode;
  const cached = state.sessionCache.get(sessionId);
  if (cached?.session) cached.session.mode = mode;
}

function renderSessionModeControl() {
  const select = document.getElementById("sessionModeSelect");
  if (!select) return;
  const request = sessionModeRequests.get(modelControlKey());
  const mode = request?.mode || state.activeSession?.mode;
  if (mode) select.value = mode;
  select.disabled = !state.activeSession || Boolean(request);
  select.setAttribute("aria-busy", String(Boolean(request)));
  select.title = request ? "Waiting for desktop confirmation..." : "Agent mode does not grant tool approval.";
}

async function updateSessionMode(mode) {
  if (!state.activeSessionId || !["interactive", "plan", "autopilot"].includes(mode)) return;
  const sessionId = state.activeSessionId;
  const peer = state.activePeerId;
  const key = modelControlKey();
  if (sessionModeRequests.has(key)) {
    renderSessionModeControl();
    return;
  }
  const request = { mode, latestMode: null };
  sessionModeRequests.set(key, request);
  sessionConfigRevision++;
  renderSessionModeControl();
  try {
    const result = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/mode`, {
      method: "POST", body: { mode }, timeoutMs: 25_000,
    });
    if (result?.ok !== true || !["interactive", "plan", "autopilot"].includes(result.mode)) {
      throw new Error("The desktop did not confirm the session mode.");
    }
    if (state.activePeerId === peer) {
      const applied = request.latestMode || result.mode;
      applySessionModeConfirmation(sessionId, applied);
      if (modelControlKey() === key) {
        if (applied === "autopilot" && autopilotRejectsTools(state.activeSession)) {
          showToast("Autopilot is on, but Always ask rejects tool requests in Autopilot. Tap Tools to change tool permissions.", "warn", 9000);
        } else {
          showToast(`Desktop mode: ${applied}.`, applied === mode ? "ok" : "warn");
        }
      }
    }
  } catch (error) {
    if (modelControlKey() === key) showToast(`Couldn't change the mode: ${error.message}`, "error", 7000);
  } finally {
    sessionModeRequests.delete(key);
    sessionConfigRevision++;
    if (modelControlKey() === key) {
      renderSessionHeader();
      scheduleActiveSessionRefresh(150);
      scheduleSessionsListRefresh(150);
    }
  }
}

// Tool permissions are separate from agent mode: Autopilot can't ask, so Always ask rejects its tool requests.
const PERMISSION_MODE_ORDER = ["manual", "assisted", "allow-all"];
const PERMISSION_MODE_INFO = {
  manual: {
    label: "Always ask",
    detail: "Every tool, file and URL request waits for your approval. Autopilot can't ask, so it rejects them.",
  },
  assisted: {
    label: "Assisted",
    badge: "Experimental",
    detail: "Uses AI to reduce approval prompts. Not a security boundary: it may approve dangerous or unintended actions.",
  },
  "allow-all": {
    label: "Approve all",
    detail: "Auto-approves every tool, file and URL request without asking. Needed for unattended Autopilot.",
  },
};
const NEW_SESSION_PERMISSION_KEY = "ra_new_session_permission_mode";
let permissionModeView = null;

const permissionModeLabel = (mode) => PERMISSION_MODE_INFO[mode]?.label || "Unknown";

function findSessionSummary(sessionId) {
  if (state.activeSession?.id === sessionId) return state.activeSession;
  return state.sessions.find((session) => session.id === sessionId) || state.sessionCache.get(sessionId)?.session || null;
}

function autopilotRejectsTools(session) {
  return session?.mode === "autopilot" && session?.permissionMode?.effective === "manual";
}

function applyPermissionModeConfirmation(sessionId, permissionMode) {
  if (!permissionMode || !PERMISSION_MODE_INFO[permissionMode.effective]) return;
  const signature = JSON.stringify(permissionMode);
  const holders = [
    state.activeSession?.id === sessionId ? state.activeSession : null,
    state.sessions.find((session) => session.id === sessionId),
    state.sessionCache.get(sessionId)?.session,
  ].filter(Boolean);
  if (holders.every((holder) => JSON.stringify(holder.permissionMode ?? null) === signature)) return;
  // Like a mode change, this makes in-flight list/detail responses stale.
  sessionConfigRevision++;
  for (const holder of holders) holder.permissionMode = permissionMode;
  if (sessionId === state.activeSessionId) renderWorkspaceStatusBar();
  if (permissionModeView?.sessionId === sessionId) renderPermissionModeModal();
}

function toolPermissionPill(session) {
  const effective = session?.permissionMode?.effective;
  if (autopilotRejectsTools(session)) {
    return `<button id="toolPermissionPill" class="ws-pill ws-pill-warn" aria-label="Tool permissions: Always ask. Autopilot rejects tool requests. Change tool permissions.">Tools <span>Always ask · blocks Autopilot</span></button>`;
  }
  const label = effective ? permissionModeLabel(effective) : "Unknown";
  return `<button id="toolPermissionPill" class="ws-pill" aria-label="Tool permissions: ${escapeHtml(label)}. Change tool permissions.">Tools <span style="color:#94a3b8">${escapeHtml(label)}</span></button>`;
}

function permissionModeStatus(message, error = false) {
  if (!permissionModeView) return;
  permissionModeView.status = message;
  permissionModeView.error = error;
  renderPermissionModeModal();
}

function repositoryTrustBlocksElevation(view) {
  const trust = view.repositoryTrust;
  return !view.trustLoaded || Boolean(view.trustError) ||
    Boolean(trust && (trust.hasTrustGrant !== true || trust.status === "untrusted" || trust.status === "repository_untrusted"));
}

function renderPermissionModeModal() {
  const view = permissionModeView;
  if (!view) return;
  const session = findSessionSummary(view.sessionId);
  const current = session?.permissionMode || null;
  const effective = current?.effective;
  const available = current?.available?.length ? current.available : ["manual", "allow-all"];
  const modes = PERMISSION_MODE_ORDER.filter((mode) => available.includes(mode) || mode === effective);
  const selected = view.selected || effective || "";

  const details = [`${session?.title || "This session"} on ${state.hostStatus?.hostname || "the selected desktop"}.`];
  if (session?.mode) details.push(`Agent mode: ${session.mode}.`);
  if (effective) details.push(`Desktop enforces: ${permissionModeLabel(effective)}.`);
  if (current?.requested && effective && current.requested !== effective) {
    details.push(`${permissionModeLabel(current.requested)} was requested, but the desktop enforces ${permissionModeLabel(effective)}.`);
  }
  if (autopilotRejectsTools(session)) details.push("Autopilot rejects tool requests until you change this.");
  document.getElementById("permissionModeSession").textContent = details.join(" ");

  const options = document.getElementById("permissionModeOptions");
  const focused = options.contains(document.activeElement) ? document.activeElement.value : null;
  options.innerHTML = modes.map((mode) => {
    const info = PERMISSION_MODE_INFO[mode];
    return `<label class="permission-mode-option">
      <input type="radio" name="permissionMode" value="${escapeHtml(mode)}"${mode === selected ? " checked" : ""} />
      <div><strong>${escapeHtml(info.label)}${info.badge ? ` (${escapeHtml(info.badge)})` : ""}${
        mode === effective ? `<span class="permission-mode-current">Current</span>` : ""
      }</strong><span>${escapeHtml(info.detail)}</span></div>
    </label>`;
  }).join("");
  if (focused) options.querySelector(`input[value="${CSS.escape(focused)}"]`)?.focus();

  document.getElementById("permissionModeFields").disabled = view.busy;
  const status = document.getElementById("permissionModeStatus");
  status.textContent = view.status || (view.loading && !current ? "Checking the desktop..." : "");
  status.classList.toggle("error", Boolean(view.error));
  const apply = document.getElementById("applyPermissionModeBtn");
  const trustBlocked = selected !== "manual" && repositoryTrustBlocksElevation(view);
  apply.disabled = view.busy || view.loading || view.trustLoading || trustBlocked ||
    !PERMISSION_MODE_INFO[selected] || selected === effective;
  apply.textContent = view.busy ? "Waiting for the desktop..." : "Apply";
  renderRepositoryTrust();
}

function renderRepositoryTrust() {
  const view = permissionModeView;
  if (!view) return;
  const trust = view.repositoryTrust;
  const panel = document.getElementById("repositoryTrustPanel");
  panel.hidden = view.trustLoaded && !trust && !view.trustError;
  const needsReview = trust?.status === "repository_untrusted" || trust?.status === "untrusted";
  document.getElementById("repositoryTrustTitle").textContent = !trust ? "Repository trust" :
    trust.hasTrustGrant === false ? "Repository trust required" :
    needsReview ? "Updated repository configuration needs review" : "Repository trusted";
  document.getElementById("repositoryTrustDescription").textContent = !trust
    ? "Checking the desktop's repository trust is separate from choosing a tool-permission mode."
    : `${trust.projectName}\n${trust.repositoryPath}\n` + (trust.hasTrustGrant === false
      ? "The desktop forces Always ask until you explicitly trust this repository. Choosing Approve all cannot override this restriction."
      : needsReview ? "Review the changed configuration before accepting repository trust."
      : "The desktop confirms repository trust. Tool permissions are still controlled separately below.");
  document.getElementById("repositoryTrustReview").hidden = !needsReview;
  document.getElementById("repositoryTrustSnapshot").textContent = trust
    ? JSON.stringify({ sha256: trust.sha256, configuration: trust.summary || "No repository configuration reported in this snapshot." }, null, 2)
    : "";
  document.getElementById("repositoryTrustDecision").hidden = !trust?.canAccept;
  const consent = document.getElementById("repositoryTrustConsent");
  consent.checked = Boolean(view.trustConsent);
  consent.disabled = view.busy || view.trustLoading;
  const accept = document.getElementById("acceptRepositoryTrustBtn");
  accept.disabled = view.busy || view.trustLoading || !view.trustConsent || !trust?.canAccept || state.activePeerId !== view.peer;
  accept.textContent = view.trusting ? "Waiting for the desktop..." : "Trust repository and future changes";
  const status = document.getElementById("repositoryTrustStatus");
  status.textContent = view.trustError || view.trustStatus || (view.trustLoading ? "Checking repository trust..." :
    needsReview && !trust?.canAccept ? "The desktop cannot accept this snapshot. Review its configuration errors in the desktop app." : "");
  status.classList.toggle("error", Boolean(view.trustError));
  document.getElementById("refreshRepositoryTrustBtn").disabled = view.busy || view.trustLoading;
}

async function refreshRepositoryTrustView(view) {
  view.trustLoading = true;
  view.trustConsent = false;
  view.trustError = "";
  view.trustStatus = "";
  const revision = view.trustRevision = (view.trustRevision || 0) + 1;
  if (permissionModeView === view) renderPermissionModeModal();
  try {
    const result = await apiFetch(`/api/sessions/${encodeURIComponent(view.sessionId)}/repository-trust`, { timeoutMs: 50_000 });
    if (result?.ok !== true || result.repositoryTrust === undefined) throw new Error("The desktop did not return repository trust.");
    if (revision !== view.trustRevision || state.activePeerId !== view.peer) return;
    view.repositoryTrust = result.repositoryTrust || null;
    view.trustLoaded = true;
  } catch (error) {
    if (revision !== view.trustRevision) return;
    view.repositoryTrust = null;
    view.trustError = `Couldn't review repository trust: ${error.message}`;
  } finally {
    if (revision === view.trustRevision) view.trustLoading = false;
    if (permissionModeView === view) renderPermissionModeModal();
  }
}

async function acceptRepositoryTrust() {
  const view = permissionModeView;
  if (!view || view.busy || view.trustLoading || !view.trustConsent || !view.repositoryTrust?.canAccept) return;
  if (state.activePeerId !== view.peer) {
    view.trustError = "The selected desktop changed. Close and reopen Tools.";
    renderPermissionModeModal();
    return;
  }
  const trust = view.repositoryTrust;
  view.busy = true;
  view.trusting = true;
  view.trustConsent = false;
  view.trustError = "";
  view.trustStatus = "Waiting for the desktop to confirm repository trust...";
  renderPermissionModeModal();
  try {
    const result = await apiFetch(`/api/sessions/${encodeURIComponent(view.sessionId)}/repository-trust`, {
      method: "POST",
      body: {
        projectId: trust.projectId, workspaceId: trust.workspaceId || null, repositoryPath: trust.repositoryPath,
        sha256: trust.sha256, trustAllFutureChanges: true,
      },
      timeoutMs: 120_000,
    });
    if (result?.ok !== true || result.repositoryTrust?.hasTrustGrant !== true ||
        result.repositoryTrust?.trustAllFutureChanges !== true) {
      throw new Error("The desktop did not confirm repository trust.");
    }
    if (state.activePeerId !== view.peer) return;
    view.repositoryTrust = result.repositoryTrust;
    view.trustStatus = "Desktop confirmed repository trust. Check the enforced tool permissions below.";
    await refreshPermissionModeView(view);
  } catch (error) {
    await refreshRepositoryTrustView(view);
    view.trustError = `${error.message} Review the refreshed snapshot before trying again.`;
  } finally {
    view.busy = false;
    view.trusting = false;
    if (permissionModeView === view) renderPermissionModeModal();
  }
}

async function refreshPermissionModeView(view) {
  view.loading = true;
  renderPermissionModeModal();
  try {
    const result = await apiFetch(`/api/sessions/${encodeURIComponent(view.sessionId)}/permission-mode`);
    if (state.activePeerId === view.peer) applyPermissionModeConfirmation(view.sessionId, result.permissionMode);
  } catch (error) {
    if (permissionModeView === view && !view.busy) {
      view.status = `Couldn't read the current tool permissions: ${error.message}`;
      view.error = true;
    }
  } finally {
    view.loading = false;
    if (permissionModeView === view) renderPermissionModeModal();
  }
}

function openPermissionMode() {
  const session = state.activeSession;
  const modal = document.getElementById("permissionModeModal");
  if (!session || !modal) return;
  if (!modal.classList.contains("open")) {
    modal.classList.add("open");
    pushOverlayHistory("permissionModeModal");
  }
  document.querySelector(".app-shell")?.setAttribute("inert", "");
  const view = {
    sessionId: session.id, peer: state.activePeerId, selected: null, busy: false, loading: false, status: "", error: false,
    repositoryTrust: null, trustLoading: true, trustLoaded: false, trustConsent: false,
  };
  permissionModeView = view;
  void refreshPermissionModeView(view);
  void refreshRepositoryTrustView(view);
  document.getElementById("closePermissionModeBtn")?.focus();
}

async function applyPermissionMode(event) {
  event.preventDefault();
  const view = permissionModeView;
  if (!view || view.busy || view.loading || view.trustLoading) return;
  const mode = view.selected;
  if (!PERMISSION_MODE_INFO[mode]) return;
  if (state.activePeerId !== view.peer) {
    permissionModeStatus("The selected desktop changed. Close and reopen Tools.", true);
    return;
  }
  if (mode !== "manual" && repositoryTrustBlocksElevation(view)) {
    permissionModeStatus("Review repository trust above before changing unattended tool permissions.", true);
    return;
  }
  view.busy = true;
  permissionModeStatus(`Waiting for the desktop to enforce ${permissionModeLabel(mode)}...`);
  try {
    const result = await apiFetch(`/api/sessions/${encodeURIComponent(view.sessionId)}/permission-mode`, {
      method: "POST", body: { mode }, timeoutMs: 25_000,
    });
    if (result?.ok !== true || result.permissionMode?.effective !== mode) {
      throw new Error("The desktop did not confirm the tool permissions.");
    }
    if (state.activePeerId === view.peer) applyPermissionModeConfirmation(view.sessionId, result.permissionMode);
    if (permissionModeView === view) {
      view.selected = null;
      view.status = `Desktop confirmed: ${permissionModeLabel(mode)}.`;
      view.error = false;
    }
    if (view.sessionId === state.activeSessionId && state.activePeerId === view.peer) showToast(`Tool permissions: ${permissionModeLabel(mode)}.`, "ok");
  } catch (error) {
    if (error.data?.permissionMode && state.activePeerId === view.peer) {
      applyPermissionModeConfirmation(view.sessionId, error.data.permissionMode);
    }
    if (permissionModeView === view) {
      view.status = error.message;
      view.error = true;
    }
  } finally {
    view.busy = false;
    if (permissionModeView === view) renderPermissionModeModal();
  }
}

function renderNewSessionPermissionHelp() {
  const mode = document.getElementById("newSessionPermissionMode").value;
  document.getElementById("newSessionPermissionHelp").textContent = PERMISSION_MODE_INFO[mode]?.detail ||
    "Applies to this session and the sessions and agents it starts. You can change it later from Tools.";
}

function offersCopilotFusion(catalog = activeModelCatalog()) {
  // Standard still has type "auto"; the whole routing family is branded Copilot Fusion.
  return catalog?.picker
    ? catalog.picker.autoLabel === "Copilot Fusion"
    : (catalog?.autoTiers || []).some((t) => (t.fusionTier || t.kind === "fusion") && t.visible);
}

function rememberModelSelection(selection) {
  if (!selection?.model || !state.activeSessionId) return;
  const key = modelControlKey();
  const remembered = rememberedModelSelections.get(key) || {};
  if (selection.model === "auto") {
    if (selection.autoTier) remembered.autoTier = selection.autoTier;
  } else {
    remembered.manual = {
      model: selection.model,
      reasoningEffort: selection.reasoningEffort,
      contextTier: selection.contextTier || "default",
    };
  }
  rememberedModelSelections.set(key, remembered);
}

function fusionSelection() {
  const catalog = activeModelCatalog();
  const tiers = catalog?.autoTiers || [];
  const remembered = rememberedModelSelections.get(modelControlKey())?.autoTier;
  const listed = catalog?.picker?.autoTiers;
  const preferred = listed ? catalog.picker.defaultAutoTier : catalog?.defaultAutoTier;
  const tier =
    tiers.find((t) => t.id === remembered && t.enabled) ||
    tiers.find((t) => t.id === preferred && t.enabled && (listed ? listed.includes(t.id) : t.visible)) ||
    tiers.find((t) => t.enabled && (listed ? listed.includes(t.id) : t.visible));
  return tier ? { model: "auto", autoTier: tier.id } : { model: "auto" };
}

/** The model Fusion hands back to: this session's last manual choice, else the desktop's latest pick. */
function manualFallbackSelection() {
  const catalog = activeModelCatalog();
  const usable = (id) => (catalog?.models || []).some((m) => m.id === id && m.enabled && m.id !== "auto");
  const manual = rememberedModelSelections.get(modelControlKey())?.manual;
  if (manual && usable(manual.model)) return manual;
  const recent = (catalog?.picker?.recent || []).find(usable);
  return recent ? { model: recent } : null;
}

async function loadModelCatalog(force = false) {
  const host = state.activePeerId || "";
  if (modelCatalogRequest?.host === host) {
    if (force) modelCatalogRequest.refreshAgain = true;
    return modelCatalogRequest.promise;
  }
  if (host !== modelCatalogHost) force = true; // Another desktop can have a different account and catalog.
  if (!force && state.modelCatalog && Date.now() - modelCatalogLoadedAt < MODEL_CATALOG_REFRESH_MS) return;
  const request = { host, refreshAgain: force, promise: null };
  modelCatalogRequest = request;
  request.promise = (async () => {
    do {
      const refresh = request.refreshAgain;
      request.refreshAgain = false;
      const before = catalogSignature(activeModelCatalog());
      try {
        const catalog = await apiFetch(`/api/models${refresh ? "?refresh=1" : ""}`);
        if (modelCatalogRequest !== request || host !== (state.activePeerId || "")) return;
        if (request.refreshAgain) continue; // An update arrived while this response was in flight.
        if (!Array.isArray(catalog?.models)) throw new Error("No model catalog was returned.");
        state.modelCatalog = catalog;
        modelCatalogLoadedAt = Date.now();
        modelCatalogHost = host;
        modelCatalogError = "";
      } catch (err) {
        if (modelCatalogRequest !== request || host !== (state.activePeerId || "")) return;
        if (request.refreshAgain) continue;
        modelCatalogError = err.message;
        console.warn("Couldn't refresh model options:", err.message);
        if (state.modelCatalog && modelCatalogHost === host) state.modelCatalog = { ...state.modelCatalog, stale: true };
        modelCatalogLoadedAt = Date.now();
      }
      if (catalogSignature(activeModelCatalog()) !== before) renderModelControls();
    } while (request.refreshAgain && modelCatalogRequest === request && host === (state.activePeerId || ""));
  })().finally(() => {
    if (modelCatalogRequest === request) modelCatalogRequest = null;
    renderModelCatalogStatus();
  });
  renderModelCatalogStatus();
  return request.promise;
}

let sessionModelCatalogLoading = null;
async function loadSessionModelCatalog(sessionId, force = false) {
  if (!sessionId) return;
  const host = state.activePeerId || "";
  if (sessionModelCatalogLoading?.sessionId === sessionId && sessionModelCatalogLoading.host === host) {
    if (force) sessionModelCatalogLoading.refreshAgain = true;
    return sessionModelCatalogLoading.promise;
  }
  const cached = sessionModelCatalog;
  const fresh = cached && cached.sessionId === sessionId && cached.host === host &&
    Date.now() - cached.loadedAt < MODEL_CATALOG_REFRESH_MS;
  if (!force && fresh) return;
  const request = { sessionId, host, refreshAgain: force, promise: null };
  sessionModelCatalogLoading = request;
  const isCurrent = () => sessionModelCatalogLoading === request && state.activeSessionId === sessionId &&
    host === (state.activePeerId || "");
  request.promise = (async () => {
    do {
      const refresh = request.refreshAgain;
      request.refreshAgain = false;
      const before = catalogSignature(activeModelCatalog());
      try {
        const catalog = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/models${refresh ? "?refresh=1" : ""}`);
        if (!isCurrent()) return;
        if (request.refreshAgain) continue;
        if (!Array.isArray(catalog?.models)) throw new Error("No session model catalog was returned.");
        sessionModelCatalog = { sessionId, host, catalog, loadedAt: Date.now() };
      } catch (err) {
        if (!isCurrent()) return;
        if (request.refreshAgain) continue;
        console.warn("Couldn't refresh session model options:", err.message);
        const previous = sessionModelCatalog;
        const catalog = previous?.sessionId === sessionId && previous.host === host ? previous.catalog : null;
        sessionModelCatalog = { sessionId, host, catalog: catalog ? { ...catalog, stale: true } : null,
          error: err.message, loadedAt: Date.now() };
      }
      if (catalogSignature(activeModelCatalog()) !== before) renderModelControls();
    } while (request.refreshAgain && isCurrent());
  })().finally(() => {
    if (sessionModelCatalogLoading === request) sessionModelCatalogLoading = null;
    renderModelCatalogStatus();
  });
  renderModelCatalogStatus();
  return request.promise;
}

/** The catalog for the open session: its own list once loaded, else the account's. */
function activeModelCatalog() {
  const sc = sessionModelCatalog;
  if (sc?.catalog && sc.sessionId === state.activeSessionId && sc.host === (state.activePeerId || "")) return sc.catalog;
  return modelCatalogHost === (state.activePeerId || "") ? state.modelCatalog : null;
}

function catalogModel(id) {
  return (activeModelCatalog()?.models || []).find((m) => m.id === id) || null;
}

function renderModelCatalogStatus() {
  const el = document.getElementById("sessionModelCatalogStatus");
  if (!el) return;
  const host = state.activePeerId || "";
  const catalog = activeModelCatalog();
  const sessionError = sessionModelCatalog?.sessionId === state.activeSessionId && sessionModelCatalog.host === host
    ? sessionModelCatalog.error : "";
  const loading = modelCatalogRequest?.host === host ||
    (sessionModelCatalogLoading?.sessionId === state.activeSessionId && sessionModelCatalogLoading?.host === host);
  const stale = catalog?.stale || sessionError || (modelCatalogHost === host && modelCatalogError);
  const pending = state.activeSession?.pendingModel;
  const switching = modelConfigRequests.has(modelControlKey()) || pending?.switching;
  const compacting = compactingSessions.has(modelControlKey()) || Boolean(pending?.compacting);
  el.textContent = switching ? "Switching model…" : loading ? "Refreshing options..." : !catalog ? "Options unavailable" : stale ? "Cached options"
    : compacting ? "Compacting conversation…"
    : pending?.compactsConversation ? "Next message compacts first"
    : pending ? (state.activeSession.isRunning === false ? "Waiting for Desktop…" : "Applies after this turn") : "";
  el.title = switching ? "Waiting for Desktop to load the session and confirm the change." : sessionError || (modelCatalogHost === host && modelCatalogError) ||
    (stale ? "The desktop hasn't confirmed these options. They'll refresh on reconnect."
      : compacting
        ? "Desktop is compacting the conversation. This can take several minutes; the new model and any held messages follow."
      : pending?.compactsConversation
        ? "The conversation is too large for this model. Compact now, or your next message compacts it first; then the model changes."
      : pending && state.activeSession.isRunning === false ? "Waiting for Desktop to apply the queued model."
      : pending ? "Steering joins the current turn; the new model and level take effect once the turn ends." : "");
  el.style.display = el.textContent ? "" : "none";
  const compactNow = document.getElementById("compactNowBtn");
  if (compactNow) compactNow.hidden = switching || !pending?.compactsConversation || compacting;
  renderModelRates();
}

// --- AI credit rates: each model's per-token prices, from the desktop's live Copilot catalog ---
let modelRatesUnit = (() => {
  try {
    return localStorage.getItem("ra_model_rates_unit") === "usd" ? "usd" : "credits";
  } catch {
    return "credits";
  }
})();
let modelRatesSignature = "";

/** A rate per 1M tokens: AI credits worded like the desktop's model details, or USD (1 AI credit = $0.01). */
function formatModelRate(credits, unit = "credits") {
  if (typeof credits !== "number" || !Number.isFinite(credits)) return "—";
  if (unit === "usd") {
    const usd = credits / 100;
    if (usd > 0 && usd < 0.001) return "<$0.001";
    const digits = usd === 0 || usd >= 1 ? 2 : usd >= 0.1 ? 3 : 4;
    return `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: digits })}`;
  }
  if (credits > 0 && credits < 0.01) return "<0.01";
  return credits.toLocaleString(undefined, { maximumFractionDigits: credits >= 100 ? 0 : credits >= 10 ? 1 : 2 });
}

function tokenCountLabel(tokens) {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

function modelRateTable(model, unit) {
  const tiers = model.pricing || [];
  if (tiers.length === 0) return `<p class="rates-note">Rates not published.</p>`;
  const columns = [
    ["input", "Input"],
    ["cachedInput", "Cached"],
    ...(tiers.some((t) => t.cacheWrite !== undefined) ? [["cacheWrite", "Cache write"]] : []),
    ["output", "Output"],
  ];
  const rows = tiers
    .map((t) => {
      // Long-context rates apply once the prompt passes the threshold.
      const size = t.threshold
        ? `${t.id === "long_context" ? ">" : "≤"} ${tokenCountLabel(t.threshold)}`
        : tiers.length > 1 ? t.label : "Any size";
      const cells = columns.map(([key]) => `<td>${escapeHtml(formatModelRate(t[key], unit))}</td>`).join("");
      return `<tr><th scope="row">${escapeHtml(size)}</th>${cells}</tr>`;
    })
    .join("");
  const head = columns.map(([, label]) => `<th scope="col">${label}</th>`).join("");
  return `<table class="rates-table"><thead><tr><th scope="col">Prompt</th>${head}</tr></thead><tbody>${rows}</tbody></table>`;
}

function modelRateCard(model, { current, reason, unit }) {
  const unavailable = model.enabled === false;
  const tags = [
    current ? `<span class="rates-tag current">In use</span>` : "",
    model.badge ? `<span class="rates-tag" title="Premium request multiplier">${escapeHtml(model.badge)}</span>` : "",
    model.discountPercent ? `<span class="rates-tag deal">${escapeHtml(String(model.discountPercent))}% off</span>` : "",
    unavailable ? `<span class="rates-tag muted">Not available</span>` : "",
  ].join("");
  const why = unavailable ? reason || model.policyTerms : "";
  return `<article class="rates-card${current ? " current" : ""}${unavailable ? " unavailable" : ""}"${current ? ' id="modelRatesCurrent"' : ""}>
    <div class="rates-card-head"><strong>${escapeHtml(model.name || model.id)}</strong><span class="rates-tags">${tags}</span></div>
    ${modelRateTable(model, unit)}${why ? `<p class="rates-note">${escapeHtml(why)}</p>` : ""}
  </article>`;
}

/** Auto / Copilot Fusion: no per-token price of its own, only the discounts and offers the catalog lists. */
function autoRateCard(catalog, selection) {
  const auto = (catalog.models || []).find((m) => m.id === "auto");
  if (!auto) return "";
  const hasFusion = offersCopilotFusion(catalog);
  const label = catalog.picker?.autoLabel || (hasFusion ? "Copilot Fusion" : "Auto");
  const current = selection?.model === "auto";
  const listed = catalog.picker?.autoTiers || (catalog.autoTiers || []).filter((t) => t.visible).map((t) => t.id);
  const levels = (catalog.autoTiers || []).filter((t) => t.enabled && listed.includes(t.id));
  const levelHtml = levels
    .map((t) => {
      const inUse = current && t.id === selection.autoTier;
      const deal = t.promo?.discountPercent ? ` <span class="rates-tag deal">${escapeHtml(String(t.promo.discountPercent))}% off</span>` : "";
      return `<li${inUse ? ' class="current"' : ""}><strong>${escapeHtml(t.name)}</strong>${inUse ? ` <span class="rates-tag current">In use</span>` : ""}${deal}${
        t.promo?.message ? `<div class="rates-note">${escapeHtml(t.promo.message)}</div>` : ""
      }</li>`;
    })
    .join("");
  // Like the desktop picker, Fusion shows its levels' offers rather than Auto's own discount.
  const discount = !hasFusion && auto.discountPercent ? `<span class="rates-tag deal">${escapeHtml(String(auto.discountPercent))}% off</span>` : "";
  return `<article class="rates-card${current ? " current" : ""}${auto.enabled === false ? " unavailable" : ""}"${current ? ' id="modelRatesCurrent"' : ""}>
    <div class="rates-card-head"><strong>${escapeHtml(label)}</strong><span class="rates-tags">${current ? `<span class="rates-tag current">In use</span>` : ""}${discount}</span></div>
    <p class="rates-note">No fixed per-token rate: cost follows the models it chooses for each request.</p>
    ${levelHtml ? `<ul class="rates-levels">${levelHtml}</ul>` : ""}
  </article>`;
}

/** The desktop picker's order: featured models, "More models", then disabled ones. */
function modelRatesOrder(catalog, currentModel) {
  const models = (catalog.models || []).filter((m) => m.id !== "auto");
  const byId = new Map(models.map((m) => [m.id, m]));
  const picker = catalog.picker;
  const ids = picker
    ? [...(picker.featured || []), ...(picker.more || []), ...(picker.disabled || []).map((d) => d.id)]
    : [...models.filter((m) => m.enabled !== false), ...models.filter((m) => m.enabled === false)].map((m) => m.id);
  if (currentModel && byId.has(currentModel) && !ids.includes(currentModel)) ids.unshift(currentModel);
  return [...new Set(ids)].map((id) => byId.get(id)).filter(Boolean);
}

function renderModelRates({ scrollToCurrent = false } = {}) {
  const modal = document.getElementById("modelRatesModal");
  const list = document.getElementById("modelRatesList");
  const source = document.getElementById("modelRatesSource");
  if (!modal?.classList.contains("open") || !list || !source) return;
  const host = state.activePeerId || "";
  const catalog = activeModelCatalog();
  const loading = modelCatalogRequest?.host === host ||
    (sessionModelCatalogLoading?.sessionId === state.activeSessionId && sessionModelCatalogLoading?.host === host);
  const selection = state.activeSessionId ? state.activeSession?.pendingModel || state.activeSession || null : null;
  const hostname = state.hostStatus?.hostname || "";
  const signature = JSON.stringify([catalogSignature(catalog), modelRatesUnit, selection?.model || "", selection?.autoTier || "",
    loading, modelCatalogHost === host ? modelCatalogError : "", hostname]);
  if (signature === modelRatesSignature && !scrollToCurrent) return;
  modelRatesSignature = signature;

  for (const [id, unit] of [["modelRatesUnitCredits", "credits"], ["modelRatesUnitUsd", "usd"]]) {
    const button = document.getElementById(id);
    button?.setAttribute("aria-pressed", String(modelRatesUnit === unit));
    button?.classList.toggle("btn-primary", modelRatesUnit === unit);
  }
  if (!catalog) {
    const error = modelCatalogHost === host ? modelCatalogError : "";
    source.textContent = loading ? "Loading rates from the desktop..." : error ? `Couldn't load rates: ${error}` : "Rates unavailable.";
    list.innerHTML = "";
    return;
  }
  const scope = catalog === state.modelCatalog ? "" : " for this session";
  source.textContent = `${modelRatesUnit === "usd" ? "USD" : "AI credits"} per 1M tokens · 1 AI credit = $0.01 · ` +
    `From ${hostname ? `${hostname}'s` : "the desktop's"} Copilot catalog${scope}${catalog.stale ? " (cached)" : ""}.`;
  const reasons = new Map((catalog.picker?.disabled || []).map((d) => [d.id, d.reason]));
  const cards = modelRatesOrder(catalog, selection?.model).map((m) =>
    modelRateCard(m, { current: selection?.model === m.id, reason: reasons.get(m.id), unit: modelRatesUnit })
  );
  list.innerHTML = autoRateCard(catalog, selection) + cards.join("") ||
    `<p class="rates-note">The desktop hasn't listed any models.</p>`;
  if (scrollToCurrent) document.getElementById("modelRatesCurrent")?.scrollIntoView?.({ block: "center" });
}

function openModelRates() {
  const modal = document.getElementById("modelRatesModal");
  if (!modal) return;
  if (!modal.classList.contains("open")) {
    modal.classList.add("open");
    pushOverlayHistory("modelRatesModal");
  }
  document.querySelector(".app-shell")?.setAttribute("inert", "");
  renderModelRates({ scrollToCurrent: true });
  void loadModelCatalog();
  if (state.activeSessionId) void loadSessionModelCatalog(state.activeSessionId);
  document.getElementById("closeModelRatesBtn")?.focus();
}

function setModelRatesUnit(unit) {
  modelRatesUnit = unit === "usd" ? "usd" : "credits";
  try {
    localStorage.setItem("ra_model_rates_unit", modelRatesUnit);
  } catch {
    // Private mode or a full store: the choice just won't be remembered.
  }
  renderModelRates();
}

function defaultEffortFor(model) {
  // The desktop starts a model on its default effort (else Medium), else the weakest it offers.
  const efforts = model?.efforts || [];
  if (efforts.length === 0) return undefined;
  const preferred = model.defaultEffort || "medium";
  return efforts.includes(preferred) ? preferred : efforts.find((e) => e !== "none") || "none";
}

/** The model's "Context window" choices, labelled as the desktop does ("328K", "1.1M"). */
function contextTierOptions(model) {
  if (!model?.contextTiers && model?.longContextWindow) {
    // An older desktop that sends only the windows.
    return [{ id: "default", text: "Default context" }, { id: "long_context", text: "Long context" }];
  }
  const tiers = model?.contextTiers || [];
  if (tiers.length < 2) return [];
  const labels = tiers.map((t) => t.contextLabel);
  const distinct = labels.every((l) => l) && new Set(labels).size === labels.length;
  return tiers.map((t) => ({ id: t.id, text: distinct ? `${t.contextLabel} context` : t.label }));
}

function describeModelSelection(s) {
  const catalog = activeModelCatalog();
  const model = catalogModel(s.model);
  const autoLabel = catalog?.picker?.autoLabel || (offersCopilotFusion() ? "Copilot Fusion" : "Auto");
  const parts = [s.model === "auto" ? autoLabel : model?.name || s.model];
  if (s.model === "auto") {
    const tier = (catalog?.autoTiers || []).find((t) => t.id === s.autoTier);
    if (s.autoTier) parts.push(tier?.name || s.autoTier);
  } else {
    if (s.reasoningEffort) parts.push(EFFORT_LABELS[s.reasoningEffort] || s.reasoningEffort);
    if (s.contextTier === "long_context") {
      const long = contextTierOptions(model).find((t) => t.id === "long_context");
      if (long) parts.push(long.text);
    }
  }
  return parts.join(" · ");
}

function setModelControlsBusy(busy) {
  for (const id of ["sessionFusionToggle", "sessionModelSelect", "sessionAutoTierSelect", "sessionEffortSelect", "sessionContextTierSelect"]) {
    const el = document.getElementById(id);
    if (el) el.disabled = busy;
  }
}

function renderModelControls() {
  const modelSel = document.getElementById("sessionModelSelect");
  if (!modelSel) return;
  renderModelCatalogStatus();
  const s = state.activeSession;
  const catalog = activeModelCatalog();
  const models = catalog?.models || [];
  // A change waiting for the current turn to end is what the session runs next, so show it.
  const pending = modelConfigRequests.get(modelControlKey()) || s?.pendingModel || null;
  const sel = pending || s || {};
  const currentModel = sel.model || "auto";
  const isAuto = currentModel === "auto";
  const hasFusion = offersCopilotFusion(catalog);
  const busy = Boolean(pending?.switching);
  if (!busy) {
    rememberModelSelection(s);
    rememberModelSelection(pending);
  }
  setModelControlsBusy(busy);

  const byId = new Map(models.map((m) => [m.id, m]));
  const picker = catalog?.picker;
  const autoLabel = picker?.autoLabel || (hasFusion ? "Copilot Fusion" : "Auto");
  const option = (m, reason) => {
    const isAutoModel = m.id === "auto";
    const notes = isAutoModel && hasFusion ? [] : [m.badge, m.discountPercent ? `${m.discountPercent}% off` : ""].filter(Boolean);
    const disabled = reason !== undefined || m.enabled === false;
    return `<option value="${escapeHtml(m.id)}"${disabled ? " disabled" : ""}${reason ? ` title="${escapeHtml(reason)}"` : ""}>${escapeHtml(
      isAutoModel ? autoLabel : m.name
    )}${notes.length ? ` · ${escapeHtml(notes.join(" · "))}` : ""}${disabled && m.id === currentModel ? " (not available)" : ""}</option>`;
  };
  const listOptions = (ids) => ids.map((id) => byId.get(id)).filter(Boolean).map((m) => option(m)).join("");
  // Auto (Copilot Fusion) leads, then the desktop's featured models, "More models", and "Disabled models".
  let html = byId.has("auto") ? option(byId.get("auto")) : "";
  let disabledList;
  if (picker) {
    html += listOptions(picker.featured || []);
    if (picker.more?.length) html += `<optgroup label="More models">${listOptions(picker.more)}</optgroup>`;
    disabledList = picker.disabled || [];
  } else {
    // An older desktop without the layout: its models in catalog order.
    html += listOptions(models.filter((m) => m.id !== "auto" && m.enabled !== false).map((m) => m.id));
    disabledList = models.filter((m) => m.id !== "auto" && m.enabled === false).map((m) => ({ id: m.id, reason: m.policyTerms || "" }));
  }
  const disabledOptions = disabledList
    .map((d) => (byId.has(d.id) ? option(byId.get(d.id), d.reason || "This model isn't available to you.") : ""))
    .join("");
  if (disabledOptions) html += `<optgroup label="Disabled models">${disabledOptions}</optgroup>`;
  if (!html.includes(`value="${escapeHtml(currentModel)}"`)) {
    // Keep the session's model visible even when it isn't listed (not offered, or listed only as a level).
    const known = byId.get(currentModel);
    const label = known ? (currentModel === "auto" ? autoLabel : known.name) : currentModel;
    html = `<option value="${escapeHtml(currentModel)}" disabled>${escapeHtml(label)}${known || !catalog ? "" : " (not offered)"}</option>${html}`;
  }
  modelSel.innerHTML = html || `<option value="auto">Auto</option>`;
  modelSel.value = currentModel;
  modelSel.classList.toggle("pending", Boolean(pending));
  modelSel.title = pending ? "Pending model change" : "Model";

  const model = catalogModel(currentModel);
  const fusionToggle = document.getElementById("sessionFusionToggle");
  if (fusionToggle) {
    fusionToggle.style.display = hasFusion ? "" : "none";
    fusionToggle.setAttribute("aria-checked", String(isAuto));
    fusionToggle.classList.toggle("pending", Boolean(pending));
    fusionToggle.title = pending
      ? "Pending model change"
      : isAuto ? "Turn off Copilot Fusion and use a specific model" : "Let Copilot Fusion choose the models";
    // Sessions that publish no levels still accept plain Copilot Fusion; otherwise a usable level is needed.
    const tierIds = picker ? picker.autoTiers || [] : (catalog?.autoTiers || []).filter((t) => t.visible).map((t) => t.id);
    const canEnable = models.some((m) => m.id === "auto" && m.enabled) &&
      (tierIds.length === 0 || (catalog?.autoTiers || []).some((t) => t.enabled && tierIds.includes(t.id)));
    fusionToggle.disabled = busy || (!isAuto && !canEnable);
  }

  const tierSel = document.getElementById("sessionAutoTierSelect");
  if (tierSel) {
    const tiers = catalog?.autoTiers || [];
    const currentTier = sel.autoTier || "";
    // The levels the desktop lists (disabled ones too, so it's clear they exist), plus the session's own.
    const listed = picker?.autoTiers || tiers.filter((t) => t.visible).map((t) => t.id);
    const shown = tiers.filter((t) => listed.includes(t.id) || t.id === currentTier);
    if (isAuto && shown.length > 0) {
      let options = shown
        .map((t) => {
          const promo = t.enabled && t.promo?.discountPercent ? ` · ${t.promo.discountPercent}% off` : "";
          const detail = t.enabled ? "" : ` title="${escapeHtml(t.statusMessage || t.description || "Not available")}"`;
          return `<option value="${escapeHtml(t.id)}"${t.enabled ? "" : " disabled"}${detail}>${escapeHtml(t.name)}${escapeHtml(promo)}${
            t.enabled ? "" : " (not available)"
          }</option>`;
        })
        .join("");
      if (!currentTier) {
        // The session's level isn't recorded anywhere we can read; don't imply one.
        options = `<option value="" disabled>Level?</option>${options}`;
      } else if (!shown.some((t) => t.id === currentTier)) {
        options = `<option value="${escapeHtml(currentTier)}" disabled>${escapeHtml(currentTier)} (not offered)</option>${options}`;
      }
      tierSel.innerHTML = options;
      tierSel.value = currentTier;
      const tier = shown.find((t) => t.id === currentTier);
      tierSel.title = tier
        ? `${tier.name}: ${tier.description}${tier.promo?.message ? ` ${tier.promo.message}` : ""}`
        : hasFusion ? "Copilot Fusion effort level" : "Auto level";
      tierSel.setAttribute("aria-label", hasFusion ? "Copilot Fusion effort level" : "Auto level");
      tierSel.style.display = "";
    } else {
      tierSel.style.display = "none";
    }
    tierSel.classList.toggle("pending", Boolean(pending));
    const tierControl = document.getElementById("sessionAutoTierControl");
    if (tierControl) tierControl.style.display = tierSel.style.display;
  }

  const effortSel = document.getElementById("sessionEffortSelect");
  if (effortSel) {
    const efforts = model?.efforts || [];
    if (!isAuto && efforts.length > 0) {
      effortSel.innerHTML = efforts
        .map((e) => `<option value="${escapeHtml(e)}">${escapeHtml(EFFORT_LABELS[e] || e)}</option>`)
        .join("");
      effortSel.value = efforts.includes(sel.reasoningEffort) ? sel.reasoningEffort : defaultEffortFor(model);
      effortSel.style.display = "";
    } else if (!isAuto && !model && sel.reasoningEffort) {
      // No catalog entry to check against: show the session's effort as-is.
      effortSel.innerHTML = `<option value="${escapeHtml(sel.reasoningEffort)}">${escapeHtml(EFFORT_LABELS[sel.reasoningEffort] || sel.reasoningEffort)}</option>`;
      effortSel.value = sel.reasoningEffort;
      effortSel.style.display = "";
    } else {
      effortSel.style.display = "none";
    }
  }

  const ctxSel = document.getElementById("sessionContextTierSelect");
  if (ctxSel) {
    const tiers = isAuto ? [] : contextTierOptions(model);
    if (tiers.length > 0) {
      ctxSel.innerHTML = tiers.map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.text)}</option>`).join("");
      ctxSel.value = tiers.some((t) => t.id === sel.contextTier) ? sel.contextTier : "default";
      ctxSel.style.display = "";
    } else {
      ctxSel.style.display = "none";
    }
  }
}

let toastTimer = null;
function showToast(message, kind = "info", durationMs = 4000) {
  let el = document.getElementById("appToast");
  if (!el) {
    el = document.createElement("div");
    el.id = "appToast";
    el.setAttribute("role", "status");
    el.addEventListener("click", () => el.classList.remove("visible"));
    document.body.appendChild(el);
  }
  el.className = `app-toast app-toast-${kind}`;
  el.textContent = message;
  // Force a reflow so the transition restarts for back-to-back toasts.
  void el.offsetWidth;
  el.classList.add("visible");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("visible"), durationMs);
}

function renderMcpStrip() {
  const el = document.getElementById("mcpStrip");
  if (!el || !state.hostStatus) return;
  const servers = state.hostStatus.mcpServers || [];
  el.innerHTML = servers
    .filter((s) => s.enabled)
    .map(
      (s) =>
        `<span class="mcp-pill" title="${escapeHtml(s.tools.join(", "))}">${escapeHtml(
          s.name
        )}</span>`
    )
    .join("");
}

function syncArrangeSelects() {
  const grpSel = document.getElementById("sessionGroupBySelect");
  const srtSel = document.getElementById("sessionSortBySelect");
  if (grpSel && state.uiPrefs?.groupBy) grpSel.value = state.uiPrefs.groupBy;
  if (srtSel && state.uiPrefs?.sortBy) srtSel.value = state.uiPrefs.sortBy;
}

async function saveUiPrefsToServer() {
  try {
    localStorage.setItem("ra_ui_prefs_v1", JSON.stringify(state.uiPrefs));
    await apiFetch("/api/ui-prefs", {
      method: "POST",
      body: state.uiPrefs,
    });
  } catch {}
}

function togglePinSession(sessionId) {
  const pinned = [...(state.uiPrefs.pinnedSessionIds || [])];
  const idx = pinned.indexOf(sessionId);
  if (idx >= 0) {
    pinned.splice(idx, 1);
  } else {
    pinned.unshift(sessionId);
  }
  state.uiPrefs.pinnedSessionIds = pinned;
  renderSessionsList();
  saveUiPrefsToServer();
}

function toggleCollapsedParent(sessionId) {
  const collapsed = (state.uiPrefs.collapsedParentIds || []).filter((id) => id !== sessionId);
  if (collapsed.length === (state.uiPrefs.collapsedParentIds || []).length) collapsed.unshift(sessionId);
  state.uiPrefs.collapsedParentIds = collapsed;
  renderSessionsList();
  saveUiPrefsToServer();
}

function setChildSessionsCollapsed(collapse) {
  const parentIds = [...new Set(state.sessions.map((s) => s.parentSessionId).filter(Boolean))];
  const affected = new Set(parentIds);
  const others = (state.uiPrefs.collapsedParentIds || []).filter((id) => !affected.has(id));
  state.uiPrefs.collapsedParentIds = collapse ? [...parentIds, ...others] : others;
  renderSessionsList();
  saveUiPrefsToServer();
}

function moveSessionInOrder(sessionId, delta, currentIdsList) {
  const isPinned = (state.uiPrefs.pinnedSessionIds || []).includes(sessionId);
  if (isPinned) {
    const pinned = [...state.uiPrefs.pinnedSessionIds];
    const i = pinned.indexOf(sessionId);
    const nextIdx = i + delta;
    if (i < 0 || nextIdx < 0 || nextIdx >= pinned.length) return;
    const [item] = pinned.splice(i, 1);
    pinned.splice(nextIdx, 0, item);
    state.uiPrefs.pinnedSessionIds = pinned;
  } else {
    const baseOrder =
      state.uiPrefs.sessionOrderIds && state.uiPrefs.sessionOrderIds.length > 0
        ? [...state.uiPrefs.sessionOrderIds]
        : [...currentIdsList];
    // Ensure all current IDs exist in baseOrder
    for (const id of currentIdsList) {
      if (!baseOrder.includes(id)) baseOrder.push(id);
    }
    const i = baseOrder.indexOf(sessionId);
    const nextIdx = i + delta;
    if (i < 0 || nextIdx < 0 || nextIdx >= baseOrder.length) return;
    const [item] = baseOrder.splice(i, 1);
    baseOrder.splice(nextIdx, 0, item);
    state.uiPrefs.sessionOrderIds = baseOrder;
    state.uiPrefs.sortBy = "custom";
    syncArrangeSelects();
  }
  renderSessionsList();
  saveUiPrefsToServer();
}

function renderSessionCardHtml(s, depth = 0, tree = null) {
  const isChild = depth > 0;
  const isActive = s.id === state.activeSessionId;
  const isPinned = (state.uiPrefs?.pinnedSessionIds || []).includes(s.id);
  let badgeClass = s.isRunning ? "badge-busy" : "badge-idle";
  let badgeText = s.isRunning ? "Running" : "";
  if (sessionPermissions(s).length) {
    badgeClass = "badge-alert";
    badgeText = "Permission";
  } else if (s.awaitingUserInput) {
    badgeClass = "badge-alert";
    badgeText = "Input";
  } else if (s.awaitingPlanApproval) {
    badgeClass = "badge-alert";
    badgeText = "Plan";
  } else if (s.wasInterrupted && !s.isRunning) {
    badgeClass = "badge-alert";
    badgeText = "Paused";
  }

  const children = state.sessions.filter((x) => x.parentSessionId === s.id);
  const runningAgents = (s.counts?.runningSubAgents || 0) + children.filter((x) => x.isRunning).length;
  const totalAgents = s.counts?.subAgents || 0;
  const childCount = children.length;
  let subAgentBadgeHtml = "";
  if (runningAgents > 0) {
    subAgentBadgeHtml = `<span class="subagent-badge" title="Active background sub-agents">⚡ ${runningAgents} agent${runningAgents > 1 ? "s" : ""}</span>`;
  } else if (totalAgents > 0 || childCount > 0) {
    const countLabel = totalAgents + childCount;
    subAgentBadgeHtml = `<span class="subagent-badge" title="Sub-agents / child sessions">${countLabel} sub-agent${countLabel > 1 ? "s" : ""}</span>`;
  } else if (s.parentSessionId && !isChild) {
    subAgentBadgeHtml = `<span class="subagent-badge" title="Child / Sub-session">Sub-session</span>`;
  }

  // tree.hidden lists every descendant a collapsed parent is currently hiding.
  let treeToggleHtml = "";
  let hiddenSummaryHtml = "";
  let containsActive = false;
  if (tree) {
    const hidden = tree.hidden || [];
    const label = tree.collapsed
      ? `Show ${hidden.length} sub-session${hidden.length === 1 ? "" : "s"}`
      : "Hide sub-sessions";
    treeToggleHtml = `<button class="session-action-btn collapse-children-btn" data-session-id="${escapeHtml(s.id)}" aria-expanded="${tree.collapsed ? "false" : "true"}" title="${label}" aria-label="${label}">${tree.collapsed ? `▸<span class="collapse-children-count">${hidden.length}</span>` : "▾"}</button>`;
    const waiting = hidden.filter((d) => sessionPermissions(d).length || d.awaitingUserInput || d.awaitingPlanApproval).length;
    if (waiting) {
      hiddenSummaryHtml = `<span class="badge badge-alert" title="Hidden sub-sessions waiting for you">⚠ ${waiting}</span>`;
    }
    containsActive = hidden.some((d) => d.id === state.activeSessionId);
  }

  return `
    <div class="session-card ${isActive ? "active" : ""} ${isChild ? "child-session" : ""} ${containsActive ? "contains-active" : ""}" ${depth > 1 ? `style="margin-left:${14 * Math.min(depth, 4)}px"` : ""} data-session-id="${escapeHtml(s.id)}"${containsActive ? ` title="The open sub-session is inside this collapsed group"` : ""}>
      <div class="session-card-top">
        ${treeToggleHtml}
        <div class="session-card-title">${isChild ? "↳ " : ""}${escapeHtml(s.title)}</div>
        <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
          ${subAgentBadgeHtml}
          ${hiddenSummaryHtml}
          ${badgeText ? `<span class="badge ${badgeClass}">${badgeText}</span>` : ""}
        </div>
      </div>
      <div class="session-card-meta">
        ${s.accountLogin ? `<span style="color:var(--text-secondary);">@${escapeHtml(s.accountLogin)}</span>` : ""}
        ${s.branch ? `<span>#${escapeHtml(s.branch)}</span>` : ""}
        <span>${formatTimeAgo(s.updatedAt)}</span>
        <div class="session-card-actions">
          <button class="session-action-btn move-up-btn" data-session-id="${escapeHtml(s.id)}" title="Move Up">↑</button>
          <button class="session-action-btn move-down-btn" data-session-id="${escapeHtml(s.id)}" title="Move Down">↓</button>
          <button class="session-action-btn pin-btn ${isPinned ? "pinned" : ""}" data-session-id="${escapeHtml(s.id)}" title="${isPinned ? "Unpin session" : "Pin session to top"}">${isPinned ? "★" : "☆"}</button>
        </div>
      </div>
    </div>
  `;
}

function renderSessionsList() {
  const listEl = document.getElementById("sessionsList");
  const searchVal = (document.getElementById("sessionSearchInput")?.value || "")
    .trim()
    .toLowerCase();
  if (!listEl) return;

  const pinnedIds = state.uiPrefs?.pinnedSessionIds || [];
  const orderIds = state.uiPrefs?.sessionOrderIds || [];
  const groupBy = state.uiPrefs?.groupBy || "project";
  const sortBy = state.uiPrefs?.sortBy || "custom";

  const orderIndexMap = new Map(orderIds.map((id, idx) => [id, idx]));

  const sortItems = (arr) => {
    return [...arr].sort((a, b) => {
      if (sortBy === "title") {
        return (a.title || "").localeCompare(b.title || "");
      }
      if (sortBy === "recent") {
        return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
      }
      // "custom": respect orderIds first, then running status, then updatedAt
      const ia = orderIndexMap.has(a.id) ? orderIndexMap.get(a.id) : 999999;
      const ib = orderIndexMap.has(b.id) ? orderIndexMap.get(b.id) : 999999;
      if (ia !== ib) return ia - ib;
      if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
      return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    });
  };

  const filtered = sortItems(
    state.sessions.filter((s) => {
      if (!searchVal) return true;
      const hay = `${s.title} ${s.projectName || ""} ${s.repository || ""} ${s.branch || ""}`.toLowerCase();
      return hay.includes(searchVal);
    })
  );

  const visibleOrderIds = filtered.map((s) => s.id);

  if (searchVal) {
    listEl.innerHTML = filtered.map((s) => renderSessionCardHtml(s)).join("");
  } else {
    const pinnedSet = new Set(pinnedIds);
    const byId = new Map(filtered.map((s) => [s.id, s]));
    const pinnedSessions = pinnedIds.map((id) => byId.get(id)).filter(Boolean);
    const unpinned = filtered.filter((s) => !pinnedSet.has(s.id));

    const pinSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.5"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`;
    const folderSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;
    const chatSvg = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`;

    const sectionsHtml = [];
    if (pinnedSessions.length > 0) {
      sectionsHtml.push(
        `<div class="session-group-label" style="color:#58a6ff;">${pinSvg} <span>Pinned (${pinnedSessions.length})</span></div>` +
          pinnedSessions.map((s) => renderSessionCardHtml(s)).join("")
      );
    }

    if (groupBy === "flat") {
      sectionsHtml.push(
        `<div class="session-group-label">${folderSvg} <span>All Sessions (${unpinned.length})</span></div>` +
          unpinned.map((s) => renderSessionCardHtml(s)).join("")
      );
    } else if (groupBy === "status") {
      const activeList = unpinned.filter(
        (s) => s.isRunning || s.awaitingUserInput || s.awaitingPlanApproval || sessionPermissions(s).length
      );
      const idleList = unpinned.filter(
        (s) => !(s.isRunning || s.awaitingUserInput || s.awaitingPlanApproval || sessionPermissions(s).length)
      );
      if (activeList.length > 0) {
        sectionsHtml.push(
          `<div class="session-group-label" style="color:var(--success);"><span>● Active &amp; Waiting (${activeList.length})</span></div>` +
            activeList.map((s) => renderSessionCardHtml(s)).join("")
        );
      }
      if (idleList.length > 0) {
        sectionsHtml.push(
          `<div class="session-group-label"><span>Idle Sessions (${idleList.length})</span></div>` +
            idleList.map((s) => renderSessionCardHtml(s)).join("")
        );
      }
    } else {
      // "project": Group by Project folders with child session nesting under parent
      const unpinnedById = new Map(unpinned.map((s) => [s.id, s]));
      const childrenByParent = new Map();
      for (const s of unpinned) {
        if (s.parentSessionId && unpinnedById.has(s.parentSessionId)) {
          const arr = childrenByParent.get(s.parentSessionId) || [];
          arr.push(s);
          childrenByParent.set(s.parentSessionId, arr);
        }
      }

      const rendered = new Set();
      const collapsedIds = new Set(state.uiPrefs?.collapsedParentIds || []);
      const descendantsOf = (id, seen) =>
        (childrenByParent.get(id) || []).flatMap((k) => {
          if (seen.has(k.id)) return [];
          seen.add(k.id);
          return [k, ...descendantsOf(k.id, seen)];
        });
      const renderWithChildren = (s, depth = 0) => {
        if (rendered.has(s.id)) return "";
        rendered.add(s.id);
        const kids = (childrenByParent.get(s.id) || []).filter((k) => !rendered.has(k.id));
        if (!kids.length) return renderSessionCardHtml(s, depth);
        if (collapsedIds.has(s.id)) {
          const hidden = descendantsOf(s.id, new Set(rendered));
          for (const d of hidden) rendered.add(d.id);
          return renderSessionCardHtml(s, depth, { collapsed: true, hidden });
        }
        return (
          renderSessionCardHtml(s, depth, { collapsed: false }) +
          kids.map((k) => renderWithChildren(k, depth + 1)).join("")
        );
      };

      const nestedParentIds = [...childrenByParent.keys()];
      if (nestedParentIds.length > 0) {
        const allCollapsed = nestedParentIds.every((id) => collapsedIds.has(id));
        sectionsHtml.unshift(
          `<div class="session-tree-controls"><button class="session-tree-toggle-all" data-collapse="${allCollapsed ? "0" : "1"}">${allCollapsed ? "▾ Expand all sub-sessions" : "▸ Collapse all sub-sessions"}</button></div>`
        );
      }

      const topLevel = unpinned.filter((s) => !(s.parentSessionId && unpinnedById.has(s.parentSessionId)));
      const projectGroups = new Map();
      const chats = [];

      for (const s of topLevel) {
        if (s.sessionType === "general_chat" && !s.projectName) {
          chats.push(s);
        } else {
          const key = s.projectName || s.repository || "Workspace";
          const grp = projectGroups.get(key) || [];
          grp.push(s);
          projectGroups.set(key, grp);
        }
      }

      for (const [projName, items] of projectGroups.entries()) {
        sectionsHtml.push(
          `<div class="session-group-label">${folderSvg} <span>${escapeHtml(projName)}</span></div>` +
            items.map((s) => renderWithChildren(s)).join("")
        );
      }
      if (chats.length > 0) {
        sectionsHtml.push(
          `<div class="session-group-label">${chatSvg} <span>Chats</span></div>` +
            chats.map((s) => renderWithChildren(s)).join("")
        );
      }
      // An inconsistent parent cycle has no root; keep its sessions accessible.
      for (const s of unpinned) if (!rendered.has(s.id)) sectionsHtml.push(renderWithChildren(s));
    }

    listEl.innerHTML = sectionsHtml.join("");
  }

  listEl.querySelectorAll(".pin-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const id = btn.getAttribute("data-session-id");
      if (id) togglePinSession(id);
    });
  });

  listEl.querySelectorAll(".collapse-children-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const id = btn.getAttribute("data-session-id");
      if (id) toggleCollapsedParent(id);
    });
  });

  listEl.querySelectorAll(".session-tree-toggle-all").forEach((btn) => {
    btn.addEventListener("click", () => setChildSessionsCollapsed(btn.getAttribute("data-collapse") === "1"));
  });

  listEl.querySelectorAll(".move-up-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const id = btn.getAttribute("data-session-id");
      if (id) moveSessionInOrder(id, -1, visibleOrderIds);
    });
  });

  listEl.querySelectorAll(".move-down-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const id = btn.getAttribute("data-session-id");
      if (id) moveSessionInOrder(id, 1, visibleOrderIds);
    });
  });

  listEl.querySelectorAll(".session-card").forEach((card) => {
    card.addEventListener("click", () => {
      const id = card.getAttribute("data-session-id");
      if (id) selectSession(id);
    });
  });
}

function renderStopControl() {
  const button = document.getElementById("abortSessionBtn");
  if (!button) return;
  const stopping = stoppingSessions.has(modelControlKey());
  button.style.display = state.activeSession?.isRunning || stopping ? "inline-flex" : "none";
  button.disabled = stopping;
  button.textContent = stopping ? "Stopping…" : "Stop";
}

function renderSessionHeader() {
  const s = state.activeSession;
  if (!s) return;

  const topTitle = document.getElementById("topbarPrimaryTitle");
  if (topTitle) topTitle.textContent = s.title;

  let badgeClass = "badge badge-idle";
  let badgeText = "IDLE";
  if (sessionPermissions(s).length) {
    badgeClass = "badge badge-alert";
    badgeText = "PERMISSION";
  } else if (s.awaitingUserInput) {
    badgeClass = "badge badge-alert";
    badgeText = "INPUT";
  } else if (s.awaitingPlanApproval) {
    badgeClass = "badge badge-alert";
    badgeText = "PLAN";
  } else if (s.isRunning) {
    badgeClass = "badge badge-busy";
    badgeText = "RUNNING";
  }

  const topBadge = document.getElementById("topbarSessionBadge");
  if (topBadge) {
    topBadge.className = badgeClass;
    topBadge.textContent = badgeText;
  }

  const hostText = document.getElementById("hostStatusText");
  if (hostText) {
    const repoShort = s.projectName || (s.repository ? s.repository.split("/").pop() : "");
    const branchShort = s.branch ? `#${s.branch}` : "";
    hostText.textContent =
      [repoShort, branchShort, s.model ? describeModelSelection(s) : ""].filter(Boolean).join(" • ") ||
      `${state.hostStatus?.hostname || "Desktop"} • Live`;
  }

  renderSessionModeControl();
  renderWorkspaceStatusBar();

  renderModelControls();
  void loadSessionModelCatalog(state.activeSessionId);

  renderStopControl();

  // Update tab counts (show human-meaningful messages rather than raw tool sub-steps)
  const meaningfulTurns = state.turns.filter((t) => t.role === "user" || Boolean(t.content)).length;
  document.getElementById("streamTabCount").textContent = String(meaningfulTurns || state.turns.length);
  document.getElementById("artifactsTabCount").textContent = String(state.artifacts.length);
  const queuedReviews = state.reviews.filter((r) => r.status === "queued").length;
  document.getElementById("reviewsTabCount").textContent = String(queuedReviews);
  document.getElementById("todosTabCount").textContent = String(state.todos.length);

  const ctxMeter = document.getElementById("contextMeterText");
  if (ctxMeter) {
    if (s.contextWindow && s.contextWindow.tokenLimit > 0) {
      const pct = Math.round((s.contextWindow.currentTokens / s.contextWindow.tokenLimit) * 100);
      ctxMeter.textContent = `${Math.round(
        s.contextWindow.currentTokens / 1000
      )}k/${Math.round(s.contextWindow.tokenLimit / 1000)}k (${pct}%)`;
    } else {
      ctxMeter.textContent = "";
    }
  }
}

const artifactDateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function renderArtifactTimestamp(art) {
  const timestamp = art.publishedAt || art.recordedAt || art.updatedAt;
  if (!timestamp) return "";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  const label = art.publishedAt ? "Published" : art.recordedAt ? "Recorded" : "Modified";
  return `<time class="artifact-time" datetime="${date.toISOString()}">${label} ${escapeHtml(artifactDateTime.format(date))}</time>`;
}

function renderInlineArtifactThumb(art) {
  const authedUrl = withTokenUrl(art.url);
  const ext = art.name.split(".").pop()?.toUpperCase() || "FILE";
  const caption = `<span class="inline-artifact-label">${escapeHtml(art.name)}</span>${renderArtifactTimestamp(art)}`;
  if (art.category === "video" || art.category === "audio") {
    return `<button type="button" class="inline-artifact-card media-card" data-artifact-id="${escapeHtml(art.id)}">
      <span class="inline-artifact-3d"><span class="media-play-icon">&#9654;</span>${escapeHtml(art.category.toUpperCase())} / ${escapeHtml(ext)}</span>
      ${caption}
    </button>`;
  }
  if (art.category === "image") {
    return `
      <div class="inline-artifact-card" data-artifact-id="${escapeHtml(art.id)}">
        <img class="inline-artifact-thumb" src="${escapeHtml(authedUrl)}" loading="lazy" alt="${escapeHtml(art.name)}" />
        ${caption}
      </div>
    `;
  }
  if (art.category === "3d") {
    return `
      <div class="inline-artifact-card" data-artifact-id="${escapeHtml(art.id)}">
        <div class="inline-artifact-3d">
          <span style="font-size: 24px;">🧊</span>
          <span>3D ${escapeHtml(ext)}</span>
        </div>
        ${caption}
      </div>
    `;
  }
  if (ext === "APK" || ext === "EXE" || ext === "ZIP") {
    return `
      <div class="inline-artifact-card" data-artifact-id="${escapeHtml(art.id)}" style="border-color: rgba(34, 197, 94, 0.4);">
        <div class="inline-artifact-3d" style="background: radial-gradient(circle at center, rgba(20, 83, 45, 0.55) 0%, #090d16 100%); color: #4ade80;">
          <span style="font-size: 24px;">⬇</span>
          <span>INSTALL ${escapeHtml(ext)}</span>
        </div>
        ${caption}
      </div>
    `;
  }
  return `
    <div class="inline-artifact-card" data-artifact-id="${escapeHtml(art.id)}">
      <div class="inline-artifact-3d" style="background: #111827; color: var(--accent);">
        <span style="font-size: 22px;">📄</span>
        <span>${escapeHtml(ext)}</span>
      </div>
      ${caption}
    </div>
  `;
}

function isStreamNearBottom(pane) {
  if (!pane) return true;
  return pane.scrollHeight - pane.scrollTop - pane.clientHeight <= 95;
}

function updateJumpToBottomButton() {
  const btn = document.getElementById("jumpToBottomBtn");
  if (!btn) return;
  btn.style.display = !state.stickToBottom && state.activeTab === "stream" ? "inline-flex" : "none";
}

let programmaticScrollUntil = 0;

function scrollStreamToBottomIfSticky(force = false) {
  const pane = document.getElementById("tab-stream");
  if (!pane) return;
  if (force || state.stickToBottom) {
    state.stickToBottom = true;
    const snapBottom = () => {
      programmaticScrollUntil = Date.now() + 220;
      pane.scrollTop = pane.scrollHeight + 10000;
      updateJumpToBottomButton();
    };
    snapBottom();
    requestAnimationFrame(() => {
      if (force || state.stickToBottom) {
        snapBottom();
        setTimeout(() => {
          if (force || state.stickToBottom) snapBottom();
        }, 65);
        setTimeout(() => {
          if (force || state.stickToBottom) snapBottom();
        }, 180);
      }
    });
  }
}

function formatNativeToolRow(tc) {
  const name = tc.mcpToolName || tc.toolName || "tool";
  const args = tc.arguments || {};
  let iconClass = "";
  let iconText = "FN";
  let primaryLabel = tc.toolTitle || tc.intentionSummary || name;
  let secondaryText = "";

  const fileLangBadge = (filePath) => {
    const ext = (String(filePath || "").split(".").pop() || "").toLowerCase();
    if (ext === "ts" || ext === "tsx") return { cls: "ts", txt: "TS" };
    if (ext === "js" || ext === "mjs" || ext === "jsx") return { cls: "js", txt: "JS" };
    if (ext === "py") return { cls: "py", txt: "PY" };
    if (ext === "java") return { cls: "py", txt: "JV" };
    if (ext === "cs") return { cls: "mcp", txt: "C#" };
    if (ext === "md") return { cls: "thought", txt: "MD" };
    if (ext === "html" || ext === "css") return { cls: "ts", txt: ext.toUpperCase() };
    return { cls: "thought", txt: "FILE" };
  };

  const baseName = (p) => String(p || "").split(/[\\/]/).pop() || String(p || "");
  const toRelativePath = (p) => {
    const raw = String(p || "");
    const cwd = state.activeSession?.cwd || "";
    if (cwd && raw.toLowerCase().startsWith(cwd.toLowerCase())) {
      return raw.slice(cwd.length).replace(/^[\\/]+/, "").replace(/\\/g, "/");
    }
    return raw.replace(/\\/g, "/");
  };

  if (tc.mcpServerName) {
    iconClass = "mcp";
    iconText = "MCP";
    primaryLabel = `${tc.mcpServerName} · ${name}`;
    secondaryText = tc.toolTitle || JSON.stringify(args).slice(0, 120);
  } else if (name === "powershell" || name === "bash") {
    iconClass = "sh";
    iconText = ">_";
    primaryLabel = String(args.description || tc.toolTitle || "Run shell command");
    secondaryText = String(args.command || "").replace(/\s+/g, " ").trim();
  } else if (name === "read_powershell" || name === "stop_powershell") {
    iconClass = "sh";
    iconText = ">_";
    primaryLabel = name === "read_powershell" ? "Read shell output" : "Stop shell session";
    secondaryText = args.shellId ? `shellId: ${args.shellId}` : "";
  } else if (name === "view") {
    const b = fileLangBadge(args.path);
    iconClass = b.cls;
    iconText = b.txt;
    const range = Array.isArray(args.view_range) ? `:${args.view_range[0]}-${args.view_range[1]}` : "";
    primaryLabel = `View ${baseName(args.path)}${range}`;
    secondaryText = toRelativePath(args.path);
  } else if (name === "edit" || name === "create") {
    const b = fileLangBadge(args.path);
    iconClass = b.cls;
    iconText = b.txt;
    primaryLabel = `${name === "create" ? "Create" : "Edit"} ${baseName(args.path)}`;
    secondaryText = toRelativePath(args.path);
  } else if (name === "read_agent" || name === "write_agent") {
    iconClass = "mcp";
    iconText = "SUB";
    const rawTargetId = String(
      args.agent_id || (Array.isArray(args.agent_ids) ? args.agent_ids[0] : "agent")
    );
    const matchedSa =
      tc.subAgent ||
      (state.subAgents || []).find(
        (a) =>
          a.agentId === rawTargetId ||
          a.id === rawTargetId ||
          a.name === rawTargetId ||
          a.toolCallId === rawTargetId
      );
    const displayTarget = matchedSa ? matchedSa.name : rawTargetId;
    const targetCallId = matchedSa ? matchedSa.toolCallId : "";
    primaryLabel = `${name === "read_agent" ? "Read sub-agent" : "Message sub-agent"} [${displayTarget}]`;
    secondaryText =
      name === "write_agent" && typeof args.message === "string"
        ? args.message.replace(/\s+/g, " ").trim().slice(0, 90)
        : tc.intentionSummary || "";
    if (targetCallId) {
      return `
        <div class="native-cli-row" style="display:flex;align-items:center;gap:6px;padding:4px 6px;">
          <span class="native-cli-icon ${iconClass}">${escapeHtml(iconText)}</span>
          <span class="native-cli-title" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(primaryLabel)}</span>
          <span class="native-cli-sub" style="flex-shrink:0;">${escapeHtml(secondaryText)}</span>
          <button class="btn btn-sm open-subagent-stream-btn" data-subagent-id="${escapeHtml(targetCallId)}" style="padding:2px 7px;font-size:10.5px;color:#d2a8ff;border-color:rgba(163,113,247,0.45);">Inspect →</button>
        </div>
      `;
    }
  } else if (name === "task" || tc.subAgent) {
    const sa = tc.subAgent || {};
    iconClass = "mcp";
    iconText = sa.mode === "background" || args.mode === "background" ? "BG" : "SUB";
    const agentName = sa.name || args.name || args.agent_id || "sub-agent";
    const agentType = sa.agentType || args.agent_type || "agent";
    const desc = sa.description || args.description || tc.toolTitle || agentName;
    const targetCallId = sa.toolCallId || tc.toolCallId || "";
    primaryLabel = `Sub-Agent [${agentName}] · ${desc}`;
    const statsParts = [agentType];
    if (sa.model) statsParts.push(sa.model);
    if (sa.totalToolCalls) statsParts.push(`${sa.totalToolCalls} tools`);
    if (sa.totalTokens) statsParts.push(`${formatCompactNum(sa.totalTokens)} tok`);
    if (sa.durationMs) statsParts.push(`${Math.round(sa.durationMs / 1000)}s`);
    secondaryText = statsParts.join(" · ");
    if (targetCallId) {
      return `
        <div class="native-cli-row" style="display:flex;align-items:center;gap:6px;padding:4px 6px;">
          <span class="native-cli-icon ${iconClass}">${escapeHtml(iconText)}</span>
          <span class="native-cli-title" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(primaryLabel)}</span>
          <span class="native-cli-sub" style="flex-shrink:0;">${escapeHtml(secondaryText)}</span>
          <button class="btn btn-sm open-subagent-stream-btn" data-subagent-id="${escapeHtml(targetCallId)}" style="padding:2px 7px;font-size:10.5px;color:#d2a8ff;border-color:rgba(163,113,247,0.45);">Inspect →</button>
        </div>
      `;
    }
  } else if (name === "grep" || name === "glob") {
    iconClass = "ts";
    iconText = "FIND";
    primaryLabel = `${name === "grep" ? "Grep" : "Glob"} ${args.pattern || ""}`;
    secondaryText = args.glob || ( args.paths ? JSON.stringify(args.paths) : "" );
  } else {
    iconClass = "thought";
    iconText = "TOOL";
    primaryLabel = tc.toolTitle || tc.intentionSummary || name;
    secondaryText = Object.keys(args).length > 0 ? JSON.stringify(args).slice(0, 120) : "";
  }

  const statusHtml =
    tc.status === "completed"
      ? `<span class="native-cli-status" style="color:var(--success)">●</span>`
      : tc.status === "failed"
      ? `<span class="native-cli-status" style="color:var(--danger)">✕</span>`
      : `<span class="native-cli-status" style="color:var(--warning)">…</span>`;

  return `
    <details class="native-cli-row">
      <summary>
        <span class="native-cli-icon ${iconClass}">${escapeHtml(iconText)}</span>
        <span class="native-cli-title">${escapeHtml(primaryLabel)}</span>
        ${secondaryText ? `<span class="native-cli-sub">${escapeHtml(secondaryText)}</span>` : `<span class="native-cli-sub"></span>`}
        ${statusHtml}
      </summary>
      <div class="tool-call-details">Args: ${escapeHtml(
        JSON.stringify(args, null, 2)
      )}${tc.resultPreview ? `\n\nResult:\n${escapeHtml(tc.resultPreview)}` : ""}</div>
    </details>
  `;
}

function formatNativeThoughtRow(reasoningText) {
  if (!reasoningText) return "";
  const cleanPreview = String(reasoningText)
    .replace(/\*\*([^*]+)\*\*/g, "$1 —")
    .replace(/[`#*>-]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 115);
  return `
    <details class="native-cli-row">
      <summary>
        <span class="native-cli-icon thought">···</span>
        <span class="native-cli-title" style="color:var(--text-secondary);">Thought</span>
        <span class="native-cli-sub">${escapeHtml(cleanPreview)}</span>
      </summary>
      <div class="reasoning-content" style="padding:6px 4px 2px;">${escapeHtml(reasoningText)}</div>
    </details>
  `;
}

function activityTime(value) {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : -Infinity;
}

// Detail payloads are replaced, not mutated. Reuse this scan across the picker,
// cards and change fingerprint until the next snapshot arrives.
const subAgentActivityCache = new WeakMap();
function subAgentActivity(agent) {
  if (subAgentActivityCache.has(agent)) return subAgentActivityCache.get(agent);
  let latest = Math.max(activityTime(agent.updatedAt), activityTime(agent.startedAt), activityTime(agent.completedAt));
  for (const turn of agent.turns || []) {
    latest = Math.max(latest, activityTime(turn.timestamp));
    for (const tool of turn.toolCalls || []) {
      latest = Math.max(latest, activityTime(tool.startedAt), activityTime(tool.completedAt));
    }
  }
  subAgentActivityCache.set(agent, latest);
  return latest;
}

function rankedAgents(sessionId) {
  if (!sessionId) return [];
  return [
    ...state.sessions.filter((s) => s.parentSessionId === sessionId).map((s) => ({
      kind: "session", id: s.id, name: s.title, running: s.isRunning,
      time: activityTime(s.updatedAt), item: s,
    })),
    ...state.subAgents.map((a) => ({
      kind: "task", id: a.toolCallId, name: a.name, running: a.status === "running",
      time: subAgentActivity(a), item: a,
    })),
  ].sort((a, b) => b.time - a.time || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
}

function openAgentTarget(kind, id) {
  if (state.activeTab !== "stream") document.querySelector('.view-tab[data-tab="stream"]')?.click();
  if (kind === "session") {
    selectSession(id);
    return;
  }
  state.activeSubAgentId = kind === "task" ? id : null;
  state.activeDetachedShellId = kind === "shell" ? id : null;
  renderAgentHierarchyBar();
  renderTurns(kind === "task");
}

function renderWorkspaceStatusBar() {
  const bar = document.getElementById("workspaceStatusBar");
  if (!bar) return;
  const s = state.activeSession;
  if (!s) {
    bar.innerHTML = "";
    bar.dataset.rendered = "";
    return;
  }

  const pills = [];
  // Unattended Autopilot fails quietly without tool approval, so that warning leads.
  if (autopilotRejectsTools(s)) pills.push(toolPermissionPill(s));
  const d = state.diff || s.diffStats;
  if (d && (d.filesChanged > 0 || d.insertions > 0 || d.deletions > 0)) {
    pills.push(
      `<button class="ws-pill" data-jump-tab="reviews">Changes <span class="ins">+${d.insertions || 0}</span> <span class="del">-${d.deletions || 0}</span></button>`
    );
  }

  const totalTodos = state.todos.length || s.counts?.todos || 0;
  const doneTodos =
    state.todos.length > 0
      ? state.todos.filter((t) => t.status === "done").length
      : s.counts?.todosDone || 0;
  if (totalTodos > 0) {
    pills.push(
      `<button class="ws-pill" data-jump-tab="todos">Plan <span style="color:#94a3b8">${doneTodos}/${totalTodos}</span></button>`
    );
  }

  const artCount = state.artifacts.length || s.counts?.artifacts || 0;
  if (artCount > 0) {
    pills.push(
      `<button class="ws-pill" data-jump-tab="artifacts">Artifacts <span style="color:#94a3b8">${artCount}</span></button>`
    );
  }

  const childSessionsCount = state.sessions.filter((x) => x.parentSessionId === s.id).length;
  const subAgentsCount = (state.subAgents?.length || s.counts?.subAgents || 0) + childSessionsCount;
  if (subAgentsCount > 0) {
    const runningCount =
      (state.subAgents ? state.subAgents.filter((a) => a.status === "running").length : s.counts?.runningSubAgents || 0) +
      state.sessions.filter((x) => x.parentSessionId === s.id && x.isRunning).length;
    pills.push(
      `<button class="ws-pill" data-jump-tab="todos" data-jump-agents title="View Sub-Agents &amp; Child Sessions">Agents <span style="color:${
        runningCount > 0 ? "#d2a8ff" : "#94a3b8"
      }">${runningCount > 0 ? `${runningCount} active / ` : ""}${subAgentsCount}</span></button>`
    );
  }

  const q = state.hostStatus?.quota;
  if (q && q.premium) {
    const pctLeft = Math.round(q.premium.percentRemaining);
    const pctColor = pctLeft < 15 ? "#f87171" : pctLeft < 35 ? "#fbbf24" : "#4ade80";
    pills.push(
      `<button class="ws-pill" data-jump-tab="todos" title="Monthly Copilot Premium Quota (${q.plan.toUpperCase()})">Quota <span style="color:${pctColor}">${pctLeft}% left</span></button>`
    );
  }

  if (!autopilotRejectsTools(s)) pills.push(toolPermissionPill(s));

  pills.push(
    `<button id="toggleTraceModePill" class="ws-pill" title="Toggle between Auto-grouped historical steps and Full expanded CLI trace">Trace <span style="color:#7dd3fc">${
      state.expandAllTrace ? "Full" : "Smart"
    }</span></button>`
  );

  const html = pills.join("");
  // Re-rendering on every refresh would swallow taps on the pills.
  if (bar.dataset.rendered === html) return;
  bar.dataset.rendered = html;
  bar.innerHTML = html;
  document.getElementById("toolPermissionPill")?.addEventListener("click", openPermissionMode);
  bar.querySelectorAll(".ws-pill[data-jump-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetTab = btn.getAttribute("data-jump-tab");
      if (targetTab) {
        document.querySelector(`.view-tab[data-tab="${targetTab}"]`)?.click();
        if (btn.hasAttribute("data-jump-agents")) document.getElementById("subAgentsContainer")?.scrollIntoView({ block: "start" });
      }
    });
  });
  document.getElementById("toggleTraceModePill")?.addEventListener("click", () => {
    state.expandAllTrace = !state.expandAllTrace;
    localStorage.setItem("ra_expand_all_trace", state.expandAllTrace ? "1" : "0");
    renderWorkspaceStatusBar();
    renderTurns(false);
  });
}

function renderAgentHierarchyBar() {
  const bar = document.getElementById("agentHierarchyBar");
  if (!bar) return;
  const s = state.activeSession;
  if (!s) {
    bar.style.display = "none";
    return;
  }

  const parentSess = s.parentSessionId
    ? state.sessions.find((x) => x.id === s.parentSessionId)
    : null;
  const agents = rankedAgents(s.id);
  const detachedShells = state.detachedShells || [];

  if (!parentSess && !agents.length && !detachedShells.length) {
    bar.style.display = "none";
    return;
  }

  bar.style.display = "flex";
  const picker = document.getElementById("agentJumpSelect");
  const running = agents.filter((a) => a.running);
  const group = (label, items) => items.length ? `<optgroup label="${label}">${items.map((a) =>
    `<option data-kind="${a.kind}" value="${escapeHtml(a.id)}">${escapeHtml(a.name)} · ${
      a.kind === "task" ? escapeHtml(a.item.description || "Task") : "Child chat"}</option>`
  ).join("")}</optgroup>` : "";
  const options = `<option value="">${running.length ? `Active (${running.length})` : "Jump to agent"}</option>` +
    group("Active · newest first", running) + group("Other agents · newest first", agents.filter((a) => !a.running));
  picker.hidden = !agents.length;
  if (picker.dataset.rendered !== options) {
    picker.innerHTML = options;
    picker.dataset.rendered = options;
  }
  const pills = [];

  if (parentSess) {
    pills.push(
      `<button class="hierarchy-node-pill" data-jump-session="${escapeHtml(parentSess.id)}" title="Jump to Parent Coordinator Session">↖ Parent: ${escapeHtml(parentSess.title.slice(0, 22))}</button>`
    );
  }

  const isMainActive = !state.activeSubAgentId && !state.activeDetachedShellId;
  pills.push(
    `<button class="hierarchy-node-pill ${isMainActive ? "active" : ""}" data-select-main="1">Main Lead (${state.turns.length})</button>`
  );

  for (const agent of agents) {
    if (agent.kind === "session") {
      pills.push(
        `<button class="hierarchy-node-pill ${agent.running ? "running" : ""}" data-jump-session="${escapeHtml(agent.id)}" title="${escapeHtml(agent.name)}">↳ ${escapeHtml(agent.name)}</button>`
      );
      continue;
    }
    const sa = agent.item;
    const isSel = state.activeSubAgentId === sa.toolCallId || state.activeSubAgentId === sa.id;
    const isRun = sa.status === "running";
    const statusIcon = isRun ? "⚡" : sa.status === "failed" ? "✕" : "✓";
    const stepCount = sa.totalToolCalls || (sa.turns ? sa.turns.length : 0);
    pills.push(
      `<button class="hierarchy-node-pill ${isSel ? "active" : ""} ${isRun ? "running" : ""}" data-select-subagent="${escapeHtml(sa.toolCallId)}" title="${escapeHtml(sa.description || sa.name)}">${statusIcon} ${escapeHtml(sa.name)}${stepCount ? ` (${stepCount})` : ""}</button>`
    );
  }

  for (const ds of detachedShells) {
    const isSel = state.activeDetachedShellId === ds.shellId;
    const isRun = ds.state === "active";
    pills.push(
      `<button class="hierarchy-node-pill ${isSel ? "active" : ""} ${isRun ? "running" : ""}" data-select-shell="${escapeHtml(ds.shellId)}" title="Detached Background Process (PID ${ds.pid || "?"})">&gt;_ ${escapeHtml(ds.shellId)} (${ds.state})</button>`
    );
  }

  const links = document.getElementById("agentHierarchyLinks");
  const html = pills.join("");
  if (links.dataset.rendered !== html) {
    links.innerHTML = html;
    links.dataset.rendered = html;
  }
  if (links.dataset.sessionId !== s.id) {
    links.scrollLeft = 0;
    links.dataset.sessionId = s.id;
  }
}

function renderTurns(scrollBottom = false) {
  const container = document.getElementById("turnsContainer");
  const pane = document.getElementById("tab-stream");
  if (!container) return;

  const prevScrollTop = pane ? pane.scrollTop : 0;
  if (scrollBottom) {
    state.stickToBottom = true;
  }

  // Case 1: Viewing a Detached Background Shell / Process
  if (state.activeDetachedShellId) {
    const ds = (state.detachedShells || []).find((x) => x.shellId === state.activeDetachedShellId);
    if (!ds) {
      state.activeDetachedShellId = null;
    } else {
      container.innerHTML = `
        <div class="turn-card" style="padding:12px 14px;background:var(--bg-secondary);border-color:rgba(163,113,247,0.45);">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <div>
              <div style="font-size:11px;color:#d2a8ff;font-weight:600;">DETACHED BACKGROUND PROCESS</div>
              <div style="font-size:14px;font-weight:600;">&gt;_ ${escapeHtml(ds.shellId)} ${ds.pid ? `(PID ${ds.pid})` : ""}</div>
            </div>
            <div style="display:flex;gap:6px;align-items:center;">
              <span class="badge ${ds.state === "active" ? "badge-busy" : "badge-idle"}">${escapeHtml(ds.state.toUpperCase())}</span>
              <button id="backToMainFromShellBtn" class="btn btn-sm">← Back to Main Agent</button>
            </div>
          </div>
          ${ds.logPath ? `<div style="font-size:11px;color:var(--text-secondary);margin-top:4px;">Log: ${escapeHtml(ds.logPath)}</div>` : ""}
          <pre class="tool-call-details" style="max-height:62dvh;margin-top:8px;">${escapeHtml(ds.logPreview || "No log output captured.")}</pre>
        </div>
      `;
      document.getElementById("backToMainFromShellBtn")?.addEventListener("click", () => {
        state.activeDetachedShellId = null;
        renderAgentHierarchyBar();
        renderTurns(false);
      });
      return;
    }
  }

  // Case 2: Viewing a specific Sub-Agent's stream vs. Main Lead Agent stream
  let activeSubAgent = null;
  if (state.activeSubAgentId) {
    activeSubAgent = (state.subAgents || []).find(
      (a) => a.toolCallId === state.activeSubAgentId || a.id === state.activeSubAgentId
    );
    if (!activeSubAgent) {
      state.activeSubAgentId = null;
    }
  }

  const sourceTurns = activeSubAgent ? activeSubAgent.turns || [] : state.turns;

  if (sourceTurns.length === 0 && !state.streaming && !activeSubAgent) {
    container.innerHTML = `
      <div style="text-align: center; padding: 40px 20px; color: var(--text-secondary);">
        No turns recorded yet in this session. Send a prompt below to start!
      </div>
    `;
    return;
  }

  // Find index of last user message so the active/latest turn's steps are always shown open inline,
  // while older completed multi-step batches (> 4 steps) fold cleanly unless Trace: Full is active.
  let lastUserIdx = -1;
  for (let i = sourceTurns.length - 1; i >= 0; i--) {
    if (sourceTurns[i].role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  const outBlocks = [];

  if (activeSubAgent) {
    const sa = activeSubAgent;
    const stats = [sa.mode === "background" ? "Background Agent" : "Sync Sub-Agent", sa.agentType];
    if (sa.model) stats.push(sa.model);
    if (sa.totalToolCalls) stats.push(`${sa.totalToolCalls} tools`);
    if (sa.totalTokens) stats.push(`${formatCompactNum(sa.totalTokens)} tokens`);
    if (sa.durationMs) stats.push(`${Math.round(sa.durationMs / 1000)}s`);

    outBlocks.push(`
      <div class="turn-card" style="padding:12px 14px;background:var(--bg-secondary);border-color:rgba(163,113,247,0.45);">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
          <div>
            <div style="font-size:11px;color:#d2a8ff;font-weight:600;">SUB-AGENT EXECUTION STREAM</div>
            <div style="font-size:14px;font-weight:600;">[${escapeHtml(sa.name)}] ${escapeHtml(sa.description)}</div>
            <div style="font-size:11.5px;color:var(--text-secondary);margin-top:2px;">${escapeHtml(stats.join(" · "))}</div>
          </div>
          <div style="display:flex;gap:6px;align-items:center;">
            <span class="badge ${sa.status === "running" ? "badge-busy" : "badge-idle"}">${escapeHtml(sa.status.toUpperCase())}</span>
            <button id="backToMainAgentBtn" class="btn btn-sm">← Back to Main Agent</button>
          </div>
        </div>
        ${
          sa.promptPreview
            ? `<details style="margin-top:6px;"><summary style="cursor:pointer;font-size:11.5px;color:#58a6ff;">View Delegated Task Prompt ▾</summary><div class="tool-call-details">${escapeHtml(sa.promptPreview)}</div></details>`
            : ""
        }
        ${
          sa.resultPreview
            ? `<details style="margin-top:4px;" open><summary style="cursor:pointer;font-size:11.5px;color:var(--success);">View Sub-Agent Final Report ▾</summary><div class="tool-call-details">${escapeHtml(sa.resultPreview)}</div></details>`
            : ""
        }
      </div>
    `);
  }

  let pendingStepRows = [];
  let pendingStepCount = 0;
  let pendingStepTools = new Set();
  let pendingStepIsLatest = false;

  const flushStepRows = () => {
    if (pendingStepRows.length === 0) return;
    const rowsHtml = pendingStepRows.join("");
    if (state.expandAllTrace || pendingStepIsLatest || pendingStepCount <= 4) {
      outBlocks.push(`<div class="native-step-block">${rowsHtml}</div>`);
    } else {
      const toolSummary = [...pendingStepTools].slice(0, 4).join(", ");
      outBlocks.push(`
        <details class="native-step-group-fold">
          <summary>
            <span>${pendingStepCount} steps (${escapeHtml(toolSummary || "Thought, Tools")})</span>
            <span style="font-size:11px;color:var(--text-secondary);">Show ▾</span>
          </summary>
          <div class="native-step-block">${rowsHtml}</div>
        </details>
      `);
    }
    pendingStepRows = [];
    pendingStepCount = 0;
    pendingStepTools = new Set();
    pendingStepIsLatest = false;
  };

  sourceTurns.forEach((t, idx) => {
    const isLatestTurn = idx > lastUserIdx;
    const attachedIds = new Set((t.attachments || []).flatMap((a) => a.files || []).map((a) => a.id));
    const otherArtifacts = (t.artifacts || []).filter((a) => !attachedIds.has(a.id));
    const inlineArtsHtml = (t.attachments || []).map(renderSharedContent).join("") +
      (otherArtifacts.length > 0
        ? `<div class="inline-artifacts">${otherArtifacts
            .slice(0, 8)
            .map(renderInlineArtifactThumb)
            .join("")}</div>`
        : "");

    if (t.role === "user") {
      flushStepRows();
      const turnId = String(t.id || `user-${idx}`);
      const isShown = state.revealedTimestampTurnIds.has(turnId);
      outBlocks.push(`
        <div class="turn-card user ${isShown ? "show-timestamp" : ""}" data-turn-id="${escapeHtml(turnId)}" data-timestamp="${escapeHtml(t.timestamp || "")}" title="Tap or swipe left for timestamp">
          ${t.content ? `<div class="turn-content">${renderMarkdown(t.content)}</div>` : ""}
          ${inlineArtsHtml}
          <div class="bubble-timestamp-drawer">${escapeHtml(formatFullMessageTimestamp(t.timestamp))}</div>
          <span class="bubble-swipe-time">${escapeHtml(formatShortClockTime(t.timestamp))}</span>
        </div>
      `);
      return;
    }

    if (t.role === "system") {
      flushStepRows();
      outBlocks.push(`
        <div class="turn-divider" role="note" title="${escapeHtml(formatFullMessageTimestamp(t.timestamp))}">
          <span>${escapeHtml(t.content || "")}</span>
        </div>
      `);
      return;
    }

    const visibleTools = (t.toolCalls || []).filter(
      (tc) => !(tc.toolName === "task_complete" && t.content)
    );
    if (t.reasoningText) {
      pendingStepRows.push(formatNativeThoughtRow(t.reasoningText));
      pendingStepCount++;
      pendingStepTools.add("Thought");
    }
    for (const tc of visibleTools) {
      pendingStepRows.push(formatNativeToolRow(tc));
      pendingStepCount++;
      pendingStepTools.add(tc.mcpServerName || tc.toolName);
    }
    if (isLatestTurn) {
      pendingStepIsLatest = true;
    }

    if (t.content) {
      flushStepRows();
      const turnId = String(t.id || `assistant-${idx}`);
      const isShown = state.revealedTimestampTurnIds.has(turnId);
      outBlocks.push(`
        <div class="turn-card assistant ${isShown ? "show-timestamp" : ""}" data-turn-id="${escapeHtml(turnId)}" data-timestamp="${escapeHtml(t.timestamp || "")}" title="Tap or swipe left for full timestamp">
          <div class="turn-meta">
            <span class="turn-role">Copilot ${t.model ? `<span style="font-weight:400;color:var(--text-muted);">· ${escapeHtml(t.model)}</span>` : ""}</span>
            <span>${formatTimeAgo(t.timestamp)}</span>
          </div>
          <div class="turn-content">${renderMarkdown(t.content)}</div>
          ${inlineArtsHtml}
          <div class="bubble-timestamp-drawer">${escapeHtml(formatFullMessageTimestamp(t.timestamp))}</div>
          <span class="bubble-swipe-time">${escapeHtml(formatShortClockTime(t.timestamp))}</span>
        </div>
      `);
    } else if (inlineArtsHtml) {
      flushStepRows();
      outBlocks.push(inlineArtsHtml);
    }
  });

  flushStepRows();

  const html = outBlocks.join("");

  const pendingHtml = (state.pendingSteering || [])
    .map((item) => {
      const modeLabel = item.waitsForCompaction
        ? "Runs once the conversation is compacted"
        : item.unconfirmed
          ? "Desktop hasn't confirmed this yet"
          : item.deliveryMode === "enqueue"
            ? "Queued for next turn"
            : "Steering · admits at next step";
      const attThumbs = Array.isArray(item.attachments) && item.attachments.length > 0
        ? `<div class="inline-artifacts">${item.attachments
            .map((a) => {
              const srcUrl = a.dataBase64 || (a.url ? withTokenUrl(a.url) : "");
              return `
              <div class="inline-artifact-card">
                ${srcUrl ? `<img class="inline-artifact-thumb" src="${escapeHtml(srcUrl)}" alt="${escapeHtml(a.name)}" />` : ""}
                <div class="inline-artifact-label">${escapeHtml(a.name)}</div>
              </div>`;
            })
            .join("")}</div>`
        : "";
      const pId = String(item.id || "pending");
      const isShown = state.revealedTimestampTurnIds.has(pId);
      return `
        <div class="turn-card user ${isShown ? "show-timestamp" : ""}" data-turn-id="${escapeHtml(pId)}" data-timestamp="${escapeHtml(item.createdAt || "")}" style="border-style: dashed; border-color: var(--warning); background: rgba(210, 153, 34, 0.1);">
          <div class="turn-meta">
            <span class="turn-role" style="color: var(--warning);">${modeLabel}</span>
            <span>${formatTimeAgo(item.createdAt)}</span>
          </div>
          <div class="turn-content">${renderMarkdown(item.prompt)}</div>
          ${attThumbs}
          <div class="bubble-timestamp-drawer">${escapeHtml(formatFullMessageTimestamp(item.createdAt))}</div>
          <span class="bubble-swipe-time">${escapeHtml(formatShortClockTime(item.createdAt))}</span>
        </div>
      `;
    })
    .join("");

  container.innerHTML = html + `<div id="streamingTurnSlot"></div>` + pendingHtml;
  renderStreamingTurn();

  // Tap/click on any user or assistant message bubble to toggle its exact timestamp drawer
  container.querySelectorAll(".turn-card[data-turn-id]").forEach((card) => {
    card.addEventListener("click", (e) => {
      // Do not toggle if clicking a link, button, details summary, or artifact card, or selecting text
      if (e.target.closest("a, button, summary, input, .inline-artifact-card")) return;
      const sel = window.getSelection ? String(window.getSelection()) : "";
      if (sel && sel.length > 0) return;
      const turnId = card.getAttribute("data-turn-id");
      if (!turnId) return;
      if (state.revealedTimestampTurnIds.has(turnId)) {
        state.revealedTimestampTurnIds.delete(turnId);
        card.classList.remove("show-timestamp");
      } else {
        state.revealedTimestampTurnIds.add(turnId);
        card.classList.add("show-timestamp");
      }
    });
  });

  container.querySelectorAll(".inline-artifact-card").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.getAttribute("data-artifact-id");
      const art = findArtifact(id);
      if (art) openArtifactViewer(art);
    });
  });

  // Keep stream pinned to bottom if inline thumbnail images decode asynchronously while sticky
  container.querySelectorAll("img.inline-artifact-thumb").forEach((img) => {
    if (!img.complete) {
      img.addEventListener(
        "load",
        () => {
          if (state.stickToBottom) {
            scrollStreamToBottomIfSticky(false);
          }
        },
        { once: true }
      );
    }
  });

  container.querySelectorAll(".open-subagent-stream-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const targetId = btn.getAttribute("data-subagent-id");
      if (targetId) {
        state.activeSubAgentId = targetId;
        state.activeDetachedShellId = null;
        renderAgentHierarchyBar();
        renderTurns(true);
      }
    });
  });

  document.getElementById("backToMainAgentBtn")?.addEventListener("click", () => {
    state.activeSubAgentId = null;
    state.activeDetachedShellId = null;
    renderAgentHierarchyBar();
    renderTurns(false);
  });

  if (scrollBottom || state.stickToBottom) {
    scrollStreamToBottomIfSticky(scrollBottom);
  } else if (pane) {
    pane.scrollTop = prevScrollTop;
    updateJumpToBottomButton();
  }
}

function describeLivePhase(phase) {
  if (!phase) return "";
  const what = [phase.kind, phase.role].filter(Boolean).join(" · ");
  const status =
    phase.status === "completed" ? "done" : phase.status === "failed" ? "failed" : phase.activity === "model_output" ? "writing" : "working";
  const size = typeof phase.bytes === "number" && phase.bytes > 0 ? ` · ${(phase.bytes / 1024).toFixed(phase.bytes < 10240 ? 1 : 0)} KB` : "";
  return `Copilot Fusion${what ? ` ${what}` : ""} — ${status}${size}`;
}

function renderStreamingTurn() {
  const slot = document.getElementById("streamingTurnSlot");
  if (!slot) return;
  const live = state.streaming;
  // The live card is the root agent's; sub-agent and shell views have their own streams.
  if (!live || state.activeSubAgentId || state.activeDetachedShellId) {
    slot.innerHTML = "";
    return;
  }
  const phaseText = describeLivePhase(live.phase);
  const status = [live.intent, phaseText].filter(Boolean).join(" • ");
  if (!live.content && !live.reasoning && !status) {
    slot.innerHTML = "";
    return;
  }
  slot.innerHTML = `
    <div class="native-step-block">
      ${
        status && !live.content
          ? `<div class="native-cli-row live-status">
              <span class="native-cli-icon">⚡</span>
              <span class="native-cli-title" style="color:var(--accent);">Working</span>
              <span class="native-cli-sub">${escapeHtml(status)}</span>
            </div>`
          : ""
      }
      ${
        live.reasoning
          ? `<details class="native-cli-row" open>
              <summary>
                <span class="native-cli-icon thought">💭</span>
                <span class="native-cli-title" style="color:#7dd3fc;">Thinking...</span>
                <span class="native-cli-sub">${escapeHtml(live.reasoning.replace(/\s+/g, " ").trim().slice(-90))}</span>
              </summary>
              <div class="reasoning-content" style="padding:6px 4px 2px;">${escapeHtml(live.reasoning)}</div>
            </details>`
          : ""
      }
      ${
        live.content
          ? `<div class="turn-card assistant" style="border-color: var(--accent);">
              <div class="turn-meta">
                <span class="turn-role">⚡ Copilot Streaming Live...</span>
                ${status ? `<span>${escapeHtml(status)}</span>` : ""}
              </div>
              <div class="turn-content">${renderMarkdown(live.content)}</div>
            </div>`
          : ""
      }
    </div>
  `;
  if (state.stickToBottom) {
    scrollStreamToBottomIfSticky(false);
  }
}

const permissionReplyState = new Map();
let permissionBannerSignature = "";

function sessionPermissions(session) {
  return session?.pendingPermissions || (session?.awaitingPermission ? [session.awaitingPermission] : []);
}

function permissionReplyKey(sessionId, requestId, peer = state.activePeerId) {
  return JSON.stringify([peer || "", sessionId, requestId]);
}

async function answerPermission(requestId, approved, scope = "once") {
  const session = state.activeSession;
  const request = sessionPermissions(session).find((r) => r.requestId === requestId);
  if (!request || session.id !== state.activeSessionId || typeof approved !== "boolean") return;
  const peer = state.activePeerId;
  const key = permissionReplyKey(session.id, requestId, peer);
  if (permissionReplyState.get(key)?.busy) return;
  if (!["once", "session"].includes(scope) ||
      (scope === "session" && (!approved || request.canApproveWritesForSession !== true))) {
    permissionReplyState.set(key, { busy: false, error: "This approval scope is not available for the current request." });
    renderActionBanner();
    return;
  }
  permissionReplyState.set(key, { busy: true });
  renderActionBanner();
  try {
    const response = await apiFetch(`/api/sessions/${encodeURIComponent(session.id)}/respond-permission`, {
      method: "POST",
      body: { requestId, approved, ...(scope === "session" ? { scope } : {}) },
      timeoutMs: 30_000,
    });
    if (response?.ok !== true) throw new Error(response?.error || "The desktop did not confirm the permission response.");
    if (scope === "session" && response.result !== "approved-for-session") {
      throw new Error("The desktop did not confirm session-wide file-write approval.");
    }
    permissionReplyState.delete(key);
    if (state.activePeerId === peer && state.activeSessionId === session.id) {
      const remaining = sessionPermissions(state.activeSession).filter((r) => r.requestId !== requestId);
      state.activeSession.pendingPermissions = remaining;
      state.activeSession.awaitingPermission = remaining[0] || null;
      renderSessionHeader();
    }
  } catch (error) {
    permissionReplyState.set(key, { busy: false, error: error.message });
  }
  if (state.activePeerId === peer && state.activeSessionId === session.id) {
    renderActionBanner();
    scheduleActiveSessionRefresh(200);
    scheduleSessionsListRefresh(200);
  }
}

function renderActionBanner() {
  const banner = document.getElementById("actionBanner");
  if (!banner) return;
  const s = state.activeSession;
  banner.classList.toggle("permission-banner", sessionPermissions(s).length > 0);
  if (!s) {
    permissionBannerSignature = "";
    banner.style.display = "none";
    banner.innerHTML = "";
    return;
  }

  const permissions = sessionPermissions(s);
  if (permissions.length) {
    banner.style.display = "flex";
    const html = `<div class="action-banner-title">Permission required (${permissions.length})</div>
      <div class="permission-help">Review each requested action. Approve once allows only that request; it does not enable automatic approval.</div>` +
      permissions.map((request) => {
        const reply = permissionReplyState.get(permissionReplyKey(s.id, request.requestId));
        const details = request.request || {};
        const preview = details.fullCommandText || details.fileName || details.path || details.url ||
          (details.args ? JSON.stringify(details.args, null, 2) : "");
        const changes = details.diff || details.newFileContents;
        return `<section class="permission-card">
          <strong>${escapeHtml(request.toolName || request.kind || "Tool")}${request.agentId ? " (sub-agent)" : ""}</strong>
          ${details.intention ? `<div>${escapeHtml(details.intention)}</div>` : ""}
          ${preview ? `<pre class="permission-details">${escapeHtml(String(preview))}</pre>` : ""}
          ${typeof changes === "string" ? `<details><summary>Proposed file changes</summary><pre class="permission-details">${escapeHtml(changes)}</pre></details>` : ""}
          <details><summary>Full permission details</summary><pre class="permission-details">${escapeHtml(JSON.stringify({
            request: details, prompt: request.prompt,
          }, null, 2))}</pre></details>
          <div class="action-choices">
            <button type="button" class="btn btn-sm btn-primary permission-answer-btn" data-request-id="${escapeHtml(request.requestId)}" data-approved="true"${reply?.busy ? " disabled" : ""}>Approve once</button>
            <button type="button" class="btn btn-sm btn-danger permission-answer-btn" data-request-id="${escapeHtml(request.requestId)}" data-approved="false"${reply?.busy ? " disabled" : ""}>Deny</button>
          </div>
          ${request.canApproveWritesForSession === true ? `<details>
            <summary>Session-wide file-write approval</summary>
            <p class="permission-help">Allows native file writes for the rest of this session, not just this file. This rule is not limited to the displayed path or repository. It does not approve shell commands or MCP tools, persist for other sessions, or change the agent mode. Native policy restrictions still apply.</p>
            <button type="button" class="btn btn-sm permission-answer-btn" data-request-id="${escapeHtml(request.requestId)}" data-approved="true" data-scope="session"${reply?.busy ? " disabled" : ""}>Allow file writes for this session</button>
          </details>` : ""}
          ${reply?.busy ? `<div role="status">Waiting for desktop confirmation...</div>` : ""}
          ${reply?.error ? `<div class="permission-error" role="alert">${escapeHtml(reply.error)} Refresh the session before retrying.</div>` : ""}
        </section>`;
      }).join("");
    const signature = JSON.stringify([state.activePeerId, s.id, html]);
    if (permissionBannerSignature === signature) return;
    permissionBannerSignature = signature;
    const scrollTop = banner.scrollTop;
    banner.innerHTML = html;
    banner.scrollTop = scrollTop;
    const peer = state.activePeerId;
    banner.querySelectorAll(".permission-answer-btn").forEach((button) => {
      button.addEventListener("click", () => {
        if (state.activePeerId !== peer || state.activeSessionId !== s.id) return;
        return answerPermission(button.getAttribute("data-request-id"), button.getAttribute("data-approved") === "true",
          button.getAttribute("data-scope") || "once");
      });
    });
    return;
  }

  permissionBannerSignature = "";
  if (s.awaitingUserInput) {
    const req = s.awaitingUserInput;
    const choicesHtml = (req.choices || [])
      .map(
        (c) =>
          `<button class="btn btn-sm btn-primary ask-choice-btn" data-choice="${escapeHtml(
            c
          )}">${escapeHtml(c)}</button>`
      )
      .join("");

    banner.style.display = "flex";
    banner.innerHTML = `
      <div class="action-banner-title">❓ Agent is waiting for your answer:</div>
      <div style="font-size: 13.5px;">${escapeHtml(req.question)}</div>
      ${choicesHtml ? `<div class="action-choices">${choicesHtml}</div>` : ""}
      <div style="display: flex; gap: 6px; margin-top: 4px;">
        <input id="askUserFreeformInput" type="text" class="search-input" placeholder="Or type a custom answer..." />
        <button id="askUserSubmitBtn" class="btn btn-sm btn-primary">Reply</button>
      </div>
    `;

    const submitInputAnswer = async (answer, wasFreeform) => {
      if (!answer) return;
      s.awaitingUserInput = null;
      banner.style.display = "none";
      banner.innerHTML = "";
      renderSessionHeader();
      const localItem = {
        id: `local-${Date.now()}`,
        prompt: answer,
        deliveryMode: "immediate",
        createdAt: new Date().toISOString(),
      };
      state.pendingSteering.push(localItem);
      renderTurns(true);
      try {
        await apiFetch(`/api/sessions/${encodeURIComponent(s.id)}/respond-input`, {
          method: "POST",
          body: { requestId: req.requestId, answer, wasFreeform },
          timeoutMs: 45_000,
        });
      } catch (err) {
        state.pendingSteering = state.pendingSteering.filter((x) => x.id !== localItem.id);
        renderTurns(false);
        alert(`Answer not sent: ${err.message}`);
      }
      scheduleActiveSessionRefresh(350);
    };

    banner.querySelectorAll(".ask-choice-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const answer = btn.getAttribute("data-choice") || "";
        await submitInputAnswer(answer, false);
      });
    });

    document.getElementById("askUserSubmitBtn")?.addEventListener("click", async () => {
      const val = document.getElementById("askUserFreeformInput")?.value?.trim();
      if (!val) return;
      await submitInputAnswer(val, true);
    });
    return;
  }

  if (s.awaitingPlanApproval) {
    const plan = s.awaitingPlanApproval;
    banner.style.display = "flex";
    banner.innerHTML = `
      <div class="action-banner-title">📋 Agent Plan Ready for Approval</div>
      <div style="font-size: 13px;">${escapeHtml(plan.summary || "Review and approve or reject the plan.")}</div>
      <div style="display: flex; gap: 6px; flex-wrap: wrap;">
        <button id="approvePlanBtn" class="btn btn-sm btn-primary">✅ Approve &amp; Run</button>
        <input id="planFeedbackInput" type="text" class="search-input" style="flex: 1; min-width: 160px;" placeholder="Optional feedback if rejecting..." />
        <button id="rejectPlanBtn" class="btn btn-sm btn-danger">✕ Reject with Feedback</button>
      </div>
    `;

    const answerPlan = async (body) => {
      try {
        await apiFetch(`/api/sessions/${encodeURIComponent(s.id)}/respond-plan`, {
          method: "POST",
          body: { requestId: plan.requestId, ...body },
          timeoutMs: 45_000,
        });
      } catch (err) {
        alert(`Plan response not sent: ${err.message}`);
      }
      scheduleActiveSessionRefresh(200);
    };

    document.getElementById("approvePlanBtn")?.addEventListener("click", () => answerPlan({ approved: true }));

    document.getElementById("rejectPlanBtn")?.addEventListener("click", () => {
      const feedback = document.getElementById("planFeedbackInput")?.value?.trim() || "";
      answerPlan({ approved: false, feedback });
    });
    return;
  }

  banner.style.display = "none";
  banner.innerHTML = "";
}

// --- Artifacts Gallery ---
function renderArtifactsGallery() {
  const grid = document.getElementById("artifactsGrid");
  if (!grid) return;

  const filtered = state.artifacts.filter((a) => {
    if (state.artifactFilter === "all") return true;
    if (state.artifactFilter === "data") return a.category === "data" || a.category === "code" || a.category === "other";
    return a.category === state.artifactFilter;
  });

  if (filtered.length === 0) {
    grid.innerHTML = `<div style="grid-column: 1 / -1; text-align: center; padding: 30px; color: var(--text-secondary);">No matching artifacts in this session.</div>`;
    return;
  }

  grid.innerHTML = filtered
    .map((a) => {
      const authedUrl = withTokenUrl(a.url);
      const ext = a.name.split(".").pop()?.toUpperCase() || "FILE";
      let previewHtml = "";
      if (a.category === "image") {
        previewHtml = `<img src="${escapeHtml(authedUrl)}" loading="lazy" alt="${escapeHtml(a.name)}" />`;
      } else if (a.category === "video" || a.category === "audio") {
        previewHtml = `<div class="artifact-icon-placeholder"><span class="media-play-icon">&#9654;</span><span>${escapeHtml(a.category.toUpperCase())} / ${escapeHtml(ext)}</span></div>`;
      } else if (a.category === "3d") {
        previewHtml = `
          <div class="artifact-icon-placeholder" style="color: #c084fc;">
            <span style="font-size: 32px;">🧊</span>
            <span>3D ${escapeHtml(ext)}</span>
          </div>
        `;
      } else if (ext === "APK" || ext === "EXE" || ext === "ZIP") {
        previewHtml = `
          <div class="artifact-icon-placeholder" style="color: #4ade80;">
            <span style="font-size: 30px;">📦</span>
            <span>INSTALL / ${escapeHtml(ext)}</span>
          </div>
        `;
      } else if (a.category === "document") {
        previewHtml = `
          <div class="artifact-icon-placeholder">
            <span style="font-size: 30px;">📄</span>
            <span>DOCUMENT</span>
          </div>
        `;
      } else {
        previewHtml = `
          <div class="artifact-icon-placeholder" style="color: #38bdf8;">
            <span style="font-size: 30px;">📊</span>
            <span>${escapeHtml(ext)}</span>
          </div>
        `;
      }

      return `
        <div class="artifact-card" data-artifact-id="${escapeHtml(a.id)}">
          <div class="artifact-preview">${previewHtml}</div>
          <div class="artifact-body">
            <div class="artifact-name" title="${escapeHtml(a.relativePath)}">${escapeHtml(a.name)}</div>
            <div class="artifact-sub">
              <span>${formatBytes(a.sizeBytes)}</span>
              <span>${escapeHtml(a.source)}</span>
            </div>
            ${renderArtifactTimestamp(a)}
          </div>
        </div>
      `;
    })
    .join("");

  grid.querySelectorAll(".artifact-card").forEach((card) => {
    card.addEventListener("click", () => {
      const id = card.getAttribute("data-artifact-id");
      const art = state.artifacts.find((x) => x.id === id);
      if (art) openArtifactViewer(art);
    });
  });
}

function openArtifactViewer(art) {
  const ext = art.name.toLowerCase().split(".").pop() || "";
  if (art.category === "image") {
    openImageAnnotationModal(art);
  } else if (art.category === "video" || art.category === "audio" || ext === "pdf") {
    openMediaViewer(art);
  } else if (ext === "stl") {
    openStlViewerModal(art);
  } else if (art.category === "other" || ["obj", "apk", "aab", "exe", "zip", "3mf", "f3d", "step", "stp"].includes(ext)) {
    const dlUrl = `${withTokenUrl(art.url)}&download=1`;
    window.open(dlUrl, "_blank");
  } else {
    openDocViewerModal(art);
  }
}

function safeContentUrl(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function findArtifact(id) {
  return [...state.artifacts,
    ...(state.turns || []).flatMap((t) => t.artifacts || []),
    ...(state.subAgents || []).flatMap((sa) => (sa.turns || []).flatMap((t) => t.artifacts || [])),
    ...(state.canvases || []).flatMap((c) => c.files || []),
  ].find((a) => a.id === id);
}

function renderSharedContent(item) {
  const url = safeContentUrl(item.url);
  const localOnly = url && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
  const link = url ? (localOnly
    ? `<p class="content-notice">Desktop-local preview: <code>${escapeHtml(url)}</code>. This address is on the desktop, not your phone. Published screenshots are shown below.</p>`
    : `<a class="btn btn-sm" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Open ${escapeHtml(item.kind === "canvas" ? "page" : item.kind)}</a>`) : "";
  return `<article class="shared-content">
    <strong>${escapeHtml(item.title)}</strong>
    ${item.description ? `<p>${escapeHtml(item.description)}</p>` : ""}
    ${link}
    ${item.files?.length ? `<div class="inline-artifacts">${item.files.map(renderInlineArtifactThumb).join("")}</div>` : ""}
    ${item.unavailableReason ? `<p class="content-notice">${escapeHtml(item.unavailableReason)}</p>` : ""}
  </article>`;
}

function renderPanels() {
  const container = document.getElementById("panelsContainer");
  if (!container) return;
  const canvases = state.canvases || [];
  const widgets = state.widgets || [];
  document.getElementById("panelsTabCount").textContent = canvases.length + widgets.length;
  container.innerHTML = `<article class="shared-content"><strong>Full Desktop view</strong>
    <p class="content-notice">View the currently displayed Copilot window, including custom canvases, browser previews and terminals. Read-only snapshots; this does not switch Desktop to your selected mobile session or send clicks/keys.</p>
    <button type="button" id="openDesktopViewBtn" class="btn btn-primary">View Copilot Desktop window</button>
  </article>` + (state.panelsError ? `<p role="alert">${escapeHtml(state.panelsError)}</p>` : "") +
    `<p class="content-notice">Desktop canvas files and shared pages. Custom canvas controls and widget editing still run in Desktop.</p>` +
    canvases.map((c) => `${renderSharedContent(c)}${c.text ? `<div class="panel-text">${renderMarkdown(c.text)}</div>` : ""}`).join("") +
    widgets.map((w) => {
      const data = w.data || {};
      const items = Array.isArray(data.items) ? data.items : Array.isArray(data) ? data : [];
      return `<article class="shared-content"><strong>${escapeHtml(w.type)}${w.loading ? " (loading)" : ""}</strong>
        ${items.length ? items.map((item) => `<div class="widget-item">
          ${item.checked === true ? "&#10003; " : ""}<strong>${escapeHtml(item.title || item.name || "")}</strong>
          ${item.description ? `<p>${escapeHtml(item.description)}</p>` : ""}
          ${safeContentUrl(item.url) ? `<a href="${escapeHtml(safeContentUrl(item.url))}" target="_blank" rel="noopener noreferrer">Open</a>` : ""}
        </div>`).join("") : `<pre class="panel-text">${escapeHtml(JSON.stringify(data, null, 2))}</pre>`}</article>`;
    }).join("") +
    (!canvases.length && !widgets.length ? "<p>No open Desktop panels in this session. Shared files are in Artifacts and the Stream.</p>" : "");
  document.getElementById("openDesktopViewBtn").addEventListener("click", openDesktopView);
  container.querySelectorAll("[data-artifact-id]").forEach((el) => {
    el.addEventListener("click", () => {
      const artifact = findArtifact(el.getAttribute("data-artifact-id"));
      if (artifact) openArtifactViewer(artifact);
    });
  });
}

function releaseViewer(id) {
  if (id === "stlModal") {
    stlRequest?.abort();
    stlRequest = null;
    state.stlMesh = null;
    state.currentStlArtifact = null;
    stlFrame = null;
    stlGpu?.release();
  }
  if (id === "mediaModal") {
    if (state.desktopView) {
      clearTimeout(state.desktopView.timer);
      state.desktopView.controller?.abort();
      if (state.desktopView.url) URL.revokeObjectURL(state.desktopView.url);
      state.desktopView = null;
    }
    const container = document.getElementById("mediaModalContent");
    container?.querySelectorAll("video, audio").forEach((media) => {
      media.pause();
      media.removeAttribute("src");
      media.load();
    });
    container?.replaceChildren();
  }
  if (id === "docModal") state.currentDocArtifact = null;
}

function openMediaViewer(art) {
  releaseViewer("mediaModal");
  const container = document.getElementById("mediaModalContent");
  const modal = document.getElementById("mediaModal");
  const url = withTokenUrl(art.url);
  document.getElementById("mediaModalTitle").textContent = art.name;
  document.getElementById("downloadMediaBtn").hidden = false;
  document.getElementById("downloadMediaBtn").href = `${url}&download=1`;
  if (art.category === "video" || art.category === "audio") {
    const media = document.createElement(art.category);
    media.controls = true;
    media.preload = "metadata";
    media.setAttribute("playsinline", "");
    media.src = url;
    const notice = document.createElement("p");
    notice.className = "content-notice";
    notice.textContent = "Tap Play. If this device cannot decode the file, download it to open in another player.";
    media.addEventListener("error", () => {
      notice.textContent = "Playback failed. The file may be unavailable or use an unsupported codec. Download it or retry after reconnecting.";
      notice.setAttribute("role", "alert");
    });
    container.append(media, notice);
  } else {
    const frame = document.createElement("iframe");
    frame.title = art.name;
    frame.setAttribute("sandbox", "");
    frame.referrerPolicy = "no-referrer";
    frame.src = url;
    const notice = document.createElement("p");
    notice.className = "content-notice";
    notice.textContent = "PDF preview depends on your browser. Use Download if the preview is blank.";
    container.append(frame, notice);
  }
  modal.classList.add("open");
  pushOverlayHistory("mediaModal");
}

function openDesktopView() {
  releaseViewer("mediaModal");
  document.getElementById("mediaModalTitle").textContent = "Copilot Desktop - read only";
  document.getElementById("downloadMediaBtn").hidden = true;
  const container = document.getElementById("mediaModalContent");
  const image = document.createElement("img");
  image.className = "desktop-window-image";
  image.alt = "Currently displayed GitHub Copilot Desktop window";
  const viewport = document.createElement("div");
  viewport.className = "desktop-window-viewport";
  viewport.append(image);
  const zoomControls = document.createElement("div");
  zoomControls.className = "desktop-window-zoom";
  let zoom = 1, pinchDistance = 0, pinchZoom = 1;
  const setZoom = (value) => {
    zoom = Math.max(1, Math.min(6, value));
    image.style.width = `${zoom * 100}%`;
  };
  for (const [label, delta] of [["Zoom in", 0.5], ["Zoom out", -0.5], ["Fit", 0]]) {
    const button = document.createElement("button");
    button.className = "btn btn-sm";
    button.textContent = label;
    button.addEventListener("click", () => setZoom(delta ? zoom + delta : 1));
    zoomControls.append(button);
  }
  const distance = (touches) => Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
  viewport.addEventListener("touchstart", (event) => {
    if (event.touches.length === 2) { pinchDistance = distance(event.touches); pinchZoom = zoom; }
  }, { passive: true });
  viewport.addEventListener("touchmove", (event) => {
    if (event.touches.length === 2 && pinchDistance > 0) {
      event.preventDefault();
      setZoom(pinchZoom * distance(event.touches) / pinchDistance);
    }
  }, { passive: false });
  viewport.addEventListener("touchend", () => { pinchDistance = 0; });
  const notice = document.createElement("p");
  notice.className = "content-notice";
  notice.setAttribute("role", "status");
  notice.textContent = "Connecting. Captures only the Copilot window, never the rest of the screen. Keep Desktop open, not minimized.";
  const retry = document.createElement("button");
  retry.className = "btn btn-sm";
  retry.textContent = "Retry";
  retry.hidden = true;
  container.append(viewport, zoomControls, notice, retry);
  const view = { timer: null, controller: null, url: null };
  state.desktopView = view;
  const refresh = async () => {
    if (state.desktopView !== view) return;
    if (document.hidden) { view.timer = setTimeout(refresh, 2000); return; }
    retry.hidden = true;
    view.controller = new AbortController();
    const timeout = setTimeout(() => view.controller?.abort(), 10000);
    try {
      const response = await fetch(withTokenUrl("/api/desktop-preview"), { signal: view.controller.signal, cache: "no-store" });
      if (!response.ok) {
        const body = await response.json();
        throw new Error(body.error || `HTTP ${response.status}`);
      }
      const blob = await response.blob();
      if (state.desktopView !== view) return;
      if (view.url) URL.revokeObjectURL(view.url);
      view.url = URL.createObjectURL(blob);
      image.src = view.url;
      notice.textContent = `Live window snapshot (${new Date().toLocaleTimeString()}). Pinch to zoom. This is the session currently visible on Desktop, not necessarily the one selected on your phone.`;
      view.timer = setTimeout(refresh, 2000);
    } catch (error) {
      if (state.desktopView !== view) return;
      notice.textContent = `Desktop view paused: ${error.message}. No screen-capture fallback is used.`;
      retry.hidden = false;
    } finally { clearTimeout(timeout); }
  };
  retry.addEventListener("click", refresh);
  document.getElementById("mediaModal").classList.add("open");
  pushOverlayHistory("mediaModal");
  void refresh();
}

// --- Image press-and-hold: copy, save or share without leaving the app ---
const IMAGE_LONG_PRESS_MS = 500;
const IMAGE_PRESS_SLOP_PX = 10;
// The Android bridge receives base64 text; bigger images are saved through the desktop link instead.
const MAX_BRIDGE_IMAGE_BYTES = 40 * 1024 * 1024;
const LONG_PRESS_IMAGE_SELECTOR = [
  "img.inline-artifact-thumb",
  ".artifact-preview img",
  "img.document-image",
  "img.review-item-thumb",
  "img.desktop-window-image",
  "#annotationCanvas",
].join(", ");
const IMAGE_EXTENSIONS = {
  "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp",
  "image/svg+xml": "svg", "image/bmp": "bmp", "image/avif": "avif",
};
const imagePress = { timer: null, target: null, x: 0, y: 0, touching: false, swallowClickUntil: 0 };

function nativeImageBridge(action) {
  const native = window.AndroidNative;
  const method = { copy: "copyImage", save: "saveImage", share: "shareImage" }[action];
  return native && typeof native[method] === "function" ? (...args) => native[method](...args) : null;
}

function imageNameFromUrl(url) {
  try {
    const parsed = new URL(url, window.location.href);
    if (!["http:", "https:"].includes(parsed.protocol)) return "";
    const raw = parsed.searchParams.get("relative") || parsed.searchParams.get("path") || decodeURIComponent(parsed.pathname);
    return raw.split(/[\\/]/).pop() || "";
  } catch {
    return "";
  }
}

/** What a press on this element would copy or save, or null if it isn't an image the menu handles. */
function longPressImageSource(el) {
  if (!el) return null;
  if (el.id === "annotationCanvas") {
    // Drawing markup also starts with a held finger, so only the viewer's pan/zoom mode offers the menu.
    const art = state.currentImageArtifact;
    const url = document.getElementById("downloadImageLink")?.href;
    return state.imageMode === "view" && art && url ? { url, name: art.name } : null;
  }
  const url = el.currentSrc || el.src;
  if (!url) return null;
  if (el.classList.contains("desktop-window-image")) {
    return { url, name: `copilot-desktop-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-")}` };
  }
  const holder = el.closest("[data-artifact-id]");
  const art = holder ? findArtifact(holder.getAttribute("data-artifact-id")) : null;
  return { url, name: art?.name || imageNameFromUrl(url) || el.getAttribute("alt") || "image" };
}

function imageMimeType(blobType, name) {
  const type = String(blobType || "").toLowerCase().split(";")[0].trim();
  if (type.startsWith("image/")) return type;
  const ext = (String(name).match(/\.([a-z0-9]+)$/i)?.[1] || "").toLowerCase();
  const fromExt = Object.keys(IMAGE_EXTENSIONS).find((mime) => IMAGE_EXTENSIONS[mime] === (ext === "jpeg" ? "jpg" : ext));
  return fromExt || "image/png";
}

function imageFileName(name, mime) {
  const clean = String(name || "").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").trim() || "image";
  const ext = IMAGE_EXTENSIONS[mime];
  return !ext || /\.(png|jpe?g|gif|webp|svg|bmp|avif|heic|heif)$/i.test(clean) ? clean : `${clean}.${ext}`;
}

async function fetchImageBlob(url) {
  const res = await fetchWithTimeout(url, { cache: "force-cache" }, 30_000);
  if (!res.ok) throw new Error(`the desktop returned HTTP ${res.status}`);
  const blob = await res.blob();
  if (!blob.size) throw new Error("the image is empty");
  return blob;
}

async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

async function toPngBlob(blob) {
  if (blob.type === "image/png") return blob;
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext("2d").drawImage(bitmap, 0, 0);
  bitmap.close?.();
  return new Promise((resolve, reject) =>
    canvas.toBlob((png) => (png ? resolve(png) : reject(new Error("the image couldn't be converted"))), "image/png")
  );
}

function clickDownloadLink(href, name) {
  const link = document.createElement("a");
  link.href = href;
  link.download = name;
  link.rel = "noopener";
  document.body?.append(link);
  link.click();
  link.remove?.();
}

// Older app versions (and Android 9 or earlier) hand desktop file links to Android's downloader.
function saveImageViaDesktopLink(source) {
  if (!/^https?:/i.test(source.url)) {
    throw new Error("update the Copilot Remote app (Android 10 or newer) to save this image");
  }
  const url = new URL(source.url, window.location.href);
  if (/\/artifact$/.test(url.pathname)) url.searchParams.set("download", "1");
  clickDownloadLink(url.href, imageFileName(source.name, imageMimeType("", source.name)));
  showToast("Downloading the image…", "info", 2500);
}

function copyImageWithBrowser(source) {
  const nav = window.navigator;
  // The Android WebView clipboard can't hold images, so older app versions must update instead.
  if (window.AndroidNative || !nav?.clipboard?.write || !window.ClipboardItem) {
    showToast(window.AndroidNative
      ? "Update the Copilot Remote app to copy images."
      : "This browser can't copy images. Use Save image instead.", "warn", 6000);
    return Promise.resolve();
  }
  // Clipboard writes must start during the tap, so the item is created now and filled once the image downloads.
  const png = fetchImageBlob(source.url).then(toPngBlob);
  return nav.clipboard.write([new window.ClipboardItem({ "image/png": png })])
    .then(() => showToast("Image copied", "ok", 2500))
    .catch((error) => showToast(`Couldn't copy the image: ${error?.message || error}`, "error", 6000));
}

async function shareImageWithBrowser(blob, name, mime) {
  const nav = window.navigator;
  const file = new File([blob], name, { type: mime });
  if (typeof nav?.share !== "function" || (nav.canShare && !nav.canShare({ files: [file] }))) {
    throw new Error("sharing images isn't available here");
  }
  try {
    await nav.share({ files: [file], title: name });
  } catch (error) {
    if (error?.name !== "AbortError") throw error;
  }
}

async function runImageAction(action, source) {
  if (!source) return;
  const bridge = nativeImageBridge(action);
  if (!bridge && action === "copy") return copyImageWithBrowser(source);
  if (!bridge && action === "save" && window.AndroidNative) {
    try { return saveImageViaDesktopLink(source); } catch (error) {
      return showToast(`Couldn't save the image: ${error.message}`, "error", 6000);
    }
  }
  try {
    const blob = await fetchImageBlob(source.url);
    const mime = imageMimeType(blob.type, source.name);
    const name = imageFileName(source.name, mime);
    if (bridge) {
      if (blob.size > MAX_BRIDGE_IMAGE_BYTES) {
        if (action === "save") return saveImageViaDesktopLink(source);
        throw new Error("it is over 40 MB");
      }
      const result = String(bridge(await blobToBase64(blob), name, mime) || "");
      if (result === "unsupported" && action === "save") return saveImageViaDesktopLink(source);
      if (!result.startsWith("ok")) throw new Error(result.replace(/^error:\s*/, "") || "the app refused");
      if (action === "save") showToast(`Saved to ${result.slice(3) || "Pictures"}`, "ok", 4000);
      // Android 13+ confirms copies itself.
      if (action === "copy" && result !== "ok:system") showToast("Image copied", "ok", 2500);
      return;
    }
    if (action === "share") return await shareImageWithBrowser(blob, name, mime);
    const objectUrl = URL.createObjectURL(blob);
    clickDownloadLink(objectUrl, name);
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  } catch (error) {
    showToast(`Couldn't ${action} the image: ${error?.message || error}`, "error", 6000);
  }
}

function openImageActionSheet(source) {
  const sheet = document.getElementById("imageActionSheet");
  if (!sheet) return;
  state.imageActionSource = source;
  document.getElementById("imageActionTitle").textContent = source.name;
  const nav = window.navigator;
  const available = {
    copy: Boolean(nativeImageBridge("copy") || (!window.AndroidNative && nav?.clipboard?.write && window.ClipboardItem)),
    save: true,
    share: Boolean(nativeImageBridge("share") || typeof nav?.share === "function"),
  };
  for (const action of Object.keys(available)) {
    document.getElementById(`imageAction-${action}`).hidden = !available[action];
  }
  const outdatedApp = Boolean(window.AndroidNative && !nativeImageBridge("save"));
  document.getElementById("imageActionUpdateNote").hidden = !outdatedApp;
  if (outdatedApp) document.getElementById("imageActionUpdateLink").href = withTokenUrl("/download/RemoteAgent-android.apk");
  sheet.classList.add("open");
  pushOverlayHistory("imageActionSheet");
  try { nav?.vibrate?.(12); } catch {}
}

function cancelImagePress() {
  clearTimeout(imagePress.timer);
  imagePress.timer = null;
  imagePress.target = null;
}

function fireImageLongPress() {
  const target = imagePress.target;
  cancelImagePress();
  const source = longPressImageSource(target);
  if (!source) return;
  // Lifting the finger may still produce a click on the image; it must not open the viewer behind the menu.
  // Until the finger lifts any click is that release; handleImagePressEnd then narrows the window.
  imagePress.swallowClickUntil = Number.POSITIVE_INFINITY;
  openImageActionSheet(source);
}

function handleImagePressStart(event) {
  imagePress.touching = true;
  imagePress.swallowClickUntil = 0;
  cancelImagePress();
  if (event.touches?.length !== 1) return;
  const target = event.target?.closest?.(LONG_PRESS_IMAGE_SELECTOR);
  if (!target || !longPressImageSource(target)) return;
  imagePress.target = target;
  imagePress.x = event.touches[0].clientX;
  imagePress.y = event.touches[0].clientY;
  imagePress.timer = setTimeout(fireImageLongPress, IMAGE_LONG_PRESS_MS);
}

function handleImagePressMove(event) {
  if (!imagePress.timer) return;
  const touch = event.touches?.[0];
  if (!touch || event.touches.length > 1 ||
      Math.hypot(touch.clientX - imagePress.x, touch.clientY - imagePress.y) > IMAGE_PRESS_SLOP_PX) {
    cancelImagePress();
  }
}

function handleImagePressEnd(event) {
  imagePress.touching = (event.touches?.length || 0) > 0;
  // Android may send no click at all for the release, so later clicks (e.g. on the menu) must go through.
  if (imagePress.swallowClickUntil === Number.POSITIVE_INFINITY) imagePress.swallowClickUntil = Date.now() + 400;
  cancelImagePress();
}

// Android raises contextmenu for a held finger; mouse right-clicks keep the browser's own menu.
function handleImageContextMenu(event) {
  if (!imagePress.touching) return;
  // The menu opens under the finger, so Android's own long press can land on the menu instead of the image.
  const heldOpenMenu = imagePress.swallowClickUntil === Number.POSITIVE_INFINITY;
  if (!heldOpenMenu && !event.target?.closest?.(LONG_PRESS_IMAGE_SELECTOR)) return;
  event.preventDefault();
  if (imagePress.timer) fireImageLongPress();
}

function swallowLongPressClick(event) {
  if (Date.now() > imagePress.swallowClickUntil) return;
  imagePress.swallowClickUntil = 0;
  event.preventDefault();
  event.stopPropagation();
}

function setupImageLongPress() {
  document.addEventListener("touchstart", handleImagePressStart, { passive: true });
  document.addEventListener("touchmove", handleImagePressMove, { passive: true });
  document.addEventListener("touchend", handleImagePressEnd, { passive: true });
  document.addEventListener("touchcancel", handleImagePressEnd, { passive: true });
  document.addEventListener("contextmenu", handleImageContextMenu);
  document.addEventListener("click", swallowLongPressClick, true);
  const sheet = document.getElementById("imageActionSheet");
  sheet?.addEventListener("click", (event) => {
    if (event.target === sheet) closeModalWithHistory("imageActionSheet");
  });
  for (const action of ["copy", "save", "share"]) {
    document.getElementById(`imageAction-${action}`)?.addEventListener("click", () => {
      const source = state.imageActionSource;
      closeModalWithHistory("imageActionSheet");
      void runImageAction(action, source);
    });
  }
  document.getElementById("imageActionCancel")?.addEventListener("click", () => closeModalWithHistory("imageActionSheet"));
}

// --- Image Lightbox (Pinch-to-Zoom & Pan + Optional Touch Annotation Studio) ---
function fitImageCanvasToViewport() {
  const canvas = document.getElementById("annotationCanvas");
  const viewport = document.getElementById("imageModalViewport");
  if (!canvas || !viewport || !canvas.width || !canvas.height) return;

  const vw = Math.max(120, viewport.clientWidth - 16);
  const vh = Math.max(120, viewport.clientHeight - 16);
  const fitScale = Math.min(vw / canvas.width, vh / canvas.height);

  const baseW = Math.max(60, Math.round(canvas.width * fitScale));
  const baseH = Math.max(60, Math.round(canvas.height * fitScale));

  canvas.style.width = `${baseW}px`;
  canvas.style.height = `${baseH}px`;
  state.imgBaseW = baseW;
  state.imgBaseH = baseH;

  // 100% screen width zoom factor (or screen height if image is already 100% width)
  const widthRatio = vw / baseW;
  const heightRatio = vh / baseH;
  state.imgFillWidthZoom = Number(
    (widthRatio > 1.03 ? widthRatio : heightRatio > 1.03 ? heightRatio : 1.5).toFixed(2)
  );
}

function clampImagePan() {
  state.imgZoom = Math.max(0.75, Math.min(8.0, state.imgZoom));
  const baseW = state.imgBaseW || 300;
  const baseH = state.imgBaseH || 300;
  const scaledW = baseW * state.imgZoom;
  const scaledH = baseH * state.imgZoom;

  // Force at least one part of the image to always touch the center of the viewport (0, 0).
  // Since the image spans [panX - scaledW/2, panX + scaledW/2] around center, clamping panX
  // to [-scaledW/2, +scaledW/2] guarantees the image never leaves the center of the screen!
  const maxPanX = scaledW / 2;
  const maxPanY = scaledH / 2;
  state.imgPanX = Math.max(-maxPanX, Math.min(maxPanX, state.imgPanX));
  state.imgPanY = Math.max(-maxPanY, Math.min(maxPanY, state.imgPanY));
}

function snapZoomValue(rawZoom) {
  const snaps = [1.0, state.imgFillWidthZoom || 1.5, 2.0, 4.0];
  for (const s of snaps) {
    if (Math.abs(rawZoom - s) <= s * 0.045) {
      return s;
    }
  }
  return rawZoom;
}

function setZoomAroundFocalPoint(targetZoom, focalX = 0, focalY = 0, snap = false) {
  const prevZoom = state.imgZoom || 1.0;
  let nextZoom = Math.max(0.75, Math.min(8.0, targetZoom));
  if (snap) {
    nextZoom = snapZoomValue(nextZoom);
  }
  const ratio = nextZoom / prevZoom;
  state.imgPanX = focalX - (focalX - state.imgPanX) * ratio;
  state.imgPanY = focalY - (focalY - state.imgPanY) * ratio;
  state.imgZoom = nextZoom;
  if (Math.abs(state.imgZoom - 1.0) < 0.02) {
    state.imgZoom = 1.0;
  }
  applyImageTransform();
}

function applyImageTransform() {
  const canvas = document.getElementById("annotationCanvas");
  const resetBtn = document.getElementById("resetImageZoomBtn");
  if (!canvas) return;
  clampImagePan();
  canvas.style.transform = `translate3d(${Math.round(state.imgPanX)}px, ${Math.round(
    state.imgPanY
  )}px, 0) scale(${state.imgZoom})`;
  if (resetBtn) {
    resetBtn.textContent = `${Math.round(state.imgZoom * 100)}%`;
  }
}

function updateImageModeUi() {
  const drawBtn = document.getElementById("toggleDrawModeBtn");
  const undoBtn = document.getElementById("undoMarkupBtn");
  const clearBtn = document.getElementById("clearMarkupBtn");
  const hintEl = document.getElementById("imageModalHint");
  const canvas = document.getElementById("annotationCanvas");
  const isDraw = state.imageMode === "draw";

  if (drawBtn) {
    drawBtn.textContent = isDraw ? "Zoom / Pan" : "Annotate";
    drawBtn.className = isDraw ? "btn btn-sm btn-primary" : "btn btn-sm btn-purple";
  }
  if (undoBtn) {
    undoBtn.style.display = state.strokes.length > 0 ? "inline-flex" : "none";
  }
  if (clearBtn) {
    clearBtn.style.display = state.strokes.length > 0 ? "inline-flex" : "none";
  }
  if (hintEl) {
    hintEl.textContent = isDraw
      ? "1-finger: Draw markup • 2-finger: Pinch-zoom & pan"
      : "Pinch to zoom • Drag to pan • Double-tap 2×";
  }
  if (canvas) {
    canvas.style.cursor = isDraw ? "crosshair" : "grab";
  }
  // Re-fit & clamp in case header height changed when buttons appeared
  requestAnimationFrame(() => {
    fitImageCanvasToViewport();
    applyImageTransform();
  });
}

function openImageAnnotationModal(art, customDataUrl = null) {
  state.currentImageArtifact = art;
  state.strokes = [];
  state.currentStroke = null;
  state.imageMode = "view";
  state.imgZoom = 1.0;
  state.imgPanX = 0;
  state.imgPanY = 0;

  const modal = document.getElementById("imageModal");
  const titleEl = document.getElementById("imageModalTitle");
  const dlLink = document.getElementById("downloadImageLink");
  const commentInput = document.getElementById("imageCommentInput");
  if (!modal) return;

  titleEl.textContent = art.name;
  const srcUrl = customDataUrl || withTokenUrl(art.url);
  dlLink.href = srcUrl;
  dlLink.download = art.name;
  commentInput.value = "";
  modal.classList.add("open");
  pushOverlayHistory("imageModal");
  updateImageModeUi();

  const img = new Image();
  img.crossOrigin = "anonymous";
  img.onload = () => {
    state.baseImageObj = img;
    const canvas = document.getElementById("annotationCanvas");
    const maxDim = 1600;
    let w = img.naturalWidth || 800;
    let h = img.naturalHeight || 600;
    if (w > maxDim || h > maxDim) {
      const scale = maxDim / Math.max(w, h);
      w = Math.round(w * scale);
      h = Math.round(h * scale);
    }
    canvas.width = w;
    canvas.height = h;
    state.imgZoom = 1.0;
    state.imgPanX = 0;
    state.imgPanY = 0;
    fitImageCanvasToViewport();
    redrawAnnotationCanvas();
    applyImageTransform();
  };
  img.src = srcUrl;
}

function redrawAnnotationCanvas() {
  const canvas = document.getElementById("annotationCanvas");
  if (!canvas || !state.baseImageObj) return;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(state.baseImageObj, 0, 0, canvas.width, canvas.height);

  const allStrokes = [...state.strokes, ...(state.currentStroke ? [state.currentStroke] : [])];
  for (const stroke of allStrokes) {
    if (stroke.points.length < 2) continue;
    ctx.save();
    ctx.strokeStyle = stroke.color || "#ef4444";
    ctx.lineWidth = Math.max(4, Math.round(canvas.width / 180));
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(stroke.points[0].x, stroke.points[0].y);
    for (let i = 1; i < stroke.points.length; i++) {
      ctx.lineTo(stroke.points[i].x, stroke.points[i].y);
    }
    ctx.stroke();
    ctx.restore();
  }
}

function setupAnnotationCanvasEvents() {
  const canvas = document.getElementById("annotationCanvas");
  const viewport = document.getElementById("imageModalViewport");
  if (!canvas || !viewport) return;

  let isPanning = false;
  let lastPanX = 0;
  let lastPanY = 0;
  let lastPinchDist = null;
  let lastPinchMidX = 0;
  let lastPinchMidY = 0;
  let lastTapTime = 0;

  window.addEventListener("resize", () => {
    if (document.getElementById("imageModal")?.classList.contains("open")) {
      fitImageCanvasToViewport();
      applyImageTransform();
    }
  });

  const getViewportFocal = (clientX, clientY) => {
    const vRect = viewport.getBoundingClientRect();
    return {
      x: clientX - (vRect.left + vRect.width / 2),
      y: clientY - (vRect.top + vRect.height / 2),
    };
  };

  const getCanvasCoords = (clientX, clientY) => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(canvas.width, ((clientX - rect.left) / Math.max(1, rect.width)) * canvas.width)),
      y: Math.max(0, Math.min(canvas.height, ((clientY - rect.top) / Math.max(1, rect.height)) * canvas.height)),
    };
  };

  // Mouse wheel zoom around cursor (Desktop / Chromebook)
  viewport.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.18 : 0.85;
      const focal = getViewportFocal(e.clientX, e.clientY);
      setZoomAroundFocalPoint(state.imgZoom * factor, focal.x, focal.y, true);
    },
    { passive: false }
  );

  // Mouse events
  viewport.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    if (state.imageMode === "draw") {
      state.currentStroke = { color: "#ef4444", points: [getCanvasCoords(e.clientX, e.clientY)] };
      redrawAnnotationCanvas();
    } else {
      isPanning = true;
      lastPanX = e.clientX;
      lastPanY = e.clientY;
    }
  });

  window.addEventListener("mousemove", (e) => {
    if (state.currentStroke) {
      state.currentStroke.points.push(getCanvasCoords(e.clientX, e.clientY));
      redrawAnnotationCanvas();
    } else if (isPanning) {
      state.imgPanX += e.clientX - lastPanX;
      state.imgPanY += e.clientY - lastPanY;
      lastPanX = e.clientX;
      lastPanY = e.clientY;
      applyImageTransform();
    }
  });

  window.addEventListener("mouseup", () => {
    if (state.currentStroke && state.currentStroke.points.length > 1) {
      state.strokes.push(state.currentStroke);
      updateImageModeUi();
    }
    state.currentStroke = null;
    isPanning = false;
    redrawAnnotationCanvas();
  });

  // Touch events (Android Pinch-to-Zoom around midpoint, Pan, Double-Tap Zoom, and 1-Finger Markup)
  viewport.addEventListener(
    "touchstart",
    (e) => {
      e.preventDefault();
      if (e.touches.length >= 2) {
        // 2 fingers: always pinch-zoom & pan (cancel any in-progress 1-finger stroke)
        if (state.currentStroke) {
          state.currentStroke = null;
          redrawAnnotationCanvas();
        }
        isPanning = false;
        lastPinchDist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        lastPinchMidX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        lastPinchMidY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        return;
      }

      if (e.touches.length === 1) {
        const t = e.touches[0];
        const now = Date.now();
        if (state.imageMode === "view" && now - lastTapTime < 280) {
          // Double-tap in view mode: cycle Fit (1x) -> Fill Width -> 2x -> Fit
          const focal = getViewportFocal(t.clientX, t.clientY);
          if (state.imgZoom < (state.imgFillWidthZoom || 1.5) - 0.1) {
            setZoomAroundFocalPoint(state.imgFillWidthZoom || 1.5, focal.x, focal.y, false);
          } else if (state.imgZoom < 1.9) {
            setZoomAroundFocalPoint(2.2, focal.x, focal.y, false);
          } else {
            state.imgZoom = 1.0;
            state.imgPanX = 0;
            state.imgPanY = 0;
            applyImageTransform();
          }
          lastTapTime = 0;
          return;
        }
        lastTapTime = now;

        if (state.imageMode === "draw") {
          state.currentStroke = { color: "#ef4444", points: [getCanvasCoords(t.clientX, t.clientY)] };
          redrawAnnotationCanvas();
        } else {
          isPanning = true;
          lastPanX = t.clientX;
          lastPanY = t.clientY;
        }
      }
    },
    { passive: false }
  );

  viewport.addEventListener(
    "touchmove",
    (e) => {
      e.preventDefault();
      if (e.touches.length >= 2 && lastPinchDist) {
        const dist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;

        const ratio = dist / Math.max(1, lastPinchDist);
        lastPinchDist = dist;

        const focal = getViewportFocal(midX, midY);
        const prevZoom = state.imgZoom || 1.0;
        const nextZoom = Math.max(0.75, Math.min(8.0, prevZoom * ratio));
        const actualRatio = nextZoom / prevZoom;

        state.imgPanX = focal.x - (focal.x - state.imgPanX) * actualRatio + (midX - lastPinchMidX);
        state.imgPanY = focal.y - (focal.y - state.imgPanY) * actualRatio + (midY - lastPinchMidY);
        state.imgZoom = nextZoom;

        lastPinchMidX = midX;
        lastPinchMidY = midY;
        applyImageTransform();
        return;
      }

      if (e.touches.length === 1) {
        const t = e.touches[0];
        if (state.currentStroke && state.imageMode === "draw") {
          state.currentStroke.points.push(getCanvasCoords(t.clientX, t.clientY));
          redrawAnnotationCanvas();
        } else if (isPanning) {
          state.imgPanX += t.clientX - lastPanX;
          state.imgPanY += t.clientY - lastPanY;
          lastPanX = t.clientX;
          lastPanY = t.clientY;
          applyImageTransform();
        }
      }
    },
    { passive: false }
  );

  viewport.addEventListener("touchend", (e) => {
    if (e.touches.length < 2 && lastPinchDist !== null) {
      lastPinchDist = null;
      // Magnetically snap if close to Fit (1.0) or 100% Width when finishing a pinch
      state.imgZoom = snapZoomValue(state.imgZoom);
      applyImageTransform();
      if (e.touches.length === 1) {
        // Prevent pan jump when lifting one finger after a 2-finger pinch!
        lastPanX = e.touches[0].clientX;
        lastPanY = e.touches[0].clientY;
        isPanning = state.imageMode === "view";
      }
    }
    if (e.touches.length === 0) {
      if (state.currentStroke && state.currentStroke.points.length > 1) {
        state.strokes.push(state.currentStroke);
        updateImageModeUi();
      }
      state.currentStroke = null;
      isPanning = false;
      redrawAnnotationCanvas();
    }
  });
}

// --- Interactive 3D STL Mesh Viewer (Binary & ASCII STL Parser + Touch Orbit Renderer) ---
const MAX_STL_FACETS = 2_000_000;
const MAX_STL_BYTES = 128 * 1024 * 1024;
let stlRequest = null;
let stlFrame = null;
let stlGpu;

function parseStlBuffer(buffer) {
  if (buffer.byteLength > MAX_STL_BYTES) throw new Error("This file exceeds the 128 MiB viewer limit.");
  const view = new DataView(buffer);
  const count = view.byteLength >= 84 ? view.getUint32(80, true) : 0;
  const end = 84 + count * 50;
  let visitVertices;
  // A binary header may start with "solid". Trust the record layout, including harmless padding.
  if (count && end <= view.byteLength && new Uint8Array(buffer, end).every((b) => b === 0 || b === 32 || (b >= 9 && b <= 13))) {
    if (count > MAX_STL_FACETS) throw new Error("STL exceeds the 2 million facet limit.");
    visitVertices = (visit) => {
      for (let facet = 84; facet < end; facet += 50) {
        for (let p = facet + 12; p < facet + 48; p += 12) {
          visit(view.getFloat32(p, true), view.getFloat32(p + 4, true), view.getFloat32(p + 8, true));
        }
      }
    };
  } else {
    const header = new TextDecoder().decode(buffer.slice(0, 256));
    if (!/^\s*solid\b/i.test(header) || header.includes("\0")) {
      if (view.byteLength >= 8 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a) {
        throw new Error("This file is a PNG image, not an STL mesh.");
      }
      if (count > 0 && count <= MAX_STL_FACETS && end > view.byteLength) {
        throw new Error(`Incomplete binary STL: ${count.toLocaleString()} facets require ${end.toLocaleString()} bytes; received ${view.byteLength.toLocaleString()}.`);
      }
      throw new Error("Not a complete binary or ASCII STL.");
    }
    const text = new TextDecoder().decode(buffer);
    const num = "[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?";
    const vertex = `\\s+vertex\\s+(${num})\\s+(${num})\\s+(${num})`;
    const facet = new RegExp(`\\s*facet\\s+normal(?:\\s+${num}){3}\\s+outer\\s+loop${vertex.repeat(3)}\\s+endloop\\s+endfacet\\b`, "iy");
    const solidLine = /\s*(?:solid|endsolid)\b[^\r\n]*/iy;
    visitVertices = (visit) => {
      let i = 0;
      while (i < text.length) {
        facet.lastIndex = i;
        const m = facet.exec(text);
        if (m) {
          for (let j = 1; j <= 7; j += 3) visit(Number(m[j]), Number(m[j + 1]), Number(m[j + 2]));
          i = facet.lastIndex;
        } else {
          solidLine.lastIndex = i;
          if (solidLine.test(text)) i = solidLine.lastIndex;
          else if (!text.slice(i).trim()) break;
          else throw new Error("Malformed or incomplete ASCII STL facet.");
        }
      }
    };
  }

  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  let vertices = 0;
  visitVertices((x, y, z) => {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) throw new Error("STL contains non-finite coordinates.");
    if (++vertices > MAX_STL_FACETS * 3) throw new Error("STL exceeds the 2 million facet limit.");
    min[0] = Math.min(min[0], x); max[0] = Math.max(max[0], x);
    min[1] = Math.min(min[1], y); max[1] = Math.max(max[1], y);
    min[2] = Math.min(min[2], z); max[2] = Math.max(max[2], z);
  });
  if (!vertices) throw new Error("STL has no facets.");
  const dimensions = max.map((v, i) => v - min[i]);
  const extent = Math.max(...dimensions);
  if (!Number.isFinite(extent) || !extent) throw new Error("STL has no usable extent.");
  const center = min.map((v, i) => v + dimensions[i] / 2);
  const positions = new Float32Array(vertices * 3);
  let radiusSquared = 0, i = 0, hasSurface = false;
  visitVertices((x, y, z) => {
    x = (x - center[0]) / extent; y = (y - center[1]) / extent; z = (z - center[2]) / extent;
    positions[i++] = x; positions[i++] = y; positions[i++] = z;
    radiusSquared = Math.max(radiusSquared, x * x + y * y + z * z);
    if (!hasSurface && i % 9 === 0) {
      const ax = positions[i - 6] - positions[i - 9], ay = positions[i - 5] - positions[i - 8], az = positions[i - 4] - positions[i - 7];
      const bx = positions[i - 3] - positions[i - 9], by = positions[i - 2] - positions[i - 8], bz = positions[i - 1] - positions[i - 7];
      hasSurface = ax * by !== ay * bx || ax * bz !== az * bx || ay * bz !== az * by;
    }
  });
  if (!hasSurface) throw new Error("STL contains only zero-area facets.");
  return { positions, dimensions, radius: Math.sqrt(radiusSquared) };
}

async function openStlViewerModal(art) {
  const modal = document.getElementById("stlModal");
  const titleEl = document.getElementById("stlModalTitle");
  const statsEl = document.getElementById("stlModalStats");
  if (!modal) return;

  releaseViewer("stlModal");
  state.currentStlArtifact = art;
  const request = stlRequest = new AbortController();
  document.getElementById("stlSnapshotAnnotateBtn").disabled = true;
  titleEl.textContent = `🧊 ${art.name}`;
  statsEl.textContent = "Loading 3D STL geometry...";
  modal.classList.add("open");
  pushOverlayHistory("stlModal");
  try {
    renderStlCanvas();
    if (art.sizeBytes > MAX_STL_BYTES) throw new Error("This file exceeds the 128 MiB viewer limit.");
    const res = await fetch(withTokenUrl(art.url), { signal: request.signal });
    if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}).`);
    if (Number(res.headers.get("Content-Length")) > MAX_STL_BYTES) {
      request.abort();
      throw new Error("This file exceeds the 128 MiB viewer limit.");
    }
    const buffer = await res.arrayBuffer();
    if (request !== stlRequest) return;
    const mesh = parseStlBuffer(buffer);
    state.stlMesh = mesh;
    state.stlRotationX = -0.65;
    state.stlRotationZ = 0.6;
    state.stlZoom = 1.0;
    state.stlPanX = 0;
    state.stlPanY = 0;
    statsEl.textContent = `${(mesh.positions.length / 9).toLocaleString()} tris • Size: ${
      mesh.dimensions.map((v) => +v.toPrecision(5)).join(" × ")
    } (STL units)`;
    renderStlCanvas();
    document.getElementById("stlSnapshotAnnotateBtn").disabled = false;
  } catch (err) {
    if (request !== stlRequest) return;
    statsEl.textContent = `Failed to load STL: ${err.message}`;
  }
}

// Orthographic projection makes depth affine across each facet. A per-pixel depth
// test works for concave and intersecting surfaces, including on WebViews without WebGL.
function drawStlMesh(mesh, camera, w, h, pixelRatio, pixels, depth) {
  const cz = Math.cos(camera.stlRotationZ), sz = Math.sin(camera.stlRotationZ);
  const cx = Math.cos(camera.stlRotationX), sx = Math.sin(camera.stlRotationX);
  const scale = 0.45 * Math.min(w, h) * camera.stlZoom / mesh.radius;
  const centerX = w / 2 + camera.stlPanX * pixelRatio, centerY = h / 2 + camera.stlPanY * pixelRatio;
  const p = new Float64Array(9), v = mesh.positions;
  depth.fill(-Infinity);
  pixels.fill(0xff110906); // Opaque #060911 in an RGBA ImageData buffer.
  for (let i = 0; i < v.length; i += 9) {
    for (let j = 0; j < 9; j += 3) {
      const x = v[i + j], y = v[i + j + 1], z = v[i + j + 2], y1 = x * sz + y * cz;
      p[j] = centerX + scale * (x * cz - y * sz);
      p[j + 1] = centerY - scale * (y1 * cx - z * sx);
      p[j + 2] = scale * (y1 * sx + z * cx);
    }
    const [x0, y0, z0, x1, y1, z1, x2, y2, z2] = p;
    const minX = Math.max(0, Math.ceil(Math.min(x0, x1, x2) - 0.5));
    const maxX = Math.min(w - 1, Math.floor(Math.max(x0, x1, x2) - 0.5));
    const minY = Math.max(0, Math.ceil(Math.min(y0, y1, y2) - 0.5));
    const maxY = Math.min(h - 1, Math.floor(Math.max(y0, y1, y2) - 0.5));
    if (minX > maxX || minY > maxY) continue;
    const ax = x1 - x0, ay = y1 - y0, bx = x2 - x0, by = y2 - y0;
    const area = ax * by - ay * bx;
    if (!area) continue;
    const dzdx = ((z1 - z0) * by - (z2 - z0) * ay) / area;
    const dzdy = (ax * (z2 - z0) - bx * (z1 - z0)) / area;
    const light = Math.max(0, (0.35 * dzdx + 0.45 * dzdy + 0.82) / Math.sqrt(1 + dzdx * dzdx + dzdy * dzdy));
    const shade = Math.round(64 + 175 * light);
    const color = 0xff000000 | (shade << 16) | (Math.round(shade * 0.78) << 8) | Math.round(shade * 0.45);
    const wire = camera.stlWireframe, thickness = 0.65 * pixelRatio;
    const edgeA = wire && thickness * Math.hypot(bx, by), edgeB = wire && thickness * Math.hypot(ax, ay);
    const edgeC = wire && thickness * Math.hypot(bx - ax, by - ay);
    const sign = Math.sign(area), magnitude = Math.abs(area);
    const dx = minX + 0.5 - x0;
    for (let y = minY; y <= maxY; ++y) {
      const dy = y + 0.5 - y0;
      let a = sign * (dx * by - dy * bx), b = sign * (ax * dy - ay * dx);
      let z = z0 + dzdx * dx + dzdy * dy;
      let offset = y * w + minX;
      for (let x = minX; x <= maxX; ++x, ++offset, a += sign * by, b -= sign * ay, z += dzdx) {
        const c = magnitude - a - b;
        if (a < -1e-8 || b < -1e-8 || c < -1e-8 || z <= depth[offset]) continue;
        depth[offset] = z;
        pixels[offset] = wire && (a <= edgeA || b <= edgeB || c <= edgeC) ? 0xfff8bd38 : color;
      }
    }
  }
}

function createStlGpuRenderer() {
  // Keep the visible canvas snapshot-ready and able to use the software depth buffer
  // if a mobile WebView has no GPU context or loses it while the viewer is open.
  const surface = document.createElement("canvas");
  const gl = surface.getContext("webgl2", { alpha: false, depth: true, antialias: true });
  if (!gl) return null;
  const program = gl.createProgram();
  const attach = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  };
  attach(gl.VERTEX_SHADER, `#version 300 es
    layout(location = 0) in vec3 point;
    uniform vec4 angles;
    uniform vec2 scale, pan;
    out vec3 viewPoint, bary;
    void main() {
      float y = dot(point.xy, angles.yx);
      viewPoint = vec3(point.x * angles.x - point.y * angles.y,
                       y * angles.z - point.z * angles.w, y * angles.w + point.z * angles.z);
      gl_Position = vec4(viewPoint.xy * scale + pan, -viewPoint.z, 1.0);
      int k = gl_VertexID % 3;
      bary = vec3(k == 0, k == 1, k == 2);
    }`);
  attach(gl.FRAGMENT_SHADER, `#version 300 es
    precision highp float;
    in vec3 viewPoint, bary;
    uniform float wire;
    out vec4 color;
    void main() {
      vec3 normal = normalize(cross(dFdx(viewPoint), dFdy(viewPoint)));
      float shade = 0.25 + 0.69 * max(0.0, dot(normal, vec3(-0.35, 0.45, 0.82)));
      vec3 base = shade * vec3(0.45, 0.78, 1.0);
      vec3 d = bary / max(fwidth(bary), vec3(1e-8));
      float edge = wire > 0.0 ? 1.0 - smoothstep(0.0, wire, min(d.x, min(d.y, d.z))) : 0.0;
      color = vec4(mix(base, vec3(0.22, 0.74, 0.97), edge), 1.0);
    }`);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.warn("STL GPU initialization failed; using software depth buffer:", gl.getProgramInfoLog(program));
    gl.deleteProgram(program);
    return null;
  }
  const angles = gl.getUniformLocation(program, "angles"), scale = gl.getUniformLocation(program, "scale");
  const pan = gl.getUniformLocation(program, "pan"), wire = gl.getUniformLocation(program, "wire");
  let buffer, uploaded;
  function release() {
    if (buffer) gl.deleteBuffer(buffer);
    buffer = uploaded = null;
  }
  return { release, draw(mesh, camera, w, h, ratio, ctx) {
    if (gl.isContextLost()) return false;
    if (surface.width !== w || surface.height !== h) { surface.width = w; surface.height = h; }
    if (mesh !== uploaded) {
      release();
      buffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, gl.STATIC_DRAW);
      if (gl.getError() !== gl.NO_ERROR) {
        console.warn("STL GPU upload failed; using software depth buffer.");
        release();
        stlGpu = null;
        return false;
      }
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
      uploaded = mesh;
    }
    gl.viewport(0, 0, w, h);
    gl.useProgram(program);
    gl.enable(gl.DEPTH_TEST);
    gl.clearColor(6/255, 9/255, 17/255, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const span = Math.min(w, h) * 0.9 * camera.stlZoom / mesh.radius;
    gl.uniform4f(angles, Math.cos(camera.stlRotationZ), Math.sin(camera.stlRotationZ),
      Math.cos(camera.stlRotationX), Math.sin(camera.stlRotationX));
    gl.uniform2f(scale, span / w, span / h);
    gl.uniform2f(pan, 2 * camera.stlPanX * ratio / w, -2 * camera.stlPanY * ratio / h);
    gl.uniform1f(wire, camera.stlWireframe ? ratio : 0);
    gl.drawArrays(gl.TRIANGLES, 0, mesh.positions.length / 3);
    if (gl.isContextLost()) return false;
    ctx.drawImage(surface, 0, 0);
    return true;
  } };
}

function renderStlCanvas() {
  const canvas = document.getElementById("stlCanvas");
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (!width || !height) return;
  const pixelRatio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(1_500_000 / (width * height)));
  const w = Math.max(1, Math.round(width * pixelRatio)), h = Math.max(1, Math.round(height * pixelRatio));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("This browser could not initialize the drawing canvas.");
  if (!state.stlMesh) {
    ctx.fillStyle = "#060911";
    ctx.fillRect(0, 0, w, h);
    return;
  }
  if (stlGpu === undefined) stlGpu = createStlGpuRenderer();
  if (stlGpu?.draw(state.stlMesh, state, w, h, pixelRatio, ctx)) return;
  if (!stlFrame || stlFrame.image.width !== w || stlFrame.image.height !== h) {
    const image = ctx.createImageData(w, h);
    stlFrame = { image, pixels: new Uint32Array(image.data.buffer), depth: new Float32Array(w * h) };
  }
  drawStlMesh(state.stlMesh, state, w, h, pixelRatio, stlFrame.pixels, stlFrame.depth);
  ctx.putImageData(stlFrame.image, 0, 0);
}

function setupStlCanvasEvents() {
  const canvas = document.getElementById("stlCanvas");
  if (!canvas) return;
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  let lastPinchDist = null;
  let frame = 0;
  const redraw = () => {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; if (state.stlMesh) renderStlCanvas(); });
  };
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(redraw).observe(canvas);

  canvas.addEventListener("mousedown", (e) => {
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    state.stlRotationZ += dx * 0.01;
    state.stlRotationX += dy * 0.01;
    redraw();
  });
  window.addEventListener("mouseup", () => {
    dragging = false;
  });
  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      state.stlZoom = Math.max(0.25, Math.min(5.0, state.stlZoom * (e.deltaY < 0 ? 1.12 : 0.9)));
      redraw();
    },
    { passive: false }
  );

  canvas.addEventListener(
    "touchstart",
    (e) => {
      e.preventDefault();
      if (e.touches.length === 1) {
        dragging = true;
        lastX = e.touches[0].clientX;
        lastY = e.touches[0].clientY;
      } else if (e.touches.length === 2) {
        dragging = false;
        lastX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        lastY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        lastPinchDist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
      }
    },
    { passive: false }
  );

  canvas.addEventListener(
    "touchmove",
    (e) => {
      e.preventDefault();
      if (e.touches.length === 1 && dragging) {
        const dx = e.touches[0].clientX - lastX;
        const dy = e.touches[0].clientY - lastY;
        lastX = e.touches[0].clientX;
        lastY = e.touches[0].clientY;
        state.stlRotationZ += dx * 0.012;
        state.stlRotationX += dy * 0.012;
        redraw();
      } else if (e.touches.length === 2 && lastPinchDist) {
        const dist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        const ratio = dist / lastPinchDist;
        lastPinchDist = dist;
        const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        state.stlPanX += midX - lastX;
        state.stlPanY += midY - lastY;
        lastX = midX;
        lastY = midY;
        state.stlZoom = Math.max(0.25, Math.min(5.0, state.stlZoom * ratio));
        redraw();
      }
    },
    { passive: false }
  );

  canvas.addEventListener("touchend", (e) => {
    dragging = e.touches.length === 1;
    if (dragging) { lastX = e.touches[0].clientX; lastY = e.touches[0].clientY; }
    lastPinchDist = null;
  });
  canvas.addEventListener("touchcancel", () => { dragging = false; lastPinchDist = null; });
}

// --- Text / Markdown / JSON Artifact Viewer ---
async function openDocViewerModal(art) {
  state.currentDocArtifact = art;
  const modal = document.getElementById("docModal");
  const titleEl = document.getElementById("docModalTitle");
  const contentEl = document.getElementById("docModalContent");
  if (!modal) return;

  titleEl.textContent = `📄 ${art.name}`;
  document.getElementById("downloadDocBtn").href = `${withTokenUrl(art.url)}&download=1`;
  contentEl.textContent = "Loading content...";
  modal.classList.add("open");
  pushOverlayHistory("docModal");

  try {
    if (art.sizeBytes === 0) { contentEl.textContent = "(Empty file)"; return; }
    const res = await fetch(withTokenUrl(art.url), { headers: { Range: "bytes=0-99999" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (state.currentDocArtifact !== art) return;
    const ext = art.name.toLowerCase().split(".").pop();
    if (ext === "md") {
      contentEl.classList.add("rendered-document");
      contentEl.innerHTML = renderMarkdown(text.slice(0, 100_000), art);
    } else if (ext === "html") {
      const frame = document.createElement("iframe");
      frame.title = art.name;
      frame.setAttribute("sandbox", "");
      frame.srcdoc = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">${text.slice(0, 100_000)}`;
      contentEl.replaceChildren(frame);
    } else {
      contentEl.classList.remove("rendered-document");
      contentEl.textContent = text.slice(0, 100_000);
    }
    if (art.sizeBytes > 100_000) {
      const note = document.createElement("p");
      note.textContent = "Preview limited to the first 100 KB. Download for the complete file.";
      contentEl.append(note);
    }
  } catch (err) {
    if (state.currentDocArtifact === art) contentEl.textContent = `Failed to load file: ${err.message}`;
  }
}

// --- Git Diff & Mobile Review Queue ---
function renderReviewsQueue() {
  const listEl = document.getElementById("reviewQueueList");
  if (!listEl) return;

  const queued = state.reviews.filter((r) => r.status === "queued");
  if (queued.length === 0) {
    listEl.innerHTML = `<div style="font-size: 12px; color: var(--text-muted);">No queued comments yet. Annotate an image, 3D model, or diff file to queue feedback.</div>`;
    return;
  }

  listEl.innerHTML = queued
    .map(
      (r) => `
      <div class="review-item">
        <div style="display: flex; gap: 10px; align-items: flex-start;">
          ${
            r.annotatedImageUrl
              ? `<img class="review-item-thumb" src="${escapeHtml(
                  withTokenUrl(r.annotatedImageUrl)
                )}" alt="Annotated" />`
              : ""
          }
          <div>
            <div style="font-size: 11px; color: var(--accent); font-weight: 700;">
              [${escapeHtml(r.targetType.toUpperCase())}] ${escapeHtml(r.targetPath || "")}
            </div>
            <div style="font-size: 13px; margin-top: 2px;">${escapeHtml(r.comment)}</div>
          </div>
        </div>
        <button class="btn btn-sm btn-danger delete-review-btn" data-review-id="${escapeHtml(
          r.id
        )}">✕</button>
      </div>
    `
    )
    .join("");

  listEl.querySelectorAll(".delete-review-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-review-id");
      if (!id || !state.activeSessionId) return;
      await apiFetch(
        `/api/sessions/${encodeURIComponent(state.activeSessionId)}/reviews/${encodeURIComponent(
          id
        )}`,
        { method: "DELETE" }
      );
      await loadSessionDetail(state.activeSessionId, false);
    });
  });
}

function renderDiff() {
  const container = document.getElementById("diffContainer");
  if (!container || !state.diff) return;

  const d = state.diff;
  if (!d.files || d.files.length === 0) {
    container.innerHTML = `<div style="color: var(--text-secondary); padding: 12px;">Working tree is clean on branch <code>${escapeHtml(
      d.branch
    )}</code>.</div>`;
    return;
  }

  container.innerHTML = d.files
    .map((f) => {
      const patchLines = (f.patch || "Binary or untracked file")
        .split(/\r?\n/)
        .map((line) => {
          if (line.startsWith("+") && !line.startsWith("+++")) {
            return `<span class="diff-line-add">${escapeHtml(line)}</span>`;
          }
          if (line.startsWith("-") && !line.startsWith("---")) {
            return `<span class="diff-line-del">${escapeHtml(line)}</span>`;
          }
          return `${escapeHtml(line)}\n`;
        })
        .join("");

      return `
        <div class="diff-file-card">
          <div class="diff-file-header">
            <span><strong>${escapeHtml(f.path)}</strong> (${escapeHtml(f.status)} • +${
        f.insertions
      } / -${f.deletions})</span>
            <button class="btn btn-sm diff-comment-btn" data-file-path="${escapeHtml(
              f.path
            )}">💬 Comment</button>
          </div>
          <pre class="diff-patch">${patchLines}</pre>
        </div>
      `;
    })
    .join("");

  container.querySelectorAll(".diff-comment-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const filePath = btn.getAttribute("data-file-path") || "";
      const comment = window.prompt(`Add review comment on ${filePath}:`);
      if (!comment || !comment.trim() || !state.activeSessionId) return;
      await apiFetch(`/api/sessions/${encodeURIComponent(state.activeSessionId)}/reviews`, {
        method: "POST",
        body: {
          targetType: "diff",
          targetPath: filePath,
          comment: comment.trim(),
          syncToDesktopDiff: true,
        },
      });
      await loadSessionDetail(state.activeSessionId, false);
    });
  });
}

// --- Copilot Plan / Monthly Quota, Session Plan & Desktop MCP Details ---
function formatCompactNum(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(Math.round(num));
}

function renderQuotaDrawerCard() {
  const el = document.getElementById("quotaDrawerCard");
  if (!el) return;
  const q = state.hostStatus?.quota;
  if (!q || !q.premium) {
    el.style.display = "none";
    return;
  }

  const p = q.premium;
  const barFillColor =
    p.percentUsed > 85
      ? "linear-gradient(90deg, #f59e0b 0%, #ef4444 100%)"
      : "linear-gradient(90deg, #38bdf8 0%, #a855f7 100%)";

  el.style.display = "flex";
  el.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;">
      <span style="font-weight:700;color:#f8fafc;">⚡ Copilot ${escapeHtml(
        q.plan.charAt(0).toUpperCase() + q.plan.slice(1)
      )}</span>
      <span style="color:#94a3b8;font-size:10.5px;">${
        q.resetDate ? `Resets ${escapeHtml(q.resetDate)}` : "Monthly Quota"
      }</span>
    </div>
    <div class="quota-bar-track">
      <div class="quota-bar-fill" style="width:${Math.min(100, Math.max(2, p.percentUsed))}%;background:${barFillColor};"></div>
    </div>
    <div style="display:flex;justify-content:space-between;color:#cbd5e1;font-size:11px;">
      <span>Used: <strong>${p.percentUsed}%</strong> (${formatCompactNum(p.used)} / ${formatCompactNum(p.entitlement)})</span>
      <span style="color:#4ade80;font-weight:600;">${p.percentRemaining}% left</span>
    </div>
    <button id="drawerModelRatesBtn" class="btn btn-sm quota-rates-btn" type="button">AI credit rates per model</button>
  `;
  document.getElementById("drawerModelRatesBtn")?.addEventListener("click", openModelRates);
}

function renderTodosAndMcps() {
  const quotaEl = document.getElementById("quotaDetailsContainer");
  const todosEl = document.getElementById("todosContainer");
  const mcpsEl = document.getElementById("mcpDetailsContainer");
  if (!todosEl || !mcpsEl) return;

  if (quotaEl) {
    const q = state.hostStatus?.quota;
    const s = state.activeSession;
    const tu = s?.tokenUsage;
    const planArt = state.artifacts.find((a) => a.name.toLowerCase() === "plan.md");

    let quotaCardHtml = "";
    if (q && q.premium) {
      const p = q.premium;
      quotaCardHtml = `
        <div class="turn-card" style="padding: 12px 14px; border-color: rgba(56, 189, 248, 0.3);">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">
            <strong>📊 GitHub Copilot Plan &amp; Monthly Quota</strong>
            <span class="badge badge-busy">COPILOT ${escapeHtml(q.plan.toUpperCase())}</span>
          </div>
          <div class="quota-bar-track" style="height:8px;margin:4px 0;">
            <div class="quota-bar-fill" style="width:${Math.min(100, Math.max(2, p.percentUsed))}%;"></div>
          </div>
          <div style="display:flex;justify-content:space-between;font-size:12.5px;color:#e2e8f0;flex-wrap:wrap;gap:6px;">
            <span><strong>${p.percentUsed}% used</strong> (${p.used.toLocaleString()} / ${p.entitlement.toLocaleString()} credits)</span>
            <span style="color:#4ade80;font-weight:700;">${p.percentRemaining}% remaining (${p.remaining.toLocaleString()} left)</span>
          </div>
          <div style="display:flex;gap:12px;flex-wrap:wrap;font-size:11.5px;color:var(--text-secondary);margin-top:2px;">
            ${q.resetDate ? `<span>📅 Resets: <strong>${escapeHtml(q.resetDate)}</strong></span>` : ""}
            <span>💬 Chat &amp; Completions: <strong>${q.chatUnlimited ? "Unlimited" : "Metered"}</strong></span>
            <span>🔓 Overage: <strong>${p.overagePermitted ? "Enabled" : "Disabled"}</strong></span>
          </div>
        </div>
      `;
    }

    const sessionUsageHtml = tu
      ? `
        <div class="turn-card" style="padding: 11px 14px;">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong>⚡ Active Session Resource Usage</strong>
            ${tu.aiuUsed ? `<span class="badge badge-idle">${tu.aiuUsed.toLocaleString()} AIU</span>` : ""}
          </div>
          <div style="display:flex;gap:12px;flex-wrap:wrap;font-size:12px;color:#cbd5e1;">
            <span>Input: <strong>${formatCompactNum(tu.totalInputTokens)}</strong></span>
            <span>Cached: <strong>${formatCompactNum(tu.totalCachedTokens)}</strong></span>
            <span>Output: <strong>${formatCompactNum(tu.totalOutputTokens)}</strong></span>
            <span>Reasoning: <strong>${formatCompactNum(tu.totalReasoningTokens)}</strong></span>
          </div>
        </div>
      `
      : "";

    const planDocHtml = planArt
      ? `
        <div class="turn-card" style="padding: 11px 14px; border-color: rgba(168, 85, 247, 0.35);">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong>🗺️ Session Implementation Plan (plan.md)</strong>
            <button id="openPlanMdBtn" class="btn btn-sm btn-purple">📄 Open plan.md</button>
          </div>
        </div>
      `
      : "";

    const ratesCardHtml = `
        <div class="turn-card" style="padding: 11px 14px;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <strong>🏷️ AI credit rates per model</strong>
            <button id="openModelRatesFromQuotaBtn" class="btn btn-sm" type="button">View rates</button>
          </div>
          <div style="font-size:12px;color:var(--text-secondary);">Input, cached, and output prices for every model this desktop offers.</div>
        </div>
      `;

    quotaEl.innerHTML = quotaCardHtml + ratesCardHtml + sessionUsageHtml + planDocHtml;
    document.getElementById("openModelRatesFromQuotaBtn")?.addEventListener("click", openModelRates);
    document.getElementById("openPlanMdBtn")?.addEventListener("click", () => {
      if (planArt) openDocViewerModal(planArt);
    });
  }

  // Render Background & Sub-Agents + Child/Parent Sessions
  const subAgentsEl = document.getElementById("subAgentsContainer");
  if (subAgentsEl) {
    const s = state.activeSession;
    const parentSess = s?.parentSessionId
      ? state.sessions.find((x) => x.id === s.parentSessionId)
      : null;
    const agents = rankedAgents(s?.id);

    const blocks = [];
    if (parentSess) {
      blocks.push(`
        <div class="turn-card" style="padding: 10px 12px; border-color: rgba(163, 113, 247, 0.4);">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <div>
              <div style="font-size:11px;color:#d2a8ff;font-weight:600;">PARENT COORDINATOR SESSION</div>
              <div style="font-weight:600;font-size:13px;">${escapeHtml(parentSess.title)}</div>
            </div>
            <button class="btn btn-sm jump-session-btn" data-target-session="${escapeHtml(parentSess.id)}">Open Parent</button>
          </div>
        </div>
      `);
    }

    if (agents.length) blocks.push(`<strong>Agents (${agents.filter((a) => a.running).length} active / ${agents.length}) · Most recently updated</strong>`);
    for (const { kind, item, time } of agents) {
      const updated = Number.isFinite(time) ? ` · Updated ${formatTimeAgo(time)}` : "";
      if (kind === "session") {
        const cs = item;
        blocks.push(`
              <div class="turn-card" style="padding: 10px 12px;">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                  <div>
                    <div style="font-weight:600;font-size:13px;">↳ ${escapeHtml(cs.title)}</div>
                    <div style="font-size:11.5px;color:var(--text-secondary);">
                      Child chat · ${cs.branch ? `#${escapeHtml(cs.branch)} · ` : ""}${escapeHtml(cs.model || "auto")}${updated}
                    </div>
                  </div>
                  <div style="display:flex;gap:6px;align-items:center;">
                    <span class="badge ${cs.isRunning ? "badge-busy" : "badge-idle"}">${cs.isRunning ? "RUNNING" : "IDLE"}</span>
                    <button class="btn btn-sm jump-session-btn" data-target-session="${escapeHtml(cs.id)}">Open</button>
                  </div>
                </div>
              </div>`);
      } else {
        const sa = item;
        const badgeCls = sa.status === "running" ? "badge-busy" : sa.status === "failed" ? "badge-alert" : "badge-idle";
        const stats = [sa.mode === "background" ? "Background task" : "Sync task", sa.agentType];
        if (sa.model) stats.push(sa.model);
        if (sa.totalToolCalls) stats.push(`${sa.totalToolCalls} tools`);
        if (sa.totalTokens) stats.push(`${formatCompactNum(sa.totalTokens)} tokens`);
        if (sa.durationMs) stats.push(`${Math.round(sa.durationMs / 1000)}s`);
        blocks.push(`
                <details class="turn-card" data-task-id="${escapeHtml(sa.toolCallId)}" style="padding: 10px 12px;">
                  <summary style="cursor:pointer;list-style:none;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                    <div>
                      <div style="font-weight:600;font-size:13px;">[${escapeHtml(sa.name)}] ${escapeHtml(sa.description)}</div>
                      <div style="font-size:11.5px;color:var(--text-secondary);">${escapeHtml(stats.join(" · "))}${updated}</div>
                    </div>
                    <div style="display:flex;gap:6px;align-items:center;">
                      <button class="btn btn-sm inspect-subagent-from-tab-btn" data-subagent-id="${escapeHtml(sa.toolCallId)}">Open Stream →</button>
                      <span class="badge ${badgeCls}">${escapeHtml(sa.status.toUpperCase())}</span>
                    </div>
                  </summary>
                  <div class="tool-call-details" style="margin-top:8px;">${
                    sa.promptPreview ? `Task Prompt:\n${escapeHtml(sa.promptPreview)}\n\n` : ""
                  }${
                sa.resultPreview
                  ? `Sub-Agent Output:\n${escapeHtml(sa.resultPreview)}`
                  : "No output recorded yet."
              }</div>
                </details>`);
      }
    }

    const expanded = new Set([...subAgentsEl.querySelectorAll("details[open]")].map((el) => el.dataset.taskId));
    subAgentsEl.innerHTML = blocks.join("");
    for (const el of subAgentsEl.querySelectorAll("details[data-task-id]")) el.open = expanded.has(el.dataset.taskId);
    subAgentsEl.querySelectorAll(".jump-session-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const targetId = btn.getAttribute("data-target-session");
        if (targetId) openAgentTarget("session", targetId);
      });
    });
    subAgentsEl.querySelectorAll(".inspect-subagent-from-tab-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const targetId = btn.getAttribute("data-subagent-id");
        if (targetId) openAgentTarget("task", targetId);
      });
    });
  }

  if (state.todos.length === 0) {
    todosEl.innerHTML = `<div style="color: var(--text-secondary);">No session SQLite todos recorded for this session.</div>`;
  } else {
    todosEl.innerHTML =
      `<strong>☑️ Session Task Breakdown (${state.todos.filter((t) => t.status === "done").length}/${
        state.todos.length
      })</strong>` +
      state.todos
        .map((t) => {
          const icon =
            t.status === "done"
              ? "✅"
              : t.status === "in_progress"
              ? "🔄"
              : t.status === "blocked"
              ? "⛔"
              : "⬜";
          return `
            <div class="turn-card" style="padding: 10px 12px;">
              <div style="font-weight: 600;">${icon} ${escapeHtml(t.title)}</div>
              ${
                t.description
                  ? `<div style="font-size: 12px; color: var(--text-secondary);">${escapeHtml(
                      t.description
                    )}</div>`
                  : ""
              }
            </div>
          `;
        })
        .join("");
  }

  const servers = state.hostStatus?.mcpServers || [];
  mcpsEl.innerHTML =
    `<strong>Desktop MCP Servers Available to Session</strong>` +
    servers
      .map(
        (s) => `
        <div class="turn-card" style="padding: 10px 12px;">
          <div style="display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap;">
            <strong>${escapeHtml(s.name)}</strong>
            <span class="badge ${s.enabled ? "badge-busy" : "badge-idle"}">${
          s.enabled ? "ACTIVE" : "DISABLED"
        } (${escapeHtml(s.type)})</span>
          </div>
          <div style="font-size: 11.5px; color: var(--text-secondary);">
            Tools: ${escapeHtml(s.tools.join(", "))}
          </div>
        </div>
      `
      )
      .join("");
}

function renderLoginApprovalBanner(req) {
  const banner = document.getElementById("loginApprovalBanner");
  if (!banner) return;
  banner.style.display = "flex";
  banner.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">
      <span style="font-weight:600;color:#58a6ff;font-size:13px;">New Machine Login Request — Match Code: <strong style="font-size:15px;color:#fff;padding:1px 6px;background:#1f6feb;border-radius:4px;">${escapeHtml(req.matchCode)}</strong></span>
      <span style="font-size:11.5px;color:var(--text-secondary);">${escapeHtml(req.label)} (${escapeHtml(req.clientIp)})</span>
    </div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:2px;">
      <button class="btn btn-sm btn-primary approve-login-btn" data-hours="1">Approve 1h</button>
      <button class="btn btn-sm btn-primary approve-login-btn" data-hours="8">Approve 8h</button>
      <button class="btn btn-sm btn-primary approve-login-btn" data-hours="24">Approve 24h</button>
      <button id="denyLoginReqBtn" class="btn btn-sm btn-danger">Deny</button>
    </div>
  `;

  banner.querySelectorAll(".approve-login-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const hours = Number(btn.getAttribute("data-hours") || 8);
      banner.style.display = "none";
      await apiFetch("/api/auth/resolve-approval", {
        method: "POST",
        body: { requestId: req.requestId, approved: true, durationHours: hours },
      });
    });
  });

  document.getElementById("denyLoginReqBtn")?.addEventListener("click", async () => {
    banner.style.display = "none";
    await apiFetch("/api/auth/resolve-approval", {
      method: "POST",
      body: { requestId: req.requestId, approved: false },
    });
  });
}

// --- QR Pairing, Rolling MFA & WAN Modal ---
let mfaTimer = null;
let mfaSecondsLeft = 0;

function startMfaCountdown(seconds) {
  mfaSecondsLeft = Number(seconds || 30);
  if (mfaTimer) clearInterval(mfaTimer);
  const countEl = document.getElementById("mfaCountdownText");
  if (countEl) countEl.textContent = `Refreshes in ${mfaSecondsLeft}s`;

  mfaTimer = setInterval(() => {
    if (!document.getElementById("qrModal")?.classList.contains("open")) {
      clearInterval(mfaTimer);
      mfaTimer = null;
      return;
    }
    mfaSecondsLeft -= 1;
    if (mfaSecondsLeft <= 0) {
      refreshQrModalInfo();
    } else if (countEl) {
      countEl.textContent = `Refreshes in ${mfaSecondsLeft}s`;
    }
  }, 1000);
}

async function refreshQrModalInfo() {
  try {
    const headers = state.token ? { Authorization: `Bearer ${state.token}` } : {};
    const res = await fetch(resolvePeerPath("/api/pair-info"), { headers });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const info = await res.json();
    document.getElementById("qrCodeImg").src = info.qrDataUrl;
    const lines = [];
    if (info.wanBase) {
      lines.push(`<div><strong>WAN URL:</strong> ${escapeHtml(info.wanBase)}</div>`);
    }
    for (const u of info.lanUrls || []) {
      lines.push(`<div><strong>LAN URL:</strong> ${escapeHtml(u)}</div>`);
    }
    for (const u of info.tailscaleUrls || []) {
      lines.push(`<div><strong>Tailscale:</strong> ${escapeHtml(u)}</div>`);
    }
    document.getElementById("qrUrlsList").innerHTML = lines.join("");

    // Populate Rolling 6-Digit MFA Generator for already-paired device
    const mfaCard = document.getElementById("mfaGeneratorCard");
    if (mfaCard && info.mfa) {
      mfaCard.style.display = "flex";
      const codeStr = String(info.mfa.code || "000000");
      const formattedCode = `${codeStr.slice(0, 3)} ${codeStr.slice(3)}`;
      const codeEl = document.getElementById("mfaLiveCodeText");
      if (codeEl) codeEl.textContent = formattedCode;
      startMfaCountdown(info.mfa.secondsRemaining);

      const authLink = document.getElementById("addToAuthenticatorLink");
      if (authLink && info.mfa.otpauthUri) {
        authLink.href = info.mfa.otpauthUri;
      }
      const totpQrImg = document.getElementById("totpQrImg");
      if (totpQrImg && info.mfa.totpQrDataUrl) {
        totpQrImg.src = info.mfa.totpQrDataUrl;
      }

      const tempWrap = document.getElementById("tempSessionsContainer");
      const tempList = info.mfa.tempSessions || [];
      if (tempWrap) {
        if (tempList.length === 0) {
          tempWrap.style.display = "none";
          tempWrap.innerHTML = "";
        } else {
          tempWrap.style.display = "flex";
          tempWrap.innerHTML =
            `<div style="font-size:11.5px;font-weight:600;color:var(--text-secondary);">Active Temporary Machines (${tempList.length})</div>` +
            tempList
              .map(
                (ts) => `
                <div style="display:flex;justify-content:space-between;align-items:center;font-size:11.5px;background:var(--bg-primary);padding:5px 8px;border-radius:6px;border:1px solid var(--border);">
                  <span><strong>${escapeHtml(ts.label)}</strong> (${escapeHtml(ts.clientIp)}) • expires ${formatTimeAgo(ts.expiresAt)}</span>
                  <button class="btn btn-sm btn-danger revoke-temp-btn" data-temp-id="${escapeHtml(ts.id)}">Revoke</button>
                </div>`
              )
              .join("");

          tempWrap.querySelectorAll(".revoke-temp-btn").forEach((btn) => {
            btn.addEventListener("click", async () => {
              const id = btn.getAttribute("data-temp-id");
              if (!id) return;
              await apiFetch("/api/auth/revoke-temp", { method: "POST", body: { id } });
              await refreshQrModalInfo();
            });
          });
        }
      }
    }

    const wanLabel = document.getElementById("wanStatusLabel");
    const startBtn = document.getElementById("startWanBtn");
    const stopBtn = document.getElementById("stopWanBtn");
    const customWanInput = document.getElementById("customWanUrlInput");
    if (wanLabel && startBtn && stopBtn) {
      const wan = info.wan || {};
      if (customWanInput && wan.customWanUrl) {
        customWanInput.value = wan.customWanUrl;
      }
      if (wan.status === "online" && wan.publicUrl) {
        wanLabel.textContent = `ONLINE: ${wan.publicUrl}`;
        wanLabel.style.color = "var(--success)";
        startBtn.style.display = "none";
        stopBtn.style.display = "inline-flex";
      } else if (wan.status === "starting" || wan.status === "installing") {
        wanLabel.textContent = `${wan.status.toUpperCase()} Cloudflare tunnel...`;
        wanLabel.style.color = "var(--warning)";
        startBtn.disabled = true;
      } else {
        wanLabel.textContent = wan.error ? `Error: ${wan.error}` : "Stopped (LAN only)";
        wanLabel.style.color = wan.error ? "var(--danger)" : "var(--text-secondary)";
        startBtn.disabled = false;
        startBtn.style.display = "inline-flex";
        stopBtn.style.display = "none";
      }
    }

    const apkBtn = document.getElementById("downloadApkBtn");
    if (apkBtn) {
      apkBtn.href = withTokenUrl("/download/RemoteAgent-android.apk");
    }
    const autoPairBtn = document.getElementById("autoPairNativeAppBtn");
    if (autoPairBtn && info.token) {
      const lanParam = encodeURIComponent(info.lanBase || "");
      const wanParam = encodeURIComponent(info.wanBase || "");
      const tokParam = encodeURIComponent(info.token || "");
      autoPairBtn.href = `remoteagent://pair?lan=${lanParam}&wan=${wanParam}&token=${tokParam}`;
      autoPairBtn.style.display = "inline-flex";
    }
    const deskBtn = document.getElementById("downloadDesktopBtn");
    if (deskBtn) {
      deskBtn.href = withTokenUrl("/download/RemoteAgent-Desktop-Setup.exe");
    }
  } catch {
    document.getElementById("qrUrlsList").textContent =
      "Enter the pairing token shown in your Desktop app or terminal.";
  }
}

let authRecoveryTimer = null;

function startAutoAuthRecoveryLoop() {
  if (authRecoveryTimer) return;
  authRecoveryTimer = setInterval(async () => {
    try {
      // Also check if AndroidNative has a saved master token
      if (!state.token && window.AndroidNative && typeof window.AndroidNative.getSavedToken === "function") {
        const nativeTok = (window.AndroidNative.getSavedToken() || "").trim();
        if (nativeTok) {
          state.token = nativeTok;
          localStorage.setItem("ra_token", nativeTok);
        }
      }
      const headers = state.token ? { Authorization: `Bearer ${state.token}` } : {};
      const r = await fetchWithTimeout("/api/health", { headers }, 8000);
      if (!r.ok) return;
      const d = await r.json();
      if (d.authenticated) {
        clearInterval(authRecoveryTimer);
        authRecoveryTimer = null;
        document.getElementById("qrModal")?.classList.remove("open");
        conn.needsFullRefresh = true;
        conn.state = "reconnecting";
        connectWebSocket(true);
      }
    } catch {
      // Keep polling quietly until network or server recovers
    }
  }, 8000);
}

async function openQrModal(isUnauthenticated = false) {
  const modal = document.getElementById("qrModal");
  if (!modal) return;
  const alreadyOpen = modal.classList.contains("open");
  if (!alreadyOpen) {
    modal.classList.add("open");
    pushOverlayHistory("qrModal");
    const inputEl = document.getElementById("manualTokenInput");
    // Only prefill manualTokenInput if already authenticated; never prefill a rejected/expired token!
    if (inputEl && document.activeElement !== inputEl && !inputEl.value && !isUnauthenticated) {
      inputEl.value = state.token || "";
    }
  }
  if (isUnauthenticated) {
    startAutoAuthRecoveryLoop();
  }
  if (state.token || !alreadyOpen) {
    await refreshQrModalInfo();
  }
}

function isComposerSendShortcut(e) {
  return e.key === "Enter" && Boolean(e.ctrlKey || e.metaKey) && !e.isComposing && e.keyCode !== 229;
}

function resizeComposer(input = document.getElementById("promptInput")) {
  if (!input?.style) return;
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 120)}px`;
}

// --- Event Listeners Setup ---
function setupEventListeners() {
  document.getElementById("newSessionBtn").addEventListener("click", openNewSession);
  document.getElementById("closeNewSessionBtn").addEventListener("click", () => closeModalWithHistory("newSessionModal"));
  document.getElementById("newSessionKind").addEventListener("change", renderCreationFields);
  document.getElementById("newProjectSource").addEventListener("change", renderCreationFields);
  document.getElementById("newSessionForm").addEventListener("submit", submitNewSession);
  document.getElementById("newSessionPermissionMode").addEventListener("change", renderNewSessionPermissionHelp);
  document.getElementById("closePermissionModeBtn").addEventListener("click", () => closeModalWithHistory("permissionModeModal"));
  document.getElementById("permissionModeForm").addEventListener("submit", applyPermissionMode);
  document.getElementById("repositoryTrustConsent").addEventListener("change", (event) => {
    if (!permissionModeView || permissionModeView.busy || permissionModeView.trustLoading) return;
    permissionModeView.trustConsent = event.target.checked;
    renderPermissionModeModal();
  });
  document.getElementById("acceptRepositoryTrustBtn").addEventListener("click", acceptRepositoryTrust);
  document.getElementById("refreshRepositoryTrustBtn").addEventListener("click", () => {
    if (permissionModeView && !permissionModeView.busy) void refreshRepositoryTrustView(permissionModeView);
  });
  document.getElementById("permissionModeOptions").addEventListener("change", (event) => {
    if (!permissionModeView || event.target?.name !== "permissionMode") return;
    permissionModeView.selected = event.target.value;
    permissionModeView.status = "";
    permissionModeView.error = false;
    renderPermissionModeModal();
  });
  const toggleMobileDrawer = () => {
    const panel = document.getElementById("sessionsPanel");
    if (!panel) return;
    const opening = !panel.classList.contains("mobile-open");
    panel.classList.toggle("mobile-open");
    if (opening) pushOverlayHistory("sessionsDrawer");
  };

  document.getElementById("mobileMenuBtn")?.addEventListener("click", toggleMobileDrawer);
  document.getElementById("topbarTitleTapArea")?.addEventListener("click", () => {
    if (window.innerWidth <= 820) {
      toggleMobileDrawer();
    }
  });

  document.getElementById("refreshBtn")?.addEventListener("click", async () => {
    const base = window.location.pathname || "/";
    const tok = state.token ? `?token=${encodeURIComponent(state.token)}&_v=${Date.now()}` : `?_v=${Date.now()}`;
    window.location.replace(`${base}${tok}`);
  });

  document.getElementById("sessionSearchInput")?.addEventListener("input", () => {
    renderSessionsList();
  });

  document.getElementById("sessionGroupBySelect")?.addEventListener("change", (e) => {
    state.uiPrefs.groupBy = e.target.value;
    renderSessionsList();
    saveUiPrefsToServer();
  });

  document.getElementById("sessionSortBySelect")?.addEventListener("change", (e) => {
    state.uiPrefs.sortBy = e.target.value;
    renderSessionsList();
    saveUiPrefsToServer();
  });

  document.getElementById("openQrBtn")?.addEventListener("click", openQrModal);
  document.getElementById("closeQrModalBtn")?.addEventListener("click", () => {
    closeModalWithHistory("qrModal");
  });

  document.getElementById("startWanBtn")?.addEventListener("click", async () => {
    const wanLabel = document.getElementById("wanStatusLabel");
    const startBtn = document.getElementById("startWanBtn");
    if (wanLabel) wanLabel.textContent = "Starting Cloudflare HTTPS WAN tunnel...";
    if (startBtn) startBtn.disabled = true;
    try {
      await apiFetch("/api/wan/start", { method: "POST", body: { persistAutoStart: true } });
      await loadHostStatus();
      await refreshQrModalInfo();
    } catch (err) {
      if (wanLabel) wanLabel.textContent = `WAN Error: ${err.message}`;
      if (startBtn) startBtn.disabled = false;
    }
  });

  document.getElementById("stopWanBtn")?.addEventListener("click", async () => {
    try {
      await apiFetch("/api/wan/stop", { method: "POST" });
      await loadHostStatus();
      await refreshQrModalInfo();
    } catch (err) {
      alert(err.message);
    }
  });

  document.getElementById("saveCustomWanUrlBtn")?.addEventListener("click", async () => {
    const val = document.getElementById("customWanUrlInput")?.value?.trim() || "";
    try {
      await apiFetch("/api/wan/custom-url", { method: "POST", body: { url: val || null } });
      await loadHostStatus();
      await refreshQrModalInfo();
    } catch (err) {
      alert(err.message);
    }
  });

  document.getElementById("linkPeerMachineBtn")?.addEventListener("click", async () => {
    const inputEl = document.getElementById("peerPairingUrlInput");
    const pairingUrl = inputEl?.value?.trim() || "";
    if (!pairingUrl) return;
    const btn = document.getElementById("linkPeerMachineBtn");
    if (btn) btn.textContent = "Linking...";
    try {
      const res = await apiFetch("/api/peers", {
        method: "POST",
        body: { pairingUrl },
      });
      localStorage.setItem("ra_saved_hosts", JSON.stringify(res.peers || []));
      if (inputEl) inputEl.value = "";
      if (btn) btn.textContent = "Linked ✓";
      await loadHostStatus();
      setTimeout(() => {
        if (btn) btn.textContent = "Link";
      }, 2000);
    } catch (err) {
      if (btn) btn.textContent = "Link";
      alert(err.message);
    }
  });

  document.getElementById("toggleTotpQrBtn")?.addEventListener("click", () => {
    const wrap = document.getElementById("totpQrWrap");
    if (wrap) {
      wrap.style.display = wrap.style.display === "none" ? "block" : "none";
    }
  });

  document.getElementById("saveTokenBtn")?.addEventListener("click", async () => {
    const val = document.getElementById("manualTokenInput")?.value?.trim() || "";
    if (!val) return;
    const durationHours = Number(document.getElementById("tempLeaseDurationSelect")?.value || 8);
    try {
      const res = await fetch("/api/auth/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: val, durationHours }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Invalid MFA code or pairing token");
      }
      const effectiveToken = data.token || val;
      state.token = effectiveToken;
      localStorage.setItem("ra_token", effectiveToken);
      if (window.AndroidNative && typeof window.AndroidNative.syncEndpoints === "function") {
        const lan = localStorage.getItem("ra_lan_url") || "";
        const wan = localStorage.getItem("ra_wan_url") || "";
        window.AndroidNative.syncEndpoints(lan, wan, effectiveToken);
      }
      document.getElementById("qrModal")?.classList.remove("open");
      await loadHostStatus();
      await loadSessionsList(true);
      connectWebSocket();
    } catch (err) {
      alert(err.message);
    }
  });

  document.getElementById("requestPhoneApprovalBtn")?.addEventListener("click", async () => {
    const statusEl = document.getElementById("phoneApprovalStatusText");
    const btn = document.getElementById("requestPhoneApprovalBtn");
    const durationHours = Number(document.getElementById("tempLeaseDurationSelect")?.value || 8);
    if (btn) btn.disabled = true;
    try {
      const res = await fetch("/api/auth/request-approval", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ durationHours }),
      });
      const data = await res.json();
      if (!res.ok || !data.requestId) {
        throw new Error(data.error || "Failed to request approval");
      }
      if (statusEl) {
        statusEl.style.display = "block";
        statusEl.innerHTML = `Waiting for approval on your paired phone... Match Code: <strong style="color:#fff;background:#1f6feb;padding:1px 7px;border-radius:4px;">${escapeHtml(data.matchCode)}</strong>`;
      }

      const pollTimer = setInterval(async () => {
        try {
          const pollRes = await fetch(`/api/auth/poll-approval?requestId=${encodeURIComponent(data.requestId)}`);
          const pollData = await pollRes.json();
          if (pollData.status === "approved" && pollData.token) {
            clearInterval(pollTimer);
            state.token = pollData.token;
            localStorage.setItem("ra_token", pollData.token);
            if (statusEl) statusEl.style.display = "none";
            if (btn) btn.disabled = false;
            document.getElementById("qrModal")?.classList.remove("open");
            await loadHostStatus();
            await loadSessionsList(true);
            connectWebSocket();
          } else if (pollData.status === "denied" || pollData.status === "expired") {
            clearInterval(pollTimer);
            if (statusEl) statusEl.textContent = `Request ${pollData.status}.`;
            if (btn) btn.disabled = false;
          }
        } catch {
          clearInterval(pollTimer);
          if (btn) btn.disabled = false;
        }
      }, 1200);
    } catch (err) {
      if (btn) btn.disabled = false;
      alert(err.message);
    }
  });

  // Smart sticky auto-scroll listener on #tab-stream
  const streamPane = document.getElementById("tab-stream");
  streamPane?.addEventListener(
    "scroll",
    () => {
      if (Date.now() < programmaticScrollUntil) return;
      state.stickToBottom = isStreamNearBottom(streamPane);
      updateJumpToBottomButton();
    },
    { passive: true }
  );

  const turnsContainerEl = document.getElementById("turnsContainer");
  if (turnsContainerEl && typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => {
      if (state.stickToBottom && streamPane) {
        programmaticScrollUntil = Date.now() + 180;
        streamPane.scrollTop = streamPane.scrollHeight + 10000;
        updateJumpToBottomButton();
      }
    });
    ro.observe(turnsContainerEl);
  }

  // iMessage / SMS-style swipe-left gesture on #tab-stream to peek message timestamps
  let swipeStartX = 0;
  let swipeStartY = 0;
  let swipeLockedHorizontal = false;
  let swipeCancelVertical = false;
  let swipedBubbleCard = null;
  let lastSwipeDx = 0;

  streamPane?.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches.length !== 1) return;
      swipeStartX = e.touches[0].clientX;
      swipeStartY = e.touches[0].clientY;
      swipeLockedHorizontal = false;
      swipeCancelVertical = false;
      lastSwipeDx = 0;
      swipedBubbleCard = e.target.closest?.(".turn-card[data-turn-id]") || null;
    },
    { passive: true }
  );

  streamPane?.addEventListener(
    "touchmove",
    (e) => {
      if (e.touches.length !== 1 || swipeCancelVertical) return;
      const dx = e.touches[0].clientX - swipeStartX;
      const dy = e.touches[0].clientY - swipeStartY;

      if (!swipeLockedHorizontal) {
        if (Math.abs(dy) > 12 && Math.abs(dy) >= Math.abs(dx)) {
          swipeCancelVertical = true;
          return;
        }
        if (dx < -12 && Math.abs(dx) > Math.abs(dy) * 1.35) {
          swipeLockedHorizontal = true;
        }
      }

      if (swipeLockedHorizontal) {
        lastSwipeDx = dx;
        const turnsEl = document.getElementById("turnsContainer");
        if (turnsEl) {
          const damped = Math.max(-76, Math.min(0, dx * 0.58));
          turnsEl.classList.add("swiping-timestamps");
          turnsEl.style.setProperty("--swipe-x", `${Math.round(damped)}px`);
        }
      }
    },
    { passive: true }
  );

  const finishTimestampSwipe = () => {
    const turnsEl = document.getElementById("turnsContainer");
    if (turnsEl && turnsEl.classList.contains("swiping-timestamps")) {
      turnsEl.classList.remove("swiping-timestamps");
      turnsEl.style.removeProperty("--swipe-x");
    }
    if (swipeLockedHorizontal && lastSwipeDx < -38 && swipedBubbleCard) {
      const turnId = swipedBubbleCard.getAttribute("data-turn-id");
      if (turnId) {
        if (state.revealedTimestampTurnIds.has(turnId)) {
          state.revealedTimestampTurnIds.delete(turnId);
          swipedBubbleCard.classList.remove("show-timestamp");
        } else {
          state.revealedTimestampTurnIds.add(turnId);
          swipedBubbleCard.classList.add("show-timestamp");
        }
      }
    }
    swipeLockedHorizontal = false;
    swipeCancelVertical = false;
    swipedBubbleCard = null;
    lastSwipeDx = 0;
  };

  streamPane?.addEventListener("touchend", finishTimestampSwipe, { passive: true });
  streamPane?.addEventListener("touchcancel", finishTimestampSwipe, { passive: true });

  document.getElementById("jumpToBottomBtn")?.addEventListener("click", () => {
    scrollStreamToBottomIfSticky(true);
  });

  document.getElementById("agentJumpSelect")?.addEventListener("change", (event) => {
    const picker = event.currentTarget;
    const option = picker.selectedOptions[0];
    picker.selectedIndex = 0;
    if (option?.dataset.kind) openAgentTarget(option.dataset.kind, option.value);
  });
  document.getElementById("agentHierarchyLinks")?.addEventListener("click", (event) => {
    const data = event.target.closest("button")?.dataset;
    if (data?.jumpSession) openAgentTarget("session", data.jumpSession);
    else if (data?.selectSubagent) openAgentTarget("task", data.selectSubagent);
    else if (data?.selectShell) openAgentTarget("shell", data.selectShell);
    else if (data?.selectMain) openAgentTarget("main");
  });

  // View Tabs switching
  document.querySelectorAll(".view-tab").forEach((tabBtn) => {
    tabBtn.addEventListener("click", () => {
      const tab = tabBtn.getAttribute("data-tab") || "stream";
      state.activeTab = tab;
      document.querySelectorAll(".view-tab").forEach((b) => b.classList.remove("active"));
      tabBtn.classList.add("active");
      document.querySelectorAll(".tab-pane").forEach((p) => p.classList.remove("active"));
      document.getElementById(`tab-${tab}`)?.classList.add("active");
      if (tab === "stream" && state.stickToBottom) {
        scrollStreamToBottomIfSticky(true);
      } else {
        updateJumpToBottomButton();
      }
      if (tab === "reviews" && state.activeSessionId) {
        loadSessionDiff(state.activeSessionId);
      }
    });
  });

  // Artifact category filter chips
  document.querySelectorAll(".filter-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      state.artifactFilter = chip.getAttribute("data-filter") || "all";
      document.querySelectorAll(".filter-chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      renderArtifactsGallery();
    });
  });

  // Mode, Model, Reasoning Effort & Context Tier switchers
  const updateSessionConfig = async (patch) => {
    if (!state.activeSessionId) return;
    const sessionId = state.activeSessionId;
    const peer = state.activePeerId;
    const requestKey = modelControlKey();
    const isCurrentSession = () => modelControlKey() === requestKey;
    const s = state.activeSession;
    if (modelConfigRequests.has(requestKey) || s?.pendingModel?.switching) return;
    rememberModelSelection(s);
    rememberModelSelection(s?.pendingModel);
    // Keep the requested choice separate from the confirmed session, even if a refresh replaces it.
    const previous = s?.pendingModel || s;
    modelConfigRequests.set(requestKey, {
      model: previous?.model, reasoningEffort: previous?.reasoningEffort, contextTier: previous?.contextTier,
      autoTier: previous?.autoTier, ...patch, switching: true,
    });
    renderModelControls();
    try {
      // A slow switch returns a pending selection; Desktop's final answer arrives over the live connection.
      const result = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/config`, {
        method: "POST",
        body: patch,
        timeoutMs: 90_000,
      });
      if (state.activePeerId === peer) {
        const selection = {
          model: result.model || patch.model || previous?.model,
          reasoningEffort: result.reasoningEffort,
          contextTier: result.contextTier || "default",
          autoTier: result.autoTier,
        };
        const adjustments = Array.isArray(result.adjustments) ? result.adjustments : [];
        const pending = result.queued ? { ...selection } : undefined;
        if (pending && result.switching) pending.switching = true;
        if (pending && result.compacting) pending.compacting = true;
        if (pending && result.compactsConversation) pending.compactsConversation = true;
        const sessions = [
          isCurrentSession() ? state.activeSession : null,
          state.sessions.find((session) => session.id === sessionId),
          state.sessionCache.get(sessionId)?.session,
        ];
        for (const session of sessions) {
          if (!session) continue;
          if (!pending) Object.assign(session, selection);
          session.pendingModel = pending;
        }
        if (!isCurrentSession()) return;
        rememberModelSelection(selection);
        if (pending?.switching) {
          showToast(`Waiting for Desktop to confirm ${describeModelSelection(selection)}.`, "info", 8000);
        } else if (pending?.compacting) {
          // The app is already compacting the conversation for this model; it takes over once that's done.
          showToast(
            `Desktop is still compacting the conversation for ${describeModelSelection(selection)}. It takes over once that's done.`,
            "info",
            8000
          );
        } else if (pending?.compactsConversation) {
          // As in the desktop app: the conversation is too large for the model, so the next message
          // compacts it first and the model changes after that.
          showToast(
            adjustments.length ? adjustments.join(" ")
              : `Send /compact (or your next message compacts it first), then ${describeModelSelection(selection)} takes over.`,
            "warn",
            10000
          );
        } else if (pending) {
          // The app applies it when the current turn ends; until then the session keeps its model.
          showToast(
            [`${describeModelSelection(selection)} takes over when the current turn ends.`, ...adjustments].join(" "),
            "ok",
            6000
          );
        } else {
          showToast(
            adjustments.length ? adjustments.join(" ") : `Model: ${describeModelSelection(selection)}`,
            adjustments.length ? "warn" : "ok"
          );
        }
      }
    } catch (err) {
      if (state.activePeerId === peer && err.status) clearFailedModelSwitch(sessionId);
      if (isCurrentSession()) showToast(`Couldn't change the model: ${err.message}`, "error", 7000);
    } finally {
      modelConfigRequests.delete(requestKey);
      if (state.activePeerId === peer) sessionConfigRevision++;
      if (isCurrentSession()) {
        renderSessionHeader();
        scheduleActiveSessionRefresh(300);
        // The server now knows (and caches) whether this session really offers Fusion levels.
        sessionModelCatalog = null;
        void loadSessionModelCatalog(sessionId);
      }
    }
  };

  document.getElementById("sessionModeSelect")?.addEventListener("change", (e) => updateSessionMode(e.target.value));

  for (const id of ["sessionModelSelect", "sessionFusionToggle", "sessionAutoTierSelect", "sessionEffortSelect", "sessionContextTierSelect"]) {
    document.getElementById(id)?.addEventListener("focus", () => {
      void loadModelCatalog(true);
      void loadSessionModelCatalog(state.activeSessionId, true);
    });
  }

  document.getElementById("sessionFusionToggle")?.addEventListener("click", () => {
    const s = state.activeSession?.pendingModel || state.activeSession;
    if (!s || modelConfigRequests.has(modelControlKey())) return;
    if (s.model !== "auto") return updateSessionConfig(fusionSelection());
    const manual = manualFallbackSelection();
    if (manual) return updateSessionConfig(manual);
    // Nothing chosen before, here or in the desktop. Never pick a paid model on the user's behalf.
    document.getElementById("sessionModelSelect")?.focus();
    showToast("Choose a model to turn off Copilot Fusion.");
  });

  document.getElementById("sessionModelSelect")?.addEventListener("change", (e) => {
    return updateSessionConfig(e.target.value === "auto" && offersCopilotFusion() ? fusionSelection() : { model: e.target.value });
  });

  document.getElementById("sessionAutoTierSelect")?.addEventListener("change", (e) => {
    return updateSessionConfig({ model: "auto", autoTier: e.target.value });
  });

  document.getElementById("sessionEffortSelect")?.addEventListener("change", (e) => {
    updateSessionConfig({ reasoningEffort: e.target.value });
  });

  document.getElementById("sessionContextTierSelect")?.addEventListener("change", (e) => {
    updateSessionConfig({ contextTier: e.target.value });
  });

  document.getElementById("sessionModelRatesBtn")?.addEventListener("click", openModelRates);
  document.getElementById("closeModelRatesBtn")?.addEventListener("click", () => closeModalWithHistory("modelRatesModal"));
  document.getElementById("modelRatesUnitCredits")?.addEventListener("click", () => setModelRatesUnit("credits"));
  document.getElementById("modelRatesUnitUsd")?.addEventListener("click", () => setModelRatesUnit("usd"));

  document.getElementById("abortSessionBtn")?.addEventListener("click", async () => {
    const sessionId = state.activeSessionId;
    const key = modelControlKey();
    if (!sessionId || !state.activeSession?.isRunning || stoppingSessions.has(key)) return;
    stoppingSessions.add(key);
    renderStopControl();
    try {
      const result = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/abort`, {
        method: "POST", timeoutMs: 25_000,
      });
      if (!result.ok) throw new Error("Desktop didn't accept the stop request.");
      if (key === modelControlKey()) showToast("Current turn stopped.", "ok");
    } catch (err) {
      if (key === modelControlKey()) showToast(`Couldn't confirm Stop: ${err.message}`, "error", 8000);
    } finally {
      stoppingSessions.delete(key);
      if (key === modelControlKey()) {
        renderStopControl();
        scheduleActiveSessionRefresh(100);
      }
    }
  });

  // File / Camera attachment input
  document.getElementById("fileUploadInput")?.addEventListener("change", async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    for (const file of files) {
      try {
        state.stagedAttachments.push(await prepareAttachment(file));
        renderStagedAttachments();
      } catch (err) {
        alert(`Couldn't attach ${file.name}: ${err.message || err}`);
      }
    }
  });

  // Send Prompt to Desktop Session
  const sendPrompt = async () => {
    const input = document.getElementById("promptInput");
    const rawPrompt = (input?.value || "").trim();
    if ((!rawPrompt && state.stagedAttachments.length === 0) || !state.activeSessionId) return;
    if (sessionModeRequests.has(modelControlKey())) {
      showToast("Wait for the desktop to confirm the mode before sending.", "warn");
      return;
    }
    if (modelConfigRequests.has(modelControlKey()) || state.activeSession?.pendingModel?.switching) {
      showToast("Wait for Desktop to confirm the model change before sending.", "warn");
      return;
    }
    document.getElementById("slashCommandMenu")?.setAttribute("hidden", "");

    // "/name args" runs the session's command of that name, as in the desktop composer. Anything else
    // starting with "/" (a path, or a command this session doesn't offer) is sent as a message.
    const slash = state.stagedAttachments.length === 0 ? parseSlashCommand(rawPrompt) : null;
    if (slash) {
      const sessionId = state.activeSessionId;
      const key = modelControlKey();
      const list = await loadSessionCommands(sessionId);
      if (modelControlKey() !== key || input.value.trim() !== rawPrompt || state.stagedAttachments.length) return;
      if (list.error) {
        renderSlashMenu();
        showToast(`/${slash.name} didn't run: ${list.error}`, "error", 8000);
        return;
      }
      if (list.commands.some((c) => c.name === slash.name)) {
        input.value = "";
        resizeComposer(input);
        try {
          await runSessionCommand(sessionId, slash.name, slash.args);
        } catch (err) {
          if (modelControlKey() === key && !input.value.trim()) {
            input.value = rawPrompt;
            resizeComposer(input);
          }
          showToast(`/${slash.name} didn't run: ${err.message}`, "error", 8000);
        }
        return;
      }
    }

    const prompt = rawPrompt || "Attached file";

    const deliveryMode = document.getElementById("deliveryModeSelect")?.value || "immediate";
    const attachments = [...state.stagedAttachments];
    const sessionId = state.activeSessionId;

    input.value = "";
    resizeComposer(input);
    state.stagedAttachments = [];
    renderStagedAttachments();

    // Optimistically display the queued steering message immediately in the chat stream!
    const optimisticItem = {
      id: `local-${Date.now()}`,
      prompt,
      deliveryMode,
      attachments,
      createdAt: new Date().toISOString(),
    };
    state.pendingSteering.push(optimisticItem);
    renderTurns(true);

    try {
      const result = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/message`, {
        method: "POST",
        body: { prompt, deliveryMode, attachments },
        timeoutMs: attachments.length > 0 ? 180_000 : 45_000,
      });
      if (result && result.compacting) {
        const item = state.pendingSteering.find((x) => x.id === optimisticItem.id);
        if (item) item.waitsForCompaction = true;
        compactingSessions.add(JSON.stringify([state.activePeerId || "", sessionId]));
        renderModelCatalogStatus();
        renderTurns(false);
        showToast("Compacting the conversation for the new model first. This can take several minutes; your message runs once it's done.", "info", 10000);
      } else if (result && result.confirmed === false) {
        const item = state.pendingSteering.find((x) => x.id === optimisticItem.id);
        if (item) {
          item.unconfirmed = true;
          renderTurns(false);
        }
      }
      scheduleActiveSessionRefresh(300);
    } catch (err) {
      state.pendingSteering = state.pendingSteering.filter((x) => x.id !== optimisticItem.id);
      // Put the message back so it can be resent instead of retyped.
      if (state.activeSessionId === sessionId) {
        if (input && !input.value.trim()) {
          input.value = rawPrompt;
          resizeComposer(input);
        }
        if (state.stagedAttachments.length === 0) {
          state.stagedAttachments = attachments;
          renderStagedAttachments();
        }
      }
      renderTurns(false);
      alert(`Message not sent: ${err.message}`);
    }
  };

  document.getElementById("sendPromptBtn")?.addEventListener("click", sendPrompt);
  const promptInput = document.getElementById("promptInput");
  promptInput?.addEventListener("keydown", (e) => {
    const menu = document.getElementById("slashCommandMenu");
    const items = menu && !menu.hidden ? [...menu.querySelectorAll(".slash-item")] : [];
    if (items.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      slashMenuIndex = (slashMenuIndex + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
      renderSlashMenu();
      return;
    }
    if (items.length && e.key === "Tab") {
      e.preventDefault();
      chooseSlashCommand(items[slashMenuIndex]?.getAttribute("data-command") || "");
      return;
    }
    if (menu && !menu.hidden && e.key === "Escape") {
      e.preventDefault();
      menu.hidden = true;
      return;
    }
    if (isComposerSendShortcut(e)) {
      e.preventDefault();
      sendPrompt();
    }
  });
  promptInput?.addEventListener("input", () => {
    resizeComposer(promptInput);
    slashMenuIndex = 0;
    renderSlashMenu();
  });
  promptInput?.addEventListener("focus", () => renderSlashMenu());
  promptInput?.addEventListener("blur", () => {
    // Let a tap on the menu land first.
    setTimeout(() => renderSlashMenu(), 150);
  });
  const slashMenu = document.getElementById("slashCommandMenu");
  // pointerdown keeps the keyboard up: the composer doesn't lose focus when a command is tapped.
  slashMenu?.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button")) e.preventDefault();
  });
  slashMenu?.addEventListener("click", (e) => {
    if (e.target.closest("[data-retry-commands]")) {
      void loadSessionCommands(state.activeSessionId, true);
      renderSlashMenu();
      return;
    }
    const item = e.target.closest(".slash-item");
    if (item) chooseSlashCommand(item.getAttribute("data-command") || "");
  });
  document.getElementById("closeCommandOutputBtn")?.addEventListener("click", () => closeModalWithHistory("commandOutputModal"));
  const compactNowBtn = document.getElementById("compactNowBtn");
  compactNowBtn?.addEventListener("click", async () => {
    const sessionId = state.activeSessionId;
    if (!sessionId || compactNowBtn.disabled) return;
    compactNowBtn.disabled = true;
    try {
      await runSessionCommand(sessionId, "compact");
    } catch (err) {
      showToast(`Couldn't compact the conversation: ${err.message}`, "error", 8000);
    } finally {
      compactNowBtn.disabled = false;
      renderModelCatalogStatus();
    }
  });

  // Image Lightbox & Annotation Modal actions
  document.getElementById("closeImageModalBtn")?.addEventListener("click", () => {
    closeModalWithHistory("imageModal");
  });
  document.getElementById("toggleDrawModeBtn")?.addEventListener("click", () => {
    state.imageMode = state.imageMode === "draw" ? "view" : "draw";
    updateImageModeUi();
  });
  document.getElementById("zoomFitBtn")?.addEventListener("click", () => {
    state.imgZoom = 1.0;
    state.imgPanX = 0;
    state.imgPanY = 0;
    fitImageCanvasToViewport();
    applyImageTransform();
  });
  document.getElementById("zoomFillWidthBtn")?.addEventListener("click", () => {
    fitImageCanvasToViewport();
    setZoomAroundFocalPoint(state.imgFillWidthZoom || 1.5, 0, 0, false);
  });
  document.getElementById("zoom2xBtn")?.addEventListener("click", () => {
    setZoomAroundFocalPoint(2.0, 0, 0, false);
  });
  document.getElementById("resetImageZoomBtn")?.addEventListener("click", () => {
    state.imgZoom = 1.0;
    state.imgPanX = 0;
    state.imgPanY = 0;
    fitImageCanvasToViewport();
    applyImageTransform();
  });
  document.getElementById("undoMarkupBtn")?.addEventListener("click", () => {
    if (state.strokes.length > 0) {
      state.strokes.pop();
      updateImageModeUi();
      redrawAnnotationCanvas();
    }
  });
  document.getElementById("clearMarkupBtn")?.addEventListener("click", () => {
    state.strokes = [];
    state.currentStroke = null;
    updateImageModeUi();
    redrawAnnotationCanvas();
  });

  const getAnnotatedDataUrl = () => {
    const canvas = document.getElementById("annotationCanvas");
    return canvas ? canvas.toDataURL("image/png") : "";
  };

  document.getElementById("queueImageReviewBtn")?.addEventListener("click", async () => {
    if (!state.activeSessionId || !state.currentImageArtifact) return;
    const comment =
      document.getElementById("imageCommentInput")?.value?.trim() ||
      `Review markup on ${state.currentImageArtifact.name}`;
    const annotatedImageBase64 = state.strokes.length > 0 ? getAnnotatedDataUrl() : undefined;
    await apiFetch(`/api/sessions/${encodeURIComponent(state.activeSessionId)}/reviews`, {
      method: "POST",
      body: {
        targetType: "artifact",
        targetPath: state.currentImageArtifact.name,
        comment,
        annotatedImageBase64,
      },
      timeoutMs: 120_000,
    });
    document.getElementById("imageModal")?.classList.remove("open");
    await loadSessionDetail(state.activeSessionId, false);
  });

  document.getElementById("sendImageNowBtn")?.addEventListener("click", async () => {
    if (!state.activeSessionId || !state.currentImageArtifact) return;
    const comment =
      document.getElementById("imageCommentInput")?.value?.trim() ||
      `Please inspect this annotated view of ${state.currentImageArtifact.name}`;
    const dataUrl = getAnnotatedDataUrl();
    await apiFetch(`/api/sessions/${encodeURIComponent(state.activeSessionId)}/message`, {
      method: "POST",
      body: {
        prompt: comment,
        deliveryMode: "immediate",
        attachments: [
          {
            name: `annotated-${state.currentImageArtifact.name.replace(/\.[^.]+$/, "")}.png`,
            dataBase64: dataUrl,
          },
        ],
      },
      timeoutMs: 120_000,
    });
    document.getElementById("imageModal")?.classList.remove("open");
    scheduleActiveSessionRefresh(250);
  });

  // STL Viewer Modal actions
  document.getElementById("closeStlModalBtn")?.addEventListener("click", () => {
    closeModalWithHistory("stlModal");
  });
  document.getElementById("stlResetCamBtn")?.addEventListener("click", () => {
    state.stlRotationX = -0.65;
    state.stlRotationZ = 0.6;
    state.stlZoom = 1.0;
    state.stlPanX = 0;
    state.stlPanY = 0;
    renderStlCanvas();
  });
  document.getElementById("stlWireframeBtn")?.addEventListener("click", () => {
    state.stlWireframe = !state.stlWireframe;
    renderStlCanvas();
  });
  document.getElementById("stlSnapshotAnnotateBtn")?.addEventListener("click", () => {
    const stlCanvas = document.getElementById("stlCanvas");
    const art = state.currentStlArtifact;
    if (!stlCanvas || !art || !state.stlMesh) return;
    renderStlCanvas();
    const snapUrl = stlCanvas.toDataURL("image/png");
    document.getElementById("stlModal")?.classList.remove("open");
    releaseViewer("stlModal");
    openImageAnnotationModal(
      {
        ...art,
        name: `${art.name}-3d-view.png`,
      },
      snapUrl
    );
  });

  // Doc Viewer Modal actions
  document.getElementById("closeDocModalBtn")?.addEventListener("click", () => {
    closeModalWithHistory("docModal");
  });
  document.getElementById("closeMediaModalBtn")?.addEventListener("click", () => closeModalWithHistory("mediaModal"));
  document.getElementById("commentOnDocBtn")?.addEventListener("click", async () => {
    if (!state.activeSessionId || !state.currentDocArtifact) return;
    const note = window.prompt(`Add review comment on ${state.currentDocArtifact.name}:`);
    if (!note || !note.trim()) return;
    await apiFetch(`/api/sessions/${encodeURIComponent(state.activeSessionId)}/reviews`, {
      method: "POST",
      body: {
        targetType: "artifact",
        targetPath: state.currentDocArtifact.relativePath || state.currentDocArtifact.name,
        comment: note.trim(),
      },
    });
    document.getElementById("docModal")?.classList.remove("open");
    await loadSessionDetail(state.activeSessionId, false);
  });

  // Review Queue actions
  document.getElementById("addGeneralReviewBtn")?.addEventListener("click", async () => {
    if (!state.activeSessionId) return;
    const note = window.prompt("Add a review note to the feedback batch:");
    if (!note || !note.trim()) return;
    await apiFetch(`/api/sessions/${encodeURIComponent(state.activeSessionId)}/reviews`, {
      method: "POST",
      body: { targetType: "general", comment: note.trim() },
    });
    await loadSessionDetail(state.activeSessionId, false);
  });

  document.getElementById("dispatchReviewsBtn")?.addEventListener("click", async () => {
    if (!state.activeSessionId) return;
    try {
      await apiFetch(
        `/api/sessions/${encodeURIComponent(state.activeSessionId)}/reviews/dispatch`,
        {
          method: "POST",
          body: { deliveryMode: "immediate" },
          timeoutMs: 45_000,
        }
      );
      await loadSessionDetail(state.activeSessionId, false);
      // Switch to stream tab to watch the agent respond
      document.querySelector('.view-tab[data-tab="stream"]')?.click();
    } catch (err) {
      alert(err.message);
    }
  });

  document.getElementById("refreshDiffBtn")?.addEventListener("click", () => {
    if (state.activeSessionId) loadSessionDiff(state.activeSessionId);
  });
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error || new Error("Could not read file"));
    reader.readAsDataURL(file);
  });
}

// Phone photos are often 5–15 MB; downscale them before upload so sends finish quickly over cellular WAN.
async function prepareAttachment(file) {
  const isRasterImage = /^image\/(jpeg|png|webp)$/i.test(file.type || "");
  if (isRasterImage && file.size > 1.5 * 1024 * 1024 && typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      const maxDim = 2560;
      const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      if (typeof bitmap.close === "function") bitmap.close();
      return {
        name: `${file.name.replace(/\.[^.]+$/, "") || "photo"}.jpg`,
        dataBase64: canvas.toDataURL("image/jpeg", 0.86),
      };
    } catch {
      // Fall back to the original file if this browser cannot decode it
    }
  }
  return { name: file.name, dataBase64: await readFileAsDataUrl(file) };
}

function renderStagedAttachments() {
  const wrap = document.getElementById("stagedAttachments");
  if (!wrap) return;
  if (state.stagedAttachments.length === 0) {
    wrap.style.display = "none";
    wrap.innerHTML = "";
    return;
  }
  wrap.style.display = "flex";
  wrap.innerHTML = state.stagedAttachments
    .map(
      (a, idx) => `
      <span class="staged-item">
        📎 ${escapeHtml(a.name)}
        <button class="btn btn-sm" data-remove-idx="${idx}" style="padding: 0 4px;">✕</button>
      </span>
    `
    )
    .join("");

  wrap.querySelectorAll("[data-remove-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.getAttribute("data-remove-idx"));
      state.stagedAttachments.splice(idx, 1);
      renderStagedAttachments();
    });
  });
}

// --- Bootstrap ---
async function init() {
  await initTokenFromUrl();
  const protoBadge = document.getElementById("protoBadge");
  if (protoBadge && window.location.protocol === "https:") {
    protoBadge.style.display = "inline-block";
  }
  const nativeHubBtn = document.getElementById("nativeHubBtn");
  const openNativeEndpointHubBtn = document.getElementById("openNativeEndpointHubBtn");
  if (window.AndroidNative && typeof window.AndroidNative.openConnectionSettings === "function") {
    if (nativeHubBtn) {
      nativeHubBtn.style.display = "inline-flex";
      nativeHubBtn.addEventListener("click", () => {
        openQrModal();
      });
    }
    if (openNativeEndpointHubBtn) {
      openNativeEndpointHubBtn.style.display = "inline-flex";
      openNativeEndpointHubBtn.addEventListener("click", () => {
        window.AndroidNative.openConnectionSettings();
      });
    }
  }
  setupEventListeners();
  syncArrangeSelects();
  setupAnnotationCanvasEvents();
  setupImageLongPress();
  setupStlCanvasEvents();

  // Frame-1 0ms Hydration from localStorage cache before network completes!
  try {
    const persistedSessions = JSON.parse(localStorage.getItem("ra_persisted_sessions_v1") || "null");
    if (Array.isArray(persistedSessions) && persistedSessions.length > 0) {
      state.sessions = persistedSessions;
      renderSessionsList();
    }
    const persistedDetail = JSON.parse(localStorage.getItem("ra_persisted_active_detail_v1") || "null");
    if (persistedDetail && persistedDetail.session?.id) {
      state.activeSessionId = persistedDetail.session.id;
      state.sessionCache.set(persistedDetail.session.id, persistedDetail);
      applySessionPayload(persistedDetail, true);
    }
  } catch {}

  // Check authentication status first before starting WebSocket or background polling
  // so unauthenticated new PCs open the MFA / Phone Approval modal once without resetting the input!
  try {
    const headers = state.token ? { Authorization: `Bearer ${state.token}` } : {};
    const healthRes = await fetchWithTimeout("/api/health", { headers }, 8000);
    if (healthRes.ok) {
      const health = await healthRes.json();
      conn.serverStartedAt = health.serverStartedAt || null;
      if (!health.authenticated) {
        setConnectionState("auth");
        await openQrModal(true);
        return;
      }
    }
  } catch {
    // Desktop unreachable right now: keep cached UI visible and let the reconnect loop recover.
    conn.needsFullRefresh = true;
    setConnectionState("offline");
    connectWebSocket();
    return;
  }

  connectWebSocket();
  await Promise.all([loadHostStatus(), loadSessionsList(true)]);
  if (state.activeSessionId) {
    loadSessionDetail(state.activeSessionId, true);
  }
}

init();
