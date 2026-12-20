"use client";

import * as React from "react";

import { Badge, EmptyState, Fact, InlineError, ContentSection, Skeleton } from "@/components/console-primitives";
import { ConsoleShell } from "@/components/console-shell";
import { Button, Checkbox, Input, Select } from "@/components/argus-ui/controls";
import { FormDialog } from "@/components/argus-ui/form-dialog";
import { RecordRow } from "@/components/argus-ui/record-menu";
import { Boxes, Clipboard, Cpu, ListChecks, Play, RefreshCw, TerminalSquare } from "lucide-react";
import { useConfirmDialog } from "@/components/confirm-dialog";
import { Terminal } from "@/components/magicui/terminal";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { copyText } from "@/components/argus-ui/clipboard";
import { Textarea } from "@/components/argus-ui/multiline";
import { gatewayFetchJson, useGatewayWsUrlState } from "@/lib/gateway";

type NodeInfo = {
  nodeId: string;
  displayName?: string | null;
  platform?: string | null;
  version?: string | null;
  caps?: string[] | null;
  commands?: string[] | null;
  connectedAtMs?: number | null;
  lastSeenMs?: number | null;
};

function safeParseJson(text: string): unknown | null {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function extractJobIdFromResponse(parsed: unknown): string {
  if (!parsed || typeof parsed !== "object") return "";

  const payload = (parsed as { payload?: unknown }).payload;
  if (!payload || typeof payload !== "object") return "";

  const directJobId = (payload as { jobId?: unknown }).jobId;
  if (typeof directJobId === "string" && directJobId.trim()) {
    return directJobId.trim();
  }

  const job = (payload as { job?: unknown }).job;
  if (!job || typeof job !== "object") return "";

  const nestedJobId = (job as { jobId?: unknown }).jobId;
  if (typeof nestedJobId === "string" && nestedJobId.trim()) {
    return nestedJobId.trim();
  }

  return "";
}

function splitKeys(text: string): string[] {
  return text
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function formatStamp(value?: number | null): string {
  if (!value || !Number.isFinite(value)) return "—";
  return new Date(value).toLocaleString();
}

export default function NodesPage() {
  const [wsUrl] = useGatewayWsUrlState();

  const [loading, setLoading] = React.useState(true);
  const [nodes, setNodes] = React.useState<NodeInfo[]>([]);
  const [nodeDetailId, setNodeDetailId] = React.useState("");
  const detailTrigger = React.useRef<HTMLButtonElement | null>(null);
  const [inventoryError, setInventoryError] = React.useState<string | null>(null);
  const [invoking, setInvoking] = React.useState(false);

  const [nodePick, setNodePick] = React.useState<string>("");
  const refreshNodes = React.useCallback(async (): Promise<void> => {
    if (!wsUrl.trim()) return;
    setLoading(true);
    setInventoryError(null);
    try {
      const data = await gatewayFetchJson<{ nodes?: NodeInfo[] }>(wsUrl, "/api/nodes");
      const nextNodes = Array.isArray(data.nodes) ? data.nodes : [];
      setNodes(nextNodes);
      setNodePick((current) => nextNodes.some((node) => node.nodeId === current) ? current : nextNodes[0]?.nodeId ?? "");
      setNodeDetailId((current) => nextNodes.some((node) => node.nodeId === current) ? current : "");
    } catch (event) {
      setInventoryError((event as Error)?.message || String(event));
    } finally {
      setLoading(false);
    }
  }, [wsUrl]);

  React.useEffect(() => {
    if (!wsUrl.trim()) return;
    const run = async () => {
      await Promise.resolve();
      await refreshNodes();
    };
    void run();
  }, [refreshNodes, wsUrl]);

  const selected = nodes.find((node) => node.nodeId === nodePick);
  const nodeDetail = nodes.find((node) => node.nodeId === nodeDetailId);
  const busy = loading || invoking;

  return (
    <ConsoleShell title="Nodes" subtitle="Inspect connected machines and manage their jobs."
      actions={<Button variant="secondary" disabled={busy} onClick={() => void refreshNodes()}>
        <RefreshCw className={cn(loading && "motion-safe:animate-spin")} />Refresh
      </Button>}>
      {inventoryError && <InlineError message={inventoryError} />}
      <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.7fr)]">
        <ContentSection title="Connected nodes" icon={<Boxes />} action={<Badge tone="default">{nodes.length}</Badge>}>
          {nodes.length ? <ul className="divide-y">
            {nodes.map((node) => (
              <RecordRow key={node.nodeId} label={node.displayName || node.nodeId} id={node.nodeId} icon={<Cpu />}
                onView={(trigger) => { detailTrigger.current = trigger; setNodeDetailId(node.nodeId); }}>
                <Badge tone={selected?.nodeId === node.nodeId ? "primary" : "default"}>{node.platform || "Unknown platform"}</Badge>
                <Badge tone="default">{node.commands?.length ?? 0} {node.commands?.length === 1 ? "command" : "commands"}</Badge>
              </RecordRow>
            ))}
          </ul> : loading ? <Skeleton className="h-28 rounded-xl" /> :
            <EmptyState title="No nodes" body="Start node-host on a machine to connect it to this gateway." icon={<Cpu />} />}
        </ContentSection>
        {selected && <ContentSection title="Node console" icon={<TerminalSquare />} contentClassName="@container grid min-w-0 gap-5">
          <NodeConsole key={selected.nodeId} wsUrl={wsUrl} selected={selected} busy={busy} invoking={invoking} setInvoking={setInvoking}>
            <Select label="Node" value={nodePick} onValueChange={setNodePick} disabled={busy}
            options={nodes.map((node) => ({ value: node.nodeId, label: node.displayName || node.nodeId }))} />
          </NodeConsole>
        </ContentSection>}
      </div>
      <FormDialog
        title={nodeDetail?.displayName || nodeDetail?.nodeId || "Node details"}
        open={Boolean(nodeDetail)}
        onOpenChange={(open) => { if (!open) setNodeDetailId(""); }}
        finalFocus={() => detailTrigger.current}
        wide
      >
        {nodeDetail ? (
          <div className="grid min-w-0 gap-3 @md:grid-cols-2 @2xl:grid-cols-3">
            <Fact label="Node id" value={nodeDetail.nodeId} mono />
            <Fact label="Platform" value={nodeDetail.platform || "—"} />
            <Fact label="Version" value={nodeDetail.version || "—"} />
            <Fact label="Connected at" value={formatStamp(nodeDetail.connectedAtMs)} />
            <Fact label="Last seen" value={formatStamp(nodeDetail.lastSeenMs)} />
            <Fact label="Capabilities" value={nodeDetail.caps?.join(", ") || "—"} />
            <Fact label="Commands" value={nodeDetail.commands?.join(", ") || "—"} />
          </div>
        ) : null}
      </FormDialog>
    </ConsoleShell>
  );
}

