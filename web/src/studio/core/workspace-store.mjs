// 轻量的可订阅 store。每个页面 controller 使用自己的 store，避免跨页共享万能上下文。
export function createWorkspaceStore(initialState = {}) {
  let state = { ...initialState };
  let version = 0;
  let disposed = false;
  const subscribers = new Set();

  function get() {
    return state;
  }

  function update(updater) {
    if (disposed) return state;
    const next = typeof updater === "function" ? updater(state) : updater;
    if (!next || next === state) return state;
    state = { ...next };
    version += 1;
    for (const subscriber of [...subscribers]) subscriber(state, version);
    return state;
  }

  function patch(partial) {
    return update(current => ({ ...current, ...partial }));
  }

  function subscribe(listener) {
    if (disposed) return () => {};
    if (typeof listener !== "function") throw new TypeError("订阅函数无效");
    subscribers.add(listener);
    return () => subscribers.delete(listener);
  }

  function dispose() {
    disposed = true;
    subscribers.clear();
  }

  return Object.freeze({
    get,
    update,
    patch,
    subscribe,
    dispose,
    get version() {
      return version;
    },
    get disposed() {
      return disposed;
    }
  });
}
