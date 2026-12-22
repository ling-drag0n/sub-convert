import React, { useCallback, useEffect, useRef } from "react";
import { FEEDBACK_TONES, feedbackRole } from "./feedback-model.mjs";
import { createNotifier } from "./notifications.mjs";
import "./feedback.css";

export function Feedback({ message, tone = "danger", onClose, actions, children }) {
  if (!message && !children) return null;
  const spec = FEEDBACK_TONES[tone];
  return (
    <div className={`app-feedback app-feedback--${tone}`} role={feedbackRole(tone)} aria-atomic="true">
      <svg
        className="app-feedback-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
      >
        {spec.circle && <circle cx="12" cy="12" r="10" />}
        {spec.paths.map((d) => <path key={d} d={d} />)}
      </svg>
      <span className="app-feedback-content">{message}{children}</span>
      {actions && <span className="app-feedback-actions">{actions}</span>}
      {onClose && (
        <button
          type="button" className="app-feedback-close" onClick={onClose}
          aria-label="关闭提示"
        >×</button>
      )}
    </div>
  );
}

export function useNotifications() {
  const region = useRef(null);
  const notifier = useRef(null);
  useEffect(() => {
    const instance = createNotifier({ region: region.current });
    notifier.current = instance;
    return () => {
      instance.dispose();
      notifier.current = null;
    };
  }, []);
  const notify = useCallback((message, tone = "ok") => notifier.current?.notify(message, tone), []);
  const clear = useCallback(() => notifier.current?.clear(), []);
  const viewport = <div ref={region} className="app-notifications" aria-label="操作通知" />;
  return { notify, clear, viewport };
}
