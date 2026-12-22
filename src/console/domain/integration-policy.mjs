import { httpError } from "./job-policy.mjs";

// 后台集成属于管理员工作区，模块权限不授予这些私人服务账号的使用权。
export function assertPrivateIntegrationSource(source, scope) {
  if (!["default", "personal"].includes(source)) {
    throw Object.assign(
      httpError(400, "配置来源必须是 default 或 personal"),
      { code: "invalid_integration_source" },
    );
  }
  if (source === "default" && scope !== "admin:admin") {
    throw Object.assign(
      httpError(403, "后台默认集成为管理员私人配置，请填写自己的配置"),
      { code: "private_integration_forbidden" },
    );
  }
}

export function assertJobMailIntegration(job, integration = job.mailIntegration) {
  assertPrivateIntegrationSource(integration === undefined ? "personal" : integration?.source, job.scope);
}
