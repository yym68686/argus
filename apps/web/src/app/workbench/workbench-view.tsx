"use client";

import { useId, useRef } from "react";
import {
  Archive, ArrowUp, ChevronDown, ChevronRight, Copy, MoreHorizontal,
  Plus, RefreshCw, Search, SquarePen, Trash2, XCircle,
} from "lucide-react";

import { Button, Input } from "@/components/argus-ui/controls";
import {
  GlassDropdownMenu, GlassDropdownMenuContent, GlassDropdownMenuItem,
  GlassDropdownMenuSeparator, GlassDropdownMenuTrigger,
} from "@/components/liquid-glass/glass-dropdown-menu";
import { cn } from "@/lib/utils";

export interface SessionRow {
  sessionId?: string;
  containerId?: string;
  name?: string;
  status?: string;
}

export interface ThreadRow {
  id: string;
  preview: string;
  modelProvider?: string;
  createdAt?: number;
  updatedAt?: number;
  path?: string;
}

type ConnectionStatus = { ok: boolean; text: string };

interface HistoryProps {
  query: string;
  onQueryChange: (query: string) => void;
  sessions: SessionRow[];
  totalSessions: number | null;
  connectedSessions: number;
  totalThreads: number;
  sessionError: string | null;
  busy: boolean;
  hasEndpoint: boolean;
  activeSessionId: string | null;
  activeThreads: Record<string, string | null>;
  expanded: Record<string, boolean>;
  connections: Record<string, ConnectionStatus>;
  threadsBySession: Record<string, ThreadRow[] | null>;
  threadsBusy: Record<string, boolean>;
  threadsError: Record<string, string | null>;
  isThreadRunning: (sid: string, tid: string) => boolean;
  onRefresh: () => void;
  onNewSession: () => void;
  onToggleSession: (sid: string) => void;
  onOpenThread: (sid: string, tid: string) => void;
  onNewThread: (sid: string) => void;
  onDeleteSession: (sid: string) => void;
  onArchiveThread: (sid: string, thread: ThreadRow) => void;
  onCopy: (value: string) => void;
}

