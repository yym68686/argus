"use client";

import React from "react";
import { Cable, MessageSquare, RefreshCw, SquarePen } from "lucide-react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { copyText } from "@/components/argus-ui/clipboard";
import { toast } from "@/components/argus-ui/notifications";

import { useConfirmDialog } from "@/components/confirm-dialog";
import { useAuth } from "@/components/admin-gate";
import { ConsoleFrame } from "@/components/console-shell";
import { cn } from "@/lib/utils";
import { Button, Input, Select } from "@/components/argus-ui/controls";
import { Disclosure } from "@/components/argus-ui/disclosure";
import { ArgusMark } from "@/components/argus-ui/brand";
import { GatewayField } from "@/components/argus-ui/gateway-field";
import { GridPattern } from "@/components/magicui/grid-pattern";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useT, translateNow } from "@/lib/i18n";
import { Status, stateInfo } from "@/components/argus-ui/status";
import { Fact, ContentSection, Skeleton } from "@/components/console-primitives";
import { ChatComposer, WorkbenchHistory, type SessionRow, type ThreadRow } from "./workbench-view";
import { gatewayFetchJson, buildGatewayHeaders, httpBaseFromWsUrl, stripSessionFromWsUrl, useGatewayWsUrlState, withGatewayAdminToken } from "@/lib/gateway";

const ARGUS_WEB_VERSION = process.env.NEXT_PUBLIC_ARGUS_VERSION || "0.0.0";
const USER_NO_TEXT_TOKEN = "NO_TEXT";

type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

interface RpcRequest {
  id?: number;
  method: string;
  params?: JsonValue;
}

interface RpcResponse {
  id: number;
  result?: JsonValue;
  error?: { code?: number; message?: string };
}

interface RpcNotification {
  method: string;
  params?: JsonValue;
}

type AnyWireMessage = Partial<RpcRequest & RpcResponse & RpcNotification>;

type ApprovalPolicy = "never" | "on-request" | "on-failure" | "untrusted";

type ToolMessageStatus = "inProgress" | "completed" | "failed" | "declined" | "unknown";

type ToolMessageMeta =
  | {
      kind: "commandExecution";
      status: ToolMessageStatus;
      command: string;
      cwd?: string;
      exitCode?: number | null;
      durationMs?: number | null;
    }
  | {
      kind: "fileChange";
      status: ToolMessageStatus;
      files: { path: string; kind: string }[];
      diffs: string;
    }
  | {
      kind: "mcpToolCall";
      status: ToolMessageStatus;
      server: string;
      tool: string;
    }
  | {
      kind: "webSearch";
      status: ToolMessageStatus;
      query: string;
    }
  | {
      kind: "imageView";
      status: ToolMessageStatus;
      path: string;
    };

type ChatMessage =
  | { id: string; role: "user"; text: string; turnId?: string }
  | { id: string; role: "assistant"; text: string; turnId?: string }
  | { id: string; role: "reasoning"; text: string; turnId?: string }
  | { id: string; role: "tool"; text: string; meta: ToolMessageMeta; turnId?: string };

interface ThreadChatState {
  messages: ChatMessage[];
  // Upstream turn id (may be reused across reconnects); used only for matching incoming notifications.
  upstreamTurnId: string | null;
  // UI turn id (must be unique within a thread); used for grouping and React keys.
  turnId: string | null;
  turnInProgress: boolean;
  hydrated: boolean;
  reasoningSummary: string;
  reasoningSummaryIndex: number | null;
}

function emptyThreadChatState(): ThreadChatState {
  return {
    messages: [],
    upstreamTurnId: null,
    turnId: null,
    turnInProgress: false,
    hydrated: false,
    reasoningSummary: "",
    reasoningSummaryIndex: null
  };
}

function promptToThreadPreview(text: string): string {
  const firstLine = text.trim().split(/\r?\n/, 1)[0] ?? "";
  const normalized = firstLine.replace(/\s+/g, " ").trim();
  if (normalized.length <= 160) return normalized;
  return `${normalized.slice(0, 157)}…`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function getString(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function getTrimmedString(v: unknown): string | null {
  const s = getString(v);
  if (!s) return null;
  const t = s.trim();
  return t.length ? t : null;
}

function getIdString(v: unknown): string | null {
  const s = getTrimmedString(v);
  if (s) return s;
  const n = getNumber(v);
  if (n === null) return null;
  return String(n);
}

function getNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function turnIdFromParams(params: Record<string, unknown>): string | null {
  const direct = getIdString(params["turnId"]);
  if (direct) return direct;
  const turn = params["turn"];
  if (isRecord(turn)) {
    const nested = getIdString(turn["id"]);
    if (nested) return nested;
  }
  return null;
}

function toolStatusFromString(v: unknown): ToolMessageStatus {
  const raw = getString(v);
  if (!raw) return "unknown";
  const normalized = raw.replace(/_/g, "");
  if (normalized === "inProgress" || normalized === "inprogress") return "inProgress";
  if (normalized === "completed") return "completed";
  if (normalized === "failed") return "failed";
  if (normalized === "declined") return "declined";
  return "unknown";
}

function patchKindLabel(v: unknown): string {
  if (isRecord(v)) {
    const t = getString(v["type"]);
    if (t) return t;
  }
  const s = getString(v);
  return s ?? "update";
}

type MarkdownToolSegment =
  | { kind: "markdown"; text: string }
  | { kind: "tool"; toolId: string };

function toolMarker(toolId: string): string {
  return `<!--tool:${toolId}-->`;
}

function appendToolMarkerMarkdown(markdown: string, toolId: string): string {
  const marker = toolMarker(toolId);
  if (markdown.includes(marker)) return markdown;
  const sep = markdown.trim().length ? "\n\n" : "";
  return `${markdown}${sep}${marker}\n\n`;
}

function parseMarkdownToolSegments(markdown: string): MarkdownToolSegment[] {
  const segments: MarkdownToolSegment[] = [];
  const re = /<!--tool:([^\s]+?)-->/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown)) !== null) {
    const before = markdown.slice(last, m.index);
    if (before.trim()) segments.push({ kind: "markdown", text: before.trim() });
    segments.push({ kind: "tool", toolId: m[1] });
    last = m.index + m[0].length;
  }
  const after = markdown.slice(last);
  if (after.trim()) segments.push({ kind: "markdown", text: after.trim() });
  return segments;
}

function interleaveMarkdownWithToolMarkers(parts: string[], toolIds: string[]): string {
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]?.trim();
    if (part) out.push(part);
    const toolId = toolIds[i];
    if (isNonEmptyString(toolId)) out.push(toolMarker(toolId));
  }
  for (let i = parts.length; i < toolIds.length; i++) {
    const toolId = toolIds[i];
    if (isNonEmptyString(toolId)) out.push(toolMarker(toolId));
  }
  return out.join("\n\n").trim();
}

function safeJsonParse(text: string): AnyWireMessage | null {
  try {
    return JSON.parse(text) as AnyWireMessage;
  } catch {
    return null;
  }
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return "";
  }
}

function withSessionInWsUrl(url: string, sessionId: string): string {
  try {
    const u = new URL(url);
    u.searchParams.set("session", sessionId);
    return u.toString();
  } catch {
    return url;
  }
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function nowId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

function uiItemId(opts: { turnId: string | null | undefined; itemType: string | null | undefined; itemId: string }): string {
  const turn = isNonEmptyString(opts.turnId) ? opts.turnId.trim() : "noTurn";
  const t = isNonEmptyString(opts.itemType) ? opts.itemType.trim() : "item";
  const id = opts.itemId.trim();
  return `${turn}::${t}::${id}`;
}

function nextUiTurnId(messages: ChatMessage[], upstreamTurnId: string): string {
  const base = upstreamTurnId.trim();
  if (!base) return nowId("turn");

  let maxSuffix = 0;
  for (const m of messages) {
    if (!isNonEmptyString(m.turnId)) continue;
    const t = m.turnId.trim();
    if (t === base) {
      maxSuffix = Math.max(maxSuffix, 1);
      continue;
    }
    if (!t.startsWith(`${base}#`)) continue;
    const raw = t.slice(base.length + 1);
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 2) maxSuffix = Math.max(maxSuffix, Math.trunc(n));
  }

  if (maxSuffix === 0) return base;
  return `${base}#${maxSuffix + 1}`;
}

function ensureActiveTurnMapping(
  current: ThreadChatState,
  incomingUpstreamTurnId: string | null
): { upstreamTurnId: string | null; uiTurnId: string | null } {
  const incoming = isNonEmptyString(incomingUpstreamTurnId) ? incomingUpstreamTurnId : null;
  if (!current.turnInProgress) {
    return { upstreamTurnId: current.upstreamTurnId, uiTurnId: current.turnId };
  }
  if (isNonEmptyString(current.turnId) && isNonEmptyString(current.upstreamTurnId)) {
    return { upstreamTurnId: current.upstreamTurnId, uiTurnId: current.turnId };
  }
  if (!incoming) {
    return { upstreamTurnId: current.upstreamTurnId, uiTurnId: current.turnId };
  }
  return { upstreamTurnId: incoming, uiTurnId: nextUiTurnId(current.messages, incoming) };
}

function resolveUiTurnIdForEvent(current: ThreadChatState, incomingUpstreamTurnId: string | null): string | undefined {
  const incoming = isNonEmptyString(incomingUpstreamTurnId) ? incomingUpstreamTurnId : null;
  if (current.turnInProgress) {
    const mapped = ensureActiveTurnMapping(current, incoming);
    if (isNonEmptyString(mapped.uiTurnId) && isNonEmptyString(mapped.upstreamTurnId)) {
      if (!incoming || incoming === mapped.upstreamTurnId) return mapped.uiTurnId;
    }
  }
  return incoming ?? undefined;
}

function toolMessageFromThreadItem(rawItem: Record<string, unknown>, idOverride?: string | null): ChatMessage | null {
  const type = getString(rawItem["type"]);
  const id = isNonEmptyString(idOverride) ? idOverride : getIdString(rawItem["id"]) ?? nowId("itm");

  if (type === "commandExecution") {
    const command = getString(rawItem["command"]) ?? "";
    const cwd = getString(rawItem["cwd"]) ?? undefined;
    let status = toolStatusFromString(rawItem["status"]);
    const aggregatedOutput = getString(rawItem["aggregatedOutput"]) ?? "";
    const exitCode = getNumber(rawItem["exitCode"]);
    const durationMs = getNumber(rawItem["durationMs"]);

    if (status === "completed" && exitCode !== null && exitCode !== 0) {
      status = "failed";
    }

    return {
      id,
      role: "tool",
      text: aggregatedOutput,
      meta: { kind: "commandExecution", status, command, cwd, exitCode, durationMs }
    };
  }

  if (type === "fileChange") {
    const status = toolStatusFromString(rawItem["status"]);
    const changesRaw = rawItem["changes"];
    const files: { path: string; kind: string }[] = [];
    const diffParts: string[] = [];

    if (Array.isArray(changesRaw)) {
      for (const rawChange of changesRaw) {
        if (!isRecord(rawChange)) continue;
        const path = getString(rawChange["path"]);
        const kind = patchKindLabel(rawChange["kind"]);
        const diff = getString(rawChange["diff"]) ?? "";
        if (path) files.push({ path, kind });
        if (diff.trim()) {
          diffParts.push(`${kind.toUpperCase()}: ${path ?? ""}\n${diff}`.trim());
        }
      }
    }

    return {
      id,
      role: "tool",
      text: "",
      meta: { kind: "fileChange", status, files, diffs: diffParts.join("\n\n") }
    };
  }

  if (type === "mcpToolCall") {
    const status = toolStatusFromString(rawItem["status"]);
    const server = getString(rawItem["server"]) ?? "";
    const tool = getString(rawItem["tool"]) ?? "";

    let text = "";
    const error = isRecord(rawItem["error"]) ? getString(rawItem["error"]["message"]) : null;
    if (error) {
      text = error;
    } else if (rawItem["result"] !== undefined && rawItem["result"] !== null) {
      const result = rawItem["result"];
      if (isRecord(result)) {
        const structured = result["structuredContent"];
        if (structured !== undefined && structured !== null) {
          text = safeJsonStringify(structured);
        } else {
          const content = result["content"];
          if (Array.isArray(content)) {
            const parts: string[] = [];
            for (const block of content) {
              if (!isRecord(block)) continue;
              if (getString(block["type"]) === "text") {
                const t = getString(block["text"]);
                if (t) parts.push(t);
              }
            }
            text = parts.join("\n").trim() || safeJsonStringify(result);
          } else {
            text = safeJsonStringify(result);
          }
        }
      } else {
        text = safeJsonStringify(result);
      }
    } else if (rawItem["arguments"] !== undefined && rawItem["arguments"] !== null) {
      text = safeJsonStringify(rawItem["arguments"]);
    }

    return {
      id,
      role: "tool",
      text,
      meta: { kind: "mcpToolCall", status, server, tool }
    };
  }

  if (type === "webSearch") {
    const query = getString(rawItem["query"]) ?? "";
    return { id, role: "tool", text: "", meta: { kind: "webSearch", status: "completed", query } };
  }

  if (type === "imageView") {
    const path = getString(rawItem["path"]) ?? "";
    return { id, role: "tool", text: "", meta: { kind: "imageView", status: "completed", path } };
  }

  return null;
}

function isArchivedThreadPath(p: string | null | undefined): boolean {
  if (!p) return false;
  return p.includes("/archived_sessions/") || p.includes("\\archived_sessions\\") || p.endsWith("/archived_sessions");
}

