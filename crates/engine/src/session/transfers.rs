//! 会话独占的 SFTP 传输队列。等待项只保存请求，获得执行机会后才打开文件和通道。
use std::collections::VecDeque;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use russh::client;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use super::{ClientHandler, resolve_sftp_transfer_response};
use crate::sftp::progress::TransferReporter;
use crate::sftp::{
    SftpTransferIdentity, next_transfer_id, sftp_download, sftp_download_dir, sftp_upload,
    sftp_upload_paths,
};
use crate::{
    EngineError, EngineEvent, EventCallback, SftpProgress, SftpProgressOp, SftpTransferKind,
    SftpTransferStatus,
};

/// 保留原命令的源和目标，排队时不进行本地或远端 I/O。
pub(super) enum Request {
    Upload {
        expected: Option<crate::SftpTargetVersion>,
        local_path: String,
        remote_path: String,
    },
    UploadPaths {
        local_paths: Vec<String>,
        remote_dir: String,
    },
    Download {
        remote_path: String,
        local_path: String,
    },
    DownloadDir {
        remote_path: String,
        local_dir: String,
    },
}

impl Request {
    /// 初始快照只使用已知信息，实际类型和大小由扫描器补全。
    fn queued_progress(&self, session_id: &str) -> SftpProgress {
        use SftpProgressOp::{Download, Upload};
        use SftpTransferKind::{Batch, Directory, File};
        let (op, kind, path, name) = match self {
            Self::Upload {
                local_path,
                remote_path,
                ..
            } => (Upload, File, remote_path, local_path.as_str()),
            Self::UploadPaths {
                local_paths,
                remote_dir,
            } => (
                Upload,
                if local_paths.len() == 1 { File } else { Batch },
                remote_dir,
                local_paths.first().map_or("", String::as_str),
            ),
            Self::Download { remote_path, .. } => {
                (Download, File, remote_path, remote_path.as_str())
            }
            Self::DownloadDir { remote_path, .. } => {
                (Download, Directory, remote_path, remote_path.as_str())
            }
        };
        let display_name = match op {
            Upload => Path::new(name)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(name),
            Download => name
                .trim_end_matches('/')
                .rsplit('/')
                .next()
                .unwrap_or(name),
        };
        SftpProgress {
            session_id: session_id.to_owned(),
            transfer_id: next_transfer_id(),
            op,
            kind,
            path: path.clone(),
            display_name: display_name.to_owned(),
            item_label: String::new(),
            target_name: None,
            current_item_name: None,
            transferred: 0,
            bytes_per_second: None,
            duration_ms: None,
            scanning: matches!(kind, Batch | Directory),
            total: None,
            completed_items: 0,
            total_items: None,
            failed_items: 0,
            status: SftpTransferStatus::Queued,
        }
    }
}

type Response = oneshot::Sender<Result<SftpProgress, EngineError>>;

/// 一个待执行命令及其唯一的完成回执。
struct Job {
    request: Request,
    progress: SftpProgress,
    respond_to: Response,
}

impl Job {
    /// 直接结束等待项，无需等待前一任务完成，也不触碰目标文件。
    fn cancel(mut self, on_event: &EventCallback) {
        self.progress.status = SftpTransferStatus::Cancelled;
        self.progress.scanning = false;
        on_event(EngineEvent::SftpProgress(self.progress.clone()));
        let _ = self.respond_to.send(Ok(self.progress));
    }

    /// 回执留给会话持有，即使传输协程被中止也能结束同一任务。
    fn start<F>(
        mut self,
        host: &str,
        on_event: EventCallback,
        work: impl FnOnce(Request, SftpProgress, Arc<AtomicBool>, EventCallback) -> F,
    ) -> Active
    where
        F: Future<Output = Result<(), EngineError>> + Send + 'static,
    {
        let reporter = Arc::new(TransferReporter::new(on_event));
        let cancel = Arc::new(AtomicBool::new(false));
        self.progress.status = SftpTransferStatus::Running;
        (reporter.callback)(EngineEvent::SftpProgress(self.progress.clone()));
        let id = self.progress.transfer_id.clone();
        let op = self.progress.op;
        let task = work(
            self.request,
            self.progress,
            Arc::clone(&cancel),
            Arc::clone(&reporter.callback),
        );
        let runner = Arc::clone(&reporter);
        Active {
            id,
            op,
            host: host.to_owned(),
            started: Instant::now(),
            cancel,
            reporter,
            respond_to: self.respond_to,
            worker: tokio::spawn(async move { runner.run(task).await }),
        }
    }
}

