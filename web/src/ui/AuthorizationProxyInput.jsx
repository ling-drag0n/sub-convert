import React, { useId } from "react";
import { parseProxyPool } from "../../../shared/proxy-pool.mjs";
import { Check, CircleAlert, Globe2 } from "lucide-react";
import { Feedback } from "./Feedback.jsx";
import { ProxyPoolInput } from "./ProxyPoolInput.jsx";
import "./authorization-proxy.css";

export function AuthorizationProxyInput({
  value = "",
  onChange,
  features = {},
  disabled = false,
  inline = false,
}) {
  const titleId = useId();
  const Heading = inline ? "h3" : "h2";
  const hasOverride = Boolean(String(value || "").trim());
  let invalid = false;
  try { parseProxyPool(value); } catch { invalid = true; }
  const proxyEnabled = features.proxyEnabled === true;
  const proxyAvailable = features.proxyAvailable === true;
  const status = invalid
    ? { tone: "danger", icon: <CircleAlert size={14} aria-hidden="true" />, message: "代理格式需要修正；不会改用后台代理或本机 IP。" }
    : hasOverride
    ? {
      tone: "ok",
      icon: <Check size={14} aria-hidden="true" />,
      message: proxyAvailable
        ? "本次授权使用自填代理池；留空后使用后台默认代理池。"
        : "本次授权使用自填代理池；清空后需要重新填写才能授权。",
    }
    : proxyAvailable
      ? {
        tone: "ok",
        icon: <Check size={14} aria-hidden="true" />,
        message: "留空时使用后台默认代理池。",
      }
      : {
        tone: "warning",
        icon: <CircleAlert size={14} aria-hidden="true" />,
        message: proxyEnabled
          ? "后台默认代理池尚未配置，请填写代理。"
          : "后台默认代理池未启用，请填写代理。",
      };

  return (
    <section className={`authorization-proxy-section${inline ? " authorization-proxy-section--inline" : ""}`} aria-labelledby={titleId}>
      <div className="authorization-proxy-heading">
        <div>
          <div className="authorization-proxy-title-row">
            <Globe2 size={17} aria-hidden="true" />
            <Heading id={titleId}>授权代理</Heading>
          </div>
          {!inline && <p>为本次授权任务指定代理池；同一授权保持同一代理和会话。</p>}
        </div>
        <span className={`authorization-proxy-state authorization-proxy-state--${status.tone}`}>
          {status.icon}
          <span>{invalid ? "代理格式错误" : hasOverride ? "将使用自填代理" : proxyAvailable ? "使用后台默认" : "需要填写代理"}</span>
        </span>
      </div>
      <ProxyPoolInput
        compact
        inline={inline}
        value={value}
        onChange={onChange}
        configured={proxyAvailable}
        defaultOpen={!proxyAvailable}
        disabled={disabled}
        label="本次任务代理池"
        placeholder={"socks5h://用户名:密码@主机:端口\n或每行填写一条代理"}
      />
      <Feedback tone={status.tone} message={status.message} />
      <p className="authorization-proxy-rule">用户填写优先；无代理时阻止授权，绝不使用本机 IP。</p>
    </section>
  );
}
