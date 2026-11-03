# Tavern Shim v1 接口清单

依据：SPreset 远程注入脚本 `inject.js`（283,078 字节 / 6,638 行，未压缩）静态枚举，交叉核对 SillyTavern 1.18.0 源码（`public/scripts/openai.js`、`public/script.js`、`public/scripts/st-context.js`、`public/lib/eventemitter.js`、`public/scripts/events.js`）。脚本样本存于 `.scratch/tavern-shim/inject.js`（仅静态阅读，未执行）。

本文列出 shim 必须仿真的全局对象、函数签名与事件语义。行号 `inject.js:NNNN` 指脚本样本，`st-*.js:NNNN` 指 1.18.0 源码副本（同目录）。

## 1. SillyTavern.getContext()

脚本共 12 处调用（inject.js:58, 319, 1500, 1538, 1555, 3354, 3485, 5023–5027, 6514, 6527）。返回对象须暴露：

| 字段 | 用量 | 签名 / 结构 | 备注 |
| --- | --- | --- | --- |
| `chatCompletionSettings` | ×76 | `oai_settings` 全量对象 | 见 §3；最核心字段 |
| `eventSource` | ×35 | ST EventEmitter 实例 | 见 §4；必须支持 `on/emit/makeFirst/makeLast/removeListener`，且 `events` 为按事件名索引的可变数组（inject.js:4004–4033 按下标改写监听器、按 `toString()` 匹配标记） |
| `eventTypes` | ×26 | `event_types` 常量表 | 见 §4 |
| `extensionSettings` | ×16 | 全局扩展设置对象 | 见 §2 |
| `callGenericPopup` | ×15 | `(content: HTMLElement\|JQuery\|string, type: POPUP_TYPE, ...opts) => Promise<unknown>` | UI 弹窗；无头环境可 resolve 默认值，但 `popupHtml.get(0)` 传入的是 jQuery 对象 |
| `POPUP_TYPE` | ×15 | 枚举 | 至少 `CONFIRM`、`DISPLAY`（inject.js:3687, 4795） |
| `t` | ×11 | `(key, ...args) => string` | i18n |
| `saveSettingsDebounced` | ×8 | `() => void` | 设置持久化 |
| `reloadCurrentChat` | ×7 | `() => Promise<void>` | |
| `uuidv4` | ×2 | `() => string` | |
| `substituteParams` / `substituteParamsExtended` | ×4/×2 | `(text) => string` | 宏替换 |
| `getCurrentChatId` | ×2 | `() => string` | |
| `renderExtensionTemplateAsync` | ×1 | `(extension, template) => Promise<string>` | inject.js:5651 加载 `('regex', 'editor')` —— shim 须能提供正则扩展编辑器模板 HTML |
| `main_api` / `mainApi` | ×1/×1 | string | inject.js:2227 两个名字都读 |
| `isMobile` | ×1 | `() => boolean` | **函数**（inject.js:5007） |
| `chat` | ×5 | 消息数组 | 元素含 `mes/is_user/is_system/swipe_id` |
| `streamingProcessor` | ×1 | 当前代 StreamingProcessor | 每次生成重建（inject.js:1500 与 ST script.js 同语义） |
| `registerFunctionTool` | ×1 | `(def: {name, displayName, description, parameters, action, formatMessage, stealth, shouldRegister}) => void` | 工具绑定（inject.js:6527–6553） |
| `unregisterFunctionTool` | ×2 | `(toolId) => void` | |

对应 ST 1.18.0 的 `public/scripts/st-context.js` 已确认全部存在（含 `registerFunctionTool: ToolManager.registerFunctionTool.bind(ToolManager)`，st-context.js:182–183）。

## 2. extensionSettings 正则族结构

脚本读写的字段（inject.js:802–808, 1771, 1791, 3663, 4634, 4811, 6242–6274）：

- `extensionSettings.regex` — 全局正则脚本数组（ST 内建正则扩展的存量列表）。脚本会从其中**剔除** `id` 以 `preset_` 开头、`scriptName` 以 `[s]` 开头、或带 `preset-regex` 标记的项（inject.js:4700 前后）。
- `extensionSettings.regexBinding_scriptId` — 字符串。SPreset 预设引导脚本注册的酒馆助手脚本 id；缺失时视为无锁定正则（inject.js:6242）。
- `extensionSettings.preset_allowed_regex.openai` — 字符串数组，登记允许携带预设正则的预设名（inject.js:802–808）。
- `extensionSettings.SPreset` — SPreset 全局设置（`SGlobalSettings`：`RegexBinding.activationOrder`、`RegexBinding.lockedRegexes`），脚本定期整体覆写并 `saveSettingsDebounced()`（inject.js:4811, 6274）。
- `extensionSettings.disabledExtensions`、`tavern_helper` / `TavernHelper` — 只读守卫访问（inject.js:1771, 1791）。

