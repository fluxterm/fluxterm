//! 每个终端独立的输出窗口。以解码后的 UTF-8 字节计数，前端只回传已写完的批次位置。
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};
use tokio::sync::watch;

/// 到达高水位后不再读取下一批，允许当前批次完整发送。
const HIGH: u64 = 512 * 1024;
const LOW: u64 = HIGH / 2;
/// 累计确认间隔小于恢复水位，避免最后一小段数据不足以触发恢复。
const ACK_INTERVAL: u64 = LOW / 2;

/// 会话句柄持有发送端。关闭时唤醒在等待前端的输出任务。
#[derive(Clone)]
pub struct OutputAck {
    tx: watch::Sender<u64>,
    issued: Arc<AtomicU64>,
}

impl OutputAck {
    /// 累计位置使迟到、重复或越界的确认不会错误地释放额度。
    pub fn acknowledge(&self, offset: u64) {
        if offset > self.issued.load(Ordering::Acquire) {
            return;
        }
        self.tx.send_if_modified(|current| {
            if offset <= *current {
                return false;
            }
            *current = offset;
            true
        });
    }
}

/// 单个输出生产者独占，等待额度时不占用会话表锁。
pub struct OutputWindow {
    rx: watch::Receiver<u64>,
    issued: Arc<AtomicU64>,
    sent: u64,
    paused: bool,
}

impl OutputWindow {
    /// 位置从零开始，重连得到新窗口，不继承旧会话的进度。
    pub fn open() -> (OutputAck, Self) {
        let (tx, rx) = watch::channel(0);
        let issued = Arc::new(AtomicU64::new(0));
        (
            OutputAck {
                tx,
                issued: issued.clone(),
            },
            Self {
                rx,
                issued,
                sent: 0,
                paused: false,
            },
        )
    }

    /// 记录本批长度，只在跨过确认间隔时请求前端响应，避免逐键往返。
    pub fn record(&mut self, bytes: usize) -> Option<u64> {
        self.sent += bytes as u64;
        self.paused = self.sent - *self.rx.borrow() >= HIGH;
        if self.sent - self.issued.load(Ordering::Relaxed) < ACK_INTERVAL && !self.paused {
            return None;
        }
        self.issued.store(self.sent, Ordering::Release);
        Some(self.sent)
    }

    /// 暂停后需明确等到低水位，不能因少量确认就反复启停。
    pub fn paused(&self) -> bool {
        self.paused
    }

    /// 返回 false 表示会话句柄已释放。等待可以被 SSH 控制命令中断并再次进入。
    pub async fn resume(&mut self) -> bool {
        let target = self.sent.saturating_sub(LOW);
        if self
            .rx
            .wait_for(|position| *position >= target)
            .await
            .is_err()
        {
            return false;
        }
        self.paused = false;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::{Duration, timeout};

    #[tokio::test]
    async fn cumulative_ack_resumes_only_below_low_watermark() {
        let (ack, mut window) = OutputWindow::open();
        let mut marks = vec![];
        for _ in 0..8 {
            marks.extend(window.record(65536));
        }
        assert_eq!(marks, vec![131072, 262144, 393216, 524288]);
        assert!(window.paused());
        ack.acknowledge(HIGH + 1);
        ack.acknowledge(marks[0]);
        assert!(
            timeout(Duration::from_millis(10), window.resume())
                .await
                .is_err()
        );
        assert!(window.paused());
        ack.acknowledge(marks[1]);
        ack.acknowledge(marks[0]);
        assert!(
            timeout(Duration::from_secs(1), window.resume())
                .await
                .unwrap()
        );
        assert!(!window.paused());
        window.record(65536);
        assert!(!window.paused());
    }

    #[tokio::test]
    async fn closing_a_stalled_session_releases_its_producer() {
        let (ack, mut window) = OutputWindow::open();
        window.record(HIGH as usize);
        drop(ack);
        assert!(!window.resume().await);
    }

    #[tokio::test]
    async fn uneven_batches_always_have_a_reachable_ack() {
        let (ack, mut window) = OutputWindow::open();
        for n in 1..=1500 {
            let mark = window.record(n * 7919 % 98304 + 1);
            if window.paused() {
                ack.acknowledge(mark.unwrap());
                assert!(window.resume().await);
            }
        }
    }
}
