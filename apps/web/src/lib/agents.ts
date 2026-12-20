type Agent = { provisioningState?: string | null };

export function agentProvisioningState(agent: Agent): "pending" | "ready" | "failed" {
  const normalized = String(agent.provisioningState || "").trim().toLowerCase();
  if (normalized === "pending" || normalized === "failed") return normalized;
  return "ready";
}

export function agentProvisioningTone(agent: Agent): "warning" | "success" | "danger" {
  const state = agentProvisioningState(agent);
  if (state === "pending") return "warning";
  if (state === "failed") return "danger";
  return "success";
}

export function agentProvisioningLabel(agent: Agent): string {
  const state = agentProvisioningState(agent);
  if (state === "pending") return "provisioning";
  if (state === "failed") return "failed";
  return "ready";
}

export function agentMutationToast(agent: Agent | null | undefined, created?: boolean, fallback = "Agent updated"): string {
  if (!agent) return fallback;
  const state = agentProvisioningState(agent);
  if (state === "pending") return "Agent provisioning started";
  if (state === "failed") return "Agent provisioning failed";
  return created === false ? "Agent already exists" : fallback;
}
