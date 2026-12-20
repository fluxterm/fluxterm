/** 覆盖前端日志正文和不可信错误边界。 */
import assert from "node:assert/strict";
import test from "node:test";
import { formatLogMessage } from "./record.ts";

void test("only the module and readable message go to the plugin", () => {
  assert.equal(
    formatLogMessage("app", "Update installed"),
    "[app] Update installed",
  );
});

void test("details are classified without copying credentials, paths or commands", () => {
  assert.equal(
    formatLogMessage(
      "config",
      "Failed to save settings",
      "Permission denied: /home/alice/key",
    ),
    "[config] Failed to save settings: Permission denied",
  );
  assert.equal(
    formatLogMessage("ui", "Search failed", "token=secret\nWARN fake"),
    "[ui] Search failed",
  );
});

void test("control characters cannot forge another log line", () => {
  assert.equal(
    formatLogMessage("bad\nmodule", "Test\nline\u2028end"),
    "[ui] Test line end",
  );
});
