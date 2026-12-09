import { Alert, AlertDescription, AlertTitle } from "@media-ref/ui/components/alert";
import { Button } from "@media-ref/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@media-ref/ui/components/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@media-ref/ui/components/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@media-ref/ui/components/dropdown-menu";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@media-ref/ui/components/empty";
import { Field, FieldDescription, FieldLabel } from "@media-ref/ui/components/field";
import { Input } from "@media-ref/ui/components/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@media-ref/ui/components/input-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@media-ref/ui/components/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@media-ref/ui/components/table";
import { ToggleGroup, ToggleGroupItem } from "@media-ref/ui/components/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@media-ref/ui/components/tooltip";
import { cn } from "@media-ref/ui/lib/utils";
import {
  RiAddLine,
  RiCheckLine,
  RiDeleteBinLine,
  RiEditLine,
  RiErrorWarningLine,
  RiFileCopyLine,
  RiKey2Line,
  RiMailSendLine,
  RiMoreLine,
  RiShieldKeyholeLine,
} from "@remixicon/react";
import { Skeleton } from "@media-ref/ui/components/skeleton";
import { ConnectError } from "@connectrpc/connect";
import { extractConnectErrorInfo } from "@media-ref/client";
import { ApiKeyScope } from "@media-ref/client/internal";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { useCallback, useEffect, useMemo, useState } from "react";
import { KeyPermissionsField } from "#/components/key-permissions-field";
import { TopNav } from "#/components/top-nav";
import { useAppStore } from "#/lib/app-store";
import { formatCount, formatDate, formatRelativeTime } from "#/lib/format";
import { apiKeyFromProto, OTHER_USAGE_SERIES, stackHeights, usageByKey } from "#/lib/mappers";
import { apiKeysQuery, apiUsageQuery, browserClients } from "#/lib/queries";
import type { ApiKeyItem } from "#/lib/types";

export const Route = createFileRoute("/api-keys")({
  component: ApiKeysPage,
});

const apiKeysTableFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof apiKeysTableFeatures, ApiKeyItem>();
const NO_KEYS: ApiKeyItem[] = [];
const DAY_SECONDS = 86_400;
const ALL_KEYS = "all";
const KEY_SERIES_COLORS = ["bg-chart-3", "bg-chart-1", "bg-chart-5", "bg-chart-2", "bg-chart-4"];
const OTHER_SERIES_COLOR = "bg-muted-foreground/60";
const MAX_CLIENT_ROWS = 8;
const ENDPOINT_LABELS: Record<string, string> = {
  get_media: "查单个媒体",
  batch_get_media: "批量查媒体",
  create_change_request: "提交变更单",
};

function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!local || !domain) return email;
  const visible = local.slice(0, Math.min(3, local.length));
  return `${visible}***@${domain}`;
}

function errorMessage(error: unknown): string {
  return extractConnectErrorInfo(ConnectError.from(error)).message || "操作失败，请稍后重试";
}

/** Rounds the chart ceiling up to 1/2/5 × 10ⁿ (at least 10) so the half-way gridline stays round. */
function niceCeiling(n: number): number {
  if (n <= 10) return 10;
  const magnitude = 10 ** Math.floor(Math.log10(n));
  return [1, 2, 5].map((m) => m * magnitude).find((v) => v >= n) ?? 10 * magnitude;
}

function formatAxis(n: number): string {
  return n >= 1000 ? `${n / 1000}k` : String(n);
}

