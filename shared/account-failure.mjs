// 前后端共用账号终态判定，避免监控已识别停用、重登界面却只显示未知错误。
export function accountFailureCode(value) {
  const text = String(value || "");
  const code = /\b(?:account|user)_(deleted|deactivated|suspended|disabled|unavailable)\b/i.exec(text);
  if (code) return `account_${code[1].toLowerCase()}`;
  if (/\bdeleted\s+or\s+deactivated\b|(?:账号|账户)已(?:被)?删除或停用/iu.test(text)) return "account_unavailable";
  for (const [status, chinese] of [
    ["deleted", "删除"], ["deactivated", "停用"], ["suspended", "暂停"], ["disabled", "禁用"],
  ]) {
    const english = new RegExp(`\\b(?:(?:account|user) (?:has been|was|is)|do not have an account because it has been) ${status}\\b`, "i");
    const localized = new RegExp(`(?:账号|账户)已(?:被)?${chinese}`, "u");
    if (english.test(text) || localized.test(text)) return `account_${status}`;
  }
  return "";
}
