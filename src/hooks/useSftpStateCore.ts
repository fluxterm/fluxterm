/**
 * SFTP 状态核心 Hook。
 * 职责：维护目录视图、传输进度与文件操作流程。
 */
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { open } from "@tauri-apps/plugin-dialog";
import type { CreateAppEventInput } from "@/features/events/core/appEvents";
import type { Translate, TranslationKey } from "@/i18n";
import type {
  HostProfile,
  SftpAvailability,
  SftpEntry,
  SftpProgress,
  Session,
  SessionStateUi,
} from "@/types";
import {
  DirectoryRequests,
  directoryFailure,
} from "@/features/sftp/core/directoryRequests";
import { normalizeLocalPath } from "@/features/sftp/core/path";
import { extractErrorMessage } from "@/shared/errors/appError";
import {
  localHome,
  localList,
  sftpCancelTransfer,
  sftpDownload,
  sftpDownloadDir,
  sftpHome,
  sftpList,
  sftpMkdir,
  sftpRemove,
  sftpResolvePath,
  sftpRename,
  sftpUploadPaths,
} from "@/features/sftp/core/commands";
import { registerSftpProgressListener } from "@/features/sftp/core/listeners";
import {
  getSftpTransferKey,
  selectRunningSftpTransfers,
  syncRunningSftpTransfer,
  type RunningSftpTransfer,
  type RunningSftpTransfers,
} from "@/features/sftp/core/transferState";

type UseSftpStateProps = {
  onTransferFinished?: (progress: SftpProgress) => void;
  enabled: boolean;
  active: boolean;
  activeSessionId: string | null;
  activeSession: Session | null;
  activeSessionProfile: HostProfile | null;
  activeSessionState: SessionStateUi | null;
  sessionStatesRef: React.RefObject<Record<string, SessionStateUi>>;
  isLocalSession: (sessionId: string | null) => boolean;
  appendAppEvent: (event: CreateAppEventInput) => void;
  setBusyMessage: React.Dispatch<React.SetStateAction<string | null>>;
  t: Translate;
};

type UseSftpStateResult = {
  currentPath: string;
  entries: SftpEntry[];
  runningTransfers: RunningSftpTransfer[];
  availabilityBySession: Record<string, SftpAvailability>;
  refreshList: (path?: string, sessionId?: string | null) => Promise<void>;
  openRemoteDir: (path: string) => Promise<void>;
  uploadFile: () => Promise<void>;
  uploadDroppedPaths: (paths: string[]) => Promise<void>;
  downloadFile: (entry: SftpEntry) => Promise<void>;
  cancelTransfer: (sessionId: string, transferId: string) => Promise<void>;
  createFolder: (name: string) => Promise<void>;
  rename: (entry: SftpEntry, name: string) => Promise<void>;
  remove: (entry: SftpEntry) => Promise<void>;
};

