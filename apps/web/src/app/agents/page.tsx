"use client";

import * as React from "react";
import { Bot, Check, Copy, Cpu, Eye, EyeOff, Link2, Pencil, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import { copyText } from "@/components/argus-ui/clipboard";
import { toast } from "@/components/argus-ui/notifications";

import { FormDialog } from "@/components/argus-ui/form-dialog";
import { RecordMenu } from "@/components/argus-ui/record-menu";
import { MagicCard } from "@/components/magicui/magic-card";
import { BorderBeam } from "@/components/magicui/border-beam";
import { useConfirmDialog } from "@/components/confirm-dialog";
import { useAuth } from "@/components/admin-gate";
import { Badge, EmptyState, Fact, InlineError, ContentSection, Skeleton } from "@/components/console-primitives";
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
import { agentMutationToast, agentProvisioningLabel, agentProvisioningState, agentProvisioningTone } from "@/lib/agents";
import { cn } from "@/lib/utils";

function agentIsReady(agent: { provisioningState?: string | null }): boolean {
  return agentProvisioningState(agent) === "ready";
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
  const [loading, setLoading] = React.useState(true);
  const [query, setQuery] = React.useState("");
  const [creating, setCreating] = React.useState(false);
  const createTrigger = React.useRef<HTMLButtonElement>(null);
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
  }, [applyAgents, wsUrl, setError]);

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
    if (saving || loading || !agents.some((agent) => agentProvisioningState(agent) === "pending")) return;
    const timer = window.setTimeout(() => {
      void refresh({ notify: false });
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [agents, refresh, wsUrl, loading, saving]);

  async function createAgent() {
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
      setCreating(false);
      toast.success(agentMutationToast(result.agent, result.created, "Agent created"));
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }

  async function retryAgent() {
    if (!selectedAgent || !wsUrl.trim()) return;
    if (!selectedAgent.isOwner) return;
    setSaving(true);
    setError(null);
    try {
      const result = await retryMyAgent(wsUrl, selectedAgent.agentId);
      applyAgents(result, selectedAgent.agentId);
      setConnection((current) => (current?.agentId === selectedAgent.agentId ? null : current));
      toast.success(agentMutationToast(result.agent, result.created, "Agent provisioning started"));
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }

  async function activateAgent() {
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
  }

  async function saveRename() {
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
  }

  async function saveModel() {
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
  }

  async function removeAgent(trigger: HTMLElement) {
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
  }

  async function loadConnection() {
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
  }

  if (!user) return null;

  const search = query.trim().toLowerCase();
  const matches = agents.filter((agent) => !search || [agent.shortName, agent.model, agent.agentId, agent.sessionId]
    .some((value) => value?.toLowerCase().includes(search)));

  return (
    <ConsoleShell title="Agents" actions={
      <div className="flex flex-wrap gap-2">
        <Button ref={refreshTrigger} variant="secondary" disabled={loading || saving} onClick={() => void refresh({ notify: true })}>
          <RefreshCw className={cn(loading && "motion-safe:animate-spin")} /> Refresh
        </Button>
        <Button ref={createTrigger} aria-haspopup="dialog" onClick={() => { setCreating(true); setError(null); }}><Plus />New agent</Button>
      </div>
    }>
      {error && !selectedAgent && !creating && <InlineError message={error} />}
      <div className="panel flex min-w-0 flex-wrap items-center justify-between gap-5 p-4 @2xl:p-5">
        <div className="flex min-w-0 flex-wrap gap-x-8 gap-y-3">
          <Fact label="Current agent" value={agentsState?.currentAgent?.shortName || agentsState?.currentAgentId || "—"} />
          <Fact label="Current session" value={agentsState?.currentSessionId || "—"} mono />
          <Fact label="Owned / limit" value={agentsState ? `${agentsState.counts.agents} / ${agentsState.limits.maxAgents ?? "—"}` : "—"} />
          <Fact label="Sessions" value={String(agentsState?.counts.sessions ?? "—")} />
        </div>
        <Input type="search" start={<Search />} aria-label="Search agents" placeholder="Search name, model or ID"
          value={query} onValueChange={setQuery} clearLabel="Clear agent search" className="@2xl:max-w-64" />
      </div>
      {loading && !agentsState ? <Skeleton className="h-48" /> : !matches.length ? (
        <EmptyState title={search ? "No matching agents" : "No agents"} icon={<Bot />}
          body={search ? "Try a different name or model." : "Create an agent to provision a dedicated runtime."} />
      ) : <ul aria-label="Agents" className="grid min-w-0 gap-5 @2xl:grid-cols-2 @5xl:grid-cols-3">
        {matches.map((agent) => {
          const label = agent.shortName || agent.agentId;
          const current = agent.agentId === agentsState?.currentAgentId;
          return <li key={agent.agentId} className="min-w-0">
            <MagicCard gradientColor="#ff834c" gradientFrom="#ff8047" gradientTo="#ffac7d" gradientOpacity={.07}
              className="h-full rounded-2xl p-5 shadow-panel">
              <div className="flex items-center justify-between gap-2">
                <span className={cn("icon-box size-11 rounded-2xl [&_svg]:size-6", current && "border-primary/10 bg-primary/15 text-highlight")}><Bot /></span>
                <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
                  {current && <Badge tone="primary">Current</Badge>}
                  <Badge tone={agentProvisioningTone(agent)}>{agentProvisioningLabel(agent)}</Badge>
                  <RecordMenu label={label} onView={(trigger) => openAgent(agent, trigger)} />
                </div>
              </div>
              <button type="button" className="mt-5 text-left text-lg font-semibold tracking-tight wrap-anywhere hover:text-highlight"
                onClick={(event) => openAgent(agent, event.currentTarget)} aria-haspopup="dialog">{label}</button>
              <p className="mt-1 truncate font-mono text-xs text-muted-foreground" title={agent.agentId}>{agent.agentId}</p>
              <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t pt-4">
                <span className="flex min-w-0 items-center gap-2 text-[13px] font-medium wrap-anywhere"><Cpu className="size-4 shrink-0 text-muted-foreground" />{agent.model || "Default model"}</span>
                <span className="text-xs text-muted-foreground">{agent.isOwner ? agent.isDefault ? "Main agent" : "Owned" : "Shared"}</span>
              </div>
              {agent.sessionId && <p className="mt-2 truncate font-mono text-xs text-muted-foreground" title={agent.sessionId}>{agent.sessionId}</p>}
              {agentProvisioningState(agent) === "pending" && <BorderBeam size={72} duration={5} colorFrom="#ffd09d" colorTo="#ff7433" />}
            </MagicCard>
          </li>;
        })}
      </ul>}

      <FormDialog title="New agent" open={creating} busy={saving} finalFocus={() => createTrigger.current}
        onOpenChange={(open) => { setCreating(open); if (!open) { setCreateName(""); setError(null); } }}>
        <form className="section-stack" onSubmit={(event) => { event.preventDefault(); void createAgent(); }}>
          <label className="field">Agent name
            <Input required value={createName} size="lg" onValueChange={setCreateName} placeholder="e.g. Release assistant" />
          </label>
          {error && <InlineError message={error} />}
          <Button type="submit" disabled={loading || saving || !createName.trim()}><Plus />{saving ? "Creating…" : "Create agent"}</Button>
        </form>
      </FormDialog>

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
                    <div className="rounded-xl bg-warning/10 p-4 text-sm text-warning">
                      Provisioning is still running. You can wait for the connection endpoint, or refresh again in a few seconds.
                    </div>
                  ) : null}

                  {agentProvisioningState(selectedAgent) === "failed" ? (
                    <InlineError message={selectedAgent.provisioningError || "Provisioning failed"} />
                  ) : null}

                  {selectedAgentIsOwner && !selectedAgent.isDefault ? (
                    <div className="grid gap-2 @lg:grid-cols-[minmax(0,1fr)_auto]">
                      <Input aria-label="Agent name" value={renameName} onValueChange={setRenameName} placeholder="agent name" />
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
                      <Input aria-label="Model" value={modelDraft} onValueChange={setModelDraft} placeholder="model" />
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
                        <Button key={model} size="sm" variant={model === modelDraft ? "default" : "secondary"}
                          disabled={!selectedAgentIsOwner || saving} aria-pressed={model === modelDraft}
                          onClick={() => setModelDraft(model)}>{model}</Button>
                      ))}
                    </div>
                  ) : null}

                  <div className="grid min-w-0 gap-4 @lg:grid-cols-2">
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
                  <div className="grid min-w-0 gap-4 @lg:grid-cols-2">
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
                <div className="grid min-w-0 gap-4 @lg:grid-cols-2">
                  <div className="rounded-xl bg-muted p-4 text-sm text-muted-foreground">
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
  const [revealed, setRevealed] = React.useState(false);
  const privateValue = label.endsWith("token") || label === "WebSocket";
  return (
    <div className="grid min-w-0 gap-2 border-t pt-3 @xl:grid-cols-[7rem_minmax(0,1fr)_auto] @xl:items-center">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <code className="font-mono text-xs break-all">{privateValue && !revealed ? "••••••••••••" : value}</code>
      <div className="flex items-center gap-2">
        {privateValue && <Button size="icon" variant="ghost" aria-label={`${revealed ? "Hide" : "Show"} ${label}`} onClick={() => setRevealed(!revealed)}>
          {revealed ? <EyeOff /> : <Eye />}
        </Button>}
        <Button size="sm" variant="secondary" aria-label={`Copy ${label}`} onClick={onCopy}><Copy />Copy</Button>
      </div>
    </div>
  );
}
