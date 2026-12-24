//! 单文件上传的临时文件生命周期。只有写入、关闭和最后一次取消检查均通过才提交。
use super::{
    FileAttributes, OpenFlags, RawSftpLimits, RawSftpSession, SFTP_TRANSFER_FAILED_CODE,
    SFTP_UPLOAD_FAILED_CODE, SftpClientError, StatusCode, UPLOAD_WRITE_WINDOW,
    is_transfer_cancelled, transfer_cancelled_error, upload_chunk_size,
};
use crate::EngineError;
use fluxterm_logging::log_line;
use russh_sftp::protocol::Packet;
use std::path::Path;
use std::sync::{Arc, atomic::AtomicBool};
use tokio::{io::AsyncReadExt, task::JoinSet};
use uuid::Uuid;

pub(super) const POSIX_RENAME: &str = "posix-rename@openssh.com";

#[cfg(test)]
mod tests;

/// 使用独占创建，避免重名任务或残留文件互相覆盖。相对路径仍保留相对目录。
fn temporary_path(target: &str) -> String {
    let parent = target.rfind('/').map_or("", |index| &target[..=index]);
    format!("{parent}.fluxterm-{}.part", Uuid::new_v4())
}

/// 保留错误细节供诊断，日志仍只输出经过过滤的原因。
fn upload_error(error: impl std::fmt::Display) -> EngineError {
    EngineError::with_detail(
        SFTP_UPLOAD_FAILED_CODE,
        "Failed to upload the file",
        error.to_string(),
    )
}

/// 覆盖时保留原文件的普通权限；拒绝将符号链接或其他特殊条目替换成普通文件。
async fn target_attributes(
    sftp: &RawSftpSession,
    path: &str,
) -> Result<Option<FileAttributes>, EngineError> {
    match sftp.lstat(path).await {
        Ok(info) if info.attrs.file_type().is_file() => Ok(Some(info.attrs)),
        Ok(_) => Err(EngineError::new(
            SFTP_UPLOAD_FAILED_CODE,
            "Cannot replace a non-regular file",
        )),
        Err(SftpClientError::Status(status)) if status.status_code == StatusCode::NoSuchFile => {
            Ok(None)
        }
        Err(err) => Err(upload_error(err)),
    }
}

/// 新文件使用标准重命名，覆盖时优先使用服务端声明的 OpenSSH 扩展。拒绝覆盖时保留原件。
async fn commit(
    sftp: &RawSftpSession,
    temporary: &str,
    target: &str,
    posix: bool,
) -> Result<(), EngineError> {
    if !posix {
        return sftp
            .rename(temporary, target)
            .await
            .map(|_| ())
            .map_err(upload_error);
    }
    let payload = russh_sftp::ser::to_bytes(&(temporary, target)).map_err(upload_error)?;
    match sftp
        .extended(POSIX_RENAME, payload.to_vec())
        .await
        .map_err(upload_error)?
    {
        Packet::Status(status) if status.status_code == StatusCode::Ok => Ok(()),
        Packet::Status(status) => Err(upload_error(SftpClientError::Status(status))),
        _ => Err(upload_error(SftpClientError::UnexpectedPacket)),
    }
}