impl Request {
    /// 同一任务从等待、执行到结束始终复用同一个 ID。
    async fn run(
        self,
        session: Arc<client::Handle<ClientHandler>>,
        progress: SftpProgress,
        cancel: Arc<AtomicBool>,
        on_event: EventCallback,
    ) -> Result<(), EngineError> {
        let identity = SftpTransferIdentity {
            session_id: &progress.session_id,
            transfer_id: &progress.transfer_id,
        };
        let callback = &on_event;
        match self {
            Request::Upload {
                local_path,
                remote_path,
                expected,
            } => {
                sftp_upload(
                    &session,
                    identity,
                    &local_path,
                    &remote_path,
                    expected,
                    &cancel,
                    callback,
                )
                .await
            }
            Request::UploadPaths {
                local_paths,
                remote_dir,
            } => {
                sftp_upload_paths(
                    &session,
                    identity,
                    &local_paths,
                    &remote_dir,
                    &cancel,
                    callback,
                )
                .await
            }
            Request::Download {
                remote_path,
                local_path,
            } => {
                sftp_download(
                    &session,
                    identity,
                    &remote_path,
                    &local_path,
                    &cancel,
                    callback,
                )
                .await
            }
            Request::DownloadDir {
                remote_path,
                local_dir,
            } => {
                sftp_download_dir(
                    &session,
                    identity,
                    &remote_path,
                    &local_dir,
                    &cancel,
                    callback,
                )
                .await
            }
        }
    }
}

/// 运行中的传输和取消信号由会话循环持有，避免队列与取消表失去同步。
struct Active {
    id: String,
    op: SftpProgressOp,
    host: String,
    started: Instant,
    cancel: Arc<AtomicBool>,
    worker: JoinHandle<Result<(), EngineError>>,
    reporter: Arc<TransferReporter>,
    respond_to: Response,
}

impl Active {
    /// 正常退出、协程异常与清理超时都只发出一次终态和命令回执。
    fn finish(self, result: Result<(), EngineError>) {
        let elapsed = self.started.elapsed();
        let progress = self.reporter.finish(elapsed);
        let _ = self.respond_to.send(resolve_sftp_transfer_response(
            self.op, &self.host, elapsed, result, progress,
        ));
    }
}

/// 每个 SSH 会话一次执行一项，互不阻塞目录浏览和其他会话。
pub(super) struct TransferQueue {
    waiting: VecDeque<Job>,
    active: Option<Active>,
    on_event: EventCallback,
}

impl TransferQueue {
    /// 事件由会话统一发布，等待项无需单独启动异步任务。
    pub(super) fn new(on_event: EventCallback) -> Self {
        Self {
            waiting: VecDeque::new(),
            active: None,
            on_event,
        }
    }

    /// 只有实际需要等待时才展示排队卡片。
    pub(super) fn enqueue(&mut self, session_id: &str, request: Request, respond_to: Response) {
        let progress = request.queued_progress(session_id);
        if self.active.is_some() || !self.waiting.is_empty() {
            (self.on_event)(EngineEvent::SftpProgress(progress.clone()));
        }
        self.waiting.push_back(Job {
            request,
            progress,
            respond_to,
        });
    }

    /// 在会话循环下一轮分发队首任务，保证顺序与接收命令一致。
    pub(super) fn start_next(&mut self, session: &Arc<client::Handle<ClientHandler>>, host: &str) {
        if self.active.is_some() {
            return;
        }
        let Some(job) = self.waiting.pop_front() else {
            return;
        };
        self.active = Some(job.start(
            host,
            Arc::clone(&self.on_event),
            |request, progress, cancel, callback| {
                request.run(Arc::clone(session), progress, cancel, callback)
            },
        ));
    }

    /// 在 select 中借用执行句柄，其他分支抢先完成时不会丢失任务。
    pub(super) async fn wait_for_completion(&mut self) {
        let Some(active) = &mut self.active else {
            return std::future::pending().await;
        };
        let result = (&mut active.worker).await.unwrap_or_else(|_| {
            Err(EngineError::new(
                "sftp_transfer_interrupted",
                "SFTP transfer worker stopped unexpectedly",
            ))
        });
        self.active.take().expect("active transfer").finish(result);
    }

