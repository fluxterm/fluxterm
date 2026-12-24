/**
 * 全局传输中心。
 * 职责：展示所有 SSH 会话的执行中、等待中任务及全局传输历史。
 */
import { useState } from "react";
import { FiDownload, FiLoader, FiUpload } from "react-icons/fi";
import type { Locale, Translate } from "@/i18n";
import type {
  SftpTransferHistoryItem,
  SftpTransferTaskView,
} from "@/features/sftp/core/widgetTransfersSync";
import {
  formatTransferDuration,
  getSftpTransferKey,
  resolveTransferProgress,
  summarizeTransfers,
} from "@/features/sftp/core/transferState";
import { formatBytes, formatTime } from "@/utils/format";
import Button from "@/components/ui/button";
import "./TransfersWidget.css";

type TransfersWidgetProps = {
  tasks: SftpTransferTaskView[];
  history: SftpTransferHistoryItem[];
  onCancel: (sessionId: string, transferId: string) => Promise<void>;
  locale: Locale;
  t: Translate;
};

/** 历史保留最终结果，耗时和平均速度只包含实际执行期。 */
function TransferHistoryRow({
  item,
  locale,
  t,
}: {
  item: SftpTransferHistoryItem;
  locale: Locale;
  t: Translate;
}) {
  const { status, durationMs, transferred, failedItems, completedItems } = item;
  const name = item.batch ? t("transfers.batch") : item.name;
  const result =
    status === "success"
      ? t("log.transferSuccess")
      : status === "cancelled"
        ? t("log.transferCancelled")
        : status === "partial_success"
          ? t("log.transferPartialSuccess", { failed: failedItems })
          : t("log.transferFailed");
  const level =
    status === "success"
      ? "success"
      : status === "cancelled"
        ? "info"
        : "error";
  const average =
    durationMs && transferred ? (transferred * 1000) / durationMs : null;
  return (
    <article
      className={`transfer-history-item ${level}`}
      data-slot="transfer-history-item"
      data-state={status}
    >
      <div className="transfer-detail-row">
        <strong className="transfer-history-session" title={item.sessionLabel}>
          {item.sessionLabel}
        </strong>
        <time className="transfer-history-time">
          {formatTime(item.timestamp / 1000, locale)}
        </time>
      </div>
      <div className="transfer-detail-row">
        <span>
          {item.op === "upload" ? t("log.upload") : t("log.download")}
        </span>
        <span className="transfer-history-message" title={name}>
          {name}
        </span>
      </div>
      <div className="transfer-detail-row transfer-metrics">
        <span className="transfer-history-result">{result}</span>
        {completedItems != null &&
          (completedItems > 1 || status === "partial_success") && (
            <span>{t("transfers.completed", { count: completedItems })}</span>
          )}
      </div>
      {(transferred != null || durationMs != null) && (
        <div
          className="transfer-detail-row transfer-metrics"
          data-slot="transfer-history-stats"
        >
          {transferred != null && <span>{formatBytes(transferred)}</span>}
          {durationMs != null && (
            <span>
              {t("transfers.elapsed", {
                time:
                  durationMs < 1000
                    ? t("transfers.lessThanSecond")
                    : formatTransferDuration(Math.floor(durationMs / 1000)),
              })}
            </span>
          )}
          {average != null && (
            <span>
              {t("transfers.average", { rate: formatBytes(average) })}
            </span>
          )}
        </div>
      )}
    </article>
  );
}

