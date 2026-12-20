"use client";

import * as React from "react";
import { Bot, Check, Copy, Activity, Eye, EyeOff, Link2, Pencil, Plus, RefreshCw, Server, Trash2 } from "lucide-react";
import { copyText } from "@/components/argus-ui/clipboard";
import { toast } from "@/components/argus-ui/notifications";

import { FormDialog } from "@/components/argus-ui/form-dialog";
import { RecordMenu } from "@/components/argus-ui/record-menu";
import { DataTable, DirectoryTools, FilterMenu, Summary } from "@/components/argus-ui/directory";
import { Status } from "@/components/argus-ui/status";
import { useT, translateNow } from "@/lib/i18n";
import { BorderBeam } from "@/components/magicui/border-beam";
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
import { agentMutationToast, agentProvisioningState } from "@/lib/agents";
import { cn } from "@/lib/utils";

function agentIsReady(agent: { provisioningState?: string | null }): boolean {
  return agentProvisioningState(agent) === "ready";
}

export default function AgentsPage() {
  const t = useT();
  const [filter, setFilter] = React.useState("");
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

  async function retryAgent(target = selectedAgent) {
    if (!target || saving || loading || !wsUrl.trim()) return;
    if (!target.isOwner) return;
    setSaving(true);
    setError(null);
    try {
      const result = await retryMyAgent(wsUrl, target.agentId);
      applyAgents(result, target.agentId);
      setConnection((current) => (current?.agentId === target.agentId ? null : current));
      toast.success(agentMutationToast(result.agent, result.created, "Agent provisioning started"));
    } catch (nextError) {
      const message = (nextError as Error)?.message || String(nextError);
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }

  async function activateAgent(target = selectedAgent) {
    if (!target || saving || loading || !wsUrl.trim()) return;
    if (target.agentId === agentsState?.currentAgentId) return;
    setSaving(true);
    setError(null);
    try {
      const result = await activateMyAgent(wsUrl, target.agentId);
      applyAgents(result, target.agentId);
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
      body: translateNow("Delete {0}? Its dedicated session binding and connection details will be removed.", label),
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
  const matches = agents.filter((agent) => (!filter || agentProvisioningState(agent) === filter) && (!search || [agent.shortName, agent.model, agent.agentId, agent.sessionId]
    .some((value) => value?.toLowerCase().includes(search))));

  return (
    <ConsoleShell title={t("Agents")} actions={
      <div className="flex flex-wrap gap-2">
        <Button ref={refreshTrigger} variant="secondary" disabled={loading || saving} onClick={() => void refresh({ notify: true })}>
          <RefreshCw className={cn(loading && "motion-safe:animate-spin")} /> {t("Refresh")}
        </Button>
        <Button ref={createTrigger} aria-haspopup="dialog" onClick={() => { setCreating(true); setError(null); }}><Plus />{t("New agent")}</Button>
      </div>
    }>
      {error && !selectedAgent && !creating && <InlineError message={error} />}
      <Summary unavailable={!agentsState} loading={loading && !agentsState} items={[
        { label: "Owned / limit", icon: <Bot />, value: agentsState ? `${agentsState.counts.agents} / ${agentsState.limits.maxAgents ?? "∞"}` : "—" },
        { label: "Ready", icon: <Check />, value: agents.filter(agentIsReady).length },
        { label: "Failed", icon: <Activity />, value: agents.filter((agent) => agentProvisioningState(agent) === "failed").length },
        { label: "Sessions", icon: <Server />, value: agentsState?.counts.sessions ?? "—" },
      ]} />
      <section className="panel p-4 sm:p-5" aria-label={t("Agent directory")}>
        <DirectoryTools label="Search agents" query={query} onQuery={setQuery} clearLabel="Clear agent search" loading={loading && !agentsState} total={agentsState ? agents.length : undefined} matched={matches.length}>
          <FilterMenu label="Filter by status" value={filter} onChange={setFilter} options={[
            { value: "", label: "All statuses" }, { value: "ready", label: "Ready" },
            { value: "pending", label: "Pending" }, { value: "failed", label: "Failed" },
          ]} />
        </DirectoryTools>
        <DataTable label="Agents" rows={matches} rowKey={(row) => row.agentId} loading={loading && !agentsState}
          empty={!agentsState ? <EmptyState title="Agent list unavailable" body="Refresh to retry." /> : <EmptyState title={search || filter ? "No matching agents" : "No agents"} icon={<Bot />}
            body={search || filter ? "Try a different name or status." : "Create an agent to get started."} />}
          columns={[
            { key: "name", label: "Agent", value: (row) => row.shortName || row.agentId, render: (row) => <div className="action-bar">
              <button type="button" className="row-title" onClick={(event) => openAgent(row, event.currentTarget)} aria-haspopup="dialog">
                <span className="icon-box hidden size-8 @2xl:grid"><Bot /></span>{row.shortName || row.agentId}
              </button>
              {row.agentId === agentsState?.currentAgentId && <Badge tone="primary">{t("Current")}</Badge>}
            </div> },
            { key: "status", label: "Status", value: agentProvisioningState, render: (row) => <Status value={agentProvisioningState(row)} /> },
            { key: "model", label: "Model", secondary: true, value: (row) => row.model, render: (row) => row.model || t("Default model") },
            { key: "access", label: "Access", secondary: true, value: (row) => Number(row.isOwner), render: (row) => t(row.isOwner ? row.isDefault ? "Main agent" : "Owned" : "Shared") },
            { key: "updated", label: "Updated", secondary: true, value: (row) => row.provisioningUpdatedAtMs || row.lastReadyAtMs,
              render: (row) => formatWhen(row.provisioningUpdatedAtMs || row.lastReadyAtMs) },
            { key: "actions", label: "Actions", className: "text-right", render: (row) => <div className="row-actions">
              {agentIsReady(row) && row.agentId !== agentsState?.currentAgentId &&
                <Button size="sm" variant="secondary" disabled={saving || loading} onClick={() => void activateAgent(row)}>{t("Use")}</Button>}
              {row.isOwner && agentProvisioningState(row) === "failed" &&
                <Button size="sm" variant="secondary" disabled={saving || loading} onClick={() => void retryAgent(row)}>{t("Retry")}</Button>}
              <RecordMenu label={row.shortName || row.agentId} onView={(trigger) => openAgent(row, trigger)} />
            </div> },
          ]} />
      </section>

      <FormDialog title={t("New agent")} open={creating} busy={saving} finalFocus={() => createTrigger.current}
        onOpenChange={(open) => { setCreating(open); if (!open) { setCreateName(""); setError(null); } }}>
        <form className="section-stack" onSubmit={(event) => { event.preventDefault(); void createAgent(); }}>
          <label className="field">{t("Agent name")}
            <Input required value={createName} size="lg" onValueChange={setCreateName} placeholder={t("e.g. Release assistant")} />
          </label>
          {error && <InlineError message={error} />}
          <Button type="submit" disabled={loading || saving || !createName.trim()}><Plus />{saving ? t("Creating…") : t("Create agent")}</Button>
        </form>
      </FormDialog>

      <FormDialog
        title={selectedAgent?.shortName || selectedAgent?.agentId || t("Agent details")}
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
                        {t("Use")}
                      </Button>
                    ) : null}
                    {selectedAgentIsOwner && agentProvisioningState(selectedAgent) === "failed" ? (
                      <Button type="button" size="sm" disabled={loading || saving} onClick={() => void retryAgent()}>
                        <RefreshCw className="h-4 w-4" />
                        {t("Retry")}
                      </Button>
                    ) : null}
                    {selectedAgentIsOwner && !selectedAgent.isDefault ? (
                      <Button type="button" size="sm" variant="destructive" disabled={loading || saving} onClick={(event) => void removeAgent(event.currentTarget)}>
                        <Trash2 className="h-4 w-4" />
                        {t("Delete")}
                      </Button>
                    ) : null}
                  </div>
              }
            >
                <div className="grid gap-4">
                  <div className="flex flex-wrap items-center gap-3">
                    <Status value={agentProvisioningState(selectedAgent)} />
                    {!selectedAgent.isOwner ? <Badge tone="default">{t("Shared")}</Badge> : null}
                    {selectedAgent.isDefault ? <Badge tone="success">{t("Main agent")}</Badge> : null}
                    {selectedAgent.agentId === agentsState?.currentAgentId ? <Badge tone="primary">{t("Current")}</Badge> : null}
                  </div>

                  {agentProvisioningState(selectedAgent) === "pending" ? (
                    <div className="relative overflow-hidden rounded-xl bg-warning/10 p-4 text-sm text-warning">
                      <BorderBeam size={72} duration={5} colorFrom="#ffd09d" colorTo="#ff7433" />
                      {t("Setting up the agent…")}
                    </div>
                  ) : null}

                  {agentProvisioningState(selectedAgent) === "failed" ? (
                    <InlineError message={selectedAgent.provisioningError || t("Provisioning failed")} />
                  ) : null}

                  {selectedAgentIsOwner && !selectedAgent.isDefault ? (
                    <div className="grid gap-2 @lg:grid-cols-[minmax(0,1fr)_auto]">
                      <Input aria-label={t("Agent name")} value={renameName} onValueChange={setRenameName} placeholder={t("Agent name")} />
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={loading || saving || !renameName.trim() || agentProvisioningState(selectedAgent) === "pending"}
                        onClick={() => void saveRename()}
                      >
                        <Pencil className="h-4 w-4" />
                        {t("Rename")}
                      </Button>
                    </div>
                  ) : null}

                  {selectedAgentIsOwner ? (
                    <div className="grid gap-2 @lg:grid-cols-[minmax(0,1fr)_auto]">
                      <Input aria-label={t("Model")} value={modelDraft} onValueChange={setModelDraft} placeholder={t("Model")} />
                      <Button type="button" variant="secondary" disabled={loading || saving || !modelDraft.trim()} onClick={() => void saveModel()}>
                        {t("Save model")}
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
                    <ConnectionRow label={t("MCP token")} value={connection.mcp.token} onCopy={() => copyText(connection.mcp?.token || "", "MCP token")} />
                  ) : null}
                  {connection.node?.token ? (
                    <ConnectionRow label={t("Node token")} value={connection.node.token} onCopy={() => copyText(connection.node?.token || "", "Node token")} />
                  ) : null}
                  {connection.openai?.token ? (
                    <ConnectionRow label={t("OpenAI token")} value={connection.openai.token} onCopy={() => copyText(connection.openai?.token || "", "OpenAI token")} />
                  ) : null}
                  {connection.openai?.url ? (
                    <ConnectionRow label={t("Responses URL")} value={connection.openai.url} onCopy={() => copyText(connection.openai?.url || "", "Responses URL")} />
                  ) : null}
                </div>
              ) : (
                <div className="grid min-w-0 gap-4 @lg:grid-cols-2">
                  <div className="rounded-xl bg-muted p-4 text-sm text-muted-foreground">
                    {agentProvisioningState(selectedAgent) === "failed"
                      ? t("Provisioning failed. Retry the agent before generating connection details.")
                      : agentProvisioningState(selectedAgent) === "pending"
                        ? t("Provisioning is still running. Generate will wait briefly for the agent to become ready.")
                        : t("Generate session-scoped connection details for this agent.")}
                  </div>
                  <Button type="button" variant="secondary" disabled={loading || saving || agentProvisioningState(selectedAgent) === "failed"} onClick={() => void loadConnection()}>
                    <Link2 className="h-4 w-4" />
                    {agentProvisioningState(selectedAgent) === "pending" ? t("Wait and generate") : t("Generate")}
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
  const t = useT();
  const [revealed, setRevealed] = React.useState(false);
  const privateValue = label.endsWith("token") || label === "WebSocket";
  return (
    <div className="grid min-w-0 gap-2 border-t pt-3 @xl:grid-cols-[7rem_minmax(0,1fr)_auto] @xl:items-center">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <code className="font-mono text-xs break-all">{privateValue && !revealed ? "••••••••••••" : value}</code>
      <div className="flex items-center gap-2">
        {privateValue && <Button size="icon" variant="ghost" aria-label={t(revealed ? "Hide {0}" : "Show {0}", label)} onClick={() => setRevealed(!revealed)}>
          {revealed ? <EyeOff /> : <Eye />}
        </Button>}
        <Button size="sm" variant="secondary" aria-label={t("Copy {0}", label)} onClick={onCopy}><Copy />{t("Copy")}</Button>
      </div>
    </div>
  );
}
