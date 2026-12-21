import type { TranslationKey } from "@/i18n";

/** 下载进度来自后端累计值，传输结束后仍须等待签名校验。 */
export type Progress =
  | { phase: "downloading"; received: number; total: number | null }
  | { phase: "verifying" };
export type UpdateTask = {
  download: (
    attempt: number,
    progress: (value: Progress) => void,
  ) => Promise<boolean>;
  cancel: (attempt: number) => Promise<void>;
  install: () => Promise<void>;
  close: () => Promise<void>;
};

export type UpdateState = {
  status:
    | "idle"
    | "checking"
    | "up-to-date"
    | "check-failed"
    | "available"
    | "downloading"
    | "cancelling"
    | "verifying"
    | "download-failed"
    | "ready"
    | "installing"
    | "install-failed"
    | "restarting"
    | "restart-failed";
  progress?: Extract<Progress, { phase: "downloading" }>;
};
export type Notify = (
  level: "info" | "success" | "error",
  key: TranslationKey,
) => void;
type Dependencies = {
  check: () => Promise<UpdateTask | null>;
  restart: () => Promise<void>;
  publish: (value: UpdateState) => void;
  notify: Notify;
};

/** 同步变更状态以拦截连续点击，生命周期与主窗口一致。 */
export function createUpdateFlow({
  check,
  restart,
  publish,
  notify,
}: Dependencies) {
  let state: UpdateState = { status: "idle" };
  let task: UpdateTask | null = null;
  let attempt = 0;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** 离开“已是最新”后废弃旧定时器。 */
  function set(
    status: UpdateState["status"],
    progress?: UpdateState["progress"],
  ) {
    clearTimeout(timer);
    state = { status, progress };
    publish(state);
    return state;
  }

  /** 检查结果可能在窗口销毁之后才返回。 */
  async function checkVersion() {
    set("checking");
    try {
      const result = await check();
      if (disposed) {
        void result?.close().catch(() => {});
        return;
      }
      task = result;
      if (task) {
        set("available");
        return;
      }
      set("up-to-date");
      timer = setTimeout(() => set("idle"), 2600);
      notify("info", "about.updateCheckUpToDateToast");
    } catch {
      if (disposed) return;
      set("check-failed");
      notify("error", "about.updateCheckFailedToast");
    }
  }

  /** 仅接收当前下载轮次的进度，取消或失败均保留版本供重新下载。 */
  async function download(update: UpdateTask) {
    const id = ++attempt;
    set("downloading");
    try {
      const verified = await update.download(id, (value) => {
        if (disposed || id !== attempt || state.status !== "downloading")
          return;
        if (value.phase === "verifying") set("verifying");
        else set("downloading", value);
      });
      if (disposed) return;
      set(verified ? "ready" : "available");
      if (verified) notify("success", "about.updateReadyToast");
    } catch {
      if (disposed) return;
      const verifying = state.status === "verifying";
      set("download-failed");
      notify(
        "error",
        verifying ? "about.verifyFailedToast" : "about.downloadFailedToast",
      );
    }
  }

  /** 后端结束下载后才解锁重试，避免取消与新下载争用资源。 */
  async function cancel() {
    if (disposed || !task || state.status !== "downloading") return;
    const id = attempt;
    const progress = state.progress;
    const cancelling = set("cancelling");
    try {
      await task.cancel(id);
    } catch {
      if (disposed || id !== attempt || state !== cancelling) return;
      set("downloading", progress);
      notify("error", "about.cancelFailedToast");
    }
  }

  /** 安装成功后只允许重试重启，避免再次运行安装程序。 */
  async function relaunch() {
    set("restarting");
    try {
      await restart();
    } catch {
      if (disposed) return;
      set("restart-failed");
      notify("error", "about.updateRestartFailedToast");
    }
  }

  /** 只在用户确认后安装已校验的包。 */
  async function install(update: UpdateTask) {
    set("installing");
    try {
      await update.install();
    } catch {
      if (disposed) return;
      set("install-failed");
      notify("error", "about.installFailedToast");
      return;
    }
    if (disposed) return;
    task = null;
    await update.close().catch(() => {});
    if (!disposed) await relaunch();
  }

  /** 旧视图中的点击不能触发下一阶段，尤其不能跳过安装确认。 */
  async function trigger(expected: UpdateState["status"]) {
    if (disposed || state.status !== expected) return;
    switch (expected) {
      case "idle":
      case "check-failed":
      case "up-to-date":
        return checkVersion();
      case "available":
      case "download-failed":
        if (task) await download(task);
        return;
      case "ready":
      case "install-failed":
        if (task) await install(task);
        return;
      case "restart-failed":
        return relaunch();
    }
  }

  /** 发布文件被替换或撤回时，允许放弃旧地址重新检查。 */
  async function recheck() {
    if (disposed || state.status !== "download-failed") return;
    void task?.close().catch(() => {});
    task = null;
    await checkVersion();
  }

  /** 仅主窗口卸载时清理资源，关闭关于页不会调用此方法。 */
  function dispose() {
    disposed = true;
    clearTimeout(timer);
    void task?.close().catch(() => {});
    task = null;
  }
  return { trigger, cancel, recheck, dispose };
}
