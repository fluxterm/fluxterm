/** 串口结构化收发记录状态。 */
import { useEffect, useRef, useState } from "react";
import { registerSerialOutputListener } from "@/features/terminal/core/listeners";
import type { SerialMonitorRecord } from "@/types";

import { SERIAL_MONITOR_MAX_BYTES } from "@/constants/serial";
import {
  limitSerialRecords,
  reconnectSerialRecords,
} from "@/features/serial/core/monitor";

/** 维护每个串口会话最多 10 MiB 的结构化收发记录。 */
export default function useSerialMonitorState() {
  const [recordsBySession, setRecordsBySession] = useState<
    Record<string, SerialMonitorRecord[]>
  >({});
  const nextIdRef = useRef(0);

  /** 重连后让原标签保留历史记录，且不把分隔标记计入收发字节。 */
  function reconnect(oldId: string, newId: string) {
    const timestamp = Date.now();
    setRecordsBySession((current) =>
      reconnectSerialRecords(
        current,
        oldId,
        newId,
        timestamp,
        SERIAL_MONITOR_MAX_BYTES,
      ),
    );
  }

  /** 追加设备输出或已成功提交的输入。 */
  function append(
    sessionId: string,
    direction: "rx" | "tx",
    data: number[],
    timestamp = Date.now(),
  ) {
    if (!data.length) return;
    nextIdRef.current += 1;
    const record: SerialMonitorRecord = {
      id: `${sessionId}:${nextIdRef.current}`,
      sessionId,
      direction,
      data: [...data],
      timestamp,
    };
    setRecordsBySession((current) => {
      const nextRecords = limitSerialRecords(
        [...(current[sessionId] ?? []), record],
        SERIAL_MONITOR_MAX_BYTES,
      );
      return { ...current, [sessionId]: nextRecords };
    });
  }

  useEffect(() => {
    let cancelled = false;
    let teardown: (() => void) | null = null;
    void registerSerialOutputListener((payload) => {
      append(payload.sessionId, "rx", payload.data, payload.receivedAt);
    }).then((unlisten) => {
      if (cancelled) {
        unlisten();
      } else {
        teardown = unlisten;
      }
    });
    return () => {
      cancelled = true;
      teardown?.();
    };
  }, []);

  useEffect(() => {
    const handleTransmit = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          sessionId?: unknown;
          data?: unknown;
        }>
      ).detail;
      if (
        typeof detail?.sessionId !== "string" ||
        !Array.isArray(detail.data)
      ) {
        return;
      }
      append(
        detail.sessionId,
        "tx",
        detail.data.filter(
          (value): value is number => typeof value === "number",
        ),
      );
    };
    window.addEventListener("fluxterm:serial-transmit", handleTransmit);
    return () =>
      window.removeEventListener("fluxterm:serial-transmit", handleTransmit);
  }, []);

  function clear(sessionId: string) {
    setRecordsBySession((current) => ({ ...current, [sessionId]: [] }));
  }

  return {
    recordsBySession,
    reconnect,
    recordTransmit: (sessionId: string, data: number[]) =>
      append(sessionId, "tx", data),
    clear,
  };
}
