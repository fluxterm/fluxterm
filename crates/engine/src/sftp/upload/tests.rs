//! 使用内存双工流跑真实 SFTP 编解码，检查失败及取消时远端文件的最终内容。
use super::*;
use russh_sftp::protocol::{Attrs, Handle, Status};
use std::collections::HashMap;
use std::sync::{Mutex, atomic::Ordering};

type Files = Arc<Mutex<HashMap<String, Vec<u8>>>>;

/// 测试服务端只实现临时上传会用到的命令，拒绝覆盖式普通重命名。
struct Server {
    files: Files,
    fail_write: bool,
}

/// 返回与请求配对的成功响应。
fn ok(id: u32) -> Status {
    Status {
        id,
        status_code: StatusCode::Ok,
        error_message: String::new(),
        language_tag: String::new(),
    }
}

impl russh_sftp::server::Handler for Server {
    type Error = StatusCode;
    fn unimplemented(&self) -> StatusCode {
        StatusCode::OpUnsupported
    }

    async fn lstat(&mut self, id: u32, path: String) -> Result<Attrs, StatusCode> {
        let files = self.files.lock().unwrap();
        let file = files.get(&path).ok_or(StatusCode::NoSuchFile)?;
        Ok(Attrs {
            id,
            attrs: FileAttributes {
                size: Some(file.len() as u64),
                permissions: Some(0o100750),
                ..Default::default()
            },
        })
    }

    async fn open(
        &mut self,
        id: u32,
        path: String,
        flags: OpenFlags,
        _attrs: FileAttributes,
    ) -> Result<Handle, StatusCode> {
        assert!(path.starts_with("/dir/.fluxterm-") && path.ends_with(".part"));
        assert!(flags.contains(OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE));
        assert!(!flags.contains(OpenFlags::TRUNCATE));
        self.files.lock().unwrap().insert(path.clone(), vec![]);
        Ok(Handle { id, handle: path })
    }

    async fn write(
        &mut self,
        id: u32,
        handle: String,
        offset: u64,
        data: Vec<u8>,
    ) -> Result<Status, StatusCode> {
        if self.fail_write {
            return Err(StatusCode::Failure);
        }
        let mut files = self.files.lock().unwrap();
        let file = files.get_mut(&handle).unwrap();
        let start = offset as usize;
        file.resize(file.len().max(start + data.len()), 0);
        file[start..start + data.len()].copy_from_slice(&data);
        Ok(ok(id))
    }

    async fn close(&mut self, id: u32, _handle: String) -> Result<Status, StatusCode> {
        Ok(ok(id))
    }

    async fn setstat(
        &mut self,
        id: u32,
        path: String,
        attrs: FileAttributes,
    ) -> Result<Status, StatusCode> {
        assert!(path.ends_with(".part"));
        assert_eq!(attrs.permissions, Some(0o750));
        Ok(ok(id))
    }

    async fn remove(&mut self, id: u32, path: String) -> Result<Status, StatusCode> {
        assert!(path.ends_with(".part"));
        self.files.lock().unwrap().remove(&path);
        Ok(ok(id))
    }

    async fn rename(&mut self, id: u32, from: String, to: String) -> Result<Status, StatusCode> {
        let mut files = self.files.lock().unwrap();
        if files.contains_key(&to) {
            return Err(StatusCode::Failure);
        }
        let data = files.remove(&from).unwrap();
        files.insert(to, data);
        Ok(ok(id))
    }

    async fn extended(
        &mut self,
        id: u32,
        request: String,
        data: Vec<u8>,
    ) -> Result<Packet, StatusCode> {
        assert_eq!(request, POSIX_RENAME);
        let (from, to): (String, String) = russh_sftp::de::from_bytes(&mut data.into()).unwrap();
        let mut files = self.files.lock().unwrap();
        let data = files.remove(&from).unwrap();
        files.insert(to, data);
        Ok(Packet::Status(ok(id)))
    }
}

/// 覆盖已有文件、创建新文件、服务端拒绝替换、写失败及中途取消均不得遗留临时文件。
#[tokio::test]
async fn only_completed_uploads_replace_the_target() {
    let local = std::env::temp_dir().join(format!("fluxterm-{}", Uuid::new_v4()));
    let contents: Vec<u8> = (0..400_000).map(|i| (i % 251) as u8).collect();
    tokio::fs::write(&local, &contents).await.unwrap();
    let destination = "/dir/数据.bin";
    for (existing, posix, fail_write, cancel) in [
        (false, false, false, false),
        (true, true, false, false),
        (true, false, false, false),
        (true, true, true, false),
        (true, true, false, true),
        (false, false, false, true),
    ] {
        let files = Files::default();
        if existing {
            files
                .lock()
                .unwrap()
                .insert(destination.into(), b"original".to_vec());
        }
        let (client, server) = tokio::io::duplex(65536);
        russh_sftp::server::run(
            server,
            Server {
                files: files.clone(),
                fail_write,
            },
        )
        .await;
        let sftp = Arc::new(RawSftpSession::new(client));
        sftp.init().await.unwrap();
        let flag = AtomicBool::new(false);
        // 编辑回传在出队时发现远端已修改或被移除，必须在创建临时文件前失败。
        let stale = upload_local_file_to_remote(
            &sftp,
            RawSftpLimits::default(),
            &local,
            destination,
            Some(crate::SftpTargetVersion {
                size: Some(99),
                mtime: None,
            }),
            &flag,
            |_| panic!("stale upload must not write"),
        )
        .await
        .unwrap_err();
        assert_eq!(stale.code, "remote_edit_conflict");
        assert_eq!(files.lock().unwrap().len(), usize::from(existing));
        let result = upload_local_file_to_remote(
            &sftp,
            RawSftpLimits {
                posix_rename: posix,
                ..Default::default()
            },
            &local,
            destination,
            existing.then_some(crate::SftpTargetVersion {
                size: Some(8),
                mtime: None,
            }),
            &flag,
            |_| flag.store(cancel, Ordering::Relaxed),
        )
        .await;
        let _ = sftp.close_session();
        let success = (!existing || posix) && !fail_write && !cancel;
        assert_eq!(result.is_ok(), success, "{result:?}");
        if cancel {
            assert_eq!(result.unwrap_err().code, "sftp_transfer_cancelled");
        }
        let files = files.lock().unwrap();
        assert_eq!(files.len(), usize::from(existing || success));
        if success {
            assert_eq!(files[destination], contents);
        } else if existing {
            assert_eq!(files[destination], b"original");
        }
    }
    tokio::fs::remove_file(local).await.unwrap();
}
