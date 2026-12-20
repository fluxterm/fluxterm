/** Webview 只向桌面端传递单行正文，由统一输出端添加时间和级别。 */

/** 将外部错误映射为固定原因，未知内容和原始路径不得进入正文。 */
function safeReason(detail?: string): string {
  if (!detail) return "";
  if (/permission denied|access is denied|notallowederror/i.test(detail))
    return ": Permission denied";
  if (/timed out|timeout/i.test(detail)) return ": Timed out";
  if (/connection refused/i.test(detail)) return ": Connection refused";
  if (/no such file|not found/i.test(detail))
    return ": File or directory not found";
  if (/disk full|no space left/i.test(detail)) return ": Disk full";
  return "";
}

/** 调用方使用静态英文消息，动态错误只能通过单独的诊断参数传入。 */
export function formatLogMessage(
  module: string,
  message: string,
  detail?: string,
): string {
  const name = /^[a-z][a-z0-9]*$/.test(module) ? module : "ui";
  const body = message.replace(/[\p{Cc}\u2028\u2029]/gu, " ").trim();
  return `[${name}] ${body}${safeReason(detail)}`;
}
