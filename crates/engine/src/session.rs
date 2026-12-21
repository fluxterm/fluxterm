//! 会话执行与命令分发。
//!
//! 除了终端读写，本模块还负责把 SFTP 传输命令调度到独立异步任务。
//! 这样长时间运行的上传/下载不会阻塞会话主循环，取消命令也能被及时接收。
//!
//! 对 SSH 会话而言，本模块负责主连接链路本身：
//!
//! - 建立 SSH 握手与认证
//! - 分配 PTY 并驱动终端输入输出
//! - 维护会话状态流转
//! - 调度 SFTP、端口转发等附属能力
//!
//! 资源监控不复用本模块内的主终端会话，而是通过独立 SSH 连接执行远端采样。
//! 这样可以隔离 PTY/终端交互与监控采样，避免监控链路承载用户态终端语义。
const SSH_TUNNEL_OPEN_FAILED_CODE: &str = "ssh_tunnel_open_failed";
const SSH_TUNNEL_SOCKS_HANDSHAKE_FAILED_CODE: &str = "ssh_tunnel_socks_handshake_failed";

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex as StdMutex, MutexGuard};
use std::time::{Duration, Instant};

use fluxterm_logging::{duration, endpoint, log_line};
use russh::client;
use russh::keys::{PublicKeyBase64, PublicKeyOrCertificate};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, RwLock, mpsc};
use tokio::task::{JoinHandle, JoinSet};
use tokio::time::{MissedTickBehavior, interval, timeout};
use uuid::Uuid;

use crate::auth::{AuthPurpose, authenticate};
use crate::error::EngineError;
use crate::sftp::{
    SftpConnectionIdentity, next_transfer_id, sftp_download, sftp_download_dir, sftp_home,
    sftp_list, sftp_mkdir, sftp_remove, sftp_rename, sftp_resolve_path, sftp_stat, sftp_upload,
    sftp_upload_paths,
};
use crate::ssh_transport::{JumpHostSpec, connect_ssh_client};
use crate::terminal_output::{OutputAck, OutputWindow};
use crate::types::{
    EngineEvent, EventCallback, HostProfile, SessionState, SftpEntry, SftpProgress, SftpProgressOp,
    SftpTransferStatus, SshTunnelKind, SshTunnelRuntime, SshTunnelSpec, SshTunnelStatus,
    TerminalSize,
};
use crate::util::decode_terminal_output;

const TERMINAL_OUTPUT_BATCH_BYTES: usize = 64 * 1024;
const TERMINAL_OUTPUT_FLUSH_INTERVAL: Duration = Duration::from_millis(16);
const SSH_SHUTDOWN_OPERATION_TIMEOUT: Duration = Duration::from_secs(2);

/// 会话发送通道句柄。
#[derive(Clone)]
pub struct SessionHandle {
    pub tx: mpsc::UnboundedSender<SessionCommand>,
    pub(crate) input_tx: mpsc::UnboundedSender<TerminalInput>,
    pub(crate) output_ack: OutputAck,
}

/// 为单个传输任务捕获准确的终态进度，同时继续向应用转发原始事件。
fn capture_terminal_sftp_progress(
    on_event: &EventCallback,
) -> (EventCallback, Arc<StdMutex<Option<SftpProgress>>>) {
    let terminal_progress = Arc::new(StdMutex::new(None));
    let terminal_sink = Arc::clone(&terminal_progress);
    let forward_event = Arc::clone(on_event);
    let task_callback: EventCallback = Arc::new(move |event| {
        if let EngineEvent::SftpProgress(progress) = &event
            && !matches!(progress.status, SftpTransferStatus::Running)
        {
            *terminal_sink
                .lock()
                .expect("sftp terminal progress mutex poisoned") = Some(progress.clone());
        }
        forward_event(event);
    });
    (task_callback, terminal_progress)
}

/// 将传输执行结果与其终态进度合并为命令响应。
fn resolve_sftp_transfer_response(
    direction: SftpProgressOp,
    target_host: &str,
    elapsed: Duration,
    result: Result<(), EngineError>,
    terminal_progress: &Arc<StdMutex<Option<SftpProgress>>>,
) -> Result<SftpProgress, EngineError> {
    let (operation, preposition) = match direction {
        SftpProgressOp::Upload => ("Upload", "to"),
        SftpProgressOp::Download => ("Download", "from"),
    };
    let host = fluxterm_logging::host(target_host);
    let progress = terminal_progress
        .lock()
        .expect("sftp terminal progress mutex poisoned")
        .take();
    let failed_stats = progress.as_ref().map(|p| (p.transferred, p.failed_items));
    let response = result.and_then(|()| {
        progress.ok_or_else(|| {
            EngineError::new(
                "sftp_terminal_progress_missing",
                "Transfer completed without terminal progress",
            )
        })
    });
    match (&response, failed_stats) {
        (Err(error), Some((bytes, failed))) => log_line!(
            Warn,
            "sftp",
            "{operation} {preposition} {host} failed{} (transferred={}, failed={}, duration={})",
            error.log_cause(),
            fluxterm_logging::size(bytes),
            failed,
            duration(elapsed)
        ),
        (Err(error), None) => log_line!(
            Warn,
            "sftp",
            "{operation} {preposition} {host} failed{} (duration={})",
            error.log_cause(),
            duration(elapsed)
        ),
        (Ok(task), _) => match task.status {
            SftpTransferStatus::PartialSuccess => log_line!(
                Warn,
                "sftp",
                "{operation} {preposition} {host} partially completed (completed={}, failed={}, duration={})",
                task.completed_items,
                task.failed_items,
                duration(elapsed)
            ),
            SftpTransferStatus::Cancelled => log_line!(
                Info,
                "sftp",
                "{operation} {preposition} {host} cancelled (transferred={}, duration={})",
                fluxterm_logging::size(task.transferred),
                duration(elapsed)
            ),
            SftpTransferStatus::Success => log_line!(
                Info,
                "sftp",
                "{operation} completed {preposition} {host} (size={}, duration={})",
                fluxterm_logging::size(task.transferred),
                duration(elapsed)
            ),
            SftpTransferStatus::Failed | SftpTransferStatus::Running => log_line!(
                Warn,
                "sftp",
                "{operation} {preposition} {host} failed (completed={}, failed={}, duration={})",
                task.completed_items,
                task.failed_items,
                duration(elapsed)
            ),
        },
    }
    response
}

/// 将 SSH 通道累计的字节解码并发送为单个终端输出批次。
fn emit_terminal_output_batch(
    window: &mut OutputWindow,
    on_event: &EventCallback,
    session_id: &str,
    buffer: &mut Vec<u8>,
    end_of_stream: bool,
) {
    let data = decode_terminal_output(buffer, end_of_stream);
    if data.is_empty() {
        return;
    }
    on_event(EngineEvent::TerminalOutput {
        session_id: session_id.to_string(),
        ack_offset: window.record(data.len()),
        data,
    });
}

/// 正式 SSH 握手阶段要求匹配的 Host Key。
#[derive(Debug, Clone)]
pub struct ExpectedHostKey {
    pub public_key_base64: String,
    pub fingerprint_sha256: String,
}