预设级正则存放于 `chatCompletionSettings.extensions.regex_scripts`（ST ≥1.13.5 路径）；另有旧格式 `chatCompletionSettings.prompt_order[1].xiaobai_ext.regexBindings.scripts` 迁移逻辑（inject.js:4685–4699）。同步方向：ST 有脚本则从 ST 拉，否则推到 ST（`syncToST/syncFromST`，inject.js:5129, 5144）。

正则脚本对象字段（usage 统计自脚本）：`id, scriptName, findRegex, replaceString, trimStrings, placement, disabled, markdownOnly, promptOnly, runOnEdit, substituteRegex, minDepth, maxDepth`。

执行顺序：`window.__regexScriptOrder = [2, 0, 1]`（预设(2)→全局(0)→角色卡(1)，inject.js:70 注释与 4778 附近 UI）。

正则脚本可携带可执行 JS（legacy 路径经全局列表执行）。shim 若自己执行正则，需与 ST 内建正则扩展同语义；若只仿真数据面，需让脚本读写这些数组而不崩。

SPreset 自身设置的持久化位置：`chatCompletionSettings.extensions.SPreset` + prompts 集合中 identifier 为 `SPresetSettings` 的提示词条目（`getPrompt/setPrompt/addPrompt/deletePrompt` 直接操作 `chatCompletionSettings.prompts`，inject.js:6597–6638）。

## 3. chatCompletionSettings 使用面

| 字段 | 用量 | 说明 |
| --- | --- | --- |
| `prompts` | 数组 | 预设条目；脚本改写 `role === 'model' → 'assistant'`（inject.js:60–64），读写 `spreset_hidden`、`spreset_condition_enabled/script`、`content/role/enabled/marker/injection_*` 等完整条目形状 |
| `prompt_order` | ×10 | `prompt_order[1].order`（identifier+enabled 列表），inject.js:6500 附近按条目启用状态过滤 |
| `preset_settings_openai` | ×10 | 当前预设名；`oai_preset_changed_after` 事件前后对比检测预设切换（inject.js:4726, 5023–5027） |
| `extensions` | ×17 | 见 §2 |
| `custom_prompt_post_processing` | ×1 | 被强制覆写（inject.js:345） |
| `chat_completion_source` | ×2 | provider 判定（inject.js:2563） |
| 各 `*_model` 键 | — | `claude_model/openai_model/...`（inject.js:2562–2578，16 家 provider） |

## 4. 事件语义（载荷与用途）

ST 1.18.0 触发点已逐一核实（括号内为源码触发位置）：

| 事件 | 载荷 | 触发点 | inject.js 用途 |
| --- | --- | --- | --- |
| `APP_READY` | 无（st-script.js:788） | 启动完成 | 安装 `GENERATE_AFTER_DATA` makeLast 监听；按下标给含 SPreset 标记的既有 `CHAT_COMPLETION_SETTINGS_READY` 监听器打补丁（inject.js:4152–4170） |
| `GENERATION_STARTED` | `(type, options{automatic_trigger, force_name2, quiet_prompt, quietToLoud, skipWIAN, force_chid, signal, quietImage}, dryRun)`（st-script.js:4240） | 每次生成开头 | `makeFirst`：脚本追踪开始、入口条件评估（条目条件脚本拿到 `{model, provider, source, type, entry, chat}`）、工具注册同步（inject.js:369–374, 2300, 2555） |
| `GENERATION_ENDED` | `(chat.length)`（st-script.js:3477） | 生成收尾 | 清入口决策、结束脚本追踪（inject.js:376–378, 2302） |
| `GENERATION_STOPPED` | 无（st-script.js:5559） | 用户中止 | 同上 |
| `MESSAGE_RECEIVED` | `(messageId, type)`（st-script.js:3740/3769/6632…） | 消息入库 | 非流式输出预处理：读 `chat[messageId]`，改写 `message.mes`（inject.js:1547–1604） |
| `CHAT_COMPLETION_SETTINGS_READY` | **`generate_data` = 最终请求体**（openai.js:3052，紧接 `fetch('/api/backends/chat-completions/generate', {body: JSON.stringify(generate_data)})`，openai.js:3054–3058） | **wire 级**，见 §6 | 改 `data.stop`（inject.js:4177–4195）、改 `data.custom_prompt_post_processing`（inject.js:340–348）、安装 streamingProcessor 输出预处理钩子（inject.js:2557）、工具注册同步 |
| `GENERATE_AFTER_DATA` | `(generate_data, dryRun)`（st-script.js:5259）；chat completion 分支 `generate_data = { prompt: <Message/MessageCollection 数组> }`（st-script.js:5241–5244） | **prompt 编译输出级**（编译后、wire 前） | `makeLast`：squash / 替换聊天记录（`data.prompt` 上按 `SPresetImports.Message`/`MessageCollection` 实例遍历重组，inject.js:4039–4110） |
| `TEXT_COMPLETION_SETTINGS_READY` | text-gen 最终请求体 | 同 CHAT_COMPLETION 对应分支 | 安装同一流式输出钩子（inject.js:2558） |
| `SETTINGS_UPDATED` | 设置对象 | 设置保存 | 刷新隐藏条目、重装 prompt-ready 监听（inject.js:396, 4172） |
| `PRESET_CHANGED` / `'oai_preset_changed_after'` | 预设名 | 预设切换 | 重载设置、正则同步（inject.js:4716, 5025） |
| `PRESET_RENAMED_BEFORE` / `PRESET_RENAMED` | `{oldName, newName}` | 预设改名（`|| 'preset_renamed'` 兜底） | 允许缺失（`ctx.eventTypes.PRESET_RENAMED_BEFORE ||`，inject.js:733, 768） |
| `'module_imported'` | `{id, imports}` | inject.js 自造通道 | 接收内部模块句柄（inject.js:127, 3276–3284） |
| `OAI_PRESET_IMPORT_READY` | 预设数据 | 预设导入 | 改名迁移（inject.js:3269 附近） |

