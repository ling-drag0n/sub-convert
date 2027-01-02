import assert from "node:assert/strict";
import test from "node:test";

import {
  normalizeOAuthWorkspaces,
  oauthWorkspaceState,
  selectOAuthWorkspace,
} from "../src/oauth-workspaces.mjs";

test("normalizeOAuthWorkspaces filters invalid records and keeps the first ID in order", () => {
  const actual = normalizeOAuthWorkspaces([
    null,
    { id: " team-a ", name: " Team A ", kind: " team " },
    { id: "team-a", name: "duplicate", kind: "duplicate" },
    { id: "", name: "missing id", kind: "organization" },
    { id: 42, name: "not a string ID", kind: "personal" },
    { id: "team-b", name: 42, kind: null },
    { id: " team-c " },
  ]);

  assert.deepEqual(actual, [
    { id: "team-a", name: "Team A", kind: "team" },
    { id: "team-b", name: "", kind: "" },
    { id: "team-c", name: "", kind: "" },
  ]);
});

test("normalizeOAuthWorkspaces returns an empty list for non-arrays", () => {
  assert.deepEqual(normalizeOAuthWorkspaces(null), []);
  assert.deepEqual(normalizeOAuthWorkspaces({ workspaces: [] }), []);
  assert.deepEqual(normalizeOAuthWorkspaces("workspace"), []);
});

test("selectOAuthWorkspace uses the first workspace in upstream order by default", () => {
  const workspaces = normalizeOAuthWorkspaces([
    { id: "first-team", name: "First Team", kind: "team" },
    { id: "org", name: "Organization", kind: "organization" },
    { id: "personal", name: "Personal", kind: "personal" },
  ]);

  assert.deepEqual(selectOAuthWorkspace(workspaces), {
    id: "first-team",
    name: "First Team",
    kind: "team",
  });
});

test("selectOAuthWorkspace uses the first valid workspace and returns null for an empty list", () => {
  assert.equal(
    selectOAuthWorkspace([null, { id: " " }, { id: "first", name: "First", kind: "team" }]).id,
    "first",
  );
  assert.equal(selectOAuthWorkspace([]), null);
});

test("默认选择跟随本次列表顺序变化，不保留上次首项", () => {
  const personal = { id: "personal", name: "Personal", kind: "personal" };
  const organization = { id: "org", name: "Organization", kind: "organization" };
  assert.equal(selectOAuthWorkspace([personal, organization]).id, "personal");
  assert.equal(selectOAuthWorkspace([organization, personal]).id, "org");
});

test("selectOAuthWorkspace returns an explicitly requested workspace", () => {
  const workspaces = normalizeOAuthWorkspaces([
    { id: "org", name: "Organization", kind: "organization" },
    { id: "personal", name: "Personal", kind: "personal" },
  ]);

  assert.deepEqual(selectOAuthWorkspace(workspaces, "personal"), {
    id: "personal",
    name: "Personal",
    kind: "personal",
  });
});

test("selectOAuthWorkspace rejects an explicitly requested unknown workspace", () => {
  assert.throws(
    () => selectOAuthWorkspace([{ id: "org", name: "Organization", kind: "organization" }], "missing"),
    (error) => error?.code === "WORKSPACE_NOT_FOUND"
      && /指定的空间/.test(error.message),
  );
});

test("任务空间身份只取已验证的账号 ID，不采用结果附带的其他空间 ID", () => {
  const state = oauthWorkspaceState({
    extra: {
      workspace_id: "forged-workspace",
      workspaces: [{ id: "real-workspace", name: "真实空间", kind: "organization", cookie: "discard" }],
    },
  }, { account_id: "real-workspace" });
  assert.deepEqual(state, {
    workspaceId: "real-workspace",
    workspaces: [{ id: "real-workspace", name: "真实空间", kind: "organization" }],
  });
});

test("上游未返回空间列表时保留 Token 已验证的当前空间", () => {
  const state = oauthWorkspaceState({ extra: { workspaces: [] } }, { account_id: "verified-workspace" });
  assert.deepEqual(state, {
    workspaceId: "verified-workspace",
    workspaces: [{ id: "verified-workspace", name: "", kind: "" }],
  });
  assert.equal(selectOAuthWorkspace(state.workspaces, "verified-workspace").id, "verified-workspace");
  assert.deepEqual(oauthWorkspaceState({ extra: { workspace_id: "unverified" } }, {}), {
    workspaceId: null, workspaces: [],
  });
});
