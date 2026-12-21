import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import {
  FiClock,
  FiCopy,
  FiCpu,
  FiGitCommit,
  FiLayers,
  FiMonitor,
  FiTag,
} from "react-icons/fi";
import type { Translate } from "@/i18n";
import Modal from "@/components/ui/modal/Modal";
import Button from "@/components/ui/button";
import type { AppUpdaterState } from "@/main/hooks/useAppUpdater";
import { formatBytes } from "@/utils/format";
import type { TranslationKey } from "@/i18n";
import { getSystemInfo } from "@/shared/tauri/commands";
import {
  APP_VERSION,
  BUILD_TIME,
  COMMIT_HASH,
  PLATFORM_ARCH,
  RUNTIME_INFO,
  TECH_STACK_INFO,
} from "@/appInfo";
import "./AboutModal.css";

type AboutModalProps = {
  open: boolean;
  onClose: () => void;
  onOpenDevtools?: () => void;
  updater: AppUpdaterState;
  t: Translate;
};

const labels: Record<AppUpdaterState["status"], TranslationKey> = {
  idle: "about.checkForUpdates",
  checking: "about.checkingForUpdates",
  "up-to-date": "about.upToDate",
  "check-failed": "about.retryCheck",
  available: "about.updateNow",
  downloading: "about.updating",
  cancelling: "about.cancelling",
  verifying: "about.verifying",
  "download-failed": "about.retryDownload",
  ready: "about.installRestart",
  installing: "about.installing",
  "install-failed": "about.retryInstall",
  restarting: "about.restarting",
  "restart-failed": "about.retryRestart",
};

/** 关于弹窗。 */
export default function AboutModal({
  open,
  onClose,
  onOpenDevtools,
  updater,
  t,
}: AboutModalProps) {
  const [version, setVersion] = useState(APP_VERSION);
  const [platformArch, setPlatformArch] = useState(PLATFORM_ARCH);
  const [copyState, setCopyState] = useState<"idle" | "done" | "failed">(
    "idle",
  );
  const displayVersion = version.startsWith("v") ? version : `v${version}`;
  const canOpenDevtools = import.meta.env.DEV && !!onOpenDevtools;
  const { status, progress } = updater;
  const indicator = status.endsWith("-failed")
    ? "error"
    : ["ready", "available", "up-to-date"].includes(status)
      ? "success"
      : "none";
  const progressText = progress?.total
    ? `${Math.min(99, Math.floor((progress.received * 100) / progress.total))}%`
    : progress
      ? formatBytes(progress.received)
      : null;
  const diagnosticInfo = [
    `${t("about.version")}: ${displayVersion}`,
    `${t("about.hash")}: ${COMMIT_HASH}`,
    `${t("about.buildTime")}: ${BUILD_TIME}`,
    `${t("about.platformArch")}: ${platformArch}`,
    `${t("about.runtimeInfo")}: ${RUNTIME_INFO}`,
    `${t("about.techStackInfo")}: ${TECH_STACK_INFO}`,
  ].join("\n");

  useEffect(() => {
    const hasTauriRuntime =
      typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (!hasTauriRuntime) return;
    getVersion()
      .then((value) => setVersion(value))
      .catch(() => {});

    getSystemInfo()
      .then((value) =>
        setPlatformArch(
          `${value.osName} ${value.osVersion} (${value.arch})`.trim(),
        ),
      )
      .catch(() => {});
  }, []);

  const handleCopyDiagnostics = async () => {
    try {
      await writeText(diagnosticInfo);
      setCopyState("done");
    } catch {
      try {
        await navigator.clipboard.writeText(diagnosticInfo);
        setCopyState("done");
      } catch {
        setCopyState("failed");
      }
    }
    setTimeout(() => setCopyState("idle"), 1800);
  };

  return (
    <Modal
      open={open}
      title={t("about.title")}
      closeLabel={t("actions.close")}
      actions={
        <>
          {canOpenDevtools && (
            <Button variant="ghost" onClick={onOpenDevtools}>
              {t("about.openConsole")}
            </Button>
          )}
          {status === "download-failed" && (
            <Button
              data-ui="update-recheck"
              variant="ghost"
              onClick={updater.recheck}
            >
              {t("about.retryCheck")}
            </Button>
          )}
          {status === "downloading" && (
            <Button
              data-ui="update-cancel"
              variant="ghost"
              onClick={updater.cancel}
            >
              {t("actions.cancel")}
            </Button>
          )}
          <Button
            data-ui="update-action"
            variant="ghost"
            onClick={updater.trigger}
            disabled={updater.busy}
          >
            {progressText && (
              <span
                data-slot="update-progress"
                className="about-update-progress"
              >
                {progressText}
              </span>
            )}
            {indicator !== "none" && (
              <span
                className={`about-update-indicator about-update-indicator--${indicator}`}
                aria-hidden="true"
              />
            )}
            {t(labels[status])}
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              void handleCopyDiagnostics();
            }}
          >
            <FiCopy size={14} />
            {copyState === "done"
              ? t("about.copyDiagnosticsDone")
              : copyState === "failed"
                ? t("about.copyDiagnosticsFailed")
                : t("about.copyDiagnostics")}
          </Button>
        </>
      }
      onClose={onClose}
    >
      <div className="about-list">
        <div className="about-row">
          <span className="about-label">
            <FiTag size={14} />
            {t("about.version")}
          </span>
          <strong>{displayVersion}</strong>
        </div>
        <div className="about-row">
          <span className="about-label">
            <FiGitCommit size={14} />
            {t("about.hash")}
          </span>
          <strong>{COMMIT_HASH}</strong>
        </div>
        <div className="about-row">
          <span className="about-label">
            <FiClock size={14} />
            {t("about.buildTime")}
          </span>
          <strong>{BUILD_TIME}</strong>
        </div>
        <div className="about-row">
          <span className="about-label">
            <FiCpu size={14} />
            {t("about.platformArch")}
          </span>
          <strong>{platformArch}</strong>
        </div>
        <div className="about-row">
          <span className="about-label">
            <FiMonitor size={14} />
            {t("about.runtimeInfo")}
          </span>
          <strong>{RUNTIME_INFO}</strong>
        </div>
        <div className="about-row">
          <span className="about-label">
            <FiLayers size={14} />
            {t("about.techStackInfo")}
          </span>
          <strong>{TECH_STACK_INFO}</strong>
        </div>
      </div>
    </Modal>
  );
}