/// 单文件、批量上传与编辑回传共用此入口。清理仅针对本次独占创建成功的临时文件。
pub(super) async fn upload_local_file_to_remote(
    sftp: &Arc<RawSftpSession>,
    limits: RawSftpLimits,
    local_path: &Path,
    remote_path: &str,
    expected: Option<crate::SftpTargetVersion>,
    cancel_flag: &AtomicBool,
    on_progress: impl FnMut(u64),
) -> Result<u64, EngineError> {
    if is_transfer_cancelled(cancel_flag) {
        return Err(transfer_cancelled_error());
    }
    let mut local = tokio::fs::File::open(local_path)
        .await
        .map_err(upload_error)?;
    let size = local.metadata().await.map_err(upload_error)?.len();
    let original = target_attributes(sftp, remote_path).await?;
    if let Some(version) = expected
        && !original.as_ref().is_some_and(|attrs| {
            attrs.size == version.size && attrs.mtime.map(u64::from) == version.mtime
        })
    {
        return Err(EngineError::new(
            "remote_edit_conflict",
            "The remote file changed and local modifications were not uploaded",
        )
        .with_message_key("sftp.remoteEdit.remoteChanged"));
    }
    let temporary = temporary_path(remote_path);
    let mut attrs = FileAttributes::empty();
    if original.is_some() {
        attrs.permissions = Some(0o600);
    }
    let handle = sftp
        .open(
            &temporary,
            OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
            attrs,
        )
        .await
        .map_err(upload_error)?
        .handle;
    let written = write_contents(
        sftp,
        &handle,
        &mut local,
        limits.write_limit,
        cancel_flag,
        on_progress,
    )
    .await;
    let closed = sftp.close(handle).await;
    let result = async {
        let bytes = written?;
        closed.map_err(upload_error)?;
        if bytes != size {
            return Err(EngineError::new(
                SFTP_TRANSFER_FAILED_CODE,
                "Local file size changed during upload",
            ));
        }
        if is_transfer_cancelled(cancel_flag) {
            return Err(transfer_cancelled_error());
        }
        if let Some(old) = &original {
            // 数据写入期间目标若发生变化，保留该版本，避免排队回传覆盖外部修改。
            let latest = target_attributes(sftp, remote_path).await?;
            if !latest.is_some_and(|item| {
                item.size == old.size
                    && item.mtime == old.mtime
                    && item.permissions == old.permissions
                    && item.uid == old.uid
                    && item.gid == old.gid
            }) {
                return Err(EngineError::new(
                    SFTP_UPLOAD_FAILED_CODE,
                    "Remote file changed during upload",
                ));
            }
            let mut attrs = FileAttributes::empty();
            attrs.permissions = old.permissions.map(|bits| bits & 0o777);
            if let (Some(uid), Some(gid)) = (old.uid, old.gid) {
                let created = sftp.lstat(&temporary).await.map_err(upload_error)?.attrs;
                if created.uid != old.uid || created.gid != old.gid {
                    attrs.uid = Some(uid);
                    attrs.gid = Some(gid);
                }
            }
            sftp.setstat(&temporary, attrs)
                .await
                .map_err(upload_error)?;
        }
        if is_transfer_cancelled(cancel_flag) {
            return Err(transfer_cancelled_error());
        }
        commit(
            sftp,
            &temporary,
            remote_path,
            original.is_some() && limits.posix_rename,
        )
        .await?;
        Ok(bytes)
    }
    .await;
    if result.is_err()
        && let Err(error) = sftp.remove(&temporary).await
    {
        log_line!(
            Warn,
            "sftp",
            "Failed to remove incomplete upload{}",
            upload_error(error).log_cause()
        );
    }
    result
}

/// 保留并发写窗口，按确认的字节数更新进度。退出时先停止剩余写入，再由调用方关闭句柄。
async fn write_contents(
    sftp: &Arc<RawSftpSession>,
    handle: &str,
    local: &mut tokio::fs::File,
    write_limit: Option<u64>,
    cancel_flag: &AtomicBool,
    mut on_progress: impl FnMut(u64),
) -> Result<u64, EngineError> {
    let mut buf = vec![0; upload_chunk_size(write_limit)];
    let mut offset = 0_u64;
    let mut transferred = 0_u64;
    let mut writes = JoinSet::new();
    let result = async {
        let mut eof = false;
        loop {
            if is_transfer_cancelled(cancel_flag) {
                return Err(transfer_cancelled_error());
            }
            if !eof && writes.len() < UPLOAD_WRITE_WINDOW {
                let n = local.read(&mut buf).await.map_err(upload_error)?;
                if n == 0 {
                    eof = true;
                    continue;
                }
                let session = Arc::clone(sftp);
                let handle = handle.to_owned();
                let data = buf[..n].to_vec();
                writes.spawn(async move {
                    session
                        .write(handle, offset, data)
                        .await
                        .map(|_| n as u64)
                        .map_err(upload_error)
                });
                offset += n as u64;
            } else if let Some(result) = writes.join_next().await {
                transferred += result.map_err(upload_error)??;
                on_progress(transferred);
            } else {
                return Ok(transferred);
            }
        }
    }
    .await;
    writes.shutdown().await;
    result
}