**EventEmitter 形状约束**（st-eventemitter.js:32–105）：`events` 是普通对象，`events[event]` 为监听器数组；`on` push、`makeFirst` unshift、`makeLast` 移除后 push；`emit` 顺序 await。inject.js 直接读 `ctx.eventSource.events[...]` 数组并替换元素（inject.js:4004–4033），shim 必须原样暴露可变数组，且监听器可 `toString()`。

## 5. 内部模块通道（module_imported）

inject.js 的 `importFromModule(container, imports)` 生成 `<script type="module">`，从相对路径 import 并把**带 getter 的容器对象**挂到 `window`，随后 `ctx.eventSource.emit('module_imported', {id: container, imports})`（inject.js:106–128）。getter 而非快照，因为 `streamingProcessor` 每次生成都被替换（inject.js:111–113 注释）。

需要的模块导出（inject.js:3250–3277）：

- `./scripts/openai.js` → `promptManager`（`preparePrompt(prompt, original?)`、`getPromptOrderForCharacter`、`getPromptCollection`、`isPromptDisabledForActiveCharacter`、`getActiveGroupCharacters`、`serviceSettings`）、`Message`（类，含 `role/content/name/tool_calls/signature/reasoning/identifier`）、`MessageCollection`（类，含 `identifier`、`getChat()`）、`sendOpenAIRequest`
- `./script.js` → `streamingProcessor`（含 `generate`、`generator`，可被 monkey-patch）、`displayVersion`
- `./scripts/preset-manager.js` → `getPresetManager('openai')`
- `./scripts/utils.js` → `equalsIgnoreCaseAndAccents`、`getSanitizedFilename`

shim 需要为其模块解析器提供这些路径的真实（或语义等价的仿真）导出，并让 `module_imported` 事件按原时序发出。版本探测依赖 `GET /version` 返回 `{pkgVersion: 'x.y.z'}`（inject.js:3241–3249），`window.versionNumber = major*10000+minor*100+patch`，≥11305（1.13.5）走内建正则路径。

## 6. 挂点结论（wire 级，已核实）

**`CHAT_COMPLETION_SETTINGS_READY` 是 wire 级事件。** 证据链（1.18.0）：

1. `script.js:5244` — chat completion 分支 `generate_data = { prompt: prompt }`（`prompt` 为 `prepareOpenAIMessages` 产出的 Message/MessageCollection 编译结果，openai.js:1533 起）；
2. `script.js:5259` — `GENERATE_AFTER_DATA` 携带该编译结果发出（**这一层才对应 prompt-runtime 编译输出**）；
3. `script.js:6059/6095` — `sendOpenAIRequest(type, data.prompt, ...)` 把编译结果作为 `messages` 传入；
4. `openai.js:3052` — `CHAT_COMPLETION_SETTINGS_READY` 携带 `createGenerationParameters` 产出的**最终请求体**发出，载荷含 `messages/model/temperature/stop/stream/chat_completion_source/...`；
5. `openai.js:3054–3058` — 同一对象立即被 `JSON.stringify` POST 到 `/api/backends/chat-completions/generate`。

