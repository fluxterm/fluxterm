import assert from "node:assert/strict";
import test from "node:test";
import type { SftpProgress } from "../../../types.ts";
import {
  isTransferRecord,
  legacyTransferRecords,
  recentTransfers,
  transferRecord,
} from "./transferHistory.ts";
import {
  formatTransferDuration,
  getSftpTransferKey,
  resolveTransferProgress,
  selectRunningSftpTransfers,
  summarizeTransfers,
  syncRunningSftpTransfer,
  type RunningSftpTransfers,
} from "./transferState.ts";

/** 构造传输状态测试使用的最小进度快照。 */
function createProgress(overrides: Partial<SftpProgress> = {}): SftpProgress {
  return {
    sessionId: "session-a",
    transferId: "transfer-a",
    op: "upload",
    kind: "file",
    path: "/tmp/a.txt",
    displayName: "a.txt",
    itemLabel: "1 item",
    transferred: 0,
    bytesPerSecond: null,
    durationMs: null,
    scanning: false,
    total: 100,
    completedItems: 0,
    totalItems: 1,
    status: "running",
    failedItems: 0,
    ...overrides,
  };
}

void test("扫描期间不使用动态总量，扫描结束后按稳定总量估算剩余时间", () => {
  const progress = createProgress({
    kind: "directory",
    scanning: true,
    transferred: 80,
    total: 80,
    bytesPerSecond: 30,
  });
  assert.deepEqual(resolveTransferProgress(progress), {
    percent: null,
    remainingSeconds: null,
  });
  assert.deepEqual(
    resolveTransferProgress({ ...progress, total: 200, scanning: false }),
    {
      percent: 40,
      remainingSeconds: 4,
    },
  );
});

void test("速度未知、停滞、部分失败或字节已传完时隐藏预计时间", () => {
  const progress = createProgress({ transferred: 50, bytesPerSecond: 12 });
  assert.equal(resolveTransferProgress(progress).remainingSeconds, 5);
  for (const changes of [
    { bytesPerSecond: null },
    { bytesPerSecond: 0 },
    { failedItems: 1 },
    { transferred: 100 },
    { total: null },
  ]) {
    assert.equal(
      resolveTransferProgress({ ...progress, ...changes }).remainingSeconds,
      null,
    );
  }
});

void test("总字节未知的批量任务回退到项目进度，单文件保持动态进度", () => {
  const progress = createProgress({
    kind: "batch",
    total: null,
    completedItems: 1,
    totalItems: 4,
  });
  assert.deepEqual(resolveTransferProgress(progress), {
    percent: 25,
    remainingSeconds: null,
  });
  assert.equal(
    resolveTransferProgress(createProgress({ total: null })).percent,
    null,
  );
});

void test("预计时长跨分钟、小时或天数时保持可读", () => {
  assert.equal(formatTransferDuration(7), "00:07");
  assert.equal(formatTransferDuration(75), "01:15");
  assert.equal(formatTransferDuration(3600), "01:00:00");
  assert.equal(formatTransferDuration(90000), "25:00:00");
});

void test("同毫秒入队按到达顺序展示，转为运行时更新开始时间", () => {
  let state: RunningSftpTransfers = {};
  for (const id of ["z", "a"]) {
    state = syncRunningSftpTransfer(
      state,
      createProgress({ transferId: id, status: "queued" }),
      100,
    );
  }
  state = syncRunningSftpTransfer(
    state,
    createProgress({ sessionId: "other", transferId: "b" }),
    50,
  );
  assert.deepEqual(
    selectRunningSftpTransfers(state).map((t) => t.progress.transferId),
    ["b", "z", "a"],
  );
  state = syncRunningSftpTransfer(
    state,
    createProgress({ transferId: "z" }),
    5000,
  );
  state = syncRunningSftpTransfer(
    state,
    createProgress({ transferId: "a", status: "cancelled" }),
    5100,
  );
  assert.equal(selectRunningSftpTransfers(state)[0].startedAt, 5000);
  assert.equal(Object.keys(state).length, 2);
});

void test("状态栏按方向汇总活动速度，排队、未知和停滞不混淆", () => {
  const tasks = [
    createProgress({ bytesPerSecond: 100 }),
    createProgress({ sessionId: "b", bytesPerSecond: 250 }),
    createProgress({ status: "queued", bytesPerSecond: 500 }),
    createProgress({ op: "download", bytesPerSecond: 0 }),
  ].map((progress) => ({ progress, startedAt: 0 }));
  assert.deepEqual(summarizeTransfers(tasks), {
    upload: { count: 2, rate: 350 },
    download: { count: 1, rate: 0 },
    queued: 1,
  });
  assert.equal(
    summarizeTransfers([{ progress: createProgress(), startedAt: 1 }]).upload
      .rate,
    null,
  );
});

