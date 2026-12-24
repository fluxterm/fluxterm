//! 在每个 SFTP 任务内合并高频进度，按单调时钟采样，并统一发布终态。
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::{EngineError, EngineEvent, EventCallback, SftpProgress, SftpTransferStatus};

const REPORT_INTERVAL: Duration = Duration::from_millis(200);
const RATE_WINDOW: Duration = Duration::from_secs(2);

/// 仅保存最新的分块进度和短时间内的累计字节采样，内存占用与文件大小无关。
#[derive(Default)]
struct ProgressWindow {
    latest: Option<SftpProgress>,
    closed: bool,
    samples: VecDeque<(Instant, u64)>,
    last_byte_at: Option<Instant>,
    dirty: bool,
}

impl ProgressWindow {
    /// 第一条进度立即发出，后续分块只替换快照。终态由任务退出时统一发布。
    fn record(&mut self, mut progress: SftpProgress, now: Instant) -> Option<SftpProgress> {
        if self.closed {
            return None;
        }
        let initial =
            self.latest.is_none() && matches!(progress.status, SftpTransferStatus::Running);
        if let Some(previous) = &self.latest {
            if !matches!(previous.status, SftpTransferStatus::Running) {
                return None;
            }
            progress.bytes_per_second = previous.bytes_per_second;
            if progress.transferred > previous.transferred {
                self.last_byte_at = Some(now);
            }
        }
        self.dirty = !initial;
        if initial {
            self.samples.push_back((now, progress.transferred));
        }
        self.latest = Some(progress);
        if initial { self.latest.clone() } else { None }
    }

    /// 无新分块时也推进时间窗口，让停滞的任务归零，避免重复广播相同的空闲状态。
    fn sample(&mut self, now: Instant) -> Option<SftpProgress> {
        let progress = self.latest.as_mut()?;
        let &(last, _) = self.samples.back()?;
        if !matches!(progress.status, SftpTransferStatus::Running)
            || now.duration_since(last) < REPORT_INTERVAL
        {
            return None;
        }
        self.samples.push_back((now, progress.transferred));
        while self
            .samples
            .get(1)
            .is_some_and(|(time, _)| now.duration_since(*time) >= RATE_WINDOW)
        {
            self.samples.pop_front();
        }
        let &(start, bytes) = self.samples.front()?;
        let elapsed = now.duration_since(start);
        let delta = progress.transferred.saturating_sub(bytes);
        let rate = match self.last_byte_at {
            Some(time) if now.duration_since(time) >= RATE_WINDOW => Some(0),
            None if elapsed < RATE_WINDOW => None,
            _ => Some((delta as f64 / elapsed.as_secs_f64()).round() as u64),
        };
        if !self.dirty && progress.bytes_per_second == rate {
            return None;
        }
        self.dirty = false;
        progress.bytes_per_second = rate;
        Some(progress.clone())
    }

    /// 已进入运行态的任务若因读写错误提前返回，也要用最后一次精确计数结束任务。
    fn finish(&mut self) -> Option<SftpProgress> {
        self.closed = true;
        let mut progress = self.latest.take()?;
        if matches!(progress.status, SftpTransferStatus::Running) {
            progress.status = SftpTransferStatus::Failed;
            progress.failed_items = progress.failed_items.max(1);
        }
        progress.scanning = false;
        progress.bytes_per_second = None;
        Some(progress)
    }
}

/// 单次传输的事件入口与面向应用的发布通道。
pub(crate) struct TransferReporter {
    window: Arc<Mutex<ProgressWindow>>,
    on_event: EventCallback,
    pub(crate) callback: EventCallback,
}

impl TransferReporter {
    /// 在取得会话传输许可后创建，避免将排队时间计入速度。
    pub(crate) fn new(on_event: EventCallback) -> Self {
        let window = Arc::new(Mutex::new(ProgressWindow::default()));
        let sink = Arc::clone(&window);
        let forward = Arc::clone(&on_event);
        let callback: EventCallback = Arc::new(move |event| {
            let EngineEvent::SftpProgress(progress) = event else {
                forward(event);
                return;
            };
            let first = sink
                .lock()
                .expect("progress window")
                .record(progress, Instant::now());
            if let Some(first) = first {
                forward(EngineEvent::SftpProgress(first));
            }
        });
        Self {
            window,
            on_event,
            callback,
        }
    }

    /// 计时器随传输执行，任务结束或被强制中止后由会话统一发布终态。
    pub(crate) async fn run(
        &self,
        work: impl Future<Output = Result<(), EngineError>>,
    ) -> Result<(), EngineError> {
        let Self {
            window, on_event, ..
        } = self;
        tokio::pin!(work);
        loop {
            tokio::select! {
                result = &mut work => return result,
                _ = tokio::time::sleep(REPORT_INTERVAL) => {
                    // 超时中止由会话发出终态，采样和发布需保持顺序，防止旧进度晚于终态到达。
                    let mut guard = window.lock().expect("progress window");
                    if let Some(sample) = guard.sample(Instant::now()) {
                        on_event(EngineEvent::SftpProgress(sample));
                    }
                }
            }
        }
    }

