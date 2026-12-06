import { readValidatedOutput } from "../../job-output.mjs";
import { fileExists } from "../infrastructure/files.mjs";
import { httpError } from "../domain/job-policy.mjs";

export function downloadTimestamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function createJobOutcomes({ resolve, persistence }) {
  async function buildUploadPayload(jobs) {
    const accounts = [];
    const proxies = new Map();
    for (const job of jobs) {
      if (!(await fileExists(job.outputPath))) throw httpError(409, `${job.email} 的导入文件不存在`);
      let data;
      try {
        data = (await readValidatedOutput(job.outputPath, job.email, { requireComplete: false })).data;
      } catch {
        throw httpError(409, `${job.email} 的导入文件格式不正确`);
      }
      accounts.push(...data.accounts);
      for (const proxy of data.proxies || []) proxies.set(JSON.stringify(proxy), proxy);
    }
    return { type: "sub2api-data", version: 1, exported_at: new Date().toISOString(), proxies: [...proxies.values()], accounts };
  }

  async function single(job) {
    if (!job.resultSaved || !(await fileExists(job.outputPath))) throw httpError(409, "The sub2api import file is not ready");
    let validated;
    try {
      validated = await readValidatedOutput(job.outputPath, job.email, { requireComplete: false });
    } catch (error) {
      throw httpError(409, `The sub2api import file is invalid: ${error.message}`);
    }
    const email = job.email.replace(/[^a-zA-Z0-9@._+-]/g, "_");
    return { body: validated.buffer, filename: `${email}-sub2api-import-oauth-${downloadTimestamp()}.json`, type: "application/json" };
  }

  async function batch(ids, principal) {
    const downloadable = (await resolve(ids, principal)).filter((job) => job.resultSaved);
    if (!downloadable.length) throw httpError(409, "选中的任务里没有已完成的导入文件");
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

  return { single, batch, source, buildUploadPayload };
}