/// 同一 PTY 的键盘输入和尺寸更新保持顺序，独立于输出暂停和连接关闭。
pub(crate) enum TerminalInput {
    Write(Vec<u8>),
    Resize { cols: u16, rows: u16 },
}

/// 会话内部命令。
pub enum SessionCommand {
    SftpList {
        path: String,
        respond_to: tokio::sync::oneshot::Sender<Result<Vec<SftpEntry>, EngineError>>,
    },
    SftpStat {
        path: String,
        respond_to: tokio::sync::oneshot::Sender<Result<SftpEntry, EngineError>>,
    },
    SftpHome {
        respond_to: tokio::sync::oneshot::Sender<Result<String, EngineError>>,
    },
    SftpResolvePath {
        path: String,
        respond_to: tokio::sync::oneshot::Sender<Result<String, EngineError>>,
    },
    SftpUpload {
        local_path: String,
        remote_path: String,
        respond_to: tokio::sync::oneshot::Sender<Result<SftpProgress, EngineError>>,
    },
    SftpUploadPaths {
        local_paths: Vec<String>,
        remote_dir: String,
        respond_to: tokio::sync::oneshot::Sender<Result<SftpProgress, EngineError>>,
    },
    SftpDownload {
        remote_path: String,
        local_path: String,
        respond_to: tokio::sync::oneshot::Sender<Result<SftpProgress, EngineError>>,
    },
    SftpDownloadDir {
        remote_path: String,
        local_dir: String,
        respond_to: tokio::sync::oneshot::Sender<Result<SftpProgress, EngineError>>,
    },
    /// 标记指定 transfer_id 的传输任务为取消状态。
    SftpCancelTransfer {
        transfer_id: String,
        respond_to: tokio::sync::oneshot::Sender<Result<(), EngineError>>,
    },
    SftpRename {
        from: String,
        to: String,
        respond_to: tokio::sync::oneshot::Sender<Result<(), EngineError>>,
    },
    SftpRemove {
        path: String,
        respond_to: tokio::sync::oneshot::Sender<Result<(), EngineError>>,
    },
    SftpMkdir {
        path: String,
        respond_to: tokio::sync::oneshot::Sender<Result<(), EngineError>>,
    },
    TunnelOpen {
        spec: SshTunnelSpec,
        respond_to: tokio::sync::oneshot::Sender<Result<SshTunnelRuntime, EngineError>>,
    },
    TunnelClose {
        tunnel_id: String,
        respond_to: tokio::sync::oneshot::Sender<Result<(), EngineError>>,
    },
    TunnelList {
        respond_to: tokio::sync::oneshot::Sender<Result<Vec<SshTunnelRuntime>, EngineError>>,
    },
    TunnelCloseAll {
        respond_to: tokio::sync::oneshot::Sender<Result<(), EngineError>>,
    },
    Disconnect,
}

#[derive(Debug, Clone)]
struct HostKeyCheckState {
    error: Arc<StdMutex<Option<EngineError>>>,
}

impl HostKeyCheckState {
    fn lock_error(&self) -> Result<MutexGuard<'_, Option<EngineError>>, anyhow::Error> {
        self.error
            .lock()
            .map_err(|_| anyhow::anyhow!("host key check state lock poisoned"))
    }
}

#[derive(Debug, Clone)]
struct RemoteRoute {
    tunnel_id: String,
    target_host: String,
    target_port: u16,
}

struct TunnelHandle {
    runtime: Arc<Mutex<SshTunnelRuntime>>,
    stop: tokio::sync::watch::Sender<bool>,
    task: JoinHandle<()>,
}

type RemoteConnectionTasks = Arc<Mutex<HashMap<String, Vec<JoinHandle<()>>>>>;

impl TunnelHandle {
    fn snapshot(&self) -> Arc<Mutex<SshTunnelRuntime>> {
        Arc::clone(&self.runtime)
    }
}

/// SSH 客户端回调处理器。
pub struct ClientHandler {
    expected_host_key: Option<ExpectedHostKey>,
    host_key_state: HostKeyCheckState,
    remote_routes: Arc<RwLock<HashMap<u16, RemoteRoute>>>,
    remote_connection_tasks: RemoteConnectionTasks,
    session_id: String,
    on_event: Option<EventCallback>,
}

impl ClientHandler {
    /// 创建默认不校验 Host Key 的处理器。
    pub fn unchecked() -> Self {
        Self {
            expected_host_key: None,
            host_key_state: HostKeyCheckState {
                error: Arc::new(StdMutex::new(None)),
            },
            remote_routes: Arc::new(RwLock::new(HashMap::new())),
            remote_connection_tasks: Arc::new(Mutex::new(HashMap::new())),
            session_id: String::new(),
            on_event: None,
        }
    }

    /// 创建带有预期 Host Key 的处理器。
    pub fn with_expected(expected_host_key: ExpectedHostKey) -> Self {
        Self {
            expected_host_key: Some(expected_host_key),
            host_key_state: HostKeyCheckState {
                error: Arc::new(StdMutex::new(None)),
            },
            remote_routes: Arc::new(RwLock::new(HashMap::new())),
            remote_connection_tasks: Arc::new(Mutex::new(HashMap::new())),
            session_id: String::new(),
            on_event: None,
        }
    }
}

impl client::Handler for ClientHandler {
    type Error = anyhow::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let Some(expected) = &self.expected_host_key else {
            return Ok(true);
        };
        // 正式握手期间校验当前服务端公钥与预期公钥一致。
        let actual = server_public_key.public_key().public_key_base64();
        if actual == expected.public_key_base64 {
            return Ok(true);
        }
        *self.host_key_state.lock_error()? = Some(EngineError::new(
            "ssh_host_key_untrusted",
            format!(
                "SSH host key verification failed: server fingerprint does not match expected value (expected {})",
                expected.fingerprint_sha256
            ),
        ));
        Ok(false)
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<russh::client::Msg>,
        _connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        let Some(route) = self
            .remote_routes
            .read()
            .await
            .get(&(connected_port as u16))
            .cloned()
        else {
            return Ok(());
        };
        reply.accept().await;

        let on_event = self.on_event.clone();
        let session_id = self.session_id.clone();
        let tunnel_id = route.tunnel_id.clone();
        let task = tokio::spawn(async move {
            let Ok(local_stream) =
                TcpStream::connect(format!("{}:{}", route.target_host, route.target_port)).await
            else {
                let mut stream = channel.into_stream();
                let _ = stream.shutdown().await;
                if let Some(on_event) = on_event {
                    on_event(EngineEvent::SshTunnelUpdate(SshTunnelRuntime {
                        tunnel_id: route.tunnel_id,
                        session_id,
                        kind: SshTunnelKind::Remote,
                        name: None,
                        bind_host: String::new(),
                        bind_port: connected_port as u16,
                        target_host: None,
                        target_port: None,
                        status: SshTunnelStatus::Failed,
                        bytes_in: 0,
                        bytes_out: 0,
                        active_connections: 0,
                        last_error: Some(EngineError::new(
                            "ssh_tunnel_forward_failed",
                            "Remote forwarding failed to connect to local target",
                        )),
                    }));
                }
                return;
            };

            let mut ssh_stream = channel.into_stream();
            let mut tcp_stream = local_stream;
            let _ = tokio::io::copy_bidirectional(&mut ssh_stream, &mut tcp_stream).await;
            let _ = ssh_stream.shutdown().await;
            let _ = tcp_stream.shutdown().await;
        });
        let mut remote_connection_tasks = self.remote_connection_tasks.lock().await;
        if let Some(tasks) = remote_connection_tasks.get_mut(&tunnel_id) {
            tasks.retain(|task| !task.is_finished());
            tasks.push(task);
        } else {
            // 路由关闭可能与服务端已发出的 forwarded-tcpip 并发；关闭后到达的任务不得逃逸。
            drop(remote_connection_tasks);
            task.abort();
            let _ = task.await;
        }
        Ok(())
    }
}

