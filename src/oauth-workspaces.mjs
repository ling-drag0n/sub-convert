export function normalizeOAuthWorkspaces(value) {
  if (!Array.isArray(value)) return [];
  const workspaces = new Map();
  for (const item of value) {
    const id = typeof item?.id === "string" ? item.id.trim() : "";
    if (!id || workspaces.has(id)) continue;
    workspaces.set(id, {
      id,
      name: typeof item.name === "string" ? item.name.trim() : "",
      kind: typeof item.kind === "string" ? item.kind.trim() : "",
    });
  }
  return [...workspaces.values()];
}

export function selectOAuthWorkspace(workspaces, requestedId = "") {
  const choices = normalizeOAuthWorkspaces(workspaces);
  if (requestedId) {
    const selected = choices.find((workspace) => workspace.id === requestedId);
    if (!selected) {
      throw Object.assign(new Error("WORKSPACE_NOT_FOUND: 指定的空间不在当前账号可选列表中"), {
        code: "WORKSPACE_NOT_FOUND",
        status: 400,
      });
    }
    return selected;
  }
  return choices.find((workspace) => workspace.kind === "organization") || choices[0] || null;
}

export function oauthWorkspaceState(account, credential) {
  const workspaceId = credential?.account_id || null;
  const workspaces = normalizeOAuthWorkspaces(account?.extra?.workspaces);
  // 上游直接回调时可能不返回选择列表，已验证 Token 中的当前空间仍是有效选项。
  if (workspaceId && !workspaces.some((workspace) => workspace.id === workspaceId)) {
    workspaces.push({ id: workspaceId, name: "", kind: "" });
  }
  return {
    workspaceId,
    workspaces,
  };
}
