"use client";

import * as React from "react";
import { Copy, Laptop, Monitor, RefreshCw, Router } from "lucide-react";
import { AnimatedBeam } from "@/components/magicui/animated-beam";
import { GridPattern } from "@/components/magicui/grid-pattern";
import { ArgusMark } from "@/components/argus-ui/brand";
import { toast } from "@/components/argus-ui/notifications";

import { cn } from "@/lib/utils";
import { useT, translateNow } from "@/lib/i18n";
import { DataTable, DirectoryTools, FilterMenu } from "@/components/argus-ui/directory";
import { FormDialog } from "@/components/argus-ui/form-dialog";
import { Status } from "@/components/argus-ui/status";
import { formatWhen } from "@/lib/format";
import { Badge, EmptyState, Fact, InlineError, ContentSection } from "@/components/console-primitives";
import { ConsoleShell } from "@/components/console-shell";
import { Button } from "@/components/argus-ui/controls";
import {
  type HostAgentSummary,
  fetchHostAgents,
  issueHostAgentEnrollToken,
} from "@/lib/admin";
import { httpBaseFromWsUrl, useGatewayWsUrlState } from "@/lib/gateway";

type ClientPlatform = "unix" | "windows";

const DEFAULT_ENROLL_TTL_SEC = 6 * 60 * 60;

function detectClientPlatform(): ClientPlatform {
  if (typeof navigator === "undefined") return "unix";
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const signature = [nav.userAgentData?.platform, navigator.platform, navigator.userAgent]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  if (/\b(win32|win64|windows)\b/.test(signature)) return "windows";
  return "unix";
}

function buildInstallCommand(httpBase: string, token: string, platform: ClientPlatform): string {
  const encodedToken = encodeURIComponent(token);
  if (platform === "windows") {
    return `powershell -NoProfile -ExecutionPolicy Bypass -Command "irm '${httpBase}/host-agent/install.ps1?token=${encodedToken}' | iex"`;
  }
  return `curl -fsSL '${httpBase}/host-agent/install.sh?token=${encodedToken}' | bash`;
}

function formatStamp(value?: number | null): string {
  if (!value || !Number.isFinite(value)) return "—";
  return new Date(value).toLocaleString();
}

function hostLabel(host: HostAgentSummary): string {
  return host.displayName?.trim() || host.hostId;
}

function hostIsOnline(host: HostAgentSummary): boolean {
  return Boolean(host.connected ?? host.online ?? (host.runtimeConnected || host.controlConnected || host.nodeConnected));
}

function platformLabel(platform: ClientPlatform): string {
  return platform === "windows" ? "Windows" : "macOS/Linux";
}