fn build_tunnel_runtime(
    session_id: &str,
    tunnel_id: &str,
    spec: &SshTunnelSpec,
    status: SshTunnelStatus,
) -> SshTunnelRuntime {
    SshTunnelRuntime {
        tunnel_id: tunnel_id.to_string(),
        session_id: session_id.to_string(),
        kind: spec.kind,
        name: spec.name.clone(),
        bind_host: spec.bind_host.clone(),
        bind_port: spec.bind_port,
        target_host: spec.target_host.clone(),
        target_port: spec.target_port,
        status,
        bytes_in: 0,
        bytes_out: 0,
        active_connections: 0,
        last_error: None,
    }
}

fn emit_tunnel_update(on_event: &EventCallback, runtime: &SshTunnelRuntime) {
    on_event(EngineEvent::SshTunnelUpdate(runtime.clone()));
}

async fn open_local_or_dynamic_tunnel(
    session_id: String,
    session: Arc<Mutex<client::Handle<ClientHandler>>>,
    spec: SshTunnelSpec,
    on_event: EventCallback,
) -> Result<TunnelHandle, EngineError> {
    let tunnel_id = Uuid::new_v4().to_string();
    log_line!(
        Debug,
        "tunnel",
        "Opening {:?} tunnel on {}",
        spec.kind,
        endpoint(&spec.bind_host, spec.bind_port)
    );
    let runtime = Arc::new(Mutex::new(build_tunnel_runtime(
        &session_id,
        &tunnel_id,
        &spec,
        SshTunnelStatus::Starting,
    )));

    let listener = TcpListener::bind(format!("{}:{}", spec.bind_host, spec.bind_port))
        .await
        .map_err(|err| {
            log_line!(
                Warn,
                "tunnel",
                "Failed to open tunnel on {}{}",
                endpoint(&spec.bind_host, spec.bind_port),
                fluxterm_logging::cause(&err.to_string())
            );
            EngineError::with_detail(
                "ssh_tunnel_bind_failed",
                "Tunnel port listen failed",
                err.to_string(),
            )
        })?;
    {
        let mut guard = runtime.lock().await;
        guard.bind_port = listener
            .local_addr()
            .map(|addr| addr.port())
            .unwrap_or(spec.bind_port);
        guard.status = SshTunnelStatus::Running;
        log_line!(
            Info,
            "tunnel",
            "{:?} tunnel listening on {}",
            guard.kind,
            endpoint(&guard.bind_host, guard.bind_port)
        );
        emit_tunnel_update(&on_event, &guard.clone());
    }

    let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
    let runtime_clone = Arc::clone(&runtime);
    let task = tokio::spawn(async move {
        let mut connection_tasks = JoinSet::new();
        loop {
            tokio::select! {
                changed = stop_rx.changed() => {
                    if changed.is_err() || *stop_rx.borrow() {
                        break;
                    }
                }
                accepted = listener.accept() => {
                    let Ok((tcp_stream, peer_addr)) = accepted else {
                        break;
                    };
                    let remote_host = match spec.kind {
                        SshTunnelKind::Dynamic => String::new(),
                        _ => spec.target_host.clone().unwrap_or_default(),
                    };
                    let remote_port = match spec.kind {
                        SshTunnelKind::Dynamic => 0,
                        _ => spec.target_port.unwrap_or_default(),
                    };
                    let runtime_for_conn = Arc::clone(&runtime_clone);
                    let on_event_for_conn = Arc::clone(&on_event);
                    let session_for_conn = Arc::clone(&session);
                    connection_tasks.spawn(async move {
                        let (target_host, target_port, upstream) = match spec.kind {
                            SshTunnelKind::Dynamic => {
                                match socks5_connect_handshake(tcp_stream).await {
                                    Ok((host, port, stream)) => (host, port, stream),
                                    Err(_) => return,
                                }
                            }
                            _ => (remote_host, remote_port, tcp_stream),
                        };
                        {
                            let mut g = runtime_for_conn.lock().await;
                            g.active_connections = g.active_connections.saturating_add(1);
                            emit_tunnel_update(&on_event_for_conn, &g.clone());
                        }
                        let channel = session_for_conn
                            .lock()
                            .await
                            .channel_open_direct_tcpip(
                                target_host.clone(),
                                target_port as u32,
                                peer_addr.ip().to_string(),
                                peer_addr.port() as u32,
                            )
                            .await;
                        let Ok(channel) = channel else {
                            let mut g = runtime_for_conn.lock().await;
                            g.active_connections = g.active_connections.saturating_sub(1);
                            g.last_error = Some(EngineError::new(SSH_TUNNEL_OPEN_FAILED_CODE, "Failed to create SSH forwarding channel"));
                            emit_tunnel_update(&on_event_for_conn, &g.clone());
                            return;
                        };

                        let mut ssh_stream = channel.into_stream();
                        let mut local_stream = upstream;
                        let copied = tokio::io::copy_bidirectional(&mut local_stream, &mut ssh_stream).await;
                        if let Ok((up, down)) = copied {
                            let mut g = runtime_for_conn.lock().await;
                            g.bytes_out = g.bytes_out.saturating_add(up);
                            g.bytes_in = g.bytes_in.saturating_add(down);
                        }
                        let _ = ssh_stream.shutdown().await;
                        let _ = local_stream.shutdown().await;
                        let mut g = runtime_for_conn.lock().await;
                        g.active_connections = g.active_connections.saturating_sub(1);
                        emit_tunnel_update(&on_event_for_conn, &g.clone());
                    });
                }
                _ = connection_tasks.join_next(), if !connection_tasks.is_empty() => {}
            }
        }
        connection_tasks.abort_all();
        while connection_tasks.join_next().await.is_some() {}
        let mut g = runtime_clone.lock().await;
        g.status = SshTunnelStatus::Stopped;
        g.active_connections = 0;
        log_line!(
            Info,
            "tunnel",
            "Tunnel closed on {}",
            endpoint(&g.bind_host, g.bind_port)
        );
        emit_tunnel_update(&on_event, &g.clone());
    });

    Ok(TunnelHandle {
        runtime,
        stop: stop_tx,
        task,
    })
}

