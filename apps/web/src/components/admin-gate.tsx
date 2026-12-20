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
import { LanguageButton } from "@/components/argus-ui/language";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";
import { ThemeButton } from "@/components/argus-ui/theme-button";
import { administration, pages } from "@/lib/pages";
import { InlineError, Skeleton } from "@/components/console-primitives";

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
  const t = useT();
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
        setError((previous) => previous === "Your session has expired. Sign in again." ? previous : null);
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
        setError(nextError.message);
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
    return <AccessPending account={hydrated ? Boolean(storedToken) : undefined} page={pathname} />;
  }

  if (user) {
    const page = pages.find(({ href }) => href === pathname);
    return <AuthContext.Provider value={contextValue}>
      <title>{`${t(page?.label || "Page not found")} · Argus`}</title>
      {children}
    </AuthContext.Provider>;
  }
  const register = mode === "register";
  const host = URL.canParse(wsUrl) ? new URL(wsUrl).host : "";
  return (
    <main id="argus-main" tabIndex={-1} className="access">
      <title>{`${t(unavailable ? "Gateway unavailable" : register ? "Create account" : "Sign in")} · Argus`}</title>
      <div className="access-art">
        <OrbitArt />
        <Brand className="access-brand" />
      </div>
      <div className="access-panel">
        <div className="access-tools flex items-center gap-2"><LanguageButton /><ThemeButton /></div>
        <BlurFade className="w-full max-w-[380px]" duration={reducedMotion ? 0 : .3} initial={reducedMotion ? false : "hidden"} direction="up">
          <section aria-labelledby="sign-in-title">
            <h1 id="sign-in-title" className="text-[clamp(1.875rem,3vw,2.25rem)] leading-tight font-semibold tracking-[-.048em]">
              {unavailable ? t("Can’t reach the gateway") : register ? t("Create your account") : t("Sign in to Argus")}
            </h1>
            {unavailable ? (
              <div className="mt-6 grid gap-5">
                {host && <p className="font-mono text-xs text-muted-foreground">{host}</p>}
                <InlineError message={error || t("The gateway did not respond.")} />
                <Button onClick={() => void refresh()}>{t("Try again")}</Button>
                {wsUrl !== sanitizeGatewayWsUrl(defaultWsUrl()) && (
                  <Button variant="secondary" onClick={() => {
                    storeJustIssuedDeveloperKey(null);
                    clearGatewayAuthToken();
                    storeGatewayWsUrl(defaultWsUrl());
                    window.location.reload();
                  }}>{t("Reset gateway and sign out")}</Button>
                )}
              </div>
            ) : <>
              <div className="mt-3 flex min-w-0 items-center gap-2 text-[13px] text-muted-foreground">
                <span aria-hidden className="size-1.5 rounded-full bg-positive" />
                <span>{t("Gateway online")}</span>{host && <span className="min-w-0 truncate">· {host}</span>}
              </div>
              <form className="mt-8 grid gap-5" onSubmit={handleSubmit} aria-busy={submitting}>
                <div className="field">
                  <label htmlFor="argus-email">{register ? t("Email") : t("Email or Telegram ID")}</label>
                  <Input id="argus-email" name="email" size="lg" required start={<Mail aria-hidden />}
                    type={register ? "email" : "text"} autoComplete={register ? "email" : "username"}
                    value={email} onValueChange={setEmail} placeholder={register ? "name@example.com" : t("Email address or Telegram ID")}
                    autoCapitalize="none" spellCheck={false} />
                </div>
                <div className="field">
                  <label htmlFor="argus-password">{t("Password")}</label>
                  <Input id="argus-password" name="password" size="lg" required minLength={register ? 8 : undefined} start={<LockKeyhole aria-hidden />}
                    type={showPassword ? "text" : "password"} autoComplete={register ? "new-password" : "current-password"}
                    value={password} onValueChange={setPassword} placeholder={register ? t("At least 8 characters") : t("Enter your password")}
                    end={<button type="button" className="action-icon" aria-label={showPassword ? t("Hide password") : t("Show password")}
                      onClick={() => setShowPassword(!showPassword)}>{showPassword ? <EyeOff /> : <Eye />}</button>} />
                </div>
                {register && requireInvite && <div className="field">
                  <label htmlFor="argus-invite">{t("Invite code")}</label>
                  <Input id="argus-invite" name="invite" size="lg" required start={<Ticket aria-hidden />}
                    value={inviteCode} onValueChange={setInviteCode} placeholder={t("Enter your invite code")} autoComplete="off" spellCheck={false} />
                </div>}
                {error && <InlineError message={error} />}
                <ShimmerButton type="submit" disabled={submitting} background="var(--primary)" borderRadius="10px" shimmerSize="1.5px"
                  className="mt-2 h-12 w-full gap-2 text-[15px] font-semibold text-primary-foreground hover:brightness-105 disabled:opacity-60">
                  {submitting ? <><LoaderCircle aria-hidden className="size-4 motion-safe:animate-spin" />{t(register ? "Creating…" : "Signing in…")}</> : <>{t(register ? "Create account" : "Sign in")}<ArrowRight className="size-4" /></>}
                </ShimmerButton>
              </form>
              {allowRegistration && <p className="mt-7 text-center text-muted-foreground">
                {register ? t("Already have an account?") : t("New to Argus?")}{" "}
                <button className="text-action" disabled={submitting} onClick={() => {
                  setMode(register ? "login" : "register");
                  setShowPassword(false);
                  setPassword("");
                  setError(null);
                }}>{register ? t("Sign in") : t("Create account")}</button>
              </p>}
            </>}
          </section>
        </BlurFade>
      </div>
    </main>
  );
}