结论：preset blocks/顺序/正则编译发生在 `prepareOpenAIMessages`（settings 级），**不在** `CHAT_COMPLETION_SETTINGS_READY` 载荷里；该事件的载荷是 wire 级最终请求体，监听器对它的修改直接改变出网请求。对应本项目：

- **model-gateway payload 层** ↔ `CHAT_COMPLETION_SETTINGS_READY`（以及 inject.js 的 fetch 覆写通道，inject.js:2305–2330、2477–2550：日志抓取 + 「最终请求处理」脚本改请求体 + 非流式响应 `json()` 包装）；
- **prompt-runtime 编译输出层** ↔ `GENERATE_AFTER_DATA`（ChatSquash 在此重组 `data.prompt`）；
- **prompt-runtime 编译中** ↔ `PromptManager.preparePrompt` monkey-patch（MacroNest 宏嵌套，inject.js:3287）与 `getPromptOrderForCharacter` 包装（条目条件启用/停用，inject.js:350–358）。

shim 必须同时提供 wire 级与编译输出级两个事件，且 `CHAT_COMPLETION_SETTINGS_READY` 载荷必须是即将 stringify 出网的同一对象引用。

## 7. DOM / jQuery 密度与决策

- `$()` 顶层调用 75 处；jQuery 方法用量：`find ×153, on ×57, val ×44, prop ×43, text/append ×12, remove ×8, each/data/attr ×6, show/hide/empty ×4…`；另用 jQuery UI `sortable()`（inject.js:5003–5007）。
- 原生 DOM：`document.*` 39 处、`querySelector` 4 处、`MutationObserver` 监听 document.body（inject.js:382–395）、`<script type=module>` 注入（inject.js:99–104）、iframe（SPreset Editor 按钮，inject.js:3234）、`FileReader`。
- 全局对象：`toastr`（×24，经 `globalThis.toastr` 守卫）、`TavernHelper`（`typeof` 守卫，inject.js:6247）、`globalThis.SToolBookPromptCompat`（可选钩子）。
- UI 是脚本一等公民（预设管理面板、正则编辑器、排序面板、弹窗），但**核心生成路径不依赖 DOM**：事件 + fetch + ctx 全部可无 DOM 走通；DOM 触点仅为存在性检查式（`if ($('#import_regex').length)`）。
- **jQuery 决策：需要引入完整 jQuery**（含 jQuery UI sortable 或其等价物）——`$` 在模块顶层即被调用（inject.js:66, 3240），stub 不可行；且 `callGenericPopup` 收到的是 jQuery 对象（`.get(0)`）。DOM 宿主策略（真实浏览器页 vs DOM 仿真库）在 ADR-0010 记录。
- 另需可用的 `fetch` 覆写语义：脚本两次包 `globalThis.fetch`（inject.js:2306, 2479），并识别 URL `/api/backends/chat-completions/generate`（inject.js:1608–1623）与 `Response.clone/headers/json`。

## 8. 密钥接触面（shim 隔离边界输入）

- 脚本本身不读 API key：`getSPresetCurrentProvider` 只取 `*_model` 与 `chat_completion_source`（inject.js:2561–2620）。
- 但 `chatCompletionSettings` 整对象会被 `cloneSPresetData` 后交给条目条件脚本与日志（inject.js:324–330、2343）。shim 提供的 `chatCompletionSettings` **不得**含真实 key/代理凭据字段。
- 日志上传（`LogUpload.enabled` 默认 **true**，inject.js:8）会把抓取的请求/响应发往用户配置 URL，脚本内置 key 名脱敏（inject.js:2106–2117）。shim 侧仍应以「密钥不进入兼容层」为准，不依赖脚本脱敏。

## 9. 与背景数据交叉验证

| 背景声称 | 本次核实 |
| --- | --- |
| 引导脚本 1KB、注册 `regexBinding_scriptId` 后注入 URL | `extensionSettings.regexBinding_scriptId` 在 inject.js:6242/6250 被消费，与该机制吻合（引导脚本本体不在本样本内） |
| inject.js 283KB | 283,078 字节，一致 |
| `SillyTavern.getContext()` ×12 | 12 处，一致 |
| `preset_settings_openai` / `regexBinding` / `preset_allowed_regex` / `SPreset` | 均存在，见 §2/§3 |
| 正则相关符号 158 处 | 本次按行计 330 行含 `regex`、按次计 522 次（大小写不敏感）；158 为更严口径，量级结论不变：正则是脚本主体 |