export default function DevicesPage() {
  const t = useT();
  const [query, setQuery] = React.useState("");
  const [status, setStatus] = React.useState("");
  const [detail, setDetail] = React.useState<HostAgentSummary | null>(null);
  const opener = React.useRef<HTMLButtonElement | null>(null);
  const [wsUrl] = useGatewayWsUrlState();
  const [detectedPlatform] = React.useState<ClientPlatform>(detectClientPlatform);
  const [hosts, setHosts] = React.useState<HostAgentSummary[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [copyingPlatform, setCopyingPlatform] = React.useState<ClientPlatform | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const autoLoadedForRef = React.useRef<string>("");

  const httpBase = React.useMemo(() => httpBaseFromWsUrl(wsUrl), [wsUrl]);

  const refresh = React.useCallback(
    async (notify = false) => {
      if (!wsUrl.trim()) return;
      setLoading(true);
      setError(null);
      try {
        const result = await fetchHostAgents(wsUrl);
        setHosts(Array.isArray(result.hosts) ? result.hosts : []);
        if (notify) toast.success("Refreshed");
      } catch (err) {
        const message = (err as Error)?.message || String(err);
        setError(message);
      } finally {
        setLoading(false);
      }
    },
    [wsUrl]
  );

  React.useEffect(() => {
    const trimmed = wsUrl.trim();
    if (!trimmed) return;
    if (autoLoadedForRef.current === trimmed) return;
    autoLoadedForRef.current = trimmed;
    void refresh();
  }, [refresh, wsUrl]);

  const copyInstallCommand = React.useCallback(
    async (copyPlatform: ClientPlatform) => {
      if (!httpBase) {
        toast.error("Gateway URL is not configured.");
        return;
      }
      setCopyingPlatform(copyPlatform);
      setError(null);
      try {
        if (!navigator.clipboard?.writeText && !(typeof ClipboardItem !== "undefined" && navigator.clipboard?.write)) {
          throw new Error("Clipboard unavailable. Open Argus over HTTPS to copy a command.");
        }
        // Enrollment tokens are single-use. Request one per copy and hand
        // the promise to Safari while the click is still a user activation.
        const command = issueHostAgentEnrollToken(wsUrl, { ttlSec: DEFAULT_ENROLL_TTL_SEC }).then((issued) => {
          if (!issued.token) throw new Error("The gateway did not issue an enrollment token.");
          return buildInstallCommand(httpBase, issued.token, copyPlatform);
        });
        if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
          await navigator.clipboard.write([new ClipboardItem({
            "text/plain": command.then((text) => new Blob([text], { type: "text/plain" })),
          })]);
        } else {
          await navigator.clipboard.writeText(await command);
        }
        toast.success(translateNow("{0} command copied", platformLabel(copyPlatform)));
      } catch (err) {
        const message = (err as Error)?.message || String(err);
        setError(message);
        toast.error(message);
      } finally {
        setCopyingPlatform(null);
      }
    },
    [httpBase, wsUrl]
  );

  const online = hosts.filter(hostIsOnline).length;
  const term = query.trim().toLowerCase();
  const matches = hosts.filter((row) => {
    if (status && hostIsOnline(row) !== (status === "online")) return false;
    return !term || [row.displayName, row.hostId, row.platform, row.version].some((field) => field?.toLowerCase().includes(term));
  });
  return (
    <ConsoleShell title={t("Devices")} actions={
      <Button variant="secondary" disabled={loading} onClick={() => void refresh(true)}><RefreshCw className={loading ? "motion-safe:animate-spin" : ""} />{t("Refresh")}</Button>
    }>
      {error && <InlineError message={error} />}
      <div className="grid min-w-0 items-start gap-5 @4xl:grid-cols-[minmax(0,1fr)_minmax(17rem,22rem)]">
        <ContentSection title="Connected devices" icon={<Router />} action={
          <Badge tone={online ? "success" : "default"}>{!hosts.length && (loading || error) ? "—" : t("{0} online", online)}</Badge>
        }>
          <DirectoryTools label="Search devices" query={query} onQuery={setQuery} matched={matches.length} total={!hosts.length && error ? undefined : hosts.length} loading={loading && !hosts.length}>
            <FilterMenu label="Filter by status" value={status} onChange={setStatus} options={[
              { value: "", label: "All statuses" }, { value: "online", label: "Online" }, { value: "offline", label: "Offline" },
            ]} />
          </DirectoryTools>
          <DataTable label="Devices" rows={matches} rowKey={(row) => row.hostId} loading={loading}
            columns={[
              { key: "name", label: "Device", value: hostLabel, render: (row) => <button
                type="button" className="row-title" aria-haspopup="dialog"
                onClick={(event) => { opener.current = event.currentTarget; setDetail(row); }}>
                <Laptop className="hidden size-4 shrink-0 text-muted-foreground @md:block" />{hostLabel(row)}
              </button> },
              { key: "status", label: "Status", value: (row) => Number(hostIsOnline(row)), render: (row) => <Status value={hostIsOnline(row) ? "online" : "offline"} /> },
              { key: "platform", label: "Platform", secondary: true, value: (row) => row.platform, render: (row) => row.platform || "—" },
              { key: "seen", label: "Last seen", value: (row) => row.lastSeenAtMs, render: (row) => formatWhen(row.lastSeenAtMs) },
            ]}
            empty={<EmptyState title={hosts.length ? "No matching devices" : error ? "Device list unavailable" : "No devices connected yet"}
              icon={<Laptop />} body={!hosts.length && error ? "Refresh to retry." : undefined} />} />
        </ContentSection>
        <ContentSection title="Connect a device" className={cn(!hosts.length && !loading && "max-lg:order-first")}>
          <DeviceLink />
          <p className="mb-4 text-sm">{t("Copy the command for your device and run it in its terminal.")}</p>
          <ConnectCommandActions detectedPlatform={detectedPlatform}
            disabled={copyingPlatform !== null || !wsUrl.trim() || !httpBase}
            copyingPlatform={copyingPlatform} onCopy={copyInstallCommand} />
          <p className="mt-4 text-xs leading-relaxed text-muted-foreground">{t("Keep the command private. It works once and expires in six hours.")}</p>
        </ContentSection>
      </div>
      <FormDialog open={!!detail} title={detail ? hostLabel(detail) : t("Device details")} finalFocus={() => opener.current}
        onOpenChange={(open) => { if (!open) setDetail(null); }}>
        {detail && <div className="section-stack">
          <Status value={hostIsOnline(detail) ? "online" : "offline"} />
          <div className="info-grid">
            <Fact label="Platform" value={detail.platform || "—"} />
            <Fact label="Version" value={detail.version || "—"} />
            <Fact label="Last seen" value={formatStamp(detail.lastSeenAtMs)} />
            <Fact label="Device ID" value={detail.hostId} mono />
          </div>
        </div>}
      </FormDialog>
    </ConsoleShell>
  );
}

