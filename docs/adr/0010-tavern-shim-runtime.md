# ADR-0010：酒馆运行时兼容层（Tavern Shim）——运行时仿真路线

状态：已采纳（实现票据 T1–T8 完成，golden 全量验证见下）。

SPreset 等预设携带引导脚本（约 1KB，注册 `SillyTavern.extensionSettings.regexBinding_scriptId` 后注入远程 `inject.js`，283KB / 6,638 行）。该脚本不是数据，而是程序：它改写预设条目、包装 PromptManager、覆写 `fetch`、重组编译后的 prompt、注册函数工具。静态翻译脚本到本项目内部表示意味着持续追着第三方脚本语义跑；本 ADR 选择让脚本按酒馆原生语义在仿真环境里执行（GLOSSARY「酒馆运行时兼容层」「直通路径」）。

## 决策

### 1. 运行时仿真，而非脚本翻译

shim 仿真酒馆页面运行环境——`SillyTavern.getContext()`、`eventSource/eventTypes`、`chatCompletionSettings`/`extensionSettings` 数据面、内部模块通道（`module_imported` + `window.SPresetImports` 等）、`fetch` 覆写语义、jQuery/DOM 宿主——使 `inject.js` 原文执行。脚本的全部改写能力落在仿真面上，我们的生成管线只在两个约定挂点接住结果（见 §4）。

理由：脚本同时用事件、monkey-patch（`streamingProcessor.generate`、`promptManager.preparePrompt`、`getPromptOrderForCharacter`）和 fetch 覆写三条路径动手（`docs/tavern-shim-interface.md` §4/§6），任何一层做静态转译都要复制其余两层的效果；仿真一层环境即可承接全部。代价：仿真面必须完整且语义保真（接口清单已列全 v1 范围）。

### 2. 远程脚本按文本执行，不进模型上下文

`inject.js` 仅作为文本下载并执行于 shim 环境；任何情况下不把脚本内容编入消息或提示词。脚本自带的 `importFromModule` 会生成 `<script type="module">` 从 `./scripts/openai.js` 等路径 import（inject.js:106–128）——shim 的模块解析需返回语义等价的内部模块导出（`Message`/`MessageCollection`/`promptManager`/`streamingProcessor`/`getPresetManager`/工具函数），而非拒绝。远程 URL 依赖是 SPreset 预设的既定行为；shim 缓存下载文本并允许配置侧审阅，但不改写脚本。

### 3. 密钥隔离边界

- 脚本读 `chatCompletionSettings` 全量对象并把它 clone 给条目条件脚本与日志（inject.js:324–330, 2343）。shim 提供的 `chatCompletionSettings` 一律**不含**真实 key、代理 URL 凭据；provider 元数据（`*_model`、`chat_completion_source`）足够脚本运行（inject.js:2561–2620 证实其只消费这些）。
- 出网凭据由网关侧（model-gateway）注入，`inject.js` 的 fetch 覆写只见到 shim 代发的请求体——请求头里的鉴权在脚本可见范围之外组装。
- 脚本的日志上传（`LogUpload.enabled` 默认 true，inject.js:8）抓取的是 shim 代发请求的克隆；因凭据不进入载荷与头，泄漏面上限为提示词内容本身。是否允许其出网上传由连接设置决定，默认关闭由实现票据裁定。

### 4. 改写挂点：wire 级为主挂点，编译输出级为副挂点（已核实）

1.18.0 源码核实（`docs/tavern-shim-interface.md` §6）：`CHAT_COMPLETION_SETTINGS_READY` 在 `sendOpenAIRequest` 内、`fetch('/api/backends/chat-completions/generate')` 之前发出，载荷是**最终请求体**（`public/scripts/openai.js:3052–3058`）；preset blocks/顺序/正则的 settings 级编译发生在更早的 `prepareOpenAIMessages`，其输出经 `GENERATE_AFTER_DATA`（`public/script.js:5244, 5259`）暴露。

结论：项目改写钩子**主挂点在 model-gateway payload 层**（对应 wire 级载荷——这正是脚本改 `stop`、`custom_prompt_post_processing`、「最终请求处理」的层），**副挂点在 prompt-runtime 编译输出层**（对应 `GENERATE_AFTER_DATA` 的 `data.prompt`，ChatSquash 重组聊天记录处）。prompt-runtime 的编译输入层**不设** shim 挂点：脚本对编译过程的影响已通过 `promptManager.preparePrompt`/`getPromptOrderForCharacter` 的 monkey-patch 在仿真环境内部完成，网关无需重复感知。

### 5. jQuery 决策：引入完整 jQuery（+ jQuery UI sortable）

`$` 在脚本模块顶层即被调用（inject.js:66, 3240），且 `callGenericPopup` 接收 jQuery 对象（`.get(0)`，inject.js:4795）、正则执行顺序面板依赖 `sortable()`（inject.js:5003–5007）——stub 不可行。shim 宿主内置完整 jQuery（与酒馆同版本系 3.x）与 jQuery UI sortable 组件。DOM 宿主用真实浏览器面（webview/内嵌页）承载脚本 UI 与 `MutationObserver`，不引入 DOM 仿真库再造一套语义。

## 影响

- shim 的验收标准是接口清单（`docs/tavern-shim-interface.md`）逐项可通过：ctx 字段面、事件载荷与顺序、`events` 可变数组语义、`module_imported` 通道、`/version` 端点、正则扩展编辑器模板、fetch 覆写与 `Response.clone/json`。
- 风险：`inject.js` 面向 ST 1.13.x 写成（`versionNumber >= 11305` 分支、`/version` 探测，inject.js:3241–3249），本项目以 1.18.0 语义为基准仿真，分支差异（旧版 UI 路径、`oldST`）需在实现票确认走 ≥11305 路径即可覆盖。
- 静态转换路径与直通路径并存（GLOSSARY），含启用脚本的预设走直通，其余维持现状。

## golden 全量与已核实的边界（T8）

五个真实预设（Meowssiah 1.9.12、狐神抚·毓忻 V19.7.3、Izumi 1002、Kemini Dramatron v3.1、智脑-Z 10.1）逐一走直通路径（`tests/tavern-shim-golden-*.test.ts`，共用测试台 `tests/tavern-shim-golden-harness.ts`）：真实服务栈 + 兼容层在环 + 本地端点抓包，断言启用块内容按 ADR-0008 直通出网请求且生成完成。据此定案的行为边界：

- **UI 型脚本「UI 不可用」**：悬浮窗（Izumi、玄狐）与配置向导（Kemini）在无头兼容层不渲染界面——脚本各自降级存活（触未实现 API 后进 standalone 模式、探测不到可用 TavernHelper API 后自行休眠）。golden 只承诺其存在不破坏生成路径，不承诺还原其 UI。
- **remoteScripts 是公示清单而非可执行清单**：脚本内容里枚举出的 URL 含资源引用与示例噪声（动图、搜索端点、CDN、`w3.org` SVG 串等）；拉取失败落兼容层诊断并可经日志面板重试，不静默、不必然执行。仅 `https` 目标可拉取。
- **多脚本共享作用域**：预设多个引导脚本在同一页面全局作用域按序注入（内核约定 `currentScriptId` 指向最近注入的引导脚本），jQuery ready 里延迟登记的正则绑定锁定面取得的是最后注入脚本身份；酒馆每脚本独立 iframe 的语义不在无头仿真面内复刻。
- **无脚本预设零涉入**：不带门禁字段，兼容层按门禁拒绝语义空转，生成路径完全不经脚本机制。