void test("只保存终态，重复回执合并，同名跨会话任务独立且记录数受限", () => {
  assert.equal(transferRecord(createProgress(), null), null);
  assert.equal(
    transferRecord(createProgress({ status: "queued" }), null),
    null,
  );
  const a = transferRecord(createProgress({ status: "cancelled" }), null, 1);
  const b = transferRecord(
    createProgress({
      sessionId: "b",
      status: "success",
      durationMs: 2000,
      transferred: 100,
    }),
    "profile",
    2,
  );
  assert.ok(a && b);
  assert.equal(a.durationMs, null);
  assert.equal(b.durationMs, 2000);
  assert.deepEqual(recentTransfers([b, b, a], 2), [b, a]);
  assert.deepEqual(recentTransfers([b, a], 1), [b]);
  assert.equal("path" in b, false);
  assert.equal(isTransferRecord(JSON.parse(JSON.stringify(b))), true);
  assert.equal(isTransferRecord({ ...b, status: "queued" }), false);
  assert.equal(isTransferRecord({ ...b, durationMs: -1 }), false);
});

void test("旧版事件仅迁移最终记录，缺失的速度和耗时不推算", () => {
  const event = {
    id: "old",
    timestamp: 1,
    scope: "sftp",
    level: "success",
    type: "sftp.upload.success",
    titleKey: "log.event.uploadDone",
    vars: { name: "a.txt" },
  } as const;
  const migrated = legacyTransferRecords([
    { ...event, status: "success" },
    { ...event, status: "started", type: "sftp.upload.started" },
  ]);
  assert.equal(migrated.length, 1);
  assert.equal(migrated[0].durationMs, null);
  assert.equal(migrated[0].transferred, null);
});

void test("不同会话的运行任务互不覆盖", () => {
  let state: RunningSftpTransfers = {};
  state = syncRunningSftpTransfer(state, createProgress(), 100);
  state = syncRunningSftpTransfer(
    state,
    createProgress({ sessionId: "session-b" }),
    200,
  );

  assert.equal(Object.keys(state).length, 2);
  assert.equal(
    state[getSftpTransferKey("session-a", "transfer-a")]?.progress.sessionId,
    "session-a",
  );
  assert.equal(
    state[getSftpTransferKey("session-b", "transfer-a")]?.progress.sessionId,
    "session-b",
  );
});

void test("同一会话的不同 transferId 可以并存", () => {
  let state: RunningSftpTransfers = {};
  state = syncRunningSftpTransfer(state, createProgress(), 100);
  state = syncRunningSftpTransfer(
    state,
    createProgress({ transferId: "transfer-b", displayName: "b.txt" }),
    200,
  );

  assert.equal(
    state[getSftpTransferKey("session-a", "transfer-a")]?.progress.displayName,
    "a.txt",
  );
  assert.equal(
    state[getSftpTransferKey("session-a", "transfer-b")]?.progress.displayName,
    "b.txt",
  );
});

void test("进度更新只修改目标任务并保留开始时间", () => {
  let state: RunningSftpTransfers = {};
  state = syncRunningSftpTransfer(state, createProgress(), 100);
  state = syncRunningSftpTransfer(
    state,
    createProgress({ transferred: 50 }),
    300,
  );

  const task = state[getSftpTransferKey("session-a", "transfer-a")];
  assert.equal(task?.startedAt, 100);
  assert.equal(task?.progress.transferred, 50);
});

void test("终态事件只移除对应任务", () => {
  let state: RunningSftpTransfers = {};
  state = syncRunningSftpTransfer(state, createProgress(), 100);
  state = syncRunningSftpTransfer(
    state,
    createProgress({ sessionId: "session-b" }),
    200,
  );
  state = syncRunningSftpTransfer(
    state,
    createProgress({ status: "success", transferred: 100 }),
    300,
  );

  assert.deepEqual(Object.keys(state), [
    getSftpTransferKey("session-b", "transfer-a"),
  ]);
});

void test("活动任务按开始时间倒序排列", () => {
  let state: RunningSftpTransfers = {};
  state = syncRunningSftpTransfer(state, createProgress(), 100);
  state = syncRunningSftpTransfer(
    state,
    createProgress({ sessionId: "session-b", transferId: "transfer-b" }),
    200,
  );

  assert.deepEqual(
    selectRunningSftpTransfers(state).map((item) => item.progress.transferId),
    ["transfer-b", "transfer-a"],
  );
});