function userInputsToText(inputs: unknown): string {
  if (!Array.isArray(inputs)) return "";
  const parts: string[] = [];
  for (const raw of inputs) {
    if (!isRecord(raw)) continue;
    const t = getString(raw["type"]);
    if (t === "text") {
      const text = getString(raw["text"]);
      if (text) parts.push(text);
      continue;
    }
    if (t === "image") {
      const url = getString(raw["url"]);
      parts.push(url ? `[image] ${url}` : "[image]");
      continue;
    }
    if (t === "localImage") {
      const path = getString(raw["path"]);
      parts.push(path ? `[local image] ${path}` : "[local image]");
      continue;
    }
  }
  return parts.join("\n").trim();
}

function extractTaggedBlock(text: string, tag: string): string | null {
  if (!text.trim()) return null;
  const re = new RegExp(
    `(?:^|\\r?\\n)\\[${tag}\\]\\r?\\n([\\s\\S]*?)\\r?\\n\\[\\/${tag}\\](?:\\r?\\n|$)`
  );
  const m = re.exec(text);
  return m ? m[1] : null;
}

function turnKindFromText(text: string): string | null {
  const block = extractTaggedBlock(text, "TURN");
  if (!block) return null;
  const m = /^TURN_KIND:\s*([A-Za-z0-9_.-]+)\s*$/m.exec(block);
  return m ? m[1] : null;
}

function userMessageToUiText(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return "";

  // Heuristic: Gateway-assembled prompts start with "# Project Context" and end with an "Instructions:" block.
  // For the chat UI we want the user's actual message, not the full injected context/instructions.
  if (!trimmed.startsWith("# Project Context")) return trimmed;

  const turnKind = turnKindFromText(trimmed);
  const isHeartbeat = trimmed.includes(
    "HEARTBEAT: You are running a background heartbeat. Read and follow HEARTBEAT.md in # Project Context."
  ) || turnKind === "heartbeat";

  let main = trimmed;
  const instructionsIdx = main.lastIndexOf("\n\nInstructions:");
  if (instructionsIdx !== -1) {
    main = main.slice(0, instructionsIdx).trimEnd();
  }

  if (isHeartbeat) {
    // For heartbeat turns, keep any batched systemEvent text visible in the UI so it's obvious what triggered it.
    // But strip the heartbeat-only contract block to avoid clutter.
    const contractIdx = main.lastIndexOf("\n\nHeartbeat response contract:");
    if (contractIdx !== -1) {
      main = main.slice(0, contractIdx).trimEnd();
    }
  } else {
    const systemEventsIdx = Math.max(
      main.lastIndexOf("\n\nSystem events (batched):"),
      main.lastIndexOf("\n\nSystem events (batched, highest priority):")
    );
    if (systemEventsIdx !== -1) {
      main = main.slice(0, systemEventsIdx).trimEnd();
    }
  }

  const userText = extractTaggedBlock(main, "USER_TEXT");
  if (!isHeartbeat && userText !== null) {
    return userText.trim();
  }

  const lines = main.split(/\r?\n/);
  let lastClose = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^\[\/[A-Za-z0-9_.-]+\]$/.test(lines[i].trim())) lastClose = i;
  }
  if (lastClose === -1) return trimmed;

  const extracted = lines.slice(lastClose + 1).join("\n").trim();
  if (!isHeartbeat) return extracted || trimmed;

  const prefix = turnKind ? `TURN_KIND: ${turnKind}\n\n` : "";

  // Heartbeat turns may have no system events; show that explicitly to help debugging.
  const hasSystemEvents =
    extracted.includes("\n\nSystem events (batched):") ||
    extracted.includes("\n\nSystem events (batched, highest priority):");
  if (!hasSystemEvents) {
    return prefix + (extracted ? extracted + "\n\n" : "") + "System events (batched):\n(none)";
  }
  return prefix + (extracted || trimmed);
}

