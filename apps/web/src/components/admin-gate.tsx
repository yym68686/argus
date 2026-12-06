"use client";

import * as React from "react";
import { usePathname, useRouter } from "next/navigation";
import { AtSign, LockKeyhole } from "lucide-react";

import type { ConsoleUser, IssuedDeveloperApiKey } from "@/lib/auth";
import { fetchAuthMe, fetchAuthStatus, loginWithPassword, logoutSession, registerWithPassword } from "@/lib/auth";
import {
  clearGatewayAuthToken,
  storeGatewayAuthToken,
  storeJustIssuedDeveloperKey,
  useStoredGatewayAuthToken,
  useStoredGatewayWsUrl,
} from "@/lib/gateway";
import { Button, Input } from "@/components/argus-ui/controls";
import { Brand } from "@/components/argus-ui/brand";
import { ThemeButton } from "@/components/argus-ui/theme-button";
import { GlassTabs } from "@/components/liquid-glass/glass-tabs";

interface AdminGateProps {
  children: React.ReactNode;
}

interface AuthContextValue {
  user: ConsoleUser | null;
  token: string;
  hasUsers: boolean;
  allowRegistration: boolean;
  loading: boolean;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = React.createContext<AuthContextValue | null>(null);
const ADMIN_ONLY_PATH_PREFIXES = ["/workbench", "/usage", "/users", "/settings", "/nodes", "/session-fleet"];
const NOOP_SUBSCRIBE = () => () => {};

export function useAuth(): AuthContextValue {
  const value = React.useContext(AuthContext);
  if (!value) {
    throw new Error("useAuth must be used within AdminGate");
  }
  return value;
}

export function AdminGate({ children }: AdminGateProps) {
  const wsUrl = useStoredGatewayWsUrl();
  const storedToken = useStoredGatewayAuthToken();
  const pathname = usePathname() || "/";
  const router = useRouter();

  const hydrated = React.useSyncExternalStore(NOOP_SUBSCRIBE, () => true, () => false);
  const [user, setUser] = React.useState<ConsoleUser | null>(null);
  const [hasUsers, setHasUsers] = React.useState(false);
  const [allowRegistration, setAllowRegistration] = React.useState(true);
  const [requireInvite, setRequireInvite] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [submitting, setSubmitting] = React.useState(false);
  const [mode, setMode] = React.useState<"login" | "register">("login");
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [inviteCode, setInviteCode] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);

  const adminRouteRequested = React.useMemo(
    () =>
      ADMIN_ONLY_PATH_PREFIXES.some((prefix) =>
        prefix === pathname ? true : pathname === prefix || pathname.startsWith(`${prefix}/`)
      ),
    [pathname]
  );

  const refreshSession = React.useCallback(
    async (tokenOverride?: string | null) => {
      const effectiveToken = (tokenOverride ?? storedToken).trim();
      setLoading(true);
      try {
        const statusResult = await fetchAuthStatus(wsUrl);
        setHasUsers(Boolean(statusResult.hasUsers));
        setAllowRegistration(Boolean(statusResult.allowRegistration));
        setRequireInvite(Boolean(statusResult.requireInvite));

        if (!effectiveToken) {
          setUser(null);
          setMode(statusResult.hasUsers || !statusResult.allowRegistration ? "login" : "register");
          setError(null);
          return;
        }

        const me = await fetchAuthMe(wsUrl, effectiveToken);
        setUser(me.user);
        setMode(me.user ? "login" : statusResult.hasUsers ? "login" : "register");
        setError(null);
      } catch (nextError) {
        clearGatewayAuthToken();
        setUser(null);
        const fallbackStatus = await fetchAuthStatus(wsUrl).catch(() => null);
        if (fallbackStatus) {
          setHasUsers(Boolean(fallbackStatus.hasUsers));
          setAllowRegistration(Boolean(fallbackStatus.allowRegistration));
          setRequireInvite(Boolean(fallbackStatus.requireInvite));
          setMode(fallbackStatus.hasUsers || !fallbackStatus.allowRegistration ? "login" : "register");
        }
        setError(null);
      } finally {
        setLoading(false);
      }
    },
    [storedToken, wsUrl]
  );

