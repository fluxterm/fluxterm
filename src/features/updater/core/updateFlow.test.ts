import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createUpdateFlow,
  type UpdateState,
  type UpdateTask,
  type Progress,
} from "./updateFlow.ts";

/** 手动控制网络请求的完成顺序。 */
function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: () => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** 模拟主窗口持有的原生任务，弹窗重开只读取最后的快照。 */
function setup() {
  const checks = [pending<UpdateTask | null>(), pending<UpdateTask | null>()];
  const downloads = [pending<boolean>(), pending<boolean>()];
  const reports: Array<(p: Progress) => void> = [];
  const messages: string[] = [];
  const calls = { check: 0, install: 0, close: 0, restart: 0, cancel: 0 };
  let state: UpdateState = { status: "idle" };
  const task: UpdateTask = {
    download: (attempt, report) => {
      reports.push(report);
      return downloads[attempt - 1].promise;
    },
    cancel: (id) => {
      calls.cancel = id;
      return Promise.resolve();
    },
    install: () => {
      calls.install++;
      return Promise.resolve();
    },
    close: () => {
      calls.close++;
      return Promise.resolve();
    },
  };
  const flow = createUpdateFlow({
    check: () => checks[calls.check++].promise,
    restart: () => {
      calls.restart++;
      return Promise.reject(Error("restart"));
    },
    publish: (value) => {
      state = value;
    },
    notify: (_, key) => messages.push(key),
  });
  return {
    flow,
    checks,
    downloads,
    reports,
    messages,
    calls,
    task,
    read: () => state,
  };
}

void test("检查互斥，失败后可重试，旧视图无法启动下载", async () => {
  const { flow, checks, calls, read, messages, task } = setup();
  const first = flow.trigger("idle");
  await flow.trigger("idle");
  await flow.trigger(read().status);
  assert.equal(read().status, "checking");
  assert.equal(calls.check, 1);
  checks[0].reject();
  await first;
  assert.deepEqual(messages, ["about.updateCheckFailedToast"]);
  checks[1].resolve(task);
  await flow.trigger("check-failed");
  await flow.trigger("check-failed");
  assert.equal(read().status, "available");
  flow.dispose();
  assert.equal(calls.close, 1);
});

void test("未知总量、取消、旧进度晚到和验签后等待安装", async () => {
  const { flow, checks, downloads, reports, calls, read, task, messages } =
    setup();
  checks[0].resolve(task);
  await flow.trigger("idle");
  const first = flow.trigger("available");
  reports[0]({ phase: "downloading", received: 85, total: null });
  assert.equal(read().progress?.received, 85);
  await flow.cancel();
  assert.equal(read().status, "cancelling");
  assert.equal(calls.cancel, 1);
  downloads[0].resolve(false);
  await first;
  const second = flow.trigger("available");
  reports[0]({ phase: "verifying" });
  assert.equal(read().status, "downloading");
  reports[1]({ phase: "verifying" });
  assert.equal(read().status, "verifying");
  downloads[1].resolve(true);
  await second;
  await flow.trigger("available");
  assert.equal(read().status, "ready");
  assert.equal(calls.install, 0);
  assert.deepEqual(messages, ["about.updateReadyToast"]);
  task.install = () => {
    return Promise.reject(Error("install"));
  };
  await flow.trigger("ready");
  assert.equal(read().status, "install-failed");
  assert.equal(calls.close, 0);
  task.install = () => {
    calls.install++;
    return Promise.resolve();
  };
  await flow.trigger("install-failed");
  await flow.trigger("restart-failed");
  assert.equal(calls.install, 1);
  assert.equal(calls.restart, 2);
  assert.equal(calls.close, 1);
  assert.equal(read().status, "restart-failed");
});

void test("后台下载与验签失败分别发送翻译键，重试复用同一版本", async () => {
  const { flow, checks, downloads, reports, calls, messages, task } = setup();
  checks[0].resolve(task);
  await flow.trigger("idle");
  const first = flow.trigger("available");
  downloads[0].reject();
  await first;
  const second = flow.trigger("download-failed");
  reports[1]({ phase: "verifying" });
  downloads[1].reject();
  await second;
  assert.equal(calls.check, 1);
  assert.deepEqual(messages, [
    "about.downloadFailedToast",
    "about.verifyFailedToast",
  ]);
  checks[1].resolve(null);
  await flow.recheck();
  assert.equal(calls.close, 1);
  assert.equal(calls.check, 2);
  assert.equal(messages.at(-1), "about.updateCheckUpToDateToast");
  flow.dispose();
});

void test("窗口卸载后释放迟到的检查结果", async () => {
  const { flow, checks, task, calls, messages } = setup();
  const result = flow.trigger("idle");
  flow.dispose();
  checks[0].resolve(task);
  await result;
  assert.equal(calls.close, 1);
  assert.deepEqual(messages, []);
});