function ApiKeysPage() {
  const { user, sessionChecked, resendVerificationEmail, deleteAccount } = useAppStore();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const isEmailVerified = user?.emailVerified ?? false;
  const isReviewer = user?.role === "reviewer" || user?.role === "owner";
  const keysQuery = useQuery({ ...apiKeysQuery(), enabled: isEmailVerified });
  const usageQuery = useQuery({ ...apiUsageQuery(), enabled: isEmailVerified });
  const lastUsedMap = useMemo(
    () => new Map(Object.entries(usageQuery.data?.lastUsed ?? {})),
    [usageQuery.data?.lastUsed],
  );
  const apiKeys = useMemo(
    () =>
      keysQuery.data ? keysQuery.data.map((key) => apiKeyFromProto(key, lastUsedMap)) : NO_KEYS,
    [keysQuery.data, lastUsedMap],
  );
  const usage = usageQuery.data?.days ?? [];

  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [canSubmit, setCanSubmit] = useState(false);
  const [canReview, setCanReview] = useState(false);
  const [expiresOption, setExpiresOption] = useState("90");
  const [creating, setCreating] = useState(false);
  const [newlyCreatedKey, setNewlyCreatedKey] = useState<{ name: string; secret: string } | null>(
    null,
  );
  const [actionError, setActionError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [usageViewChoice, setUsageView] = useState<"result" | "key">("result");
  const [usageKeyId, setUsageKeyId] = useState(ALL_KEYS);
  const [resendCooldown, setResendCooldown] = useState(0);
  const [resendError, setResendError] = useState<string | null>(null);

  const [renamingKey, setRenamingKey] = useState<ApiKeyItem | null>(null);
  const [revokingKey, setRevokingKey] = useState<ApiKeyItem | null>(null);
  const [renameInput, setRenameInput] = useState("");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deletePassword, setDeletePassword] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = window.setInterval(() => {
      setResendCooldown((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendCooldown]);

  const handleResend = async () => {
    if (!user) return;
    setResendError(null);
    const result = await resendVerificationEmail(user.email);
    if (result.ok) {
      setResendCooldown(60);
    } else {
      setResendError(result.error ?? "发送失败，请稍后重试");
    }
  };

  /** Runs a key mutation, then refetches the list; errors land in `actionError`. */
  const runAction = useCallback(
    async (action: () => Promise<unknown>) => {
      setActionError(null);
      try {
        await action();
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: apiKeysQuery().queryKey }),
          queryClient.invalidateQueries({ queryKey: ["api-usage"] }),
        ]);
        return true;
      } catch (error) {
        setActionError(errorMessage(error));
        return false;
      }
    },
    [queryClient],
  );

  const keyNames = new Map(apiKeys.map((key) => [key.id, key.name]));
  // A revoked key drops out of the list; fall back to all keys rather than an empty chart.
  const filterKeyId = keyNames.has(usageKeyId) ? usageKeyId : ALL_KEYS;
  // The view toggle is hidden below two keys (e.g. after a revoke), so fall back to the result view.
  const usageView = apiKeys.length > 1 ? usageViewChoice : "result";
  const allKeyDays = usageQuery.data?.keyDays ?? [];
  const keyDays =
    filterKeyId === ALL_KEYS ? allKeyDays : allKeyDays.filter((d) => d.keyId === filterKeyId);
  const resultDays =
    filterKeyId === ALL_KEYS
      ? usage
      : usage.map((day) => {
          const rows = keyDays.filter((d) => d.date === day.date);
          return {
            date: day.date,
            found: rows.reduce((s, d) => s + d.found, 0),
            notFound: rows.reduce((s, d) => s + d.notFound, 0),
            submitted: rows.reduce((s, d) => s + d.submitted, 0),
          };
        });
  const byKey = usageByKey(
    keyDays,
    usage.map((d) => d.date),
    keyNames,
  );
  // Legend entries double as the stack's segments, bottom first.
  const usageLegend =
    usageView === "result"
      ? [
          {
            id: "found",
            label: "查到媒体",
            color: "bg-coverage",
            total: resultDays.reduce((s, d) => s + d.found, 0),
          },
          {
            id: "notFound",
            label: "没查到",
            color: "bg-coverage-muted",
            total: resultDays.reduce((s, d) => s + d.notFound, 0),
          },
          {
            id: "submitted",
            label: "提交变更单",
            color: "bg-muted-foreground/60",
            total: resultDays.reduce((s, d) => s + d.submitted, 0),
          },
        ]
      : byKey.series.map((series, i) => ({
          id: series.id,
          label: series.name,
          color:
            series.id === OTHER_USAGE_SERIES
              ? OTHER_SERIES_COLOR
              : (KEY_SERIES_COLORS[i] ?? OTHER_SERIES_COLOR),
          total: series.total,
        }));
  const usageBars = resultDays.map((day, i) => {
    const values =
      usageView === "result"
        ? [day.found, day.notFound, day.submitted]
        : (byKey.days[i]?.values ?? []);
    return {
      date: day.date,
      total: values.reduce((s, v) => s + v, 0),
      segments: usageLegend.map((entry, j) => ({ ...entry, value: values[j] ?? 0 })),
    };
  });
  // Tap target for touch screens, where the bar tooltips never open; defaults to the latest day.
  const selectedBar = usageBars.find((d) => d.date === selectedDay) ?? usageBars.at(-1);
  const maxDayTotal = niceCeiling(Math.max(0, ...usageBars.map((d) => d.total)));
  const allClients = usageQuery.data?.clients ?? [];
  const clients =
    filterKeyId === ALL_KEYS ? allClients : allClients.filter((c) => c.keyId === filterKeyId);
  const shownClients = clients.slice(0, MAX_CLIENT_ROWS);
  const hiddenClients = clients.slice(MAX_CLIENT_ROWS);

  const columns = useMemo(
    () =>
      columnHelper.columns([
        columnHelper.accessor("name", {
          header: "名称",
          cell: (info) => <span className="font-medium text-foreground">{info.getValue()}</span>,
        }),
        columnHelper.accessor("prefix", {
          header: "前缀",
          cell: (info) => (
            <span className="font-mono text-xs text-muted-foreground">{info.getValue()}</span>
          ),
        }),
        columnHelper.accessor("canSubmit", {
          header: "权限",
          cell: (info) => (
            <span className="text-xs text-muted-foreground">
              {[
                "查询媒体",
                ...(info.getValue() ? ["提交变更单"] : []),
                ...(info.row.original.canReview ? ["审核接口"] : []),
              ].join("、")}
            </span>
          ),
        }),
        columnHelper.accessor("createdAt", {
          header: "创建时间",
          cell: (info) => (
            <span className="font-mono text-xs text-muted-foreground">
              {formatDate(info.getValue())}
            </span>
          ),
        }),
        columnHelper.accessor("lastUsedAt", {
          header: "最后使用",
          cell: (info) => {
            const lastUsedAt = info.getValue();
            return (
              <span className="text-xs text-muted-foreground">
                {lastUsedAt ? formatRelativeTime(lastUsedAt) : "尚未使用"}
              </span>
            );
          },
        }),
        columnHelper.display({
          id: "actions",
          header: () => null,
          cell: ({ row }) => {
            const item = row.original;
            return (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`操作密钥 ${item.name}`}
                      className="pointer-coarse:size-9"
                    />
                  }
                >
                  <RiMoreLine />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-36">
                  <DropdownMenuItem
                    onClick={() => {
                      setRenamingKey(item);
                      setRenameInput(item.name);
                    }}
                  >
                    <RiEditLine />
                    重命名
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() =>
                      void runAction(() =>
                        browserClients().account.updateApiKey({
                          id: item.id,
                          canSubmit: !item.canSubmit,
                        }),
                      )
                    }
                  >
                    <RiShieldKeyholeLine />
                    {item.canSubmit ? "仅保留查询权限" : "开启提交变更单"}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onClick={() => setRevokingKey(item)}>
                    <RiDeleteBinLine />
                    吊销密钥
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            );
          },
        }),
      ]),
    [runAction],
  );

  const table = useTable({
    features: apiKeysTableFeatures,
    data: apiKeys,
    columns,
  });

  const handleCreate = async () => {
    const name = newName.trim() || "播放器本地客户端";
    setCreating(true);
    const ok = await runAction(async () => {
      const res = await browserClients().account.createApiKey({
        name,
        canSubmit,
        ...(isReviewer && canReview ? { scopes: [ApiKeyScope.REVIEW] } : {}),
        ...(expiresOption === "never" ? {} : { expiresIn: Number(expiresOption) * DAY_SECONDS }),
      });
      setNewlyCreatedKey({ name: res.apiKey?.name ?? name, secret: res.key });
    });
    setCreating(false);
    if (!ok) return;
    setNewName("");
    setCanSubmit(false);
    setCanReview(false);
    setExpiresOption("90");
    setCreateOpen(false);
  };

  const handleRename = () => {
    if (!renamingKey) return;
    const id = renamingKey.id;
    setRenamingKey(null);
    void runAction(() => browserClients().account.updateApiKey({ id, name: renameInput.trim() }));
  };

  const handleDeleteAccount = async () => {
    setDeleting(true);
    setDeleteError(null);
    const result = await deleteAccount(deletePassword);
    setDeleting(false);
    if (!result.ok) {
      setDeleteError(result.error ?? "删除失败，请稍后重试");
      return;
    }
    queryClient.clear();
    void navigate({ to: "/" });
  };

  const handleCopySecret = async () => {
    if (!newlyCreatedKey) return;
    try {
      await navigator.clipboard.writeText(newlyCreatedKey.secret);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback ignored if clipboard blocked
    }
  };

  return (
    <div className="flex-1 bg-background text-foreground">
      <TopNav />

      <main className="container flex flex-col gap-6 pb-20">
        {/* Header */}
        <section className="flex flex-wrap items-end justify-between gap-4 pt-12">
          <div className="flex flex-col gap-2">
            <h1 className="text-3xl leading-10 font-bold tracking-tight text-foreground">
              API 密钥
            </h1>
            <p className="text-sm text-muted-foreground">
              让你的播放器、媒体库或脚本用 API 查询媒体、提交变更单。密钥吊销后最多 75 秒内失效。
              <Link
                to="/docs/$"
                params={{ _splat: "quickstart" }}
                className="ml-1 text-foreground underline underline-offset-4 hover:text-primary"
              >
                怎么调用？看开发者文档
              </Link>
            </p>
          </div>

          <Button
            variant={isEmailVerified ? "default" : "secondary"}
            size="default"
            disabled={!isEmailVerified}
            onClick={() => {
              setActionError(null);
              setCreateOpen(true);
            }}
            className="px-3.5"
          >
            <RiAddLine />
            创建密钥
          </Button>
        </section>

        {!sessionChecked ? (
          <Skeleton className="h-45 rounded-xl" />
        ) : !user ? (
          <Empty className="rounded-xl border border-border bg-card py-14">
            <EmptyHeader>
              <EmptyTitle>登录后管理 API 密钥</EmptyTitle>
              <EmptyDescription>登录后可以创建、重命名和吊销你的 API 密钥。</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="default" nativeButton={false} render={<Link to="/login" />}>
                登录
              </Button>
            </EmptyContent>
          </Empty>
        ) : !isEmailVerified ? (
          /* 05B: Unverified Email Warning */
          <Alert variant="warning" className="p-4">
            <RiErrorWarningLine className="size-4" />
            <AlertTitle className="text-sm font-medium">邮箱还没验证，暂时不能创建密钥</AlertTitle>
            <AlertDescription className="mt-1 flex flex-col gap-3 text-xs">
              <span className="wrap-break-word">
                验证邮件已经发到 {maskEmail(user.email)}
                ，点开邮件里的链接就完成了。验证之前，所有媒体页面照常可以浏览。
              </span>
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  variant="default"
                  size="default"
                  disabled={resendCooldown > 0}
                  onClick={() => void handleResend()}
                >
                  <RiMailSendLine />
                  {resendCooldown > 0
                    ? `重新发送验证邮件（${resendCooldown} 秒后）`
                    : "重新发送验证邮件"}
                </Button>
                <span className="text-xs text-status-warning-fg/75">
                  {resendError ?? "链接 24 小时内有效。没收到的话，先看看垃圾邮件。"}
                </span>
              </div>
            </AlertDescription>
          </Alert>
        ) : (
          <>
            {actionError && (
              <Alert variant="destructive">
                <RiErrorWarningLine className="size-4" />
                <AlertTitle>{actionError}</AlertTitle>
              </Alert>
            )}

            {/* Newly Created Key Banner (05A) */}
            {newlyCreatedKey && (
              <Alert variant="confirmed" className="p-4">
                <RiKey2Line className="size-4" />
                <AlertTitle className="text-sm font-medium">
                  新密钥「{newlyCreatedKey.name}」已创建
                </AlertTitle>
                <AlertDescription className="mt-1 flex flex-col gap-3 text-xs">
                  <span>
                    完整密钥只显示这一次，关掉这条提示后再也看不到了。请现在复制，保存到你的播放器或脚本里。
                  </span>
                  <div className="flex flex-col items-stretch gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                    <InputGroup className="h-8 rounded-lg border-status-confirmed-border bg-background/80 sm:flex-1 dark:bg-background/80 pointer-coarse:h-10">
                      <InputGroupInput
                        readOnly
                        value={newlyCreatedKey.secret}
                        aria-label="完整 API 密钥"
                        className="font-mono text-sm text-foreground select-all sm:text-xs"
                      />
                      <InputGroupAddon align="inline-end">
                        <InputGroupButton
                          size="xs"
                          className="pointer-coarse:h-8 pointer-coarse:px-2"
                          onClick={() => void handleCopySecret()}
                          aria-label="复制密钥"
                        >
                          {copied ? (
                            <>
                              <RiCheckLine className="size-3.5 text-status-confirmed-fg" />
                              <span className="font-sans text-2xs text-status-confirmed-fg">
                                已复制
                              </span>
                            </>
                          ) : (
                            <RiFileCopyLine className="size-3.5" />
                          )}
                        </InputGroupButton>
                      </InputGroupAddon>
                    </InputGroup>
                    <Button
                      variant="outline"
                      size="default"
                      onClick={() => setNewlyCreatedKey(null)}
                    >
                      我已保存
                    </Button>
                  </div>
                </AlertDescription>
              </Alert>
            )}

            {/* 14-day API Call Trend Chart (05A) */}
            <Card>
              <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <CardTitle>API 调用趋势</CardTitle>
                  <CardDescription className="mt-0.5">
                    最近 14 天，
                    {filterKeyId === ALL_KEYS
                      ? "所有密钥合计"
                      : `密钥「${keyNames.get(filterKeyId)}」`}
                  </CardDescription>
                </div>

                {apiKeys.length > 1 && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Select value={filterKeyId} onValueChange={(v) => v && setUsageKeyId(v)}>
                      <SelectTrigger aria-label="选择密钥" className="max-w-48">
                        <SelectValue>
                          {filterKeyId === ALL_KEYS ? "所有密钥" : keyNames.get(filterKeyId)}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={ALL_KEYS}>所有密钥</SelectItem>
                        {apiKeys.map((key) => (
                          <SelectItem key={key.id} value={key.id}>
                            {key.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <ToggleGroup
                      variant="outline"
                      spacing={0}
                      aria-label="统计方式"
                      value={[usageView]}
                      onValueChange={(value) => {
                        const next = value[0];
                        if (next === "result" || next === "key") setUsageView(next);
                      }}
                    >
                      {/* Match the Select trigger beside it: text-sm/h-9 on touch, xs/h-7 on md+. */}
                      <ToggleGroupItem
                        value="result"
                        className="text-sm font-normal md:text-xs pointer-coarse:h-9"
                      >
                        按结果
                      </ToggleGroupItem>
                      <ToggleGroupItem
                        value="key"
                        className="text-sm font-normal md:text-xs pointer-coarse:h-9"
                      >
                        按密钥
                      </ToggleGroupItem>
                    </ToggleGroup>
                  </div>
                )}
              </CardHeader>

              <CardContent className="pt-2">
                {usageQuery.isPending ? (
                  <Skeleton className="h-45 w-full" />
                ) : usageQuery.isError ? (
                  <Alert variant="destructive">
                    <RiErrorWarningLine className="size-4" />
                    <AlertTitle>调用统计加载失败</AlertTitle>
                    <AlertDescription>{errorMessage(usageQuery.error)}</AlertDescription>
                  </Alert>
                ) : (
                  <>
                    <div className="mb-4 flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs">
                      {usageLegend.length === 0 ? (
                        <span className="text-muted-foreground">这段时间没有调用</span>
                      ) : (
                        usageLegend.map((entry) => (
                          <span key={entry.id} className="inline-flex min-w-0 items-center gap-1.5">
                            <span className={cn("size-2 shrink-0 rounded-2xs", entry.color)} />
                            <span className="max-w-40 truncate text-muted-foreground">
                              {entry.label}
                            </span>
                            <span className="font-mono font-medium text-foreground">
                              {formatCount(entry.total)}
                            </span>
                          </span>
                        ))
                      )}
                    </div>
                    <div className="relative flex gap-3">
                      {/* Y axis labels */}
                      <div className="flex h-45 w-7 shrink-0 flex-col justify-between pb-6 text-right font-mono text-2xs text-muted-foreground/70">
                        <span>{formatAxis(maxDayTotal)}</span>
                        <span>{formatAxis(maxDayTotal / 2)}</span>
                        <span>0</span>
                      </div>

                      {/* Chart plot */}
                      <div className="relative min-w-0 flex-1">
                        {/* Horizontal gridlines */}
                        <div
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-x-0 top-0 bottom-6 flex flex-col justify-between"
                        >
                          <div className="border-t border-border/50" />
                          <div className="border-t border-border/50" />
                          <div className="border-t border-border/70" />
                        </div>

                        {/* Bars */}
                        <div className="relative grid h-45 grid-cols-14 items-end gap-1 sm:gap-3">
                          {usageBars.map((day, i) => {
                            const pcts = stackHeights(
                              day.segments.map((s) => s.value),
                              maxDayTotal,
                            );
                            return (
                              <div
                                key={day.date}
                                className="flex h-full min-w-0 flex-col items-center justify-end gap-2"
                              >
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <button
                                        type="button"
                                        aria-label={`${day.date} API 调用统计`}
                                        aria-pressed={day.date === selectedBar?.date}
                                        onClick={() => setSelectedDay(day.date)}
                                        className="flex h-39 w-full max-w-8 flex-col justify-end overflow-hidden rounded-t-xs transition-opacity hover:opacity-85 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
                                      />
                                    }
                                  >
                                    {/* Top of the stack first: the legend's first entry sits at the bottom. */}
                                    {day.segments
                                      .map((segment, j) => (
                                        <span
                                          key={segment.id}
                                          style={{ height: `${pcts[j]}%` }}
                                          className={cn("block w-full", segment.color)}
                                        />
                                      ))
                                      .reverse()}
                                  </TooltipTrigger>
                                  <TooltipContent side="top">
                                    <div className="flex flex-col gap-0.5 text-xs">
                                      <div className="font-mono font-medium">{day.date}</div>
                                      {usageView === "key" && day.total === 0 && (
                                        <div>没有调用</div>
                                      )}
                                      {day.segments
                                        .filter((s) => usageView === "result" || s.value > 0)
                                        .map((s) => (
                                          <div key={s.id}>
                                            {s.label}：{formatCount(s.value)}
                                          </div>
                                        ))}
                                    </div>
                                  </TooltipContent>
                                </Tooltip>
                                {/* Below sm only every third label (counted from today) fits; the rest keep their slot. */}
                                <span
                                  className={cn(
                                    "font-mono text-2xs whitespace-nowrap text-muted-foreground/80",
                                    (usageBars.length - 1 - i) % 3 !== 0 && "invisible sm:visible",
                                  )}
                                >
                                  {day.date}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                    {selectedBar && (
                      <p className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground pointer-fine:sm:hidden">
                        <span className="font-mono font-medium text-foreground">
                          {selectedBar.date}
                        </span>
                        {selectedBar.segments
                          .filter((s) => usageView === "result" || s.value > 0)
                          .map((s) => (
                            <span key={s.id}>
                              {s.label} {formatCount(s.value)}
                            </span>
                          ))}
                      </p>
                    )}
                    {clients.length > 0 && (
                      <div className="mt-6 flex flex-col gap-2">
                        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                          <h3 className="text-sm font-medium text-foreground">调用方</h3>
                          <p className="text-xs text-muted-foreground">
                            按请求里的 User-Agent 区分。它由客户端自己填写，只能当参考。
                          </p>
                        </div>
                        <Table className="text-xs">
                          <TableHeader>
                            <TableRow>
                              <TableHead>调用方</TableHead>
                              <TableHead>接口</TableHead>
                              {filterKeyId === ALL_KEYS && <TableHead>密钥</TableHead>}
                              <TableHead className="text-right">调用量</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {shownClients.map((c) => (
                              <TableRow key={`${c.keyId}|${c.endpoint}|${c.client}`}>
                                <TableCell className="max-w-56 truncate">
                                  {c.client ? (
                                    <span className="font-mono text-foreground">{c.client}</span>
                                  ) : (
                                    <span className="text-muted-foreground">
                                      {c.endpoint ? "未提供 User-Agent" : "早期记录，未区分调用方"}
                                    </span>
                                  )}
                                </TableCell>
                                <TableCell className="text-muted-foreground">
                                  {ENDPOINT_LABELS[c.endpoint] ?? (c.endpoint || "—")}
                                </TableCell>
                                {filterKeyId === ALL_KEYS && (
                                  <TableCell className="max-w-40 truncate text-muted-foreground">
                                    {keyNames.get(c.keyId) ?? c.keyId}
                                  </TableCell>
                                )}
                                <TableCell className="text-right font-mono text-foreground">
                                  {formatCount(c.count)}
                                </TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
                        {hiddenClients.length > 0 && (
                          <p className="text-xs text-muted-foreground">
                            另有 {hiddenClients.length} 个调用方，合计{" "}
                            {formatCount(hiddenClients.reduce((s, c) => s + c.count, 0))} 次
                          </p>
                        )}
                      </div>
                    )}
                  </>
                )}
              </CardContent>
            </Card>

            {/* All Keys Table powered by @tanstack/react-table v9 */}
            <section className="flex flex-col gap-3">
              <div>
                <h2 className="text-xl leading-7 font-bold tracking-tight text-foreground">
                  全部密钥
                </h2>
                <p className="mt-0.5 text-sm text-muted-foreground">
                  完整密钥只在创建时显示一次，这里只显示开头几位，方便你认出是哪一把。
                </p>
              </div>

              {keysQuery.isPending ? (
                <Skeleton className="h-40 w-full rounded-xl" />
              ) : keysQuery.isError ? (
                <Alert variant="destructive">
                  <RiErrorWarningLine className="size-4" />
                  <AlertTitle>密钥列表加载失败</AlertTitle>
                  <AlertDescription>{errorMessage(keysQuery.error)}</AlertDescription>
                </Alert>
              ) : apiKeys.length === 0 ? (
                <Empty className="rounded-xl border border-border bg-card py-14">
                  <EmptyHeader>
                    <EmptyTitle>还没有创建 API 密钥</EmptyTitle>
                    <EmptyDescription>
                      点击右上角「创建密钥」，生成一把用于播放器或整理脚本的密钥。
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <div className="overflow-hidden rounded-xl border border-border bg-card">
                  <Table>
                    <TableHeader>
                      {table.getHeaderGroups().map((headerGroup) => (
                        <TableRow key={headerGroup.id}>
                          {headerGroup.headers.map((header) => (
                            <TableHead
                              key={header.id}
                              className={
                                header.id === "name"
                                  ? "pl-5"
                                  : header.id === "actions"
                                    ? "w-12 pr-4 text-right max-lg:sticky max-lg:right-0 max-lg:bg-card"
                                    : undefined
                              }
                            >
                              {header.isPlaceholder ? null : <table.FlexRender header={header} />}
                            </TableHead>
                          ))}
                        </TableRow>
                      ))}
                    </TableHeader>
                    <TableBody>
                      {table.getRowModel().rows.map((row) => (
                        <TableRow key={row.id}>
                          {row.getAllCells().map((cell) => (
                            <TableCell
                              key={cell.id}
                              className={
                                cell.column.id === "name"
                                  ? "pl-5"
                                  : cell.column.id === "actions"
                                    ? "pr-4 text-right max-lg:sticky max-lg:right-0 max-lg:bg-card"
                                    : undefined
                              }
                            >
                              <table.FlexRender cell={cell} />
                            </TableCell>
                          ))}
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </section>
          </>
        )}

        {user && (
          <section className="mt-6 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border bg-card p-5">
            <div className="flex max-w-2xl flex-col gap-1">
              <h2 className="text-base font-semibold text-foreground">删除账号</h2>
              <p className="text-sm text-muted-foreground">
                账号、登录会话和全部 API 密钥（包括 MCP
                授权）会立即删除，无法恢复。你提交的变更单、评论和上报会继续公开，署名改为「已注销用户」。
              </p>
            </div>
            <Button
              variant="destructive"
              onClick={() => {
                setDeletePassword("");
                setDeleteError(null);
                setDeleteOpen(true);
              }}
            >
              <RiDeleteBinLine />
              删除账号
            </Button>
          </section>
        )}
      </main>

      {/* 05C: Create API Key Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>创建 API 密钥</DialogTitle>
            <DialogDescription>给密钥起个名字，方便以后认出它用在哪里。</DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-4 py-1">
            <Field>
              <FieldLabel htmlFor="key-name">名称</FieldLabel>
              <Input
                id="key-name"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="播放器本地客户端"
              />
            </Field>

            <KeyPermissionsField
              canSubmit={canSubmit}
              onCanSubmitChange={setCanSubmit}
              canReview={canReview}
              {...(isReviewer ? { onCanReviewChange: setCanReview } : {})}
            />

            <Field>
              <FieldLabel>有效期</FieldLabel>
              <Select value={expiresOption} onValueChange={(v) => v && setExpiresOption(v)}>
                <SelectTrigger className="w-full">
                  <SelectValue>
                    {expiresOption === "never" ? "永不过期" : `${expiresOption} 天`}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="30">30 天</SelectItem>
                  <SelectItem value="90">90 天</SelectItem>
                  <SelectItem value="365">365 天</SelectItem>
                  <SelectItem value="never">永不过期</SelectItem>
                </SelectContent>
              </Select>
              <FieldDescription>到期后自动失效，也可以随时提前吊销</FieldDescription>
            </Field>
          </div>

          {actionError && (
            <Alert variant="destructive">
              <RiErrorWarningLine className="size-4" />
              <AlertTitle>{actionError}</AlertTitle>
            </Alert>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button variant="default" disabled={creating} onClick={() => void handleCreate()}>
              {creating ? "创建中…" : "创建"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Rename API Key Dialog */}
      <Dialog open={Boolean(renamingKey)} onOpenChange={(open) => !open && setRenamingKey(null)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>重命名密钥</DialogTitle>
            <DialogDescription>更新这把密钥的显示名称，不会影响已部署的调用。</DialogDescription>
          </DialogHeader>
          <Input
            value={renameInput}
            onChange={(e) => setRenameInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") handleRename();
            }}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenamingKey(null)}>
              取消
            </Button>
            <Button variant="default" onClick={handleRename}>
              保存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Account deletion: the API asks for the password or a session signed in within 15 minutes */}
      <Dialog open={deleteOpen} onOpenChange={(open) => !deleting && setDeleteOpen(open)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>永久删除账号？</DialogTitle>
            <DialogDescription>
              {user ? `${maskEmail(user.email)} 的账号和全部 API 密钥会被删除，` : ""}
              用这些密钥的播放器或脚本最多 75
              秒内无法调用。公开的贡献会保留，署名改为「已注销用户」。
            </DialogDescription>
          </DialogHeader>
          <Field>
            <FieldLabel htmlFor="delete-password">密码</FieldLabel>
            <Input
              id="delete-password"
              type="password"
              autoComplete="current-password"
              value={deletePassword}
              onChange={(e) => setDeletePassword(e.target.value)}
            />
            <FieldDescription>
              用 GitHub 等第三方账号登录、没有设置密码的，留空即可，但需要在 15 分钟内登录过。
            </FieldDescription>
          </Field>
          {deleteError && (
            <Alert variant="destructive">
              <RiErrorWarningLine className="size-4" />
              <AlertTitle>{deleteError}</AlertTitle>
            </Alert>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={deleting} onClick={() => setDeleteOpen(false)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={deleting}
              onClick={() => void handleDeleteAccount()}
            >
              {deleting ? "删除中…" : "永久删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Revoke confirmation: revoking is immediate and cannot be undone */}
      <Dialog open={Boolean(revokingKey)} onOpenChange={(open) => !open && setRevokingKey(null)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>吊销密钥「{revokingKey?.name}」？</DialogTitle>
            <DialogDescription>
              吊销后最多 75 秒内失效，用这把密钥的播放器或脚本会立即无法调用，且无法恢复。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRevokingKey(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                const target = revokingKey;
                setRevokingKey(null);
                if (target) {
                  void runAction(() => browserClients().account.deleteApiKey({ id: target.id }));
                }
              }}
            >
              吊销
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
