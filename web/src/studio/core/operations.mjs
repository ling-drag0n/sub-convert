export function createWorkspaceOperations({ notify = () => {} } = {}) {
  const abortControllers = new Set();
  let refreshActive = false;
  let reloginActive = false;
  let disposed = false;

  function assertActive() {
    if (disposed) throw new Error("工作区操作资源已销毁");
  }

  function registerAbortController(controller) {
    assertActive();
    if (
      !controller ||
      typeof controller.abort !== "function" ||
      !controller.signal?.addEventListener
    ) {
      throw new TypeError("必须传入 AbortController");
    }
    abortControllers.add(controller);
    const release = () => abortControllers.delete(controller);
    controller.signal.addEventListener("abort", release, { once: true });
    return release;
  }

  function setRefreshActive(active) {
    refreshActive = Boolean(active);
  }

  function setReloginActive(active) {
    reloginActive = Boolean(active);
  }

  function isBusy() {
    return refreshActive || reloginActive;
  }

  function assertMutationAllowed(action) {
    assertActive();
    if (!isBusy()) return true;
    notify(`凭据任务进行中，完成后再${action}`, "danger");
    return false;
  }

  function abortAll() {
    for (const controller of [...abortControllers]) controller.abort();
    abortControllers.clear();
    refreshActive = false;
    reloginActive = false;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    abortAll();
  }

  return Object.freeze({
    registerAbortController,
    setRefreshActive,
    setReloginActive,
    isBusy,
    assertMutationAllowed,
    abortAll,
    dispose
  });
}
