/** 传输历史仅保存终态摘要，不保存文件路径、进度采样或排队时间。 */
import type { AppEvent, SftpProgress, SftpTransferStatus } from "@/types";

type TerminalStatus = Exclude<SftpTransferStatus, "running" | "queued">;

/** 按会话与任务 ID 唯一标识，旧版记录缺少的统计项保持为空。 */
export type TransferHistoryRecord = {
  id: string;
  timestamp: number;
  sessionId: string;
  profileId: string | null;
  op: SftpProgress["op"];
  status: TerminalStatus;
  name: string;
  batch: boolean;
  transferred: number | null;
  durationMs: number | null;
  completedItems: number | null;
  failedItems: number;
};

/** 排除活动状态，避免应用重启后恢复已经失效的进度卡片。 */
function isTerminal(status: unknown): status is TerminalStatus {
  return (
    status === "success" ||
    status === "failed" ||
    status === "partial_success" ||
    status === "cancelled"
  );
}

/** 只接受非负有限数值，未知耗时和未传输任何字节具有不同含义。 */
function metric(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

/** 从最终进度创建一条摘要，错误返回和排队取消也走同一入口。 */
export function transferRecord(
  progress: SftpProgress,
  profileId: string | null,
  timestamp = Date.now(),
): TransferHistoryRecord | null {
  if (!isTerminal(progress.status)) return null;
  return {
    id: JSON.stringify([progress.sessionId, progress.transferId]),
    timestamp,
    profileId,
    sessionId: progress.sessionId,
    op: progress.op,
    status: progress.status,
    name: progress.targetName || progress.displayName,
    batch: progress.kind === "batch",
    transferred: progress.transferred,
    durationMs: progress.durationMs,
    completedItems: progress.completedItems,
    failedItems: progress.failedItems,
  };
}

/** 读取旧事件中的完成项，忽略开始通知，缺少任务 ID 时保留事件自身身份。 */
export function legacyTransferRecords(
  events: AppEvent[],
): TransferHistoryRecord[] {
  return events.flatMap((event) => {
    if (event.scope !== "sftp" || !isTerminal(event.status)) return [];
    const op = event.type.startsWith("sftp.upload.")
      ? "upload"
      : event.type.startsWith("sftp.download.")
        ? "download"
        : null;
    if (!op || typeof event.vars?.name !== "string") return [];
    const sessionId = event.sessionId ?? "";
    const transferId = event.details?.transferId;
    return [
      {
        id:
          typeof transferId === "string"
            ? JSON.stringify([sessionId, transferId])
            : event.id,
        timestamp: event.timestamp,
        sessionId,
        profileId: event.profileId ?? null,
        op,
        status: event.status,
        name: event.vars.name,
        batch: false,
        transferred: metric(event.details?.transferred),
        durationMs: null,
        completedItems: metric(event.details?.completedItems),
        failedItems: metric(event.vars.failed) ?? 0,
      },
    ];
  });
}

/** 最近记录优先，相同任务即使重复送达也只保留一次。 */
export function recentTransfers(
  records: TransferHistoryRecord[],
  limit: number,
) {
  const seen = new Set<string>();
  return records
    .filter((item) => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    })
    .slice(0, limit);
}

/** 校验本地缓存，避免无效字段使整个传输浮窗无法恢复。 */
export function isTransferRecord(
  value: unknown,
): value is TransferHistoryRecord {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<TransferHistoryRecord>;
  return (
    typeof item.id === "string" &&
    typeof item.sessionId === "string" &&
    (item.profileId === null || typeof item.profileId === "string") &&
    typeof item.name === "string" &&
    typeof item.batch === "boolean" &&
    (item.op === "upload" || item.op === "download") &&
    isTerminal(item.status) &&
    metric(item.timestamp) !== null &&
    metric(item.failedItems) !== null &&
    [item.durationMs, item.transferred, item.completedItems].every(
      (v) => v === null || metric(v) !== null,
    )
  );
}
