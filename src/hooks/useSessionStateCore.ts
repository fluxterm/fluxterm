/**
 * 会话状态核心 Hook。
 * 职责：维护会话状态机、连接生命周期、日志与事件处理。
 */
import { acceptsTerminalInput } from "@/features/serial/core/input";
import { SERIAL_WRITE_QUEUE_CAPACITY } from "@/constants/serial";
import { createSerialConnectId } from "@/features/serial/core/commands";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createAppEvent,
  type CreateAppEventInput,
} from "@/features/events/core/appEvents";
import type { Translate } from "@/i18n";
import type {
  AppEvent,
  DisconnectReason,
  HostProfile,
  LocalShellConfig,
  LocalSessionMeta,
  LocalShellProfile,
  Session,
  SessionGroup,
  SessionInput,
  SessionKind,
  SessionStateUi,
  SessionWorkspaceState,
  SerialProfile,
} from "@/types";
import {
  DEFAULT_LOCAL_SHELL_CONFIG,
  normalizeLocalShellConfig,
} from "@/constants/localShellConfig";
import { useNotices } from "@/hooks/useNotices";
import { inferDisconnectReason } from "@/features/session/core/disconnectReason";
import type { HostKeyVerificationRequiredPayload } from "@/features/session/core/listeners";
import { invokeTauriCommand } from "@/shared/tauri/commands";
import { registerSessionListeners } from "@/features/session/core/listeners";
import { replaceSessionConnectionState } from "@/features/session/core/lifecycle";
import {
  attemptSessionReconnect,
  clearReconnectStateById,
  scheduleReconnectAttempt,
} from "@/features/session/core/reconnectRuntime";
import useSessionWorkspace from "@/hooks/useSessionWorkspace";
import {
  connectLocalShellCommand,
  connectProfileCommand,
  disconnectSessionCommand,
  reconnectLocalShellCommand,
} from "@/features/session/core/commands";
import {
  translateAppError,
  type BackendErrorPayload,
} from "@/shared/errors/appError";

const appEventStorageKey = "fluxterm.appEvents";
const maxAppEvents = 10;
const TERMINAL_EOF_EXIT_GRACE_MS = 1500;

type TerminalSize = { cols: number; rows: number };

type ClosePaneSessionOptions = {
  suppressDisconnectBanner?: boolean;
};

function markTerminalEofRequested(
  requestAt: Record<string, number>,
  sessionId: string,
) {
  requestAt[sessionId] = Date.now();
}

function clearTerminalEofRequested(
  requestAt: Record<string, number>,
  sessionId: string,
) {
  delete requestAt[sessionId];
}

function consumeTerminalEofRequested(
  requestAt: Record<string, number>,
  sessionId: string,
  graceMs: number,
) {
  const requested =
    Date.now() - (requestAt[sessionId] ?? -graceMs * 2) <= graceMs;
  delete requestAt[sessionId];
  return requested;
}

type UseSessionStateProps = {
  onSerialReconnect: (oldId: string, newId: string) => void;
  profiles: HostProfile[];
  t: Translate;
  shellId: string | null;
  localShellProfiles: Record<string, LocalShellConfig>;
  availableShells: LocalShellProfile[];
  settingsLoaded: boolean;
  autoReconnectOnPoweroff: boolean;
  autoReconnectOnReboot: boolean;
  getTerminalSize: () => TerminalSize;
};

type UseSessionStateResult = {
  sessions: Session[];
  workspace: SessionWorkspaceState;
  sessionGroups: SessionGroup[];
  activeSessionId: string | null;
  sessionStates: Record<string, SessionStateUi>;
  sessionReasons: Record<string, DisconnectReason>;
  localSessionMeta: Record<string, LocalSessionMeta>;
  serialSessionProfiles: Record<string, SerialProfile>;
  reconnectInfoBySession: Record<string, { attempt: number; delayMs: number }>;
  appEvents: AppEvent[];
  busyMessage: string | null;
  activeSession: Session | null;
  activeSessionState: SessionStateUi | null;
  activeSessionReason: DisconnectReason | null;
  activeReconnectInfo: { attempt: number; delayMs: number } | null;
  activeSessionProfile: HostProfile | null;
  isRemoteSession: boolean;
  isRemoteConnected: boolean;
  canReconnect: boolean;
  sessionRef: React.RefObject<Session | null>;
  sessionsRef: React.RefObject<Session[]>;
  sessionStatesRef: React.RefObject<Record<string, SessionStateUi>>;
  sessionReasonsRef: React.RefObject<Record<string, DisconnectReason>>;
  sessionBuffersRef: React.RefObject<Record<string, string>>;
  localSessionMetaRef: React.RefObject<Record<string, LocalSessionMeta>>;
  serialSessionProfilesRef: React.RefObject<Record<string, SerialProfile>>;
  localSessionIdsRef: React.RefObject<Set<string>>;
  activeSessionIdRef: React.RefObject<string | null>;
  appendAppEvent: (event: CreateAppEventInput) => void;
  setBusyMessage: React.Dispatch<React.SetStateAction<string | null>>;
  isLocalSession: (sessionId: string | null) => boolean;
  isSerialSession: (sessionId: string | null) => boolean;
  getSessionKind: (sessionId: string | null) => SessionKind | null;
  setLastCommand: (sessionId: string, command: string) => void;
  sendSerialInput: (sessionId: string, input: SessionInput) => Promise<unknown>;
  sendSessionInput: (
    sessionId: string,
    input: SessionInput,
  ) => Promise<unknown>;
  writeToSession: (sessionId: string, data: string) => Promise<unknown>;
  resizeSession: (
    sessionId: string,
    cols: number,
    rows: number,
  ) => Promise<unknown>;
  connectProfile: (
    profile: HostProfile,
    options?: {
      onSessionCreated?: (session: Session) => void;
      shouldSuppressError?: () => boolean;
    },
  ) => Promise<void>;
  cancelSshConnectSession: (sessionId: string) => Promise<void>;
  connectLocalShell: (
    shell: LocalShellProfile | null,
    activate?: boolean,
  ) => Promise<void>;
  connectSerialProfile: (
    profile: SerialProfile,
    options: { operationId: string; isCancelled?: () => boolean },
  ) => Promise<void>;
  cancelSerialConnect: (operationId: string) => Promise<boolean>;
  disconnectSession: (sessionId: string) => Promise<void>;
  reconnectSession: (sessionId: string) => Promise<void>;
  reconnectLocalShell: (sessionId: string) => Promise<void>;
  triggerScheduledReconnectNow: (sessionId: string) => Promise<void>;
  switchSession: (sessionId: string) => void;
  focusPane: (paneId: string) => void;
  reorderPaneSessions: (
    paneId: string,
    sourceSessionId: string,
    targetSessionId: string,
  ) => void;
  splitActivePane: (axis: "horizontal" | "vertical") => Promise<void>;
  closePaneSession: (
    paneId: string,
    sessionId: string,
    options?: ClosePaneSessionOptions,
  ) => Promise<void>;
  resizePaneSplit: (paneId: string, ratio: number) => void;
  createSessionGroup: (name: string, sessionId: string) => string;
  moveSessionToGroup: (sessionId: string, groupId: string) => void;
  getSessionGroupId: (sessionId: string) => string;
  closeOtherSessionsInPane: (
    paneId: string,
    sessionId: string,
  ) => Promise<void>;
  closeSessionsToRightInPane: (
    paneId: string,
    sessionId: string,
  ) => Promise<void>;
  closeAllSessionsInPane: (paneId: string) => Promise<void>;
};

