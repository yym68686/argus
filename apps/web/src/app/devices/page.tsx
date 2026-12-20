"use client";

import * as React from "react";
import { Copy, Laptop, Monitor, RefreshCw, Router } from "lucide-react";
import { AnimatedBeam } from "@/components/magicui/animated-beam";
import { GridPattern } from "@/components/magicui/grid-pattern";
import { ArgusMark } from "@/components/argus-ui/brand";
import { toast } from "@/components/argus-ui/notifications";

import { Badge, EmptyState, Fact, InlineError, ContentSection, Skeleton } from "@/components/console-primitives";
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
  return Boolean(host.connected ?? host.online ?? host.runtimeConnected ?? host.controlConnected ?? host.nodeConnected);
}

function platformLabel(platform: ClientPlatform): string {
  return platform === "windows" ? "Windows" : "macOS/Linux";
}

export default function DevicesPage() {
  const [wsUrl] = useGatewayWsUrlState();
  const [detectedPlatform] = React.useState<ClientPlatform>(detectClientPlatform);
  const [hosts, setHosts] = React.useState<HostAgentSummary[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [copyingPlatform, setCopyingPlatform] = React.useState<ClientPlatform | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const autoLoadedForRef = React.useRef<string>("");

  const httpBase = React.useMemo(() => httpBaseFromWsUrl(wsUrl), [wsUrl]);

  const refresh = React.useCallback(
    async () => {
      if (!wsUrl.trim()) return;
      setLoading(true);
      setError(null);
      try {
        const result = await fetchHostAgents(wsUrl);
        setHosts(Array.isArray(result.hosts) ? result.hosts : []);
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
        toast.success(`${platformLabel(copyPlatform)} command copied`);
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
  return (
    <ConsoleShell title="Devices" actions={
      <Button variant="secondary" disabled={loading} onClick={() => void refresh()}><RefreshCw className={loading ? "motion-safe:animate-spin" : ""} />Refresh</Button>
    }>
      {error && <InlineError message={error} />}
      <div className="grid min-w-0 items-start gap-5 @4xl:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
        <ContentSection title="Connect a device" subtitle="Run the install command in a terminal on the device you want to connect.">
          <DeviceLink />
          <ConnectCommandActions detectedPlatform={detectedPlatform}
            disabled={copyingPlatform !== null || !wsUrl.trim() || !httpBase}
            copyingPlatform={copyingPlatform} onCopy={copyInstallCommand} />
          <p className="mt-4 text-xs leading-relaxed text-muted-foreground">Each command works once and expires in six hours. Keep it private. Refresh the list after installation.</p>
        </ContentSection>
        <ContentSection title="Connected devices" icon={<Router />} action={<Badge tone={online ? "success" : "default"}>{online} online</Badge>}>
          {loading && !hosts.length ? <Skeleton className="h-36" /> : hosts.length ? (
            <ul className="record-stack">
              {hosts.map((host) => {
                const connected = hostIsOnline(host);
                return <li key={host.hostId} className="grid min-w-0 gap-4 py-4 first:pt-0">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-medium">{hostLabel(host)}</p>
                      <p className="mt-1 font-mono text-xs text-muted-foreground">{host.hostId}</p>
                    </div>
                    <Badge tone={connected ? "success" : "default"}>{connected ? "Connected" : "Offline"}</Badge>
                  </div>
                  <div className="grid grid-cols-2 gap-3 @2xl:grid-cols-3">
                    <Fact label="Platform" value={host.platform || "Unknown"} />
                    <Fact label="Last seen" value={formatStamp(host.lastSeenAtMs)} />
                    {host.version && <Fact label="Version" value={host.version} mono />}
                  </div>
                </li>;
              })}
            </ul>
          ) : <EmptyState title={error ? "Device list unavailable" : "No devices connected yet"} icon={<Laptop />}
            body={error ? "Refresh to retry." : "Connected computers and their last activity will appear here."} />}
        </ContentSection>
      </div>
    </ConsoleShell>
  );
}

function DeviceLink() {
  const container = React.useRef<HTMLDivElement>(null);
  const from = React.useRef<HTMLSpanElement>(null);
  const to = React.useRef<HTMLSpanElement>(null);
  return <div ref={container} aria-hidden className="relative mb-4 flex h-36 items-center justify-between overflow-hidden rounded-xl bg-canvas px-[15%]">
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
          aria-label={`Copy ${platformLabel(platform)} install command`}
          onClick={() => void onCopy(platform)}
        >
          {platform === "windows" ? (
            <Monitor className="h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <Laptop className="h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          <span className="min-w-0 truncate">
            {copyingPlatform === platform ? "Copying…" : `Copy ${platformLabel(platform)}`}
          </span>
          <Copy aria-hidden className="ml-auto" />
        </Button>
      ))}
    </div>
  );
}
