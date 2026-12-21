import assert from "node:assert/strict";
import test from "node:test";
import { TERMINAL_PROMPT_MAX_CHARS } from "./constants.ts";
import {
  scanPromptOutput,
  type PromptMatch,
  type PromptParseState,
} from "./promptParser.ts";

/** 按真实写入边界逐批喂入同一个会话。 */
function collect(...chunks: string[]) {
  const state: PromptParseState = { carry: "", skipping: false };
  const matches: PromptMatch[] = [];
  for (const data of chunks)
    scanPromptOutput(state, data, (match) => matches.push(match));
  return { matches, state };
}

void test("普通深层文件路径和无效 CMD 候选不会触发目录同步", () => {
  const path = "C:\\" + "folder\\".repeat(128) + "build.log";
  const { matches } = collect(
    (path + "\r\n" + path + "|error>\n").repeat(100),
    path + "> ",
  );
  assert.deepEqual(matches, [
    { username: null, path, source: "cmd", unsupported: false },
  ]);
});

void test("识别盘符根目录、带空格的目录、UNC 和分批 CMD 提示符", () => {
  const { matches } = collect(
    "C:\\>\r\nD:\\Program ",
    "Files> \r\\\\server\\share\\我的 文件> ",
  );
  assert.deepEqual(
    matches.map((m) => m.path),
    ["C:\\", "D:\\Program Files", "\\\\server\\share\\我的 文件"],
  );
});

void test("跨批次颜色和 OSC 序列不干扰 Bash 用户与路径识别", () => {
  const { matches } = collect(
    "\x1b]0;title ",
    "ignored\x07\x1b[3",
    "2muser@host:~/project$\x1b[0m \r\n/var/log# ",
  );
  assert.deepEqual(
    matches.map((m) => [m.username, m.path]),
    [
      ["user", "~/project"],
      [null, "/var/log"],
    ],
  );
});

void test("普通日志不会误报不支持的提示符", () => {
  const { matches } = collect("status=100%\r\nhello\r\nuser@host:relative% ");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].unsupported, true);
});

void test("超长单行跳过到下一次换行，保留正常行和后续提示符", () => {
  const state = { carry: "", skipping: false };
  const paths: (string | null)[] = [];
  const visit = (match: { path: string | null }) => paths.push(match.path);
  scanPromptOutput(state, "x".repeat(TERMINAL_PROMPT_MAX_CHARS), visit);
  assert.equal(state.carry.length, TERMINAL_PROMPT_MAX_CHARS);
  const batch = "x".repeat(65536);
  for (let n = 0; n < 64; n++) {
    scanPromptOutput(state, batch, visit);
    assert.equal(state.carry.length, 0);
    assert.equal(state.skipping, true);
  }
  scanPromptOutput(state, " /invalid$ \r\nuser@host:/real$ ", visit);
  assert.deepEqual(paths, ["/real"]);
  assert.equal(state.skipping, false);
});
