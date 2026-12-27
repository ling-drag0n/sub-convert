# 并发偏好与全局任务表格调整

## 同时执行账号数

- 初始期望并发为 5，仅调整用户端“同时执行账号数”，测活并发仍保持原值。
- 有效正整数修改保存到 `localStorage` 的 `sub-convert:execution-preferences:v1`。
- 只保存版本与并发数字，不保存账号、密码、验证码或令牌。
- 刷新、重新打开页面和清空导入的账号资料都保留偏好。
- 无效值不覆盖已存偏好；记录损坏或读取失败时回退到 5，写入失败不阻断本次使用。
- 期望并发高于工作区上限时，输入保持用户的偏好，实际执行按较小值处理，提示展示实际最多执行数。
- 不修改 Key 最大并发、全局并发和服务端资源准入规则。

实现：

- `web/src/studio/lib/execution-preferences.mjs`
- `web/src/studio/controllers/relogin-controller.mjs`
- `web/src/studio/views/relogin-view.mjs`
- `web/src/studio/workspace-template.mjs`

## 全局任务

- 将逐条卡片改为语义化表格，每条任务一个行组，详情为其下一条展开行。
- 列为：选择、账号、所属来源、状态、当前进度、时间、操作。
- Key 来源优先展示 Key 名称，完整邮箱、工作区和任务 ID 通过悬停或详情查看。
- 统计行与筛选、批量操作、分页位于同一表格面板，取消重复大标题和右侧任务摘要栏。
- 桌面测试样本行高约 56px；日志默认不展开、不加载。
- 保留跨页选择、编辑、取消、重试、重新登录、结果导出、删除确认和逐项失败显示。
- 320/768/1024/1440 像素与亮暗主题验证页面不横向溢出；窄屏仅表格内部滚动。
- 验证同时展示详情、编辑、重试、重新登录、导出、删除六个按钮时，所有测试宽度的操作列均不溢出。
- 图标按钮有可访问名称和悬停提示，表头有列标题，日志展开按钮保持 ARIA 关联。

### 表头排序

- 支持账号、所属来源、状态、当前进度、创建时间、最近操作六个字段。
- 同一表头依次切换升序、降序、默认；默认按最近更新时间倒序，同值按任务 ID 倒序保持稳定。
- 时间列提供“创建时间”和“最近操作”两个独立排序按钮，保持七列表格布局。
- 来源按显示的管理员、访客或 Key 名称排序；当前进度与界面一样优先使用错误提示。
- 排序在数据库内完成后再分页，不在浏览器中仅重排当前页，也不下载全部历史记录。
- 切换排序回到第一页并收起详情；保留当前筛选与按 ID 记录的跨页选择。
- 筛选、页容量、手动刷新与每三秒自动同步均保留当前排序；快速切换时取消旧查询。
- 按钮支持键盘 Enter/Space、焦点样式、方向图标和 `aria-sort`，未排序的操作/选择列不提供排序按钮。
- 排序字段与方向在服务端按白名单验证，管理员排序开关由服务端设置，不信任外部传入值。
- 专项命令：`npm run test:admin-sorting`。
- 专项验收：5 项合同/SQLite API 测试和 2 项浏览器测试全部通过；覆盖 30 条任务跨两页、六字段双向排序、筛选、权限隔离、快速切换的迟到结果、错误恢复与键盘操作。
- 表格与偏好浏览器回归 4 项、原后台浏览器回归 8 项、相关服务端/性能/工作区排序回归 24 项通过；与专项测试存在重叠，不累计为去重总数。
- 排序界面的生产构建、214 模块架构检查和 `git diff --check` 通过。
- 本轮真实数据库验证为 SQLite；当前环境未配置 `SUB_CONVERT_TEST_DATABASE_URL`，未执行 PostgreSQL 实例测试。未重启当前服务。

新增测试：`test/admin-job-sorting.mjs`、`test/admin-table-sort-browser.mjs`。
排序预览：`artifacts/admin-table-sort.png`。

## 验证记录

```powershell
node --test --test-timeout=60000 test/execution-preferences.mjs test/studio-concurrency.mjs
node --test --test-timeout=90000 test/admin-table-preferences-browser.mjs
node --test --test-concurrency=1 --test-timeout=180000 test/admin-job-management-browser.mjs test/admin-management-browser.mjs
node --test --test-concurrency=1 --test-reporter=spec --test-timeout=180000 test/admin-job-management-browser.mjs test/admin-management-browser.mjs test/admin-table-preferences-browser.mjs test/execution-preferences.mjs test/studio-concurrency.mjs
node test/relogin-layout-browser.mjs
node scripts/check-architecture.mjs
node node_modules/vite/bin/vite.js build web
```

- 偏好与并发单元测试：11 项通过。
- 新浏览器测试：2 项通过，覆盖默认、保存、刷新、清空、非法输入，以及表格、详情、全选、8 组主题/宽度。
- 原后台浏览器回归：8 项通过，覆盖 CRUD、焦点恢复、错误恢复、分页筛选、跨页选择和导出。
- 最终合并复测：上述 10 项浏览器测试和 11 项单元测试共 21 项全部通过，0 失败。
- 原重登布局测试：12 组视口/主题通过，滚轮、键盘、固定底栏均保留。
- 相关服务端/列表/性能/偏好回归：34 项通过，部分单元测试与上述列表重叠，不重复累计。
- 管理端 UI 测试注入固定本地指纹目录，避免与界面无关的本机 Python worker 清理故障干扰；未改动生产传输逻辑。
- 架构与生产构建通过；保留已有主入口 chunk 大于 500kB 提示。
- 未重启当前运行服务。

截图：`artifacts/admin-table-light-1440.png`、`artifacts/admin-table-dark-320.png`。
布局证据：`artifacts/admin-table-layout-evidence.json`。
