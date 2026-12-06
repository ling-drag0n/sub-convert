import { useCallback, useEffect, useMemo, useRef } from "react";

export function useRequestRegistry() {
  const requestsRef = useRef(new Map());

  const start = useCallback((key) => {
    if (requestsRef.current.has(key)) return null;
    const controller = new AbortController();
    requestsRef.current.set(key, controller);
    return controller;
  }, []);

  const isCurrent = useCallback((key, controller) => (
    requestsRef.current.get(key) === controller && !controller.signal.aborted
  ), []);

  const finish = useCallback((key, controller) => {
    if (requestsRef.current.get(key) === controller) requestsRef.current.delete(key);
  }, []);

  useEffect(() => () => {
    for (const controller of requestsRef.current.values()) controller.abort();
    requestsRef.current.clear();
  }, []);

  return useMemo(() => ({ start, isCurrent, finish }), [finish, isCurrent, start]);
}