    /// 等待项直接摘除，运行项由读写逻辑负责清理临时文件并发送终态。
    pub(super) fn cancel(&mut self, id: &str) -> Result<(), EngineError> {
        if let Some(active) = &self.active
            && active.id == id
        {
            active.cancel.store(true, Ordering::Relaxed);
            return Ok(());
        }
        if let Some(index) = self
            .waiting
            .iter()
            .position(|job| job.progress.transfer_id == id)
            && let Some(job) = self.waiting.remove(index)
        {
            job.cancel(&self.on_event);
            return Ok(());
        }
        Err(EngineError::new(
            "sftp_transfer_not_found",
            "Transfer task not found",
        ))
    }

    /// 立即取消等待项，给运行项留出清理时间。超时后无法确认文件状态，不能报告正常取消。
    pub(super) async fn shutdown(&mut self, grace: Duration) {
        if let Some(active) = &self.active {
            active.cancel.store(true, Ordering::Relaxed);
        }
        for job in self.waiting.drain(..) {
            job.cancel(&self.on_event);
        }
        if self.active.is_some()
            && tokio::time::timeout(grace, self.wait_for_completion())
                .await
                .is_err()
            && let Some(active) = self.active.take()
        {
            active.worker.abort();
            active.finish(Err(EngineError::new(
                "sftp_transfer_shutdown_timeout",
                "Timed out waiting for SFTP transfer cleanup",
            )));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    /// 通过真实的队列回执和事件观察任务结束顺序，读写部分用可控的异步操作代替。
    fn test_queue() -> (TransferQueue, Arc<Mutex<Vec<SftpProgress>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&events);
        let queue = TransferQueue::new(Arc::new(move |event| {
            if let EngineEvent::SftpProgress(progress) = event {
                sink.lock().unwrap().push(progress);
            }
        }));
        (queue, events)
    }

    /// 构造不依赖真实 SSH 连接的队首任务。
    fn test_job() -> (Job, oneshot::Receiver<Result<SftpProgress, EngineError>>) {
        let (respond_to, rx) = oneshot::channel();
        let request = Request::Download {
            remote_path: "/running".into(),
            local_path: "running".into(),
        };
        let progress = request.queued_progress("session");
        (
            Job {
                request,
                progress,
                respond_to,
            },
            rx,
        )
    }

    /// 排队取消立即返回，其他任务保持原顺序，断开后所有等待者都有终态。
    #[tokio::test]
    async fn cancel_waiting_job_without_starting_it() {
        let (mut queue, events) = test_queue();
        let (job, mut running) = test_job();
        queue.active = Some(job.start(
            "host",
            queue.on_event.clone(),
            |_, mut progress, cancel, callback| async move {
                while !cancel.load(Ordering::Relaxed) {
                    tokio::task::yield_now().await;
                }
                progress.status = SftpTransferStatus::Cancelled;
                callback(EngineEvent::SftpProgress(progress));
                Ok(())
            },
        ));
        let mut replies = Vec::new();
        for name in ["first", "second", "third"] {
            let (tx, rx) = oneshot::channel();
            queue.enqueue(
                "session",
                Request::Download {
                    remote_path: format!("/{name}"),
                    local_path: name.into(),
                },
                tx,
            );
            replies.push(rx);
        }
        let id = events.lock().unwrap()[2].transfer_id.clone();
        queue.cancel(&id).unwrap();
        assert!(queue.cancel(&id).is_err());
        let cancelled = replies.remove(1).try_recv().unwrap().unwrap();
        assert_eq!(cancelled.transfer_id, id);
        assert!(cancelled.duration_ms.is_none());
        assert!(
            !queue
                .active
                .as_ref()
                .unwrap()
                .cancel
                .load(Ordering::Relaxed)
        );
        assert_eq!(
            queue
                .waiting
                .iter()
                .map(|job| job.progress.display_name.as_str())
                .collect::<Vec<_>>(),
            ["first", "third"]
        );
        let id = queue.active.as_ref().unwrap().id.clone();
        queue.cancel(&id).unwrap();
        queue.wait_for_completion().await;
        assert!(queue.active.is_none());
        assert!(matches!(
            running.try_recv().unwrap().unwrap().status,
            SftpTransferStatus::Cancelled
        ));
        queue.shutdown(Duration::ZERO).await;
        assert!(queue.waiting.is_empty());
        for mut rx in replies {
            assert!(matches!(
                rx.try_recv().unwrap().unwrap().status,
                SftpTransferStatus::Cancelled
            ));
        }
        let events = events.lock().unwrap();
        assert_eq!(events.len(), 8);
        assert_eq!(events[5].transfer_id, id);
        assert!(
            events[1..4]
                .iter()
                .all(|p| matches!(p.status, SftpTransferStatus::Queued))
        );
        assert!(
            events[4..]
                .iter()
                .all(|p| matches!(p.status, SftpTransferStatus::Cancelled))
        );
    }

    /// 会话必须等到活动任务清理完毕，等待项则应在清理开始时直接返回。
    #[tokio::test]
    async fn shutdown_waits_for_active_cleanup_before_disconnect() {
        let (mut queue, events) = test_queue();
        let (job, mut reply) = test_job();
        let (ready, started) = oneshot::channel();
        let (cleanup, cleaned) = oneshot::channel();
        queue.active = Some(job.start(
            "host",
            queue.on_event.clone(),
            |_, mut progress, cancel, callback| async move {
                ready.send(()).unwrap();
                cleaned.await.unwrap();
                assert!(cancel.load(Ordering::Relaxed));
                progress.status = SftpTransferStatus::Cancelled;
                callback(EngineEvent::SftpProgress(progress));
                Ok(())
            },
        ));
        started.await.unwrap();
        let (next, mut waiting) = test_job();
        queue.enqueue("session", next.request, next.respond_to);
        {
            let shutdown = queue.shutdown(Duration::from_secs(1));
            tokio::pin!(shutdown);
            assert!(futures_util::poll!(&mut shutdown).is_pending());
            assert!(matches!(
                waiting.try_recv().unwrap().unwrap().status,
                SftpTransferStatus::Cancelled
            ));
            assert!(matches!(
                reply.try_recv(),
                Err(oneshot::error::TryRecvError::Empty)
            ));
            cleanup.send(()).unwrap();
            shutdown.await;
        }
        assert!(queue.active.is_none() && queue.waiting.is_empty());
        assert!(matches!(
            reply.try_recv().unwrap().unwrap().status,
            SftpTransferStatus::Cancelled
        ));
        let events = events.lock().unwrap();
        assert_eq!(events.len(), 4);
        assert_eq!(events[3].transfer_id, events[0].transfer_id);
        assert_eq!(events[2].transfer_id, events[1].transfer_id);
    }

    /// 清理超时后及时回复失败，保留尚未定时推送的进度，后续回调不能复活任务。
    #[tokio::test]
    async fn shutdown_bounds_stalled_cleanup() {
        let (mut queue, events) = test_queue();
        let (job, mut reply) = test_job();
        let mut late = job.progress.clone();
        late.status = SftpTransferStatus::Running;
        let (ready, started) = oneshot::channel();
        queue.active = Some(job.start(
            "host",
            queue.on_event.clone(),
            |_, mut progress, _, callback| async move {
                progress.transferred = 123;
                callback(EngineEvent::SftpProgress(progress));
                ready
                    .send(callback)
                    .unwrap_or_else(|_| panic!("missing listener"));
                std::future::pending().await
            },
        ));
        let callback = started.await.unwrap();
        tokio::time::timeout(Duration::from_secs(1), queue.shutdown(Duration::ZERO))
            .await
            .unwrap();
        assert_eq!(
            reply.try_recv().unwrap().unwrap_err().code,
            "sftp_transfer_shutdown_timeout"
        );
        assert!(queue.active.is_none());
        callback(EngineEvent::SftpProgress(late));
        queue.shutdown(Duration::ZERO).await;
        let events = events.lock().unwrap();
        assert_eq!(events.len(), 2);
        assert!(matches!(events[1].status, SftpTransferStatus::Failed));
        assert_eq!(events[1].transferred, 123);
        assert_eq!(events[1].bytes_per_second, None);
    }

    /// 断开时已完成的任务必须保留真实结果，避免被取消信号覆盖。
    #[tokio::test]
    async fn shutdown_preserves_completed_transfer() {
        let (mut queue, events) = test_queue();
        let (job, mut reply) = test_job();
        let (done, finished) = oneshot::channel();
        queue.active = Some(job.start(
            "host",
            queue.on_event.clone(),
            |_, mut progress, _, callback| async move {
                progress.status = SftpTransferStatus::Success;
                callback(EngineEvent::SftpProgress(progress));
                done.send(()).unwrap();
                Ok(())
            },
        ));
        finished.await.unwrap();
        queue.shutdown(Duration::from_secs(1)).await;
        assert!(matches!(
            reply.try_recv().unwrap().unwrap().status,
            SftpTransferStatus::Success
        ));
        assert_eq!(events.lock().unwrap().len(), 2);
    }
}
