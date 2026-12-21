/** xterm 插件先自行恢复上下文，只有它报告恢复失败时才退回默认渲染器。 */
type WebglRenderer = {
  onContextLoss: (listener: () => void) => { dispose: () => void };
  dispose: () => void;
};

/** 每个终端独立管理渲染器。只在首次可见或重新满足条件时尝试加载，避免反复争抢 GPU 上下文。 */
export function createTerminalRenderer<T extends WebglRenderer>(
  Addon: (new () => T) | null,
  load: (addon: T) => void,
  refresh: () => void,
  opaque: boolean,
) {
  let active: T | null = null;
  let subscription: { dispose: () => void } | undefined;
  let visible = false;
  let disposed = false;

  /** 先解除订阅，避免旧实例的迟到事件影响新渲染器。 */
  function release() {
    const previous = active;
    active = null;
    subscription?.dispose();
    subscription = undefined;
    previous?.dispose();
  }

  /** 激活失败也需清理 xterm 已经登记的插件。 */
  function activate() {
    if (!Addon || disposed || !opaque || !visible || active) return;
    try {
      const addon = new Addon();
      active = addon;
      load(addon);
      subscription = addon.onContextLoss(() => {
        if (active !== addon || disposed) return;
        release();
        if (visible) refresh();
      });
    } catch {
      release();
    }
    refresh();
  }

  return {
    get visible() {
      return visible;
    },
    get webgl() {
      return active !== null;
    },
    /** 隐藏时复用已创建的插件，不为尚未显示过的标签创建上下文。 */
    setVisible(next: boolean) {
      if (disposed || visible === next) return;
      visible = next;
      if (visible) activate();
    },
    /** 半透明主题需使用默认渲染器，恢复不透明时允许再次尝试 WebGL。 */
    setOpaque(next: boolean) {
      if (disposed || opaque === next) return;
      opaque = next;
      if (opaque) activate();
      else if (active) {
        release();
        if (visible) refresh();
      }
    },
    /** 在终端销毁前清理上下文监听。 */
    dispose() {
      disposed = true;
      visible = false;
      release();
    },
  };
}