  React.useEffect(() => {
    if (!hydrated) return;
    const run = async () => {
      await Promise.resolve();
      await refreshSession();
    };
    void run();
  }, [hydrated, refreshSession]);

  React.useEffect(() => {
    if (!hydrated) return;
    if (pathname !== "/") return;
    router.replace("/dashboard");
  }, [hydrated, pathname, router]);

  React.useEffect(() => {
    if (loading) return;
    if (!user) return;
    if (user.isAdmin) return;
    if (!adminRouteRequested) return;
    router.replace("/dashboard");
  }, [adminRouteRequested, loading, router, user]);

  const handleSubmit = React.useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      setSubmitting(true);
      setError(null);
      try {
        if (mode === "register" && !allowRegistration) {
          throw new Error("Registration is currently disabled");
        }
        const result =
          mode === "register"
            ? await registerWithPassword(wsUrl, { email: email.trim(), password, inviteCode: inviteCode.trim() })
            : await loginWithPassword(wsUrl, { identity: email.trim(), password });
        storeGatewayAuthToken(result.sessionToken);
        setUser(result.user);
        setHasUsers(true);
        setPassword("");
        if (mode === "register" && result.issuedDeveloperApiKey) {
          storeJustIssuedDeveloperKey(result.issuedDeveloperApiKey as IssuedDeveloperApiKey);
          router.replace("/api-keys");
        }
      } catch (nextError) {
        setError((nextError as Error)?.message || String(nextError));
      } finally {
        setSubmitting(false);
      }
    },
    [allowRegistration, email, inviteCode, mode, password, router, wsUrl]
  );

  const logout = React.useCallback(async () => {
    const token = storedToken.trim();
    try {
      if (token) {
        await logoutSession(wsUrl, token);
      }
    } catch {
      // ignore logout API errors; local sign-out still wins
    } finally {
      clearGatewayAuthToken();
      setUser(null);
      setPassword("");
      setMode(hasUsers || !allowRegistration ? "login" : "register");
      router.replace("/dashboard");
    }
  }, [allowRegistration, hasUsers, router, storedToken, wsUrl]);

  const refresh = React.useCallback(async () => {
    await refreshSession(storedToken);
  }, [refreshSession, storedToken]);

  const contextValue = React.useMemo<AuthContextValue>(
    () => ({
      user,
      token: storedToken,
      hasUsers,
      allowRegistration,
      loading: loading || !hydrated,
      refresh,
      logout,
    }),
    [allowRegistration, hasUsers, hydrated, loading, logout, refresh, storedToken, user]
  );

  if (!hydrated || loading || (adminRouteRequested && user && !user.isAdmin)) {
    return (
      <main id="argus-main" tabIndex={-1} className="grid min-h-dvh place-items-center p-4" aria-busy="true">
        <section className="min-w-0 w-full max-w-md rounded-2xl border border-black/10 bg-white p-4 dark:border-white/10 dark:bg-white/5" role="status">
          <Brand />
          <p className="mt-5 text-sm text-neutral-600 dark:text-neutral-400">{user && adminRouteRequested && !user.isAdmin ? "Redirecting…" : "Loading workspace…"}</p>
        </section>
      </main>
    );
  }

  if (!user) {
    return (
      <AuthContext.Provider value={contextValue}>
        <main id="argus-main" tabIndex={-1} className="mx-auto grid min-h-dvh w-full max-w-5xl content-center items-start gap-3 p-3 lg:grid-cols-2">
          <div className="grid min-w-0 content-start gap-3 rounded-2xl border border-black/10 bg-black/5 p-4 dark:border-white/10 dark:bg-white/5">
            <div className="flex items-center justify-between gap-4">
              <Brand />
              <ThemeButton />
            </div>
            <div>
              <p className="mb-1 text-xs font-medium text-neutral-600 dark:text-neutral-400"><span /> Gateway operations</p>
              <p className="text-2xl font-semibold">Your agent workspace.</p>
              <p className="max-w-prose text-sm text-neutral-600 dark:text-neutral-400">Connect devices, manage agents and credentials, and follow gateway activity in one place.</p>
            </div>
          </div>

          <section className="min-w-0 w-full max-w-md rounded-2xl border border-black/10 bg-white p-4 dark:border-white/10 dark:bg-white/5" aria-labelledby="mx-auto grid min-h-dvh w-full max-w-5xl content-center items-start gap-3 p-3 lg:grid-cols-2-title">
            <p className="mb-1 text-xs font-medium text-neutral-600 dark:text-neutral-400">Workspace access</p>
            <h1 id="mx-auto grid min-h-dvh w-full max-w-5xl content-center items-start gap-3 p-3 lg:grid-cols-2-title" className="mt-2 text-3xl font-semibold tracking-tight">
              {mode === "register" ? "Create your account" : "Sign in to Argus"}
            </h1>

            {allowRegistration ? (
              <GlassTabs
                aria-label="Account access"
                className="mt-5"
                size="lg"
                value={mode}
                options={[
                  { value: "login", label: "Sign in" },
                  { value: "register", label: "Create account" },
                ]}
                onValueChange={(next) => {
                  setMode(next);
                  setPassword("");
                  setError(null);
                }}
              />
            ) : (
              <p className="mt-3 text-sm leading-6 text-neutral-600 dark:text-neutral-400">
                Registration is disabled on this gateway. Sign in with an existing account.
              </p>
            )}

            <form className="mt-6 grid gap-4" onSubmit={handleSubmit} aria-busy={submitting}>
              <div className="grid gap-2">
                <label className="block text-sm font-medium text-neutral-700 dark:text-neutral-300" htmlFor="argus-email">
                  {mode === "login" ? "Email or Telegram ID" : "Email"}
                </label>
                <Input
                  id="argus-email"
                  name="email"
                  size="lg"
                  type={mode === "login" ? "text" : "email"}
                  autoComplete={mode === "login" ? "username" : "email"}
                  value={email}
                  onValueChange={setEmail}
                  placeholder={mode === "login" ? "name@example.com or Telegram ID" : "name@example.com"}
                  spellCheck={false}
                />
              </div>
              <div className="grid gap-2">
                <label className="block text-sm font-medium text-neutral-700 dark:text-neutral-300" htmlFor="argus-password">Password</label>
                <Input
                  id="argus-password"
                  name="password"
                  size="lg"
                  type="password"
                  autoComplete={mode === "login" ? "current-password" : "new-password"}
                  value={password}
                  onValueChange={setPassword}
                  placeholder="Password"
                  spellCheck={false}
                />
              </div>
              {mode === "register" && requireInvite ? (
                <div className="grid gap-2">
                  <label className="block text-sm font-medium text-neutral-700 dark:text-neutral-300" htmlFor="argus-invite">Invite code</label>
                  <Input id="argus-invite" name="invite" size="lg" value={inviteCode} onValueChange={setInviteCode}
                    clearable={false} placeholder="Invite code" autoComplete="off" spellCheck={false} />
                </div>
              ) : null}
              {error ? <p role="alert" className="rounded-xl border border-red-600/40 dark:border-red-400/40 bg-red-600/10 p-3 text-sm text-red-700 dark:text-red-300">{error}</p> : null}
              <Button type="submit" size="lg" className="w-full" disabled={submitting || (mode === "register" && !allowRegistration)}
                iconPosition="start" icon={mode === "register" ? <AtSign aria-hidden="true" /> : <LockKeyhole aria-hidden="true" />}>
                {submitting ? "Working…" : mode === "register" ? "Create account" : "Sign in"}
              </Button>
            </form>
          </section>
        </main>
      </AuthContext.Provider>
    );
  }

  return <AuthContext.Provider value={contextValue}>{children}</AuthContext.Provider>;
}
