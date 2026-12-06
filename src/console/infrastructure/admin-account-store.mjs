export function createAdminAccountStore({ database }) {
  return {
    async save({ username, passwordHash, mode, at = new Date().toISOString() }) {
      return database.transaction(async ({ query }) => {
        const existing = await query("SELECT id FROM app_admin ORDER BY created_at ASC");
        if (existing.rowCount > 1) throw new Error("数据库中存在多个管理员账号");
        if (mode === "init" && existing.rowCount) throw new Error("管理员账号已存在，请使用 reset");
        if (existing.rowCount) {
          await query(
            "UPDATE app_admin SET username=$1, password_hash=$2, updated_at=$3 WHERE id=$4",
            [username, passwordHash, at, existing.rows[0].id],
          );
        } else {
          await query(
            "INSERT INTO app_admin(id,username,password_hash,created_at,updated_at) VALUES ('admin',$1,$2,$3,$3)",
            [username, passwordHash, at],
          );
        }
        await query("DELETE FROM app_sessions WHERE kind='admin'");
      });
    },
  };
}