async fn open_remote_tunnel(
    session_id: String,
    session: Arc<Mutex<client::Handle<ClientHandler>>>,
    spec: SshTunnelSpec,
    remote_routes: Arc<RwLock<HashMap<u16, RemoteRoute>>>,
    remote_connection_tasks: RemoteConnectionTasks,
    on_event: EventCallback,
) -> Result<TunnelHandle, EngineError> {
    let tunnel_id = Uuid::new_v4().to_string();
    log_line!(
        Debug,
        "tunnel",
        "Opening {:?} tunnel on {}",
        spec.kind,
        endpoint(&spec.bind_host, spec.bind_port)
    );
    let runtime = Arc::new(Mutex::new(build_tunnel_runtime(
        &session_id,
        &tunnel_id,
        &spec,
        SshTunnelStatus::Starting,
    )));

    let assigned_port = session
        .lock()
        .await
        .tcpip_forward(spec.bind_host.clone(), spec.bind_port as u32)
        .await
        .map_err(|err| {
            log_line!(
                Warn,
                "tunnel",
                "Failed to open tunnel on {}{}",
                endpoint(&spec.bind_host, spec.bind_port),
                fluxterm_logging::cause(&err.to_string())
            );
            EngineError::with_detail(
                SSH_TUNNEL_OPEN_FAILED_CODE,
                "Failed to create remote forwarding",
                err.to_string(),
            )
        })?;
    let bind_port = assigned_port as u16;
    remote_connection_tasks
        .lock()
        .await
        .insert(tunnel_id.clone(), Vec::new());
    remote_routes.write().await.insert(
        bind_port,
        RemoteRoute {
            tunnel_id: tunnel_id.clone(),
            target_host: spec.target_host.clone().unwrap_or_default(),
            target_port: spec.target_port.unwrap_or_default(),
        },
    );
    {
        let mut guard = runtime.lock().await;
        guard.bind_port = bind_port;
        guard.status = SshTunnelStatus::Running;
        log_line!(
            Info,
            "tunnel",
            "{:?} tunnel listening on {}",
            guard.kind,
            endpoint(&guard.bind_host, guard.bind_port)
        );
        emit_tunnel_update(&on_event, &guard.clone());
    }

    let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
    let runtime_clone = Arc::clone(&runtime);
    let task = tokio::spawn(async move {
        let _ = stop_rx.changed().await;
        {
            let mut g = runtime_clone.lock().await;
            g.status = SshTunnelStatus::Stopping;
            emit_tunnel_update(&on_event, &g.clone());
        }
        // 先阻断新路由并结束现有连接，服务端不响应取消请求时也不能拖住本地清理。
        remote_routes.write().await.remove(&bind_port);
        let connection_tasks = remote_connection_tasks.lock().await.remove(&tunnel_id);
        if let Some(connection_tasks) = connection_tasks {
            for task in &connection_tasks {
                task.abort();
            }
            for task in connection_tasks {
                let _ = task.await;
            }
        }
        let _ = timeout(SSH_SHUTDOWN_OPERATION_TIMEOUT, async {
            session
                .lock()
                .await
                .cancel_tcpip_forward(spec.bind_host.clone(), bind_port as u32)
                .await
        })
        .await;
        let mut g = runtime_clone.lock().await;
        g.status = SshTunnelStatus::Stopped;
        log_line!(
            Info,
            "tunnel",
            "Tunnel closed on {}",
            endpoint(&g.bind_host, g.bind_port)
        );
        emit_tunnel_update(&on_event, &g.clone());
    });

    Ok(TunnelHandle {
        runtime,
        stop: stop_tx,
        task,
    })
}

async fn close_tunnel(handle: TunnelHandle) -> Result<(), EngineError> {
    let _ = handle.stop.send(true);
    handle.task.await.map_err(|err| {
        EngineError::with_detail(
            "ssh_tunnel_close_failed",
            "Tunnel shutdown task failed",
            err.to_string(),
        )
    })
}

/// 关闭并等待会话下的全部 SSH 隧道释放其后台资源。
async fn close_all_tunnels(tunnel_handles: &Arc<Mutex<HashMap<String, TunnelHandle>>>) {
    let mut handles = tunnel_handles.lock().await;
    let values: Vec<TunnelHandle> = handles.drain().map(|(_, value)| value).collect();
    drop(handles);
    for handle in values {
        let _ = close_tunnel(handle).await;
    }
}

/// 未收到明确结束信号时省略原因，避免把收尾动作解释为断开原因。
fn log_ssh_disconnect(host: &str, port: u16, reason: &'static str, elapsed: Duration) {
    let address = endpoint(host, port);
    if reason.is_empty() {
        log_line!(
            Info,
            "session",
            "SSH disconnected from {address} (duration={})",
            duration(elapsed)
        );
    } else {
        log_line!(
            Info,
            "session",
            "SSH disconnected from {address} (reason={reason}, duration={})",
            duration(elapsed)
        );
    }
}

/// 非终态返回 None。通道消失时只确认会话结束，不推断网络或远端故障。
fn terminal_exit_reason(message: Option<&russh::ChannelMsg>) -> Option<&'static str> {
    match message {
        Some(russh::ChannelMsg::ExitStatus { .. }) => Some("Remote shell exited"),
        Some(russh::ChannelMsg::ExitSignal { .. }) => Some("Remote shell terminated by signal"),
        Some(russh::ChannelMsg::Eof) => Some("Channel EOF"),
        Some(russh::ChannelMsg::Close) => Some("Channel closed"),
        None => Some(""),
        _ => None,
    }
}