/** SFTP 目录与传输状态管理。 */
export default function useSftpState({
  onTransferFinished,
  enabled,
  active,
  activeSessionId,
  activeSession,
  activeSessionProfile,
  activeSessionState,
  sessionStatesRef,
  isLocalSession,
  appendAppEvent,
  setBusyMessage,
  t,
}: UseSftpStateProps): UseSftpStateResult {
  const [fileViews, setFileViews] = useState<
    Record<string, { path: string; entries: SftpEntry[] }>
  >({});
  const [runningTransfersById, setRunningTransfersById] =
    useState<RunningSftpTransfers>({});
  const [availabilityBySession, setAvailabilityBySession] = useState<
    Record<string, SftpAvailability>
  >({});
  const [requests] = useState(() => new DirectoryRequests());
  const retryTargets = useRef(
    new Map<string, { path: string; resolve: boolean }>(),
  );
  const currentView = useRef<{
    sessionId: string | null;
    path: string;
    pending: boolean;
  }>({ sessionId: null, path: "", pending: false });
  const runningTransfersByIdRef = useRef<RunningSftpTransfers>({});
  const clearFileViewRef = useRef<(sessionId: string) => void>(() => {});
  const loadHomePathRef = useRef<(sessionId?: string | null) => Promise<void>>(
    async () => {},
  );

  const activeFileView = useMemo(() => {
    if (!activeSessionId) return null;
    return fileViews[activeSessionId] ?? null;
  }, [fileViews, activeSessionId]);
  const activeSessionIsLocal = useMemo(
    () => isLocalSession(activeSessionId),
    [activeSessionId, isLocalSession],
  );

  const currentPath = activeFileView?.path ?? "";
  const entries = activeFileView?.entries ?? [];
  const runningTransfers = useMemo(
    () => selectRunningSftpTransfers(runningTransfersById),
    [runningTransfersById],
  );

  function joinLocalTargetPath(directory: string, name: string) {
    const normalizedDirectory = normalizeLocalPath(directory);
    if (
      normalizedDirectory.endsWith("\\") ||
      normalizedDirectory.endsWith("/")
    ) {
      return `${normalizedDirectory}${name}`;
    }
    return `${normalizedDirectory}\\${name}`;
  }

  function appendTransferEvent(input: {
    op: "upload" | "download";
    state: "started" | "success" | "partial_success" | "failed" | "cancelled";
    titleKey: TranslationKey;
    name: string;
    failed?: number;
    details?: Record<string, unknown>;
  }) {
    const isFailure =
      input.state === "failed" || input.state === "partial_success";
    appendAppEvent({
      scope: "sftp",
      type: `sftp.${input.op}.${input.state}`,
      level: isFailure
        ? "error"
        : input.state === "success"
          ? "success"
          : "info",
      status: input.state,
      sessionId: activeSession?.sessionId ?? activeSessionId,
      profileId: activeSessionProfile?.id ?? null,
      titleKey: input.titleKey,
      vars:
        input.failed === undefined
          ? { name: input.name }
          : { name: input.name, failed: input.failed },
      details: {
        op: input.op,
        state: input.state,
        sessionId: activeSession?.sessionId ?? activeSessionId,
        profileId: activeSessionProfile?.id ?? null,
        ...input.details,
      },
    });
  }

  function updateFileView(
    sessionId: string,
    path: string,
    entries: SftpEntry[],
  ) {
    setFileViews((prev) => ({
      ...prev,
      [sessionId]: { path, entries },
    }));
  }

  function setSessionAvailability(
    sessionId: string,
    availability: SftpAvailability,
  ) {
    setAvailabilityBySession((prev) =>
      prev[sessionId] === availability
        ? prev
        : { ...prev, [sessionId]: availability },
    );
  }

  /** 持续使用最新会话信息，避免重新注册高频进度监听器时漏掉终态。 */
  const syncProgressEntry = useEffectEvent((payload: SftpProgress) => {
    if (payload.status !== "running" && payload.status !== "queued") {
      onTransferFinished?.(payload);
    }
    const next = syncRunningSftpTransfer(
      runningTransfersByIdRef.current,
      payload,
    );
    if (next === runningTransfersByIdRef.current) return;
    runningTransfersByIdRef.current = next;
    setRunningTransfersById(next);
  });

  function clearFileView(sessionId: string) {
    updateFileView(sessionId, "", []);
  }

  // 切换会话、断线或隐藏组件时，使旧请求失效，避免迟到的响应恢复旧视图。
  useLayoutEffect(() => {
    const retries = retryTargets.current;
    currentView.current = {
      sessionId: activeSessionId,
      path: "",
      pending: false,
    };
    return () => {
      if (activeSessionId) {
        requests.invalidate(activeSessionId);
        retries.delete(activeSessionId);
      }
      currentView.current.sessionId = null;
    };
  }, [activeSessionId, activeSessionState, active, enabled, requests]);

  useLayoutEffect(() => {
    currentView.current.path = currentPath;
  }, [currentPath, activeSessionId, activeSessionState, active, enabled]);

  /** 路径解析和列表读取共用一次请求标识，只有最新请求可以发布结果。 */
  async function readDirectory(
    sessionId: string,
    path: string,
    resolve: boolean,
  ) {
    const local = isLocalSession(sessionId);
    const latest = requests.begin(sessionId);
    if (
      !local &&
      (!enabled ||
        !active ||
        sessionStatesRef.current[sessionId] !== "connected")
    ) {
      setSessionAvailability(sessionId, "disabled");
      clearFileView(sessionId);
      return;
    }
    const view = currentView.current;
    if (view.sessionId === sessionId) view.pending = true;
    if (!local && !view.path) setSessionAvailability(sessionId, "checking");
    try {
      let target = path;
      if (local) {
        target = normalizeLocalPath(
          resolve && !path ? await localHome() : path,
        );
      } else if (!path.trim()) {
        target = await sftpHome(sessionId);
      } else if (resolve) {
        target = await sftpResolvePath(sessionId, path);
      }
      if (!latest()) return;
      const list = local
        ? await localList(target)
        : await sftpList(sessionId, target);
      if (!latest()) return;
      retryTargets.current.delete(sessionId);
      if (view.sessionId === sessionId) view.path = target;
      updateFileView(sessionId, target, list);
      setSessionAvailability(sessionId, "ready");
    } catch (error) {
      if (!latest()) return;
      if (local) throw error;
      const rejected = directoryFailure(error) === "unsupported";
      retryTargets.current.set(sessionId, { path, resolve });
      setSessionAvailability(sessionId, rejected ? "unsupported" : "failed");
      appendAppEvent({
        scope: "sftp",
        type: rejected ? "sftp.unsupported" : "sftp.directory.failed",
        level: "error",
        status: "failed",
        sessionId,
        profileId: activeSessionProfile?.id ?? null,
        titleKey: rejected
          ? "log.event.sftpUnsupported"
          : "error.sftp.operationFailed",
        details: { message: extractErrorMessage(error) },
      });
    } finally {
      if (latest() && view.sessionId === sessionId) view.pending = false;
    }
  }

  /** 手动重试沿用失败时的路径，首次加载失败时重新查询主目录。 */
  async function refreshList(path?: string, sessionId = activeSessionId) {
    if (!sessionId) return;
    const retry =
      path === undefined ? retryTargets.current.get(sessionId) : undefined;
    await readDirectory(
      sessionId,
      path ?? retry?.path ?? currentPath,
      retry?.resolve ?? false,
    );
  }

  /** 写操作结束后仅更新仍在浏览的目录，不打断后续导航。 */
  async function refreshAfterWrite() {
    const view = currentView.current;
    if (
      !activeSessionId ||
      view.sessionId !== activeSessionId ||
      view.pending ||
      view.path !== currentPath ||
      !active ||
      !currentPath ||
      retryTargets.current.has(activeSessionId)
    )
      return;
    await readDirectory(activeSessionId, currentPath, false);
  }

  /** 在当前会话第一次显示时读取主目录。 */
  async function loadHomePath(sessionId = activeSessionId) {
    if (sessionId) await readDirectory(sessionId, "", true);
  }

  useEffect(() => {
    clearFileViewRef.current = clearFileView;
    loadHomePathRef.current = loadHomePath;
  });

  /** 用户导航和终端联动均通过同一条路径解析流程。 */
  async function openRemoteDir(path: string) {
    if (activeSessionId) await readDirectory(activeSessionId, path, true);
  }

  async function uploadFile() {
    if (!activeSession) return;
    if (!enabled && !isLocalSession(activeSession.sessionId)) return;
    const file = await open({ multiple: false });
    if (!file || Array.isArray(file)) return;
    const fileName = file.split(/[\\/]/).pop() ?? "upload.bin";
    appendTransferEvent({
      op: "upload",
      state: "started",
      titleKey: "log.event.uploadStart",
      name: fileName,
      details: {
        localPath: file,
        remoteDirectory: currentPath,
      },
    });
    setBusyMessage(t("messages.uploading"));
    try {
      const transferProgress = await sftpUploadPaths(
        activeSession.sessionId,
        [file],
        currentPath,
      );
      if (transferProgress.durationMs != null) await refreshAfterWrite();
      setBusyMessage(null);
      if (transferProgress.status === "cancelled") {
        appendTransferEvent({
          op: "upload",
          state: "cancelled",
          titleKey: "log.event.uploadCancelled",
          name: fileName,
          details: {
            transferId: transferProgress.transferId,
            localPath: file,
            remoteDirectory: currentPath,
          },
        });
      } else {
        appendTransferEvent({
          op: "upload",
          state: "success",
          titleKey: "log.event.uploadDone",
          name: fileName,
          details: {
            transferId: transferProgress.transferId,
            localPath: file,
            remoteDirectory: currentPath,
            transferred: transferProgress.transferred,
            total: transferProgress.total ?? null,
          },
        });
      }
    } catch {
      setBusyMessage("上传失败");
      appendTransferEvent({
        op: "upload",
        state: "failed",
        titleKey: "log.event.uploadFailed",
        name: fileName,
        details: {
          localPath: file,
          remoteDirectory: currentPath,
        },
      });
    }
  }

  async function uploadDroppedPaths(paths: string[]) {
    if (!activeSession) return;
    if (!enabled && !isLocalSession(activeSession.sessionId)) return;
    const normalizedPaths = paths.filter((path) => path.trim().length > 0);
    if (!normalizedPaths.length) return;
    const uploadLabel =
      normalizedPaths.length > 1
        ? t("log.itemsCount", { count: normalizedPaths.length })
        : (normalizedPaths[0]?.split(/[\\/]/).pop() ?? "upload.bin");
    appendTransferEvent({
      op: "upload",
      state: "started",
      titleKey: "log.event.uploadStart",
      name: uploadLabel,
      details: {
        localPaths: normalizedPaths,
        remoteDirectory: currentPath,
        totalItems: normalizedPaths.length,
      },
    });
    setBusyMessage(t("messages.uploading"));
    try {
      const transferProgress = await sftpUploadPaths(
        activeSession.sessionId,
        normalizedPaths,
        currentPath,
      );
      if (transferProgress.durationMs != null) await refreshAfterWrite();
      setBusyMessage(null);
      if (transferProgress.status === "cancelled") {
        appendTransferEvent({
          op: "upload",
          state: "cancelled",
          titleKey: "log.event.uploadCancelled",
          name: uploadLabel,
          details: {
            transferId: transferProgress.transferId,
            localPaths: normalizedPaths,
            remoteDirectory: currentPath,
            completedItems: transferProgress.completedItems,
            totalItems: transferProgress.totalItems ?? normalizedPaths.length,
          },
        });
      } else if (transferProgress.status === "partial_success") {
        appendTransferEvent({
          op: "upload",
          state: "partial_success",
          titleKey: "log.event.uploadPartial",
          name: uploadLabel,
          failed: transferProgress.failedItems,
          details: {
            transferId: transferProgress.transferId,
            localPaths: normalizedPaths,
            remoteDirectory: currentPath,
            completedItems: transferProgress.completedItems,
            totalItems: transferProgress.totalItems ?? normalizedPaths.length,
            failedItems: transferProgress.failedItems,
          },
        });
      } else {
        appendTransferEvent({
          op: "upload",
          state: "success",
          titleKey: "log.event.uploadDone",
          name: uploadLabel,
          details: {
            transferId: transferProgress.transferId,
            localPaths: normalizedPaths,
            remoteDirectory: currentPath,
            completedItems: transferProgress.completedItems,
            totalItems: transferProgress.totalItems ?? normalizedPaths.length,
            transferred: transferProgress.transferred,
            total: transferProgress.total ?? null,
          },
        });
      }
    } catch {
      setBusyMessage("上传失败");
      appendTransferEvent({
        op: "upload",
        state: "failed",
        titleKey: "log.event.uploadFailed",
        name: uploadLabel,
        details: {
          localPaths: normalizedPaths,
          remoteDirectory: currentPath,
          totalItems: normalizedPaths.length,
        },
      });
    }
  }

  /**
   * 下载文件或目录条目。
   *
   * 单文件和目录下载都使用“选择目录”对话框，
   * 由后端统一决定最终落地文件名和重名避让策略。
   */
  async function downloadFile(entry: SftpEntry) {
    if (!activeSession) return;
    if (!enabled && !isLocalSession(activeSession.sessionId)) return;
    const target = await open({ directory: true, multiple: false });
    if (!target) return;
    appendTransferEvent({
      op: "download",
      state: "started",
      titleKey: "log.event.downloadStart",
      name: entry.name,
      details: {
        remotePath: entry.path,
        targetDirectory: Array.isArray(target) ? null : target,
        kind: entry.kind,
        size: entry.size ?? null,
      },
    });
    setBusyMessage(t("messages.downloading"));
    try {
      if (Array.isArray(target)) return;
      const transferProgress =
        entry.kind === "dir"
          ? await sftpDownloadDir(activeSession.sessionId, entry.path, target)
          : await sftpDownload(
              activeSession.sessionId,
              entry.path,
              joinLocalTargetPath(target, entry.name),
            );
      setBusyMessage(null);
      if (transferProgress.status === "cancelled") {
        appendTransferEvent({
          op: "download",
          state: "cancelled",
          titleKey: "log.event.downloadCancelled",
          name:
            transferProgress.totalItems && transferProgress.totalItems > 1
              ? t("log.itemsCount", { count: transferProgress.totalItems })
              : entry.name,
          details: {
            transferId: transferProgress.transferId,
            remotePath: entry.path,
            targetDirectory: Array.isArray(target) ? null : target,
            kind: entry.kind,
            completedItems: transferProgress.completedItems,
            totalItems: transferProgress.totalItems ?? null,
          },
        });
      } else if (transferProgress.status === "partial_success") {
        appendTransferEvent({
          op: "download",
          state: "partial_success",
          titleKey: "log.event.downloadPartial",
          name:
            transferProgress.totalItems && transferProgress.totalItems > 1
              ? t("log.itemsCount", { count: transferProgress.totalItems })
              : entry.name,
          failed: transferProgress.failedItems,
          details: {
            transferId: transferProgress.transferId,
            remotePath: entry.path,
            targetDirectory: Array.isArray(target) ? null : target,
            kind: entry.kind,
            completedItems: transferProgress.completedItems,
            totalItems: transferProgress.totalItems ?? null,
            failedItems: transferProgress.failedItems,
          },
        });
      } else {
        appendTransferEvent({
          op: "download",
          state: "success",
          titleKey: "log.event.downloadDone",
          name:
            transferProgress.totalItems && transferProgress.totalItems > 1
              ? t("log.itemsCount", { count: transferProgress.totalItems })
              : entry.name,
          details: {
            transferId: transferProgress.transferId,
            remotePath: entry.path,
            targetDirectory: Array.isArray(target) ? null : target,
            localPath: Array.isArray(target)
              ? null
              : entry.kind === "dir"
                ? target
                : joinLocalTargetPath(target, entry.name),
            kind: entry.kind,
            completedItems: transferProgress.completedItems,
            totalItems: transferProgress.totalItems ?? null,
            transferred: transferProgress.transferred,
            total: transferProgress.total ?? entry.size ?? null,
          },
        });
      }
    } catch {
      setBusyMessage("下载失败");
      appendTransferEvent({
        op: "download",
        state: "failed",
        titleKey: "log.event.downloadFailed",
        name: entry.name,
        details: {
          remotePath: entry.path,
          targetDirectory: Array.isArray(target) ? null : target,
          kind: entry.kind,
          size: entry.size ?? null,
        },
      });
    }
  }

  /**
   * 取消指定会话中的排队或运行任务。
   *
   * 取消请求会发给后端真实传输任务，而不是只在前端隐藏进度。
   * 任务最终状态会由后端进度事件回写为 `cancelled`。
   */
  async function cancelTransfer(sessionId: string, transferId: string) {
    const task =
      runningTransfersByIdRef.current[
        getSftpTransferKey(sessionId, transferId)
      ];
    if (!task) return;
    await sftpCancelTransfer(sessionId, transferId);
  }

  async function createFolder(name: string) {
    if (!activeSession) return;
    if (!enabled && !isLocalSession(activeSession.sessionId)) return;
    if (!name) return;
    const path = currentPath.endsWith("/")
      ? `${currentPath}${name}`
      : `${currentPath}/${name}`;
    await sftpMkdir(activeSession.sessionId, path);
    await refreshAfterWrite();
  }

  async function rename(entry: SftpEntry, name: string) {
    if (!activeSession) return;
    if (!enabled && !isLocalSession(activeSession.sessionId)) return;
    if (!name || name === entry.name) return;
    const base = currentPath.endsWith("/") ? currentPath : `${currentPath}/`;
    const to = `${base}${name}`;
    await sftpRename(activeSession.sessionId, entry.path, to);
    await refreshAfterWrite();
  }

  async function remove(entry: SftpEntry) {
    if (!activeSession) return;
    if (!enabled && !isLocalSession(activeSession.sessionId)) return;
    await sftpRemove(activeSession.sessionId, entry.path);
    await refreshAfterWrite();
  }

  useEffect(() => {
    if (!activeSessionId) return;
    if ((!enabled || !active) && !activeSessionIsLocal) {
      const latest = requests.begin(activeSessionId);
      queueMicrotask(() => {
        if (!latest()) return;
        setSessionAvailability(activeSessionId, "disabled");
        clearFileViewRef.current(activeSessionId);
      });
      return;
    }
    // 切回已加载目录的会话时复用其文件视图，避免标签切换把联动目录重置为 home。
    // 非 connected 状态仍继续走初始化链路，由 loadHomePath 清空失效视图；
    // 这样首次连接与断线重连后仍会重新加载 home。
    if (
      (activeSessionIsLocal || activeSessionState === "connected") &&
      activeFileView?.path
    ) {
      return;
    }
    loadHomePathRef.current(activeSessionId).catch(() => {});
  }, [
    active,
    activeFileView?.path,
    requests,
    activeSessionId,
    activeSessionIsLocal,
    activeSessionState,
    enabled,
  ]);

  const trackTransfers = !!onTransferFinished;
  useEffect(() => {
    if (!trackTransfers) return;
    let cancelled = false;
    let teardown: (() => void) | null = null;
    const registerListeners = async () => {
      const progressUnlisten = await registerSftpProgressListener((payload) => {
        if (!cancelled) syncProgressEntry(payload);
      });
      if (cancelled) {
        progressUnlisten();
        return;
      }
      teardown = progressUnlisten;
    };
    registerListeners().catch(() => {});
    return () => {
      cancelled = true;
      teardown?.();
    };
  }, [trackTransfers]);

  // 会话建立后的目录初始化统一走 loadHomePath -> readDirectory 这条链路，
  // 不能再额外监听 currentPath 自动 refresh，否则首连时会把同一路径重复 list 一次。

  return {
    currentPath,
    entries,
    runningTransfers,
    availabilityBySession,
    refreshList,
    openRemoteDir,
    uploadFile,
    uploadDroppedPaths,
    downloadFile,
    cancelTransfer,
    createFolder,
    rename,
    remove,
  };
}
