const connectionString = String(process.env.SUB_CONVERT_TEST_DATABASE_URL || "").trim();

if (!connectionString) {
  throw new Error(
    "请显式配置 SUB_CONVERT_TEST_DATABASE_URL，集成测试只使用隔离测试数据库",
  );
}