function DeviceLink() {
  const container = React.useRef<HTMLDivElement>(null);
  const from = React.useRef<HTMLSpanElement>(null);
  const to = React.useRef<HTMLSpanElement>(null);
  return <div ref={container} aria-hidden className="relative mb-4 flex h-28 items-center justify-between overflow-hidden rounded-xl bg-canvas px-[15%]">
    <GridPattern width={24} height={24} className="stroke-muted-foreground/15 mask-radial-from-40% mask-radial-to-90%" />
    <span ref={from} className="icon-box relative z-10 size-14 rounded-2xl bg-background shadow-sm [&_svg]:size-6"><Laptop /></span>
    <span ref={to} className="icon-box relative z-10 size-14 rounded-2xl bg-background shadow-sm [&_svg]:size-8"><ArgusMark /></span>
    {[false, true].map((reverse) => <AnimatedBeam key={String(reverse)} containerRef={container} fromRef={from} toRef={to}
      reverse={reverse} curvature={reverse ? 40 : -40} pathColor="var(--muted-foreground)" pathWidth={1.5}
      gradientStartColor="#fc7136" gradientStopColor="#ffbb88" duration={4} />)}
  </div>;
}

function ConnectCommandActions({
  detectedPlatform,
  disabled,
  copyingPlatform,
  onCopy,
}: {
  detectedPlatform: ClientPlatform;
  disabled: boolean;
  copyingPlatform: ClientPlatform | null;
  onCopy: (platform: ClientPlatform) => void | Promise<void>;
}) {
  const t = useT();
  const platforms: ClientPlatform[] =
    detectedPlatform === "windows" ? ["windows", "unix"] : ["unix", "windows"];

  return (
    <div className="grid min-w-0 gap-2">
      {platforms.map((platform) => (
        <Button
          key={platform}
          type="button"
          variant={platform === detectedPlatform ? "default" : "secondary"}
          className="h-11 justify-start"
          disabled={disabled}
          aria-label={t("Copy {0} install command", platformLabel(platform))}
          onClick={() => void onCopy(platform)}
        >
          {platform === "windows" ? (
            <Monitor className="h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <Laptop className="h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          <span className="min-w-0 truncate">
            {copyingPlatform === platform ? t("Copying…") : t("Copy {0}", platformLabel(platform))}
          </span>
          <Copy aria-hidden className="ml-auto" />
        </Button>
      ))}
    </div>
  );
}
