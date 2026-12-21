import { Channel, Resource } from "@tauri-apps/api/core";
import { invokeTauriCommand } from "@/shared/tauri/commands";
import type { Progress, UpdateTask } from "./updateFlow";

/** 安装包留在主窗口的原生资源表中，前端只持有资源编号。 */
export async function checkForAppUpdate(): Promise<UpdateTask | null> {
  const rid = await invokeTauriCommand<number | null>("update_check");
  if (rid === null) return null;
  const resource = new Resource(rid);
  return {
    download(attempt, onProgress) {
      const progress = new Channel<Progress>();
      progress.onmessage = onProgress;
      return invokeTauriCommand<boolean>("update_download", {
        rid,
        attempt,
        progress,
      });
    },
    cancel: (attempt) =>
      invokeTauriCommand<void>("update_cancel", { rid, attempt }),
    install: () => invokeTauriCommand<void>("update_install", { rid }),
    close: () => resource.close(),
  };
}
