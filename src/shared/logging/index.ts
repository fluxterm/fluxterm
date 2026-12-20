/** 前端日志统一入口，业务界面无需等待插件写入。 */
import { debug, error, info, warn } from "@tauri-apps/plugin-log";
import { formatLogMessage } from "./record";

/** 同步格式化失败或插件写入失败都不应干扰原操作。 */
function logger(sink: (message: string) => Promise<void>) {
  return (module: string, message: string, detail?: string): void => {
    try {
      void sink(formatLogMessage(module, message, detail)).catch(() => {});
    } catch {
      // 输出端不可用时禁止递归记录。
    }
  };
}

/** 内部阶段和分支决策。 */
export const logDebug = logger(debug);
/** 重要结果和稳定状态变化。 */
export const logInfo = logger(info);
/** 可恢复的异常或部分失败。 */
export const logWarn = logger(warn);
/** 关键能力不可用或存在数据损坏风险。 */
export const logError = logger(error);
