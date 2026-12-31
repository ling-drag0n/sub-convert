import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { parse } from "@babel/parser";
import { normalizeMailRequestConfig } from "../src/console/domain/mail-config.mjs";
import {
  buildMailRequestConfig,
  formatMailRequestSummary,
  normalizeMailRequestSettings,
} from "../web/src/authorization-console/model/settings.mjs";
import {
  buildSettingsPayload,
  makeSettingsDraft,
} from "../web/src/admin/admin-model.mjs";

test("个人邮件配置保留列表/正文字段并兼容旧空配置", () => {
  const empty = normalizeMailRequestSettings({});
  assert.equal(empty.detailUrl, "");
  assert.equal(empty.messagesPath, "");
  assert.deepEqual(buildMailRequestConfig(empty), {
    method: "GET",
    url: "",
    headers: {},
  });

  const settings = normalizeMailRequestSettings({
    method: "GET",
    url: "https://mail.fixture.test/inbox",
    headers: { authorization: "Bearer fixture" },
    detailUrl: "/messages/{cursor}",
    messagesPath: "data.messages",
  });
  assert.deepEqual(buildMailRequestConfig(settings), {
    method: "GET",
    url: "https://mail.fixture.test/inbox",
    headers: { authorization: "Bearer fixture" },
    detailUrl: "/messages/{cursor}",
    messagesPath: "data.messages",
  });
  assert.match(formatMailRequestSummary(settings), /正文模板/);
});

test("管理员 GET 固定 URL 和列表/正文字段不会被前端清空", () => {
  const draft = makeSettingsDraft({
    integrations: {
      mail: {
        method: "GET",
        url: "https://mail.fixture.test/inbox",
        detailUrl: "/messages/{id}",
        messagesPath: "messages",
      },
    },
  });
  const payload = buildSettingsPayload(draft);
  assert.deepEqual(payload.integrations.mail, {
    method: "GET",
    url: "https://mail.fixture.test/inbox",
    detailUrl: "/messages/{id}",
    messagesPath: "messages",
  });
});

test("邮件配置弹窗包含可折叠的列表与正文字段", () => {
  const source = fs.readFileSync(
    new URL("../web/src/authorization-console/components/MailRequestDialog.jsx", import.meta.url),
    "utf8",
  );
  assert.doesNotThrow(() => parse(source, {
    sourceType: "module",
    plugins: ["jsx"],
  }));
  assert.match(source, /<details className="settings-field wide-settings-field mail-retrieval-options">/);
  assert.match(source, /value={settings\.detailUrl}/);
  assert.match(source, /value={settings\.messagesPath}/);
});

test("管理员清空正文和列表字段会明确移除已保存规则", () => {
  const saved = { method: "GET", url: "https://mail.fixture.test/inbox", detailUrl: "/mail/{id}", messagesPath: "data.messages" };
  const draft = makeSettingsDraft({ integrations: { mail: saved } });
  const patch = buildSettingsPayload({ ...draft, mailDetailUrl: "", mailMessagesPath: "" }).integrations.mail;
  assert.equal(patch.detailUrl, "");
  assert.equal(patch.messagesPath, "");
  const merged = normalizeMailRequestConfig({ ...saved, ...patch });
  assert.equal(Object.hasOwn(merged, "detailUrl"), false);
  assert.equal(Object.hasOwn(merged, "messagesPath"), false);
  assert.equal(merged.url, saved.url);
});
