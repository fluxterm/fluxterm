//! 资源监控命令。
use fluxterm_engine::{EngineError, HostProfile};
use fluxterm_logging::log_line;
use tauri::{AppHandle, State};

use crate::commands::ssh::resolve_ssh_connect_plan;
use crate::resource_monitor::{
    MIN_RESOURCE_MONITOR_INTERVAL_SEC, ResourceMonitorState, SshResourceMonitorStartRequest,
};
use crate::state::SecurityState;

#[tauri::command]
/// 启动本地资源监控。
pub fn resource_monitor_start_local(
    app: AppHandle,
    state: State<'_, ResourceMonitorState>,
    session_id: String,
    interval_sec: u64,
) -> Result<(), EngineError> {
    state.start_local(
        app,
        session_id,
        interval_sec.max(MIN_RESOURCE_MONITOR_INTERVAL_SEC),
    );
    Ok(())
}

#[tauri::command]
/// 启动 SSH 资源监控。
pub async fn resource_monitor_start_ssh(
    app: AppHandle,
    state: State<'_, ResourceMonitorState>,
    security: State<'_, SecurityState>,
    session_id: String,
    profile: HostProfile,
    interval_sec: u64,
) -> Result<(), EngineError> {
    let plan = resolve_ssh_connect_plan(&app, &security, &profile)
        .await
        .inspect_err(|error| {
            log_line!(
                Warn,
                "monitor",
                "Failed to start resource monitor for {}{}",
                fluxterm_logging::host(&profile.host),
                error.log_cause()
            );
        })?;
    state.start_ssh(SshResourceMonitorStartRequest {
        app,
        session_id,
        profile: plan.profile,
        expected_host_key: plan.expected_host_key,
        jump_spec: plan.jump_spec,
        interval_sec: interval_sec.max(MIN_RESOURCE_MONITOR_INTERVAL_SEC),
    });
    Ok(())
}

#[tauri::command]
/// 停止会话资源监控。
pub fn resource_monitor_stop(
    state: State<ResourceMonitorState>,
    session_id: String,
) -> Result<(), EngineError> {
    state.stop(&session_id);
    Ok(())
}
