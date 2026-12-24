/** 主窗口维护传输历史，浮动窗口只接收历史和任务快照。 */
import { useEffect, useState } from "react";
import {
  TRANSFER_HISTORY_KEY,
  TRANSFER_HISTORY_LIMIT,
} from "@/constants/persistence";
import {
  isTransferRecord,
  legacyTransferRecords,
  recentTransfers,
  transferRecord,
  type TransferHistoryRecord,
} from "@/features/sftp/core/transferHistory";
import type { AppEvent, SftpProgress } from "@/types";

/** 仅首次读取时迁移旧的全局事件，不改变事件中心的数据。 */
function loadHistory(events: AppEvent[]) {
  try {
    const stored: unknown = JSON.parse(
      localStorage.getItem(TRANSFER_HISTORY_KEY) ?? "null",
    );
    if (Array.isArray(stored))
      return recentTransfers(
        stored.filter(isTransferRecord),
        TRANSFER_HISTORY_LIMIT,
      );
  } catch {
    // 缓存不可用时仍可在当前窗口维护历史。
  }
  return recentTransfers(legacyTransferRecords(events), TRANSFER_HISTORY_LIMIT);
}

/** 合并短时间内并发完成的任务，只有终态才触发持久化。 */
export default function useTransferHistory(main: boolean, events: AppEvent[]) {
  const [records, setRecords] = useState<TransferHistoryRecord[]>(() =>
    main ? loadHistory(events) : [],
  );
  useEffect(() => {
    if (!main) return;
    try {
      localStorage.setItem(TRANSFER_HISTORY_KEY, JSON.stringify(records));
    } catch {
      // 存储空间不足时保留内存中的历史，不影响传输。
    }
  }, [main, records]);

  /** 捕获任务结束时的会话归属，避免切换活动标签影响历史。 */
  function recordTransfer(progress: SftpProgress, profileId: string | null) {
    const record = transferRecord(progress, profileId);
    if (record)
      setRecords((previous) =>
        recentTransfers([record, ...previous], TRANSFER_HISTORY_LIMIT),
      );
  }
  return { records, recordTransfer };
}