function isAppEvent(value: unknown): value is AppEvent {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AppEvent).id === "string" &&
    typeof (value as AppEvent).timestamp === "number" &&
    typeof (value as AppEvent).scope === "string" &&
    typeof (value as AppEvent).type === "string" &&
    typeof (value as AppEvent).level === "string" &&
    typeof (value as AppEvent).titleKey === "string"
  );
}

/** 会话与连接状态管理。 */
export default function useSessionState({
  onSerialReconnect,
  profiles,
  t,
  shellId,
  localShellProfiles,
  availableShells,
  settingsLoaded,
  autoReconnectOnPoweroff,
  autoReconnectOnReboot,
  getTerminalSize,
}: UseSessionStateProps): UseSessionStateResult {
  const { openDialog } = useNotices();
  const sessionWorkspace = useSessionWorkspace();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [sessionStates, setSessionStates] = useState<
    Record<string, SessionStateUi>
  >({});
  const [sessionReasons, setSessionReasons] = useState<
    Record<string, DisconnectReason>
  >({});
  const [localSessionMeta, setLocalSessionMeta] = useState<
    Record<string, LocalSessionMeta>
  >({});
  const [serialSessionProfiles, setSerialSessionProfiles] = useState<
    Record<string, SerialProfile>
  >({});
  const [reconnectInfoBySession, setReconnectInfoBySession] = useState<
    Record<string, { attempt: number; delayMs: number }>
  >({});
  const [appEvents, setAppEvents] = useState<AppEvent[]>(() => {
    const raw = localStorage.getItem(appEventStorageKey);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(isAppEvent).slice(0, maxAppEvents);
    } catch {
      return [];
    }
  });
  const [busyMessage, setBusyMessage] = useState<string | null>(null);

  const sessionRef = useRef<Session | null>(null);
  const sessionsRef = useRef<Session[]>([]);
  const sessionStatesRef = useRef<Record<string, SessionStateUi>>({});
  const sessionReasonsRef = useRef<Record<string, DisconnectReason>>({});
  const activeSessionIdRef = useRef<string | null>(null);
  const sessionBuffersRef = useRef<Record<string, string>>({});
  const lastCommandRef = useRef<Record<string, string>>({});
  const reconnectTimersRef = useRef<Record<string, number>>({});
  const reconnectAttemptsRef = useRef<Record<string, number>>({});
  const sessionCloseHandledRef = useRef<Record<string, boolean>>({});
  const suppressDisconnectBannerSessionRef = useRef<Record<string, boolean>>(
    {},
  );
  const terminalEofRequestAtRef = useRef<Record<string, number>>({});
  const serialReconnectRef = useRef(new Map<string, string>());
  const serialWriteCountsRef = useRef(new Map<string, number>());
  const sessionInputQueueRef = useRef<Record<string, Promise<void>>>({});
  const errorDialogShownRef = useRef<Record<string, boolean>>({});
  const suppressedSshFeedbackTimersRef = useRef<Record<string, number>>({});
  // 按 profile 记录待确认的 Host Key 重连链路。
  // Host Key 事件不带 sessionId，这里用 profileId 映射对应会话。
  const pendingHostKeyReconnectSessionByProfileRef = useRef<
    Record<string, string>
  >({});
  const pendingHostKeyDialogProfilesRef = useRef<Record<string, boolean>>({});
  const localSessionIdsRef = useRef<Set<string>>(new Set());
  const localShellStartedRef = useRef(false);
  const localSessionMetaRef = useRef<Record<string, LocalSessionMeta>>({});
  const serialSessionProfilesRef = useRef<Record<string, SerialProfile>>({});
  const profilesRef = useRef<HostProfile[]>([]);
  const connectProfileRef = useRef<(profile: HostProfile) => Promise<void>>(
    async () => {},
  );
  const disconnectSessionRef = useRef<(sessionId: string) => Promise<void>>(
    async () => {},
  );
  const reconnectSessionRef = useRef<(sessionId: string) => Promise<void>>(
    async () => {},
  );
  // Tauri 事件监听需要尽量保持单次注册，否则在 React 重渲染时频繁 unlisten/listen，
  // 容易让 Rust 侧的异步事件打到已经失效的 callback，出现 "Couldn't find callback id" 警告。
  // 这里用 ref 持有“最新的事件处理函数”，把监听器生命周期与 React 渲染解耦。
  const sessionEventHandlersRef = useRef<{
    handleSessionDisconnected: (sessionId: string) => void;
    handleSessionStatus: (payload: {
      sessionId: string;
      state: SessionStateUi;
      error?: BackendErrorPayload;
    }) => void;
    handleHostKeyVerificationRequired: (
      payload: HostKeyVerificationRequiredPayload,
    ) => void;
  }>({
    handleSessionDisconnected: () => {},
    handleSessionStatus: () => {},
    handleHostKeyVerificationRequired: () => {},
  });

  const activeSession = useMemo(() => {
    const activeSessionId = sessionWorkspace.activeSessionId;
    if (!activeSessionId) return null;
    return sessions.find((item) => item.sessionId === activeSessionId) ?? null;
  }, [sessions, sessionWorkspace.activeSessionId]);

  const activeSessionId = sessionWorkspace.activeSessionId;

  const activeSessionState = activeSessionId
    ? (sessionStates[activeSessionId] ?? null)
    : null;

  const activeSessionReason = activeSessionId
    ? (sessionReasons[activeSessionId] ?? null)
    : null;

  const activeReconnectInfo = activeSessionId
    ? (reconnectInfoBySession[activeSessionId] ?? null)
    : null;

  const activeSessionProfile =
    activeSession?.kind === "ssh"
      ? (profiles.find((item) => item.id === activeSession.profileId) ?? null)
      : null;

  const isRemoteSession = activeSession?.kind === "ssh";

  const isRemoteConnected =
    !!activeSession &&
    activeSessionState === "connected" &&
    activeSession?.kind === "ssh";

  const canReconnect =
    !!activeSessionProfile &&
    activeSessionState !== "connected" &&
    activeSessionState !== "connecting" &&
    activeSessionState !== "reconnecting";

  function appendAppEvent(input: CreateAppEventInput) {
    const event = createAppEvent(input);
    setAppEvents((prev) => [event, ...prev].slice(0, maxAppEvents));
  }

  function isLocalSession(sessionId: string | null) {
    return getSessionKind(sessionId) === "localShell";
  }

  function isSerialSession(sessionId: string | null) {
    return getSessionKind(sessionId) === "serial";
  }

  function getSessionKind(sessionId: string | null): SessionKind | null {
    if (!sessionId) return null;
    return (
      sessionsRef.current.find((item) => item.sessionId === sessionId)?.kind ??
      null
    );
  }

  function resolveSessionLabel(sessionId: string) {
    const session = sessionsRef.current.find(
      (item) => item.sessionId === sessionId,
    );
    if (!session) return t("session.defaultName");
    if (isLocalSession(sessionId)) {
      return (
        localSessionMetaRef.current[sessionId]?.label ?? t("session.local")
      );
    }
    if (isSerialSession(sessionId)) {
      return (
        serialSessionProfilesRef.current[sessionId]?.name ||
        serialSessionProfilesRef.current[sessionId]?.portName ||
        t("widget.serial")
      );
    }
    const profile =
      profilesRef.current.find((item) => item.id === session.profileId) ?? null;
    return profile?.name || profile?.host || t("session.defaultName");
  }

  function resolveProfileLabel(profile: HostProfile) {
    return profile.name || profile.host || t("session.defaultName");
  }

  /** 设置最近一次真正提交的命令，供断开原因推断复用。 */
  function setLastCommand(sessionId: string, command: string) {
    const normalized = command.trim();
    if (!normalized) return;
    lastCommandRef.current[sessionId] = normalized;
  }

  function clearReconnectState(sessionId: string) {
    clearReconnectStateById({
      sessionId,
      reconnectTimersRef,
      reconnectAttemptsRef,
      setReconnectInfoBySession,
    });
  }

  function clearScheduledReconnectCountdown(sessionId: string) {
    const timer = reconnectTimersRef.current[sessionId];
    if (timer) {
      window.clearTimeout(timer);
    }
    delete reconnectTimersRef.current[sessionId];
    setReconnectInfoBySession((prev) => {
      if (!prev[sessionId]) return prev;
      const next = { ...prev };
      delete next[sessionId];
      return next;
    });
  }

  function clearPendingHostKeyForProfile(profileId: string) {
    delete pendingHostKeyReconnectSessionByProfileRef.current[profileId];
    delete pendingHostKeyDialogProfilesRef.current[profileId];
  }

  /** 临时抑制显式取消 SSH 会话的迟到状态反馈，并通过定时器兜底清理。 */
  function suppressSshSessionFeedback(sessionId: string) {
    // Engine 会在 Tauri 返回 Session 前发布 Connecting；先清理可能已经
    // 写入的临时状态，避免后续终态被静默消费后留下幽灵 sessionId。
    setSessionStates((current) => {
      if (!(sessionId in current)) return current;
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
    setSessionReasons((current) => {
      if (!(sessionId in current)) return current;
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
    delete errorDialogShownRef.current[sessionId];
    delete sessionCloseHandledRef.current[sessionId];

    const existingTimer = suppressedSshFeedbackTimersRef.current[sessionId];
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
    }
    suppressedSshFeedbackTimersRef.current[sessionId] = window.setTimeout(
      () => {
        delete suppressedSshFeedbackTimersRef.current[sessionId];
      },
      5 * 60 * 1000,
    );
  }

  /** 判断状态是否属于显式取消会话；终态到达后立即消费抑制标记。 */
  function consumeSuppressedSshSessionFeedback(
    sessionId: string,
    state: SessionStateUi,
  ) {
    const timer = suppressedSshFeedbackTimersRef.current[sessionId];
    if (timer === undefined) return false;
    if (state !== "connecting") {
      window.clearTimeout(timer);
      delete suppressedSshFeedbackTimersRef.current[sessionId];
    }
    return true;
  }

  function replaceSessionConnection(
    oldSessionId: string,
    nextSession: Session,
    nextState: SessionStateUi = "connecting",
    nextLocalMeta?: LocalSessionMeta,
  ) {
    replaceSessionConnectionState({
      oldSessionId,
      nextSession,
      nextState,
      nextLocalMeta,
      localSessionIdsRef,
      clearReconnectState,
      replaceWorkspaceSession: sessionWorkspace.replaceSession,
      setSessions,
      setSessionStates,
      setSessionReasons,
      setReconnectInfoBySession,
      setLocalSessionMeta,
      sessionCloseHandledRef,
    });
  }

  async function createSshSession(profile: HostProfile) {
    const { cols, rows } = getTerminalSize();
    return await invokeTauriCommand<Session>("ssh_connect", {
      profile,
      size: { cols, rows },
    });
  }

  const createLocalShellSession = useCallback(
    async (
      shellOverride: string | null = null,
      launchConfig?: LocalShellConfig,
    ) => {
      const { cols, rows } = getTerminalSize();
      const payload: Record<string, unknown> = { size: { cols, rows } };
      const resolvedShell = shellOverride ?? shellId;
      if (resolvedShell) {
        payload.shellId = resolvedShell;
      }
      if (launchConfig) {
        payload.launchConfig = launchConfig;
      }
      return await invokeTauriCommand<Session>("local_shell_connect", payload);
    },
    [getTerminalSize, shellId],
  );

  /** 在入队前区分调用来源，禁止终端命令进入串口，也禁止串口数据发给 Shell。 */
  async function enqueueSessionInput(
    sessionId: string,
    input: SessionInput,
    source: "terminal" | "serial",
  ) {
    const kind = getSessionKind(sessionId);
    if (source === "serial") {
      if (
        kind !== "serial" ||
        sessionStatesRef.current[sessionId] !== "connected"
      ) {
        throw new Error(t("error.serial.sessionClosed"));
      }
      const pending = serialWriteCountsRef.current.get(sessionId) ?? 0;
      if (pending >= SERIAL_WRITE_QUEUE_CAPACITY)
        throw new Error(t("error.serial.queueFull"));
      serialWriteCountsRef.current.set(sessionId, pending + 1);
    } else if (!kind || !acceptsTerminalInput(kind)) {
      throw new Error(t("serial.shell.unsupported"));
    } else if (input.kind === "text") {
      if (input.data.includes("\u0004")) {
        markTerminalEofRequested(terminalEofRequestAtRef.current, sessionId);
      } else {
        clearTerminalEofRequested(terminalEofRequestAtRef.current, sessionId);
      }
    }
    const commandByKind: Record<SessionKind, { text: string; binary: string }> =
      {
        ssh: { text: "ssh_write", binary: "ssh_write_binary" },
        localShell: {
          text: "local_shell_write",
          binary: "local_shell_write_binary",
        },
        serial: {
          text: "serial_write_text",
          binary: "serial_write_binary",
        },
      };
    const command = commandByKind[kind][input.kind];
    const payload =
      input.kind === "binary"
        ? { sessionId, data: input.data }
        : {
            sessionId,
            data: input.data,
            ...(kind === "serial"
              ? {
                  encoding:
                    serialSessionProfilesRef.current[sessionId]?.encoding ??
                    "utf8",
                }
              : {}),
          };
    const previousInput = sessionInputQueueRef.current[sessionId];
    const queuedInput = (previousInput ?? Promise.resolve()).then(async () => {
      try {
        if (
          kind === "serial" &&
          sessionStatesRef.current[sessionId] !== "connected"
        ) {
          throw new Error(t("error.serial.sessionClosed"));
        }
        const result = await invokeTauriCommand<unknown>(command, payload);
        if (kind === "serial") {
          const bytes =
            input.kind === "binary"
              ? input.data
              : Array.isArray(result)
                ? result.filter(
                    (value): value is number => typeof value === "number",
                  )
                : [];
          window.dispatchEvent(
            new CustomEvent("fluxterm:serial-transmit", {
              detail: { sessionId, data: bytes },
            }),
          );
        }
        return result;
      } catch (err) {
        // 本地 Shell 进程退出后，若 terminal:exit 事件未及时到达，
        // 这里以写入失败作为兜底信号，确保会话进入断开状态并可回车重连。
        if (isLocalSession(sessionId)) {
          handleSessionDisconnected(sessionId);
        }
        throw err;
      }
    });
    const queueTail = queuedInput.then(
      () => undefined,
      () => undefined,
    );
    sessionInputQueueRef.current[sessionId] = queueTail;
    try {
      return await queuedInput;
    } finally {
      if (kind === "serial") {
        const counts = serialWriteCountsRef.current;
        const remaining = (counts.get(sessionId) ?? 1) - 1;
        if (remaining > 0) counts.set(sessionId, remaining);
        else counts.delete(sessionId);
      }
      if (sessionInputQueueRef.current[sessionId] === queueTail) {
        delete sessionInputQueueRef.current[sessionId];
      }
    }
  }

  /** 普通终端、广播、历史记录和快捷命令共用的输入入口。 */
  function sendSessionInput(sessionId: string, input: SessionInput) {
    return enqueueSessionInput(sessionId, input, "terminal");
  }

  /** 仅由串口调试面板发送用户明确输入的数据。 */
  function sendSerialInput(sessionId: string, input: SessionInput) {
    return enqueueSessionInput(sessionId, input, "serial");
  }

  async function writeToSession(sessionId: string, data: string) {
    return sendSessionInput(sessionId, { kind: "text", data });
  }

  function resizeSession(sessionId: string, cols: number, rows: number) {
    const kind = getSessionKind(sessionId);
    if (kind === "serial" || !kind) return Promise.resolve();
    return invokeTauriCommand(
      kind === "localShell" ? "local_shell_resize" : "ssh_resize",
      {
        sessionId,
        cols,
        rows,
      },
    );
  }

  async function attemptReconnect(sessionId: string) {
    const session = sessionsRef.current.find(
      (item) => item.sessionId === sessionId,
    );
    const profileId = session?.profileId ?? null;
    if (profileId) {
      // 记录当前重连会话，供 Host Key 确认后继续连接。
      pendingHostKeyReconnectSessionByProfileRef.current[profileId] = sessionId;
    }
    await attemptSessionReconnect({
      sessionId,
      getDisconnectReason: (id) => sessionReasonsRef.current[id] ?? "unknown",
      sessionsRef,
      profilesRef,
      reconnectAttemptsRef,
      clearReconnectState,
      scheduleReconnect,
      createSshSession,
      replaceSessionConnection,
      setSessionStates,
    });
    if (profileId && !pendingHostKeyDialogProfilesRef.current[profileId]) {
      delete pendingHostKeyReconnectSessionByProfileRef.current[profileId];
    }
  }

  function scheduleReconnect(sessionId: string, reason?: DisconnectReason) {
    const resolvedReason =
      reason ?? sessionReasonsRef.current[sessionId] ?? "unknown";
    scheduleReconnectAttempt({
      sessionId,
      reason: resolvedReason,
      reconnectAttemptsRef,
      reconnectTimersRef,
      setReconnectInfoBySession,
      setSessionStates,
      onAttemptReconnect: attemptReconnect,
    });
  }

  function handleSessionDisconnected(sessionId: string) {
    if (sessionCloseHandledRef.current[sessionId]) return;
    if (suppressDisconnectBannerSessionRef.current[sessionId]) return;
    const session = sessionsRef.current.find(
      (item) => item.sessionId === sessionId,
    );
    if (!session) return;
    sessionCloseHandledRef.current[sessionId] = true;
    const terminalEofRequested = consumeTerminalEofRequested(
      terminalEofRequestAtRef.current,
      sessionId,
      TERMINAL_EOF_EXIT_GRACE_MS,
    );
    const reason = inferDisconnectReason(
      lastCommandRef.current[sessionId],
      isLocalSession(sessionId),
      terminalEofRequested,
    );
    const shouldAutoReconnect =
      (reason === "poweroff" && autoReconnectOnPoweroff) ||
      (reason === "reboot" && autoReconnectOnReboot);
    setSessionReasons((prev) => ({ ...prev, [sessionId]: reason }));
    setSessionStates((prev) => ({
      ...prev,
      [sessionId]: shouldAutoReconnect ? "reconnecting" : "disconnected",
    }));
    appendAppEvent({
      scope: "session",
      type: "session.disconnected",
      level: "error",
      status: "failed",
      sessionId,
      profileId: session.profileId,
      titleKey: "log.event.disconnected",
      vars: { name: resolveSessionLabel(sessionId) },
      details: { reason },
    });
    if (shouldAutoReconnect) {
      scheduleReconnect(sessionId, reason);
    }
  }

  // 监听器本身只注册一次，但里面执行的逻辑需要始终拿到最新的 t/openDialog/appendAppEvent 等闭包。
  // 因此每次渲染后都把最新处理函数写回 ref，事件到达时再间接转发给它。
  useEffect(() => {
    sessionEventHandlersRef.current = {
      handleSessionDisconnected,
      handleSessionStatus: (payload) => {
        if (
          consumeSuppressedSshSessionFeedback(payload.sessionId, payload.state)
        ) {
          return;
        }
        const label = resolveSessionLabel(payload.sessionId);
        const serialSession = isSerialSession(payload.sessionId);
        if (payload.state === "disconnected") {
          handleSessionDisconnected(payload.sessionId);
          return;
        }
        setSessionStates((prev) => ({
          ...prev,
          [payload.sessionId]:
            serialSession && payload.state === "error"
              ? "disconnected"
              : payload.state,
        }));
        if (payload.state === "error") {
          const errorMessage = payload.error
            ? translateAppError(payload.error, t)
            : t("log.unknownError");
          setBusyMessage(errorMessage);
          setSessionReasons((prev) => ({
            ...prev,
            [payload.sessionId]: "network",
          }));
          appendAppEvent({
            scope: "session",
            type: "session.error",
            level: "error",
            status: "failed",
            sessionId: payload.sessionId,
            profileId:
              sessionsRef.current.find(
                (item) => item.sessionId === payload.sessionId,
              )?.profileId ?? null,
            titleKey: "log.event.error",
            vars: {
              name: label,
              detail: errorMessage,
            },
            details: payload.error ? { ...payload.error } : undefined,
          });
          if (!isLocalSession(payload.sessionId) && !serialSession) {
            disconnectSessionRef.current(payload.sessionId).catch(() => {});
          }
          if (!errorDialogShownRef.current[payload.sessionId]) {
            errorDialogShownRef.current[payload.sessionId] = true;
            openDialog({
              title: serialSession
                ? t("serial.connect.failed")
                : t("dialog.sshErrorTitle"),
              message: errorMessage || t("dialog.sshErrorBody"),
              confirmLabel: t("actions.close"),
            });
          }
        }
        if (payload.state === "connected") {
          appendAppEvent({
            scope: "session",
            type: "session.connected",
            level: "success",
            status: "success",
            sessionId: payload.sessionId,
            profileId:
              sessionsRef.current.find(
                (item) => item.sessionId === payload.sessionId,
              )?.profileId ?? null,
            titleKey: "log.event.connected",
            vars: { name: label },
          });
        }
      },
      handleHostKeyVerificationRequired: (payload) => {
        if (pendingHostKeyDialogProfilesRef.current[payload.profileId]) return;
        const profile = profilesRef.current.find(
          (item) => item.id === payload.profileId,
        );
        if (!profile) return;
        // 同一个 profile 同时只显示一个待确认弹窗。
        pendingHostKeyDialogProfilesRef.current[payload.profileId] = true;
        const isMismatch = !!payload.previousFingerprintSha256;
        const host = `${payload.host}:${payload.port}`;
        openDialog({
          title: isMismatch
            ? t("dialog.sshHostKeyMismatchTitle")
            : t("dialog.sshHostKeyUnknownTitle"),
          message: "",
          bodyLayout: "details",
          details: isMismatch
            ? [
                { label: t("dialog.sshHostKeyLabelHost"), value: host },
                {
                  label: t("dialog.sshHostKeyLabelAlgorithm"),
                  value: payload.keyAlgorithm,
                },
                {
                  label: t("dialog.sshHostKeyLabelPreviousFingerprint"),
                  value: payload.previousFingerprintSha256 ?? "-",
                  tone: "mono",
                },
                {
                  label: t("dialog.sshHostKeyLabelNextFingerprint"),
                  value: payload.fingerprintSha256,
                  tone: "mono",
                },
              ]
            : [
                { label: t("dialog.sshHostKeyLabelHost"), value: host },
                {
                  label: t("dialog.sshHostKeyLabelAlgorithm"),
                  value: payload.keyAlgorithm,
                },
                {
                  label: t("dialog.sshHostKeyLabelFingerprint"),
                  value: payload.fingerprintSha256,
                  tone: "mono",
                },
              ],
          note: "",
          confirmLabel: t("actions.save"),
          cancelLabel: t("actions.cancel"),
          onConfirm: () => {
            const reconnectTargetSessionId =
              pendingHostKeyReconnectSessionByProfileRef.current[
                payload.profileId
              ] ?? null;
            invokeTauriCommand("ssh_host_key_confirm", {
              host: payload.host,
              port: payload.port,
              keyAlgorithm: payload.keyAlgorithm,
              publicKeyBase64: payload.publicKeyBase64,
            })
              .then(async () => {
                clearPendingHostKeyForProfile(payload.profileId);
                if (reconnectTargetSessionId) {
                  // 确认后继续当前重连会话。
                  clearReconnectState(reconnectTargetSessionId);
                  await reconnectSessionRef.current(reconnectTargetSessionId);
                  return;
                }
                await connectProfileRef.current(profile);
              })
              .catch(() => {
                clearPendingHostKeyForProfile(payload.profileId);
              });
          },
          onCancel: () => {
            const reconnectTargetSessionId =
              pendingHostKeyReconnectSessionByProfileRef.current[
                payload.profileId
              ] ?? null;
            clearPendingHostKeyForProfile(payload.profileId);
            if (reconnectTargetSessionId) {
              // 取消后终止当前重连链路。
              clearReconnectState(reconnectTargetSessionId);
              setSessionStates((prev) => ({
                ...prev,
                [reconnectTargetSessionId]: "disconnected",
              }));
            }
          },
        });
      },
    };
  });

  async function connectProfile(
    profile: HostProfile,
    options?: {
      onSessionCreated?: (session: Session) => void;
      shouldSuppressError?: () => boolean;
    },
  ) {
    clearPendingHostKeyForProfile(profile.id);
    // “正在连接”在发起连接时就记录，避免状态事件先到、会话元数据尚未写入前端时，
    // 日志对象退化成默认的“会话”占位文案。
    appendAppEvent({
      scope: "session",
      type: "session.connecting",
      level: "info",
      status: "started",
      profileId: profile.id,
      titleKey: "log.event.connecting",
      vars: { name: resolveProfileLabel(profile) },
      details: {
        host: profile.host,
        port: profile.port,
        authType: profile.authType,
      },
    });
    await connectProfileCommand({
      profile,
      createSshSession,
      sessionStatesRef,
      setSessions,
      attachSessionToWorkspace: (sessionId) =>
        sessionWorkspace.attachSession(
          sessionId,
          true,
          sessionWorkspace.workspace.root
            ? { paneId: sessionWorkspace.getActivePaneId() ?? undefined }
            : undefined,
        ),
      setSessionStates,
      setSessionReasons,
      t,
      onSessionCreated: options?.onSessionCreated,
      shouldSuppressError: options?.shouldSuppressError,
      openDialog,
    });
  }

  const connectLocalShell = useCallback(
    async (shellProfile: LocalShellProfile | null, activate = false) => {
      const resolvedShellId = shellProfile?.id ?? shellId ?? null;
      const resolvedShellProfile =
        shellProfile ??
        availableShells.find((shell) => shell.id === resolvedShellId) ??
        null;
      const launchConfig = resolvedShellId
        ? normalizeLocalShellConfig(localShellProfiles[resolvedShellId])
        : DEFAULT_LOCAL_SHELL_CONFIG;
      await connectLocalShellCommand({
        shellProfile: resolvedShellProfile,
        activate,
        createLocalShellSession,
        localSessionIdsRef,
        setLocalSessionMeta,
        setSessions,
        attachSessionToWorkspace: (sessionId, nextActivate = activate) =>
          sessionWorkspace.attachSession(
            sessionId,
            nextActivate,
            sessionWorkspace.workspace.root
              ? { paneId: sessionWorkspace.getActivePaneId() ?? undefined }
              : undefined,
          ),
        setSessionStates,
        setSessionReasons,
        t,
        launchConfig,
      });
    },
    [
      availableShells,
      createLocalShellSession,
      localShellProfiles,
      sessionWorkspace,
      shellId,
      t,
    ],
  );

  /** 建立串口会话并附着到当前活动终端区域。 */
  const connectSerialProfile = useCallback(
    async (
      profile: SerialProfile,
      options: { operationId: string; isCancelled?: () => boolean },
    ) => {
      try {
        const session = await invokeTauriCommand<Session>("serial_connect", {
          operationId: options.operationId,
          profile,
        });
        if (options?.isCancelled?.()) {
          await invokeTauriCommand("serial_disconnect", {
            sessionId: session.sessionId,
          }).catch(() => {});
          setSessionStates((current) => {
            const next = { ...current };
            delete next[session.sessionId];
            return next;
          });
          setSessionReasons((current) => {
            const next = { ...current };
            delete next[session.sessionId];
            return next;
          });
          delete errorDialogShownRef.current[session.sessionId];
          return;
        }
        setSerialSessionProfiles((current) => ({
          ...current,
          [session.sessionId]: { ...profile },
        }));
        serialSessionProfilesRef.current = {
          ...serialSessionProfilesRef.current,
          [session.sessionId]: { ...profile },
        };
        setSessions((current) => [...current, session]);
        setSessionStates((current) => ({
          ...current,
          [session.sessionId]: "connected",
        }));
        sessionWorkspace.attachSession(
          session.sessionId,
          true,
          sessionWorkspace.workspace.root
            ? { paneId: sessionWorkspace.getActivePaneId() ?? undefined }
            : undefined,
        );
      } catch (error) {
        if (options?.isCancelled?.()) return;
        openDialog({
          title: t("serial.connect.failed"),
          message: translateAppError(error, t),
          confirmLabel: t("actions.close"),
        });
        throw error;
      }
    },
    [openDialog, sessionWorkspace, t],
  );

  /** 取消尚未完成的串口连接任务。 */
  const cancelSerialConnect = useCallback((operationId: string) => {
    return invokeTauriCommand<boolean>("serial_cancel_connect", {
      operationId,
    });
  }, []);

  async function disconnectSession(sessionId: string) {
    const state = sessionStatesRef.current[sessionId];
    const kind = getSessionKind(sessionId);
    if (!kind) return;
    const operationId = serialReconnectRef.current.get(sessionId);
    if (operationId) {
      serialReconnectRef.current.delete(sessionId);
      void cancelSerialConnect(operationId).catch(() => {});
    }
    await disconnectSessionCommand({
      sessionId,
      state,
      kind,
      sendDisconnect: (id, nextKind) => {
        const command: Record<SessionKind, string> = {
          ssh: "ssh_disconnect",
          localShell: "local_shell_disconnect",
          serial: "serial_disconnect",
        };
        return invokeTauriCommand(command[nextKind], { sessionId: id });
      },
      detachSessionFromWorkspace: sessionWorkspace.detachSession,
      localSessionIdsRef,
      setLocalSessionMeta,
      setSessions,
      setSessionStates,
      setSessionReasons,
      setReconnectInfoBySession,
    });
    if (kind === "serial") {
      setSerialSessionProfiles((current) => {
        const next = { ...current };
        delete next[sessionId];
        return next;
      });
      delete serialSessionProfilesRef.current[sessionId];
    }
  }

  /** 取消正在建立的 SSH 会话，并抑制该会话后续迟到的前端状态反馈。 */
  async function cancelSshConnectSession(sessionId: string) {
    suppressSshSessionFeedback(sessionId);
    if (getSessionKind(sessionId)) {
      await disconnectSession(sessionId);
      return;
    }
    await invokeTauriCommand("ssh_disconnect", { sessionId }).catch(() => {});
  }

  async function reconnectSession(sessionId: string) {
    if (isLocalSession(sessionId)) {
      await reconnectLocalShell(sessionId);
      return;
    }
    if (isSerialSession(sessionId)) {
      const profile = serialSessionProfilesRef.current[sessionId];
      if (
        !profile ||
        sessionStatesRef.current[sessionId] !== "disconnected" ||
        serialReconnectRef.current.has(sessionId)
      )
        return;
      const operationId = createSerialConnectId();
      serialReconnectRef.current.set(sessionId, operationId);
      setSessionStates((current) => ({
        ...current,
        [sessionId]: "reconnecting",
      }));
      try {
        const nextSession = await invokeTauriCommand<Session>(
          "serial_connect",
          {
            operationId,
            profile,
          },
        );
        // 关闭标签与打开端口可能同时完成，迟到的连接必须主动释放。
        if (serialReconnectRef.current.get(sessionId) !== operationId) {
          await invokeTauriCommand("serial_disconnect", {
            sessionId: nextSession.sessionId,
          });
          return;
        }
        const previous = sessionsRef.current.find(
          (session) => session.sessionId === sessionId,
        );
        replaceSessionConnection(
          sessionId,
          {
            ...nextSession,
            serialTabId: previous?.serialTabId ?? sessionId,
          },
          "connected",
        );
        onSerialReconnect(sessionId, nextSession.sessionId);
        setSerialSessionProfiles((current) => {
          const next = { ...current };
          delete next[sessionId];
          next[nextSession.sessionId] = { ...profile };
          return next;
        });
        delete serialSessionProfilesRef.current[sessionId];
        serialSessionProfilesRef.current[nextSession.sessionId] = {
          ...profile,
        };
      } catch (error) {
        if (serialReconnectRef.current.get(sessionId) !== operationId) return;
        setSessionStates((current) => ({
          ...current,
          [sessionId]: "disconnected",
        }));
        openDialog({
          title: t("serial.connect.failed"),
          message: translateAppError(error, t),
          confirmLabel: t("actions.close"),
        });
      } finally {
        if (serialReconnectRef.current.get(sessionId) === operationId) {
          serialReconnectRef.current.delete(sessionId);
        }
      }
      return;
    }
    setSessionStates((prev) => ({
      ...prev,
      [sessionId]: "reconnecting",
    }));
    await attemptReconnect(sessionId);
  }

  async function reconnectLocalShell(sessionId: string) {
    await reconnectLocalShellCommand({
      sessionId,
      createLocalShellSession,
      localSessionMetaRef,
      setSessionStates,
      replaceSessionConnection,
      t,
    });
  }

  async function triggerScheduledReconnectNow(sessionId: string) {
    if (isLocalSession(sessionId) || isSerialSession(sessionId)) return;
    if (!reconnectTimersRef.current[sessionId]) return;
    clearScheduledReconnectCountdown(sessionId);
    setSessionStates((prev) => ({
      ...prev,
      [sessionId]: "reconnecting",
    }));
    await attemptReconnect(sessionId);
  }

  useEffect(() => {
    connectProfileRef.current = connectProfile;
    disconnectSessionRef.current = disconnectSession;
    reconnectSessionRef.current = reconnectSession;
  });

  function switchSession(sessionId: string) {
    sessionWorkspace.activateSession(sessionId);
  }

  function focusPane(paneId: string) {
    sessionWorkspace.focusPane(paneId);
  }

  function reorderPaneSessions(
    paneId: string,
    sourceSessionId: string,
    targetSessionId: string,
  ) {
    sessionWorkspace.reorderPaneSessions(
      paneId,
      sourceSessionId,
      targetSessionId,
    );
  }

  async function closeSessions(sessionIds: string[]) {
    for (const sessionId of sessionIds) {
      await disconnectSession(sessionId);
    }
  }

  function getPaneSessions(paneId: string) {
    const pane = sessionWorkspace
      .getLeafPanes()
      .find((item) => item.paneId === paneId);
    return pane?.sessionIds ?? [];
  }

  async function closePaneSession(
    paneId: string,
    sessionId: string,
    options?: ClosePaneSessionOptions,
  ) {
    const paneSessions = getPaneSessions(paneId);
    if (!paneSessions.includes(sessionId)) return;
    if (options?.suppressDisconnectBanner) {
      suppressDisconnectBannerSessionRef.current[sessionId] = true;
    }
    try {
      await disconnectSession(sessionId);
    } finally {
      delete suppressDisconnectBannerSessionRef.current[sessionId];
    }
  }

  async function closeOtherSessionsInPane(paneId: string, sessionId: string) {
    const paneSessions = getPaneSessions(paneId);
    await closeSessions(paneSessions.filter((item) => item !== sessionId));
  }

  async function closeSessionsToRightInPane(paneId: string, sessionId: string) {
    const paneSessions = getPaneSessions(paneId);
    const sessionIndex = paneSessions.indexOf(sessionId);
    if (sessionIndex < 0) return;
    await closeSessions(paneSessions.slice(sessionIndex + 1));
  }

  async function closeAllSessionsInPane(paneId: string) {
    await closeSessions(getPaneSessions(paneId));
  }

  function resizePaneSplit(paneId: string, ratio: number) {
    sessionWorkspace.resizeSplit(paneId, ratio);
  }

  function createSessionGroup(name: string, sessionId: string) {
    return sessionWorkspace.createSessionGroup(name, sessionId);
  }

  function moveSessionToGroup(sessionId: string, groupId: string) {
    sessionWorkspace.moveSessionToGroup(sessionId, groupId);
  }

  function getSessionGroupId(sessionId: string) {
    return sessionWorkspace.getSessionGroupId(sessionId);
  }

  async function splitActivePane(axis: "horizontal" | "vertical") {
    const activePaneId = sessionWorkspace.getActivePaneId();
    const activeSessionId = sessionWorkspace.activeSessionId;
    if (!activePaneId || !activeSessionId) return;

    const currentSession = sessionsRef.current.find(
      (item) => item.sessionId === activeSessionId,
    );
    if (!currentSession) return;
    if (currentSession.kind === "serial") {
      openDialog({
        title: t("layout.split"),
        message: t("serial.split.unsupported"),
        confirmLabel: t("actions.close"),
      });
      return;
    }

    let nextSession: Session;
    if (isLocalSession(activeSessionId)) {
      const meta = localSessionMetaRef.current[activeSessionId];
      nextSession = await createLocalShellSession(meta?.shellId ?? null);
      localSessionIdsRef.current.add(nextSession.sessionId);
      setLocalSessionMeta((prev) => ({
        ...prev,
        [nextSession.sessionId]: {
          shellId: meta?.shellId ?? null,
          label: meta?.label ?? t("session.local"),
          shellKind: meta?.shellKind ?? "native",
          wslDistribution: meta?.wslDistribution ?? null,
          launchConfig: meta?.launchConfig,
        },
      }));
      setSessionStates((prev) => ({
        ...prev,
        [nextSession.sessionId]: "connected",
      }));
    } else {
      const profile = profilesRef.current.find(
        (item) => item.id === currentSession.profileId,
      );
      if (!profile) return;
      nextSession = await createSshSession(profile);
      setSessionStates((prev) => ({
        ...prev,
        [nextSession.sessionId]: "connecting",
      }));
    }

    setSessions((prev) => prev.concat(nextSession));
    setSessionReasons((prev) => {
      const next = { ...prev };
      delete next[nextSession.sessionId];
      return next;
    });
    sessionWorkspace.splitPane(activePaneId, nextSession.sessionId, axis);
  }

  useEffect(() => {
    try {
      localStorage.setItem(appEventStorageKey, JSON.stringify(appEvents));
    } catch {
      // Ignore localStorage write errors.
    }
  }, [appEvents]);

  useEffect(() => {
    sessionRef.current = activeSession;
  }, [activeSession]);

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  useEffect(() => {
    sessionStatesRef.current = sessionStates;
  }, [sessionStates]);

  useEffect(() => {
    sessionReasonsRef.current = sessionReasons;
  }, [sessionReasons]);

  useEffect(() => {
    localSessionMetaRef.current = localSessionMeta;
  }, [localSessionMeta]);

  useEffect(() => {
    serialSessionProfilesRef.current = serialSessionProfiles;
  }, [serialSessionProfiles]);

  useEffect(() => {
    profilesRef.current = profiles;
  }, [profiles]);

  useEffect(() => {
    if (!settingsLoaded || localShellStartedRef.current) return;
    if (!availableShells.length) return;
    localShellStartedRef.current = true;
    connectLocalShell(
      availableShells.find((shell) => shell.id === shellId) ?? null,
      true,
    ).catch(() => {});
  }, [availableShells, connectLocalShell, settingsLoaded, shellId]);

  useEffect(() => {
    let cancelled = false;
    let teardown: (() => void) | null = null;

    // 会话级 Tauri listener 必须保持单次注册。
    // 如果跟着 render 反复重建，terminal:exit / session:status 这类异步事件就可能命中旧 callback，
    // 从而在控制台出现 callback id 丢失警告。
    const registerListeners = async () => {
      const unlisten = await registerSessionListeners({
        onTerminalExit: ({ sessionId }) => {
          sessionEventHandlersRef.current.handleSessionDisconnected(sessionId);
        },
        onSessionStatus: (payload) => {
          sessionEventHandlersRef.current.handleSessionStatus(payload);
        },
        onHostKeyVerificationRequired: (payload) => {
          sessionEventHandlersRef.current.handleHostKeyVerificationRequired(
            payload,
          );
        },
      });
      if (cancelled) {
        unlisten();
        return;
      }
      teardown = unlisten;
    };

    registerListeners().catch(() => {});

    return () => {
      cancelled = true;
      teardown?.();
    };
  }, []);

  return {
    sessions,
    workspace: sessionWorkspace.workspace,
    sessionGroups: sessionWorkspace.workspace.groups,
    activeSessionId,
    sessionStates,
    sessionReasons,
    localSessionMeta,
    serialSessionProfiles,
    reconnectInfoBySession,
    appEvents,
    busyMessage,
    activeSession,
    activeSessionState,
    activeSessionReason,
    activeReconnectInfo,
    activeSessionProfile,
    isRemoteSession,
    isRemoteConnected,
    canReconnect,
    sessionRef,
    sessionsRef,
    sessionStatesRef,
    sessionReasonsRef,
    sessionBuffersRef,
    localSessionMetaRef,
    serialSessionProfilesRef,
    localSessionIdsRef,
    activeSessionIdRef,
    appendAppEvent,
    setBusyMessage,
    isLocalSession,
    isSerialSession,
    getSessionKind,
    setLastCommand,
    sendSessionInput,
    sendSerialInput,
    writeToSession,
    resizeSession,
    connectProfile,
    cancelSshConnectSession,
    connectLocalShell,
    connectSerialProfile,
    cancelSerialConnect,
    disconnectSession,
    reconnectSession,
    reconnectLocalShell,
    triggerScheduledReconnectNow,
    switchSession,
    focusPane,
    reorderPaneSessions,
    splitActivePane,
    closePaneSession,
    resizePaneSplit,
    createSessionGroup,
    moveSessionToGroup,
    getSessionGroupId,
    closeOtherSessionsInPane,
    closeSessionsToRightInPane,
    closeAllSessionsInPane,
  };
}
