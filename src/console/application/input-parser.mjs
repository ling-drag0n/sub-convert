export function createInputParser({
  getMailRequestConfig = () => ({ method: "GET", url: null }),
  validateMailApiUrl,
  loginTotpSecret,
  maxBatchJobs = 500,
  maxMailRequestBodyBytes = 64 * 1024,
} = {}) {
  if (typeof validateMailApiUrl !== "function") throw new TypeError("input parser requires validateMailApiUrl");
  if (!(loginTotpSecret instanceof RegExp)) throw new TypeError("input parser requires loginTotpSecret");

  function normalizeLoginCredentials(value = {}) {
    const config = getMailRequestConfig() || {};
    const password = typeof value.password === "string" ? value.password : "";
    const mailRequestBody = typeof value.mailRequestBody === "string" ? value.mailRequestBody : "";
    const configuredPostUrl = config.method === "POST" && validateMailApiUrl(config.url) ? config.url : null;
    const mailApiUrl = validateMailApiUrl(value.mailApiUrl)
      ? String(value.mailApiUrl).trim()
      : mailRequestBody && configuredPostUrl ? configuredPostUrl : null;
    const totpSecret = value.totpSecret ? normalizeTotpSecret(value.totpSecret) : "";
    return { loginMode: password ? "password" : "email_otp", mailApiUrl, mailRequestBody, password, totpSecret };
  }

  function normalizeTotpSecret(value, lineNumber = null) {
    const normalized = String(value || "").toUpperCase().replace(/[\s=]/g, "");
    if (!loginTotpSecret.test(normalized)) {
      const prefix = lineNumber ? `第 ${lineNumber} 行` : "";
      throw inputError(400, `${prefix}2FA 密钥格式错误，只能包含 Base32（基础三十二进制）的 A-Z 和 2-7`);
    }
    return normalized;
  }

  function parseBatchEntries(value, requestConfig = getMailRequestConfig()) {
    const lines = String(value || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (!lines.length) throw inputError(400, "请至少输入一行账号信息");
    if (lines.length > maxBatchJobs) throw inputError(400, `一次最多添加 ${maxBatchJobs} 条任务`);
    const entries = lines.map((line, index) => (
      requestConfig.method === "POST" && !isEmail(line)
        ? parsePostMailAccountLine(line, index + 1, requestConfig)
        : parseSmartAccountLine(line, index + 1)
    ));
    const unique = new Map();
    entries.forEach((entry) => unique.set(entry.email.toLowerCase(), entry));
    return [...unique.values()];
  }

  function parsePostMailAccountLine(line, lineNumber, requestConfig) {
    if (!validateMailApiUrl(requestConfig.url)) {
      throw inputError(400, "POST 邮件接码模式需要先在控制台配置统一请求 URL");
    }
    const fields = line.split("----").map((value) => value.trim());
    if (fields.length < 2) throw inputError(400, `第 ${lineNumber} 行格式错误，POST 邮件接码请使用 邮箱----编码请求体`);
    const emailFields = fields.map((value, index) => ({ value, index })).filter((field) => isEmail(field.value));
    if (emailFields.length !== 1) throw inputError(400, `第 ${lineNumber} 行必须包含一个独立邮箱`);
    const emailField = emailFields[0];
    const remaining = fields.map((value, index) => ({ value, index }))
      .filter((field) => field.index !== emailField.index && field.value);
    if (!remaining.length) throw inputError(400, `第 ${lineNumber} 行缺少 POST 请求体`);
    let totpField = null;
    if (remaining.length >= 2) {
      const candidates = remaining.filter((field) => isTotpSecretCandidate(field.value));
      if (candidates.length === 1) totpField = candidates[0];
    }
    const bodyAndPassword = remaining.filter((field) => field !== totpField);
    const recognizableBodies = bodyAndPassword.filter((field) => looksLikeEncodedMailRequestBody(field.value));
    const bodyField = recognizableBodies.length === 1 ? recognizableBodies[0] : bodyAndPassword.at(-1);
    const passwordFields = bodyAndPassword.filter((field) => field !== bodyField);
    if (passwordFields.length > 1) throw inputError(400, `第 ${lineNumber} 行无法区分密码和 POST 请求体，请将编码请求体放在最后`);
    const mailRequestBody = bodyField?.value || "";
    const password = passwordFields[0]?.value || "";
    if (Buffer.byteLength(mailRequestBody) > maxMailRequestBodyBytes) {
      throw inputError(400, `第 ${lineNumber} 行 POST 请求体不能超过 64 KB`);
    }
    return {
      email: emailField.value,
      loginMode: password ? "password" : "email_otp",
      mailApiUrl: requestConfig.url,
      mailRequestBody,
      password,
      totpSecret: totpField ? normalizeTotpSecret(totpField.value, lineNumber) : "",
    };
  }

  function looksLikeEncodedMailRequestBody(value) {
    const text = String(value || "").trim();
    if (!text) return false;
    if (/^[{\[]/.test(text)) {
      try {
        JSON.parse(text);
        return true;
      } catch {}
    }
    if (/(?:^|&)[^=&\s]+=[^&]*(?:&|$)/.test(text) || /%[0-9A-F]{2}/i.test(text)) return true;
    const compact = text.replace(/\s+/g, "");
    if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact) && compact.length >= 12) {
      try {
        const decoded = Buffer.from(compact.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8").trim();
        return /^[{\[]/.test(decoded) || /(?:^|&)[^=&\s]+=[^&]*(?:&|$)/.test(decoded);
      } catch {}
    }
    return false;
  }

  function parseSmartAccountLine(line, lineNumber) {
    if (isEmail(line)) {
      return { email: line, loginMode: "email_otp", mailApiUrl: null, password: "", totpSecret: "", preserveExistingCredentials: true };
    }
    const parsed = accountDelimiterCandidates(line)
      .map((delimiter) => parseAccountLineWithDelimiter(line, delimiter, lineNumber))
      .filter(Boolean);
    const ambiguity = parsed.find((candidate) => candidate.ambiguity);
    if (ambiguity) throw inputError(400, `第 ${lineNumber} 行${ambiguity.ambiguity}`);
    const candidates = parsed.sort(compareAccountParseCandidates);
    if (!candidates.length) {
      const unsupported = [...line.matchAll(/-+/g)].find((match) => match[0].length === 5 || match[0].length > 8);
      if (unsupported) {
        throw inputError(400, `第 ${lineNumber} 行存在 ${unsupported[0].length} 个连续短横线，无法确定是分隔符还是字段内容，请改用 | 或 Tab 分隔`);
      }
      throw inputError(400, `第 ${lineNumber} 行无法识别出独立邮箱和账号字段`);
    }
    const best = candidates[0];
    const conflicting = candidates.find((candidate) => (
      candidate.recognizedCount === best.recognizedCount
      && accountParseSignature(candidate) !== accountParseSignature(best)
    ));
    if (conflicting) throw inputError(400, `第 ${lineNumber} 行存在多种可能的字段分隔方式，请改用 ---- 明确分隔`);
    if (passwordContainsStructuredField(best.entry.password)) {
      throw inputError(400, `第 ${lineNumber} 行似乎混用了多种分隔符，密码中又识别到 URL 或 2FA 密钥，请统一改用 ---- 分隔`);
    }
    return best.entry;
  }

  function accountDelimiterCandidates(line) {
    const candidates = [
      { id: "hyphen-4", split: (value) => splitHyphenDelimitedLine(value, 4), priority: 110 },
      { id: "hyphen-3", split: (value) => splitHyphenDelimitedLine(value, 3), priority: 105 },
      { id: "hyphen-mixed", split: splitMixedHyphenDelimitedLine, priority: 100 },
      { id: "tab", pattern: /\t+/g, priority: 80 },
      { id: "pipe", pattern: /\|+/g, priority: 70 },
      { id: "double-colon", pattern: /:{2,}/g, priority: 65 },
      { id: "semicolon", pattern: /[;；]+/g, priority: 60 },
      { id: "comma", pattern: /[,，]+/g, priority: 55 },
      { id: "spaces", pattern: / {2,}/g, priority: 40 },
    ];
    const repeated = line.match(/([#~^*])\1+/g) || [];
    for (const delimiter of new Set(repeated)) {
      candidates.push({
        id: `repeated-${delimiter[0].codePointAt(0)}`,
        pattern: new RegExp(escapeRegExp(delimiter), "g"),
        priority: 35 + delimiter.length,
      });
    }
    return candidates;
  }

  function parseAccountLineWithDelimiter(line, delimiter, lineNumber) {
    const split = delimiter.split ? delimiter.split(line) : splitPreservingDelimiters(line, delimiter.pattern);
    if (split.separators.length === 0 || split.segments.length > 64) return null;
    const fields = split.segments.map((raw, index) => ({ raw, value: raw.trim(), index, type: "plain" }));
    if (fields.filter((field) => isEmail(field.value)).length > 1) return { ambiguity: "中识别到多个完整邮箱，无法确定哪个是账号" };
    const emailRange = findLongestEmailRange(split);
    if (!emailRange) return null;
    for (let index = emailRange.start; index <= emailRange.end; index += 1) fields[index].type = "email";
    const urls = fields.filter((field) => field.type === "plain" && validateMailApiUrl(field.value));
    if (urls.length > 1) return null;
    if (["comma", "semicolon"].includes(delimiter.id) && urls.some((field) => adjacentPlainFieldCanExtendUrl(fields, split, field))) {
      return { ambiguity: "中的 URL 可能包含逗号或分号，请改用 ---- 分隔字段" };
    }
    for (const field of urls) field.type = "mail_api";
    const remaining = fields.filter((field) => field.type === "plain" && field.value);
    const totpCandidates = remaining.filter((field) => isTotpSecretCandidate(field.value));
    const emptyFieldPresent = fields.some((field) => !field.value);
    let totp = null;
    let totpValue = "";
    if (totpCandidates.length === 1) {
      const candidate = totpCandidates[0];
      const otherPlain = remaining.filter((field) => field !== candidate);
      const followsMailApi = urls.some((field) => field.index < candidate.index);
      if (otherPlain.length > 0 || followsMailApi || emptyFieldPresent) {
        totp = candidate;
        totp.type = "totp";
        totpValue = totp.value;
      }
    } else if (totpCandidates.length > 1) {
      const conventional = delimiter.id.startsWith("hyphen-")
        && split.separators.length === 2 && fields.length === 3
        && emailRange.start === 0 && emailRange.end === 0 && urls.length === 0
        && totpCandidates.length === 2 && totpCandidates[0].index === 1 && totpCandidates[1].index === 2;
      if (!conventional) return null;
      totp = totpCandidates[1];
      totp.type = "totp";
      totpValue = totp.value;
    }
    if (!totp && delimiter.id === "spaces") {
      const groupedTotp = findGroupedTotpCandidate(fields, split);
      if (groupedTotp) {
        const outsidePlain = remaining.filter((field) => field.index < groupedTotp.start || field.index > groupedTotp.end);
        if (outsidePlain.length > 0 || urls.length > 0 || emptyFieldPresent) {
          for (let index = groupedTotp.start; index <= groupedTotp.end; index += 1) fields[index].type = "totp";
          totp = fields[groupedTotp.start];
          totpValue = groupedTotp.value;
        }
      }
    }
    const passwordFields = fields.filter((field) => field.type === "plain" && field.value);
    if (passwordFields.length && !indexesAreContiguous(passwordFields.map((field) => field.index))) return null;
    const password = passwordFields.length
      ? reconstructSegmentRange(split, passwordFields[0].index, passwordFields.at(-1).index).trim()
      : "";
    if (!password && !urls.length && !totp) return null;
    const recognizedCount = 1 + urls.length + Number(Boolean(totp));
    return {
      score: recognizedCount * 1_000 + Number(Boolean(password)) * 100 + delimiter.priority
        - Math.max(0, split.separators.length - 3),
      recognizedCount,
      delimiter: delimiter.id,
      entry: {
        email: emailRange.value,
        loginMode: password ? "password" : "email_otp",
        mailApiUrl: urls[0]?.value || null,
        password,
        totpSecret: totp ? normalizeTotpSecret(totpValue, lineNumber) : "",
      },
    };
  }

  function splitHyphenDelimitedLine(line, width) {
    return splitWithSelectedMatches(line, [...line.matchAll(/-+/g)].flatMap((match) => {
      if (match[0].length === width) return [{ index: match.index, value: match[0] }];
      if (match[0].length === width * 2) {
        return [{ index: match.index, value: "-".repeat(width) }, { index: match.index + width, value: "-".repeat(width) }];
      }
      return [];
    }));
  }

  function splitMixedHyphenDelimitedLine(line) {
    return splitWithSelectedMatches(line, [...line.matchAll(/-+/g)].flatMap((match) => {
      const length = match[0].length;
      if (length === 3 || length === 4) return [{ index: match.index, value: match[0] }];
      if (length >= 6 && length <= 8) {
        const firstLength = length === 6 ? 3 : 4;
        return [
          { index: match.index, value: "-".repeat(firstLength) },
          { index: match.index + firstLength, value: "-".repeat(length - firstLength) },
        ];
      }
      return [];
    }));
  }

  function splitWithSelectedMatches(line, matches) {
    const segments = [];
    const separators = [];
    let cursor = 0;
    for (const match of matches) {
      segments.push(line.slice(cursor, match.index));
      separators.push(match.value);
      cursor = match.index + match.value.length;
    }
    segments.push(line.slice(cursor));
    return { segments, separators };
  }

  function splitPreservingDelimiters(line, pattern) {
    const segments = [];
    const separators = [];
    pattern.lastIndex = 0;
    let cursor = 0;
    for (const match of line.matchAll(pattern)) {
      segments.push(line.slice(cursor, match.index));
      separators.push(match[0]);
      cursor = match.index + match[0].length;
    }
    segments.push(line.slice(cursor));
    return { segments, separators };
  }

  function reconstructSegmentRange(split, start, end) {
    let result = split.segments[start];
    for (let index = start; index < end; index += 1) result += split.separators[index] + split.segments[index + 1];
    return result;
  }

  function findLongestEmailRange(split) {
    const candidates = [];
    for (let start = 0; start < split.segments.length; start += 1) {
      for (let end = start; end < split.segments.length; end += 1) {
        const value = reconstructSegmentRange(split, start, end).trim();
        const atCount = (value.match(/@/g) || []).length;
        if (atCount > 1) break;
        if (atCount === 1 && isEmail(value)) candidates.push({ start, end, value });
      }
    }
    if (!candidates.length) return null;
    const standalone = candidates.filter((candidate) => candidate.start === candidate.end);
    const leading = candidates.filter((candidate) => candidate.start === 0);
    const preferred = standalone.length ? standalone : leading;
    if (!preferred.length) return null;
    preferred.sort((left, right) => right.value.length - left.value.length
      || (right.end - right.start) - (left.end - left.start) || left.start - right.start);
    const best = preferred[0];
    const conflicting = preferred.find((candidate) => candidate.value.length === best.value.length
      && candidate.value.toLowerCase() !== best.value.toLowerCase());
    return conflicting ? null : best;
  }

  function adjacentPlainFieldCanExtendUrl(fields, split, urlField) {
    for (const adjacentIndex of [urlField.index - 1, urlField.index + 1]) {
      const adjacent = fields[adjacentIndex];
      if (!adjacent || adjacent.type !== "plain" || !adjacent.value) continue;
      const start = Math.min(urlField.index, adjacentIndex);
      const end = Math.max(urlField.index, adjacentIndex);
      if (validateMailApiUrl(reconstructSegmentRange(split, start, end).trim())) return true;
    }
    return false;
  }

  function findGroupedTotpCandidate(fields, split) {
    const candidates = [];
    for (let start = 0; start < fields.length; start += 1) {
      if (fields[start].type !== "plain" || !/^[A-Z2-7=]{4,8}$/i.test(fields[start].value)) continue;
      for (let end = start + 1; end < fields.length; end += 1) {
        if (fields[end].type !== "plain" || !/^[A-Z2-7=]{4,8}$/i.test(fields[end].value)) break;
        const value = reconstructSegmentRange(split, start, end);
        if (isTotpSecretCandidate(value)) candidates.push({ start, end, value });
      }
    }
    if (!candidates.length) return null;
    candidates.sort((left, right) => (right.end - right.start) - (left.end - left.start));
    const best = candidates[0];
    return candidates.some((candidate) => candidate !== best
      && candidate.end - candidate.start === best.end - best.start
      && (candidate.start !== best.start || candidate.end !== best.end)) ? null : best;
  }

  function isTotpSecretCandidate(value) {
    const normalized = String(value || "").toUpperCase().replace(/[\s=]/g, "");
    return loginTotpSecret.test(normalized);
  }

  function passwordContainsStructuredField(password) {
    const text = String(password || "");
    if (!text) return false;
    const patterns = [/-{3,4}/g, /\|+/g, /:{2,}/g, /[;；]+/g, /[,，]+/g, / {2,}/g];
    return patterns.some((pattern) => {
      const split = splitPreservingDelimiters(text, pattern);
      return split.separators.length > 0 && split.segments.some((segment) => (
        validateMailApiUrl(segment.trim()) || isTotpSecretCandidate(segment.trim())
      ));
    });
  }

  function indexesAreContiguous(indexes) {
    return indexes.every((value, index) => index === 0 || value === indexes[index - 1] + 1);
  }

  function compareAccountParseCandidates(left, right) {
    return right.score - left.score || left.delimiter.localeCompare(right.delimiter);
  }

  function accountParseSignature(candidate) {
    const { email, mailApiUrl, mailRequestBody, password, totpSecret } = candidate.entry;
    return JSON.stringify({ email: email.toLowerCase(), mailApiUrl, mailRequestBody, password, totpSecret });
  }

  function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  return Object.freeze({ normalizeLoginCredentials, normalizeTotpSecret, parseBatchEntries });
}

export function isEmail(value) {
  const text = String(value || "").trim();
  const at = text.lastIndexOf("@");
  if (at <= 0 || at !== text.indexOf("@")) return false;
  const local = text.slice(0, at);
  const domain = text.slice(at + 1);
  if (local.length > 64 || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false;
  if (!/^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+$/i.test(local)) return false;
  const labels = domain.split(".");
  if (labels.length < 2 || labels.some((label) => (
    !label || label.length > 63 || label.startsWith("-") || label.endsWith("-") || !/^[A-Z0-9-]+$/i.test(label)
  ))) return false;
  return /^(?:[A-Z]{2,63}|XN--[A-Z0-9-]{2,59})$/i.test(labels.at(-1));
}

function inputError(status, message) {
  return Object.assign(new Error(message), { status });
}
