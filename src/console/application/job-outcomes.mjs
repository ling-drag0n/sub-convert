import { readValidatedOutput } from "../../job-output.mjs";
import { httpError } from "../domain/job-policy.mjs";

export function downloadTimestamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function createJobOutcomes({ resolve, persistence }) {
  async function readJobOutput(job) {
    if (!job.resultSaved) throw httpError(409, `${job.email} 的导入文件尚未就绪`);
    const resultMode = job.resultAuthorizationMode || job.authorizationMode || "oauth";
    // 模式切换期间 outputPath 会指向下一种模式的目标文件；只要尚未有
    // 新运行成功发布，就始终优先读取上次已确认的不可变结果。
    const resultPath = job.resultOutputPath || job.outputPath;
    try {
      return await readValidatedOutput(resultPath, job.email, {
        requireComplete: false,
        authorizationMode: resultMode,
        // 切换空间期间仍允许读取上次成功发布的结果。
        accountId: job.workspaceId,
      });
    } catch (error) {
      const reason = error.code === "ENOENT" ? "不存在" : "格式或账号身份不正确";
      throw httpError(409, `${job.email} 的导入文件${reason}`);
    }
  }

  async function buildUploadPayload(jobs) {
    if (jobs.some((job) => (job.resultAuthorizationMode || job.authorizationMode) === "web")) {
      throw httpError(409, "Web 授权结果不能作为 Sub2API OAuth 文件上传");
    }
    const accounts = [];
    const proxies = new Map();
    for (const job of jobs) {
      const { account, data } = await readJobOutput(job);
      accounts.push(account);
      for (const proxy of data.proxies || []) proxies.set(JSON.stringify(proxy), proxy);
    }
    return { type: "sub2api-data", version: 1, exported_at: new Date().toISOString(), proxies: [...proxies.values()], accounts };
  }

  async function single(job) {
    const validated = await readJobOutput(job);
    const email = job.email.replace(/[^a-zA-Z0-9@._+-]/g, "_");
    const resultMode = job.resultAuthorizationMode || job.authorizationMode || "oauth";
    const suffix = resultMode === "web" ? "chatgpt-web-session" : "sub2api-import-oauth";
    return { body: validated.buffer, filename: `${email}-${suffix}-${downloadTimestamp()}.json`, type: "application/json" };
  }

  async function batch(ids, principal) {
    const downloadable = (await resolve(ids, principal)).filter((job) => job.resultSaved);
    if (!downloadable.length) throw httpError(409, "选中的任务里没有已完成的导入文件");
    const validated = await Promise.all(downloadable.map((job) => readJobOutput(job)));
    if (validated.some(({ data }) => data?.type === "chatgpt-web-session")) {
      return {
        body: Buffer.from(`${JSON.stringify({
          type: "authorization-results",
          version: 1,
          exported_at: new Date().toISOString(),
          results: validated.map(({ data }) => data),
        }, null, 2)}\n`),
        filename: `chatgpt-authorization-results-${validated.length}-accounts-${downloadTimestamp()}.json`,
        type: "application/json",
      };
    }
    const payload = await buildUploadPayload(downloadable);
    return {
      body: Buffer.from(`${JSON.stringify(payload, null, 2)}\n`),
      filename: `sub2api-import-oauth-${payload.accounts.length}-accounts-${downloadTimestamp()}.json`,
      type: "application/json",
    };
  }

  async function source(ids, principal) {
    const lines = [];
    for (const job of await resolve(ids, principal)) {
      let password = job.password || "";
      let totpSecret = job.totpSecret || "";
      if ((!password && job.hasPasswordCredential) || (!totpSecret && job.hasTotpCredential)) {
        const credentials = await persistence.loadCredentials(job.email, job.scope);
        password ||= credentials.password;
        totpSecret ||= credentials.totpSecret;
      }
      if ((job.loginMode === "password" || job.hasPasswordCredential) && !password) {
        throw httpError(409, `${job.email} 的密码未能从系统安全凭据存储读取，请重新导入该账号资料`);
      }
      if (job.hasTotpCredential && !totpSecret) {
        throw httpError(409, `${job.email} 的 2FA 密钥未能从系统安全凭据存储读取，请重新导入该账号资料`);
      }
      const mail = job.mailRequestBody || job.mailApiUrl;
      if (password || mail) {
        const parts = [job.email];
        if (password) parts.push(password);
        if (mail) parts.push(mail);
        if (totpSecret) parts.push(totpSecret);
        lines.push(parts.join("----"));
      } else {
        if (job.loginMode === "manual") throw httpError(409, `${job.email} 是旧版本任务，原始登录资料未保存，请重新导入该账号资料后再导出`);
        lines.push(totpSecret ? `${job.email}--------${totpSecret}` : job.email);
      }
    }
    return {
      body: Buffer.from(`\uFEFF${lines.join("\n")}\n`),
      filename: `chatgpt-account-source-${lines.length}-accounts-${downloadTimestamp()}.txt`,
      type: "text/plain",
    };
  }

  return { single, batch, source, buildUploadPayload, readValidated: readJobOutput };
}
