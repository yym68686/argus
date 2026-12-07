"use client";

import * as React from "react";
import { Check, Copy, Link2, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "@/components/argus-ui/notifications";

import { FormDialog } from "@/components/argus-ui/form-dialog";
import { RecordRow } from "@/components/argus-ui/record-menu";
import { useConfirmDialog } from "@/components/confirm-dialog";
import { useAuth } from "@/components/admin-gate";
import { Badge, EmptyState, Fact, InlineError, ContentSection } from "@/components/console-primitives";
import { ConsoleShell } from "@/components/console-shell";
import { Button, Input } from "@/components/argus-ui/controls";
import type { AdminAgentEntry } from "@/lib/admin";
import { formatWhen } from "@/lib/format";
import { useGatewayWsUrlState } from "@/lib/gateway";
import {
  activateMyAgent,
  createMyAgent,
  deleteMyAgent,
  fetchMyAgentConnection,
  fetchMyAgents,
  renameMyAgent,
  retryMyAgent,
  setMyAgentModel,
  type SelfAgentConnectionResponse,
  type SelfAgentsResponse,
} from "@/lib/self";
import { cn } from "@/lib/utils";

function agentBadgeTone(agent: { isDefault?: boolean; agentId?: string | null }, currentAgentId?: string | null): "primary" | "success" | "default" {
  if (agent.agentId && currentAgentId && agent.agentId === currentAgentId) return "primary";
  if (agent.isDefault) return "success";
  return "default";
}

function agentProvisioningState(agent: { provisioningState?: string | null }): "pending" | "ready" | "failed" {
  const normalized = String(agent.provisioningState || "").trim().toLowerCase();
  if (normalized === "pending" || normalized === "failed") return normalized;
  return "ready";
}

function agentProvisioningTone(agent: { provisioningState?: string | null }): "warning" | "success" | "default" {
  const state = agentProvisioningState(agent);
  if (state === "pending") return "warning";
  if (state === "failed") return "default";
  return "success";
}

function agentProvisioningLabel(agent: { provisioningState?: string | null }): string {
  const state = agentProvisioningState(agent);
  if (state === "pending") return "provisioning";
  if (state === "failed") return "failed";
  return "ready";
}

function agentIsReady(agent: { provisioningState?: string | null }): boolean {
  return agentProvisioningState(agent) === "ready";
}

function agentProvisioningToast(state: SelfAgentsResponse, fallback = "Agent updated"): string {
  const agent = state.agent;
  if (!agent) return fallback;
  const status = agentProvisioningState(agent);
  if (status === "pending") return "Agent provisioning started";
  if (status === "failed") return "Agent provisioning failed";
  return state.created === false ? "Agent already exists" : fallback;
}

export default function AgentsPage() {
  const { user } = useAuth();
  const { confirm, confirmDialog } = useConfirmDialog();
  const [wsUrl] = useGatewayWsUrlState();
  const [agentsState, setAgentsState] = React.useState<SelfAgentsResponse | null>(null);
  const [connection, setConnection] = React.useState<SelfAgentConnectionResponse | null>(null);
  const [selectedAgentId, setSelectedAgentId] = React.useState("");
  const selectedAgentIdRef = React.useRef("");
  const detailTrigger = React.useRef<HTMLButtonElement | null>(null);
  const refreshTrigger = React.useRef<HTMLButtonElement>(null);
  const [createName, setCreateName] = React.useState("");
  const [renameName, setRenameName] = React.useState("");
  const [modelDraft, setModelDraft] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const agents = React.useMemo(() => agentsState?.agents ?? [], [agentsState?.agents]);

  const selectedAgent = agents.find((agent) => agent.agentId === selectedAgentId);
  const selectedAgentIsOwner = Boolean(selectedAgent?.isOwner);

  const closeAgent = React.useCallback(() => {
    selectedAgentIdRef.current = "";
    setSelectedAgentId("");
    setRenameName("");
    setModelDraft("");
    setConnection(null);
  }, [setRenameName, setModelDraft]);

  function openAgent(agent: AdminAgentEntry, trigger: HTMLButtonElement | null) {
    detailTrigger.current = trigger;
    selectedAgentIdRef.current = agent.agentId;
    setSelectedAgentId(agent.agentId);
    setRenameName(agent.shortName ?? "");
    setModelDraft(agent.model ?? "");
    setError(null);
  }

  const applyAgents = React.useCallback((nextState: SelfAgentsResponse, updatedAgentId?: string) => {
    setAgentsState(nextState);
    if (!selectedAgentIdRef.current) return;
    const agent = nextState.agents.find((item) => item.agentId === selectedAgentIdRef.current);
    if (!agent) {
      closeAgent();
    } else if (agent.agentId === updatedAgentId) {
      setRenameName(agent.shortName ?? "");
      setModelDraft(agent.model ?? "");
    }
  }, [closeAgent, setRenameName, setModelDraft]);

  const copyText = React.useCallback((text: string, label: string) => {
    if (!text.trim()) return;
    void navigator.clipboard.writeText(text).then(
      () => toast.success(`${label} copied`),
      () => toast.error("Copy failed")
    );
  }, []);

  const refresh = React.useCallback(async (opts?: { notify?: boolean }) => {
    if (!wsUrl.trim()) return;
    setLoading(true);
    setError(null);
    try {
      const result = await fetchMyAgents(wsUrl);
      applyAgents(result);
      if (opts?.notify) {
        toast.success("Refreshed");
      }
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      if (opts?.notify) {
        toast.error(message);
      }
    } finally {
      setLoading(false);
    }
  }, [applyAgents, wsUrl]);

  React.useEffect(() => {
    if (!wsUrl.trim()) return;
    const run = async () => {
      await Promise.resolve();
      await refresh({ notify: false });
    };
    void run();
  }, [refresh, wsUrl]);

  React.useEffect(() => {
    if (!wsUrl.trim()) return;
    if (!agents.some((agent) => agentProvisioningState(agent) === "pending")) return;
    const timer = window.setTimeout(() => {
      void refresh({ notify: false });
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [agents, refresh, wsUrl]);

  const createAgent = React.useCallback(async () => {
    if (!wsUrl.trim()) return;
    if (!createName.trim()) {
      toast.error("Agent name is required");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await createMyAgent(wsUrl, { name: createName });
      applyAgents(result);
      setCreateName("");
      toast.success(agentProvisioningToast(result, "Agent created"));
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }, [applyAgents, createName, setCreateName, wsUrl]);

  const retryAgent = React.useCallback(async () => {
    if (!selectedAgent || !wsUrl.trim()) return;
    if (!selectedAgent.isOwner) return;
    setSaving(true);
    setError(null);
    try {
      const result = await retryMyAgent(wsUrl, selectedAgent.agentId);
      applyAgents(result, selectedAgent.agentId);
      setConnection((current) => (current?.agentId === selectedAgent.agentId ? null : current));
      toast.success(agentProvisioningToast(result, "Agent provisioning started"));
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }, [applyAgents, selectedAgent, wsUrl]);

  const activateAgent = React.useCallback(async () => {
    if (!selectedAgent || !wsUrl.trim()) return;
    if (selectedAgent.agentId === agentsState?.currentAgentId) return;
    setSaving(true);
    setError(null);
    try {
      const result = await activateMyAgent(wsUrl, selectedAgent.agentId);
      applyAgents(result, selectedAgent.agentId);
      toast.success("Current agent updated");
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }, [agentsState?.currentAgentId, applyAgents, selectedAgent, wsUrl]);

  const saveRename = React.useCallback(async () => {
    if (!selectedAgent || !wsUrl.trim()) return;
    if (!selectedAgent.isOwner) return;
    if (!renameName.trim()) {
      toast.error("Agent name is required");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await renameMyAgent(wsUrl, selectedAgent.agentId, { name: renameName });
      applyAgents(result, result.agent?.agentId ?? selectedAgent.agentId);
      toast.success("Agent renamed");
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }, [applyAgents, renameName, selectedAgent, wsUrl]);

  const saveModel = React.useCallback(async () => {
    if (!selectedAgent || !wsUrl.trim()) return;
    if (!selectedAgent.isOwner) return;
    if (!modelDraft.trim()) {
      toast.error("Model is required");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await setMyAgentModel(wsUrl, selectedAgent.agentId, { model: modelDraft });
      applyAgents(result, selectedAgent.agentId);
      toast.success("Model updated");
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }, [applyAgents, modelDraft, selectedAgent, wsUrl]);

  const removeAgent = React.useCallback(async (trigger: HTMLElement) => {
    if (!selectedAgent || !wsUrl.trim()) return;
    if (!selectedAgent.isOwner) return;
    const label = selectedAgent.shortName || selectedAgent.agentId;
    const confirmed = await confirm({
      title: "Delete agent?",
      body: `Delete ${label}? Its dedicated session binding and connection details will be removed.`,
      confirmLabel: "Delete agent",
      tone: "destructive",
    }, trigger);
    if (!confirmed) return;
    setSaving(true);
    setError(null);
    try {
      const result = await deleteMyAgent(wsUrl, selectedAgent.agentId);
      applyAgents(result);
      setConnection((current) => (current?.agentId === selectedAgent.agentId ? null : current));
      toast.success("Agent deleted");
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }, [applyAgents, confirm, selectedAgent, wsUrl]);

  const loadConnection = React.useCallback(async () => {
    if (!selectedAgent || !wsUrl.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const result = await fetchMyAgentConnection(wsUrl, selectedAgent.agentId, {
        wait: true,
        timeoutMs: 30000,
      });
      setConnection(result);
      toast.success("Connection info generated");
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }, [selectedAgent, wsUrl]);

  if (!user) return null;

  return (
    <ConsoleShell
      title="Agents"
      actions={
        <Button ref={refreshTrigger} type="button" variant="secondary" disabled={loading} onClick={() => void refresh({ notify: true })}>
          <RefreshCw className={cn("h-4 w-4", loading ? "animate-spin" : null)} />
          Refresh
        </Button>
      }
    >
      {error && !selectedAgent ? <InlineError message={error} /> : null}

      <div className="grid gap-4">
        <ContentSection title={user.email || user.username || `User ${user.userId}`} >
          <div className="grid gap-3 min-w-0 @lg:grid-cols-2 @3xl:grid-cols-3">
            <Fact label="Current" value={agentsState?.currentAgent?.shortName || agentsState?.currentAgentId || "—"} />
            <Fact label="Session" value={agentsState?.currentSessionId || "—"} mono />
            <Fact label="Agents" value={String(agents.length)} />
            <Fact label="Sessions" value={String(agentsState?.counts.sessions ?? 0)} />
            <Fact label="Limit" value={String(agentsState?.limits.maxAgents ?? "—")} />
          </div>
        </ContentSection>

        <div className="grid gap-6">
          <section className="space-y-4">
            <ContentSection title="Agents">
              {agents.length ? (
                <ul className="grid gap-2">
                  {agents.map((agent) => {
                    const current = agentsState?.currentAgentId === agent.agentId;
                    return (
                      <RecordRow key={agent.agentId} label={agent.shortName || agent.agentId} id={agent.agentId}
                        onView={(trigger) => openAgent(agent, trigger)}>
                          <Badge tone={agentBadgeTone(agent, agentsState?.currentAgentId)}>{current ? "current" : agent.isDefault ? "main" : "agent"}</Badge>
                            {!agent.isOwner ? <Badge tone="default">shared</Badge> : null}
                            <Badge tone={agentProvisioningTone(agent)}>{agentProvisioningLabel(agent)}</Badge>
                          {agent.sessionId ? <Badge tone="default">{agent.sessionId}</Badge> : null}
                          {agent.model ? <Badge tone="default">{agent.model}</Badge> : null}
                      </RecordRow>
                    );
                  })}
                </ul>
              ) : (
                <EmptyState title="No agents" />
              )}
            </ContentSection>

            <ContentSection title="New agent">
              <div className="grid items-end gap-3 @lg:grid-cols-[minmax(0,1fr)_auto]">
                <Input value={createName} onValueChange={setCreateName} placeholder="agent name" />
                <Button type="button" disabled={loading || saving} onClick={() => void createAgent()}>
                  <Plus className="h-4 w-4" />
                  Create
                </Button>
              </div>
            </ContentSection>
          </section>

        </div>
      </div>

      <FormDialog
        title={selectedAgent?.shortName || selectedAgent?.agentId || "Agent details"}
        open={Boolean(selectedAgent)}
        onOpenChange={(open) => { if (!open) closeAgent(); }}
        finalFocus={() => detailTrigger.current?.isConnected ? detailTrigger.current : refreshTrigger.current}
        busy={saving}
        wide
      >
        {selectedAgent ? (
          <div className="space-y-6">
            {error ? <InlineError message={error} /> : null}
            <ContentSection
              title="Overview"
              action={
                  <div className="flex flex-wrap items-center gap-3">
                    {selectedAgent.agentId !== agentsState?.currentAgentId ? (
                      <Button
                        type="button"
                        size="sm"
                        disabled={loading || saving || !agentIsReady(selectedAgent)}
                        onClick={() => void activateAgent()}
                      >
                        <Check className="h-4 w-4" />
                        Use
                      </Button>
                    ) : null}
                    {selectedAgentIsOwner && agentProvisioningState(selectedAgent) === "failed" ? (
                      <Button type="button" size="sm" disabled={loading || saving} onClick={() => void retryAgent()}>
                        <RefreshCw className="h-4 w-4" />
                        Retry
                      </Button>
                    ) : null}
                    <Button type="button" size="sm" variant="secondary" disabled={loading || saving} onClick={() => void loadConnection()}>
                      <Link2 className="h-4 w-4" />
                      {agentProvisioningState(selectedAgent) === "pending" ? "Wait for ready" : "Connection"}
                    </Button>
                    {selectedAgentIsOwner && !selectedAgent.isDefault ? (
                      <Button type="button" size="sm" variant="destructive" disabled={loading || saving} onClick={(event) => void removeAgent(event.currentTarget)}>
                        <Trash2 className="h-4 w-4" />
                        Delete
                      </Button>
                    ) : null}
                  </div>
              }
            >
                <div className="grid gap-4">
                  <div className="flex flex-wrap items-center gap-3">
                    <Badge tone={agentProvisioningTone(selectedAgent)}>
                      {agentProvisioningLabel(selectedAgent)}
                    </Badge>
                    {!selectedAgent.isOwner ? <Badge tone="default">shared</Badge> : null}
                    {selectedAgent.isDefault ? <Badge tone="success">main</Badge> : null}
                    {selectedAgent.agentId === agentsState?.currentAgentId ? <Badge tone="primary">current</Badge> : null}
                  </div>

                  {agentProvisioningState(selectedAgent) === "pending" ? (
                    <div className="border-l-2 border-amber-500 py-2 pl-3 text-sm text-amber-800 dark:text-amber-300">
                      Provisioning is still running. You can wait for the connection endpoint, or refresh again in a few seconds.
                    </div>
                  ) : null}

                  {agentProvisioningState(selectedAgent) === "failed" ? (
                    <InlineError message={selectedAgent.provisioningError || "Provisioning failed"} />
                  ) : null}

                  {selectedAgentIsOwner && !selectedAgent.isDefault ? (
                    <div className="grid gap-2 @lg:grid-cols-[minmax(0,1fr)_auto]">
                      <Input value={renameName} onValueChange={setRenameName} placeholder="agent name" />
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={loading || saving || !renameName.trim() || agentProvisioningState(selectedAgent) === "pending"}
                        onClick={() => void saveRename()}
                      >
                        <Pencil className="h-4 w-4" />
                        Rename
                      </Button>
                    </div>
                  ) : null}

                  {selectedAgentIsOwner ? (
                    <div className="grid gap-2 @lg:grid-cols-[minmax(0,1fr)_auto]">
                      <Input value={modelDraft} onValueChange={setModelDraft} placeholder="model" />
                      <Button type="button" variant="secondary" disabled={loading || saving || !modelDraft.trim()} onClick={() => void saveModel()}>
                        Save model
                      </Button>
                    </div>
                  ) : (
                    <Fact label="Model" value={selectedAgent.model || "—"} mono />
                  )}

                  {agentsState?.availableModels?.length ? (
                    <div className="flex flex-wrap items-center gap-3">
                      {agentsState.availableModels.map((model) => (
                        <Badge key={model} tone={model === selectedAgent.model ? "primary" : "default"}>
                          {model}
                        </Badge>
                      ))}
                    </div>
                  ) : null}

                  <div className="grid gap-3 min-w-0 @lg:grid-cols-2">
                    <Fact label="ID" value={selectedAgent.agentId} mono />
                    <Fact label="Session" value={selectedAgent.sessionId || "—"} mono />
                    <Fact label="Workspace" value={selectedAgent.workspaceHostPath || "—"} mono />
                    <Fact label="Created" value={formatWhen(selectedAgent.createdAtMs)} />
                    <Fact label="Provisioning" value={agentProvisioningLabel(selectedAgent)} />
                    <Fact label="Updated" value={formatWhen(selectedAgent.provisioningUpdatedAtMs || selectedAgent.lastReadyAtMs)} />
                  </div>
                </div>
            </ContentSection>

            <ContentSection title="Connection info">
              {connection?.agentId === selectedAgent.agentId ? (
                <div className="grid gap-4">
                  <div className="grid gap-3 min-w-0 @lg:grid-cols-2">
                    <Fact label="Gateway" value={connection.gatewayBaseUrl || "—"} mono />
                    <Fact label="Provider" value={connection.provider || "—"} />
                    <Fact label="Session" value={connection.sessionId} mono />
                    <Fact label="Model" value={connection.model || "—"} mono />
                  </div>

                  <ConnectionRow label="WebSocket" value={connection.ws.url} onCopy={() => copyText(connection.ws.url, "WebSocket URL")} />
                  {connection.mcp?.token ? (
                    <ConnectionRow label="MCP token" value={connection.mcp.token} onCopy={() => copyText(connection.mcp?.token || "", "MCP token")} />
                  ) : null}
                  {connection.node?.token ? (
                    <ConnectionRow label="Node token" value={connection.node.token} onCopy={() => copyText(connection.node?.token || "", "Node token")} />
                  ) : null}
                  {connection.openai?.token ? (
                    <ConnectionRow label="OpenAI token" value={connection.openai.token} onCopy={() => copyText(connection.openai?.token || "", "OpenAI token")} />
                  ) : null}
                  {connection.openai?.url ? (
                    <ConnectionRow label="Responses URL" value={connection.openai.url} onCopy={() => copyText(connection.openai?.url || "", "Responses URL")} />
                  ) : null}
                </div>
              ) : (
                <div className="grid gap-3 min-w-0 @lg:grid-cols-2">
                  <div className="border-l-2 border-black/10 px-3 py-2 text-sm text-neutral-600 dark:border-white/10 dark:text-neutral-400">
                    {agentProvisioningState(selectedAgent) === "failed"
                      ? "Provisioning failed. Retry the agent before generating connection details."
                      : agentProvisioningState(selectedAgent) === "pending"
                        ? "Provisioning is still running. Generate will wait briefly for the agent to become ready."
                        : "Generate session-scoped connection details for this agent."}
                  </div>
                  <Button type="button" variant="secondary" disabled={loading || saving} onClick={() => void loadConnection()}>
                    <Link2 className="h-4 w-4" />
                    {agentProvisioningState(selectedAgent) === "pending" ? "Wait and generate" : "Generate"}
                  </Button>
                </div>
              )}
            </ContentSection>
          </div>
        ) : null}
      </FormDialog>
      {confirmDialog}
    </ConsoleShell>
  );
}

function ConnectionRow({ label, value, onCopy }: { label: string; value: string; onCopy: () => void }) {
  return (
    <div className="grid gap-2 @xl:grid-cols-[8rem_minmax(0,1fr)_auto] @xl:items-center border-b border-black/10 py-3 dark:border-white/10">
      <div className="text-xs font-medium uppercase tracking-[0.12em] text-neutral-600 dark:text-neutral-400">{label}</div>
      <code className="break-all font-mono text-xs text-neutral-900 dark:text-white">{value}</code>
      <Button type="button" size="sm" variant="secondary" onClick={onCopy}>
        <Copy className="h-4 w-4" />
        Copy
      </Button>
    </div>
  );
}
