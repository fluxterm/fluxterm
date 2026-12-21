//! 主窗口的更新任务。安装包仅保存在 Webview 资源表中，不通过 IPC 传输。

use fluxterm_logging::log_line;
use serde::Serialize;
use std::{sync::Arc, time::Duration};
use tauri::{Manager, Resource, ResourceId, Webview, ipc::Channel};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::{Mutex, watch};

/// 每次检查独立持有插件更新对象。互斥锁防止下载与安装同时操作同一份安装包。
struct UpdateTask {
    update: Update,
    package: Mutex<Option<Vec<u8>>>,
    cancelled: watch::Sender<u32>,
}

impl Resource for UpdateTask {
    fn close(self: Arc<Self>) {
        self.cancelled.send_replace(0);
    }
}

/// 按累计字节数上报，避免前端丢失单个增量时算错进度。
#[derive(Clone, Serialize)]
#[serde(tag = "phase", rename_all = "camelCase")]
pub enum Progress {
    Downloading { received: u64, total: Option<u64> },
    Verifying,
}

/// 只有主窗口可以驱动更新或触发安装。
fn main_window(webview: &Webview) -> Result<(), &'static str> {
    if webview.label() == "main" {
        Ok(())
    } else {
        Err("Updater requires the main window")
    }
}

/// 检查整体限时 20 秒。安装包只限制连接与单次读取时间，持续传输不受总时长限制。
#[tauri::command]
pub async fn update_check(webview: Webview) -> Result<Option<ResourceId>, &'static str> {
    main_window(&webview)?;
    let updater = webview
        .updater_builder()
        .timeout(Duration::from_secs(20))
        .configure_client(|client| {
            client
                .connect_timeout(Duration::from_secs(15))
                .read_timeout(Duration::from_secs(45))
        })
        .build()
        .map_err(|_| "Updater unavailable")?;
    let update = updater.check().await.map_err(|err| {
        log_line!(
            Warn,
            "app",
            "Update check failed{}",
            fluxterm_logging::cause(&err.to_string())
        );
        "Update check failed"
    })?;
    Ok(update.map(|update| {
        log_line!(Info, "app", "Application update available");
        webview.resources_table().add(UpdateTask {
            update,
            package: Mutex::new(None),
            cancelled: watch::channel(u32::MAX).0,
        })
    }))
}

/// 取消信号先于请求到达时同样有效，旧轮次的取消不影响重试。
async fn wait_for_cancel(mut receiver: watch::Receiver<u32>, attempt: u32) {
    let _ = receiver.wait_for(|id| *id == 0 || *id == attempt).await;
}

/// 取消会丢弃下载 Future，终止 HTTP 读取。只有插件验签通过后才保存安装包。
#[tauri::command]
pub async fn update_download(
    webview: Webview,
    rid: ResourceId,
    attempt: u32,
    progress: Channel<Progress>,
) -> Result<bool, &'static str> {
    main_window(&webview)?;
    let task = webview
        .resources_table()
        .get::<UpdateTask>(rid)
        .map_err(|_| "Update expired")?;
    let mut package = task.package.try_lock().map_err(|_| "Update busy")?;
    if package.is_some() {
        return Ok(true);
    }
    let mut received = 0;
    let mut last_report = None;
    let download = task.update.download(
        |chunk, total| {
            received += chunk as u64;
            let now = std::time::Instant::now();
            if last_report.is_none_or(|last| now.duration_since(last) >= Duration::from_millis(100))
                || Some(received) == total
            {
                last_report = Some(now);
                let _ = progress.send(Progress::Downloading { received, total });
            }
        },
        || {
            let _ = progress.send(Progress::Verifying);
        },
    );
    tokio::select! {
        biased;
        _ = wait_for_cancel(task.cancelled.subscribe(), attempt) => Ok(false),
        result = download => {
            let bytes = result.map_err(|err| {
                log_line!(Warn, "app", "Update download or verification failed{}", fluxterm_logging::cause(&err.to_string()));
                "Update download or verification failed"
            })?;
            log_line!(Info, "app", "Update downloaded and verified");
            *package = Some(bytes);
            Ok(true)
        }
    }
}

/// 取消只针对当前下载，不释放版本信息。
#[tauri::command]
pub fn update_cancel(webview: Webview, rid: ResourceId, attempt: u32) -> Result<(), &'static str> {
    main_window(&webview)?;
    let task = webview
        .resources_table()
        .get::<UpdateTask>(rid)
        .map_err(|_| "Update expired")?;
    task.cancelled.send_replace(attempt);
    Ok(())
}

/// 用户明确确认后才安装。插件会再次验签，安装失败时保留数据以便重试。
#[tauri::command]
pub async fn update_install(webview: Webview, rid: ResourceId) -> Result<(), &'static str> {
    main_window(&webview)?;
    let task = webview
        .resources_table()
        .get::<UpdateTask>(rid)
        .map_err(|_| "Update expired")?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut package = task.package.try_lock().map_err(|_| "Update busy")?;
        let bytes = package.as_ref().ok_or("Update package missing")?;
        log_line!(Info, "app", "Starting update installation");
        task.update.install(bytes).map_err(|err| {
            log_line!(
                Warn,
                "app",
                "Update installation failed{}",
                fluxterm_logging::cause(&err.to_string())
            );
            "Update installation failed"
        })?;
        *package = None;
        Ok(())
    })
    .await
    .map_err(|_| "Installer unavailable")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cancel_is_scoped_to_one_attempt() {
        let (tx, rx) = watch::channel(u32::MAX);
        tx.send_replace(1);
        tokio::time::timeout(Duration::from_secs(1), wait_for_cancel(rx.clone(), 1))
            .await
            .unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(10), wait_for_cancel(rx.clone(), 2))
                .await
                .is_err()
        );
        tx.send_replace(0);
        tokio::time::timeout(Duration::from_secs(1), wait_for_cancel(rx, 2))
            .await
            .unwrap();
    }
}