async fn socks5_connect_handshake(
    mut stream: TcpStream,
) -> Result<(String, u16, TcpStream), EngineError> {
    let mut greeting = [0u8; 2];
    stream.read_exact(&mut greeting).await.map_err(|err| {
        EngineError::with_detail(
            SSH_TUNNEL_SOCKS_HANDSHAKE_FAILED_CODE,
            "SOCKS handshake failed",
            err.to_string(),
        )
    })?;
    if greeting[0] != 0x05 {
        return Err(EngineError::new(
            SSH_TUNNEL_SOCKS_HANDSHAKE_FAILED_CODE,
            "Only SOCKS5 is supported",
        ));
    }
    let mut methods = vec![0u8; greeting[1] as usize];
    stream.read_exact(&mut methods).await.map_err(|err| {
        EngineError::with_detail(
            SSH_TUNNEL_SOCKS_HANDSHAKE_FAILED_CODE,
            "SOCKS handshake failed",
            err.to_string(),
        )
    })?;
    stream.write_all(&[0x05, 0x00]).await.map_err(|err| {
        EngineError::with_detail(
            SSH_TUNNEL_SOCKS_HANDSHAKE_FAILED_CODE,
            "SOCKS handshake failed",
            err.to_string(),
        )
    })?;

    let mut request_head = [0u8; 4];
    stream.read_exact(&mut request_head).await.map_err(|err| {
        EngineError::with_detail(
            SSH_TUNNEL_SOCKS_HANDSHAKE_FAILED_CODE,
            "Failed to read SOCKS request",
            err.to_string(),
        )
    })?;
    if request_head[1] != 0x01 {
        let _ = stream
            .write_all(&[0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await;
        return Err(EngineError::new(
            SSH_TUNNEL_SOCKS_HANDSHAKE_FAILED_CODE,
            "Only CONNECT command is supported",
        ));
    }
    let atyp = request_head[3];
    let host = match atyp {
        0x01 => {
            let mut ipv4 = [0u8; 4];
            stream.read_exact(&mut ipv4).await.map_err(|err| {
                EngineError::with_detail(
                    SSH_TUNNEL_SOCKS_HANDSHAKE_FAILED_CODE,
                    "Failed to read SOCKS address",
                    err.to_string(),
                )
            })?;
            format!("{}.{}.{}.{}", ipv4[0], ipv4[1], ipv4[2], ipv4[3])
        }
        0x03 => {
            let mut len = [0u8; 1];
            stream.read_exact(&mut len).await.map_err(|err| {
                EngineError::with_detail(
                    SSH_TUNNEL_SOCKS_HANDSHAKE_FAILED_CODE,
                    "Failed to read SOCKS domain",
                    err.to_string(),
                )
            })?;
            let mut domain = vec![0u8; len[0] as usize];
            stream.read_exact(&mut domain).await.map_err(|err| {
                EngineError::with_detail(
                    SSH_TUNNEL_SOCKS_HANDSHAKE_FAILED_CODE,
                    "Failed to read SOCKS domain",
                    err.to_string(),
                )
            })?;
            String::from_utf8_lossy(&domain).to_string()
        }
        0x04 => {
            let mut ipv6 = [0u8; 16];
            stream.read_exact(&mut ipv6).await.map_err(|err| {
                EngineError::with_detail(
                    SSH_TUNNEL_SOCKS_HANDSHAKE_FAILED_CODE,
                    "Failed to read SOCKS IPv6 address",
                    err.to_string(),
                )
            })?;
            std::net::Ipv6Addr::from(ipv6).to_string()
        }
        _ => {
            let _ = stream
                .write_all(&[0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await;
            return Err(EngineError::new(
                SSH_TUNNEL_SOCKS_HANDSHAKE_FAILED_CODE,
                "Unsupported address type",
            ));
        }
    };
    let mut port_buf = [0u8; 2];
    stream.read_exact(&mut port_buf).await.map_err(|err| {
        EngineError::with_detail(
            SSH_TUNNEL_SOCKS_HANDSHAKE_FAILED_CODE,
            "Failed to read SOCKS port",
            err.to_string(),
        )
    })?;
    let port = u16::from_be_bytes(port_buf);
    stream
        .write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
        .await
        .map_err(|err| {
            EngineError::with_detail(
                SSH_TUNNEL_SOCKS_HANDSHAKE_FAILED_CODE,
                "Failed to send SOCKS response",
                err.to_string(),
            )
        })?;
    Ok((host, port, stream))
}

/// SSH 会话主循环的完整运行上下文。
pub(crate) struct SessionLoopRequest {
    pub(crate) session_id: String,
    pub(crate) profile: HostProfile,
    pub(crate) expected_host_key: Option<ExpectedHostKey>,
    pub(crate) jump_spec: JumpHostSpec,
    pub(crate) size: TerminalSize,
    pub(crate) rx: mpsc::UnboundedReceiver<SessionCommand>,
    pub(crate) input_rx: mpsc::UnboundedReceiver<TerminalInput>,
    pub(crate) output_window: OutputWindow,
    pub(crate) on_event: EventCallback,
}

/// 会话主循环，负责 SSH 与 SFTP 命令处理。
pub(crate) async fn run_session_loop(request: SessionLoopRequest) -> Result<(), EngineError> {
    let SessionLoopRequest {
        session_id,
        profile,
        expected_host_key,
        jump_spec,
        size,
        mut rx,
        mut input_rx,
        mut output_window,
        on_event,
    } = request;
    let connect_started_at = Instant::now();
    // 正式 SSH 握手同样需要超时保护，覆盖 HostKeyPolicy::Off 等不走预检的路径。
    const SSH_CONNECT_TIMEOUT_SECS: u64 = 8;
    let host_key_state = HostKeyCheckState {
        error: Arc::new(StdMutex::new(None)),
    };
    let remote_routes: Arc<RwLock<HashMap<u16, RemoteRoute>>> =
        Arc::new(RwLock::new(HashMap::new()));
    let remote_connection_tasks: RemoteConnectionTasks = Arc::new(Mutex::new(HashMap::new()));
    let connection = timeout(
        Duration::from_secs(SSH_CONNECT_TIMEOUT_SECS),
        connect_ssh_client(
            &profile,
            expected_host_key.clone(),
            &jump_spec,
            ClientHandler {
                expected_host_key,
                host_key_state: host_key_state.clone(),
                remote_routes: Arc::clone(&remote_routes),
                remote_connection_tasks: Arc::clone(&remote_connection_tasks),
                session_id: session_id.clone(),
                on_event: Some(Arc::clone(&on_event)),
            },
        ),
    )
    .await
    .map_err(|_| {
        EngineError::with_detail(
            crate::ssh_transport::SSH_CONNECT_FAILED_CODE,
            "Failed to connect to target host (connection timed out)",
            format!(
                "host={} port={} timeout={}s",
                profile.host, profile.port, SSH_CONNECT_TIMEOUT_SECS
            ),
        )
    })?
    .map_err(|err| {
        if let Ok(mut guard) = host_key_state.error.lock()
            && let Some(saved) = guard.take()
        {
            return saved;
        }
        err
    })?;
    let mut session = connection.handle;

    authenticate(&mut session, &profile, AuthPurpose::Session).await?;

    let channel = session.channel_open_session().await.map_err(|err| {
        EngineError::with_detail(
            "ssh_channel_open_failed",
            "Failed to open session channel",
            err.to_string(),
        )
    })?;
    channel
        .request_pty(
            true,
            "xterm-256color",
            size.cols as u32,
            size.rows as u32,
            0,
            0,
            &[],
        )
        .await
        .map_err(|err| {
            EngineError::with_detail(
                "ssh_pty_failed",
                "Failed to request terminal PTY",
                err.to_string(),
            )
        })?;
    channel.request_shell(true).await.map_err(|err| {
        EngineError::with_detail("ssh_shell_failed", "Failed to start shell", err.to_string())
    })?;

    // 只有在 PTY 和交互 shell 都就绪后，前端才应把会话视为真正可用。
    // 这样 files 面板首轮触发的 SFTP 初始化不会抢在首屏横幅/提示符输出之前，
    // 避免首个 SSH 会话在冷启动阶段出现“横幅缺失 + SFTP checking 卡住”的竞态。
    let connected_at = Instant::now();
    log_line!(
        Info,
        "session",
        "SSH connected to {} (auth={:?}, duration={})",
        endpoint(&profile.host, profile.port),
        profile.auth_type,
        duration(connected_at.duration_since(connect_started_at))
    );
    on_event(EngineEvent::SessionStatus {
        session_id: session_id.clone(),
        state: SessionState::Connected,
        error: None,
    });
    let session = Arc::new(Mutex::new(session));

    // 传输任务使用 transfer_id 作为取消粒度；主循环只负责分发命令和置位取消标记，
    // 真正的读写执行发生在独立任务中，避免大文件传输期间无法响应取消请求。
    let transfer_cancellations: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let tunnel_handles: Arc<Mutex<HashMap<String, TunnelHandle>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let mut terminal_output = Vec::with_capacity(TERMINAL_OUTPUT_BATCH_BYTES);
    let mut terminal_output_interval = interval(TERMINAL_OUTPUT_FLUSH_INTERVAL);
    terminal_output_interval.set_missed_tick_behavior(MissedTickBehavior::Skip);
    terminal_output_interval.tick().await;

    // 保留正在写入的 Future，避免写入等待 SSH 窗口时阻塞消费确认或断开命令。
    let (mut reader, channel) = channel.split();
    let input_loop = async {
        while let Some(input) = input_rx.recv().await {
            match input {
                TerminalInput::Write(data) => {
                    let _ = channel.data(&data[..]).await;
                }
                TerminalInput::Resize { cols, rows } => {
                    let _ = channel.window_change(cols as u32, rows as u32, 0, 0).await;
                }
            }
        }
    };
    tokio::pin!(input_loop);
    let exit_reason = loop {
        tokio::select! {
            _ = &mut input_loop => break "Disconnect requested",
            Some(cmd) = rx.recv() => {
                match cmd {
                    SessionCommand::SftpList { path, respond_to } => {
                        let session_handle = Arc::clone(&session);
                        tokio::spawn(async move {
                            let guard = session_handle.lock().await;
                            let _ = respond_to.send(sftp_list(&guard, &path).await);
                        });
                    }
                    SessionCommand::SftpStat { path, respond_to } => {
                        let session_handle = Arc::clone(&session);
                        tokio::spawn(async move {
                            let guard = session_handle.lock().await;
                            let _ = respond_to.send(sftp_stat(&guard, &path).await);
                        });
                    }
                    SessionCommand::SftpHome { respond_to } => {
                        let session_handle = Arc::clone(&session);
                        tokio::spawn(async move {
                            let guard = session_handle.lock().await;
                            let _ = respond_to.send(sftp_home(&guard).await);
                        });
                    }
                    SessionCommand::SftpResolvePath { path, respond_to } => {
                        let session_handle = Arc::clone(&session);
                        tokio::spawn(async move {
                            let guard = session_handle.lock().await;
                            let _ = respond_to.send(sftp_resolve_path(&guard, &path).await);
                        });
                    }
                    SessionCommand::SftpUpload { local_path, remote_path, respond_to } => {
                        let transfer_id = next_transfer_id();
                        let cancel_flag = Arc::new(AtomicBool::new(false));
                        transfer_cancellations.lock().await.insert(transfer_id.clone(), Arc::clone(&cancel_flag));
                        let session_handle = Arc::clone(&session);
                        let session_id = session_id.clone();
                        let target_host = profile.host.clone();
                        let target_port = profile.port;
                        let on_event = Arc::clone(&on_event);
                        let transfer_cancellations = Arc::clone(&transfer_cancellations);
                        tokio::spawn(async move {
                            let (task_on_event, terminal_progress) =
                                capture_terminal_sftp_progress(&on_event);
                            let guard = session_handle.lock().await;
                            let started = Instant::now();
                            let result = sftp_upload(
                                &guard,
                                SftpConnectionIdentity {
                                    session_id: &session_id,
                                    target_host: &target_host,
                                    target_port,
                                    transfer_id: &transfer_id,
                                },
                                &local_path,
                                &remote_path,
                                &cancel_flag,
                                &task_on_event,
                            )
                            .await;
                            transfer_cancellations.lock().await.remove(&transfer_id);
                            let _ = respond_to.send(resolve_sftp_transfer_response(
                                SftpProgressOp::Upload, &target_host, started.elapsed(),
                                result,
                                &terminal_progress,
                            ));
                        });
                    }
                    SessionCommand::SftpUploadPaths { local_paths, remote_dir, respond_to } => {
                        let transfer_id = next_transfer_id();
                        let cancel_flag = Arc::new(AtomicBool::new(false));
                        transfer_cancellations.lock().await.insert(transfer_id.clone(), Arc::clone(&cancel_flag));
                        let session_handle = Arc::clone(&session);
                        let session_id = session_id.clone();
                        let target_host = profile.host.clone();
                        let target_port = profile.port;
                        let on_event = Arc::clone(&on_event);
                        let transfer_cancellations = Arc::clone(&transfer_cancellations);
                        tokio::spawn(async move {
                            let (task_on_event, terminal_progress) =
                                capture_terminal_sftp_progress(&on_event);
                            let guard = session_handle.lock().await;
                            let started = Instant::now();
                            let result = sftp_upload_paths(
                                &guard,
                                SftpConnectionIdentity {
                                    session_id: &session_id,
                                    target_host: &target_host,
                                    target_port,
                                    transfer_id: &transfer_id,
                                },
                                &local_paths,
                                &remote_dir,
                                &cancel_flag,
                                &task_on_event,
                            )
                            .await;
                            transfer_cancellations.lock().await.remove(&transfer_id);
                            let _ = respond_to.send(resolve_sftp_transfer_response(
                                SftpProgressOp::Upload, &target_host, started.elapsed(),
                                result,
                                &terminal_progress,
                            ));
                        });
                    }
                    SessionCommand::SftpDownload { remote_path, local_path, respond_to } => {
                        let transfer_id = next_transfer_id();
                        let cancel_flag = Arc::new(AtomicBool::new(false));
                        transfer_cancellations.lock().await.insert(transfer_id.clone(), Arc::clone(&cancel_flag));
                        let session_handle = Arc::clone(&session);
                        let session_id = session_id.clone();
                        let target_host = profile.host.clone();
                        let target_port = profile.port;
                        let on_event = Arc::clone(&on_event);
                        let transfer_cancellations = Arc::clone(&transfer_cancellations);
                        tokio::spawn(async move {
                            let (task_on_event, terminal_progress) =
                                capture_terminal_sftp_progress(&on_event);
                            let guard = session_handle.lock().await;
                            let started = Instant::now();
                            let result = sftp_download(
                                &guard,
                                SftpConnectionIdentity {
                                    session_id: &session_id,
                                    target_host: &target_host,
                                    target_port,
                                    transfer_id: &transfer_id,
                                },
                                &remote_path,
                                &local_path,
                                &cancel_flag,
                                &task_on_event,
                            )
                            .await;
                            transfer_cancellations.lock().await.remove(&transfer_id);
                            let _ = respond_to.send(resolve_sftp_transfer_response(
                                SftpProgressOp::Download, &target_host, started.elapsed(),
                                result,
                                &terminal_progress,
                            ));
                        });
                    }
                    SessionCommand::SftpDownloadDir { remote_path, local_dir, respond_to } => {
                        let transfer_id = next_transfer_id();
                        let cancel_flag = Arc::new(AtomicBool::new(false));
                        transfer_cancellations.lock().await.insert(transfer_id.clone(), Arc::clone(&cancel_flag));
                        let session_handle = Arc::clone(&session);
                        let session_id = session_id.clone();
                        let target_host = profile.host.clone();
                        let target_port = profile.port;
                        let on_event = Arc::clone(&on_event);
                        let transfer_cancellations = Arc::clone(&transfer_cancellations);
                        tokio::spawn(async move {
                            let (task_on_event, terminal_progress) =
                                capture_terminal_sftp_progress(&on_event);
                            let guard = session_handle.lock().await;
                            let started = Instant::now();
                            let result = sftp_download_dir(
                                &guard,
                                SftpConnectionIdentity {
                                    session_id: &session_id,
                                    target_host: &target_host,
                                    target_port,
                                    transfer_id: &transfer_id,
                                },
                                &remote_path,
                                &local_dir,
                                &cancel_flag,
                                &task_on_event,
                            )
                            .await;
                            transfer_cancellations.lock().await.remove(&transfer_id);
                            let _ = respond_to.send(resolve_sftp_transfer_response(
                                SftpProgressOp::Download, &target_host, started.elapsed(),
                                result,
                                &terminal_progress,
                            ));
                        });
                    }
                    SessionCommand::SftpCancelTransfer { transfer_id, respond_to } => {
                        let result = transfer_cancellations
                            .lock()
                            .await
                            .get(&transfer_id)
                            .cloned()
                            .ok_or_else(|| EngineError::new("sftp_transfer_not_found", "Transfer task not found"))
                            .map(|flag| {
                                flag.store(true, Ordering::Relaxed);
                            });
                        let _ = respond_to.send(result.map(|_| ()));
                    }
                    SessionCommand::SftpRename { from, to, respond_to } => {
                        let session_handle = Arc::clone(&session);
                        tokio::spawn(async move {
                            let guard = session_handle.lock().await;
                            let _ = respond_to.send(sftp_rename(&guard, &from, &to).await);
                        });
                    }
                    SessionCommand::SftpRemove { path, respond_to } => {
                        let session_handle = Arc::clone(&session);
                        tokio::spawn(async move {
                            let guard = session_handle.lock().await;
                            let _ = respond_to.send(sftp_remove(&guard, &path).await);
                        });
                    }
                    SessionCommand::SftpMkdir { path, respond_to } => {
                        let session_handle = Arc::clone(&session);
                        tokio::spawn(async move {
                            let guard = session_handle.lock().await;
                            let _ = respond_to.send(sftp_mkdir(&guard, &path).await);
                        });
                    }
                    SessionCommand::TunnelOpen { spec, respond_to } => {
                        let open_result = match spec.kind {
                            SshTunnelKind::Local | SshTunnelKind::Dynamic => {
                                open_local_or_dynamic_tunnel(
                                    session_id.clone(),
                                    Arc::clone(&session),
                                    spec.clone(),
                                    Arc::clone(&on_event),
                                )
                                .await
                            }
                            SshTunnelKind::Remote => {
                                open_remote_tunnel(
                                    session_id.clone(),
                                    Arc::clone(&session),
                                    spec.clone(),
                                    Arc::clone(&remote_routes),
                                    Arc::clone(&remote_connection_tasks),
                                    Arc::clone(&on_event),
                                )
                                .await
                            }
                        };
                        match open_result {
                            Ok(handle) => {
                                let snapshot = handle.snapshot().lock().await.clone();
                                tunnel_handles.lock().await.insert(snapshot.tunnel_id.clone(), handle);
                                let _ = respond_to.send(Ok(snapshot));
                            }
                            Err(err) => {
                                let _ = respond_to.send(Err(err));
                            }
                        }
                    }
                    SessionCommand::TunnelClose { tunnel_id, respond_to } => {
                        let handle = tunnel_handles.lock().await.remove(&tunnel_id);
                        let result = if let Some(handle) = handle {
                            close_tunnel(handle).await
                        } else {
                            Err(EngineError::new("ssh_tunnel_not_found", "Tunnel not found"))
                        };
                        let _ = respond_to.send(result);
                    }
                    SessionCommand::TunnelList { respond_to } => {
                        let handles = tunnel_handles.lock().await;
                        let mut snapshots = Vec::with_capacity(handles.len());
                        for handle in handles.values() {
                            snapshots.push(handle.snapshot().lock().await.clone());
                        }
                        let _ = respond_to.send(Ok(snapshots));
                    }
                    SessionCommand::TunnelCloseAll { respond_to } => {
                        close_all_tunnels(&tunnel_handles).await;
                        let _ = respond_to.send(Ok(()));
                    }
                    SessionCommand::Disconnect => {
                        break "Disconnect requested";
                    }
                }
            }
            // 仅暂停 PTY 数据读取。等待期间仍然轮询写入、尺寸和断开等控制命令。
            live = output_window.resume(), if output_window.paused() => {
                if !live {break "Disconnect requested";}
            }
            result = reader.wait(), if !output_window.paused() && terminal_output.len() < TERMINAL_OUTPUT_BATCH_BYTES => {
                if let Some(reason) = terminal_exit_reason(result.as_ref()) {
                    break reason;
                }
                if let Some(russh::ChannelMsg::Data { data } | russh::ChannelMsg::ExtendedData { data, .. }) = result {
                    terminal_output.extend_from_slice(data.as_ref());
                }
            }
            _ = terminal_output_interval.tick(), if !output_window.paused() && !terminal_output.is_empty() => {
                emit_terminal_output_batch(
                    &mut output_window,
                    &on_event,
                    &session_id,
                    &mut terminal_output,
                    false,
                );
            }
        }
    };
    let session_duration = connected_at.elapsed();
    // 释放已经停止消费的读端，防止 russh 在满通道上等待而无法执行关闭。
    drop(reader);
    emit_terminal_output_batch(
        &mut output_window,
        &on_event,
        &session_id,
        &mut terminal_output,
        true,
    );
    close_all_tunnels(&tunnel_handles).await;
    let _ = timeout(SSH_SHUTDOWN_OPERATION_TIMEOUT, async {
        let _ = channel.eof().await;
        let _ = channel.close().await;
        session
            .lock()
            .await
            .disconnect(
                russh::Disconnect::ByApplication,
                "FluxTerm session ended",
                "",
            )
            .await
    })
    .await;

    on_event(EngineEvent::TerminalExit {
        session_id: session_id.clone(),
    });
    log_ssh_disconnect(&profile.host, profile.port, exit_reason, session_duration);
    on_event(EngineEvent::SessionStatus {
        session_id,
        state: SessionState::Disconnected,
        error: None,
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{ClientHandler, ExpectedHostKey, TunnelHandle, close_tunnel, terminal_exit_reason};
    use crate::error::EngineError;
    use crate::types::{SshTunnelKind, SshTunnelRuntime, SshTunnelStatus};
    use russh::client::Handler;
    use russh::keys::{self, HashAlg, PublicKeyBase64, PublicKeyOrCertificate};
    use std::sync::Arc;
    use tokio::sync::Mutex;

    const KEY_A: &str = "AAAAC3NzaC1lZDI1NTE5AAAAILIG2T/B0l0gaqj3puu510tu9N1OkQ4znY3LYuEm5zCF";
    const KEY_B: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIJdD7y3aLq454yWBdwLWbieU1ebz9/cu7/QEXn9OIeZJ";

    #[test]
    fn terminal_exit_messages_end_the_session() {
        use russh::ChannelMsg;
        assert_eq!(terminal_exit_reason(None), Some(""));
        assert_eq!(
            terminal_exit_reason(Some(&ChannelMsg::ExitStatus { exit_status: 0 })),
            Some("Remote shell exited")
        );
        assert_eq!(
            terminal_exit_reason(Some(&ChannelMsg::ExitSignal {
                signal_name: russh::Sig::TERM,
                core_dumped: false,
                error_message: "private data".into(),
                lang_tag: String::new(),
            })),
            Some("Remote shell terminated by signal")
        );
        assert_eq!(
            terminal_exit_reason(Some(&ChannelMsg::Eof)),
            Some("Channel EOF")
        );
        assert_eq!(
            terminal_exit_reason(Some(&ChannelMsg::Close)),
            Some("Channel closed")
        );
        assert_eq!(
            terminal_exit_reason(Some(&ChannelMsg::Data {
                data: vec![1_u8].into()
            })),
            None
        );
    }

    /// 验证传输方向、主机和 SSH 断开原因在最终日志中的展示。
    #[test]
    fn session_and_transfer_logs_follow_terminal_status() {
        use crate::types::{SftpProgress, SftpProgressOp, SftpTransferKind, SftpTransferStatus};
        use fluxterm_logging::log::{self, Level};
        use std::sync::Mutex;
        use std::time::Duration;

        // 仅捕获本测试线程的输出，其他并发测试不参与断言。
        struct Capture;
        thread_local! {
            static LINES: std::cell::RefCell<Vec<(Level, String)>> = const { std::cell::RefCell::new(Vec::new()) };
        }
        impl log::Log for Capture {
            fn enabled(&self, _: &log::Metadata<'_>) -> bool {
                true
            }
            fn log(&self, record: &log::Record<'_>) {
                LINES.with_borrow_mut(|lines| {
                    lines.push((record.level(), record.args().to_string()))
                });
            }
            fn flush(&self) {}
        }
        log::set_logger(&Capture).unwrap();
        let previous = log::max_level();
        log::set_max_level(log::LevelFilter::Info);
        for (op, status) in [
            (SftpProgressOp::Upload, SftpTransferStatus::Success),
            (SftpProgressOp::Download, SftpTransferStatus::Success),
            (SftpProgressOp::Upload, SftpTransferStatus::PartialSuccess),
            (SftpProgressOp::Upload, SftpTransferStatus::Cancelled),
        ] {
            let task = SftpProgress {
                session_id: "private".into(),
                transfer_id: "private".into(),
                op,
                kind: SftpTransferKind::Batch,
                path: "/private".into(),
                display_name: "private".into(),
                item_label: String::new(),
                target_name: None,
                current_item_name: None,
                transferred: 1024,
                total: None,
                completed_items: 18,
                total_items: None,
                status,
                failed_items: 2,
            };
            super::resolve_sftp_transfer_response(
                op,
                "192.0.2.1",
                Duration::from_secs(1),
                Ok(()),
                &Arc::new(Mutex::new(Some(task))),
            )
            .unwrap();
        }
        let failure = EngineError::with_detail(
            "sftp_download_failed",
            "Download failed",
            "Permission denied: /private",
        );
        super::resolve_sftp_transfer_response(
            SftpProgressOp::Download,
            "192.0.2.2",
            Duration::from_secs(1),
            Err(failure),
            &Arc::new(Mutex::new(None)),
        )
        .unwrap_err();
        super::log_ssh_disconnect(
            "192.0.2.1",
            22,
            terminal_exit_reason(Some(&russh::ChannelMsg::Eof)).unwrap(),
            Duration::from_millis(4180),
        );
        super::log_ssh_disconnect("192.0.2.1", 22, "", Duration::from_secs(2));
        log::set_max_level(previous);
        let lines = LINES.take();
        assert_eq!(
            lines,
            vec![
                (
                    Level::Info,
                    "[sftp] Upload completed to 192.0.2.1 (size=1KiB, duration=1s)".into()
                ),
                (
                    Level::Info,
                    "[sftp] Download completed from 192.0.2.1 (size=1KiB, duration=1s)".into()
                ),
                (
                    Level::Warn,
                    "[sftp] Upload to 192.0.2.1 partially completed (completed=18, failed=2, duration=1s)"
                        .into()
                ),
                (
                    Level::Info,
                    "[sftp] Upload to 192.0.2.1 cancelled (transferred=1KiB, duration=1s)".into()
                ),
                (
                    Level::Warn,
                    "[sftp] Download from 192.0.2.2 failed: Permission denied (duration=1s)".into()
                ),
                (Level::Info, "[session] SSH disconnected from 192.0.2.1:22 (reason=Channel EOF, duration=4.18s)".into()),
                (Level::Info, "[session] SSH disconnected from 192.0.2.1:22 (duration=2s)".into()),
            ]
        );
    }

    #[tokio::test]
    async fn close_tunnel_waits_for_shutdown_task() {
        let runtime = Arc::new(Mutex::new(SshTunnelRuntime {
            tunnel_id: "tunnel-test".to_string(),
            session_id: "session-test".to_string(),
            kind: SshTunnelKind::Local,
            name: None,
            bind_host: "127.0.0.1".to_string(),
            bind_port: 0,
            target_host: Some("127.0.0.1".to_string()),
            target_port: Some(22),
            status: SshTunnelStatus::Running,
            bytes_in: 0,
            bytes_out: 0,
            active_connections: 0,
            last_error: None,
        }));
        let runtime_for_task = Arc::clone(&runtime);
        let (stop, mut stop_rx) = tokio::sync::watch::channel(false);
        let task = tokio::spawn(async move {
            let _ = stop_rx.changed().await;
            tokio::task::yield_now().await;
            runtime_for_task.lock().await.status = SshTunnelStatus::Stopped;
        });

        close_tunnel(TunnelHandle {
            runtime: Arc::clone(&runtime),
            stop,
            task,
        })
        .await
        .expect("关闭隧道");

        assert_eq!(runtime.lock().await.status, SshTunnelStatus::Stopped);
    }

    #[tokio::test]
    async fn client_handler_accepts_matching_expected_host_key() {
        let public_key = keys::parse_public_key_base64(KEY_A).expect("public key");
        let expected = ExpectedHostKey {
            public_key_base64: public_key.public_key_base64(),
            fingerprint_sha256: public_key.fingerprint(HashAlg::Sha256).to_string(),
        };
        let mut handler = ClientHandler::with_expected(expected);
        let public_key = PublicKeyOrCertificate::from(public_key);

        let accepted = handler
            .check_server_key(&public_key)
            .await
            .expect("check server key");

        assert!(accepted);
    }

    #[tokio::test]
    async fn client_handler_rejects_mismatched_expected_host_key() {
        let expected_key = keys::parse_public_key_base64(KEY_A).expect("expected key");
        let actual_key = keys::parse_public_key_base64(KEY_B).expect("actual key");
        let expected = ExpectedHostKey {
            public_key_base64: expected_key.public_key_base64(),
            fingerprint_sha256: expected_key.fingerprint(HashAlg::Sha256).to_string(),
        };
        let mut handler = ClientHandler::with_expected(expected);
        let actual_key = PublicKeyOrCertificate::from(actual_key);

        let accepted = handler
            .check_server_key(&actual_key)
            .await
            .expect("check server key");

        assert!(!accepted);
        let saved = handler
            .host_key_state
            .error
            .lock()
            .expect("lock")
            .clone()
            .expect("saved error");
        assert_eq!(saved.code, "ssh_host_key_untrusted");
    }

    #[tokio::test]
    async fn client_handler_unchecked_accepts_any_host_key() {
        let public_key = keys::parse_public_key_base64(KEY_A).expect("public key");
        let public_key = PublicKeyOrCertificate::from(public_key);
        let mut handler = ClientHandler::unchecked();

        let accepted = handler
            .check_server_key(&public_key)
            .await
            .expect("check server key");

        assert!(accepted);
        let saved: Option<EngineError> = handler.host_key_state.error.lock().expect("lock").clone();
        assert!(saved.is_none());
    }
}
