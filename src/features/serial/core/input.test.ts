import assert from "node:assert/strict";
import test from "node:test";
import type { SerialMonitorRecord } from "@/types";
import {
  acceptsTerminalInput,
  normalizeSerialText,
  parseSerialHex,
  serialEnterData,
} from "./input.ts";
import { limitSerialRecords, reconnectSerialRecords } from "./monitor.ts";

void test("普通终端命令只允许发给本地 Shell 和 SSH", () => {
  assert.equal(acceptsTerminalInput("ssh"), true);
  assert.equal(acceptsTerminalInput("localShell"), true);
  assert.equal(acceptsTerminalInput("serial"), false);
  assert.equal(acceptsTerminalInput(null), false);
});

void test("不追加时回车不发字节、粘贴保留原文，其他模式不重复转换 CRLF", () => {
  for (const [ending, expected] of [
    ["none", ""],
    ["lf", "\n"],
    ["cr", "\r"],
    ["crlf", "\r\n"],
  ] as const) {
    assert.equal(serialEnterData(ending), expected);
    assert.equal(
      normalizeSerialText("A\r\nB\nC\rD", ending),
      ending === "none" ? "A\r\nB\nC\rD" : ["A", "B", "C", "D"].join(expected),
    );
  }
});

void test("非法或不完整 HEX 粘贴整段拒绝，不能拼接上次的残留半字节", () => {
  for (const value of [
    "01 0G 02",
    "01 2",
    "0x",
    "01 0xF",
    "A B",
    "00,12",
    "0x0x01",
    "FF0x01",
  ]) {
    assert.equal(parseSerialHex(value, "", true), null);
  }
  assert.equal(parseSerialHex("FF", "A", true), null);
  assert.equal(parseSerialHex("G", "0", false), null);
  assert.equal(parseSerialHex(" ", "A", false), null);
});

void test("HEX 逐键与粘贴识别相同的 0x 前缀、空白和连续字节", () => {
  const source = "0xFF 0X0a\t0103 00";
  const bytes: number[] = [];
  let pending = "";
  for (const digit of source) {
    const result = parseSerialHex(digit, pending, false);
    assert.ok(result);
    bytes.push(...result.bytes);
    pending = result.pending;
  }
  assert.deepEqual(bytes, [255, 10, 1, 3, 0]);
  assert.equal(pending, "");
  assert.deepEqual(parseSerialHex(source, "", true), { bytes, pending });
});

void test("重连合并旧记录和新连接提前到达的字节，分隔标记不占用字节配额", () => {
  const old: SerialMonitorRecord = {
    sessionId: "old",
    id: "1",
    timestamp: 10,
    direction: "tx",
    data: [1, 2],
  };
  const early: SerialMonitorRecord = {
    sessionId: "new",
    id: "2",
    timestamp: 15,
    direction: "rx",
    data: [3],
  };
  const current = { old: [old], new: [early], other: [old] };
  const result = reconnectSerialRecords(current, "old", "new", 20, 3);
  assert.equal(result.old, undefined);
  assert.equal(result.other, current.other);
  assert.deepEqual(
    result.new.map((record) => record.direction),
    ["tx", "reconnect", "rx"],
  );
  assert.equal(result.new[1].timestamp, 15);
  assert.deepEqual(
    result.new.flatMap((record) => record.data),
    [1, 2, 3],
  );
  assert.deepEqual(limitSerialRecords(result.new, 2), result.new.slice(1));
  assert.deepEqual(current.old, [old]);
});