    /// 只消费一次最后的字节计数。中止时尚未收到终态，按未完成处理。
    pub(crate) fn finish(&self, elapsed: Duration) -> Option<SftpProgress> {
        let mut terminal = self.window.lock().expect("progress window").finish();
        if let Some(progress) = &mut terminal {
            progress.duration_ms = Some(elapsed.as_millis() as u64);
            (self.on_event)(EngineEvent::SftpProgress(progress.clone()));
        }
        terminal
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{SftpProgressOp, SftpTransferKind};

    /// 创建同一批量任务在不同时间点的累计进度。
    fn progress(transferred: u64, status: SftpTransferStatus) -> SftpProgress {
        SftpProgress {
            session_id: "session".into(),
            transfer_id: "transfer".into(),
            op: SftpProgressOp::Upload,
            kind: SftpTransferKind::Batch,
            path: "/test".into(),
            display_name: "test".into(),
            item_label: "items".into(),
            target_name: None,
            current_item_name: None,
            transferred,
            bytes_per_second: None,
            duration_ms: None,
            scanning: true,
            total: Some(1000),
            completed_items: 0,
            total_items: Some(3),
            status,
            failed_items: 0,
        }
    }

    /// 分块回调频率不影响推送次数，扫描完成和停滞归零无需等下一个分块。
    #[test]
    fn samples_aggregated_bytes_and_expires_idle_rate() {
        let mut window = ProgressWindow::default();
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let running = |bytes| progress(bytes, SftpTransferStatus::Running);
        assert_eq!(
            window.record(running(0), start).unwrap().bytes_per_second,
            None
        );
        for bytes in 1..=100 {
            assert!(window.record(running(bytes), at(bytes)).is_none());
        }
        assert!(window.sample(at(199)).is_none());
        let first = window.sample(at(200)).unwrap();
        assert_eq!(first.bytes_per_second, Some(500));
        assert!(first.scanning);
        let mut scanned = running(100);
        scanned.scanning = false;
        window.record(scanned, at(300));
        let second = window.sample(at(400)).unwrap();
        assert_eq!(second.bytes_per_second, Some(250));
        assert!(!second.scanning);
        assert_eq!(window.sample(at(2100)).unwrap().bytes_per_second, Some(0));
        assert!(window.sample(at(2300)).is_none());
        window.record(running(310), at(2400));
        assert_eq!(window.sample(at(2500)).unwrap().bytes_per_second, Some(100));
    }

    /// 远端创建、写入或关闭直接失败时仍发布一次终态，并保留未推送的最后字节数。
    #[tokio::test]
    async fn early_upload_error_finishes_the_visible_task() {
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&events);
        let reporter = TransferReporter::new(Arc::new(move |event| {
            if let EngineEvent::SftpProgress(value) = event {
                captured.lock().unwrap().push(value);
            }
        }));
        let result = reporter
            .run(async {
                for bytes in [0, 30, 50] {
                    (reporter.callback)(EngineEvent::SftpProgress(progress(
                        bytes,
                        SftpTransferStatus::Running,
                    )));
                }
                Err(EngineError::new(
                    crate::sftp::SFTP_UPLOAD_FAILED_CODE,
                    "Upload failed",
                ))
            })
            .await;
        assert_eq!(result.unwrap_err().code, "sftp_upload_failed");
        assert_eq!(reporter.finish(REPORT_INTERVAL).unwrap().transferred, 50);
        let events = events.lock().unwrap();
        assert_eq!(events.len(), 2);
        assert!(matches!(events[0].status, SftpTransferStatus::Running));
        assert!(matches!(events[1].status, SftpTransferStatus::Failed));
        assert_eq!(events[1].failed_items, 1);
        assert_eq!(events[1].transferred, 50);
        assert!(!events[1].scanning);
    }

    /// 取消不被失败兜底覆盖，晚到的普通进度不能复活任务。
    #[test]
    fn cancellation_is_terminal() {
        let mut window = ProgressWindow::default();
        let start = Instant::now();
        window.record(progress(0, SftpTransferStatus::Running), start);
        window.record(progress(20, SftpTransferStatus::Cancelled), start);
        window.record(progress(30, SftpTransferStatus::Running), start);
        assert!(window.sample(start + REPORT_INTERVAL).is_none());
        let end = window.finish().unwrap();
        assert!(matches!(end.status, SftpTransferStatus::Cancelled));
        assert_eq!(end.transferred, 20);
        assert!(window.finish().is_none());
    }
}
