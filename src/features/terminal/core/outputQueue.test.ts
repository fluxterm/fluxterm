import assert from "node:assert/strict";
import test from "node:test";
import { createOutputQueue } from "./outputQueue.ts";
import {
  TERMINAL_OUTPUT_ACK_RETRY_MS,
  TERMINAL_OUTPUT_WRITE_BATCH_CHARS,
} from "./constants.ts";

/** 手动推进 xterm 回调，观察每个完整批次对应的消费位置。 */
function setup(send?: (offset: number) => Promise<void>) {
  const writes: string[] = [];
  const done: Array<() => void> = [];
  const marks: number[] = [];
  const parsed: string[] = [];
  const queue = createOutputQueue({
    write(data, cb) {
      writes.push(data);
      done.push(cb);
    },
    parsed(data) {
      parsed.push(data);
    },
    acknowledge(offset) {
      marks.push(offset);
      return send?.(offset) ?? Promise.resolve();
    },
  });
  return {
    writes,
    marks,
    queue,
    parsed,
    finish: async () => {
      const cb = done.shift();
      assert.ok(cb);
      cb();
      await Promise.resolve();
    },
  };
}

void test("跨批次代理对保留完整，直到最后一段解析完成才归还额度", async () => {
  const { writes, marks, queue, parsed, finish } = setup();
  const prefix = "中".repeat(TERMINAL_OUTPUT_WRITE_BATCH_CHARS - 1);
  const data = prefix + "🚀end";
  queue.push(data, Buffer.byteLength(data));
  assert.deepEqual(writes, [prefix]);
  await finish();
  assert.deepEqual(marks, []);
  assert.equal(writes[1], "🚀end");
  await finish();
  assert.deepEqual(marks, [Buffer.byteLength(data)]);
  assert.equal(parsed.join(""), data);
});

void test("积压的多个完整事件可以合并，部分消费的事件不提前确认", async () => {
  const { queue, finish, marks, writes } = setup();
  queue.push("start", null);
  queue.push("a", 10);
  queue.push("b", 20);
  queue.push("c".repeat(TERMINAL_OUTPUT_WRITE_BATCH_CHARS), 200000);
  assert.equal(writes.length, 1);
  await finish();
  await finish();
  assert.deepEqual(marks, [20]);
  await finish();
  assert.deepEqual(marks, [20, 200000]);
  assert.equal(
    writes.join(""),
    "startab" + "c".repeat(TERMINAL_OUTPUT_WRITE_BATCH_CHARS),
  );
});

void test("确认阻塞不阻塞后续写入，恢复后仅补发最新位置", async () => {
  const pending = Promise.withResolvers<void>();
  const { queue, finish, marks } = setup(() => pending.promise);
  for (const n of [1, 2, 3]) {
    queue.push("a", n);
    await finish();
  }
  assert.deepEqual(marks, [1]);
  pending.resolve();
  await Promise.resolve();
  assert.deepEqual(marks, [1, 3]);
});

void test("临时失败重试最后一次确认，关闭后不再发起重试", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { queue, finish, marks } = setup(() =>
    Promise.reject(new Error("offline")),
  );
  queue.push("a", 100);
  await finish();
  t.mock.timers.tick(TERMINAL_OUTPUT_ACK_RETRY_MS);
  assert.deepEqual(marks, [100, 100]);
  await Promise.resolve();
  queue.dispose();
  t.mock.timers.tick(TERMINAL_OUTPUT_ACK_RETRY_MS);
  assert.deepEqual(marks, [100, 100]);
});

void test("卸载后忽略迟到的写入回调和已排队内容", async () => {
  const { queue, marks, parsed, finish, writes } = setup();
  queue.push("old", 1);
  queue.push("pending", 2);
  queue.dispose();
  await finish();
  assert.deepEqual(writes, ["old"]);
  assert.deepEqual(marks, []);
  assert.deepEqual(parsed, []);
});