function NodeConsole({ wsUrl, selected, busy, invoking, setInvoking, children }: {
  children: React.ReactNode;
  wsUrl: string;
  selected: NodeInfo;
  busy: boolean;
  invoking: boolean;
  setInvoking: (invoking: boolean) => void;
}) {
  const nodePick = selected.nodeId;
  const { confirm, confirmDialog } = useConfirmDialog();
  const [invokeError, setInvokeError] = React.useState<string | null>(null);
  const [command, setCommand] = React.useState<string>("system.run");
  const [paramsText, setParamsText] = React.useState<string>(
    JSON.stringify({ argv: ["echo", "hello from node-host"] }, null, 2)
  );
  const [timeoutMs, setTimeoutMs] = React.useState<string>("30000");
  const [invokeOut, setInvokeOut] = React.useState<string>("");

  const [jobId, setJobId] = React.useState<string>("");
  const [tailBytes, setTailBytes] = React.useState<string>("65536");
  const [writeData, setWriteData] = React.useState<string>("");
  const [sendKeys, setSendKeys] = React.useState<string>("up,down,enter");
  const [sendLiteral, setSendLiteral] = React.useState<string>("");
  const [pasteText, setPasteText] = React.useState<string>("");
  const [pasteBracketed, setPasteBracketed] = React.useState<boolean>(true);

  async function invokeRequest(nextCommand: string, nextParams: unknown): Promise<void> {
    setInvokeOut("");
    setInvokeError(null);


    const trimmedCommand = nextCommand.trim();
    if (!trimmedCommand) {
      setInvokeError("Command is required");
      return;
    }

    const body: Record<string, unknown> = {
      node: nodePick,
      command: trimmedCommand,
      params: nextParams,
    };
    const timeoutNum = Number(timeoutMs);
    if (!Number.isSafeInteger(timeoutNum) || timeoutNum <= 0) {
      setInvokeError("Enter a timeout in whole milliseconds above zero.");
      return;
    }
    body.timeoutMs = timeoutNum;

    setInvoking(true);
    try {
      const result = await gatewayFetchJson<Record<string, unknown>>(wsUrl, "/api/nodes/invoke", {
        method: "POST",
        body: JSON.stringify(body),
      });
      setInvokeOut(JSON.stringify(result, null, 2));
      const nextJobId = extractJobIdFromResponse(result);
      if (nextJobId) {
        setJobId(nextJobId);
      }
      if (result.ok === false) {
        const nextError = typeof result.error === "string" && result.error.trim() ? result.error.trim() : "Node invoke request failed";
        throw new Error(nextError);
      }
    } catch (event) {
      setInvokeError((event as Error)?.message || String(event));
    } finally {
      setInvoking(false);
    }
  }

  async function invoke(): Promise<void> {
    const parsedParams = safeParseJson(paramsText);
    if (paramsText.trim() && parsedParams === null) {
      setInvokeError("Params must be valid JSON");
      setInvokeOut("");
      return;
    }
    await invokeRequest(command, paramsText.trim() ? parsedParams : null);
  }

  async function invokeForJob(nextCommand: string, extraParams?: Record<string, unknown>): Promise<void> {
    const trimmedJobId = jobId.trim();
    if (!trimmedJobId) {
      setInvokeError("jobId is required");
      return;
    }
    if (nextCommand === "process.kill" && !await confirm({
      title: "Terminate job?", body: `Stop ${trimmedJobId} on ${selected.displayName || selected.nodeId}?`,
      confirmLabel: "Terminate job", tone: "destructive",
    })) return;
    await invokeRequest(nextCommand, { jobId: trimmedJobId, ...(extraParams ?? {}) });
  }


  const jobDisabled = busy || !jobId.trim();

  return <>
    {confirmDialog}
    <div className="grid min-w-0 gap-4 @md:grid-cols-[minmax(0,1fr)_minmax(8rem,0.5fr)]">
      {children}
      <label className="field">Timeout (ms)
      <Input id="node-timeout" type="number" min="1" step="1" size="lg" value={timeoutMs} onValueChange={setTimeoutMs} />
      </label>
    </div>
    <Tabs defaultValue="invoke" className="min-w-0 gap-4">
      <TabsList aria-label="Node actions">
        <TabsTrigger value="invoke"><TerminalSquare />Command</TabsTrigger>
        <TabsTrigger value="jobs"><ListChecks />Jobs</TabsTrigger>
      </TabsList>
      <TabsContent value="invoke" className="grid min-w-0 gap-4">
        <div className="grid min-w-0 gap-2">
          <label className="field">Command
            <Input id="node-command" spellCheck={false} value={command} onValueChange={setCommand} className="font-mono" />
          </label>
          {!!selected.commands?.length && <div className="flex min-w-0 flex-wrap gap-1.5">
            {selected.commands.map((item) => (
              <Button key={item} variant="secondary" size="sm" onClick={() => setCommand(item)} className="h-7 font-mono text-xs">
                <span className="truncate">{item}</span>
              </Button>
            ))}
          </div>}
        </div>
        <label className="field">Params (JSON)
          <Textarea id="node-params" rows={6} value={paramsText} spellCheck={false} onChange={(event) => setParamsText(event.target.value)} />
        </label>
        <div className="flex min-w-0 flex-wrap gap-2">
          <Button onClick={() => void invoke()} disabled={busy || !command.trim()}><Play />{invoking ? "Invoking…" : "Invoke"}</Button>
          <Button variant="ghost" disabled={busy} onClick={() => {
            setCommand("system.run");
            setParamsText(JSON.stringify({
              argv: ["bash", "-lc", "read -p 'type agree: ' answer; echo answer=$answer"], pty: true, yieldMs: 0,
            }, null, 2));
          }}>Load interactive example</Button>
        </div>
      </TabsContent>
      <TabsContent value="jobs" className="grid min-w-0 gap-4">
        <div className="grid min-w-0 gap-3 @lg:grid-cols-2">
          <label className="field">Job ID<Input id="node-job" value={jobId} onValueChange={setJobId} placeholder="Returned job ID" /></label>
          <label className="field">Logs tail bytes<Input id="node-logs" type="number" min="1" value={tailBytes} onValueChange={setTailBytes} /></label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" disabled={jobDisabled} onClick={() => void invokeForJob("process.get")}>Get</Button>
          <Button variant="secondary" disabled={jobDisabled || !Number.isSafeInteger(+tailBytes) || +tailBytes < 1}
            onClick={() => void invokeForJob("process.logs", { tailBytes: Number(tailBytes) })}>Logs</Button>
          <Button variant="secondary" disabled={jobDisabled} onClick={() => void invokeForJob("process.submit")}>Submit</Button>
          <Button variant="destructive" disabled={jobDisabled} onClick={() => void invokeForJob("process.kill")}>Kill</Button>
        </div>
        <div className="grid min-w-0 gap-4 border-t pt-4 @lg:grid-cols-2">
          <div className="grid min-w-0 content-start gap-3">
            <label className="field">Write data
              <Textarea id="node-write" rows={3} value={writeData} onChange={(event) => setWriteData(event.target.value)} />
            </label>
            <Button className="justify-self-start" variant="secondary" disabled={jobDisabled || !writeData}
              onClick={() => void invokeForJob("process.write", { data: writeData })}>Write</Button>
          </div>
          <div className="grid min-w-0 content-start gap-3">
            <label className="field">Paste text
              <Textarea id="node-paste" rows={3} value={pasteText} onChange={(event) => setPasteText(event.target.value)} />
            </label>
            <Checkbox label="Use bracketed paste markers" checked={pasteBracketed} onChange={setPasteBracketed} />
            <Button className="justify-self-start" variant="secondary" disabled={jobDisabled || !pasteText}
              onClick={() => void invokeForJob("process.paste", { text: pasteText, bracketed: pasteBracketed })}>Paste</Button>
          </div>
        </div>
        <div className="grid min-w-0 gap-3 border-t pt-4 @lg:grid-cols-2">
          <label className="field">Keys (comma separated)<Input id="node-send" value={sendKeys} onValueChange={setSendKeys} /></label>
          <label className="field">Literal text<Input id="node-literal" value={sendLiteral} onValueChange={setSendLiteral} /></label>
        </div>
        <Button className="justify-self-start" variant="secondary" disabled={jobDisabled || (!splitKeys(sendKeys).length && !sendLiteral)}
          onClick={() => {
            const keys = splitKeys(sendKeys);
            void invokeForJob("process.send_keys", {
              ...(keys.length ? { keys } : {}), ...(sendLiteral ? { literal: sendLiteral } : {}),
            });
          }}>Send keys</Button>
      </TabsContent>
    </Tabs>
    <div className="grid min-w-0 gap-3 border-t pt-4" aria-busy={invoking}>
      {invokeError && <InlineError message={invokeError} />}
      <Terminal label="Latest response">{invoking ? "Waiting for a response…" : invokeOut || "No response yet."}</Terminal>
      {invokeOut && <Button className="justify-self-start" variant="secondary" size="sm" onClick={() => void copyText(invokeOut, "Response")}><Clipboard />Copy response</Button>}
    </div>
  </>;
}
