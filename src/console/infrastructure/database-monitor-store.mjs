// 巡检状态不再写 JSON 文件；与任务和访问配置共用数据库后端。
export function createDatabaseMonitorStore({ database, secrets, getConfig }) {
  const name = "sub2api-monitor";
  return {
    async load() {
      const result = await database.query("SELECT sealed FROM app_integration_state WHERE name=$1", [name]);
      if (!result.rows[0]) return null;
      const sealed = typeof result.rows[0].sealed === "string"
        ? JSON.parse(result.rows[0].sealed) : result.rows[0].sealed;
      const saved = secrets.open(sealed, name);
      const config = getConfig();
      return config ? { state: saved.state, config, enabled: config.monitorEnabled === true } : null;
    },
    async save(value) {
      await database.query(
        `INSERT INTO app_integration_state(name,sealed,updated_at)
           VALUES($1,$2,$3)
         ON CONFLICT(name) DO UPDATE
           SET sealed=EXCLUDED.sealed, updated_at=EXCLUDED.updated_at`,
        [name, JSON.stringify(secrets.seal({ state: value.state, updatedAt: value.updatedAt }, name)),
          value.updatedAt || new Date().toISOString()],
      );
    },
    async clear() { await database.query("DELETE FROM app_integration_state WHERE name=$1", [name]); },
    async close() {},
  };
}
