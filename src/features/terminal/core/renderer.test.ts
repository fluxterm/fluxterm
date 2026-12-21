import assert from "node:assert/strict";
import test from "node:test";
import { createTerminalRenderer } from "./renderer.ts";

/** 保留原始回调，模拟旧上下文的延迟通知。 */
class FakeAddon {
  loss = () => {};
  subscribed = false;
  disposed = 0;
  onContextLoss(listener: () => void) {
    this.loss = listener;
    this.subscribed = true;
    return {
      dispose: () => {
        this.subscribed = false;
      },
    };
  }
  dispose() {
    this.disposed++;
  }
}

/** 记录插件创建与重绘，模拟不支持 WebGL 的环境。 */
function setup(opaque = true, fail = false) {
  const instances: FakeAddon[] = [];
  let refreshes = 0;
  const renderer = createTerminalRenderer(
    FakeAddon,
    (addon) => {
      instances.push(addon);
      if (fail) throw new Error("WebGL unavailable");
    },
    () => {
      refreshes++;
    },
    opaque,
  );
  return { renderer, instances, refreshes: () => refreshes };
}

void test("仅可见且不透明时首次加载，隐藏再显示复用插件", () => {
  const { renderer, instances } = setup(false);
  renderer.setVisible(true);
  assert.equal(instances.length, 0);
  renderer.setOpaque(true);
  renderer.setVisible(false);
  renderer.setVisible(true);
  assert.equal(instances.length, 1);
  renderer.setOpaque(false);
  assert.equal(instances[0].disposed, 1);
  assert.equal(instances[0].subscribed, false);
  renderer.setVisible(false);
  renderer.setOpaque(true);
  assert.equal(instances.length, 1);
  renderer.setVisible(true);
  assert.equal(instances.length, 2);
});

void test("上下文丢失立即回退，重显后重建，迟到的旧事件无效", () => {
  const { renderer, instances, refreshes } = setup();
  renderer.setVisible(true);
  const old = instances[0];
  old.loss();
  assert.equal(renderer.webgl, false);
  assert.equal(refreshes(), 2);
  renderer.setVisible(true);
  renderer.setOpaque(true);
  assert.equal(instances.length, 1);
  renderer.setVisible(false);
  renderer.setVisible(true);
  old.loss();
  assert.equal(renderer.webgl, true);
  assert.equal(instances[1].disposed, 0);
  renderer.dispose();
  renderer.dispose();
  instances[1].loss();
  renderer.setVisible(true);
  assert.equal(instances.length, 2);
  assert.equal(instances[1].disposed, 1);
  assert.equal(instances[1].subscribed, false);
});

void test("插件初始化失败时清理残留，不随连续尺寸事件重试", () => {
  const { renderer, instances } = setup(true, true);
  renderer.setVisible(true);
  for (let n = 0; n < 100; n++) renderer.setVisible(true);
  assert.equal(instances.length, 1);
  assert.equal(instances[0].disposed, 1);
  assert.equal(renderer.webgl, false);
});
