/**
 * SFTP 活动传输状态。
 * 职责：按会话与 transferId 的复合身份归集运行任务，并在任务进入终态时移出活动集合。
 */
import type { SftpProgress } from "@/types";

/** 活动任务快照。等待时记录入队时间，真正开始后改用执行时间。 */
export type RunningSftpTransfer = {
  progress: SftpProgress;
  startedAt: number;
};

/** 按会话与 transferId 复合键索引的运行中传输任务集合。 */
export type RunningSftpTransfers = Record<string, RunningSftpTransfer>;

/** 扫描期间分母还会增长，只有总字节稳定且速度有效时才估算剩余时间。 */
export function resolveTransferProgress(progress: SftpProgress) {
  const {
    scanning,
    total,
    transferred,
    bytesPerSecond,
    totalItems,
    completedItems,
  } = progress;
  let percent: number | null = null;
  let remainingSeconds: number | null = null;
  if (!scanning) {
    if (total != null && total > 0) {
      percent = Math.min(100, (transferred / total) * 100);
      if (
        bytesPerSecond &&
        bytesPerSecond > 0 &&
        transferred < total &&
        !progress.failedItems
      ) {
        remainingSeconds = Math.ceil((total - transferred) / bytesPerSecond);
      }
    } else if (totalItems && totalItems > 0 && progress.kind !== "file") {
      percent = Math.min(100, (completedItems / totalItems) * 100);
    }
  }
  return { percent, remainingSeconds };
}

/** 以分秒或时分秒展示预计耗时，跨天任务累计小时数。 */
export function formatTransferDuration(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const parts = hours
    ? [hours, minutes, seconds % 60]
    : [minutes, seconds % 60];
  return parts.map((value) => String(value).padStart(2, "0")).join(":");
}

/** 构造不会受会话间 transferId 重名影响的稳定任务键。 */
export function getSftpTransferKey(sessionId: string, transferId: string) {
  return JSON.stringify([sessionId, transferId]);
}

/**
 * 将最新进度合并到活动任务集合。
 * 等待项开始执行时沿用原有任务键，终态只移除对应会话中的任务。
 */
export function syncRunningSftpTransfer(
  previous: RunningSftpTransfers,
  progress: SftpProgress,
  now = Date.now(),
): RunningSftpTransfers {
  const transferKey = getSftpTransferKey(
    progress.sessionId,
    progress.transferId,
  );
  if (progress.status !== "running" && progress.status !== "queued") {
    if (!previous[transferKey]) return previous;
    const next = { ...previous };
    delete next[transferKey];
    return next;
  }

  const current = previous[transferKey];
  return {
    ...previous,
    [transferKey]: {
      progress,
      startedAt:
        current?.progress.status === progress.status ? current.startedAt : now,
    },
  };
}

/** 运行项优先，等待项维持事件到达顺序，同毫秒入队时也不按随机 ID 重排。 */
export function selectRunningSftpTransfers(
  transfers: RunningSftpTransfers,
): RunningSftpTransfer[] {
  return Object.values(transfers).sort((left, right) => {
    if (left.progress.status === "queued")
      return right.progress.status === "queued" ? 0 : 1;
    if (right.progress.status === "queued") return -1;
    return (
      right.startedAt - left.startedAt ||
      right.progress.sessionId.localeCompare(left.progress.sessionId) ||
      right.progress.transferId.localeCompare(left.progress.transferId)
    );
  });
}

/** 汇总所有会话中实际执行的传输，尚未采样和真实零速分别展示。 */
export function summarizeTransfers(tasks: RunningSftpTransfer[]) {
  const upload = { count: 0, rate: null as number | null };
  const download = { count: 0, rate: null as number | null };
  let queued = 0;
  for (const { progress } of tasks) {
    if (progress.status === "queued") queued++;
    if (progress.status !== "running") continue;
    const direction = progress.op === "upload" ? upload : download;
    direction.count++;
    if (progress.bytesPerSecond != null) {
      direction.rate = (direction.rate ?? 0) + progress.bytesPerSecond;
    }
  }
  return { upload, download, queued };
}
