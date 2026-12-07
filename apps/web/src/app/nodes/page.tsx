"use client";

import * as React from "react";

import { Badge, EmptyState, Fact, InlineError, ContentSection } from "@/components/console-primitives";
import { ConsoleShell } from "@/components/console-shell";
import { Button, Input, Select } from "@/components/argus-ui/controls";
import { FormDialog } from "@/components/argus-ui/form-dialog";
import { RecordRow } from "@/components/argus-ui/record-menu";
import { Checkbox } from "@/components/liquid-glass/controls/Checkbox";
import { toast } from "@/components/argus-ui/notifications";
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

  const [loading, setLoading] = React.useState(false);
  const [nodes, setNodes] = React.useState<NodeInfo[]>([]);
  const [nodeDetailId, setNodeDetailId] = React.useState("");
  const detailTrigger = React.useRef<HTMLButtonElement | null>(null);
  const [inventoryError, setInventoryError] = React.useState<string | null>(null);
  const [invokeError, setInvokeError] = React.useState<string | null>(null);

  const [nodePick, setNodePick] = React.useState<string>("");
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

  async function invokeRequest(nextCommand: string, nextParams: unknown): Promise<void> {
    setInvokeOut("");
    setInvokeError(null);
    setCommand(nextCommand);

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
    if (Number.isFinite(timeoutNum)) {
      body.timeoutMs = timeoutNum;
    }

    setLoading(true);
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
      setLoading(false);
    }
  }

  async function invoke(): Promise<void> {
    const parsedParams = safeParseJson(paramsText);
    if (paramsText.trim() && parsedParams === null) {
      setInvokeError("Params must be valid JSON");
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
    await invokeRequest(nextCommand, { jobId: trimmedJobId, ...(extraParams ?? {}) });
  }

  const selected = nodes.find((node) => node.nodeId === nodePick);
  const nodeDetail = nodes.find((node) => node.nodeId === nodeDetailId);

  return (
    <ConsoleShell title="Nodes">
      <div className="grid gap-6">
        <section className="space-y-4">
          <ContentSection
            eyebrow="Inventory"
            title="Connected nodes"
            subtitle={nodes.length ? `${nodes.length} node-host peers are currently visible.` : "No node-host peers are currently visible."}
          >
            {inventoryError ? <InlineError message={inventoryError} /> : null}
            {inventoryError && !nodes.length ? null : nodes.length ? (
              <ul className="grid gap-2">
                {nodes.map((node) => (
                  <RecordRow key={node.nodeId} label={node.displayName || node.nodeId} id={node.nodeId}
                    onView={(trigger) => {
                      detailTrigger.current = trigger;
                      setNodeDetailId(node.nodeId);
                    }}>
                    <Badge tone="default">{node.platform || "Unknown platform"}</Badge>
                    <Badge tone="default">{(node.commands || []).length} commands</Badge>
                  </RecordRow>
                ))}
              </ul>
            ) : (
              <EmptyState title="No nodes" body="Start node-host on a machine and it will appear here once the gateway sees it." />
            )}
          </ContentSection>

        </section>

        <section className="space-y-4">
          <div className="grid gap-6">
            <ContentSection
              eyebrow="Invoke"
              title="Remote command"
              subtitle="Send one-off requests to the selected peer. For interactive flows, start with pty=true and yieldMs=0."
            >
              <div className="grid gap-4">
                <div className="grid gap-3 min-w-0 @lg:grid-cols-2">
                  <Select
                    label="Node"
                    value={nodePick}
                    onValueChange={setNodePick}
                    disabled={!nodes.length}
                    placeholder="Select a node"
                    options={nodes.map((node) => ({ value: node.nodeId, label: node.displayName || node.nodeId }))}
                  />
                  <div className="grid gap-2">
                    <label className="block text-sm font-medium text-neutral-700 dark:text-neutral-300" htmlFor="node-timeout">Timeout (ms)</label>
                    <Input id="node-timeout" size="lg" value={timeoutMs} onValueChange={setTimeoutMs} />
                  </div>
                </div>

                <div className="grid gap-2">
                  <label className="block text-sm font-medium text-neutral-700 dark:text-neutral-300" htmlFor="node-command">Command</label>
                  <Input id="node-command" value={command} onValueChange={setCommand} />
                  {selected?.commands?.length ? (
                    <div className="flex flex-wrap items-center gap-2">
                      {selected.commands.slice(0, 12).map((item) => (
                        <Button key={item} variant="secondary" onClick={() => setCommand(item)}>{item}</Button>
                      ))}
                    </div>
                  ) : null}
                </div>

                <div className="grid gap-2">
                  <label className="block text-sm font-medium text-neutral-700 dark:text-neutral-300" htmlFor="node-params">Params (JSON)</label>
                  <Textarea id="node-params" value={paramsText} onChange={(event) => setParamsText(event.target.value)} className="min-h-[16rem]" />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" onClick={invoke} disabled={loading || !nodePick || !command.trim()}>
                    {loading ? "Invoking…" : "Invoke"}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      setCommand("system.run");
                      setParamsText(
                        JSON.stringify(
                          {
                            argv: ["bash", "-lc", "read -p 'type agree: ' answer; echo answer=$answer"],
                            pty: true,
                            yieldMs: 0,
                          },
                          null,
                          2,
                        ),
                      );
                    }}
                    disabled={loading}
                  >
                    Load interactive example
                  </Button>
                </div>
              </div>
            </ContentSection>

            <ContentSection eyebrow="Result" title="Latest response" subtitle="Raw invoke output from the node proxy." contentClassName="space-y-3">
              {invokeError ? <InlineError message={invokeError} /> : null}
              <pre data-glass-skip="" tabIndex={0} aria-label="Latest response"
                className="min-h-32 max-h-[28rem] overflow-auto border-l border-black/10 pl-3 font-mono text-xs outline-offset-2 dark:border-white/10 whitespace-pre">{invokeOut || "No response yet."}</pre>
              {invokeOut ? <Button variant="secondary" onClick={() => void navigator.clipboard.writeText(invokeOut).then(
                () => toast.success("Response copied"), () => toast.error("Copy failed"),
              )}>Copy response</Button> : null}
            </ContentSection>
          </div>

          <ContentSection
            eyebrow="Interactive helpers"
            title="Reuse the returned jobId"
            subtitle="Fetch logs, send more input, or terminate the remote process once a command has been started."
          >
            <div className="grid gap-4">
              <div className="grid gap-3 min-w-0 @lg:grid-cols-2">
                <div className="grid gap-2">
                  <label className="block text-sm font-medium text-neutral-700 dark:text-neutral-300" htmlFor="node-job">Job ID</label>
                  <Input id="node-job" value={jobId} onValueChange={setJobId} />
                </div>
                <div className="grid gap-2">
                  <label className="block text-sm font-medium text-neutral-700 dark:text-neutral-300" htmlFor="node-logs">Logs tail bytes</label>
                  <Input id="node-logs" value={tailBytes} onValueChange={setTailBytes} />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="secondary" onClick={() => invokeForJob("process.get")} disabled={loading || !jobId.trim()}>
                  Get
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    const nextTailBytes = Number(tailBytes);
                    void invokeForJob(
                      "process.logs",
                      Number.isFinite(nextTailBytes) ? { tailBytes: nextTailBytes } : undefined,
                    );
                  }}
                  disabled={loading || !jobId.trim()}
                >
                  Logs
                </Button>
                <Button type="button" variant="secondary" onClick={() => invokeForJob("process.submit")} disabled={loading || !jobId.trim()}>
                  Submit
                </Button>
                <Button type="button" variant="destructive" onClick={() => invokeForJob("process.kill")} disabled={loading || !jobId.trim()}>
                  Kill
                </Button>
              </div>

              <div className="grid gap-6 min-w-0 @lg:grid-cols-2">
                <div className="grid gap-2">
                  <label className="block text-sm font-medium text-neutral-700 dark:text-neutral-300" htmlFor="node-write">Write data</label>
                  <Textarea id="node-write" value={writeData} onChange={(event) => setWriteData(event.target.value)} className="min-h-[7rem]" />
                  <div>
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => invokeForJob("process.write", { data: writeData })}
                      disabled={loading || !jobId.trim() || !writeData}
                    >
                      Write
                    </Button>
                  </div>
                </div>

                <div className="grid gap-2">
                  <label className="block text-sm font-medium text-neutral-700 dark:text-neutral-300" htmlFor="node-paste">Paste text</label>
                  <Textarea id="node-paste" value={pasteText} onChange={(event) => setPasteText(event.target.value)} className="min-h-[7rem]" />
                  <Checkbox label="Use bracketed paste markers" checked={pasteBracketed} onChange={setPasteBracketed} />
                  <div>
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => invokeForJob("process.paste", { text: pasteText, bracketed: pasteBracketed })}
                      disabled={loading || !jobId.trim() || !pasteText}
                    >
                      Paste
                    </Button>
                  </div>
                </div>
              </div>

              <div className="grid gap-3 min-w-0 @lg:grid-cols-2">
                <div className="grid gap-2">
                  <label className="block text-sm font-medium text-neutral-700 dark:text-neutral-300" htmlFor="node-send">Send keys (comma separated)</label>
                  <Input id="node-send" value={sendKeys} onValueChange={setSendKeys} />
                </div>
                <div className="grid gap-2">
                  <label className="block text-sm font-medium text-neutral-700 dark:text-neutral-300" htmlFor="node-literal">Literal text</label>
                  <Input id="node-literal" value={sendLiteral} onValueChange={setSendLiteral} />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="default">process.write</Badge>
                <Badge tone="default">process.send_keys</Badge>
                <Badge tone="default">process.paste</Badge>
              </div>

              <div>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    const keys = splitKeys(sendKeys);
                    void invokeForJob("process.send_keys", {
                      ...(keys.length ? { keys } : {}),
                      ...(sendLiteral ? { literal: sendLiteral } : {}),
                    });
                  }}
                  disabled={loading || !jobId.trim() || (!sendKeys.trim() && !sendLiteral)}
                >
                  Send keys
                </Button>
              </div>
            </div>
          </ContentSection>
        </section>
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
            <Fact label="Commands" value={nodeDetail.commands?.join(", ") || "—"} />
          </div>
        ) : null}
      </FormDialog>
    </ConsoleShell>
  );
}
