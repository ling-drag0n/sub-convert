// 原生工作台和 React 页面共用反馈语义、图标与展示样式。
export const FEEDBACK_TONES = Object.freeze({
  ok: { paths: ["M22 11.08V12a10 10 0 1 1-5.93-9.14", "m9 11 3 3L22 4"] },
  danger: { paths: ["M12 8v4", "M12 16h.01"], circle: true },
  warning: { paths: ["m10.3 3.86-8.48 14.14A2 2 0 0 0 3.53 21h16.94a2 2 0 0 0 1.71-3L13.7 3.86a2 2 0 0 0-3.4 0", "M12 9v4", "M12 17h.01"] },
  info: { paths: ["M12 16v-4", "M12 8h.01"], circle: true },
});

export function feedbackRole(tone) {
  return tone === "danger" ? "alert" : "status";
}
