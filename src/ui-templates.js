import { ROLLING_TOKEN_TARGET, ROLLING_TOKEN_LIMIT } from './injection-budget.js?v=1.27.81';
import { GENERATION_TRANSPORTS, INJECTION_MODES, PLUGIN_VERSION, THINKING_MODES } from './defaults.js?v=1.27.82';
import { SUMMARY_FILTER_MODES } from './summary-source.js?v=1.27.81';

export const ROOT_ID = 'cache-memory-settings';
export const CONFIG_ID = 'cache-memory-config';
export const MANAGER_ID = 'cache-memory-manager';

function memoryConflictPolicySelect() {
    return `<select data-setting="memoryConflictPolicy">
        <option value="ask">每次手动处理</option>
        <option value="local">自动以本机为准</option>
        <option value="server">自动以服务器为准</option>
    </select>`;
}

export function settingsTemplate() {
    return `
        <div id="${ROOT_ID}" class="inline-drawer cache-memory-settings">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>缓存记忆</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="cache-memory-launcher-options">
                    <label class="checkbox_label"><input type="checkbox" data-setting="enabled"><span>启用缓存记忆</span></label>
                    <label class="checkbox_label"><input type="checkbox" data-setting="showWandButton"><span>在魔法棒菜单中显示</span></label>
                </div>
                <label class="cache-memory-launcher-policy"><span>记忆同步冲突默认处理</span>${memoryConflictPolicySelect()}</label>
                <div class="cache-memory-actions cache-memory-launcher-actions">
                    <button type="button" class="menu_button" data-open-settings><i class="fa-solid fa-sliders"></i> 打开设置</button>
                    <button type="button" class="menu_button" data-open-manager><i class="fa-solid fa-box-archive"></i> 记忆管理</button>
                </div>
                <div class="cache-memory-launcher-footer">
                    <div class="cache-memory-status" data-cache-status data-state="idle" role="status">等待生成</div>
                    <small class="cache-memory-version">v${PLUGIN_VERSION}</small>
                </div>
            </div>
        </div>`;
}

function managerPanelTemplate() {
    return `
        <section id="${MANAGER_ID}" class="cache-memory-tab-panel cache-memory-manager-panel" role="tabpanel" data-settings-panel="manager">
            <nav class="cache-memory-manager-tabs" aria-label="记忆管理页面">
                <button type="button" data-manager-view="overview">概览</button><button type="button" data-manager-view="summaries">楼层摘要</button><button type="button" data-manager-view="checkpoints">阶段总结</button><button type="button" data-manager-view="long">长期总结</button><button type="button" data-manager-view="tables">角色表格</button>
            </nav>
            <div class="cache-memory-save-state" data-memory-save-box data-state="unknown"><strong>保存</strong><span data-memory-save-status>状态未知</span></div>
            <div class="cache-memory-conflict-tools">
                <div class="cache-memory-actions" data-memory-conflict-actions hidden>
                    <button type="button" class="menu_button" data-memory-conflict="merge">合并双方</button>
                    <button type="button" class="menu_button" data-memory-conflict="export">导出冲突副本</button>
                    <button type="button" class="menu_button cache-memory-danger" data-memory-conflict="server">以服务器为准</button>
                    <button type="button" class="menu_button cache-memory-danger" data-memory-conflict="local">以本机为准</button>
                </div>
                <div data-conflict-details></div>
            </div>
            <div class="cache-memory-manager-content" data-manager-content></div>
            <div class="cache-memory-manager-tools">
                <p class="cache-memory-action-status" data-manager-action-status role="status" aria-live="polite" hidden></p>
                <section class="cache-memory-maintenance" data-manager-overview-only>
                    <h4>备份、导入与恢复</h4>
                    <div class="cache-memory-actions" role="group" aria-label="文件与聊天">
                        <button type="button" class="menu_button" data-export>下载记忆 JSON</button>
                        <button type="button" class="menu_button" data-export-chat>下载聊天＋记忆</button>
                        <button type="button" class="menu_button" data-import-merge>导入记忆 JSON</button>
                        <button type="button" class="menu_button" data-create-branch>创建平行线聊天</button>
                        <input type="file" accept="application/json,.json" data-import-merge-file hidden>
                    </div>
                    <div class="cache-memory-actions cache-memory-maintenance-secondary" role="group" aria-label="服务器与恢复副本">
                        <button type="button" class="menu_button" data-save-memory title="以当前本机记忆为准上传，覆盖前备份服务器原数据">上传记忆到服务器</button>
                        <button type="button" class="menu_button" data-read-server>从服务器恢复记忆</button>
                        <button type="button" class="menu_button" data-upload-backup hidden>下载上传前服务器备份</button>
                        <button type="button" class="menu_button" data-pending-backup hidden>下载待保存副本</button>
                        <button type="button" class="menu_button" data-find-recovery>查找恢复副本</button>
                    </div>
                    <div data-recovery-candidates hidden></div>
                </section>
                <section class="cache-memory-maintenance" data-manager-overview-only>
                    <h4>检查与修复</h4>
                    <p class="cache-memory-maintenance-status" data-memory-diagnostics></p>
                    <div class="cache-memory-actions">
                        <button type="button" class="menu_button" data-validate-memory>检查记忆状态</button>
                        <button type="button" class="menu_button" data-audit-open>对照原文和摘要</button>
                        <button type="button" class="menu_button" data-reinject>重新注入</button>
                        <button type="button" class="menu_button" data-reparse-summaries>重新解析摘要</button>
                        <button type="button" class="menu_button" data-cleanup-summaries title="清理已确认归属且已有当前摘要的旧 Swipe 和重复记录">清理旧摘要</button>
                        <button type="button" class="menu_button" data-trim-chat-memory>记忆只保留到第 N 层</button>
                        <button type="button" class="menu_button cache-memory-danger" data-clear-current-chat>清空当前聊天记忆</button>
                    </div>
                    <div class="cache-memory-summary-audit" data-summary-audit hidden></div>
                </section>
                <details class="cache-memory-advanced-records"><summary>高级资料与旧版记录</summary>
                    <div class="cache-memory-actions"><button type="button" data-manager-view="facts">长期事实</button><button type="button" data-manager-view="keeps">KEEP</button><button type="button" data-manager-view="threads">旧版任务记录</button><button type="button" data-manager-view="states">旧版角色状态</button></div>
                </details>
            </div>
        </section>`;
}

