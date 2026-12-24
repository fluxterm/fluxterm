/** 串口记录保留与重连分隔。 */
import type { SerialMonitorRecord } from "@/types";

/** 以完整记录为单位从最早的数据开始淘汰，保留最后一条记录。 */
export function limitSerialRecords(
  records: SerialMonitorRecord[],
  limit: number,
) {
  let size = 0;
  for (let index = records.length - 1; index >= 0; index--) {
    size += records[index].data.length;
    if (size > limit)
      return records.slice(Math.min(index + 1, records.length - 1));
  }
  return records;
}

/** 新端口可能在连接命令返回前就有输出，合并时保持两次连接各自的顺序。 */
export function reconnectSerialRecords(
  current: Record<string, SerialMonitorRecord[]>,
  oldId: string,
  newId: string,
  timestamp: number,
  limit: number,
) {
  const earlyRecords = current[newId] ?? [];
  const marker: SerialMonitorRecord = {
    id: newId + ":reconnect",
    sessionId: newId,
    direction: "reconnect",
    data: [],
    timestamp: earlyRecords[0]?.timestamp ?? timestamp,
  };
  const next = { ...current };
  delete next[oldId];
  next[newId] = limitSerialRecords(
    [...(current[oldId] ?? []), marker, ...earlyRecords],
    limit,
  );
  return next;
}
