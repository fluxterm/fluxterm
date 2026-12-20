//! 本地文件打开命令。
use std::path::Path;
use std::time::Instant;

use fluxterm_engine::EngineError;
use fluxterm_logging::{duration, log_line};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

/// 使用默认编辑器或系统默认程序打开本地文件。
#[tauri::command]
pub fn file_open(
    app: AppHandle,
    file_path: String,
    default_editor_path: Option<String>,
) -> Result<(), EngineError> {
    let started_at = Instant::now();
    if !Path::new(&file_path).is_file() {
        log_line!(
            Warn,
            "editor",
            "Failed to open file: Missing or inaccessible file"
        );
        return Err(EngineError::new(
            crate::utils::FILE_OPEN_FAILED_CODE,
            "The target file does not exist or is inaccessible",
        ));
    }

    if let Some(editor_path) = default_editor_path
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        if Path::new(&editor_path).is_file() {
            match app.opener().open_path(&file_path, Some(&editor_path)) {
                Ok(()) => {
                    log_line!(
                        Info,
                        "editor",
                        "File opened with configured editor (duration={})",
                        duration(started_at.elapsed())
                    );
                    return Ok(());
                }
                Err(_) => {
                    log_line!(
                        Warn,
                        "editor",
                        "Failed to launch configured editor, using system default"
                    );
                }
            }
        } else {
            log_line!(Warn, "editor", "Invalid editor path, using system default");
        }
    }

    match app.opener().open_path(&file_path, None::<&str>) {
        Ok(()) => {
            log_line!(
                Info,
                "editor",
                "File opened with system default (duration={})",
                duration(started_at.elapsed())
            );
            Ok(())
        }
        Err(error) => {
            let error = EngineError::with_detail(
                crate::utils::FILE_OPEN_FAILED_CODE,
                "Failed to open the file",
                error.to_string(),
            );
            log_line!(
                Warn,
                "editor",
                "Failed to open file{} (duration={})",
                error.log_cause(),
                duration(started_at.elapsed())
            );
            Err(error)
        }
    }
}
