/** 验证目录导航的并发顺序和错误分类。 */
import assert from "node:assert/strict";
import test from "node:test";
import { DirectoryRequests, directoryFailure } from "./directoryRequests.ts";

void test("旧的主目录响应不能覆盖新导航，其他会话不受影响", () => {
  const requests = new DirectoryRequests();
  const home = requests.begin("a");
  const other = requests.begin("b");
  const next = requests.begin("a");
  assert.equal(home(), false);
  assert.equal(other(), true);
  assert.equal(next(), true);
});

void test("关闭后重新打开同一会话，旧请求仍然失效", () => {
  const requests = new DirectoryRequests();
  const old = requests.begin("a");
  requests.invalidate("a");
  assert.equal(old(), false);
  const reopened = requests.begin("a");
  assert.equal(old(), false);
  assert.equal(reopened(), true);
});

void test("初始化超时、通道失败和普通错误均可重试", () => {
  for (const code of [
    "sftp_init_timeout",
    "sftp_init_failed",
    "sftp_list_failed",
  ]) {
    assert.equal(directoryFailure({ code }), "failed");
  }
  assert.equal(directoryFailure(null), "failed");
  assert.equal(
    directoryFailure({ code: "sftp_subsystem_rejected" }),
    "unsupported",
  );
});
