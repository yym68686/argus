"use client";
import { useCallback, useEffect, useState } from "react";
import { Ban, KeyRound, RefreshCw, Server, UserRound, Users } from "lucide-react";
import { useT } from "@/lib/i18n";
import { useGatewayWsUrlState, gatewayFetchJson } from "@/lib/gateway";
import { fetchAdminUsers, updateAdminUserBan, updateAdminUserLimits, type AdminUserSummary as User } from "@/lib/admin";
import { formatInt, formatSessionCount, formatWhen } from "@/lib/format";
import { useConfirmDialog } from "@/components/confirm-dialog";
import { ConsoleShell } from "@/components/console-shell";
import { Badge, EmptyState, InlineError, Fact } from "@/components/console-primitives";
import { Button, Input, Select } from "@/components/argus-ui/controls";
import { FormDialog } from "@/components/argus-ui/form-dialog";
import { DataTable, DirectoryTools, Summary, type Column } from "@/components/argus-ui/directory";
import { CompactResources, ResourceFacts, ResourceNote, useResourceColumns } from "@/components/argus-ui/resource-usage";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { UserChannels } from "./user-channels";
import { toast } from "@/components/argus-ui/notifications";

const display = (user: User) => user.email || user.username || String(user.userId);

export default function UsersPage() {
  const t = useT();
  const [url] = useGatewayWsUrlState();
  const { confirm, confirmDialog } = useConfirmDialog();
  const [users, setUsers] = useState<User[]>([]);
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [target, setTarget] = useState<number>();
  const [limit, setLimit] = useState("");
  const [access, setAccess] = useState("");
  const selected = users.find((row) => row.userId === target);
  const sessionTotal = users.reduce<number | null>(
    (sum, user) => sum == null || user.sessionCount == null ? null : sum + user.sessionCount, 0,
  );
  const refresh = useCallback(async () => {
    try {
      setUsers((await fetchAdminUsers(url)).users);
      setError("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [url]);
  useEffect(() => {
    void Promise.resolve().then(() => refresh());
  }, [refresh]);
  const filtered = users.filter((row) =>
    [row.email, row.username, row.userId, row.telegramProfile?.userId].some(
      (v) => v != null && String(v).toLowerCase().includes(search.trim().toLowerCase()),
    ),
  );
  async function change(action: () => Promise<unknown>) {
    setBusy(true);
    try {
      await action();
      setTarget(undefined);
      toast.success(t("Changes saved"));
      await refresh();
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function open(row: User) {
    setLimit(row.maxSessions ? String(row.maxSessions) : "");
    setAccess(row.gatewayAccess);
    setTarget(row.userId);
  }
  async function toggle(row: User) {
    if (
      !row.banned &&
      !(await confirm({
        title: "Suspend user?",
        body: t("Sign out {0} and block access to their sessions.", display(row)),
        confirmLabel: "Suspend",
        tone: "destructive",
      }))
    )
      return;
    await change(() => updateAdminUserBan(url, row.userId, !row.banned));
  }
  const columns: Column<User>[] = [
    {
      key: "user",
      label: "User",
      value: display,
      render: (r) => <>
        <button className="max-w-full text-left font-medium wrap-anywhere text-highlight" onClick={() => open(r)}>
          {display(r)}
        </button>
        <CompactResources row={r} />
      </>,
    },
    {
      key: "status",
      label: "Status",
      value: (r) => Number(r.banned),
      render: (r) => (
        <Badge tone={r.banned ? "danger" : "success"}>
          {t(r.banned ? "Suspended" : r.isAdmin ? "Administrator" : "Active")}
        </Badge>
      ),
    },
    {
      key: "sessions",
      label: "Sessions",
      numeric: true,
      secondary: true,
      value: (r) => r.sessionCount,
      render: (r) => formatSessionCount(r.sessionCount),
    },
    ...useResourceColumns<User>(),
    {
      key: "tokens",
      label: "24h tokens",
      numeric: true,
      secondary: true,
      value: (r) => r.usage24h.totalTokens,
      render: (r) => formatInt(r.usage24h.totalTokens),
    },
    {
      key: "login",
      label: "Last sign-in",
      secondary: true,
      value: (r) => r.lastLoginAtMs,
      render: (r) => formatWhen(r.lastLoginAtMs),
    },
    {
      key: "action",
      label: "Actions",
      className: "text-right",
      render: (r) => (
        <Button variant="ghost" size="sm" onClick={() => open(r)}>
          {t("Manage")}
        </Button>
      ),
    },
  ];
  return (
    <ConsoleShell
      title="Users"
      actions={
        <Button
          disabled={loading || busy}
          variant="secondary"
          onClick={() => {
            setLoading(true);
            void refresh();
          }}
        >
          <RefreshCw />
          {t("Refresh")}
        </Button>
      }
    >
      {error && <InlineError message={error} />}
      <Summary
        loading={loading && !users.length}
        unavailable={!!error && !users.length}
        items={[
          { label: "Users", value: formatInt(users.length), icon: <Users /> },
          { label: "Sessions", value: formatSessionCount(sessionTotal), icon: <Server /> },
          {
            label: "API keys",
            value: formatInt(users.reduce((a, b) => a + b.developerApiKeyCount, 0)),
            icon: <KeyRound />,
          },
          { label: "Suspended", value: formatInt(users.filter((u) => u.banned).length), icon: <Ban /> },
        ]}
      />
      <section className="panel min-w-0 p-4 sm:p-5">
        <DirectoryTools
          label="Search users"
          clearLabel="Clear search"
          query={search}
          onQuery={setSearch}
          loading={loading}
          matched={filtered.length}
          total={users.length}
        />
        <DataTable
          label="Users"
          rows={filtered}
          rowKey={(r) => r.userId}
          columns={columns}
          loading={loading}
          empty={<EmptyState title="No matching users" icon={<Users />} />}
        />
      </section>
      <FormDialog
        open={!!selected}
        title={selected ? display(selected) : t("Users")}
        busy={busy}
        onOpenChange={(open) => {
          if (!open) setTarget(undefined);
        }}
      >
        {selected && (
          <Tabs key={selected.userId} defaultValue="account" className="min-w-0 gap-5">
            <TabsList className="w-full" aria-label={t("Manage")}>
              <TabsTrigger value="account" disabled={busy}><UserRound />{t("Account")}</TabsTrigger>
              <TabsTrigger value="api" disabled={busy}><KeyRound />{t("API settings")}</TabsTrigger>
            </TabsList>
            <TabsContent value="account" className="grid min-w-0 gap-5">
              <div className="info-grid">
                <Fact label="User ID" value={String(selected.userId)} />
                <Fact label="Last sign-in" value={formatWhen(selected.lastLoginAtMs)} />
                <Fact label="Sessions" value={formatSessionCount(selected.sessionCount)} />
                <Fact label="24h tokens" value={formatInt(selected.usage24h.totalTokens)} />
                <Fact label="Telegram" value={String(selected.telegramProfile?.userId ?? "—")} />
                <Fact label="API keys" value={formatInt(selected.developerApiKeyCount)} />
                <ResourceFacts row={selected} />
              </div>
              <ResourceNote row={selected} />
              <form
                className="grid gap-3 border-t pt-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  void change(() =>
                    updateAdminUserLimits(url, selected.userId, { maxSessions: limit ? Number(limit) : null }),
                  );
                }}
              >
                <label className="field">
                  {t("Session limit")}
                  <Input
                    value={limit}
                    type="number"
                    min={1}
                    max={100000}
                    step={1}
                    placeholder={t("Default ({0})", String(selected.defaultMaxSessions ?? "∞"))}
                    onValueChange={setLimit}
                  />
                </label>
                <Button
                  className="justify-self-start"
                  variant="secondary"
                  disabled={busy || limit === String(selected.maxSessions ?? "")}
                  type="submit"
                >
                  {t("Save limit")}
                </Button>
              </form>
              <div className="grid gap-3 border-t pt-4">
                <Select
                  label={t("Gateway API access")}
                  options={["inherit", "allow", "deny"].map((value) => ({ value, label: t(value) }))}
                  value={access}
                  onValueChange={setAccess}
                />
                <Button
                  className="justify-self-start"
                  variant="secondary"
                  disabled={busy || selected.gatewayAccess === access}
                  onClick={() =>
                    void change(() =>
                      gatewayFetchJson(url, `/admin/users/${selected.userId}/channels/gateway/access`, {
                        method: "PUT",
                        body: JSON.stringify({ accessMode: access }),
                      }),
                    )
                  }
                >
                  {t("Save access")}
                </Button>
              </div>
              {!selected.isAdmin && (
                <Button
                  variant={selected.banned ? "secondary" : "destructive"}
                  disabled={busy}
                  onClick={() => void toggle(selected)}
                >
                  {t(selected.banned ? "Restore access" : "Suspend")}
                </Button>
              )}
            </TabsContent>
            <TabsContent value="api" className="min-w-0">
              <UserChannels url={url} userId={selected.userId} busy={busy} setBusy={setBusy} />
            </TabsContent>
          </Tabs>
        )}
      </FormDialog>
      {confirmDialog}
    </ConsoleShell>
  );
}
