import type { PendingPermissionRequest } from "./types.js";

export const PERMISSION_EVENT_TYPES = new Set(["permission.requested", "permission.completed"]);
/**
 * A prompt lives only as long as the runtime that raised it, so the session's start or shutdown ends every
 * one. Not session.resume: a resumed runtime can raise its first prompt just before it logs the resume.
 */
export const RUNTIME_LIFECYCLE_EVENT_TYPES = new Set(["session.start", "session.shutdown"]);

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

const text = (value: unknown): string | undefined => typeof value === "string" && value ? value : undefined;

export function canApproveWritesForSession(request: PendingPermissionRequest): boolean {
  const prompt = request.prompt ?? request.request;
  return request.kind === "write" && request.request.kind === "write" &&
    prompt.kind === "write" && prompt.canOfferSessionApproval === true;
}

export function withPermissionOptions(request: PendingPermissionRequest): PendingPermissionRequest {
  return { ...request, canApproveWritesForSession: canApproveWritesForSession(request) };
}

/** Only native lifecycle events establish/dismiss prompts; prose, idle and new user turns do not. */
export function applyPermissionEvent(
  pending: Map<string, PendingPermissionRequest>,
  event: Record<string, unknown>
): void {
  if (RUNTIME_LIFECYCLE_EVENT_TYPES.has(String(event.type)) && !event.agentId) {
    pending.clear();
    return;
  }
  const data = record(event.data);
  const requestId = text(data?.requestId);
  if (!data || !requestId) return;
  if (event.type === "permission.completed" || (event.type === "permission.requested" && data.resolvedByHook === true)) {
    pending.delete(requestId);
    return;
  }
  if (event.type !== "permission.requested") return;
  const request = record(data.permissionRequest);
  const kind = text(request?.kind);
  if (!request || !kind) return;
  pending.set(requestId, {
    requestId,
    kind,
    toolName: text(request.toolName) || text(request.shellType) || kind,
    toolCallId: text(request.toolCallId),
    ownerSessionId: text(data.ownerSessionId),
    ownerAgentId: text(data.ownerAgentId),
    agentId: text(event.agentId),
    request,
    prompt: record(data.promptRequest),
    timestamp: text(event.timestamp) || "",
  });
}
