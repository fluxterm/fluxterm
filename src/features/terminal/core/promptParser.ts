/** 从终端输出中识别目录提示符，独立于 xterm 显示缓冲区。 */
import { TERMINAL_PROMPT_MAX_CHARS } from "./constants.ts";

/** 超长行跳过至下一个换行，防止截断后的后缀被误判成新提示符。 */
export type PromptParseState = { carry: string; skipping: boolean };

/** 目录联动需要的提示符信息；只有用户名时也可用于后续 OSC 7 上报。 */
export type PromptMatch = {
  username: string | null;
  path: string | null;
  source: "cmd" | "prompt";
  unsupported: boolean;
};

/** 先拼接同一行的原始片段，再移除跨写入批次的控制序列。 */
function stripAnsiForPromptParsing(text: string) {
  return text
    .replace(
      /\u001b\](?:[^\u0007\u001b]|\u001b(?!\\))*(?:\u0007|\u001b\\|$)/g,
      "",
    )
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-_]/g, "");
}

/**
 * 当前只支持 bash 常见提示符形态：
 * 1. user@host:/abs/path$
 * 2. user@host:~/path$
 * 3. /abs/path$
 * 4. ~/path$
 * 不再继续兼容 zsh 的缩略路径提示符，因为它通常不给出可稳定还原的绝对路径。
 *
 * PATH_SYNC_GIT_BASH_TODO:
 * 后续如果要支持 Git Bash，请优先从这里扩展提示符匹配规则。
 */
function matchPromptPath(line: string) {
  const trimmed = line.trimEnd();
  const promptMatch =
    trimmed.match(
      /(?:^|\s)(?:[^@\s]+@)?[^:\s]+:(?<path>~(?:\/[^\s#$]*)?|\/[^\s#$]*)\s*[#$]$/,
    ) ?? trimmed.match(/(?:^|\s)(?<path>~(?:\/[^\s#$]*)?|\/[^\s#$]*)\s*[#$]$/);
  return promptMatch?.groups?.path ?? null;
}

/** 提取用户身份，供上层判断是否允许目录联动。 */
function matchPromptUsername(line: string) {
  const trimmed = line.trimEnd();
  const promptMatch =
    trimmed.match(
      /(?:^|\s)(?<username>[^@\s:]+)@[^:\s]+:(?:~(?:\/[^\s#$]*)?|\/[^\s#$]*)\s*[#$]$/,
    ) ?? trimmed.match(/(?:^|\s)(?<username>[^@\s:]+)@[^:\s]+\s*[$#]$/);
  return promptMatch?.groups?.username ?? null;
}

/** 盘符后的路径一次匹配到底，UNC 的每个组成部分都不跨越分隔符。 */
function matchCmdPromptPath(line: string) {
  return (
    line.match(
      /(?:^|\s)(?<path>[A-Za-z]:\\[^<>:"/|?*\r\n]*|\\\\[^\\/\s]+\\[^\\/\s]+(?:\\[^\\<>:"/|?*\r\n]+)*\\?)>$/,
    )?.groups?.path ?? null
  );
}

/**
 * 识别“看起来像 shell prompt，但又不满足 bash 解析规则”的场景。
 * 一旦命中，就把该会话标记为“不再解析路径”，避免在 zsh/sh 或自定义 prompt 下反复尝试。
 */
function looksLikeUnsupportedPrompt(line: string) {
  const trimmed = line.trimEnd();
  if (!trimmed) return false;
  if (!/[#$%]$/.test(trimmed)) return false;
  return (
    /(?:^|\s)(?:[^@\s]+@)?[^:\s]+:[^\s]+\s*%$/.test(trimmed) ||
    /(?:^|\s)(?:[^@\s]+@)?[^:\s]+:[^\s]+\s*[$#]$/.test(trimmed) ||
    /(?:^|\s)(?:[^@\s]+@)?[^:\s]+\s*[$#]$/.test(trimmed)
  );
}

/** 仅对结尾可能是提示符的行执行目录和用户名识别。 */
function inspectLine(raw: string, visit: (match: PromptMatch) => void) {
  // 彩色日志往往以重置序列结尾。没有候选结束符时无需清洗整行。
  if (!/[#$%>]/.test(raw)) return;
  const line = (
    raw.includes("\x1b") ? stripAnsiForPromptParsing(raw) : raw
  ).trimEnd();
  if (!line) return;
  const end = line.at(-1);
  if (end === ">") {
    const path = matchCmdPromptPath(line);
    if (path)
      visit({ path, username: null, source: "cmd", unsupported: false });
    return;
  }
  if (end !== "$" && end !== "#" && end !== "%") return;
  const username = end === "%" ? null : matchPromptUsername(line);
  const path = end === "%" ? null : matchPromptPath(line);
  const unsupported = !path && looksLikeUnsupportedPrompt(line);
  if (path || username || unsupported) {
    visit({ path, username, source: "prompt", unsupported });
  }
}

/** 逐段消费 CR/LF 分隔的输出。未换行的提示符也要立即生效。 */
export function scanPromptOutput(
  state: PromptParseState,
  data: string,
  visit: (match: PromptMatch) => void,
) {
  const breaks = /[\r\n]+/g;
  let start = 0;
  while (start < data.length) {
    const boundary = breaks.exec(data);
    const end = boundary?.index ?? data.length;
    if (
      !state.skipping &&
      state.carry.length + end - start <= TERMINAL_PROMPT_MAX_CHARS
    ) {
      const line = state.carry + data.slice(start, end);
      if (line) inspectLine(line, visit);
      state.carry = boundary ? "" : line;
    } else {
      state.carry = "";
      state.skipping = !boundary;
    }
    if (!boundary) break;
    start = breaks.lastIndex;
  }
}
