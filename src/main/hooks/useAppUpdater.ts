import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { logInfo, logWarn } from "@/shared/logging";
import { relaunch } from "@tauri-apps/plugin-process";
import { checkForAppUpdate } from "@/features/updater/core/updaterService";
import {
  createUpdateFlow,
  type Notify,
  type UpdateState,
} from "@/features/updater/core/updateFlow";

/** 主窗口持有更新任务，后台通知使用完成时的界面语言。 */
export default function useAppUpdater(notify: Notify) {
  const [state, publish] = useState<UpdateState>({ status: "idle" });
  const latest = useRef(notify);
  const flow = useRef<ReturnType<typeof createUpdateFlow> | null>(null);
  useLayoutEffect(() => {
    latest.current = notify;
  }, [notify]);
  useEffect(() => {
    const current = createUpdateFlow({
      check: checkForAppUpdate,
      restart: async () => {
        logInfo("app", "Update installed, requesting restart");
        try {
          await relaunch();
        } catch (error) {
          logWarn("app", "Application relaunch after update failed");
          throw error;
        }
      },
      publish,
      notify: (level, key) => latest.current(level, key),
    });
    flow.current = current;
    return () => {
      flow.current = null;
      current.dispose();
    };
  }, []);
  return {
    ...state,
    busy: [
      "checking",
      "downloading",
      "cancelling",
      "verifying",
      "installing",
      "restarting",
    ].includes(state.status),
    trigger: () => {
      void flow.current?.trigger(state.status);
    },
    recheck: () => {
      void flow.current?.recheck();
    },
    cancel: () => {
      void flow.current?.cancel();
    },
  };
}
export type AppUpdaterState = ReturnType<typeof useAppUpdater>;
