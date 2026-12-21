//! 回环 SSH 测试：前端暂停确认时，保持 PTY 输入、尺寸变更和主动断开可用。
use fluxterm_engine::{Engine, EngineEvent, JumpHostSpec, TerminalSize};
use russh::{Channel, ChannelId, keys::ssh_key::private::Ed25519Keypair, server};
use std::{sync::Arc, time::Duration};
use tokio::{net::TcpListener, sync::mpsc, time::timeout};
use uuid::Uuid;

/// 一次性本地服务，只产生确定的测试字节，不启动真实 Shell。
struct TestServer {
    password: String,
    controls: mpsc::UnboundedSender<&'static str>,
}

impl server::Handler for TestServer {
    type Error = russh::Error;

    async fn auth_password(
        &mut self,
        _: &str,
        password: &str,
    ) -> Result<server::Auth, Self::Error> {
        Ok(if password == self.password {
            server::Auth::Accept
        } else {
            server::Auth::reject()
        })
    }

    async fn channel_open_session(
        &mut self,
        _: Channel<server::Msg>,
        reply: server::ChannelOpenHandle,
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }

    async fn shell_request(
        &mut self,
        id: ChannelId,
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(id)?;
        for n in 0..48 {
            session.data(id, vec![b'A' + n; 32768])?;
        }
        Ok(())
    }

    async fn data(
        &mut self,
        _: ChannelId,
        data: &[u8],
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        assert_eq!(data, [3]);
        self.controls.send("interrupt").unwrap();
        Ok(())
    }

    async fn window_change_request(
        &mut self,
        _: ChannelId,
        cols: u32,
        rows: u32,
        _: u32,
        _: u32,
        _: &mut server::Session,
    ) -> Result<(), Self::Error> {
        assert_eq!((cols, rows), (132, 40));
        self.controls.send("resize").unwrap();
        Ok(())
    }
}

/// 从真实引擎事件中读取一个窗口，验证前后字节连续且高水位后停止投递。
async fn read_window(events: &mut mpsc::UnboundedReceiver<EngineEvent>, start: u64) -> u64 {
    let mut consumed = start;
    loop {
        match events.recv().await.unwrap() {
            EngineEvent::TerminalOutput {
                data, ack_offset, ..
            } => {
                for byte in data.bytes() {
                    assert_eq!(byte, b'A' + (consumed / 32768) as u8);
                    consumed += 1;
                }
                if consumed - start >= 512 * 1024 {
                    assert_eq!(ack_offset, Some(consumed));
                    assert!(
                        timeout(Duration::from_millis(70), events.recv())
                            .await
                            .is_err()
                    );
                    return consumed;
                }
            }
            EngineEvent::SessionStatus {
                error: Some(err), ..
            } => panic!("{err:?}"),
            EngineEvent::TerminalExit { .. } => panic!("unexpected exit"),
            _ => {}
        }
    }
}

#[test]
fn ssh_control_while_output_paused() {
    let engine = Engine::new();
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime.block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let password = Uuid::new_v4().to_string();
        let profile = serde_json::from_value(serde_json::json!({
            "id":"test","name":"loopback","host":"127.0.0.1","port":port,
            "username":"test","authType":"password","passwordRef":password
        }))
        .unwrap();
        let (controls, mut received) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut seed = [0; 32];
            for part in seed.chunks_mut(16) {
                part.copy_from_slice(Uuid::new_v4().as_bytes());
            }
            let config = server::Config {
                keys: vec![Ed25519Keypair::from_seed(&seed).into()],
                ..Default::default()
            };
            let server = TestServer { password, controls };
            let connection = server::run_stream(Arc::new(config), socket, server)
                .await
                .unwrap();
            let _ = connection.await;
        });
        let (tx, mut events) = mpsc::unbounded_channel();
        let id = engine
            .connect(
                profile,
                None,
                JumpHostSpec::default(),
                TerminalSize { cols: 80, rows: 24 },
                Arc::new(move |event| {
                    let _ = tx.send(event);
                }),
            )
            .unwrap()
            .session_id;
        timeout(Duration::from_secs(10), async {
            let offset = read_window(&mut events, 0).await;
            engine.write(&id, vec![3]).unwrap();
            engine.resize(&id, 132, 40).unwrap();
            assert_eq!(received.recv().await, Some("interrupt"));
            assert_eq!(received.recv().await, Some("resize"));
            assert!(engine.acknowledge_output(&id, offset));
            read_window(&mut events, offset).await;
            engine.disconnect(&id).unwrap();
            assert!(matches!(
                events.recv().await,
                Some(EngineEvent::TerminalExit { .. })
            ));
        })
        .await
        .unwrap();
    });
}