function stripAckTokenMarkup(rawText: string): string {
  return rawText
    .trim()
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/^[*`~_]+/, "")
    .replace(/[*`~_]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isUserNoTextToken(rawText: string): boolean {
  return stripAckTokenMarkup(rawText) === USER_NO_TEXT_TOKEN;
}

function turnsToChatMessages(turns: unknown): ChatMessage[] {
  if (!Array.isArray(turns)) return [];
  const messages: ChatMessage[] = [];
  const seenTurns: Record<string, number> = {};

  for (const rawTurn of turns) {
    if (!isRecord(rawTurn)) continue;
    const upstreamId = getIdString(rawTurn["id"]) ?? null;
    let turnId: string | undefined;
    if (isNonEmptyString(upstreamId)) {
      const next = (seenTurns[upstreamId] ?? 0) + 1;
      seenTurns[upstreamId] = next;
      turnId = next === 1 ? upstreamId : `${upstreamId}#${next}`;
    } else {
      turnId = nowId("turn");
    }
    const items = rawTurn["items"];
    if (!Array.isArray(items)) continue;

    let pendingReasoningId: string | null = null;
    let pendingReasoningParts: string[] | null = null;
    const pendingToolIds: string[] = [];

    function flushReasoning(): void {
      if (!pendingReasoningParts || !pendingReasoningParts.length) {
        pendingReasoningId = null;
        pendingReasoningParts = null;
        pendingToolIds.length = 0;
        return;
      }

      const interleaved = interleaveMarkdownWithToolMarkers(pendingReasoningParts, pendingToolIds);
      if (interleaved.trim()) {
        messages.push({
          id: pendingReasoningId ?? nowId("rsn"),
          role: "reasoning",
          text: interleaved,
          turnId
        });
      }

      pendingReasoningId = null;
      pendingReasoningParts = null;
      pendingToolIds.length = 0;
    }

    for (const rawItem of items) {
      if (!isRecord(rawItem)) continue;
      const type = getTrimmedString(rawItem["type"]);
      const rawId = getIdString(rawItem["id"]) ?? nowId("itm");
      const id = uiItemId({ turnId, itemType: type, itemId: rawId });
      if (type === "userMessage") {
        flushReasoning();
        const text = userMessageToUiText(userInputsToText(rawItem["content"]));
        if (!text) continue;
        messages.push({ id, role: "user", text, turnId });
        continue;
      }
      if (type === "agentMessage") {
        flushReasoning();
        const text = getString(rawItem["text"]) ?? "";
        if (!text.trim()) continue;
        if (isUserNoTextToken(text)) continue;
        messages.push({ id, role: "assistant", text, turnId });
        continue;
      }
      if (type === "reasoning") {
        flushReasoning();
        const rawSummary = rawItem["summary"];
        if (!Array.isArray(rawSummary)) continue;
        const parts = rawSummary.map((v) => getString(v)).filter((v): v is string => isNonEmptyString(v));
        if (!parts.length) continue;
        pendingReasoningId = id;
        pendingReasoningParts = parts;
        continue;
      }

      const toolMsg = toolMessageFromThreadItem(rawItem, rawId);
      if (toolMsg && toolMsg.role === "tool") {
        messages.push({ ...toolMsg, id, turnId });
        if (pendingReasoningParts) {
          pendingToolIds.push(id);
        }
      }
    }

    flushReasoning();
  }

  return messages;
}

export default function Page() {
  const t = useT();
  type ActivePane = "chat" | "connection";
  const { user, loading: authLoading } = useAuth();
  const { confirm, confirmDialog } = useConfirmDialog();

  const [wsUrl] = useGatewayWsUrlState();
  const [cwd, setCwd] = React.useState<string>("/workspace");
  const [approvalPolicy, setApprovalPolicy] = React.useState<ApprovalPolicy>("never");

  const [activePane, setActivePane] = React.useState<ActivePane>("chat");

  const [activeSessionId, setActiveSessionId] = React.useState<string | null>(null);
  const [currentThreadBySession, setCurrentThreadBySession] = React.useState<
    Record<string, string | null>
  >({});

  const activeThreadId = activeSessionId ? currentThreadBySession[activeSessionId] ?? null : null;
  const [openingThread, setOpeningThread] = React.useState(false);
  const [sending, setSending] = React.useState(false);
  const selection = React.useRef(0);
  const sendingRef = React.useRef(false);
  const starting = React.useRef(false);

  const [connBySession, setConnBySession] = React.useState<
    Record<string, { ok: boolean; text: string }>
  >({});

  const [chatByThreadKey, setChatByThreadKey] = React.useState<Record<string, ThreadChatState>>({});
  const [prompt, setPrompt] = React.useState<string>("");

  const [sessions, setSessions] = React.useState<SessionRow[] | null>(null);
  const [sessionsBusy, setSessionsBusy] = React.useState<boolean>(false);
  const [sessionsError, setSessionsError] = React.useState<string | null>(null);
  const [historyQuery, setHistoryQuery] = React.useState<string>("");
  const [queryExpanded, setQueryExpanded] = React.useState<Record<string, boolean>>({});
  const [expandedSessions, setExpandedSessions] = React.useState<Record<string, boolean>>({});

  const [threadsBySession, setThreadsBySession] = React.useState<Record<string, ThreadRow[] | null>>(
    {}
  );
  const [threadsBusyBySession, setThreadsBusyBySession] = React.useState<Record<string, boolean>>({});
  const [threadsErrorBySession, setThreadsErrorBySession] = React.useState<
    Record<string, string | null>
  >({});

  interface SessionRuntime {
    ws: WebSocket | null;
    keyRef: { current: string };
    nextId: number;
    pending: Map<number, { resolve: (v: JsonValue) => void; reject: (e: Error) => void }>;
    initialized: boolean;
    initializing?: Promise<void>;
    gatewayEnqueueSupported: boolean | null;
    ready: boolean;
  }

  const runtimesRef = React.useRef<Map<string, SessionRuntime>>(new Map());
  const connectPromisesRef = React.useRef<Map<string, Promise<string>>>(new Map());
  const autoExpandedRef = React.useRef<boolean>(false);
  const autoConnectAttemptedRef = React.useRef<boolean>(false);
  const [cancelBusyByThreadKey, setCancelBusyByThreadKey] = React.useState<Record<string, boolean>>({});

  const mounted = React.useRef(true);
  const chatScrollRef = React.useRef<HTMLDivElement | null>(null);
  const followupQueuesRef = React.useRef<Map<string, string[]>>(new Map());
  const followupStartInFlightRef = React.useRef<Set<string>>(new Set());

  const activeThreadKey =
    activeSessionId && activeThreadId ? `${activeSessionId}:${activeThreadId}` : null;
  const activeChat = activeThreadKey ? chatByThreadKey[activeThreadKey] : null;
  const activeConnStatus = activeSessionId ? connBySession[activeSessionId] : undefined;

  const toolsByTurnId = React.useMemo(() => {
    const map: Record<string, Array<Extract<ChatMessage, { role: "tool" }>>> = {};
    for (const msg of activeChat?.messages ?? []) {
      if (msg.role !== "tool") continue;
      if (!isNonEmptyString(msg.turnId)) continue;
      if (!map[msg.turnId]) map[msg.turnId] = [];
      map[msg.turnId].push(msg);
    }
    return map;
  }, [activeChat?.messages]);

  const reasoningTurnIds = React.useMemo(() => {
    const ids = new Set<string>();
    for (const msg of activeChat?.messages ?? []) {
      if (msg.role !== "reasoning") continue;
      if (!isNonEmptyString(msg.turnId)) continue;
      ids.add(msg.turnId);
    }
    return ids;
  }, [activeChat?.messages]);

  const activeTurnTools = React.useMemo(() => {
    if (!activeChat?.turnInProgress) return [];
    if (!isNonEmptyString(activeChat.turnId)) return [];
    return toolsByTurnId[activeChat.turnId] ?? [];
  }, [activeChat?.turnInProgress, activeChat?.turnId, toolsByTurnId]);

  const displayMessages = React.useMemo(() => {
    const msgs = activeChat?.messages ?? [];
    return msgs.filter((msg) => {
      if (msg.role === "assistant" && msg.text.trim().length === 0) return false;
      if (msg.role === "tool") {
        if (activeChat?.turnInProgress && isNonEmptyString(activeChat.turnId) && msg.turnId === activeChat.turnId) {
          return false;
        }
        if (isNonEmptyString(msg.turnId) && reasoningTurnIds.has(msg.turnId)) return false;
      }
      return true;
    });
  }, [activeChat?.messages, activeChat?.turnInProgress, activeChat?.turnId, reasoningTurnIds]);
  const showChatEmptyState = displayMessages.length === 0 && !activeChat?.turnInProgress;

  const turnProgressInsertIndex = React.useMemo(() => {
    if (!activeChat?.turnInProgress) return null;
    const msgs = displayMessages;

    const activeTurnId = isNonEmptyString(activeChat.turnId) ? activeChat.turnId : null;

    if (activeTurnId) {
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (m.role === "user" && m.turnId === activeTurnId) return i + 1;
      }
      const assistantIdx = msgs.findIndex((m) => m.role === "assistant" && m.turnId === activeTurnId);
      if (assistantIdx !== -1) return assistantIdx;
    }

    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i]?.role === "user") return i + 1;
    }

    const firstAssistantIdx = msgs.findIndex((m) => m.role === "assistant");
    if (firstAssistantIdx !== -1) return firstAssistantIdx;
    return msgs.length;
  }, [activeChat?.turnInProgress, activeChat?.turnId, displayMessages]);


  const followOutput = React.useRef(true);
  React.useEffect(() => {
    followOutput.current = true;
  }, [activeThreadKey]);

  React.useEffect(() => {
    const panel = chatScrollRef.current;
    if (panel && followOutput.current && activePane === "chat") panel.scrollTop = panel.scrollHeight;
  }, [activePane, activeThreadKey, activeChat?.messages, activeChat?.reasoningSummary]);

  React.useEffect(() => {
    mounted.current = true;
    const runtimes = runtimesRef.current;
    return () => {
      mounted.current = false;
      selection.current += 1;
      for (const runtime of runtimes.values()) {
        runtime.ws?.close(1000, "Left Workbench");
      }
    };
  }, []);

  async function loadInitialSession() {
    try {
      const list = await refreshSessions({ silent: true, throwOnError: true });
      if (!mounted.current) return;
      const existing = list.find((s) => isNonEmptyString(s.sessionId))?.sessionId ?? null;
      if (existing) {
        // Expanding this session loads history and owns the initial connection.
        // A separate connection here could retry a fast failure before rendering it.
        setActiveSessionId(existing);
        return;
      }

      await startForUi();
    } catch (e) {
      const msg = (e as Error)?.message || String(e);
      if (!mounted.current) return;
      setSessionsError(msg);
      toast.error(msg);
    }
  }

  // This bootstrap effect is intentionally one-shot per page load; the ref prevents reconnect churn.
  React.useEffect(() => {
    if (authLoading || !user) return;
    if (autoConnectAttemptedRef.current) return;
    const base = stripSessionFromWsUrl(wsUrl);
    if (!base.trim()) return;
    autoConnectAttemptedRef.current = true;

    void Promise.resolve().then(() => { if (mounted.current) return loadInitialSession(); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoading, user, wsUrl]);

  React.useEffect(() => {
    if (!activeSessionId || autoExpandedRef.current) return;
    setExpandedSessions((prev) => ({ ...prev, [activeSessionId]: true }));
    autoExpandedRef.current = true;
  }, [activeSessionId]);


  // Refresh expanded thread groups when their backing data is still unloaded.
  React.useEffect(() => {
    const expandedIds = Object.entries(expandedSessions).filter(([, v]) => !!v).map(([k]) => k);
    if (expandedIds.length === 0) return;
    for (const sessionId of expandedIds) {
      const busy = !!threadsBusyBySession[sessionId];
      if (busy || threadsErrorBySession[sessionId]) continue;
      const loaded = threadsBySession[sessionId];
      if (loaded) continue;
      void refreshThreadsForSession(sessionId, { silent: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expandedSessions, threadsBusyBySession, threadsBySession, threadsErrorBySession]);

  function setConnStatus(sessionId: string, status: { ok: boolean; text: string }): void {
    setConnBySession((prev) => ({ ...prev, [sessionId]: status }));
  }

  function getOrCreateRuntime(sessionId: string): SessionRuntime {
    const existing = runtimesRef.current.get(sessionId);
    if (existing) return existing;

    const rt: SessionRuntime = {
      ws: null,
      keyRef: { current: sessionId },
      nextId: 1,
      pending: new Map(),
      initialized: false,
      gatewayEnqueueSupported: null,
      ready: false,
    };
    runtimesRef.current.set(sessionId, rt);
    return rt;
  }

  function closeSessionSocket(sessionId: string, reason?: string): void {
    const rt = runtimesRef.current.get(sessionId);
    const ws = rt?.ws;
    if (!ws) return;
    try {
      ws.close(1000, reason ?? "disconnect");
    } catch {
      // ignore
    }
  }

  function threadKey(sessionId: string, threadId: string): string {
    return `${sessionId}:${threadId}`;
  }

  function sendWire(sessionId: string, obj: unknown): void {
    const rt = runtimesRef.current.get(sessionId);
    const ws = rt?.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error("WebSocket is not connected");
    }
    ws.send(JSON.stringify(obj));
  }

  function rpc(sessionId: string, method: string, params?: JsonValue): Promise<JsonValue> {
    const rt = runtimesRef.current.get(sessionId);
    if (!rt) throw new Error("Not connected");
    const id = rt.nextId++;
    const req: RpcRequest = { method, id };
    if (params !== undefined) req.params = params;

    sendWire(sessionId, req);

    return new Promise<JsonValue>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        const pending = rt.pending.get(id);
        if (!pending) return;
        rt.pending.delete(id);
        reject(new Error(translateNow("Timeout waiting for response to {0} ({1})", method, id)));
      }, 120000);
      rt.pending.set(id, {
        resolve: (value) => { window.clearTimeout(timer); resolve(value); },
        reject: (error) => { window.clearTimeout(timer); reject(error); },
      });
    });
  }

  function isArgusEnqueueUnsupportedError(err: unknown): boolean {
    const msg = (err as Error)?.message || String(err);
    return (
      msg.includes("unknown variant `argus/input/enqueue`") ||
      msg.includes("Method not found: argus/input/enqueue") ||
      msg.includes("Automation is not available")
    );
  }

  async function startTurnDirect(sessionId: string, threadId: string, text: string): Promise<string | null> {
    const result = await rpc(sessionId, "turn/start", {
      threadId,
      input: [{ type: "text", text }],
      cwd,
      approvalPolicy,
      sandboxPolicy: { type: "dangerFullAccess" }
    });
    const tid = (result as { turn?: { id?: string } })?.turn?.id;
    return isNonEmptyString(tid) ? tid : null;
  }

  async function sendOrQueueUserInput(
    sessionId: string,
    threadId: string,
    text: string,
    opts: { wasBusy: boolean }
  ): Promise<string | null> {
    const rt = runtimesRef.current.get(sessionId);
    if (!rt) throw new Error("Not connected");

    if (rt.gatewayEnqueueSupported !== false) {
      try {
        const result = await rpc(sessionId, "argus/input/enqueue", { threadId, text });
        rt.gatewayEnqueueSupported = true;
        const turnId = (result as { turnId?: string | null })?.turnId;
        return isNonEmptyString(turnId) ? turnId : null;
      } catch (e) {
        if (!isArgusEnqueueUnsupportedError(e)) throw e;
        rt.gatewayEnqueueSupported = false;
      }
    }

    if (opts.wasBusy) {
      const key = threadKey(sessionId, threadId);
      const q = followupQueuesRef.current.get(key) ?? [];
      q.push(text);
      followupQueuesRef.current.set(key, q);
      return null;
    }

    return await startTurnDirect(sessionId, threadId, text);
  }

  async function maybeStartQueuedFollowupTurn(sessionId: string, threadId: string): Promise<void> {
    const rt = runtimesRef.current.get(sessionId);
    if (!rt || rt.gatewayEnqueueSupported !== false) return;

    const key = threadKey(sessionId, threadId);
    if (followupStartInFlightRef.current.has(key)) return;

    const queued = followupQueuesRef.current.get(key);
    if (!queued || queued.length === 0) return;

    const merged = queued.join("\n\n").trim();
    followupQueuesRef.current.delete(key);
    if (!merged) return;

    followupStartInFlightRef.current.add(key);

    setChatByThreadKey((prev) => {
      const current = prev[key] ?? emptyThreadChatState();
      return {
        ...prev,
        [key]: {
          ...current,
          turnInProgress: true,
          upstreamTurnId: null,
          turnId: null,
          reasoningSummary: "",
          reasoningSummaryIndex: null,
          hydrated: true
        }
      };
    });

    try {
      const turnId = await startTurnDirect(sessionId, threadId, merged);
      if (isNonEmptyString(turnId)) {
        setChatByThreadKey((prev) => {
          const current = prev[key] ?? { ...emptyThreadChatState(), turnInProgress: true };
          const uiTurnId = nextUiTurnId(current.messages, turnId);
          return {
            ...prev,
            [key]: { ...current, upstreamTurnId: turnId, turnId: uiTurnId }
          };
        });
      }
    } catch (e) {
      setChatByThreadKey((prev) => {
        const current = prev[key] ?? emptyThreadChatState();
        return { ...prev, [key]: { ...current, turnInProgress: false, upstreamTurnId: null, turnId: null } };
      });
      toast.error((e as Error)?.message || String(e));
    } finally {
      followupStartInFlightRef.current.delete(key);
    }
  }

  async function cancelActiveTurn(sessionId: string, threadId: string): Promise<void> {
    const key = threadKey(sessionId, threadId);
    if (cancelBusyByThreadKey[key]) return;

    setCancelBusyByThreadKey((prev) => ({ ...prev, [key]: true }));
    try {
      const result = await rpc(sessionId, "argus/turn/cancel", { threadId });
      const payload = isRecord(result) ? result : {};
      const cancelRequested = payload["cancelRequested"] === true;
      const alreadyRequested = payload["alreadyRequested"] === true;
      const reason = getTrimmedString(payload["reason"]);
      const activeKind = getTrimmedString(payload["activeKind"]);

      if (cancelRequested) {
        toast.success(alreadyRequested ? "Stop already requested" : "Stopping current turn…");
        return;
      }
      if (reason === "TURN_NOT_READY") {
        toast.error("Current turn is still starting; try again in a moment");
        return;
      }
      if (reason === "NON_USER_TURN") {
        toast.error(
          activeKind === "heartbeat"
            ? "Heartbeat turns can't be stopped from chat"
            : "Current run isn't a user turn"
        );
        return;
      }
      toast.error("No active user turn to stop");
    } catch (e) {
      toast.error((e as Error)?.message || String(e));
    } finally {
      setCancelBusyByThreadKey((prev) => ({ ...prev, [key]: false }));
    }
  }

  async function initializeSession(sessionId: string): Promise<void> {
    const rt = runtimesRef.current.get(sessionId);
    if (!rt) throw new Error("Not connected");
    if (rt.initialized) return;
    if (rt.initializing) return rt.initializing;
    const ws = rt.ws;
    const pending = rpc(sessionId, "initialize", {
      clientInfo: { name: "argus_web", title: "Argus Web", version: ARGUS_WEB_VERSION }
    }).then(() => {
      if (!mounted.current || ws !== rt.ws) throw new Error("Connection changed during initialization");
      sendWire(sessionId, { method: "initialized" });
      rt.initialized = true;
    });
    rt.initializing = pending;
    try {
      await pending;
    } finally {
      if (rt.initializing === pending) rt.initializing = undefined;
    }
  }

  function handleServerRequest(sessionId: string, msg: AnyWireMessage): void {
    if (typeof msg.id !== "number" || !isNonEmptyString(msg.method)) return;
    const id = msg.id;
    const method = msg.method;

    if (method === "item/commandExecution/requestApproval") {
      sendWire(sessionId, { id, result: { decision: "decline" } });
      return;
    }
    if (method === "item/fileChange/requestApproval") {
      sendWire(sessionId, { id, result: { decision: "decline" } });
      return;
    }

    sendWire(sessionId, {
      id,
      error: { code: -32601, message: `Unsupported server request: ${method}` }
    });
  }

	  function setThreadTurnStarted(sessionId: string, incomingThreadId: string, incomingTurnId: string | null): void {
	    const key = threadKey(sessionId, incomingThreadId);
	    setChatByThreadKey((prev) => {
	      const current = prev[key] ?? emptyThreadChatState();
	      const incoming = isNonEmptyString(incomingTurnId) ? incomingTurnId : null;
	      const currentUpstream = isNonEmptyString(current.upstreamTurnId) ? current.upstreamTurnId : null;

	      const isSameTurn = !!(
	        current.turnInProgress &&
	        incoming &&
	        currentUpstream &&
	        incoming === currentUpstream &&
	        isNonEmptyString(current.turnId)
	      );

	      if (isSameTurn) {
	        return {
	          ...prev,
	          [key]: { ...current, turnInProgress: true }
	        };
	      }

	      const nextUiId = incoming ? nextUiTurnId(current.messages, incoming) : nowId("turn");
	      const shouldResetSummary = !current.turnInProgress || !isSameTurn;

	      return {
	        ...prev,
	        [key]: {
	          ...current,
	          turnInProgress: true,
	          upstreamTurnId: incoming,
	          turnId: nextUiId,
	          reasoningSummary: shouldResetSummary ? "" : current.reasoningSummary,
	          reasoningSummaryIndex: shouldResetSummary ? null : current.reasoningSummaryIndex
	        }
	      };
	    });
  }

  function appendAssistantDelta(sessionId: string, incomingThreadId: string, incomingTurnId: string | null, delta: string): void {
    if (isUserNoTextToken(delta)) return;
    const key = threadKey(sessionId, incomingThreadId);
    setChatByThreadKey((prev) => {
      const current = prev[key] ?? emptyThreadChatState();
      const mapping = ensureActiveTurnMapping(current, incomingTurnId);
      const activeUpstream = isNonEmptyString(mapping.upstreamTurnId) ? mapping.upstreamTurnId : null;
      if (current.turnInProgress && activeUpstream && incomingTurnId && incomingTurnId !== activeUpstream) return prev;

      const nextTurnId = mapping.uiTurnId ?? current.turnId;
      const nextUpstreamTurnId = mapping.upstreamTurnId ?? current.upstreamTurnId;

      const msgs = current.messages;
      const last = msgs[msgs.length - 1];
      const expectedTurnId =
        resolveUiTurnIdForEvent(
          { ...current, turnId: nextTurnId ?? null, upstreamTurnId: nextUpstreamTurnId ?? null },
          incomingTurnId
        ) ?? undefined;
      const newAssistant: ChatMessage = { id: nowId("a"), role: "assistant", text: delta, turnId: expectedTurnId };
      const nextMessages =
        last &&
        last.role === "assistant" &&
        (!expectedTurnId || !last.turnId || last.turnId === expectedTurnId)
          ? [...msgs.slice(0, -1), { ...last, text: last.text + delta, turnId: expectedTurnId ?? last.turnId }]
          : [...msgs, newAssistant];

      return {
        ...prev,
        [key]: {
          ...current,
          messages: nextMessages,
          turnId: nextTurnId ?? null,
          upstreamTurnId: nextUpstreamTurnId ?? null,
          hydrated: true
        }
      };
    });
  }

  function appendReasoningSummaryDelta(
    sessionId: string,
    incomingThreadId: string,
    incomingTurnId: string | null,
    delta: string,
    summaryIndex: number | null
  ): void {
    const key = threadKey(sessionId, incomingThreadId);
    setChatByThreadKey((prev) => {
      const current = prev[key] ?? emptyThreadChatState();
      const mapping = ensureActiveTurnMapping(current, incomingTurnId);
      const activeUpstream = isNonEmptyString(mapping.upstreamTurnId) ? mapping.upstreamTurnId : null;
      if (current.turnInProgress && activeUpstream && incomingTurnId && incomingTurnId !== activeUpstream) return prev;

      const nextTurnId = mapping.uiTurnId ?? current.turnId;
      const nextUpstreamTurnId = mapping.upstreamTurnId ?? current.upstreamTurnId;
      const nextIndex = summaryIndex ?? current.reasoningSummaryIndex;
      const needsBreak =
        current.reasoningSummary &&
        summaryIndex !== null &&
        current.reasoningSummaryIndex !== null &&
        summaryIndex !== current.reasoningSummaryIndex;

      const nextText = `${current.reasoningSummary}${needsBreak ? "\n\n" : ""}${delta}`;

      return {
        ...prev,
        [key]: {
          ...current,
          turnId: nextTurnId ?? null,
          upstreamTurnId: nextUpstreamTurnId ?? null,
          reasoningSummary: nextText,
          reasoningSummaryIndex: nextIndex,
          hydrated: true
        }
      };
    });
  }

  function setAssistantFullText(sessionId: string, incomingThreadId: string, incomingTurnId: string | null, fullText: string): void {
    const key = threadKey(sessionId, incomingThreadId);
    setChatByThreadKey((prev) => {
      const current = prev[key] ?? emptyThreadChatState();
      const mapping = ensureActiveTurnMapping(current, incomingTurnId);
      const activeUpstream = isNonEmptyString(mapping.upstreamTurnId) ? mapping.upstreamTurnId : null;
      if (current.turnInProgress && activeUpstream && incomingTurnId && incomingTurnId !== activeUpstream) return prev;

      const nextTurnId = mapping.uiTurnId ?? current.turnId;
      const nextUpstreamTurnId = mapping.upstreamTurnId ?? current.upstreamTurnId;

      const msgs = current.messages;
      const expectedTurnId =
        resolveUiTurnIdForEvent(
          { ...current, turnId: nextTurnId ?? null, upstreamTurnId: nextUpstreamTurnId ?? null },
          incomingTurnId
        ) ?? undefined;
      const idx = (() => {
        if (expectedTurnId) {
          for (let i = msgs.length - 1; i >= 0; i--) {
            const m = msgs[i];
            if (m.role === "assistant" && m.turnId === expectedTurnId) return i;
          }
          for (let i = msgs.length - 1; i >= 0; i--) {
            const m = msgs[i];
            if (m.role === "assistant" && !m.turnId) return i;
          }
          return -1;
        }

        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i];
          if (m.role === "assistant") return i;
        }
        return -1;
      })();

      let nextMessages = msgs;
      if (isUserNoTextToken(fullText)) {
        nextMessages =
          idx >= 0 && msgs[idx]?.role === "assistant"
            ? [...msgs.slice(0, idx), ...msgs.slice(idx + 1)]
            : msgs;
        return {
          ...prev,
          [key]: {
            ...current,
            messages: nextMessages,
            turnId: nextTurnId ?? null,
            upstreamTurnId: nextUpstreamTurnId ?? null,
            hydrated: true
          }
        };
      }

      if (idx >= 0 && msgs[idx]?.role === "assistant") {
        const existing = msgs[idx] as Extract<ChatMessage, { role: "assistant" }>;
        nextMessages = [
          ...msgs.slice(0, idx),
          { ...existing, text: fullText, turnId: expectedTurnId ?? existing.turnId },
          ...msgs.slice(idx + 1)
        ];
      } else {
        const newAssistant: ChatMessage = { id: nowId("a"), role: "assistant", text: fullText, turnId: expectedTurnId };
        nextMessages = [...msgs, newAssistant];
      }

      return {
        ...prev,
        [key]: {
          ...current,
          messages: nextMessages,
          turnId: nextTurnId ?? null,
          upstreamTurnId: nextUpstreamTurnId ?? null,
          hydrated: true
        }
      };
    });
  }

	  function setThreadTurnCompleted(sessionId: string, incomingThreadId: string, incomingTurnId: string | null): void {
	    const key = threadKey(sessionId, incomingThreadId);
	    setChatByThreadKey((prev) => {
	      const current = prev[key] ?? emptyThreadChatState();
	      if (!current.turnInProgress) return prev;
	      const mapping = ensureActiveTurnMapping(current, incomingTurnId);
	      const nextUpstreamTurnId = mapping.upstreamTurnId ?? current.upstreamTurnId;
	      if (isNonEmptyString(nextUpstreamTurnId) && incomingTurnId && incomingTurnId !== nextUpstreamTurnId) return prev;

	      const completedTurnId = mapping.uiTurnId ?? current.turnId ?? null;
	      const hasSummary = current.reasoningSummary.trim().length > 0;
	      const hasTools =
	        isNonEmptyString(completedTurnId) &&
	        current.messages.some((m) => m.role === "tool" && m.turnId === completedTurnId);
		      const alreadyHasReasoning =
		        isNonEmptyString(completedTurnId) &&
		        current.messages.some((m) => m.role === "reasoning" && m.turnId === completedTurnId);

		      let nextMessages = current.messages;
		      if (!alreadyHasReasoning && isNonEmptyString(completedTurnId) && (hasSummary || hasTools)) {
		        const reasoningMsg: ChatMessage = {
		          id: nowId("rsn"),
		          role: "reasoning",
		          text: current.reasoningSummary,
		          turnId: completedTurnId
		        };
		        let insertAt = current.messages.findIndex(
		          (m) => m.role === "assistant" && m.turnId === completedTurnId
		        );
		        if (insertAt === -1) {
		          for (let i = current.messages.length - 1; i >= 0; i--) {
		            const m = current.messages[i];
		            if (m.role === "assistant") {
		              insertAt = i;
		              break;
		            }
		          }
		        }
		        nextMessages =
		          insertAt === -1
		            ? [...current.messages, reasoningMsg]
		            : [...current.messages.slice(0, insertAt), reasoningMsg, ...current.messages.slice(insertAt)];
		      }

	      return {
	        ...prev,
	        [key]: {
	          ...current,
	          messages: nextMessages,
	          turnInProgress: false,
	          turnId: null,
            upstreamTurnId: null,
	          reasoningSummary: "",
	          reasoningSummaryIndex: null
	        }
	      };
	    });
	  }

  function mergeToolMeta(prevMeta: ToolMessageMeta, nextMeta: ToolMessageMeta): ToolMessageMeta {
    if (prevMeta.kind !== nextMeta.kind) return nextMeta;

    if (prevMeta.kind === "commandExecution" && nextMeta.kind === "commandExecution") {
      return {
        kind: "commandExecution",
        status: nextMeta.status !== "unknown" ? nextMeta.status : prevMeta.status,
        command: nextMeta.command.trim() ? nextMeta.command : prevMeta.command,
        cwd: nextMeta.cwd ?? prevMeta.cwd,
        exitCode: nextMeta.exitCode ?? prevMeta.exitCode,
        durationMs: nextMeta.durationMs ?? prevMeta.durationMs
      };
    }
    if (prevMeta.kind === "fileChange" && nextMeta.kind === "fileChange") {
      return {
        kind: "fileChange",
        status: nextMeta.status !== "unknown" ? nextMeta.status : prevMeta.status,
        files: nextMeta.files.length > 0 ? nextMeta.files : prevMeta.files,
        diffs: nextMeta.diffs.trim() ? nextMeta.diffs : prevMeta.diffs
      };
    }
    if (prevMeta.kind === "mcpToolCall" && nextMeta.kind === "mcpToolCall") {
      return {
        kind: "mcpToolCall",
        status: nextMeta.status !== "unknown" ? nextMeta.status : prevMeta.status,
        server: nextMeta.server.trim() ? nextMeta.server : prevMeta.server,
        tool: nextMeta.tool.trim() ? nextMeta.tool : prevMeta.tool
      };
    }
    if (prevMeta.kind === "webSearch" && nextMeta.kind === "webSearch") {
      return {
        kind: "webSearch",
        status: nextMeta.status !== "unknown" ? nextMeta.status : prevMeta.status,
        query: nextMeta.query.trim() ? nextMeta.query : prevMeta.query
      };
    }
    if (prevMeta.kind === "imageView" && nextMeta.kind === "imageView") {
      return {
        kind: "imageView",
        status: nextMeta.status !== "unknown" ? nextMeta.status : prevMeta.status,
        path: nextMeta.path.trim() ? nextMeta.path : prevMeta.path
      };
    }
    return nextMeta;
  }

	  function upsertToolFromItem(
	    sessionId: string,
	    incomingThreadId: string,
	    incomingTurnId: string | null,
	    item: Record<string, unknown>
	  ): void {
	    const msg = toolMessageFromThreadItem(item);
	    if (!msg || msg.role !== "tool") return;

	    const key = threadKey(sessionId, incomingThreadId);
	    setChatByThreadKey((prev) => {
	      const current = prev[key] ?? emptyThreadChatState();
	      const mapping = ensureActiveTurnMapping(current, incomingTurnId);
	      const activeUpstream = isNonEmptyString(mapping.upstreamTurnId) ? mapping.upstreamTurnId : null;
	      if (current.turnInProgress && activeUpstream && incomingTurnId && incomingTurnId !== activeUpstream) return prev;

        const nextTurnId = mapping.uiTurnId ?? current.turnId;
        const nextUpstreamTurnId = mapping.upstreamTurnId ?? current.upstreamTurnId;

        const effectiveTurnId =
          msg.turnId ??
          resolveUiTurnIdForEvent(
            { ...current, turnId: nextTurnId ?? null, upstreamTurnId: nextUpstreamTurnId ?? null },
            incomingTurnId
          ) ??
          undefined;
        const itemType = getTrimmedString(item["type"]);
        const uiId = uiItemId({ turnId: effectiveTurnId, itemType, itemId: msg.id });

	      const msgWithTurn: Extract<ChatMessage, { role: "tool" }> = {
	        ...msg,
          id: uiId,
	        turnId: effectiveTurnId
	      };

	      const nextReasoningSummary =
	        current.turnInProgress
	          ? appendToolMarkerMarkdown(current.reasoningSummary, msgWithTurn.id)
	          : current.reasoningSummary;

      const msgs = current.messages;
      const idx = msgs.findIndex((m) => m.id === msgWithTurn.id && m.role === "tool");
      if (idx === -1) {
        return {
          ...prev,
          [key]: {
            ...current,
            messages: [...msgs, msgWithTurn],
            hydrated: true,
            turnId: nextTurnId ?? null,
            upstreamTurnId: nextUpstreamTurnId ?? null,
            reasoningSummary: nextReasoningSummary
          }
        };
      }

      const existing = msgs[idx];
      if (existing.role !== "tool") return prev;
      const mergedMeta = mergeToolMeta(existing.meta, msgWithTurn.meta);
      let nextText = existing.text.trim() ? existing.text : msgWithTurn.text;
      if (msgWithTurn.meta.kind === "mcpToolCall") {
        // Prefer the final result/error over the initial arguments placeholder.
        if (msgWithTurn.meta.status !== "inProgress" && msgWithTurn.text.trim()) {
          nextText = msgWithTurn.text;
        }
      }
      const nextMsg: ChatMessage = {
        ...existing,
        text: nextText,
        meta: mergedMeta,
        turnId: existing.turnId ?? msgWithTurn.turnId
      };

      return {
        ...prev,
        [key]: {
          ...current,
          messages: [...msgs.slice(0, idx), nextMsg, ...msgs.slice(idx + 1)],
          hydrated: true,
          turnId: nextTurnId ?? null,
          upstreamTurnId: nextUpstreamTurnId ?? null,
          reasoningSummary: nextReasoningSummary
        }
      };
    });
  }

	  function appendToolDelta(
	    sessionId: string,
	    incomingThreadId: string,
	    incomingTurnId: string | null,
      itemType: string,
	    itemId: string,
	    delta: string,
	    stubMeta: ToolMessageMeta
	  ): void {
	    const key = threadKey(sessionId, incomingThreadId);
	    setChatByThreadKey((prev) => {
	      const current = prev[key] ?? emptyThreadChatState();
	      const mapping = ensureActiveTurnMapping(current, incomingTurnId);
	      const activeUpstream = isNonEmptyString(mapping.upstreamTurnId) ? mapping.upstreamTurnId : null;
	      if (current.turnInProgress && activeUpstream && incomingTurnId && incomingTurnId !== activeUpstream) return prev;

        const nextTurnId = mapping.uiTurnId ?? current.turnId;
        const nextUpstreamTurnId = mapping.upstreamTurnId ?? current.upstreamTurnId;

        const effectiveTurnId =
          resolveUiTurnIdForEvent(
            { ...current, turnId: nextTurnId ?? null, upstreamTurnId: nextUpstreamTurnId ?? null },
            incomingTurnId
          ) ?? undefined;
        const uiId = uiItemId({ turnId: effectiveTurnId, itemType, itemId });

	      const nextReasoningSummary =
	        current.turnInProgress
	          ? appendToolMarkerMarkdown(current.reasoningSummary, uiId)
	          : current.reasoningSummary;

      const msgs = current.messages;
	      const idx = msgs.findIndex((m) => m.id === uiId && m.role === "tool");
	      if (idx === -1) {
	        const nextMsg: ChatMessage = {
	          id: uiId,
	          role: "tool",
	          text: delta,
	          meta: stubMeta,
	          turnId: effectiveTurnId
	        };
	        return {
	          ...prev,
	          [key]: {
            ...current,
            messages: [...msgs, nextMsg],
            hydrated: true,
            turnId: nextTurnId ?? null,
            upstreamTurnId: nextUpstreamTurnId ?? null,
            reasoningSummary: nextReasoningSummary
          }
        };
      }

      const existing = msgs[idx];
      if (existing.role !== "tool") return prev;
      const mergedMeta = mergeToolMeta(existing.meta, stubMeta);
	      const nextMsg: ChatMessage = {
	        ...existing,
	        text: existing.text + delta,
	        meta: mergedMeta,
	        turnId: existing.turnId ?? effectiveTurnId
	      };

      return {
        ...prev,
        [key]: {
          ...current,
          messages: [...msgs.slice(0, idx), nextMsg, ...msgs.slice(idx + 1)],
          hydrated: true,
          turnId: nextTurnId ?? null,
          upstreamTurnId: nextUpstreamTurnId ?? null,
          reasoningSummary: nextReasoningSummary
        }
      };
    });
  }

	  function handleNotification(sessionId: string, msg: AnyWireMessage): void {
	    if (!isNonEmptyString(msg.method)) return;
	    const method = msg.method;
	    const params = isRecord(msg.params) ? msg.params : {};

    if (method === "turn/started") {
	      const incomingThreadId = getString(params["threadId"]);
	      if (!isNonEmptyString(incomingThreadId)) return;
	      const incomingTurnId = turnIdFromParams(params);
	      setThreadTurnStarted(sessionId, incomingThreadId, incomingTurnId);
	      return;
	    }

    if (method === "item/started") {
      const incomingThreadId = getString(params["threadId"]);
      if (!isNonEmptyString(incomingThreadId)) return;
      const incomingTurnId = turnIdFromParams(params);
      const item = isRecord(params["item"]) ? params["item"] : null;
      if (!item) return;
      upsertToolFromItem(sessionId, incomingThreadId, incomingTurnId, item);
      return;
    }

	    if (method === "item/agentMessage/delta") {
	      const incomingThreadId = getString(params["threadId"]);
	      if (!isNonEmptyString(incomingThreadId)) return;
	      const incomingTurnId = turnIdFromParams(params);
      const delta = getString(params["delta"]);
      if (!isNonEmptyString(delta)) return;
      appendAssistantDelta(sessionId, incomingThreadId, incomingTurnId, delta);
      return;
    }

    if (method === "item/reasoning/summaryTextDelta") {
      const incomingThreadId = getString(params["threadId"]);
      if (!isNonEmptyString(incomingThreadId)) return;
      const incomingTurnId = turnIdFromParams(params);
      const delta = getString(params["delta"]);
      if (!isNonEmptyString(delta)) return;
      const summaryIndex = getNumber(params["summaryIndex"]);
	      appendReasoningSummaryDelta(sessionId, incomingThreadId, incomingTurnId, delta, summaryIndex);
	      return;
	    }

    if (method === "item/commandExecution/outputDelta") {
      const incomingThreadId = getString(params["threadId"]);
      if (!isNonEmptyString(incomingThreadId)) return;
      const incomingTurnId = turnIdFromParams(params);
      const itemId = getIdString(params["itemId"]);
      const delta = getString(params["delta"]);
      if (!isNonEmptyString(itemId) || !isNonEmptyString(delta)) return;
      appendToolDelta(sessionId, incomingThreadId, incomingTurnId, "commandExecution", itemId, delta, {
        kind: "commandExecution",
        status: "inProgress",
        command: "",
        cwd: undefined,
        exitCode: null,
        durationMs: null
      });
      return;
    }

    if (method === "item/fileChange/outputDelta") {
      const incomingThreadId = getString(params["threadId"]);
      if (!isNonEmptyString(incomingThreadId)) return;
      const incomingTurnId = turnIdFromParams(params);
      const itemId = getIdString(params["itemId"]);
      const delta = getString(params["delta"]);
      if (!isNonEmptyString(itemId) || !isNonEmptyString(delta)) return;
      appendToolDelta(sessionId, incomingThreadId, incomingTurnId, "fileChange", itemId, delta, {
        kind: "fileChange",
        status: "inProgress",
        files: [],
        diffs: ""
      });
      return;
    }

    if (method === "item/mcpToolCall/progress") {
      const incomingThreadId = getString(params["threadId"]);
      if (!isNonEmptyString(incomingThreadId)) return;
      const incomingTurnId = turnIdFromParams(params);
      const itemId = getIdString(params["itemId"]);
      const message = getString(params["message"]);
      if (!isNonEmptyString(itemId) || !isNonEmptyString(message)) return;
      appendToolDelta(sessionId, incomingThreadId, incomingTurnId, "mcpToolCall", itemId, message + "\n", {
        kind: "mcpToolCall",
        status: "inProgress",
        server: "",
        tool: ""
      });
      return;
    }

	    if (method === "item/completed") {
	      const incomingThreadId = getString(params["threadId"]);
	      if (!isNonEmptyString(incomingThreadId)) return;
	      const incomingTurnId = turnIdFromParams(params);

	      const item = isRecord(params["item"]) ? params["item"] : {};
	      if (item["type"] === "userMessage") {
	        const rawId = getIdString(item["id"]);
	        const text = userMessageToUiText(userInputsToText(item["content"]));
	        if (!text.trim()) return;
	        const msgId = rawId ?? nowId("u");
	        const key = threadKey(sessionId, incomingThreadId);
	        setChatByThreadKey((prev) => {
	          const current = prev[key] ?? emptyThreadChatState();
            const incomingUpstream = isNonEmptyString(incomingTurnId) ? incomingTurnId : null;
            let nextTurnInProgress = current.turnInProgress;
            let nextUpstreamTurnId = current.upstreamTurnId;
            let nextTurnId = current.turnId;

            if (!current.turnInProgress && incomingUpstream) {
              nextTurnInProgress = true;
              nextUpstreamTurnId = incomingUpstream;
              nextTurnId = nextUiTurnId(current.messages, incomingUpstream);
            } else {
              const mapping = ensureActiveTurnMapping(current, incomingTurnId);
              nextTurnId = mapping.uiTurnId ?? current.turnId;
              nextUpstreamTurnId = mapping.upstreamTurnId ?? current.upstreamTurnId;
            }

	          if (
	            nextTurnInProgress &&
	            isNonEmptyString(nextUpstreamTurnId) &&
	            incomingTurnId &&
	            incomingTurnId !== nextUpstreamTurnId
	          ) {
	            return prev;
	          }

	          const effectiveTurnId =
	            resolveUiTurnIdForEvent(
	              {
	                ...current,
	                turnInProgress: nextTurnInProgress,
	                turnId: nextTurnId ?? null,
	                upstreamTurnId: nextUpstreamTurnId ?? null
	              },
	              incomingTurnId
	            ) ?? undefined;
            const uiId = uiItemId({ turnId: effectiveTurnId, itemType: "userMessage", itemId: msgId });

	          const msgs = current.messages;
	          let idx = msgs.findIndex((m) => m.role === "user" && m.id === uiId);
	          if (idx === -1) {
	            for (let i = msgs.length - 1; i >= 0; i--) {
	              const m = msgs[i];
	              if (m.role !== "user") continue;
	              if (effectiveTurnId && m.turnId === effectiveTurnId && m.text === text) {
	                idx = i;
	                break;
	              }
	              if (!m.turnId && m.text === text) {
	                idx = i;
	                break;
	              }
	            }
	          }

	          const nextMsg: ChatMessage = { id: uiId, role: "user", text, turnId: effectiveTurnId };
	          let nextMessages: ChatMessage[];
	          if (idx >= 0) {
	            const existing = msgs[idx];
	            if (existing.role !== "user") return prev;
	            nextMessages = [
	              ...msgs.slice(0, idx),
	              { ...existing, ...nextMsg, turnId: effectiveTurnId ?? existing.turnId },
	              ...msgs.slice(idx + 1)
	            ];
	          } else {
	            let insertAt = -1;
	            if (isNonEmptyString(effectiveTurnId)) {
	              insertAt = msgs.findIndex((m) => m.turnId === effectiveTurnId);
	            }
	            nextMessages =
	              insertAt === -1
	                ? [...msgs, nextMsg]
	                : [...msgs.slice(0, insertAt), nextMsg, ...msgs.slice(insertAt)];
	          }

	          return {
	            ...prev,
	            [key]: {
	              ...current,
	              messages: nextMessages,
                turnInProgress: nextTurnInProgress,
	              turnId: nextTurnId ?? null,
	              upstreamTurnId: nextUpstreamTurnId ?? null,
	              hydrated: true
	            }
	          };
	        });
	        return;
	      }
	      if (item["type"] === "agentMessage") {
	        const fullText = getString(item["text"]);
	        if (isNonEmptyString(fullText)) {
	          setAssistantFullText(sessionId, incomingThreadId, incomingTurnId, fullText);
	        }
          return;
	      }

        if (item["type"] === "commandExecution" || item["type"] === "fileChange" || item["type"] === "mcpToolCall") {
          upsertToolFromItem(sessionId, incomingThreadId, incomingTurnId, item);
          return;
        }
      return;
    }

    if (method === "turn/completed") {
      const incomingThreadId = getString(params["threadId"]);
      if (!isNonEmptyString(incomingThreadId)) return;
      const incomingTurnId = turnIdFromParams(params);
      setThreadTurnCompleted(sessionId, incomingThreadId, incomingTurnId);
      void refreshThreadsForSession(sessionId, { silent: true });
      void maybeStartQueuedFollowupTurn(sessionId, incomingThreadId);
      return;
    }
  }

  function handleWireMessage(sessionId: string, msg: AnyWireMessage): void {

    if (typeof msg.id === "number" && isNonEmptyString(msg.method)) {
      handleServerRequest(sessionId, msg);
      return;
    }

    if (typeof msg.id === "number") {
      const rt = runtimesRef.current.get(sessionId);
      const pending = rt?.pending.get(msg.id);
      if (!pending) return;
      rt?.pending.delete(msg.id);
      const error = (msg as RpcResponse).error;
      if (error) pending.reject(new Error(error.message || "RPC error"));
      else pending.resolve((msg as RpcResponse).result ?? null);
      return;
    }

    if (isNonEmptyString(msg.method)) {
      handleNotification(sessionId, msg);
    }
  }

  // A managed socket is usable only after the gateway announces its session.
  // Register all listeners synchronously, including for already warm runtimes.
  async function connectSession(sessionId: string, targetUrl: string): Promise<string> {
    const connecting = connectPromisesRef.current.get(sessionId);
    if (connecting) return connecting;
    const rt = getOrCreateRuntime(sessionId);
    const pending = sessionId.startsWith("__pending__");
    const promise = new Promise<string>((resolve, reject) => {
      for (const request of rt.pending.values()) request.reject(new Error("WebSocket reconnecting"));
      rt.pending.clear();
      rt.initialized = false;
      rt.initializing = undefined;
      rt.ready = false;
      rt.gatewayEnqueueSupported = null;
      rt.ws?.close(1000, "Reconnecting");
      const ws = new WebSocket(targetUrl);
      rt.ws = ws;
      setConnStatus(sessionId, { ok: false, text: "Connecting…" });

      let failure: Error | undefined;
      let deadline = window.setTimeout(() => fail("WebSocket connection timed out"), 30000);
      function fail(message: string) {
        window.clearTimeout(deadline);
        if (rt.ws !== ws || failure) return;
        failure = new Error(message);
        reject(failure);
        for (const request of rt.pending.values()) request.reject(failure);
        rt.pending.clear();
        if (mounted.current) setConnStatus(rt.keyRef.current, { ok: false, text: message });
        ws.close();
      }
      ws.addEventListener("open", () => {
        if (rt.ws !== ws || rt.ready || failure) return;
        window.clearTimeout(deadline);
        deadline = window.setTimeout(() => fail("Timed out waiting for the runtime"), 240000);
        setConnStatus(sessionId, { ok: false, text: "Waiting for runtime…" });
      });
      ws.addEventListener("close", (event) => {
        window.clearTimeout(deadline);
        if (rt.ws !== ws) return;
        const key = rt.keyRef.current;
        const error = failure ?? new Error(event.reason || translateNow("Disconnected ({0})", event.code));
        rt.initialized = false;
        rt.ready = false;
        rt.ws = null;
        reject(error);
        for (const request of rt.pending.values()) request.reject(error);
        rt.pending.clear();
        if (!mounted.current || key.startsWith("__pending__")) return;
        setConnStatus(key, { ok: false, text: error.message });
        setChatByThreadKey((prev) => {
          const next = { ...prev };
          for (const [id, chat] of Object.entries(prev)) {
            if (id.startsWith(key + ":") && chat.turnInProgress) {
              next[id] = { ...chat, turnInProgress: false, upstreamTurnId: null, turnId: null };
            }
          }
          return next;
        });
      });
      ws.addEventListener("error", () => fail("WebSocket connection failed"));
      ws.addEventListener("message", (event) => {
        if (!mounted.current || rt.ws !== ws || failure || typeof event.data !== "string") return;
        const message = safeJsonParse(event.data);
        if (!message) return;
        const params = isRecord(message.params) ? message.params : {};
        if (message.method === "argus/runtime/error") {
          fail(getTrimmedString(params.message) || "Runtime failed to start");
          return;
        }
        if (message.method === "argus/runtime/status" && !rt.ready) {
          setConnStatus(sessionId, { ok: false, text: "Starting runtime…" });
          return;
        }
        if (message.method === "argus/session" && !rt.ready) {
          const id = getTrimmedString(params.id);
          if (!id || (!pending && id !== sessionId)) {
            fail("Unexpected session from the gateway");
            return;
          }
          window.clearTimeout(deadline);
          if (pending) {
            runtimesRef.current.delete(sessionId);
            rt.keyRef.current = id;
            runtimesRef.current.set(id, rt);
            void refreshSessions({ silent: true });
          }
          rt.ready = true;
          setConnBySession((prev) => {
            const next = { ...prev };
            delete next[sessionId];
            next[id] = { ok: true, text: "Connected" };
            return next;
          });
          resolve(id);
          return;
        }
        handleWireMessage(rt.keyRef.current, message);
      });
    });
    connectPromisesRef.current.set(sessionId, promise);
    try {
      return await promise;
    } finally {
      connectPromisesRef.current.delete(sessionId);
    }
  }

  async function ensureSessionReady(sessionId: string): Promise<void> {
    if (!mounted.current) throw new Error("Workbench closed");
    const base = withGatewayAdminToken(stripSessionFromWsUrl(wsUrl));
    if (!base.trim()) throw new Error("WebSocket URL is required");
    const rt = getOrCreateRuntime(sessionId);
    const ws = rt.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || !rt.ready) {
      await connectSession(sessionId, withSessionInWsUrl(base, sessionId));
    }
    await initializeSession(sessionId);
  }

  async function connectNewSession(request: number) {
    const base = withGatewayAdminToken(stripSessionFromWsUrl(wsUrl));
    if (!base.trim()) throw new Error("WebSocket URL is required");
    const pendingId = `__pending__${nowId("session")}`;
    const rt = getOrCreateRuntime(pendingId);
    try {
      const sessionId = await connectSession(pendingId, base);
      if (selection.current === request) setActiveSessionId(sessionId);
      const threadId = await startThreadInSession(sessionId, request);
      return { sessionId, threadId };
    } finally {
      if (runtimesRef.current.delete(pendingId)) {
        rt.ws?.close();
        setConnBySession((prev) => {
          const next = { ...prev };
          delete next[pendingId];
          return next;
        });
      }
    }
  }

  async function startThreadInSession(sessionId: string, request: number): Promise<string> {
    await ensureSessionReady(sessionId);
    const result = await rpc(sessionId, "thread/start", { cwd, approvalPolicy, sandbox: "danger-full-access" });
    const tid = (result as { thread?: { id?: string } })?.thread?.id;
    if (!isNonEmptyString(tid)) throw new Error("Invalid thread/start response");

    if (request === selection.current) {
      setCurrentThreadBySession((prev) => ({ ...prev, [sessionId]: tid }));
      setActiveSessionId(sessionId);
    }
    setThreadsBySession((prev) => {
      const rows = prev[sessionId] ?? [];
      return rows.some((row) => row.id === tid) ? prev : { ...prev, [sessionId]: [{ id: tid, preview: "" }, ...rows] };
    });
    setExpandedSessions((prev) => ({ ...prev, [sessionId]: true }));

    const key = threadKey(sessionId, tid);
    setChatByThreadKey((prev) => ({ ...prev, [key]: emptyThreadChatState() }));
    return tid;
  }

  async function resumeThreadInSession(sessionId: string, targetThreadId: string, request: number): Promise<string> {
    await ensureSessionReady(sessionId);
    const result = await rpc(sessionId, "thread/resume", { threadId: targetThreadId });
    const tid = (result as { thread?: { id?: string } })?.thread?.id;
    if (!isNonEmptyString(tid)) throw new Error("Invalid thread/resume response");
    if (request !== selection.current) return tid;

    setCurrentThreadBySession((prev) => ({ ...prev, [sessionId]: tid }));
    setActiveSessionId(sessionId);

    const key = threadKey(sessionId, tid);
    setChatByThreadKey((prev) => (prev[key] ? prev : { ...prev, [key]: emptyThreadChatState() }));
    return tid;
  }

  async function loadThreadHistory(sessionId: string, threadId: string): Promise<void> {
    await ensureSessionReady(sessionId);

    const result = await rpc(sessionId, "thread/read", { threadId, includeTurns: true });
    const obj = isRecord(result) ? result : null;
    const thread = obj && isRecord(obj["thread"]) ? obj["thread"] : null;
    const turns = thread ? thread["turns"] : null;
    const messages = turnsToChatMessages(turns);

    const key = threadKey(sessionId, threadId);
    setChatByThreadKey((prev) => {
      const current = prev[key] ?? emptyThreadChatState();
      if (current.hydrated) return prev;
      if (current.turnInProgress) return prev;
      if (current.messages.length > 0) return { ...prev, [key]: { ...current, hydrated: true } };
      return { ...prev, [key]: { ...current, messages, hydrated: true } };
    });
  }

  async function disconnectSession(sessionId: string): Promise<void> {
    closeSessionSocket(sessionId, "disconnect");
  }

  async function startForUi(sessionId?: string): Promise<void> {
    if (starting.current || sendingRef.current) return;
    starting.current = true;
    const request = ++selection.current;
    setOpeningThread(true);
    try {
      if (sessionId) await startThreadInSession(sessionId, request);
      else await connectNewSession(request);
    } finally {
      starting.current = false;
      if (request === selection.current) setOpeningThread(false);
    }
  }

  async function connectOrCreateForUi(): Promise<void> {
    const list = sessions ?? (await refreshSessions({ silent: true, throwOnError: true }));
    const existing = activeSessionId ?? list.find((s) => isNonEmptyString(s.sessionId))?.sessionId;
    if (!existing) return startForUi();
    setActiveSessionId(existing);
    await ensureSessionReady(existing);
  }

  async function sendTurn(): Promise<void> {
    const text = prompt.trim();
    if (!text || sendingRef.current || openingThread || starting.current || !sessions) return;
    const request = selection.current;
    sendingRef.current = true;
    setSending(true);
    setPrompt("");
    try {
      const existing = activeSessionId ?? sessions.find((s) => isNonEmptyString(s.sessionId))?.sessionId;
      const { sessionId, threadId } = existing
        ? { sessionId: existing, threadId: currentThreadBySession[existing] ?? await startThreadInSession(existing, request) }
        : await connectNewSession(request);
      await ensureSessionReady(sessionId);
      if (!mounted.current) return;
      if (selection.current === request) {
        followOutput.current = true;
        setActivePane("chat");
        setActiveSessionId(sessionId);
      }
      const key = threadKey(sessionId, threadId);
      const wasBusy = chatByThreadKey[key]?.turnInProgress ?? false;
      const userMsg: ChatMessage = { id: nowId("u"), role: "user", text };
      setChatByThreadKey((prev) => {
        const current = prev[key] ?? emptyThreadChatState();
        return { ...prev, [key]: {
          ...current,
          ...(!wasBusy && { upstreamTurnId: null, turnId: null, reasoningSummary: "", reasoningSummaryIndex: null }),
          messages: [...current.messages, userMsg],
          turnInProgress: true,
          hydrated: true,
        } };
      });
      try {
        const turnId = await sendOrQueueUserInput(sessionId, threadId, text, { wasBusy });
        if (isNonEmptyString(turnId)) {
          setChatByThreadKey((prev) => {
            const current = prev[key];
            if (!current?.turnInProgress || current.upstreamTurnId) return prev;
            return { ...prev, [key]: { ...current, upstreamTurnId: turnId, turnId: nextUiTurnId(current.messages, turnId) } };
          });
        }
        setThreadsBySession((prev) => {
          const rows = prev[sessionId] ?? [];
          const row = rows.find((item) => item.id === threadId);
          const updated = {
            ...row, id: threadId, updatedAt: Date.now(),
            preview: row?.preview.trim() ? row.preview : promptToThreadPreview(text),
          };
          return { ...prev, [sessionId]: [updated, ...rows.filter((item) => item.id !== threadId)] };
        });
      } catch (error) {
        setChatByThreadKey((prev) => {
          const current = prev[key];
          if (!current) return prev;
          return { ...prev, [key]: {
            ...current,
            messages: current.messages.filter((message) => message.id !== userMsg.id),
            turnInProgress: wasBusy && current.turnInProgress,
          } };
        });
        throw error;
      }
    } catch (error) {
      if (!mounted.current) return;
      setPrompt((draft) => draft ? `${prompt}\n${draft}` : prompt);
      reportError(error);
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  async function refreshSessions(opts?: { silent?: boolean; throwOnError?: boolean }): Promise<SessionRow[]> {
    if (authLoading || !user) return [];
    setSessionsBusy(true);
    setSessionsError(null);
    try {
      const body = await gatewayFetchJson<{ sessions?: SessionRow[] }>(wsUrl, "/sessions");
      if (!Array.isArray(body.sessions)) throw new Error("The gateway returned an unexpected response.");
      const list = body.sessions;
      setSessions(list);
      return list;
    } catch (e) {
      const msg = (e as Error)?.message || String(e);
      setSessionsError(msg);
      if (!opts?.silent) toast.error(msg);
      if (opts?.throwOnError) throw e instanceof Error ? e : new Error(msg);
      return [];
    } finally {
      setSessionsBusy(false);
    }
  }

  async function deleteSession(id: string): Promise<void> {
    const confirmed = await confirm({
      title: "Delete session?",
      body: translateNow("Delete session {0}? This removes it from the gateway session list.", id),
      confirmLabel: "Delete session",
      tone: "destructive",
    });
    if (!confirmed) return;

    setSessionsBusy(true);
    try {
      const base = httpBaseFromWsUrl(wsUrl) ?? "";
      const resp = await fetch(`${base}/sessions/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: buildGatewayHeaders(wsUrl)
      });
      if (!resp.ok) throw new Error(translateNow("Failed to delete session: {0}", resp.status));
      closeSessionSocket(id, "deleting session");
      setCurrentThreadBySession((prev) => ({ ...prev, [id]: null }));
      if (activeSessionId === id) {
        setActiveSessionId(null);
      }
      setExpandedSessions((prev) => {
        if (!prev[id]) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setThreadsBySession((prev) => {
        if (prev[id] === undefined) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setThreadsBusyBySession((prev) => {
        if (prev[id] === undefined) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setThreadsErrorBySession((prev) => {
        if (prev[id] === undefined) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });

      toast.success("Session deleted");
      await refreshSessions();
    } catch (e) {
      toast.error((e as Error)?.message || String(e));
    } finally {
      setSessionsBusy(false);
    }
  }

  async function refreshThreadsForSession(sessionId: string, opts?: { silent?: boolean }): Promise<void> {
    if (!isNonEmptyString(sessionId)) return;
    setThreadsBusyBySession((prev) => ({ ...prev, [sessionId]: true }));
    setThreadsErrorBySession((prev) => ({ ...prev, [sessionId]: null }));

    try {
      await ensureSessionReady(sessionId);
      const result = await rpc(sessionId, "thread/list", {
        limit: 50,
        sortKey: "updated_at",
        archived: false
      });

      const obj = isRecord(result) ? result : null;
      const data = obj && Array.isArray(obj["data"]) ? obj["data"] : [];

      const rows: ThreadRow[] = [];
      for (const raw of data) {
        if (!isRecord(raw)) continue;
        const id = getString(raw["id"]);
        if (!isNonEmptyString(id)) continue;
        const path = getString(raw["path"]);
        if (isArchivedThreadPath(path)) continue;
        rows.push({
          id,
          preview: getString(raw["preview"]) ?? "",
          modelProvider: getString(raw["modelProvider"]) ?? undefined,
          createdAt: getNumber(raw["createdAt"]) ?? undefined,
          updatedAt: getNumber(raw["updatedAt"]) ?? undefined,
          path: path ?? undefined
        });
      }

      setThreadsBySession((prev) => {
        const existing = prev[sessionId];
        const currentThread = currentThreadBySession[sessionId] ?? null;

        const existingById = new Map<string, ThreadRow>();
        if (Array.isArray(existing)) {
          for (const row of existing) existingById.set(row.id, row);
        }

        const merged = rows.map((row) => {
          const prevRow = existingById.get(row.id);
          if (!prevRow) return row;
          return {
            ...row,
            preview: row.preview.trim() ? row.preview : prevRow.preview,
            modelProvider: row.modelProvider ?? prevRow.modelProvider,
            createdAt: row.createdAt ?? prevRow.createdAt,
            updatedAt: row.updatedAt ?? prevRow.updatedAt,
            path: row.path ?? prevRow.path
          };
        });

        if (isNonEmptyString(currentThread) && !merged.some((t) => t.id === currentThread)) {
          const keep = existingById.get(currentThread);
          if (keep) return { ...prev, [sessionId]: [keep, ...merged] };
        }

        return { ...prev, [sessionId]: merged };
      });
    } catch (e) {
      const msg = (e as Error)?.message || String(e);
      setThreadsErrorBySession((prev) => ({ ...prev, [sessionId]: msg }));
      if (!opts?.silent) toast.error(msg);
    } finally {
      setThreadsBusyBySession((prev) => ({ ...prev, [sessionId]: false }));
    }
  }

  async function openThreadInSession(targetSessionId: string, targetThreadId: string): Promise<void> {
    if (!isNonEmptyString(targetSessionId) || !isNonEmptyString(targetThreadId)) return;
    const request = ++selection.current;
    setOpeningThread(true);
    setActivePane("chat");
    setExpandedSessions((prev) => ({ ...prev, [targetSessionId]: true }));
    try {
      const tid = await resumeThreadInSession(targetSessionId, targetThreadId, request);
      if (request === selection.current) await loadThreadHistory(targetSessionId, tid);
    } catch (error) {
      if (request === selection.current) throw error;
    } finally {
      if (request === selection.current) setOpeningThread(false);
    }
  }

  async function archiveThread(sessionId: string, threadId: string, rolloutPath?: string): Promise<void> {
    if (!isNonEmptyString(sessionId) || !isNonEmptyString(threadId)) return;
    try {
      await ensureSessionReady(sessionId);
      // Be liberal in what we send: some app-server builds use `threadId`, others `thread_id`.
      await rpc(sessionId, "thread/archive", { threadId, thread_id: threadId });

      const checkArchived = async (): Promise<boolean> => {
        try {
          const read = await rpc(sessionId, "thread/read", { threadId, includeTurns: false });
          const obj = isRecord(read) ? read : null;
          const thread = obj && isRecord(obj["thread"]) ? obj["thread"] : null;
          const path = thread ? getString(thread["path"]) : null;
          // If `thread/read` resolves and the path is not under archived_sessions,
          // the rollout is still in sessions => not archived.
          return isArchivedThreadPath(path);
        } catch {
          // `thread/read` can't find archived threads in many builds; treat "not readable" as archived.
          return true;
        }
      };

      let archived = await checkArchived();
      if (!archived) {
        if (!isNonEmptyString(rolloutPath)) {
          throw new Error("Archive did not take effect (thread still readable); missing rollout path for fallback.");
        }
        // Legacy fallback for builds where `thread/archive` is a no-op.
        await rpc(sessionId, "archiveConversation", {
          conversationId: threadId,
          conversation_id: threadId,
          rolloutPath,
          rollout_path: rolloutPath
        });
        archived = await checkArchived();
        if (!archived) {
          throw new Error("Archive did not take effect (thread is still listed as active).");
        }
      }

      setThreadsBySession((prev) => {
        const list = prev[sessionId];
        if (!list) return prev;
        const next = list.filter((t) => t.id !== threadId);
        return { ...prev, [sessionId]: next };
      });

      const key = threadKey(sessionId, threadId);
      setChatByThreadKey((prev) => {
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });

      setCurrentThreadBySession((prev) => {
        if (prev[sessionId] !== threadId) return prev;
        return { ...prev, [sessionId]: null };
      });

      toast.success("Thread archived");
      void refreshThreadsForSession(sessionId, { silent: true });
    } catch (e) {
      toast.error((e as Error)?.message || String(e));
    }
  }

  const sessionsLoaded = sessions !== null;
  const sessionsList = sessions ?? [];
  const sessionsQuery = historyQuery.trim().toLowerCase();
  const activeSessionName = sessionsList.find((row) => row.sessionId === activeSessionId)?.name;
  const matchesSession = (row: SessionRow) => [row.name, row.sessionId, row.status, row.containerId, t(stateInfo(row.status).label)]
    .some((value) => value?.toLowerCase().includes(sessionsQuery));
  const historyThreads = { ...threadsBySession };
  const historyExpanded = { ...expandedSessions };
  const sessionsFiltered = sessionsQuery ? sessionsList.filter((row) => {
    if (matchesSession(row)) return true;
    const sid = row.sessionId ?? "";
    const matching = threadsBySession[sid]?.filter((thread) =>
      [thread.preview, thread.id].some((value) => value.toLowerCase().includes(sessionsQuery)));
    if (matching?.length) {
      historyThreads[sid] = matching;
      historyExpanded[sid] = queryExpanded[sid] ?? true;
    }
    return !!matching?.length;
  }) : sessionsList;

  const activeThreadRow = React.useMemo(() => {
    if (!activeSessionId || !activeThreadId) return null;
    const rows = threadsBySession[activeSessionId] ?? [];
    return rows.find((row) => row.id === activeThreadId) ?? null;
  }, [activeSessionId, activeThreadId, threadsBySession]);

  const activeThreadTitle = React.useMemo(() => {
    const preview = activeThreadRow?.preview?.trim();
    if (preview) return preview;
    return activeThreadId ? t("Untitled thread") : activeSessionName || t("Chat");
  }, [activeThreadRow, activeThreadId, activeSessionName, t]);

  const loadedThreadCount = React.useMemo(
    () => Object.values(threadsBySession).reduce((sum, rows) => sum + (rows?.length ?? 0), 0),
    [threadsBySession]
  );

  const connectedSessionCount = React.useMemo(
    () => Object.values(connBySession).filter((status) => status.ok).length,
    [connBySession]
  );

  const hasEndpoint = Boolean(wsUrl.trim());
  const reportError = (error: unknown) => toast.error(error instanceof Error ? error.message : String(error));

  const newSession = () => {
    setActivePane("chat");
    void startForUi().catch(reportError);
  };

  const newThread = (sessionId: string) => {
    setActivePane("chat");
    void startForUi(sessionId).catch(reportError);
  };

  return (
    <ConsoleFrame
      history={
        <WorkbenchHistory
          query={historyQuery}
          onQueryChange={(value) => { setHistoryQuery(value); setQueryExpanded({}); }}
          sessions={sessionsFiltered}
          totalSessions={sessionsLoaded ? sessionsList.length : null}
          sessionError={sessionsError}
          busy={sessionsBusy || sending || openingThread}
          hasEndpoint={hasEndpoint}
          activeSessionId={activeSessionId}
          activeThreads={currentThreadBySession}
          expanded={historyExpanded}
          connections={connBySession}
          threadsBySession={historyThreads}
          threadsBusy={threadsBusyBySession}
          threadsError={threadsErrorBySession}
          isThreadRunning={(sid, tid) => Boolean(chatByThreadKey[threadKey(sid, tid)]?.turnInProgress)}
          onRefresh={() => void (sessionsLoaded ? refreshSessions() : loadInitialSession())}
          onRetry={(sid) => void refreshThreadsForSession(sid)}
          onNewSession={newSession}
          onToggleSession={(sid) => {
            selection.current += 1;
            setOpeningThread(false);
            setActivePane("chat");
            const next = !historyExpanded[sid];
            if (historyThreads[sid] !== threadsBySession[sid]) {
              setQueryExpanded((prev) => ({ ...prev, [sid]: next }));
            } else {
              setExpandedSessions((prev) => ({ ...prev, [sid]: next }));
            }
            setActiveSessionId(sid);
            if (next && !threadsBusyBySession[sid] && threadsBySession[sid] == null) {
              void refreshThreadsForSession(sid, { silent: true });
            }
          }}
          onOpenThread={(sid, tid) => void openThreadInSession(sid, tid).catch(reportError)}
          onNewThread={newThread}
          onDeleteSession={(sid) => void deleteSession(sid)}
          onArchiveThread={(sid, thread) => void archiveThread(sid, thread.id, thread.path)}
          onCopy={copyText}
        />
      }
      header={
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <h1 className="page-title [@media(max-height:560px)]:text-xl">{t("Workbench")}</h1>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Tabs value={activePane} onValueChange={(value) => setActivePane(value === "connection" ? "connection" : "chat")}>
              <TabsList aria-label={t("Workbench view")}>
                <TabsTrigger value="chat" aria-label={t("Chat")} aria-controls="chat-panel"><MessageSquare /><span className="hidden sm:inline">{t("Chat")}</span></TabsTrigger>
                <TabsTrigger value="connection" aria-label={t("Connection")} aria-controls="connection-panel"><Cable /><span className="hidden sm:inline">{t("Connection")}</span></TabsTrigger>
              </TabsList>
            </Tabs>
            <Button aria-label={t("New thread")} disabled={sessionsBusy || openingThread || sending || !hasEndpoint} onClick={() => {
              if (activeSessionId) newThread(activeSessionId);
              else newSession();
            }}><SquarePen /><span className="hidden sm:inline">{t("New thread")}</span></Button>
          </div>
        </div>
      }
    >
      {activePane === "connection" ? (
        <section id="connection-panel" className="dialog-body grid min-h-0 min-w-0 content-start gap-6 overflow-y-auto p-5 sm:p-7" aria-label={t("Connection settings")}>
          <ContentSection title="Gateway connection" icon={<Cable />}>
            <div className="grid min-w-0 gap-5">
              <GatewayField value={wsUrl} />
              <div className="grid min-w-0 gap-3 @lg:grid-cols-2">
                <label className="grid gap-2 text-sm font-medium">{t("Working directory")}
                  <Input size="lg" value={cwd} onValueChange={setCwd} spellCheck={false} />
                </label>
                <Select
                  label={t("Approval policy")}
                  value={approvalPolicy}
                  onValueChange={(value) => setApprovalPolicy(value as ApprovalPolicy)}
                  options={(["never", "on-request", "on-failure", "untrusted"] as const).map((value) => ({ value, label: t(value === "never" ? "Never ask" : value) }))}
                />
              </div>
              <div>
                <Button variant={activeConnStatus?.ok ? "destructive" : "default"}
                  disabled={!hasEndpoint || sessionsBusy || sending || openingThread}
                  onClick={() => {
                    const request = activeConnStatus?.ok && activeSessionId
                      ? disconnectSession(activeSessionId)
                      : connectOrCreateForUi();
                    void request.catch(reportError);
                  }}>
                  {activeConnStatus?.ok ? t("Disconnect") : t("Connect")}
                </Button>
              </div>
            </div>
          </ContentSection>
          <ContentSection title="Connection status">
            <div className="grid gap-3 @lg:grid-cols-2 @3xl:grid-cols-3">
              <Fact label="State" value={t(activeConnStatus?.text || "Disconnected")} />
              <Fact label="Connected" value={sessionsLoaded ? String(connectedSessionCount) : "—"} />
              <Fact label="Threads" value={String(loadedThreadCount)} />
              <Fact label="Session ID" value={activeSessionId || "—"} mono />
              <Fact label="Thread ID" value={activeThreadId || "—"} mono />
            </div>
          </ContentSection>
        </section>
      ) : null}

      <section id="chat-panel" className={cn("min-h-0 min-w-0 flex-1 grid-rows-[auto_minmax(0,1fr)_auto] gap-2",
        activePane === "chat" ? "grid" : "hidden")} aria-label={t("Chat")}>
        <div className="flex min-w-0 items-center justify-between gap-2 border-b px-4 py-3 sm:px-6 sm:py-4 [@media(max-height:480px)]:hidden">
          <div className="min-w-0">
            <p className="truncate font-semibold" title={activeThreadTitle}>{activeThreadTitle}</p>
            {activeThreadId && activeSessionName && <p className="mt-0.5 truncate text-xs text-muted-foreground">{activeSessionName}</p>}
          </div>
          <button type="button" title={t("Connection settings")} onClick={() => setActivePane("connection")} className="max-w-[45%] rounded-md">
            <span className="sr-only">{t("Connection status")} · </span>
            {activeChat?.turnInProgress ? <Status value="running" /> : activeConnStatus?.ok ? <Status value="connected" /> :
              <Status value={openingThread ? "starting" : "disconnected"} />}
          </button>
        </div>
        <div ref={chatScrollRef} onScroll={(event) => {
          const el = event.currentTarget;
          followOutput.current = el.scrollHeight - el.scrollTop - el.clientHeight < 72;
        }} className="row-start-2 min-h-0 min-w-0 overflow-auto overscroll-contain" role="region" aria-label={t("Conversation")}>
          <div className="mx-auto grid min-h-full w-full max-w-4xl content-start gap-4 px-4 py-2 sm:px-6">
            {openingThread && <div className="grid gap-3 p-4 text-sm text-muted-foreground" role="status">
              <p>{t(!activeSessionId ? "Starting runtime…" : "Opening thread…")}</p>
              <Skeleton className="h-10 w-2/5 justify-self-end rounded-2xl" />
              <Skeleton className="h-14 w-3/5 rounded-2xl" />
            </div>}
            {!openingThread && showChatEmptyState && sessionsLoaded && (
              <div className="relative isolate my-5 grid min-w-0 justify-items-center gap-3 py-8 text-center sm:my-12 [@media(max-height:560px)]:my-0 [@media(max-height:560px)]:py-2">
                <GridPattern width={30} height={30} className="-z-10 stroke-muted-foreground/15 mask-radial-from-10% mask-radial-to-70%" />
                <ArgusMark className="mb-2 size-12" />
                <h2 className="text-2xl font-semibold tracking-tight">{activeThreadId ? t("Start a conversation") : t("New conversation")}</h2>
                <p className="max-w-sm text-sm text-muted-foreground">
                  {activeThreadId ? t("Type your first message below.") : t("Choose a thread in History or send a message to start one.")}
                </p>
                <div className="mt-2 flex flex-wrap justify-center gap-2">
                  <Button variant="secondary" onClick={() => setActivePane("connection")}><Cable />{t("Connection settings")}</Button>
                  {!activeSessionId && <Button disabled={!hasEndpoint || sessionsBusy || sending || openingThread} onClick={newSession}>{t("New session")}</Button>}
                </div>
              </div>
            )}
            {!sessionsLoaded && sessionsError && <div role="alert" className="my-6 grid justify-items-center gap-4">
              <p className="text-destructive">{t(sessionsError)}</p>
              <Button variant="secondary" disabled={sessionsBusy} onClick={() => void loadInitialSession()}>{t("Retry")}</Button>
            </div>}
            {displayMessages.map((message, index) => (
              <React.Fragment key={message.id}>
                {activeChat?.turnInProgress && turnProgressInsertIndex === index ? (
                  <TurnProgress summary={activeChat.reasoningSummary} tools={activeTurnTools} />
                ) : null}
                <Bubble message={message}
                  turnTools={message.role === "reasoning" && isNonEmptyString(message.turnId) ? toolsByTurnId[message.turnId] : undefined} />
              </React.Fragment>
            ))}
            {activeChat?.turnInProgress && turnProgressInsertIndex === displayMessages.length ? (
              <TurnProgress summary={activeChat.reasoningSummary} tools={activeTurnTools} />
            ) : null}
          </div>
        </div>

        <ChatComposer disabled={openingThread || sending || !hasEndpoint || !sessionsLoaded} prompt={prompt} onPromptChange={setPrompt} onSend={() => void sendTurn()}
          onStop={activeChat?.turnInProgress ? () => {
            if (activeSessionId && activeThreadId) void cancelActiveTurn(activeSessionId, activeThreadId);
          } : undefined}
          stopDisabled={!activeSessionId || !activeThreadId || Boolean(activeThreadKey && cancelBusyByThreadKey[activeThreadKey])}
        />
      </section>
      {confirmDialog}
    </ConsoleFrame>
  );
}

const markdownComponents = {
  p: ({ children }: any) => <p className="my-2 whitespace-pre-wrap leading-7">{children}</p>,
  a: ({ href, children }: any) => (
    <a href={href} target="_blank" rel="noreferrer" className="underline underline-offset-4 text-highlight hover:decoration-2">
      {children}
    </a>
  ),
  ul: ({ children }: any) => <ul className="my-2 list-disc space-y-1 pl-5">{children}</ul>,
  ol: ({ children }: any) => <ol className="my-2 list-decimal space-y-1 pl-5">{children}</ol>,
  li: ({ children }: any) => <li className="min-w-0">{children}</li>,
  blockquote: ({ children }: any) => (
    <blockquote className="my-3 border-l-2 border-border pl-4 text-muted-foreground">{children}</blockquote>
  ),
  h1: ({ children }: any) => <h1 className="my-3 text-lg font-semibold text-foreground">{children}</h1>,
  h2: ({ children }: any) => <h2 className="my-3 text-base font-semibold text-foreground">{children}</h2>,
  h3: ({ children }: any) => <h3 className="my-3 text-sm font-semibold text-foreground">{children}</h3>,
  hr: () => <hr className="my-4 border-border" />,
  code: ({ className, children, ...props }: any) => {
    const isBlock = typeof className === "string" && className.includes("language-");
    if (!isBlock) {
      return (
        <code
          className="font-mono text-[0.85em] text-foreground"
          {...props}
        >
          {children}
        </code>
      );
    }
    return (
      <code className={cn("font-mono text-[0.85em] text-foreground", className)} {...props}>
        {children}
      </code>
    );
  },
  pre: ({ children }: any) => (
    <pre tabIndex={0} className="my-3 overflow-x-auto rounded-xl border bg-canvas p-4 font-mono text-sm leading-relaxed">
      {children}
    </pre>
  ),
  table: ({ children }) => (
    <div className="my-3 min-w-0 max-w-full overflow-x-auto">
      <table className="app-table w-max min-w-full">{children}</table>
    </div>
  ),
  th: ({ children, style }) => (
    <th scope="col" style={style} className="border-b px-3 py-2 text-left font-semibold">{children}</th>
  ),
  td: ({ children, style }) => (
    <td style={style} className="border-b px-3 py-2 align-top">{children}</td>
  ),
} satisfies Components;

function WorkbenchMarkdown({ children }: { children: string }) {
  return <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>{children}</ReactMarkdown>;
}

function TurnProgress({
  summary,
  tools
}: {
  summary: string;
  tools: Array<Extract<ChatMessage, { role: "tool" }>>;
}) {
  const t = useT();
  const hasSummary = summary.trim().length > 0;
  const hasTools = tools.length > 0;
  const { toolById, segments, remainingTools } = React.useMemo(() => {
    const nextToolById = new Map<string, Extract<ChatMessage, { role: "tool" }>>();
    for (const t of tools) nextToolById.set(t.id, t);
    const nextSegments = parseMarkdownToolSegments(summary);
    const nextReferencedToolIds = new Set<string>();
    for (const seg of nextSegments) {
      if (seg.kind === "tool") nextReferencedToolIds.add(seg.toolId);
    }
    return {
      toolById: nextToolById,
      segments: nextSegments,
      remainingTools: tools.filter((t) => !nextReferencedToolIds.has(t.id)),
    };
  }, [summary, tools]);
  return (
    <div className="w-full">
      <div className="max-w-[78ch]">
        <div className="inline-flex items-center gap-2 text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
          <RefreshCw className="h-3.5 w-3.5 motion-safe:animate-spin text-highlight" />
          <span>{t("Working…")}</span>
        </div>
        {hasSummary || hasTools ? (
          <Disclosure label={t("Reasoning trace")} className="mt-2">
            <div className="mt-2 space-y-2">
              {segments.map((seg, idx) => {
                if (seg.kind === "markdown") {
                  return (
                    <div key={`md_${idx}`} className="break-words text-sm leading-relaxed text-muted-foreground">
                      <WorkbenchMarkdown>
                        {seg.text}
                      </WorkbenchMarkdown>
                    </div>
                  );
                }
                const msg = toolById.get(seg.toolId);
                if (!msg) return null;
                return <ToolBubble key={msg.id} message={msg} />;
              })}
              {!segments.length && hasSummary ? (
                <div className="break-words text-sm leading-relaxed text-muted-foreground">
                  <WorkbenchMarkdown>
                    {summary}
                  </WorkbenchMarkdown>
                </div>
              ) : null}
              {!segments.length && !hasSummary && hasTools ? (
                tools.map((t) => <ToolBubble key={t.id} message={t} />)
              ) : null}
              {segments.length && hasTools
                ? remainingTools.map((t) => <ToolBubble key={t.id} message={t} />)
                : null}
            </div>
          </Disclosure>
        ) : null}
      </div>
    </div>
  );
}

function ToolStatusBadge({ status }: { status: ToolMessageStatus }) {
  return <Status value={status === "inProgress" ? "running" : status} />;
}

const ToolBubble = React.memo(function ToolBubble({
  message
}: {
  message: Extract<ChatMessage, { role: "tool" }>;
}) {
  const t = useT();
  const meta = message.meta;
  const label =
    meta.kind === "commandExecution"
      ? "bash"
      : meta.kind === "fileChange"
        ? "patch"
        : meta.kind === "mcpToolCall"
          ? "tool"
          : meta.kind === "webSearch"
            ? "search"
            : meta.kind === "imageView"
              ? "image"
              : "tool";

  const commandLine =
    meta.kind === "commandExecution" && meta.command.trim().length > 0 ? `$ ${meta.command.trim()}` : "";

  const preBody =
    meta.kind === "commandExecution"
      ? `${commandLine}${commandLine && message.text.trim() ? "\n" : ""}${message.text}`.trimEnd()
      : message.text.trimEnd();

  return (
    <div className="w-full">
      <div className="min-w-0 max-w-[78ch] rounded-xl border bg-canvas/70 p-4">
        <div className="grid gap-2">
          <div className="grid gap-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
            {label}
            <ToolStatusBadge status={meta.status} />
          </div>

          <div className="grid gap-2">
            {meta.kind === "mcpToolCall" && (meta.server.trim() || meta.tool.trim()) ? (
              <div className="text-xs text-muted-foreground">
                <span className="font-mono">{meta.server}</span>
                {meta.server && meta.tool ? <span> · </span> : null}
                <span className="font-mono">{meta.tool}</span>
              </div>
            ) : null}

            {meta.kind === "fileChange" && meta.files.length ? (
              <div className="text-xs text-muted-foreground">
                {meta.files.slice(0, 3).map((f) => f.path).join(", ")}
                {meta.files.length > 3 ? ` +${meta.files.length - 3}` : ""}
              </div>
            ) : null}

            {preBody.trim() ? (
              <pre
                className={cn(
                  "max-h-64 overflow-auto whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-foreground",
                  meta.kind === "mcpToolCall" || (meta.kind === "fileChange" && meta.files.length) ? "mt-2" : "mt-0"
                )}
              >
                {preBody}
              </pre>
            ) : null}
          </div>

          {meta.kind === "fileChange" && meta.diffs.trim() ? (
            <Disclosure label={t("View diffs")} className="p-3">
              <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-foreground">
                {meta.diffs}
              </pre>
            </Disclosure>
          ) : null}
        </div>
      </div>
    </div>
  );
});

const Bubble = React.memo(function Bubble({
  message,
  turnTools
}: {
  message: ChatMessage;
  turnTools?: Array<Extract<ChatMessage, { role: "tool" }>>;
}) {
  const t = useT();
  const reasoningData = React.useMemo(() => {
    if (message.role !== "reasoning") return null;
    const toolById = new Map<string, Extract<ChatMessage, { role: "tool" }>>();
    for (const t of turnTools ?? []) toolById.set(t.id, t);
    const segments = parseMarkdownToolSegments(message.text);
    const referencedToolIds = new Set<string>();
    for (const seg of segments) {
      if (seg.kind === "tool") referencedToolIds.add(seg.toolId);
    }
    return {
      toolById,
      segments,
      remainingTools: (turnTools ?? []).filter((t) => !referencedToolIds.has(t.id)),
    };
  }, [message.role, message.text, turnTools]);

  if (message.role === "user") {
    return (
      <div className="ml-auto max-w-[88%] min-w-0 rounded-2xl rounded-br-sm bg-primary/10 px-4 py-3">
        <div data-message-surface="user" className="grid gap-1">
          <p className="text-xs font-semibold text-highlight">{t("You")}</p>
          <div className="whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">{message.text}</div>
        </div>
      </div>
    );
  }

  if (message.role === "assistant") {
    return (
      <div className="w-full min-w-0 py-2">
        <div data-message-surface="assistant" className="grid min-w-0 grid-cols-1 gap-1 text-sm leading-relaxed">
          <p className="flex items-center gap-2 font-semibold"><ArgusMark className="size-5" />Argus</p>
          <WorkbenchMarkdown>
            {message.text}
          </WorkbenchMarkdown>
        </div>
      </div>
    );
  }

  if (message.role === "reasoning") {
    if (!reasoningData) return null;
    const { toolById, segments, remainingTools } = reasoningData;
    return (
      <div className="w-full">
        <Disclosure label={t("Reasoning trace")} className="max-w-[78ch]">
          <div className="mt-2 space-y-2">
            {segments.length
              ? segments.map((seg, idx) => {
                  if (seg.kind === "markdown") {
                    return (
                      <div key={`md_${idx}`} className="break-words text-sm leading-relaxed text-muted-foreground">
                        <WorkbenchMarkdown>
                          {seg.text}
                        </WorkbenchMarkdown>
                      </div>
                    );
                  }
                  const msg = toolById.get(seg.toolId);
                  if (!msg) return null;
                  return <ToolBubble key={msg.id} message={msg} />;
                })
              : (
                  <div className="break-words text-sm leading-relaxed text-muted-foreground">
                    <WorkbenchMarkdown>
                      {message.text}
                    </WorkbenchMarkdown>
                  </div>
                )}
            {turnTools && turnTools.length
              ? remainingTools.map((t) => <ToolBubble key={t.id} message={t} />)
              : null}
          </div>
        </Disclosure>
      </div>
    );
  }

  if (message.role === "tool") {
    return <ToolBubble message={message} />;
  }

  return null;
}, areChatMessagePropsEqual);

function areChatMessagePropsEqual(
  prev: Readonly<{ message: ChatMessage; turnTools?: Array<Extract<ChatMessage, { role: "tool" }>> }>,
  next: Readonly<{ message: ChatMessage; turnTools?: Array<Extract<ChatMessage, { role: "tool" }>> }>
) {
  if (prev.message === next.message && prev.turnTools === next.turnTools) return true;
  if (prev.message.role !== next.message.role) return false;
  if (prev.message.id !== next.message.id) return false;
  if (prev.message.text !== next.message.text) return false;
  if (prev.message.role === "tool" && next.message.role === "tool" && prev.message.meta !== next.message.meta) return false;
  if ((prev.message as any).turnId !== (next.message as any).turnId) return false;
  if (prev.turnTools === next.turnTools) return true;
  if (!prev.turnTools || !next.turnTools || prev.turnTools.length !== next.turnTools.length) return false;
  for (let i = 0; i < prev.turnTools.length; i++) {
    if (prev.turnTools[i] !== next.turnTools[i]) return false;
  }
  return true;
}
