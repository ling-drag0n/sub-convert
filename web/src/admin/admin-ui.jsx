import React from "react";
import { LoaderCircle, Moon, Sun } from "lucide-react";
export function ThemeToggle({ theme, onChange }) {
  return (
    <div className="admin-theme-toggle" role="group" aria-label="主题">
      <button
        type="button"
        className={theme === "light" ? "is-active" : ""}
        aria-pressed={theme === "light"}
        onClick={() => onChange("light")}
      >
        <Sun size={14} aria-hidden="true" />
        <span>亮色</span>
      </button>
      <button
        type="button"
        className={theme === "dark" ? "is-active" : ""}
        aria-pressed={theme === "dark"}
        onClick={() => onChange("dark")}
      >
        <Moon size={14} aria-hidden="true" />
        <span>暗色</span>
      </button>
    </div>
  );
}

export function PageHeading({ kicker, title, description, action, className = "" }) {
  return (
    <section className={`admin-page-heading ${className}`.trim()}>
      <div>
        {kicker && <p className="admin-kicker">{kicker}</p>}
        <h1>{title}</h1>
        {description && <p className="admin-muted">{description}</p>}
      </div>
      {action && <div className="admin-page-heading-action">{action}</div>}
    </section>
  );
}

export function InlineLoading({ label = "处理中" }) {
  return (
    <>
      <LoaderCircle className="admin-spin" size={15} aria-hidden="true" />
      <span>{label}</span>
    </>
  );
}