export function configTemplate() {
    return `
        <div id="${CONFIG_ID}" class="cache-memory-overlay" hidden>
            <div class="cache-memory-config-frame">
            <div class="cache-memory-config-panel" role="dialog" aria-modal="true" aria-labelledby="cache-memory-config-title">
                <div class="cache-memory-pinned">
                <header class="cache-memory-dialog-header">
                    <div class="cache-memory-dialog-title" title="拖动标题栏移动弹窗">
                        <i class="fa-solid fa-brain" aria-hidden="true"></i>
                        <div><h3 id="cache-memory-config-title">缓存记忆</h3><small class="cache-memory-auto-save" data-settings-save-state data-state="saved" role="status">已自动保存</small></div>
                    </div>
                    <div class="cache-memory-header-actions"><div class="cache-memory-theme-controls" role="group" aria-label="界面主题"><button type="button" data-theme-mode="light" aria-label="日间模式" title="日间模式" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></svg></button><button type="button" data-theme-mode="dark" aria-label="夜间模式" title="夜间模式" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 13A8.5 8.5 0 0 1 11 3.5 8.5 8.5 0 1 0 20.5 13Z"/></svg></button><button type="button" data-theme-mode="system" aria-label="跟随系统深浅色" title="跟随系统深浅色" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4M12 4v13"/></svg></button></div><button type="button" class="menu_button cache-memory-icon-button" data-settings-close title="关闭" aria-label="关闭"><span aria-hidden="true">×</span></button></div>
                </header>
                <nav class="cache-memory-tabs" role="tablist" aria-label="Cache Memory 设置">
                    <button type="button" class="cache-memory-tab is-active" role="tab" aria-selected="true" data-settings-tab="manager"><i class="fa-solid fa-box-archive"></i><span>记忆管理</span></button>
                    <button type="button" class="cache-memory-tab" role="tab" aria-selected="false" data-settings-tab="general"><i class="fa-solid fa-layer-group"></i><span>常规</span></button>
                    <button type="button" class="cache-memory-tab" role="tab" aria-selected="false" data-settings-tab="api"><i class="fa-solid fa-key"></i><span>模型接口</span></button>
                    <button type="button" class="cache-memory-tab" role="tab" aria-selected="false" data-settings-tab="injection"><i class="fa-solid fa-syringe"></i><span>记忆注入</span></button>
                    <button type="button" class="cache-memory-tab" role="tab" aria-selected="false" data-settings-tab="prompts"><i class="fa-solid fa-file-lines"></i><span>提示词</span></button>
                    <button type="button" class="cache-memory-tab" role="tab" aria-selected="false" data-settings-tab="tools"><i class="fa-solid fa-list-check"></i><span>功能区</span></button>
                </nav>
                <div class="cache-memory-task-feedback cache-memory-status" data-cache-status data-state="idle" role="status" aria-live="polite" hidden></div>
                </div>
                <div class="cache-memory-config-content is-manager-view">
                    ${managerPanelTemplate()}
                    <section class="cache-memory-tab-panel" role="tabpanel" data-settings-panel="tools" hidden>
                        <h4>其他聊天后台总结</h4>
                        <p class="cache-memory-help">点击聊天名称选择，右侧可先查看原文。选好后，一键补全各自聊天的记忆。</p>
                        <div class="cache-memory-background-source">
                        <label class="cache-memory-field">角色<select data-background-character></select></label>
                        <button type="button" class="menu_button" data-background-refresh>读取聊天列表</button>
                        </div>
                        <div class="cache-memory-background-list-heading"><strong>选择聊天</strong><span data-background-selection role="status" aria-live="polite">已选 0 / 共 0 份聊天</span></div>
                        <div class="cache-memory-background-list" data-background-chats role="group" aria-label="选择要后台总结的聊天">请先读取聊天列表。</div>
                        <div class="cache-memory-background-toolbar"><div class="cache-memory-actions"><button type="button" class="menu_button" data-background-all>全选</button><button type="button" class="menu_button" data-background-none>清空选择</button></div><div class="cache-memory-actions"><button type="button" class="menu_button cache-memory-primary" data-background-start>一键后台总结</button><button type="button" class="menu_button" data-background-stop disabled>停止任务</button></div></div>
                        <p data-background-status role="status" aria-live="polite">尚未启动后台任务。</p>
                        <details class="cache-memory-help"><summary>后台总结说明</summary><p>依次补全楼层摘要、阶段记忆和长期记忆，分别保存回各自聊天；已有记忆不重做。使用启动时的独立接口配置。可关闭设置、切换其他卡继续玩，需保持酒馆页面打开。打开正在总结的目标聊天会停止任务。</p></details>
                        <section class="cache-memory-background-preview" data-background-preview hidden aria-label="聊天内容预览"></section>
                    </section>
                    <section class="cache-memory-tab-panel" role="tabpanel" data-settings-panel="general" hidden>
                        <div class="cache-memory-section-heading"><div><h4>插件运行</h4></div></div>
                        <div class="cache-memory-switches">
                            <label class="cache-memory-toggle"><span><strong>启用插件</strong><small>显示楼层记忆并启用处理流程</small></span><input type="checkbox" data-setting="enabled"></label>
                            <label class="cache-memory-toggle"><span><strong>自动生成小总结</strong><small>每次角色回复后自动总结当前楼层，并补齐缺失的楼层摘要、阶段和长期总结。与一键补全使用相同的模型配置。</small></span><input type="checkbox" data-setting="autoSummarize"></label>
                            <label class="cache-memory-toggle"><span><strong>魔法棒菜单入口</strong><small>在输入框旁的扩展菜单中显示</small></span><input type="checkbox" data-setting="showWandButton"></label>
                        </div>
                        <label class="cache-memory-field cache-memory-conflict-policy"><span>记忆同步冲突默认处理</span>${memoryConflictPolicySelect()}<small>自动处理时先备份双方。同一条记忆按所选来源处理，双方独有的记录都会保留。</small></label>
                        <div class="cache-memory-section-heading"><h4>摘要与分层</h4></div>
                        <div class="cache-memory-grid">
                            <label>过滤策略<select data-setting="summaryFilterMode"><option value="${SUMMARY_FILTER_MODES.DEFAULT}">默认（推荐）</option><option value="${SUMMARY_FILTER_MODES.CUSTOM}">自定义标签</option><option value="${SUMMARY_FILTER_MODES.FULL}">不过滤（完整正文）</option></select></label>
                            <label data-custom-filter>正文标签（按优先级，用逗号或换行分隔）<textarea rows="1" data-setting="summaryFilterTags" placeholder="content, context, story"></textarea></label>
                            <label>阶段记忆间隔（层）<input type="number" min="1" max="1000" data-setting="checkpointInterval"></label>
                            <label>长期记忆间隔（层）<input type="number" min="1" max="10000" data-setting="longMemoryInterval"></label>
                            <label>小总结目标长度<input type="number" min="50" data-setting="summaryMaxLength"></label>
                            <label>阶段总结目标长度<input type="number" min="100" data-setting="checkpointMaxLength"></label>
                            <label>长期总结目标长度<input type="number" min="200" data-setting="longMemoryMaxLength"></label>
                        </div>
                        <label class="cache-memory-toggle"><span><strong>精简偏长的小总结</strong><small>默认模板新生成的摘要超过目标 15% 时，按整句节选事件，可能略去细节。可在记忆管理查看精简前全文。</small></span><input type="checkbox" data-setting="compactGeneratedSummary"></label>
                        <small class="cache-memory-help">默认每 5 层生成阶段总结，每 50 层生成长期总结。</small>
                    </section>

                    <section class="cache-memory-tab-panel" role="tabpanel" data-settings-panel="api" hidden>
                        <div class="cache-memory-section-heading"><div><h4>模型接口</h4><p>统一使用 OpenAI 兼容接口。</p></div></div>
                        <label class="cache-memory-toggle"><span><strong>使用独立模型接口</strong><small>用于注入时登记后台补全和其他聊天的后台总结。关闭后，当前聊天仍按「自动生成小总结」设置运行。</small></span><input type="checkbox" data-setting="independentApi"></label>
                        <div class="cache-memory-profile-controls">
                            <label>接口配置<select data-api-profile aria-label="选择接口配置"></select></label>
                            <button type="button" class="menu_button" data-profile-action="add">新增</button>
                            <button type="button" class="menu_button" data-profile-action="rename">重命名</button>
                            <button type="button" class="menu_button" data-profile-action="delete">删除</button>
                        </div>
                        <div class="cache-memory-grid">
                            <label>接口地址<input type="url" data-setting="apiBaseUrl" placeholder="例如：https://example.com/v1"></label>
                            <label>API 密钥<input type="password" data-api-key autocomplete="off" placeholder="未配置"></label>
                            <label>摘要模型<input type="text" data-setting="model" placeholder="可手动填写模型名称"><select data-model-list data-model-select aria-label="从完整模型列表选择"><option value="">获取列表后可在此选择模型</option></select></label>
                        </div>
                        <div class="cache-memory-actions">
                            <button type="button" class="menu_button cache-memory-primary" data-list-models><i class="fa-solid fa-arrows-rotate"></i> 刷新模型列表</button>
                            <button type="button" class="menu_button" data-test-api="stream"><i class="fa-solid fa-bolt"></i> 极速流式测试</button>
                            <button type="button" class="menu_button" data-test-api="non-stream"><i class="fa-solid fa-stopwatch"></i> 非流式诊断测试</button>
                            <button type="button" class="menu_button" data-clear-api-key><i class="fa-solid fa-trash"></i> 清除密钥</button>
                        </div>
                        <small class="cache-memory-key-state" data-api-key-state></small>
                        <small class="cache-memory-help">密钥保存在当前浏览器。请求由 SillyTavern 后端转发。</small>
                        <details class="cache-memory-setting-details">
                            <summary>高级生成设置</summary>
                            <div class="cache-memory-grid">
                                <label>创造性（0 更稳定）<input type="number" min="0" max="2" step="0.05" data-setting="temperature"></label>
                                <label>输出上限<select data-setting="limitOutputTokens"><option value="false">由模型接口决定（默认）</option><option value="true">手动设置</option></select></label>
                                <label>生成传输<select data-setting="generationTransport"><option value="${GENERATION_TRANSPORTS.AUTO}">自动（推荐，优先流式）</option><option value="${GENERATION_TRANSPORTS.STREAM}">流式</option><option value="${GENERATION_TRANSPORTS.NON_STREAM}">非流式</option></select></label>
                                <details class="cache-memory-generation-log">
                                    <summary>生成日志</summary>
                                    <p class="cache-memory-help">完整记录当前聊天最近六次生成的发送请求、原始响应、接口返回的思考内容和错误，密钥与认证信息脱敏。每次实际发送分别保留；日志只在当前页面，随聊天切换清空。</p>
                                    <button type="button" class="menu_button" data-export-generation-log>下载完整日志</button><button type="button" class="menu_button" data-clear-generation-log>清空日志</button>
                                    <pre data-generation-log aria-label="记忆生成日志">暂无生成记录</pre>
                                </details>
                                <label>思考模式<select data-setting="thinkingMode"><option value="${THINKING_MODES.DISABLED}">关闭思考（推荐）</option><option value="${THINKING_MODES.AUTO}">自动</option><option value="${THINKING_MODES.ENABLED}">开启思考</option></select></label>
                                <label data-manual-token-limit hidden>小总结 max tokens<input type="number" min="1" placeholder="留空由接口决定" data-setting="summaryMaxTokens"></label>
                                <label data-manual-token-limit hidden>Checkpoint max tokens<input type="number" min="1" placeholder="留空由接口决定" data-setting="checkpointMaxTokens"></label>
                                <label data-manual-token-limit hidden>Long Memory max tokens<input type="number" min="1" placeholder="留空由接口决定" data-setting="longMemoryMaxTokens"></label>
                                <label data-manual-token-limit hidden>输出上限参数<select data-setting="tokenLimitParameter"><option value="max_tokens">max_tokens（默认）</option><option value="max_completion_tokens">max_completion_tokens</option></select></label>
                            </div>
                        </details>
                    </section>

                    <section class="cache-memory-tab-panel" role="tabpanel" data-settings-panel="injection" hidden>
                        <div class="cache-memory-section-heading"><div><h4>记忆注入</h4><p>选择正文保留层数与历史记忆的发送方式。</p></div></div>
                        <label class="cache-memory-toggle" data-boundary-injection><span><strong>严格缓存模式</strong><small>旧阶段模式可选冻结。短正文策略始终冻结 CP／Long 前缀。</small></span><input type="checkbox" data-setting="strictCacheMode"></label>
                        <label class="cache-memory-field">注入范围<select data-setting="injectionMode"><option value="${INJECTION_MODES.ROLLING}">最近正文＋每层更新记忆（默认）</option><option value="${INJECTION_MODES.CHECKPOINT_SHORT_HISTORY}">Checkpoint 边界＋短正文（动态摘要尾部）</option><option value="${INJECTION_MODES.NONE}">不注入记忆（旧剧情不会通过记忆发送）</option><option value="${INJECTION_MODES.CHECKPOINT_BOUNDARY}">Checkpoint 边界（保留旧策略）</option><option value="${INJECTION_MODES.LONG_BOUNDARY}">Long Memory 边界</option><option value="${INJECTION_MODES.LONG}">仅长期记忆</option><option value="${INJECTION_MODES.LONG_CHECKPOINT}">长期记忆 + 阶段记忆</option><option value="${INJECTION_MODES.LONG_CHECKPOINT_RECENT}">旧版近期模式（按阶段总结发送）</option></select></label>
                        <label class="cache-memory-field">保留最近几层 char 正文<input type="number" min="1" max="100" step="1" data-setting="recentRawFloors"></label>
                        <small class="cache-memory-help">默认 3 层，按正常 char 回复计数。Rolling 将其作为上限，记忆覆盖不足时提示。Checkpoint 短正文在覆盖不足时保留相关原文。开场在首段记忆接管前单独保留。</small>
                        <label class="cache-memory-toggle" data-rolling-budget><span><strong>精简超长记忆</strong><small>目标约 ${ROLLING_TOKEN_TARGET} tokens，重要剧情可放宽到约 ${ROLLING_TOKEN_LIMIT}。按整句节选，省略处标“…”。合并同源重复状态，标注历史时点。手动编辑等受保护内容仍可能超出预算。关闭可恢复完整注入，存档原文不变。</small></span><input type="checkbox" data-setting="compactRollingMemory"></label>
                        <div class="cache-memory-note" data-boundary-injection><i class="fa-solid fa-shield-halved"></i><span>以下冻结规则仅用于旧阶段模式：严格模式不注入逐层小总结；Checkpoint / Long Memory 提交后更新一次，其余楼层逐字冻结。Long Memory 边界可替换其覆盖的阶段注入，原始记录仍保留。</span></div>
                        <p class="cache-memory-warning" data-cache-mode-warning></p>
                        <label class="cache-memory-toggle" data-boundary-injection><span><strong>旧阶段模式：正文与记忆自动衔接</strong><small>正常续聊至少保留最近5层原文，较早原文由已发送的阶段剧情接管</small></span><input type="checkbox" data-setting="historyHandoff"></label>
                        <small class="cache-memory-help" data-boundary-injection>启用后请停用原来按深度清空 char 的正则。默认CP5时通常发送最近5–9层正常回复。第0条开场白与1–5层一并总结为首段0–5，之后仍为6–10；长期总结继续接管首段，不常驻独立开场块。只有已发送记忆接管后才移除开场原文。旧聊天请重新生成第一份阶段总结，已有首段大总结时也需重新生成该段。不会删除聊天或更改原正则。</small>
                        <label class="cache-memory-toggle"><span><strong>只发送最后一条 user</strong><small>默认关闭；开启后过滤更早的user输入，可独立于正文衔接使用</small></span><input type="checkbox" data-setting="lastUserOnly"></label>
                        <small class="cache-memory-help">关闭时沿用现有user历史发送方式；开启后只保留最后一条非开场白user输入。第0条在首段记忆接管前暂时保留，避免初始背景丢失。原“不发送用户”正则可以保留，开启此开关后也可停用；继续生成时旧深度正则可能清空最后一条user。开关不改写已冻结记忆。</small>
                        <small class="cache-memory-help">仅把“替换为”留空才表示删除匹配内容，“查找”不能为空。酒馆深度按消息计数：普通一问一答、末尾为新user时，char最小深度9清空通常只留4条回复，11才留5条。固定深度仍可能与CP重叠或出现缺口。</small>
                        <label class="cache-memory-toggle"><span><strong>Cache Debug / 缓存诊断</strong><small>显示设置事件与浏览器请求的脱敏指纹及跨请求变化。</small></span><input type="checkbox" data-setting="cacheDebug"></label>
                        <pre class="cache-memory-continuity" data-cache-debug hidden></pre>
                    </section>

                    <section class="cache-memory-tab-panel" role="tabpanel" data-settings-panel="prompts" hidden>
                        <div class="cache-memory-section-heading"><div><h4>提示词</h4><p>基础摘要、阶段总结、长期总结共用一套剧情模板；角色表格规则单独设置。</p></div></div>
                        <small class="cache-memory-help" data-prompt-mode-help></small>
                        <details class="cache-memory-global-prompt"><summary>全局提示词</summary><label class="cache-memory-field">使用方式<select data-setting="globalPromptMode"><option value="blank">空白</option><option value="default">叙事记忆架构（Selene）</option><option value="custom">自定义</option></select></label><textarea rows="1" data-global-prompt aria-label="全局提示词内容"></textarea></details>
                        <details><summary>小总结提示词</summary><textarea rows="1" data-prompt="summary"></textarea><button type="button" class="menu_button" data-reset-prompt="summary"><i class="fa-solid fa-arrow-rotate-left"></i> 恢复默认</button><details class="cache-memory-prompt-preview"><summary>查看实际完整提示词</summary><textarea rows="16" readonly data-effective-prompt="summary" aria-label="实际完整提示词"></textarea></details></details>
                        <details><summary>状态提取提示词（小总结）</summary><p class="cache-memory-help">持续状态开启时，普通模式随小总结发送此提示词。进阶模式用它维护勾选的角色表格。</p><textarea rows="1" data-prompt="state"></textarea><button type="button" class="menu_button" data-reset-prompt="state"><i class="fa-solid fa-arrow-rotate-left"></i> 恢复默认</button><details class="cache-memory-prompt-preview"><summary>查看完整提取规则</summary><textarea rows="16" readonly data-effective-prompt="state" aria-label="状态追踪提示词"></textarea></details></details>
                        <details><summary>阶段记忆提示词</summary><textarea rows="1" data-prompt="checkpoint"></textarea><button type="button" class="menu_button" data-reset-prompt="checkpoint"><i class="fa-solid fa-arrow-rotate-left"></i> 恢复默认</button><details class="cache-memory-prompt-preview"><summary>查看实际完整提示词</summary><textarea rows="16" readonly data-effective-prompt="checkpoint" aria-label="实际完整提示词"></textarea></details></details>
                        <details><summary>长期记忆提示词</summary><textarea rows="1" data-prompt="longMemory"></textarea><button type="button" class="menu_button" data-reset-prompt="longMemory"><i class="fa-solid fa-arrow-rotate-left"></i> 恢复默认</button><details class="cache-memory-prompt-preview"><summary>查看实际完整提示词</summary><textarea rows="16" readonly data-effective-prompt="longMemory" aria-label="实际完整提示词"></textarea></details></details>
                    </section>
                </div>
            </div>
            </div>
        </div>`;
}
