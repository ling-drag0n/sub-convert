// 来源指纹见 ../reference/provenance.json；此模块是独立维护的产品源码。
import { SESSION_FORMATS } from "./domain/credentials.mjs";
import { PHONE_CHANNELS } from "./domain/relogin-input.mjs";
import { DEFAULT_PROBE_MODEL, PROBE_MODELS } from "./api/probe.mjs";
import { NATIVE_OAUTH_FORMAT, RELOGIN_FORMATS } from "./domain/relogin-export.mjs";
import { PROMOTION_STATUSES } from "../../../shared/promotion-contract.mjs";
function workspaceTemplate() {
  return `
  <header class="app-header">
    <div class="brand">
      <span class="brand-mark" aria-hidden="true"><i data-lucide="layers-3"></i></span>
      <span class="brand-copy">
        <strong>Sub Convert</strong>
        <small>PRIVATE CONVERTER</small>
      </span>
    </div>
    <div class="header-actions">
      <span class="privacy-state" title="转换在浏览器本地完成；仅主动刷新时按需转发刷新令牌"><i data-lucide="shield-check"></i><span>转换本地处理</span></span>
      <button class="icon-button theme-toggle-button" id="toggle-theme" type="button" title="切换主题" aria-label="切换主题">
        <span class="theme-toggle-glyph" aria-hidden="true">☼</span>
      </button>
      <button class="icon-button" id="clear-all" type="button" title="清空全部数据" aria-label="清空全部数据">
        <i data-lucide="trash-2"></i>
      </button>
    </div>
  </header>

  <div class="app-layout">
    <aside class="side-nav" aria-label="功能导航">
      <nav class="nav-list">
        <button class="nav-button is-active" data-view="convert" type="button">
          <i data-lucide="combine"></i><span>格式转换</span>
        </button>
        <button class="nav-button" data-view="split" type="button">
          <i data-lucide="split"></i><span>拆分 / 组合</span>
        </button>
        <button class="nav-button" data-view="email-token" type="button">
          <i data-lucide="mail"></i><span>邮箱 Token</span>
        </button>
        <button class="nav-button" data-view="relogin" type="button">
          <i data-lucide="log-in"></i><span>失效重登</span>
        </button>
        <button class="nav-button" data-view="twofa" type="button">
          <i data-lucide="key-round"></i><span>2FA / MFA 验证码</span>
        </button>
      </nav>
      <div class="side-summary">
        <span class="side-label">当前数据</span>
        <dl>
          <div><dt>账号</dt><dd id="side-account-count">0</dd></div>
          <div><dt>已选</dt><dd id="side-selected-count">0</dd></div>
          <div><dt>2FA/MFA</dt><dd id="side-twofa-count">0</dd></div>
          <div><dt>问题</dt><dd id="side-issue-count">0</dd></div>
        </dl>
      </div>
      <div class="local-note">
        <i data-lucide="database"></i>
        <span>转换不上传<br />刷新不留存</span>
      </div>
    </aside>

    <main class="workspace">
      <section class="view is-active" id="convert-view" data-view-panel="convert">
        <div class="workspace-heading">
          <div>
            <p class="eyebrow">SESSION WORKSPACE</p>
            <h1>格式转换</h1>
          </div>
          <div class="heading-status" id="heading-status"><span class="status-dot"></span>等待输入</div>
        </div>

        <div class="work-grid">
          <section class="tool-pane source-pane" aria-labelledby="source-title">
            <div class="pane-header">
              <div>
                <span class="pane-kicker">输入源</span>
                <h2 id="source-title">GPT / Claude 数据</h2>
              </div>
              <div class="pane-actions">
                <button class="button button-secondary" id="pick-files" type="button">
                  <i data-lucide="upload"></i><span>文件</span>
                </button>
                <button class="button button-secondary" id="pick-folder" type="button">
                  <i data-lucide="folder-open"></i><span>文件夹</span>
                </button>
              </div>
            </div>

            <div class="session-actions" aria-label="ChatGPT Session">
              <span class="session-actions-label"><i data-lucide="file-json"></i>ChatGPT Session</span>
              <div>
                <button class="button button-secondary" id="read-session-clipboard" type="button" title="读取剪贴板中的 Session JSON">
                  <i data-lucide="clipboard"></i><span>读取剪贴板</span>
                </button>
              </div>
            </div>

            <input id="file-input" type="file" accept=".json,.jsonl,.ndjson,.txt,application/json,application/jsonl,application/x-ndjson,text/json,text/plain" multiple hidden />
            <input id="folder-input" type="file" accept=".json,.jsonl,.ndjson,.txt,application/json,application/jsonl,application/x-ndjson,text/json,text/plain" webkitdirectory multiple hidden />

            <button class="drop-zone" id="drop-zone" type="button">
              <i data-lucide="file-json"></i>
              <span><strong>拖入账号文件</strong><small>JSON / JSONL / TXT</small></span>
              <i data-lucide="chevron-right" class="drop-chevron"></i>
            </button>

            <textarea
              id="source-input"
              class="json-input"
              spellcheck="false"
              autocomplete="off"
              placeholder='粘贴 GPT / Claude JSON、JSONL 或 sk-ant-* 凭据'
              aria-label="JSON 输入"
            ></textarea>

            <div class="pane-footer input-footer">
              <span id="input-status">等待输入</span>
              <div class="input-footer-actions">
                <button class="text-button" id="load-example" type="button">载入示例</button>
              </div>
            </div>
          </section>

          <section class="tool-pane result-pane" aria-labelledby="result-title">
            <div class="format-bar">
              <span class="control-label">输出格式</span>
              <div class="segmented format-options" role="group" aria-label="输出格式">
                ${SESSION_FORMATS.map(e => `
                  <button type="button" data-format="${e.value}" aria-pressed="${e.value === "sub2api"}">${e.label}</button>
                `).join("")}
              </div>
            </div>

            <div class="result-header">
              <div class="result-tabs" role="tablist" aria-label="结果视图">
                <button type="button" role="tab" data-result-tab="accounts" aria-selected="true">
                  账号列表 <span id="tab-account-count">0</span>
                </button>
                <button type="button" role="tab" data-result-tab="json" aria-selected="false">输出 JSON</button>
              </div>
              <div class="result-meta" id="result-meta">0 个账号</div>
            </div>

            <div class="result-panel is-active" id="accounts-panel" data-result-panel="accounts">
              <div class="table-toolbar">
                <label class="search-field">
                  <i data-lucide="search"></i>
                  <input id="account-search" type="search" autocomplete="off" spellcheck="false" placeholder="搜索邮箱、名称或来源" aria-label="搜索账号" />
                </label>
                <label class="filter-field">
                  <i data-lucide="list-filter"></i>
                  <select id="status-filter" aria-label="状态筛选">
                    <option value="all">全部状态</option>
                    <option value="active">有效</option>
                    <option value="refreshable">可尝试刷新</option>
                    <option value="expiring">即将过期</option>
                    <option value="expired">已过期</option>
                    <option value="credential">长期凭据</option>
                    <option value="unknown">未知</option>
                  </select>
                </label>
                <button class="button button-secondary refresh-selected-button" id="refresh-selected" type="button" disabled>
                  <i data-lucide="refresh-cw"></i><span>刷新选中</span>
                </button>
              </div>

              <div class="table-wrap">
                <table class="account-table">
                  <thead>
                    <tr>
                      <th class="check-column"><input id="select-visible" type="checkbox" aria-label="选择当前列表全部账号" /></th>
                      <th>账号</th>
                      <th>来源</th>
                      <th>平台 / 类型</th>
                      <th>凭证状态</th>
                      <th>到期时间</th>
                      <th class="action-column">操作</th>
                    </tr>
                  </thead>
                  <tbody id="account-rows"></tbody>
                </table>
              </div>
            </div>

            <div class="result-panel" id="json-panel" data-result-panel="json" hidden>
              <div class="preview-toolbar">
                <span><i data-lucide="file-json"></i><strong id="preview-format">sub2api</strong></span>
                <button class="icon-text-button" id="toggle-secrets" type="button">
                  <i data-lucide="eye"></i><span>显示完整值</span>
                </button>
              </div>
              <pre class="json-preview" id="json-preview" tabindex="0" aria-label="输出 JSON 预览">等待可转换账号</pre>
            </div>

            <div class="result-actions">
              <span id="selection-summary">已选 0 个</span>
              <div>
                <button class="button button-secondary" id="copy-combined" type="button" disabled>
                  <i data-lucide="copy"></i><span>复制合并</span>
                </button>
                <button class="button button-secondary" id="download-combined" type="button" disabled>
                  <i data-lucide="file-down"></i><span>合并下载</span>
                </button>
                <button class="button button-primary" id="download-selected-zip" type="button" disabled>
                  <i data-lucide="archive"></i><span>选中 ZIP</span>
                </button>
              </div>
            </div>
          </section>
        </div>
      </section>

      <section class="view" id="split-view" data-view-panel="split" hidden>
        <div class="workspace-heading">
          <div>
            <p class="eyebrow">FILE OPERATIONS</p>
            <h1>拆分 / 组合</h1>
          </div>
          <div class="heading-status"><span class="status-dot"></span><span id="split-heading-status">0 个账号</span></div>
        </div>

        <div class="operation-tabs segmented" role="group" aria-label="文件操作">
          <button type="button" data-operation="split" aria-pressed="true"><i data-lucide="split"></i>拆分</button>
          <button type="button" data-operation="merge" aria-pressed="false"><i data-lucide="combine"></i>组合</button>
        </div>

        <div class="split-grid">
          <section class="tool-pane settings-pane" aria-labelledby="split-settings-title">
            <div class="pane-header">
              <div>
                <span class="pane-kicker">导出规则</span>
                <h2 id="split-settings-title">文件设置</h2>
              </div>
            </div>

            <div class="settings-body">
              <div class="field-group">
                <label class="field-label" for="split-prefix">文件名前缀</label>
                <input class="text-input" id="split-prefix" type="text" value="session" maxlength="64" />
              </div>

              <div class="field-group">
                <span class="field-label">输出格式</span>
                <div class="segmented stacked-format" role="group" aria-label="拆分输出格式">
                  ${SESSION_FORMATS.map(e => `
                    <button type="button" data-format="${e.value}" aria-pressed="${e.value === "sub2api"}">${e.label}</button>
                  `).join("")}
                </div>
              </div>

              <div id="split-only-settings">
                <div class="field-group">
                  <span class="field-label">拆分方式</span>
                  <div class="segmented split-mode-control" role="group" aria-label="拆分方式">
                    <button type="button" data-split-mode="size" aria-pressed="true">每份数量</button>
                    <button type="button" data-split-mode="parts" aria-pressed="false">文件份数</button>
                  </div>
                </div>
                <div class="field-group">
                  <label class="field-label" for="split-amount" id="split-amount-label">每份账号数</label>
                  <input class="number-input" id="split-amount" type="number" min="1" max="1000" step="1" value="5" />
                </div>
              </div>
            </div>

            <div class="settings-summary">
              <div><span>参与账号</span><strong id="split-selected-count">0</strong></div>
              <div><span id="split-output-label">输出文件</span><strong id="split-output-count">0</strong></div>
            </div>
          </section>

          <section class="tool-pane package-pane" aria-labelledby="package-title">
            <div class="pane-header package-header">
              <div>
                <span class="pane-kicker">输出清单</span>
                <h2 id="package-title">拆分结果</h2>
              </div>
              <button class="button button-primary" id="download-packages" type="button" disabled>
                <i data-lucide="archive"></i><span>下载全部 ZIP</span>
              </button>
            </div>

            <div class="table-wrap package-table-wrap">
              <table class="package-table">
                <thead>
                  <tr>
                    <th>序号</th>
                    <th>文件名</th>
                    <th>账号数</th>
                    <th>范围</th>
                    <th class="action-column">操作</th>
                  </tr>
                </thead>
                <tbody id="package-rows"></tbody>
              </table>
            </div>
            <div class="package-empty" id="package-empty">
              <i data-lucide="package-open"></i>
              <span>等待账号数据</span>
            </div>
          </section>
        </div>
      </section>

      <section class="view" id="email-token-view" data-view-panel="email-token" hidden>
        <div class="workspace-heading">
          <div>
            <p class="eyebrow">EMAIL TOKEN EXPORT</p>
            <h1>邮箱 Token</h1>
          </div>
          <div class="heading-status"><span class="status-dot"></span><span id="email-token-heading-status">等待账号</span></div>
        </div>

        <div class="token-export-grid">
          <section class="tool-pane email-token-source-pane" aria-labelledby="email-token-source-title">
            <div class="pane-header">
              <div>
                <span class="pane-kicker">输入源</span>
                <h2 id="email-token-source-title">OAuth 账号文件</h2>
              </div>
              <div class="pane-actions">
                <button class="button button-secondary" id="email-token-use-current" type="button">
                  <i data-lucide="database"></i><span>当前账号</span>
                </button>
                <button class="button button-secondary" id="pick-email-token-files" type="button">
                  <i data-lucide="upload"></i><span>文件</span>
                </button>
                <button class="button button-secondary" id="pick-email-token-folder" type="button">
                  <i data-lucide="folder-open"></i><span>文件夹</span>
                </button>
              </div>
            </div>

            <input id="email-token-file-input" type="file" accept=".json,.jsonl,.ndjson,.txt,application/json,text/plain" multiple hidden />
            <input id="email-token-folder-input" type="file" accept=".json,.jsonl,.ndjson,.txt,application/json,text/plain" webkitdirectory multiple hidden />

            <button class="drop-zone token-drop-zone" id="email-token-drop-zone" type="button">
              <i data-lucide="mail"></i>
              <span><strong>拖入 OAuth 文件</strong><small>sub2api / CPA / JSONL / TXT</small></span>
              <i data-lucide="chevron-right" class="drop-chevron"></i>
            </button>

            <div class="token-option-list" role="group" aria-label="邮箱 Token 导出选项">
              <label><input id="email-token-include-rt" type="checkbox" checked /><span>包含 RT</span></label>
              <label><input id="email-token-include-at" type="checkbox" checked /><span>包含 AT</span></label>
              <label><input id="email-token-mask-preview" type="checkbox" checked /><span>预览打码</span></label>
            </div>

            <div class="pane-footer input-footer">
              <span id="email-token-input-status">等待文件</span>
              <button class="text-button" id="clear-email-token" type="button">清空</button>
            </div>
          </section>

          <section class="tool-pane email-token-result-pane" aria-labelledby="email-token-result-title">
            <div class="pane-header email-token-result-header">
              <div>
                <span class="pane-kicker">文本结果</span>
                <h2 id="email-token-result-title">导出结果</h2>
              </div>
              <dl class="token-stats" aria-label="Token 统计">
                <div><dt>账号</dt><dd id="email-token-account-count">0</dd></div>
                <div><dt>RT</dt><dd id="email-token-rt-count">0</dd></div>
                <div><dt>AT</dt><dd id="email-token-at-count">0</dd></div>
                <div><dt>行数</dt><dd id="email-token-row-count">0</dd></div>
              </dl>
            </div>
            <textarea id="email-token-output" class="token-output" autocomplete="off" spellcheck="false" readonly aria-label="邮箱 Token 导出结果" placeholder="等待可导出的 Token"></textarea>
            <div class="result-actions">
              <span id="email-token-file-name">email_tokens.txt</span>
              <div>
                <button class="button button-secondary" id="copy-email-token" type="button" disabled>
                  <i data-lucide="copy"></i><span>复制</span>
                </button>
                <button class="button button-primary" id="download-email-token" type="button" disabled>
                  <i data-lucide="download"></i><span>下载 TXT</span>
                </button>
              </div>
            </div>
          </section>
        </div>
      </section>

      <section class="view" id="relogin-view" data-view-panel="relogin" hidden>
        <div class="workspace-heading">
          <div>
            <p class="eyebrow">OAUTH REAUTHORIZE</p>
            <h1>失效重登</h1>
          </div>
          <div class="heading-status"><span class="status-dot"></span><span id="relogin-heading-status">等待账号</span></div>
        </div>

        <div class="relogin-grid">
          <section class="tool-pane relogin-source-pane" aria-labelledby="relogin-source-title">
            <div class="pane-header">
              <div>
                <span class="pane-kicker">账号资料</span>
              <h2 id="relogin-source-title">邮箱 / 密码 / MFA / 验证码 / 收件箱</h2>
              </div>
              <div class="pane-actions">
                <button class="button button-secondary" id="pick-relogin-files" type="button">
                  <i data-lucide="upload"></i><span>文件</span>
                </button>
                <button class="button button-secondary" id="pick-relogin-folder" type="button">
                  <i data-lucide="folder-open"></i><span>文件夹</span>
                </button>
              </div>
            </div>

            <div class="relogin-source-body" role="region" aria-label="重登资料与执行设置" tabindex="0">
              <input id="relogin-file-input" type="file" accept=".json,.jsonl,.ndjson,.txt,.csv,.tsv,application/json,text/plain,text/csv" multiple hidden />
              <input id="relogin-folder-input" type="file" accept=".json,.jsonl,.ndjson,.txt,.csv,.tsv,application/json,text/plain,text/csv" webkitdirectory multiple hidden />
              <fieldset class="relogin-mode-picker" id="relogin-mode-picker">
                <legend>登录方式</legend>
                <div class="relogin-mode-buttons" role="radiogroup" aria-label="失效重登登录方式">
                  <button class="relogin-mode-button" type="button" data-relogin-mode="auto" role="radio" aria-checked="true">
                    <strong>自动识别</strong><small>逐条准确判定</small>
                  </button>
                  <button class="relogin-mode-button" type="button" data-relogin-mode="password_2fa" role="radio" aria-checked="false">
                    <strong>密码 + MFA / 2FA</strong><small>mfa 密钥或当前码</small>
                  </button>
                  <button class="relogin-mode-button" type="button" data-relogin-mode="email_otp" role="radio" aria-checked="false">
                    <strong>邮箱验证码</strong><small>收件箱自动获取或登录触发后弹窗输入</small>
                  </button>
                </div>
                <p class="relogin-mode-hint" id="relogin-mode-hint">自动识别会逐条选择登录方式，并标出冲突或缺失字段；同一账号记录支持 "password" 与 "totp_secret"，非严格 JSON 文本键名 totp&#92;_secret 也兼容。</p>
              </fieldset>
              <fieldset class="relogin-mode-picker relogin-authorization-picker" id="relogin-authorization-picker">
                <legend>授权目标</legend>
                <div class="relogin-mode-buttons" role="radiogroup" aria-label="授权目标">
                  <button class="relogin-mode-button" type="button" data-authorization-mode="oauth" role="radio" aria-checked="true">
                    <strong>完整 OAuth</strong><small>获取 AT / RT / ID Token</small>
                  </button>
                  <button class="relogin-mode-button" type="button" data-authorization-mode="web" role="radio" aria-checked="false">
                    <strong>Web Session</strong><small>保存 Web AT、Session 和 Cookie，不获取 RT</small>
                  </button>
                </div>
                <p class="relogin-mode-hint" id="relogin-authorization-hint">完成 ChatGPT callback 后读取完整 Web Session；Web 结果不会伪造 RT 或 ID Token。</p>
              </fieldset>
              <button class="drop-zone relogin-drop-zone" id="relogin-drop-zone" type="button">
                <i data-lucide="log-in"></i>
                <span><strong>拖入重登资料</strong><small>JSON / JSONL / TXT / CSV / TSV</small></span>
                <i data-lucide="chevron-right" class="drop-chevron"></i>
              </button>
              <textarea
                id="relogin-input"
                class="relogin-input"
                spellcheck="false"
                autocomplete="off"
                placeholder="同一账号记录可写 &quot;email&quot;:&quot;name@example.com&quot;、&quot;password&quot;:&quot;PASSWORD&quot;、&quot;totp_secret&quot;:&quot;BASE32&quot;（文本键名 totp&#92;_secret 也兼容）；或邮箱----密码----MFA/2FA[----验证码]；或邮箱----HTTPS 收件箱连接（支持自定义路径/查询参数），或在邮箱验证码模式仅填单个邮箱"
                aria-label="重登账号输入"
              ></textarea>
              <div id="relogin-proxy"></div>
              <div class="relogin-execution-controls">
                <label for="relogin-concurrency">同时执行账号数
                  <input id="relogin-concurrency" type="number" min="1" step="1" inputmode="numeric" value="5" aria-label="重登并发数" aria-describedby="relogin-concurrency-limit" />
                </label>
                <span id="relogin-concurrency-limit" class="concurrency-limit-hint"></span>
                <p>填写同时执行的账号数；同一邮箱仍保持串行，最终并发受 Key 上限和服务端队列约束。</p>
              </div>
            </div>
            <div class="relogin-source-actions">
              <button class="button button-primary" id="start-relogin" type="button" disabled>
                <i data-lucide="log-in"></i><span>开始重登</span>
              </button>
              <button class="icon-button danger-action" id="stop-relogin" type="button" title="取消重登" aria-label="取消当前重登" hidden>
                <i data-lucide="x"></i>
              </button>
              <button class="button button-secondary" id="import-current-relogin" type="button">
                <i data-lucide="database"></i><span>读取当前账号</span>
              </button>
            </div>
            <div class="pane-footer input-footer">
              <span id="relogin-input-status">等待输入</span>
              <button class="text-button" id="clear-relogin" type="button" title="清空全部重登资料">清空全部</button>
            </div>
          </section>

          <section class="tool-pane relogin-result-pane" aria-labelledby="relogin-result-title">
            <div class="pane-header relogin-result-header">
              <div>
                <span class="pane-kicker">任务队列</span>
                <h2 id="relogin-result-title">重登结果</h2>
              </div>
              <div class="relogin-export-actions">
                <label class="relogin-format-field" for="relogin-export-format">
                  <span>下载格式</span>
                  <select id="relogin-export-format" aria-label="重登结果下载格式">
                    ${RELOGIN_FORMATS.map(e => `<option value="${e.value}"${e.value === NATIVE_OAUTH_FORMAT ? " selected" : ""}>${e.label}</option>`).join("")}
                  </select>
                </label>
                <button class="button button-primary" id="download-relogin-results" type="button" disabled>
                  <i data-lucide="file-json"></i><span>下载新 JSON</span>
                </button>
                <button class="button button-secondary" id="copy-relogin-session" type="button" title="复制所选 Web 账号的原始 Session JSON，每个账号一行；跳过 OAuth 账号" disabled>
                  <i data-lucide="clipboard"></i><span>复制 Session</span>
                </button>
                <button class="button button-secondary" id="copy-relogin-at" type="button" title="复制所选账号的纯 AT，每个账号一行" disabled>
                  <i data-lucide="key-round"></i><span>复制 AT</span>
                </button>
                <button class="button button-secondary" id="check-relogin-promotions" type="button" title="检测所选 Web 账号的优惠和试用" disabled>
                  <i data-lucide="gift"></i><span>检测优惠</span>
                </button>
              </div>
            </div>
            <div class="relogin-probe-toolbar">
              <label class="relogin-selection" title="选择当前可见的已生成账号；复制、测活和优惠检测共用此选择">
                <input id="relogin-select-all" type="checkbox" aria-label="全选账号" />
                <span>全选账号</span>
              </label>
              <label class="relogin-format-field" for="relogin-probe-model">
                <span>测活模型</span>
                <select id="relogin-probe-model" aria-label="测活模型">
                  ${PROBE_MODELS.map(e => `<option value="${e.value}"${e.value === DEFAULT_PROBE_MODEL ? " selected" : ""}>${e.label}</option>`).join("")}
                </select>
              </label>
              <label class="relogin-format-field" for="relogin-probe-concurrency"><span>测活并发数</span>
                <input id="relogin-probe-concurrency" type="number" min="1" step="1" inputmode="numeric" value="1" aria-label="测活并发数" aria-describedby="relogin-probe-concurrency-limit" />
                <small id="relogin-probe-concurrency-limit" class="concurrency-limit-hint"></small>
              </label>
              <button class="button button-secondary" id="probe-relogin-selected" type="button" title="仅测活所选 OAuth 账号；跳过 Web Session 账号" disabled><i data-lucide="activity"></i><span>测活所选</span></button>
              <button class="button button-secondary" id="stop-probe-relogin" type="button" hidden><i data-lucide="x"></i><span>停止测活</span></button>
              <p id="relogin-probe-summary" role="status">仅在点击并确认后测活；按所选顺序或并发方式执行。</p>
            </div>
            <div class="relogin-promotion-toolbar" role="search" aria-label="优惠结果筛选">
              <label class="relogin-format-field" for="relogin-promotion-status">
                <span>是否有优惠</span>
                <select id="relogin-promotion-status" aria-label="是否有优惠">
                  ${PROMOTION_STATUSES.map(({ value, label }) => `<option value="${value}">${label}</option>`).join("")}
                </select>
              </label>
              <label class="relogin-format-field" for="relogin-promotion-offer">
                <span>具体活动</span>
                <select id="relogin-promotion-offer" aria-label="具体优惠活动" disabled>
                  <option value="">全部活动</option>
                </select>
              </label>
            </div>
            <div class="table-wrap relogin-table-wrap">
              <table class="relogin-table">
                <thead>
                  <tr>
                    <th>账号</th>
                    <th>来源</th>
                    <th>资料</th>
                    <th>状态</th>
                    <th class="action-column">操作</th>
                  </tr>
                </thead>
                <tbody id="relogin-rows"></tbody>
              </table>
            </div>
            <div class="package-empty" id="relogin-empty">
              <i data-lucide="log-in"></i>
              <span>等待重登账号</span>
            </div>
            <div class="result-actions">
              <span id="relogin-result-summary">0 个任务</span>
              <span class="local-clock"><span class="status-dot"></span>本机任务</span>
            </div>
          </section>
        </div>
      </section>

      <section class="view" id="twofa-view" data-view-panel="twofa" hidden>
        <div class="workspace-heading">
          <div>
            <p class="eyebrow">TIME-BASED CODES</p>
            <h1>2FA / MFA 验证码</h1>
          </div>
          <div class="heading-status"><span class="status-dot"></span><span id="twofa-heading-status">等待密钥或邮箱</span></div>
        </div>

        <div class="twofa-grid">
          <section class="tool-pane twofa-source-pane" aria-labelledby="twofa-source-title">
            <div class="pane-header">
              <div>
                <span class="pane-kicker">2FA 密钥输入</span>
                <h2 id="twofa-source-title">密钥数据</h2>
              </div>
              <div class="pane-actions">
                <button class="button button-secondary" id="pick-twofa-file" type="button">
                  <i data-lucide="file-text"></i><span>文本文件</span>
                </button>
              </div>
            </div>

            <input id="twofa-file-input" type="file" accept=".txt,.csv,text/plain,text/csv" multiple hidden />
            <textarea
              id="twofa-input"
              class="twofa-input"
              spellcheck="false"
              autocomplete="off"
              placeholder="2FA 密钥 / otpauth URI / 账号文本"
              aria-label="2FA 数据输入"
            ></textarea>

            <div class="twofa-source-actions">
              <button class="button button-primary" id="generate-twofa" type="button">
                <i data-lucide="refresh-cw"></i><span>生成验证码</span>
              </button>
              <button class="button button-secondary" id="load-twofa-example" type="button">载入示例</button>
            </div>

            <div class="pane-footer input-footer">
              <span id="twofa-input-status">等待输入</span>
              <button class="text-button" id="clear-twofa" type="button">清空</button>
            </div>
          </section>

          <section class="tool-pane twofa-result-pane" aria-labelledby="twofa-result-title">
            <div class="pane-header twofa-result-header">
              <div>
                <span class="pane-kicker">动态结果</span>
                <h2 id="twofa-result-title">验证码列表</h2>
              </div>
              <div class="twofa-header-actions">
                <div class="global-countdown" title="下一次验证码刷新">
                  <i data-lucide="clock-3"></i>
                  <strong id="twofa-global-seconds">--</strong><span>秒</span>
                </div>
                <button class="button button-secondary" id="copy-all-twofa" type="button" disabled>
                  <i data-lucide="copy"></i><span>复制全部</span>
                </button>
              </div>
            </div>

            <div class="twofa-table-wrap table-wrap">
              <table class="twofa-table">
                <thead>
                  <tr>
                    <th>账号</th>
                    <th>验证码</th>
                    <th>剩余时间</th>
                    <th>密钥 / 参数</th>
                    <th class="action-column">操作</th>
                  </tr>
                </thead>
                <tbody id="twofa-rows"></tbody>
              </table>
            </div>

            <div class="twofa-empty" id="twofa-empty">
              <i data-lucide="key-round"></i>
              <span>等待 2FA 数据</span>
            </div>

            <div class="result-actions twofa-footer">
              <span id="twofa-result-summary">0 个验证码</span>
              <span class="local-clock"><span class="status-dot"></span>本机时间</span>
            </div>
          </section>
        </div>

        <div class="mfa-directory-grid">
          <section class="tool-pane mfa-online-pane" aria-labelledby="mfa-online-title">
            <div class="pane-header">
              <div>
                <span class="pane-kicker">MFA 邮箱在线查询</span>
                <h2 id="mfa-online-title">在线 MFA 验证码</h2>
              </div>
              <div class="pane-actions">
                <button class="button button-secondary" id="query-mfa-favorites" type="button">
                  <i data-lucide="refresh-cw"></i><span>查询本页常用</span>
                </button>
              </div>
            </div>
            <div class="mfa-online-source">
              <textarea
                id="mfa-online-input"
                class="mfa-online-input"
                spellcheck="false"
                autocomplete="off"
                placeholder="输入单个或多个邮箱，支持换行、逗号分隔"
                aria-label="在线 MFA 邮箱"
              ></textarea>
              <div class="mfa-inline-actions">
                <button class="button button-primary" id="query-online-mfa" type="button">
                  <i data-lucide="search"></i><span>查询验证码</span>
                </button>
                <button class="button button-secondary" id="save-mfa-favorites" type="button">加入本页常用</button>
                <button class="text-button" id="clear-online-mfa" type="button">清空</button>
              </div>
              <div class="mfa-favorite-list" id="mfa-online-favorites" aria-label="在线常用邮箱"></div>
            </div>
            <div class="mfa-results-region">
              <div class="mfa-card-list" id="mfa-online-results"></div>
              <div class="mfa-section-empty" id="mfa-online-empty">
                <i data-lucide="mail"></i><span>输入邮箱查询在线验证码</span>
              </div>
            </div>
            <div class="pane-footer mfa-directory-footer">
              <span id="mfa-online-status">等待查询</span>
              <span>通过本机查询已保存密钥或配置的上游；验证码临近过期自动刷新</span>
            </div>
          </section>

          <section class="tool-pane mfa-local-pane" aria-labelledby="mfa-local-title">
            <div class="pane-header">
              <div>
                <span class="pane-kicker">当前页面内存</span>
                <h2 id="mfa-local-title">当前页面 MFA 账户</h2>
              </div>
              <div class="pane-actions">
                <button class="button button-secondary" id="import-local-mfa" type="button">
                  <i data-lucide="upload"></i><span>导入 JSON</span>
                </button>
                <button class="button button-secondary" id="export-local-mfa" type="button">
                  <i data-lucide="download"></i><span>导出 JSON</span>
                </button>
              </div>
            </div>
            <input id="local-mfa-file-input" type="file" accept=".json,application/json" hidden />
            <form class="mfa-account-form" id="local-mfa-form" autocomplete="off">
              <label><span>平台</span><input id="local-mfa-platform" type="text" autocomplete="off" spellcheck="false" maxlength="120" placeholder="例如 OpenAI" /></label>
              <label><span>邮箱 / 账号</span><input id="local-mfa-email" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="320" placeholder="name@example.com" /></label>
              <label><span>备注</span><input id="local-mfa-note" type="text" autocomplete="off" spellcheck="false" maxlength="500" placeholder="可选" /></label>
              <label class="mfa-secret-field"><span>Base32 / otpauth</span><input id="local-mfa-secret" type="password" autocomplete="new-password" data-1p-ignore="true" data-lpignore="true" spellcheck="false" placeholder="Base32 密钥或 otpauth:// URI" required /></label>
              <div class="mfa-form-actions">
                <button class="button button-primary" id="save-local-mfa" type="submit"><i data-lucide="key-round"></i><span>加入本页</span></button>
                <button class="button button-secondary" id="cancel-local-mfa-edit" type="button" hidden>取消编辑</button>
              </div>
            </form>
            <div class="mfa-results-region">
              <div class="mfa-card-list mfa-local-list" id="mfa-local-results"></div>
              <div class="mfa-section-empty" id="mfa-local-empty">
                <i data-lucide="key-round"></i><span>添加当前页面 MFA 账户</span>
              </div>
            </div>
            <div class="pane-footer mfa-directory-footer">
              <span id="mfa-local-status">0 个本地账户</span>
              <span>本地 MFA 密钥/常用邮箱仅保存在当前页面内存；导出 JSON 含明文密钥</span>
            </div>
          </section>
        </div>
      </section>
    </main>
  </div>

  <dialog class="refresh-dialog" id="refresh-dialog" aria-labelledby="refresh-dialog-title">
    <form method="dialog" class="refresh-dialog-panel">
      <div class="refresh-dialog-icon"><i data-lucide="refresh-cw"></i></div>
      <div class="refresh-dialog-copy">
        <h2 id="refresh-dialog-title">刷新账号凭据</h2>
        <p>所选账号的刷新令牌将发送到本站同源接口，并仅转发给对应的 GPT 或 Claude OAuth 服务。服务器不写入文件或数据库。</p>
        <dl>
          <div><dt>待刷新</dt><dd id="refresh-dialog-count">0 个账号</dd></div>
          <div><dt>执行方式</dt><dd>手动触发 · 失败保留原凭据</dd></div>
        </dl>
      </div>
      <div class="refresh-dialog-actions">
        <button class="button button-secondary" id="cancel-refresh" type="button">取消</button>
        <button class="button button-primary" id="confirm-refresh" type="button"><i data-lucide="refresh-cw"></i><span>继续刷新</span></button>
      </div>
    </form>
  </dialog>

  <dialog class="refresh-dialog" id="relogin-dialog" aria-labelledby="relogin-dialog-title">
    <form method="dialog" class="refresh-dialog-panel">
      <div class="refresh-dialog-icon"><i data-lucide="log-in"></i></div>
       <div class="refresh-dialog-copy">
         <h2 id="relogin-dialog-title">重新授权账号</h2>
         <p>账号、密码和一次性验证码将发送到本站本机授权任务；成功后返回新的 OAuth JSON，失败保留原文件。</p>
         <dl>
           <div><dt>待处理</dt><dd id="relogin-dialog-count">0 个账号</dd></div>
           <div><dt>登录方式</dt><dd id="relogin-dialog-mode">自动识别</dd></div>
           <div><dt>执行模式</dt><dd id="relogin-dialog-concurrency">顺序登录</dd></div>
           <div><dt>执行方式</dt><dd>逐账号隔离 · 结果回写浏览器</dd></div>
         </dl>
      </div>
      <div class="refresh-dialog-actions">
        <button class="button button-secondary" id="cancel-relogin" type="button">取消</button>
        <button class="button button-primary" id="confirm-relogin" type="button"><i data-lucide="log-in"></i><span>继续重登</span></button>
      </div>
    </form>
  </dialog>

  <dialog class="refresh-dialog" id="probe-confirmation-dialog" aria-labelledby="probe-confirmation-title">
    <form method="dialog" class="refresh-dialog-panel">
      <div class="refresh-dialog-icon"><i data-lucide="activity"></i></div>
      <div class="refresh-dialog-copy">
        <h2 id="probe-confirmation-title">测活确认</h2>
        <dl>
          <div><dt>账号</dt><dd id="probe-confirmation-account"></dd></div>
          <div><dt>测活模型</dt><dd id="probe-confirmation-model"></dd></div>
          <div><dt>执行模式</dt><dd id="probe-confirmation-concurrency"></dd></div>
        </dl>
        <p>访问令牌将经本站转发给 OpenAI，并发送固定糖果题，消耗账号额度。禁止联网和工具调用。</p>
        <p>仅认证失效时重登一次并复测；已清理的密码或所需验证码将弹窗补充。普通登录不会发送测试词。</p>
        <p>极高推理可能等待更久、消耗更多额度；可以随时取消本次测活。</p>
      </div>
      <div class="refresh-dialog-actions">
        <button class="button button-secondary" id="cancel-probe-confirmation" type="button">取消</button>
        <button class="button button-primary" id="confirm-probe" type="button"><i data-lucide="activity"></i><span>开始测活</span></button>
      </div>
    </form>
  </dialog>

  <dialog class="refresh-dialog" id="probe-recovery-dialog" aria-labelledby="probe-recovery-title">
    <form id="probe-recovery-form" class="refresh-dialog-panel" autocomplete="off">
      <div class="refresh-dialog-icon"><i data-lucide="key-round"></i></div>
      <div class="refresh-dialog-copy">
        <h2 id="probe-recovery-title">测活认证失效 · 重新登录</h2>
        <p>上次登录的密码与密钥已清理。补充资料后重登一次并复测；本轮输入在页面清理，授权任务与凭据由本机管理。</p>
        <dl><div><dt>账号</dt><dd id="probe-recovery-account"></dd></div></dl>
        <label class="relogin-dialog-code-field"><span>登录方式</span>
          <select id="probe-recovery-mode" aria-label="测活修复登录方式">
            <option value="password_2fa">密码 + MFA / 2FA</option>
            <option value="email_otp">邮箱验证码</option>
          </select>
        </label>
        <div id="probe-recovery-password-fields">
          <label class="relogin-dialog-code-field"><span>密码</span>
            <input id="probe-recovery-password" type="password" autocomplete="new-password" data-1p-ignore="true" data-lpignore="true" aria-label="测活修复密码" />
          </label>
          <label class="relogin-dialog-code-field"><span>2FA 密钥或最新验证码</span>
            <input id="probe-recovery-mfa" type="password" autocomplete="new-password" data-1p-ignore="true" data-lpignore="true" aria-label="测活修复2FA" />
          </label>
        </div>
        <label class="relogin-dialog-code-field" id="probe-recovery-inbox-field"><span>收件箱 HTTPS 链接（可留空，稍后输入验证码）</span>
          <input id="probe-recovery-inbox" type="password" autocomplete="new-password" data-1p-ignore="true" data-lpignore="true" aria-label="测活修复收件箱" />
        </label>
        <p id="probe-recovery-error" class="relogin-dialog-code-error" role="alert"></p>
      </div>
      <div class="refresh-dialog-actions">
        <button class="button button-secondary" id="cancel-probe-recovery" type="button">取消</button>
        <button class="button button-primary" type="submit"><i data-lucide="log-in"></i><span>重新登录并复测</span></button>
      </div>
    </form>
  </dialog>

  <dialog class="refresh-dialog" id="relogin-email-code-dialog" aria-labelledby="relogin-email-code-title" aria-describedby="relogin-email-code-description">
    <form method="dialog" class="refresh-dialog-panel">
      <div class="refresh-dialog-icon"><i data-lucide="mail"></i></div>
      <div class="refresh-dialog-copy">
        <h2 id="relogin-email-code-title">输入邮箱验证码</h2>
        <p id="relogin-email-code-description">登录请求已触发验证码发送。请查看邮箱后输入刚收到的 6 位验证码，提交后会继续同一登录会话。</p>
        <dl>
          <div><dt>账号</dt><dd id="relogin-email-code-account">当前账号</dd></div>
          <div><dt>剩余时间</dt><dd id="relogin-email-code-expiry">等待输入</dd></div>
        </dl>
        <label class="relogin-dialog-code-field">
          <span>邮箱验证码</span>
          <input id="relogin-email-code-input" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="6 位数字" aria-label="邮箱验证码" aria-describedby="relogin-email-code-error" />
        </label>
        <p class="relogin-dialog-code-error" id="relogin-email-code-error" role="alert"></p>
      </div>
      <div class="refresh-dialog-actions">
        <button class="text-button relogin-dialog-inline-action" id="dismiss-relogin-email-code" type="button">在表格中填写</button>
        <button class="button button-secondary" id="cancel-relogin-email-code" type="button">取消登录</button>
        <button class="button button-primary" id="submit-relogin-email-code" type="submit" disabled><i data-lucide="mail-check"></i><span>提交验证码</span></button>
      </div>
    </form>
  </dialog>

  <dialog class="refresh-dialog" id="relogin-phone-dialog" aria-labelledby="relogin-phone-title" aria-describedby="relogin-phone-description">
    <form method="dialog" class="refresh-dialog-panel">
      <div class="refresh-dialog-icon"><i data-lucide="smartphone"></i></div>
      <div class="refresh-dialog-copy">
        <h2 id="relogin-phone-title">绑定手机号验证</h2>
        <p id="relogin-phone-description">当前账号需要绑定手机号才能继续 Codex 授权。手机号用于当前授权；任务记录保存在本机。</p>
        <dl>
          <div><dt>账号</dt><dd id="relogin-phone-account">当前账号</dd></div>
          <div><dt>验证方式</dt><dd id="relogin-phone-channel-label">短信</dd></div>
          <div><dt>剩余时间</dt><dd id="relogin-phone-expiry">等待输入</dd></div>
        </dl>
        <label class="relogin-dialog-code-field" id="relogin-phone-number-field">
          <span>国际手机号（E.164，含国家/地区代码）</span>
          <input id="relogin-phone-number-input" type="tel" inputmode="tel" autocomplete="off" data-1p-ignore="true" data-lpignore="true" maxlength="32" placeholder="例如 +14155552671" aria-label="国际手机号" aria-describedby="relogin-phone-error" />
          <small class="relogin-phone-help">以 + 开头，包含国家或地区代码，共 7–15 位数字。</small>
        </label>
        <label class="relogin-dialog-code-field" id="relogin-phone-code-field" hidden>
          <span>短信 / WhatsApp 验证码</span>
          <input id="relogin-phone-code-input" type="text" inputmode="numeric" autocomplete="one-time-code" data-1p-ignore="true" data-lpignore="true" maxlength="16" placeholder="4–8 位数字" aria-label="手机号验证码" aria-describedby="relogin-phone-error" />
        </label>
        <div class="relogin-phone-channels" id="relogin-phone-channels" role="radiogroup" aria-label="手机号验证码发送方式">
          ${PHONE_CHANNELS.map(e => `<button type="button" class="relogin-phone-channel" data-phone-channel="${e}" role="radio" aria-checked="${e === "sms"}">${e === "sms" ? "短信" : "WhatsApp"}</button>`).join("")}
        </div>
        <p class="relogin-dialog-code-error" id="relogin-phone-error" role="alert"></p>
      </div>
      <div class="refresh-dialog-actions">
        <button class="text-button relogin-dialog-inline-action" id="dismiss-relogin-phone" type="button">在表格中填写</button>
        <button class="button button-secondary" id="cancel-relogin-phone" type="button">取消登录</button>
        <button class="button button-primary" id="submit-relogin-phone" type="submit" disabled><i data-lucide="send"></i><span>发送验证码</span></button>
      </div>
    </form>
  </dialog>

  <div class="app-notifications" id="toast-region" aria-label="操作通知"></div>
`;
}
export { workspaceTemplate };
