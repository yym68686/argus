import { gatewayFetchJson, httpBaseFromWsUrl } from "@/lib/gateway";

const callback = "https://argus.fugue.pro/api-keys";
const issuer = "https://0-0.pro/oauth/authorize";

async function exchange<T>(wsUrl: string, path: "start" | "complete", body: object) {
  if (httpBaseFromWsUrl(wsUrl) !== window.location.origin) throw new Error("Unexpected gateway");
  return gatewayFetchJson<T>(wsUrl, "/me/zerozero/" + path, {
    method: "POST", body: JSON.stringify(body), redirect: "error",
  });
}

export async function connectZeroZero(wsUrl: string) {
  const { url } = await exchange<{ url: string }>(wsUrl, "start", {});
  const target = new URL(url);
  if (target.origin + target.pathname !== issuer || target.username || target.password ||
      target.searchParams.get("client_id") !== "argus" || target.searchParams.get("redirect_uri") !== callback) {
    throw new Error("Invalid authorization link");
  }
  window.location.assign(target.href);
}

export async function finishZeroZero(wsUrl: string) {
  const params = new URLSearchParams(window.location.hash.slice(1));
  if (!params.has("state") && !params.has("code") && !params.has("error")) return;
  window.history.replaceState(window.history.state, "", window.location.pathname);
  const state = params.get("state");
  const code = params.get("code");
  const error = params.get("error");
  if (!state || params.size !== 2 || !(code || error === "access_denied")) throw new Error("Invalid authorization");
  const result = await exchange<{ connected?: boolean; cancelled?: boolean }>(
    wsUrl, "complete", code ? { state, code } : { state, error },
  );
  if (result.connected) return "connected";
  if (result.cancelled) return "cancelled";
  throw new Error("Connection not confirmed");
}
