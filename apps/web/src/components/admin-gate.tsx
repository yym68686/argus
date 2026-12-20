"use client";

import * as React from "react";
import { usePathname, useRouter } from "next/navigation";
import { ArrowRight, Eye, EyeOff, LoaderCircle, LockKeyhole, Mail, Ticket } from "lucide-react";

import type { ConsoleUser, IssuedDeveloperApiKey } from "@/lib/auth";
import { SessionExpiredError, fetchAuthMe, fetchAuthStatus, loginWithPassword, logoutSession, registerWithPassword } from "@/lib/auth";
import {
  clearGatewayAuthToken,
  defaultWsUrl,
  sanitizeGatewayWsUrl,
  storeGatewayWsUrl,
  storeGatewayAuthToken,
  storeJustIssuedDeveloperKey,
  useStoredGatewayAuthToken,
  useStoredGatewayWsUrl,
} from "@/lib/gateway";
import { Button, Input } from "@/components/argus-ui/controls";
import { ShimmerButton } from "@/components/magicui/shimmer-button";
import { BlurFade } from "@/components/magicui/blur-fade";
import { useReducedMotion } from "motion/react";
import { OrbitArt } from "@/components/argus-ui/orbit-art";
import { Brand } from "@/components/argus-ui/brand";
import { ThemeButton } from "@/components/argus-ui/theme-button";
import { administration, pages } from "@/lib/pages";
import { InlineError } from "@/components/console-primitives";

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
  const pathname = usePathname()?.replace(/\/$/, "") || "/";
  const router = useRouter();

  const hydrated = React.useSyncExternalStore(NOOP_SUBSCRIBE, () => true, () => false);
  const [user, setUser] = React.useState<ConsoleUser | null>(null);
  const [hasUsers, setHasUsers] = React.useState(false);
  const [allowRegistration, setAllowRegistration] = React.useState(true);
  const [requireInvite, setRequireInvite] = React.useState(false);
  const [showPassword, setShowPassword] = React.useState(false);
  const [unavailable, setUnavailable] = React.useState(false);
  const [checkedToken, setCheckedToken] = React.useState("");
  const checkId = React.useRef(0);
  const reducedMotion = useReducedMotion();
  const [loading, setLoading] = React.useState(true);
  const [submitting, setSubmitting] = React.useState(false);
  const [mode, setMode] = React.useState<"login" | "register">("login");
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [inviteCode, setInviteCode] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);

  const adminRouteRequested = administration.some(({ href }) => pathname === href || pathname.startsWith(`${href}/`));

  const refresh = React.useCallback(async () => {
    const id = ++checkId.current;
    const effectiveToken = storedToken.trim();
    setLoading(true);
    try {
      const statusResult = await fetchAuthStatus(wsUrl);
      if (id !== checkId.current) return;
      setUnavailable(false);
      setHasUsers(Boolean(statusResult.hasUsers));
      setAllowRegistration(Boolean(statusResult.allowRegistration));
      setRequireInvite(Boolean(statusResult.requireInvite));

      if (!effectiveToken) {
        setCheckedToken("");
        setUser(null);
        setMode(statusResult.hasUsers || !statusResult.allowRegistration ? "login" : "register");
        setError(null);
        return;
      }

      const me = await fetchAuthMe(wsUrl, effectiveToken);
      if (id !== checkId.current) return;
      if (!me.user) throw new Error("Could not load your account.");
      setCheckedToken(effectiveToken);
      setUser(me.user);
      setMode("login");
      setError(null);
    } catch (nextError) {
      if (id !== checkId.current) return;
      setUser(null);
      setCheckedToken("");
      if (nextError instanceof SessionExpiredError) {
        storeJustIssuedDeveloperKey(null);
        clearGatewayAuthToken();
        setMode("login");
      } else {
        setUnavailable(true);
        setError((nextError as Error)?.message || "The gateway did not respond.");
      }
    } finally {
      if (id === checkId.current) setLoading(false);
    }
  }, [storedToken, wsUrl, setLoading, setUnavailable, setHasUsers, setAllowRegistration,
    setRequireInvite, setCheckedToken, setUser, setMode, setError]);

  React.useEffect(() => {
    if (!hydrated) return;
    void Promise.resolve().then(refresh);
    return () => { checkId.current += 1; };
  }, [hydrated, refresh]);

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

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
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
      if (!result.sessionToken?.trim()) throw new Error("The gateway returned no session. Please try again.");
      storeJustIssuedDeveloperKey(null);
      storeGatewayAuthToken(result.sessionToken);
      setShowPassword(false);
      setInviteCode("");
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
  }

  const logout = React.useCallback(async () => {
    const token = storedToken.trim();
    try {
      if (token) {
        await logoutSession(wsUrl, token);
      }
    } catch {
      // ignore logout API errors; local sign-out still wins
    } finally {
      checkId.current += 1;
      clearGatewayAuthToken();
      storeJustIssuedDeveloperKey(null);
      setUser(null);
      setEmail("");
      setShowPassword(false);
      setPassword("");
      setMode(hasUsers || !allowRegistration ? "login" : "register");
      router.replace("/dashboard");
    }
  }, [allowRegistration, hasUsers, router, storedToken, wsUrl]);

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

  const redirecting = adminRouteRequested && user && !user.isAdmin;
  if (!hydrated || loading || redirecting || (!unavailable && storedToken !== checkedToken)) {
    return (
      <main id="argus-main" tabIndex={-1} className="grid min-h-dvh place-content-center gap-4" aria-busy="true">
        <title>Argus · Agent gateway</title>
        <div className="grid justify-items-center gap-4" role="status">
          <Brand />
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <LoaderCircle aria-hidden className="size-4 motion-safe:animate-spin" />
            {redirecting ? "Redirecting…" : "Loading workspace…"}
          </p>
        </div>
      </main>
    );
  }

  if (user) {
    const page = pages.find(({ href }) => href === pathname);
    return <AuthContext.Provider value={contextValue}>
      <title>{`${page?.label || "Page not found"} · Argus`}</title>
      {children}
    </AuthContext.Provider>;
  }
  const register = mode === "register";
  const host = URL.canParse(wsUrl) ? new URL(wsUrl).host : "";
  return (
    <main id="argus-main" tabIndex={-1} className="access">
      <title>{`${unavailable ? "Gateway unavailable" : register ? "Create account" : "Sign in"} · Argus`}</title>
      <div className="access-art">
        <OrbitArt />
        <Brand className="access-brand" />
        <div className="access-caption">
          <span className={unavailable ? "text-amber-300" : "text-emerald-300"} aria-hidden="true" />
          <span>{unavailable ? "Gateway unavailable" : "Gateway online"}</span>
          {host && <span className="truncate font-mono text-xs text-white/60">{host}</span>}
        </div>
      </div>
      <div className="access-panel">
        <div className="access-tools"><ThemeButton /></div>
        <BlurFade className="w-full max-w-[380px]" duration={reducedMotion ? 0 : .3} initial={reducedMotion ? false : "hidden"} direction="up">
          <section aria-labelledby="sign-in-title">
            <h1 id="sign-in-title" className="text-[clamp(1.875rem,3vw,2.25rem)] leading-tight font-semibold tracking-[-.048em]">
              {unavailable ? "Can’t reach the gateway" : register ? "Create your account" : "Sign in to Argus"}
            </h1>
            {unavailable ? (
              <div className="mt-6 grid gap-5">
                <InlineError message={error || "The gateway did not respond."} />
                <Button onClick={() => void refresh()}>Try again</Button>
                {wsUrl !== sanitizeGatewayWsUrl(defaultWsUrl()) && (
                  <Button variant="secondary" onClick={() => {
                    storeJustIssuedDeveloperKey(null);
                    clearGatewayAuthToken();
                    storeGatewayWsUrl(defaultWsUrl());
                    window.location.reload();
                  }}>Reset gateway and sign out</Button>
                )}
              </div>
            ) : <>
              <p className="mt-2 text-[15px] leading-relaxed text-muted-foreground">
                {register ? "Set up a new workspace on this gateway." : "Access your agents, sessions and devices."}
              </p>
              <form className="mt-8 grid gap-5" onSubmit={handleSubmit} aria-busy={submitting}>
                <div className="field">
                  <label htmlFor="argus-email">{register ? "Email" : "Email or Telegram ID"}</label>
                  <Input id="argus-email" name="email" size="lg" required start={<Mail aria-hidden />}
                    type={register ? "email" : "text"} autoComplete={register ? "email" : "username"}
                    value={email} onValueChange={setEmail} placeholder={register ? "name@example.com" : "Email address or Telegram ID"}
                    autoCapitalize="none" spellCheck={false} />
                </div>
                <div className="field">
                  <label htmlFor="argus-password">Password</label>
                  <Input id="argus-password" name="password" size="lg" required start={<LockKeyhole aria-hidden />}
                    type={showPassword ? "text" : "password"} autoComplete={register ? "new-password" : "current-password"}
                    value={password} onValueChange={setPassword} placeholder={register ? "Create a password" : "Enter your password"}
                    end={<button type="button" className="action-icon" aria-label={showPassword ? "Hide password" : "Show password"}
                      onClick={() => setShowPassword(!showPassword)}>{showPassword ? <EyeOff /> : <Eye />}</button>} />
                </div>
                {register && requireInvite && <div className="field">
                  <label htmlFor="argus-invite">Invite code</label>
                  <Input id="argus-invite" name="invite" size="lg" required start={<Ticket aria-hidden />}
                    value={inviteCode} onValueChange={setInviteCode} placeholder="Enter your invite code" autoComplete="off" spellCheck={false} />
                </div>}
                {error && <InlineError message={error} />}
                <ShimmerButton type="submit" disabled={submitting} background="var(--primary)" borderRadius="10px" shimmerSize="1.5px"
                  className="mt-2 h-12 w-full gap-2 text-[15px] font-semibold text-primary-foreground hover:brightness-105 disabled:opacity-60">
                  {submitting ? <LoaderCircle className="size-4 motion-safe:animate-spin" /> : <>{register ? "Create account" : "Sign in"}<ArrowRight className="size-4" /></>}
                </ShimmerButton>
              </form>
              {allowRegistration && <p className="mt-7 text-center text-muted-foreground">
                {register ? "Already have an account?" : "New to Argus?"}{" "}
                <button className="text-action" disabled={submitting} onClick={() => {
                  setMode(register ? "login" : "register");
                  setShowPassword(false);
                  setPassword("");
                  setError(null);
                }}>{register ? "Sign in" : "Create account"}</button>
              </p>}
            </>}
          </section>
        </BlurFade>
      </div>
    </main>
  );
}
