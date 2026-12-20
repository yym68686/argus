"use client";

import { Badge } from "@/components/console-primitives";
import { useT } from "@/lib/i18n";

type Tone = "success" | "warning" | "danger" | "default" | "primary";
const states = {
  online: ["Online", "success"], offline: ["Offline", "default"],
  initialized: ["Initialized", "success"], ready: ["Ready", "success"], active: ["Active", "success"],
  running: ["Running", "success"], stopped: ["Stopped", "default"],
  connected: ["Connected", "success"], disconnected: ["Disconnected", "default"],
  starting: ["Starting", "warning"], restarting: ["Restarting", "warning"],
  pending: ["Pending", "warning"], creating: ["Creating", "warning"],
  provisioning: ["Starting", "warning"], paused: ["Paused", "warning"],
  delete_failed: ["Deletion failed", "danger"],
  deleting: ["Deleting", "warning"], stopping: ["Stopping", "warning"],
  disabled: ["Disabled", "default"], inactive: ["Inactive", "default"],
  enabled: ["Enabled", "success"], configured: ["Configured", "success"],
  banned: ["Banned", "danger"], expired: ["Expired", "warning"],
  revoked: ["Revoked", "default"], cancelled: ["Cancelled", "default"],
  failed: ["Failed", "danger"], unavailable: ["Unavailable", "warning"],
  completed: ["Completed", "success"], success: ["Succeeded", "success"],
  unknown: ["Unknown", "default"],
} satisfies Record<string, [string, Tone]>;

const aliases: Record<string, keyof typeof states> = {
  ok: "success", succeeded: "success", error: "failed", failure: "failed",
  exited: "stopped", canceled: "cancelled", deployed: "running", initializing: "starting",
};

export function stateInfo(value?: string | null): { label: string; tone: Tone } {
  const id = value?.trim().toLowerCase() || "unknown";
  const key = Object.hasOwn(aliases, id) ? aliases[id] : id;
  if (!Object.hasOwn(states, key)) return { label: value?.trim() || "Unknown", tone: "default" };
  const [label, tone] = states[key as keyof typeof states];
  return { label, tone };
}

export function Status({ value }: { value?: string | null }) {
  const t = useT();
  const state = stateInfo(value);
  return <Badge tone={state.tone}>{t(state.label)}</Badge>;
}
