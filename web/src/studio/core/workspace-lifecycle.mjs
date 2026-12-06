// 工作区生命周期容器：集中管理监听器、计时器、AbortController 与临时 URL。
// scope 用于页面级资源隔离：父工作区销毁时级联取消，页面 controller 自己
// dispose 时不会影响其它页面。
export function createWorkspaceLifecycle(parentSignal) {
  const controller = new AbortController();
  const intervals = new Set();
  const timeouts = new Set();
  const objectUrls = new Set();
  const cleanups = new Set();
  const childScopes = new Set();
  const listeners = new Set();
  let disposed = false;
  let removeParentAbort;
  let parentAlreadyAborted = false;

  if (parentSignal) {
    if (parentSignal.aborted) {
      parentAlreadyAborted = true;
    }
    else {
      const abortFromParent = () => dispose(parentSignal.reason);
      parentSignal.addEventListener("abort", abortFromParent, { once: true });
      removeParentAbort = () => parentSignal.removeEventListener("abort", abortFromParent);
    }
  }

  function assertActive() {
    if (disposed) throw new Error("工作区生命周期已销毁");
  }

  function listen(target, type, listener, options = {}) {
    assertActive();
    if (!target?.addEventListener) throw new TypeError("监听目标无效");
    const settings = typeof options === "boolean" ? { capture: options } : options;
    target.addEventListener(type, listener, settings);
    const unlisten = () => {
      if (!listeners.delete(unlisten)) return;
      target.removeEventListener(type, listener, settings);
    };
    listeners.add(unlisten);
    return unlisten;
  }

  function interval(callback, delay) {
    assertActive();
    const timer = setInterval(callback, delay);
    intervals.add(timer);
    return () => {
      clearInterval(timer);
      intervals.delete(timer);
    };
  }

  function timeout(callback, delay) {
    assertActive();
    const timer = setTimeout(() => {
      timeouts.delete(timer);
      callback();
    }, delay);
    timeouts.add(timer);
    return () => {
      clearTimeout(timer);
      timeouts.delete(timer);
    };
  }

  function trackObjectUrl(url) {
    assertActive();
    if (url) objectUrls.add(url);
    return url;
  }

  function addCleanup(cleanup) {
    assertActive();
    if (typeof cleanup !== "function") throw new TypeError("清理函数无效");
    cleanups.add(cleanup);
    return () => cleanups.delete(cleanup);
  }

  function createScope() {
    assertActive();
    const scope = createWorkspaceLifecycle(controller.signal);
    childScopes.add(scope);
    const removeChild = scope.addCleanup(() => childScopes.delete(scope));
    scope.addCleanup(removeChild);
    return scope;
  }

  function dispose(reason) {
    if (disposed) return;
    disposed = true;
    controller.abort(reason);
    for (const scope of [...childScopes]) scope.dispose();
    childScopes.clear();
    for (const unlisten of [...listeners]) unlisten();
    listeners.clear();
    for (const timer of intervals) clearInterval(timer);
    for (const timer of timeouts) clearTimeout(timer);
    intervals.clear();
    timeouts.clear();
    for (const url of objectUrls) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // URL 可能由测试环境提供，回收失败不阻断其它清理。
      }
    }
    objectUrls.clear();
    for (const cleanup of [...cleanups].reverse()) {
      try {
        cleanup();
      } catch {
        // 单个清理器失败不影响其余资源释放。
      }
    }
    cleanups.clear();
    removeParentAbort?.();
    removeParentAbort = undefined;
  }

  if (parentAlreadyAborted) dispose(parentSignal.reason);

  return Object.freeze({
    signal: controller.signal,
    get disposed() {
      return disposed;
    },
    listen,
    interval,
    timeout,
    trackObjectUrl,
    addCleanup,
    createScope,
    dispose
  });
}
