/**
 * 终端事件监听模块。
 * 职责：统一注册 terminal:output 事件并向外转发。
 */
import { subscribeTauri } from "@/shared/tauri/events";
import { invokeTauriCommand } from "@/shared/tauri/commands";

type TerminalOutputPayload = {
  sessionId: string;
  data: string;
  ackOffset: number | null;
};

/** 只回传后端提供的累计字节位置，不在前端重算 UTF-8 长度。 */
export function acknowledgeTerminalOutput(sessionId: string, offset: number) {
  return invokeTauriCommand<void>("terminal_output_ack", { sessionId, offset });
}

/** 串口原始字节输出事件。 */
export type SerialOutputPayload = {
  sessionId: string;
  data: number[];
  receivedAt: number;
};

/**
 * 注册终端输出事件监听，并返回卸载函数。
 */
export async function registerTerminalOutputListener(
  onOutput: (payload: TerminalOutputPayload) => void,
) {
  return subscribeTauri<TerminalOutputPayload>("terminal:output", (event) => {
    onOutput(event.payload);
  });
}

/** 注册串口原始输出监听，并返回卸载函数。 */
export async function registerSerialOutputListener(
  onOutput: (payload: SerialOutputPayload) => void,
) {
  return subscribeTauri<SerialOutputPayload>("serial:output", (event) => {
    onOutput(event.payload);
  });
}
