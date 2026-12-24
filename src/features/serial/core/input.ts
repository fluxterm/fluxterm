/** 串口输入与终端命令的边界及字节解析。 */
import type { SerialLineEnding, SessionKind } from "@/types";

/** 只有普通终端能接收 Shell 命令和控制序列。 */
export function acceptsTerminalInput(kind: SessionKind | null) {
  return kind === "ssh" || kind === "localShell";
}

/** “不追加”模式下按回车不发送任何字节。 */
export function serialEnterData(ending: SerialLineEnding) {
  return { none: "", cr: "\r", lf: "\n", crlf: "\r\n" }[ending];
}

/** “不追加”保留粘贴的原始文本，其余模式将 CRLF 视作一个换行。 */
export function normalizeSerialText(value: string, ending: SerialLineEnding) {
  return ending === "none"
    ? value
    : value.replace(/\r\n|\r|\n/g, serialEnterData(ending));
}

/** 逐键输入可暂存半字节或前缀，粘贴必须独立组成完整字节。 */
export function parseSerialHex(value: string, pending: string, paste: boolean) {
  if (paste && pending) return null;
  const source = pending + value;
  const bytes: number[] = [];
  const tokens = source.split(/\s+/);
  for (const [index, token] of tokens.entries()) {
    if (!token) continue;
    const prefixed = /^0x/i.test(token);
    const digits = prefixed ? token.slice(2) : token;
    if (/[^0-9a-f]/i.test(digits)) return null;
    for (let i = 0; i + 1 < digits.length; i += 2) {
      bytes.push(Number.parseInt(digits.slice(i, i + 2), 16));
    }
    if (!digits.length || digits.length % 2) {
      if (paste || index !== tokens.length - 1) return null;
      const prefix = prefixed && digits.length < 2 ? "0x" : "";
      return { bytes, pending: prefix + digits.slice(-1).toUpperCase() };
    }
  }
  return { bytes, pending: "" };
}