export function WorkbenchHistory(props: HistoryProps) {
  const id = useId();

  return (
    <div className="grid min-w-0 gap-3">
      <div className="grid gap-3 border-b border-black/10 pb-3 dark:border-white/10">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Input value={props.query} onValueChange={props.onQueryChange} start={<Search aria-hidden="true" />}
            aria-label="Filter sessions" placeholder="Filter sessions…" clearLabel="Clear session filter" spellCheck={false}
            className="@lg:max-w-sm" />
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" aria-label="Refresh sessions"
              disabled={props.busy || !props.hasEndpoint} onClick={props.onRefresh}>
              <RefreshCw aria-hidden="true" className={cn(props.busy && "motion-safe:animate-spin")} />
              Refresh sessions
            </Button>
            <Button aria-label="New session" disabled={!props.hasEndpoint || props.busy} onClick={props.onNewSession}
              icon={<Plus aria-hidden="true" />} iconPosition="start">New session</Button>
          </div>
        </div>
        <p className="text-xs text-neutral-600 dark:text-neutral-400">{props.connectedSessions} connected · {props.totalSessions ?? "—"} sessions · {props.totalThreads} threads</p>
      </div>

      <div className="grid min-w-0 gap-3">
        <div className="max-h-[45dvh] overflow-auto">
          {props.sessionError ? <p className="break-words p-3 text-sm text-red-700 dark:text-red-300" role="alert">{props.sessionError}</p> : null}
          {props.totalSessions === null && !props.sessionError ? (
            <p role="status" className="p-3 text-sm text-neutral-600 dark:text-neutral-400">Loading sessions…</p>
          ) : props.totalSessions !== null && props.sessions.length === 0 ? (
            <p className="p-3 text-sm text-neutral-600 dark:text-neutral-400">{props.query ? "No sessions match the filter." : "No sessions."}</p>
          ) : null}
          <ul className="grid gap-2">
            {props.sessions.map((session, index) => {
              const sid = session.sessionId ?? "";
              const current = sid === props.activeSessionId;
              const expanded = Boolean(props.expanded[sid]);
              const threads = props.threadsBySession[sid];
              const status = props.connections[sid]?.text ?? "disconnected";
              const name = session.name?.trim() || sid || "Unknown session";
              const subtree = `${id}-session-${index}`;
              return (
                <li key={sid || session.containerId || index} className={cn("grid gap-2 border-b border-black/10 py-3 dark:border-white/10", current && "border-l-2 border-blue-600 pl-3 dark:border-blue-400")}>
                  <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
                    <Button className="w-full justify-start! px-3!" variant={current ? "secondary" : "ghost"}
                      disabled={!sid} aria-expanded={expanded} aria-controls={subtree} onClick={() => props.onToggleSession(sid)}
                      title={name} icon={expanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />} iconPosition="start">
                      <span className="truncate">{name}</span>
                    </Button>
                    <GlassDropdownMenu>
                      <GlassDropdownMenuTrigger aria-label={`Session menu for ${name}`} disabled={!sid} className="w-10 px-0!">
                        <MoreHorizontal aria-hidden="true" />
                      </GlassDropdownMenuTrigger>
                      <GlassDropdownMenuContent align="end">
                        <GlassDropdownMenuItem onClick={() => props.onCopy(sid)}><Copy aria-hidden="true" /> Copy session ID</GlassDropdownMenuItem>
                        <GlassDropdownMenuItem disabled={!props.hasEndpoint} onClick={() => props.onNewThread(sid)}><SquarePen aria-hidden="true" /> New thread</GlassDropdownMenuItem>
                        <GlassDropdownMenuSeparator />
                        <GlassDropdownMenuItem disabled={props.busy} onClick={() => props.onDeleteSession(sid)}><Trash2 aria-hidden="true" /> Delete session</GlassDropdownMenuItem>
                      </GlassDropdownMenuContent>
                    </GlassDropdownMenu>
                  </div>
                  <p className="px-2 pt-1.5 text-xs text-neutral-600 dark:text-neutral-400">
                    {status}
                  </p>
                  <div id={subtree} hidden={!expanded} className="mt-2">
                    {expanded ? props.threadsError[sid] ? (
                      <p role="alert" className="break-words px-2 text-xs text-red-700 dark:text-red-300">{props.threadsError[sid]}</p>
                    ) : !threads || props.threadsBusy[sid] && !threads.length ? (
                      <p role="status" className="px-2 text-xs text-neutral-600 dark:text-neutral-400">Loading threads…</p>
                    ) : threads.length === 0 ? (
                      <p className="px-2 text-xs text-neutral-600 dark:text-neutral-400">No threads.</p>
                    ) : (
                      <ul className="grid gap-2 border-l border-black/10 pl-2 dark:border-white/10">
                        {threads.map((thread) => {
                          const selected = props.activeThreads[sid] === thread.id;
                          const title = thread.preview.trim() || "Untitled thread";
                          const running = props.isThreadRunning(sid, thread.id);
                          return (
                            <li key={thread.id} className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-2">
                              <Button variant={selected ? "secondary" : "ghost"} aria-pressed={selected} title={title}
                                className="w-full justify-start! px-3!" onClick={() => {
                                  props.onOpenThread(sid, thread.id);
                                }}>
                                {running ? <span className="inline-block size-1.5 rounded-full bg-neutral-400 data-[state=ok]:bg-green-600 dark:data-[state=ok]:bg-green-400 data-[state=warn]:bg-amber-500 shrink-0" data-state="ok" aria-label="Running" /> : null}
                                <span className="truncate">{title}</span>
                              </Button>
                              <GlassDropdownMenu>
                                <GlassDropdownMenuTrigger aria-label={`Thread menu for ${title}`} className="w-10 px-0!">
                                  <MoreHorizontal aria-hidden="true" />
                                </GlassDropdownMenuTrigger>
                                <GlassDropdownMenuContent align="end">
                                  <GlassDropdownMenuItem onClick={() => props.onCopy(thread.id)}><Copy aria-hidden="true" /> Copy thread ID</GlassDropdownMenuItem>
                                  <GlassDropdownMenuItem onClick={() => props.onArchiveThread(sid, thread)}><Archive aria-hidden="true" /> Archive thread</GlassDropdownMenuItem>
                                </GlassDropdownMenuContent>
                              </GlassDropdownMenu>
                            </li>
                          );
                        })}
                      </ul>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </div>
  );
}

export function ChatComposer({
  prompt, onPromptChange, onSend, onStop, stopDisabled,
}: {
  prompt: string;
  onPromptChange: (prompt: string) => void;
  onSend: () => void;
  onStop?: () => void;
  stopDisabled?: boolean;
}) {
  const composing = useRef(false);
  return (
    <form className="mx-auto grid w-full max-w-5xl gap-2" onSubmit={(event) => {
      event.preventDefault();
      if (!composing.current && prompt.trim()) onSend();
    }}>
      <div className="grid gap-2">
        <textarea className="argus-multiline-editor min-h-10 w-full resize-y p-2 text-base" aria-label="Message Argus" placeholder="Message Argus…" rows={2}
          value={prompt} onChange={(event) => onPromptChange(event.target.value)}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            event.preventDefault();
            if (prompt.trim()) onSend();
          }} />
        <div className="flex flex-wrap justify-end gap-2">
          {onStop ? <Button type="button" variant="destructive" aria-label="Stop"
            onClick={onStop} disabled={stopDisabled}><XCircle aria-hidden="true" /> Stop</Button> : null}
          <Button type="submit" disabled={!prompt.trim()} aria-label="Send">
            <ArrowUp aria-hidden="true" /> Send
          </Button>
        </div>
      </div>
      <div className="flex flex-wrap justify-between gap-2 px-1 text-xs text-neutral-600 dark:text-neutral-400">
        <span>Shift + Enter for a new line</span>
        {prompt.trim().length ? <span>{prompt.trim().length} chars</span> : null}
      </div>
    </form>
  );
}
