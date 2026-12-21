/** 单会话输出队列。确认位置属于完整事件，不能按 JS 字符数折算。 */
import {
  TERMINAL_OUTPUT_ACK_RETRY_MS,
  TERMINAL_OUTPUT_WRITE_BATCH_CHARS,
} from "./constants.ts";

type Chunk = { data: string; ackOffset: number | null };
type OutputConsumer = {
  write: (data: string, done: () => void) => void;
  parsed: (data: string, drained: boolean) => void;
  acknowledge: (offset: number) => Promise<void>;
};

/** 按批次串行写入，xterm 完成解析后才允许后端归还额度。 */
export function createOutputQueue({
  write,
  parsed,
  acknowledge,
}: OutputConsumer) {
  const chunks: Chunk[] = [];
  let pending = false;
  let disposed = false;
  let latest = 0;
  let sending = false;
  let retry: ReturnType<typeof setTimeout> | undefined;

  /** 每个会话最多保留一个在途确认。失败时只重试最新累计位置。 */
  async function flushAck() {
    if (disposed || sending || !latest) return;
    clearTimeout(retry);
    sending = true;
    const offset = latest;
    try {
      await acknowledge(offset);
      if (latest === offset) latest = 0;
    } catch {
      if (!disposed)
        retry = setTimeout(() => {
          void flushAck();
        }, TERMINAL_OUTPUT_ACK_RETRY_MS);
      return;
    } finally {
      sending = false;
    }
    if (latest) void flushAck();
  }

  /** 单批不拆代理对；若跨过多个完整事件，仅需确认最后一个。 */
  function drain() {
    if (disposed || !chunks.length) return;
    pending = true;
    let batch = "";
    let mark = 0;
    while (chunks.length && batch.length < TERMINAL_OUTPUT_WRITE_BATCH_CHARS) {
      const chunk = chunks[0];
      let take = Math.min(
        chunk.data.length,
        TERMINAL_OUTPUT_WRITE_BATCH_CHARS - batch.length,
      );
      if (
        take < chunk.data.length &&
        /[\uD800-\uDBFF]/.test(chunk.data[take - 1]) &&
        /[\uDC00-\uDFFF]/.test(chunk.data[take])
      )
        take--;
      if (!take) break;
      batch += chunk.data.slice(0, take);
      if (take < chunk.data.length) {
        chunk.data = chunk.data.slice(take);
        break;
      }
      if (chunk.ackOffset) mark = chunk.ackOffset;
      chunks.shift();
    }
    write(batch, () => {
      if (disposed) return;
      try {
        parsed(batch, chunks.length === 0);
      } finally {
        if (mark) {
          latest = mark;
          void flushAck();
        }
        // 离开当前 xterm 回调栈后再提交，让 xterm 自身负责下一轮任务调度。
        if (chunks.length) queueMicrotask(drain);
        else pending = false;
      }
    });
  }

  return {
    /** 未完成的批次继续排队，不跳过隐藏标签的屏幕内容。 */
    push(data: string, ackOffset: number | null) {
      if (disposed || !data) return;
      chunks.push({ data, ackOffset });
      if (!pending) drain();
    },
    /** 关闭会话时终止重试，忽略仍在途的 xterm 回调。 */
    dispose() {
      disposed = true;
      clearTimeout(retry);
      chunks.length = 0;
    },
  };
}
