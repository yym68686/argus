"use client";

import { useT } from "@/lib/i18n";
import { Skeleton } from "@/components/console-primitives";
import { useId, useRef } from "react";
import {
  Archive, ArrowUp, ChevronDown, ChevronRight, Copy, MessageSquare, MoreHorizontal,
  Plus, RefreshCw, Search, SquarePen, Trash2, XCircle,
} from "lucide-react";

import { BorderBeam } from "@/components/magicui/border-beam";
import { Button, Input } from "@/components/argus-ui/controls";
import { SessionCleanup } from "@/components/argus-ui/session-cleanup";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

export interface SessionRow {
  sessionId?: string;
  containerId?: string;
  name?: string;
  status?: string;
}

export function canConnectSession(session: SessionRow) {
  return !!session.sessionId?.trim() && session.status !== "deleting" && session.status !== "disabled";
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
  onRetry: (sid: string) => void;
  onNewSession: () => void;
  onToggleSession: (sid: string) => void;
  onOpenThread: (sid: string, tid: string) => void;
  onNewThread: (sid: string) => void;
  onDeleteSession: (sid: string) => void;
  onArchiveThread: (sid: string, thread: ThreadRow) => void;
  onCopy: (value: string) => void;
}

export function WorkbenchHistory(props: HistoryProps) {
  const t = useT();
  const id = useId();
  const available = props.sessions.filter((session) => session.status !== "deleting");

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      <div className="grid min-w-0 gap-3 border-b pb-4">
        <Input value={props.query} onValueChange={props.onQueryChange} start={<Search aria-hidden />}
          aria-label={t("Filter sessions")} placeholder={t("Search sessions and threads")} clearLabel={t("Clear session filter")} spellCheck={false} />
        <div className="flex items-center gap-2">
          <Button variant="secondary" className="flex-1" disabled={!props.hasEndpoint || props.busy} onClick={props.onNewSession}
            data-open-chat><Plus aria-hidden />{t("New session")}</Button>
          <Button variant="ghost" size="icon" aria-label={t("Refresh sessions")}
            disabled={props.busy || !props.hasEndpoint} onClick={props.onRefresh}>
            <RefreshCw aria-hidden className={cn(props.busy && "motion-safe:animate-spin")} />
          </Button>
        </div>
      </div>

      <div className="min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain">
        <div className="p-1">
          <SessionCleanup sessions={props.sessions} />
          {props.sessionError ? <p className="break-words p-3 text-sm text-destructive" role="alert">{t(props.sessionError)}</p> : null}
          {props.totalSessions === null && !props.sessionError ? (
            <div role="status" aria-label={t("Loading sessions")} className="grid gap-3">
              {[0,1,2].map((key) => <div key={key} className="grid gap-2 p-2"><Skeleton className="h-5 w-40" /><Skeleton className="h-3 w-20" /></div>)}
            </div>
          ) : props.totalSessions !== null && available.length === 0 ? (
            <p className="p-3 text-sm text-muted-foreground">{props.query ? t("No sessions match the filter.") : t("No sessions.")}</p>
          ) : null}
          <ul className="grid gap-2">
            {available.map((session, index) => {
              const sid = session.sessionId ?? "";
              const current = sid === props.activeSessionId;
              const connectable = canConnectSession(session);
              const expanded = connectable && Boolean(props.expanded[sid]);
              const threads = props.threadsBySession[sid];
              const status = session.status === "disabled" ? t("Disabled")
                : session.status === "delete_failed" ? t("Deletion failed")
                : t(props.connections[sid]?.text || "Disconnected");
              const name = session.name?.trim() || sid || t("Unknown session");
              const subtree = `${id}-session-${index}`;
              return (
                <li key={sid || session.containerId || index} className={cn("grid min-w-0 gap-1 rounded-xl p-1", current && "bg-muted/60")}>
                  <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
                    <Button className="w-full justify-start! px-1! font-semibold text-foreground" variant="ghost"
                      disabled={!connectable} aria-expanded={expanded} aria-controls={subtree} onClick={() => props.onToggleSession(sid)}
                      title={name} icon={expanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />} iconPosition="start">
                      <span className="truncate">{name}</span>
                    </Button>
                    <DropdownMenu>
                      <DropdownMenuTrigger aria-label={t("Session menu for {0}", name)} disabled={!sid} className="action-icon size-8">
                        <MoreHorizontal aria-hidden="true" />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="app-menu">
                        <DropdownMenuItem onClick={() => props.onCopy(sid)}><Copy aria-hidden="true" /> {t("Copy session ID")}</DropdownMenuItem>
                        <DropdownMenuItem disabled={!connectable || !props.hasEndpoint || props.busy} data-open-chat onSelect={() => props.onNewThread(sid)}><SquarePen aria-hidden="true" /> {t("New thread")}</DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem disabled={props.busy} variant="destructive" onSelect={() => props.onDeleteSession(sid)}><Trash2 aria-hidden="true" /> {t("Delete session")}</DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                  <p className="flex min-w-0 items-center gap-1.5 pl-2 text-[11px] text-muted-foreground">
                    <span className={cn("size-1.5 shrink-0 rounded-full", connectable && props.connections[sid]?.ok ? "bg-positive" : "bg-muted-foreground")} />
                    {status}
                  </p>
                  <div id={subtree} hidden={!expanded} className="mt-2">
                    {expanded ? props.threadsError[sid] ? (
                      <div className="grid justify-items-start gap-2 p-2">
                        <p role="alert" className="text-xs text-destructive">{t(props.threadsError[sid] || "")}</p>
                        <Button size="sm" variant="secondary" disabled={props.threadsBusy[sid]} onClick={() => props.onRetry(sid)}>{t("Retry")}</Button>
                      </div>
                    ) : !threads || props.threadsBusy[sid] && !threads.length ? (
                      <div role="status" aria-label={t("Loading threads")} className="ml-3 grid gap-2"><Skeleton className="h-8 w-36" /><Skeleton className="h-8 w-44" /></div>
                    ) : threads.length === 0 ? (
                      <p className="px-2 text-xs text-muted-foreground">{t("No threads.")}</p>
                    ) : (
                      <ul className="ml-2 grid min-w-0 gap-1 border-l pl-2">
                        {threads.map((thread) => {
                          const selected = current && props.activeThreads[sid] === thread.id;
                          const title = thread.preview.trim() || t("Untitled thread");
                          const running = props.isThreadRunning(sid, thread.id);
                          return (
                            <li key={thread.id} className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-2">
                              <Button variant="ghost" aria-pressed={selected} title={title} data-open-chat
                                className="w-full justify-start! px-2! text-[13px] aria-pressed:bg-primary/10 aria-pressed:text-highlight" onClick={() => {
                                  props.onOpenThread(sid, thread.id);
                                }}>
                                <MessageSquare aria-hidden className="size-3.5" />
                                {running ? <span className="inline-block size-1.5 shrink-0 rounded-full bg-positive" aria-label={t("Running")} /> : null}
                                <span className="truncate">{title}</span>
                              </Button>
                              <DropdownMenu>
                                <DropdownMenuTrigger aria-label={t("Thread menu for {0}", title)} className="action-icon size-8">
                                  <MoreHorizontal aria-hidden="true" />
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end" className="app-menu">
                                  <DropdownMenuItem onClick={() => props.onCopy(thread.id)}><Copy aria-hidden="true" /> {t("Copy thread ID")}</DropdownMenuItem>
                                  <DropdownMenuItem onClick={() => props.onArchiveThread(sid, thread)}><Archive aria-hidden="true" /> {t("Archive thread")}</DropdownMenuItem>
                                </DropdownMenuContent>
                              </DropdownMenu>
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
  prompt, onPromptChange, onSend, onStop, stopDisabled, disabled,
}: {
  prompt: string;
  onPromptChange: (prompt: string) => void;
  onSend: () => void;
  onStop?: () => void;
  stopDisabled?: boolean;
  disabled?: boolean;
}) {
  const t = useT();
  const composing = useRef(false);
  return (
    <form className="mx-auto grid w-full max-w-4xl gap-2 px-3 pb-3 sm:px-6 sm:pb-5" onSubmit={(event) => {
      event.preventDefault();
      if (!disabled && !composing.current && prompt.trim()) onSend();
    }}>
      <div className="relative grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2 overflow-hidden rounded-2xl border border-input bg-canvas p-2.5 focus-within:border-primary/80 focus-within:ring-2 focus-within:ring-primary/10">
        {onStop && <BorderBeam colorFrom="#fbb580" colorTo="#fe7541" />}
        <textarea className="max-h-[30dvh] min-h-10 w-full min-w-0 resize-none bg-transparent p-1.5 text-base leading-relaxed outline-none [field-sizing:content] md:text-sm" aria-label={t("Message Argus")} placeholder={t("Message Argus…")} rows={2}
          value={prompt} onChange={(event) => onPromptChange(event.target.value)}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            event.preventDefault();
            if (!disabled && prompt.trim()) onSend();
          }} />
        <div className="flex flex-wrap justify-end gap-1.5">
          {onStop ? <Button type="button" size="icon" variant="destructive" aria-label={t("Stop")}
            onClick={onStop} disabled={stopDisabled}><XCircle aria-hidden /></Button> : null}
          <Button type="submit" size="icon" className="rounded-xl" disabled={disabled || !prompt.trim()} aria-label={t("Send")}>
            <ArrowUp className="size-5" aria-hidden />
          </Button>
        </div>
      </div>
      <div className="hidden flex-wrap justify-between gap-2 px-1 text-xs text-muted-foreground sm:flex [@media(max-height:560px)]:hidden">
        <span>{t("Shift + Enter for a new line")}</span>
        {prompt.trim().length ? <span>{prompt.trim().length} {t("chars")}</span> : null}
      </div>
    </form>
  );
}