function AccessPending({ account, page }: { account?: boolean; page: string }) {
  const t = useT();
  const chat = page === "/workbench";
  const overview = ["/", "/dashboard", "/usage"].includes(page);
  const directory = ["/agents", "/my-sessions", "/session-fleet"].includes(page);
  const cards = overview || chat || page === "/settings" || page === "/devices";
  const fitted = chat || page === "/users";
  const pending = t("Loading workspace…");
  return <main id="argus-main" tabIndex={-1} aria-busy="true" aria-label={pending}>
    <title>{pending + " · Argus"}</title>
    {account !== false && <div data-initial-shell={account === undefined ? "account" : undefined}>
      <div className="mx-auto flex h-[4.25rem] max-w-[100rem] items-center gap-8 border-b bg-background px-5 md:px-8 xl:px-10 [@media(max-height:560px)]:h-12">
        <Brand /><Skeleton className="hidden h-5 w-[36%] md:block" /><Skeleton className="ml-auto size-8 rounded-full" />
      </div>
      <div className={cn("@container mx-auto grid w-full min-w-0 gap-6 px-5 py-7 md:px-8 md:py-9 xl:px-12", fitted ? "max-w-[100rem] gap-4 py-4 md:py-6" : "max-w-[86rem]")}>
        <div className="flex h-10 items-center justify-between gap-6"><Skeleton className="h-8 w-36" /><Skeleton className="h-9 w-24" /></div>
        {page === "/usage" && <div className="panel grid grid-cols-2 gap-3 p-5 @3xl:grid-cols-4">{[0,1,2,3].map((key) =>
          <div className="grid gap-2" key={key}><Skeleton className="h-4 w-24" /><Skeleton className="h-11" /></div>)}</div>}
        {directory && <div className="summary-strip panel">{[0,1,2,3].map((key) =>
          <div key={key}><Skeleton className="h-5 w-24" /><Skeleton className="h-7 w-14" /></div>)}</div>}
        {overview && <div className="grid grid-cols-2 gap-3 @3xl:grid-cols-4 @3xl:gap-5">{[0, 1, 2, 3].map((index) =>
          <div className="panel grid gap-4 p-5" key={index}><Skeleton className="h-4 w-24" /><Skeleton className="h-8 w-20" /></div>)}</div>}
        <div className={cn("grid min-w-0 gap-5", fitted && "min-h-[max(15rem,calc(100dvh-11rem))]", chat ? "lg:grid-cols-[18rem_1fr] xl:grid-cols-[20rem_1fr]" : cards && "@4xl:grid-cols-[1.4fr_1fr]")}>
          <div className="panel grid content-start gap-4 p-5">
            <Skeleton className="h-9 w-56" />
            {directory && <Skeleton className="h-11" />}
            {Array.from({ length: page === "/users" ? 8 : 4 }, (_, key) => <div key={key} className="flex h-10 items-center justify-between gap-5">
              <Skeleton className="h-4 w-2/5" /><Skeleton className="h-5 w-1/4" />
              {!chat && <Skeleton className="h-5 w-1/6" />}</div>)}
          </div>
          {cards && <div className="panel grid min-h-48 content-between gap-10 p-5">
            <Skeleton className="h-6 w-36" /><Skeleton className="h-14" />
          </div>}
        </div>
      </div>
    </div>}
    {account !== true && <div className="access" data-initial-shell={account === undefined ? "guest" : undefined}>
      <div className="access-art"><OrbitArt /><Brand className="access-brand" /></div>
      <div className="access-panel">
        <div className="grid w-full max-w-[380px] gap-6">
          <Skeleton className="h-10 w-56" />
          <Skeleton className="h-4 w-32" />
          {[0,1].map((key) => <div key={key} className="grid gap-2"><Skeleton className="h-4 w-24" /><Skeleton className="h-12" /></div>)}
          <Skeleton className="h-12" />
        </div>
      </div>
    </div>}
    <span className="sr-only" role="status">{pending}</span>
  </main>;
}