/** 等待项复用同一张卡片和取消操作，获得执行许可后再显示速度。 */
function TransferTaskCard({
  task,
  onCancel,
  locale,
  t,
}: {
  task: SftpTransferTaskView;
  onCancel: TransfersWidgetProps["onCancel"];
  locale: Locale;
  t: Translate;
}) {
  const { progress, sessionLabel, startedAt } = task;
  const [isCancelling, setIsCancelling] = useState(false);
  const { percent, remainingSeconds } = resolveTransferProgress(progress);
  const { scanning, bytesPerSecond } = progress;
  const queued = progress.status === "queued";
  const progressText = scanning
    ? t("transfers.scanning")
    : t("log.transferRunning");
  const progressLabel =
    progress.op === "upload" ? t("log.upload") : t("log.download");
  const progressTitle =
    progress.kind === "batch"
      ? scanning || queued
        ? t("transfers.batch")
        : t("log.transferItems", { count: progress.totalItems ?? 0 })
      : progress.displayName || progress.path;
  const currentItemName =
    progress.kind !== "file" ? (progress.currentItemName ?? "") : "";
  const targetName =
    progress.targetName && progress.targetName !== progress.displayName
      ? progress.targetName
      : "";

  /** 发出一次取消请求，并保持等待态直到后端终态事件移除任务。 */
  async function handleCancel() {
    if (isCancelling) return;
    setIsCancelling(true);
    try {
      await onCancel(progress.sessionId, progress.transferId);
    } catch {
      setIsCancelling(false);
    }
  }

  return (
    <article
      className="transfer-task"
      data-slot="transfer-task"
      data-state={progress.status}
      data-session-id={progress.sessionId}
      data-transfer-id={progress.transferId}
    >
      <div className="transfer-task-header">
        <div className="transfer-task-owner">
          <span className={`transfer-op ${progress.op}`} aria-hidden="true">
            {progress.op === "upload" ? <FiUpload /> : <FiDownload />}
          </span>
          <span className="transfer-session" title={sessionLabel}>
            {sessionLabel}
          </span>
          <span className="transfer-started">
            {formatTime(startedAt / 1000, locale)}
          </span>
        </div>
        <Button
          variant="ghost"
          size="sm"
          className="transfer-cancel-button"
          data-slot="transfer-cancel"
          data-state={isCancelling ? "loading" : "idle"}
          disabled={isCancelling}
          aria-busy={isCancelling}
          onClick={() => void handleCancel()}
          aria-label={t("transfers.cancelAria", {
            session: sessionLabel,
            name: progressTitle,
          })}
        >
          {isCancelling && (
            <FiLoader className="transfer-cancel-spinner" aria-hidden="true" />
          )}
          {isCancelling
            ? t("transfers.cancelling")
            : t("actions.cancelTransfer")}
        </Button>
      </div>

      <div className="transfer-task-title-row">
        <span className="transfer-kind">{progressLabel}</span>
        <strong className="transfer-task-title" title={progressTitle}>
          {progressTitle}
        </strong>
      </div>

      {queued ? (
        <div className="transfer-queued" data-slot="transfer-queued">
          {t("transfers.queued")}
        </div>
      ) : (
        <>
          <div className="transfer-progress-row">
            <div
              className={
                percent === null
                  ? "transfer-progress indeterminate"
                  : "transfer-progress"
              }
              data-slot="transfer-progress"
              role="progressbar"
              aria-label={`${sessionLabel} ${progressLabel} ${progressTitle}`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent === null ? undefined : Math.floor(percent)}
              aria-valuetext={percent === null ? progressText : undefined}
            >
              <span
                style={percent === null ? undefined : { width: `${percent}%` }}
              />
            </div>
            {percent !== null && (
              <span aria-hidden="true">{Math.floor(percent)}%</span>
            )}
          </div>

          <div className="transfer-detail-row transfer-metrics" aria-live="off">
            <strong data-slot="transfer-speed" title={t("transfers.speed")}>
              {bytesPerSecond == null
                ? "--"
                : `${formatBytes(bytesPerSecond)}/s`}
            </strong>
            <span data-slot="transfer-bytes">
              {formatBytes(progress.transferred)}
              {!scanning && (
                <>
                  {" "}
                  /{" "}
                  {progress.total != null
                    ? formatBytes(progress.total)
                    : t("log.unknownSize")}
                </>
              )}
            </span>
          </div>
          <div className="transfer-detail-row transfer-metrics" aria-live="off">
            {scanning ? (
              <span data-slot="transfer-scanning">{progressText}</span>
            ) : (
              remainingSeconds !== null && (
                <span data-slot="transfer-eta">
                  {t("transfers.remaining", {
                    time: formatTransferDuration(remainingSeconds),
                  })}
                </span>
              )
            )}
            <span data-slot="transfer-items">
              {scanning
                ? t("transfers.completed", { count: progress.completedItems })
                : t("log.transferItemsProgress", {
                    completed: progress.completedItems,
                    total: progress.totalItems ?? "?",
                  })}
            </span>
          </div>

          {!!currentItemName && (
            <div className="transfer-detail-row">
              <span>{t("log.transferCurrentItem")}</span>
              <span className="transfer-detail-value" title={currentItemName}>
                {currentItemName}
              </span>
            </div>
          )}
          {!!targetName && (
            <div className="transfer-detail-row">
              <span>{t("log.transferTargetName")}</span>
              <span className="transfer-detail-value" title={targetName}>
                {targetName}
              </span>
            </div>
          )}
        </>
      )}
    </article>
  );
}

/** 全局传输进度与历史面板。 */
export default function TransfersWidget({
  tasks,
  history,
  onCancel,
  locale,
  t,
}: TransfersWidgetProps) {
  const { upload, download, queued } = summarizeTransfers(tasks);
  const running = upload.count + download.count;

  return (
    <div className="transfer-widget" data-ui="transfers-widget">
      <section
        className="transfer-section"
        data-slot="active-transfers"
        aria-live="polite"
      >
        <div className="transfer-section-header">
          <span>{t("transfers.active")}</span>
          <strong>
            {!tasks.length
              ? t("log.idle")
              : [
                  running > 0
                    ? t("transfers.runningCount", { count: running })
                    : null,
                  queued > 0
                    ? t("transfers.queuedCount", { count: queued })
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
          </strong>
        </div>
        {tasks.length ? (
          <div className="transfer-task-list">
            {tasks.map((task) => (
              <TransferTaskCard
                key={getSftpTransferKey(
                  task.progress.sessionId,
                  task.progress.transferId,
                )}
                task={task}
                onCancel={onCancel}
                locale={locale}
                t={t}
              />
            ))}
          </div>
        ) : (
          <div className="transfer-empty" data-slot="transfer-empty">
            {t("transfers.empty")}
          </div>
        )}
      </section>

      {!!history.length && (
        <section className="transfer-section" data-slot="transfer-history">
          <div className="transfer-history-header">{t("log.history")}</div>
          <div className="transfer-history-list">
            {history.map((item) => (
              <TransferHistoryRow
                key={item.id}
                item={item}
                locale={locale}
                t={t}
              />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
