# CoNest (共栖) 分阶段重构与问题追踪清单

本清单将已定位的所有架构债、实现冗余、代码缺陷与工程缺口按**四个独立可验收阶段**固定下来。
执行规则见根目录 [AGENTS.md](../AGENTS.md)：**每次只推进 1–2 个明确条目，每完成一条跑完验证门禁并在此勾选更新。**

---

## Stage 1 — Vue 3 前端接口层与基础缺陷修复（低风险，优先打通前后端边界）

> **阶段目标**：不破坏任何现有功能与 962 个测试，先把前后端契约、Vite 宿主支持、模型流式与真实报错透传、CI/硬编码尾债全部修干净，让 Vue 3 前端可以随时平行开工。

- [x] **IPC-01：建立统一 IPC Registry 并自动产出类型契约 `studio-api.d.ts`**
  - **现状问题**：`app/desktop/commands/` 内有 124 个命令，`app/desktop/main.mjs`、`review-main.mjs`、`review-policy.mjs` 又分散拦截数十个动作；`app/desktop/preload.cjs` 仅裸暴露 `window.studio.invoke(action, args)`，无单一动作清单和类型声明。
  - **落地动作**：在 `app/desktop/ipc/` 建立统一动作目录（`catalog.mjs` 收口全部 192 个 `studio:command` 动作的域/入口面/权限/安全模式守卫/入出参类型）、运行时注册与分发层（`registry.mjs`，`commands.mjs` 退为薄门面）及类型生成器（`typegen.mjs` + `npm run ipc:types`），产出 `app/desktop/ipc/studio-api.d.ts` 供 `app/web/`（Vue 3）直接引用。
  - **验收标准**：所有现有 IPC 动作 100% 兼容通过测试；`app/test/ipc-registry.test.mjs` 校验 `studio-api.d.ts` 与运行时注册表、`safe-mode.mjs`、`preload.cjs`、UI 调用点零漂移且所有引用类型完整声明。

- [x] **HOST-01：升级 `app/desktop/window-shell.mjs` 支持 Vite Dev HMR 与生产 `dist/` 加载**
  - **现状问题**：当前 `window-shell.mjs` 仅支持直接加载 `app/ui/index.html` 静态文件，无法接入 Vue 3 + Vite 开发热更新与构建产物。
  - **落地动作**：新增 `parseDevServerUrl`、`buildAppCsp`、`buildDistFileMap`、`resolveWebTarget`、`installRendererSecurity` 并在 `main.mjs` 与 `pet-policy.mjs` 接通；仅在非打包非强化开发态允许 `CONEST_WEB_DEV_URL`（严格限制 `http://127.0.0.1:<port>` / `http://localhost:<port>`）并按需放行对应端口 HMR CSP；生产态自动优先加载 `app/web/dist/`（过渡期回退 `app/ui/`），始终锁死 `script-src 'self'`、`connect-src 'none'` 与零 Node 暴露。
  - **验收标准**：`app/test/window-shell.test.mjs` 覆盖 dev/prod CSP 差异、禁止非 localhost URL、打包/强化模式永不放宽 CSP、`dist/` 静态白名单与 `ownedFrame` 帧边界校验。

- [x] **MODEL-01：修复 `app/core/model.mjs` 提交前吞错并增加可选流式输出通道**
  - **现状问题**：
    1. `app/core/model.mjs:86-96` 的 `catch {}` 把真实错误（`请先在设置里配置模型`、`远程模型请使用 HTTPS`、URL 非法、序列化异常）全部吞成泛化的 `模型请求在提交前未通过本地检查`。
    2. `app/core/model.mjs:79` 硬编码 `stream: false`，前端只能死等整段回复生成。
  - **落地动作**：保留 `ModelCallError('LOCAL_NOT_SUBMITTED', ...)` 错误码，同时透传真实可读原因（并对报错中意外出现的凭证脱敏）；在 `complete()` 增加可选 `onDelta` SSE 流式解析通道（支持跨分片 UTF-8/CRLF、跨分片凭证防泄漏回溯缓存、JSON 回退、取消/超时清理与未知结果不自动重试）。
  - **验收标准**：新增 `app/test/model-complete.test.mjs` 10 个单测验证各类提交前校验错误消息准确透传，且 SSE 流式分片、凭证防泄漏、取消、超时与错误回退测试全绿。

- [x] **DEBT-01：清理剩余硬编码个人路径、补全 CI 门禁与清理无用后端导出**（4/4 已全部完成）
  - **进展**：
    - [x] `tools/verify-continuity.mjs` 与 `tools/verify-review-window.mjs` 移除硬编码 `E:\` / `共栖_整合版` 路径
    - [x] `.github/workflows/ci.yml` 补全 `npm run format:check` 与 `package-friend-complete.py --plan`
    - [x] 拆分 `app/core/turn-repair-state.mjs :: explainTurnIssue`（原 CC=70），消除全库最后一个 CC ≥ 60 函数
    - [x] 清理 18 个后端模块中 33 处无外部引用的死导出（含 `V1..V11_TABLE_COLUMNS`、`checkVersion` 等）
  - **验收标准**：全仓库业务/验证脚本零硬编码个人盘符路径；全库 JS max CC < 60；CI 覆盖格式/Lint/架构/测试/Python 全链路；无用后端导出清零。

---

## Stage 2 — `app/core/` 微内核化与业务垂直切片解耦（保 100% 功能，清零内核泄漏）

> **阶段目标**：彻底打断 `Studio`（28 import）上帝类耦合，把 14 条 `core-kernel-no-optional-feature-leak` 架构警告降至 **0**，并把 `core-kernel-no-optional-feature-leak` 从 `warn` 升级为 `error` 锁死防回退。

- [x] **ARCH-01：在 `app/core/` 引入 `FeatureRegistry` 与回合生命周期钩子**
  - **现状问题**：`app/core/service.mjs`（1,309 行，28 local imports）构造函数直接 `new` 14 个子系统，且回合流程内嵌大量可选功能分支。
  - **落地动作**：在 `app/core/kernel/feature-registry.mjs` 定义标准 `FeatureModule` 契约（`migrations` / `backupTables` / `onRestoreSanitize` / `serviceBindings` / `createService` / `taskHandlers` / `turnHooks` / `commands` / `onSnapshot` / `onShutdown`）与 `FeatureRegistry`；在 `Studio` 接入 `this.features` 与 7 个回合生命周期钩子（`onUserActivity` / `beforeTurn` / `buildContext` / `beforeSubmit` / `validateResponse` / `commitTurn` / `afterTurn`），保持既有实例属性完全兼容。
  - **验收标准**：`app/test/feature-registry.test.mjs` 覆盖契约校验、同步钩子防误用、逆序关闭隔离与 `Studio` 端到端回合钩子链路，全量测试零回归。

- [x] **ARCH-02：将 5 个可选业务功能剥离为独立垂直切片（清零 14 条内核泄漏警告）**
  - **现状问题**：`depcruise` 报告 14 条 `core-kernel-no-optional-feature-leak`：
    - `core/service.mjs` → `bili-storyboard`, `bili-feedback`, `web-study`, `study-drafts`, `reading-plans`, `onebot`, `group-simulation`, `proactive-contact`, `contact-answer`（9 条）
    - `core/schema.mjs` → `study-draft-schema`, `reading-plan-schema`, `group-simulation-schema`（3 条）
    - `core/task-runner.mjs` → `onebot`（1 条）
    - `core/backup.mjs` → `reading-plan-schema`（1 条）
  - **落地动作**：
    - 建立纯内核 IoC 扩展槽 `app/core/kernel/kernel-hooks.mjs` 与内置核心切片 `app/core/kernel/builtin-features.mjs`；
    - 剥离 5 个可选业务至 `app/core/features/{bili,web-study,qq-onebot,groups,proactive-contact}/index.mjs`，统一由组合根 `app/core/features/index.mjs` 装配注册；
    - 彻底切断 `service.mjs`、`schema.mjs`（同步转为声明式 V1–V12 迁移循环与顺序无关 `TABLE_COLUMNS` Proxy）、`task-runner.mjs` 与 `backup.mjs` 对可选业务的静态依赖。
  - **验收标准**：`npm run arch:check` 报告 **0 条 `core-kernel-no-optional-feature-leak`**（总警告 23 → 9）；规则在 `app/.dependency-cruiser.cjs` 升级为 `severity: 'error'` 并覆盖 `^core/features/`；`service.mjs` 直接本地依赖由 29 降至 **10**；新增 `app/test/kernel-isolation.test.mjs` 验证洁净进程零可选业务加载与纯微内核可运行。

- [x] **ARCH-03：拆分巨石核心模块 `memory-store.mjs` 与消除 `schema.mjs` 重复迁移块**
  - **现状问题**：
    1. `app/core/memory-store.mjs` 达 2,074 行，含 6 处 CC > 25 热点（最高 CC=40），职责涵盖作用域解析、设定历史、来源/记忆溯源核对、记录写入/撤回、召回与上下文装配验证。
    2. `app/core/schema.mjs`（原 455 行）含 V1–V11 大量重复的表列校验模板代码。
  - **落地动作**：
    - 将 `app/core/memory-store.mjs` 拆分为 `app/core/memory/` 下 9 个高内聚单向模块（`shared.mjs` 45 行、`scope.mjs` 185 行、`persona.mjs` 293 行、`provenance.mjs` 393 行、`record-writes.mjs` 301 行、`record-lifecycle.mjs` 225 行、`recall.mjs` 276 行、`context-build.mjs` 329 行、`context-verify.mjs` 179 行），`memory-store.mjs` 保留 36 行 `MemoryStore` 兼容门面（非枚举原型绑定 + 重复方法防御），并将全部 6 处 CC > 25 热点降至 max CC = 20；
    - `app/core/schema.mjs`（406 行，max CC = 21）已收敛为声明式 V1–V12 迁移循环与通用表列校验器；
    - 同步更新 `tools/package-friend-trial.py` 的 `CORE` 白名单。
  - **验收标准**：全部拆分文件 ≤ 400 行（`schema.mjs` 406 行 ≤ 500 行）、全部函数 CC ≤ 25（`memory/` max CC = 20、`schema.mjs` max CC = 21）、零循环依赖与零新增死导出、记忆/撤回/迁移全套测试 100% 通过。

---

## Stage 3 — 桌面层与核心 API “N 合 1”大瘦身（彻底砍掉平行实现）

> **阶段目标**：消除 4 套桌面入口、23 个历史阶段补丁壳、3 套对话回合接口、9 条 `desktop-no-tools-dependency` 警告，并在 Vue 3 透明桌宠就绪后移除冗余桌宠栈。

- [x] **CONSOL-01：合并 4 套桌面入口与历史阶段外壳 → 1 套 `main.mjs` + `Capabilities`**
  - **现状问题**：`app/desktop/main.mjs`、`review-main.mjs`、`friend-complete-main.mjs`、`app/trial/main.mjs` 四套入口并存，以及 7 条剩余 `desktop/trial -> ../tools/verify-*.mjs` 依赖警告。
  - **落地动作**：
    - 提炼纯 ESM 声明式配置 `app/desktop/host-profile.mjs`（零 Electron 依赖，覆盖 `standard` / `rehearsal` / `readonly-recovery` / `review` / `friend` / `friend-complete` / `standalone` / `daily` / `core-edition` / `origin-trial` / `trial` 全档位与 `capabilities`、`resolveEarlyWindowData`）；
    - 将 4 套桌面入口收敛为单一 `app/desktop/main.mjs`（`startDesktopHost`，同步完成协议注册、AppUserModelId、安全开关与早期 `userData` 绑定，再按 `runtime` 路由至 `desktop/hosts/standard-host.mjs`、`desktop/hosts/rehearsal-host.mjs`、`trial/host.mjs` 与可选 `desktop/hosts/complete-extensions.mjs`），删除 `review-main.mjs`、`friend-complete-main.mjs`、`trial/main.mjs`；
    - 实窗验收全部改为控制反转（IoC）：新增 `tools/run-host-verify.mjs` 由 `tools/` 主动导入 `../app/desktop/main.mjs` 并注入 `loadDriver`，彻底消除 `app/desktop/` 与 `app/trial/` 对 `../tools/` 的全部反向依赖，将 `desktop-no-tools-dependency` 从 `warn` 升级为 `error`（全仓库 `depcruise` 达成 **0 errors, 0 warnings**）；
    - 同步更新 `app/package.json`、5 个历史打包白名单与实窗验收脚本，新增 `app/test/host-profile.test.mjs`。
  - **验收标准**：桌面入口收敛为 1 个；`desktop-no-tools-dependency` 警告清零并升级为 `error`；所有启动模式、恢复安全测试与打包校验全绿。

- [x] **CONSOL-02：收敛 3 套对话/回合提交 API → 统一 `TurnService`**
  - **现状问题**：`chat.send`、`core.turn.*`、`review.turn.*` 与 `private.draft.*` 并行维护各自的校验与读取逻辑。
  - **落地动作**：
    - 新增唯一事实来源 `app/core/turn-service.mjs`（`TurnService` 注册为内核内建服务 `studio.turns`），统一承载私聊发送（`send`）、私有会话作用域核对（`verifyPrivateScope`）、编号回合幂等去重与冲突检测（`bind` / `submitScoped`）、草稿原子消费、状态查询（`statusScoped`）、撤回校验输出读取（`readScoped`）与停止（`stop`），并统一通过微内核 `onUserActivity` 钩子通知可选业务；
    - `app/core/core-turn-api.mjs` 收敛为 2 行兼容转发门面；`Studio.chat`、桌面 `commands/conversation.mjs` 与 `review-policy.mjs` 全部移除重复校验/路由逻辑并下沉至 `studio.turns`；新增标准 IPC 动作 `turn.submit` / `turn.status` / `turn.read` / `turn.stop`（`chat.send` / `chat.stop` / `core.turn.*` / `review.turn.*` 保留为薄别名）；
    - 同步修复 `TurnStatusArgs` / `TurnReadArgs` 类型契约并重生成 `studio-api.d.ts`，`createIpcDispatcher` 透传结构化领域错误码，新增 `app/test/turn-service.test.mjs`。
  - **验收标准**：回合提交核心路径只有 1 套实现；幂等性、单写锁、崩溃恢复、安全模式与草稿连续性测试全部通过。

- [x] **CONSOL-03：外部可选能力统一适配器化（语音 / 向量检索 / Godot 世界 / 媒体）**
  - **现状问题**：`friend-voice.mjs`、`integration-recall.mjs`、`friend-world*.mjs`、`friend-qq.mjs` 散落在 `desktop/` 中与宿主紧耦合；设置里仍残留对外部 `ffmpeg` 的历史心智负担（实际 GIF 已由内置 `sharp` 支持）。
  - **落地动作**：
    - 在 `app/desktop/adapters/` 统一建立 `createAdapterRegistry` 标准健康探测契约（`index.mjs`）及 5 个标准外部能力适配器：`media-adapter.mjs`（`IMediaAdapter`）、`recall-adapter.mjs`（`IRecallAdapter`）、`voice-adapter.mjs`（`IVoiceAdapter`，并发 `probe()` 合并去重避免重复冷启动 PowerShell）、`world-adapter.mjs`（`IWorldAdapter`）与 `qq-adapter.mjs`（`IQqAdapter`），全部支持缺失依赖零报错优雅降级；
    - 接入 `standard-host.mjs`、`rehearsal-host.mjs`、`complete-extensions.mjs`、`friend-extensions.mjs` 与 `review-policy.mjs`，新增只读 IPC `adapters.health`（安全模式可读）并在 `snapshot.integration.adapters` 与 Vue 3 `SettingsView.vue` 实时回报能力状态；
    - `app/core/media.mjs` 将默认 GIF 分镜调整为优先走内置 `sharp`（仅在显式配置自定义路径时尝试外部 FFmpeg），并更新旧设置页提示与评审说明文档；新增 `app/test/desktop-adapters.test.mjs`。
  - **验收标准**：无外部依赖时主应用零报错启动并明确回报可用能力列表；外部依赖就绪时即插即用。

- [x] **CONSOL-04：桌面宠物 4 合 1（Vue 透明窗接管后砍掉 Python 桌宠与第三方外挂壳）**
  - **前置条件**：Vue 3 前端（`app/web/`）完成轻量透明桌宠子页面（`app/web/pet.html` + `PetApp.vue` 已就绪）。
  - **现状问题**：原同时维护 `pets.mjs`、`native-companion/`（3000+ 行 Python/Win32）、`coop-motion-window.mjs`（读 Coopanion 第三方目录）、`friend-pets.mjs`。
  - **落地动作**：
    - `app/desktop/pets.mjs` 统一承载透明桌宠窗口，支持 Vite 开发态 `pet.html` 与生产态 `app/web/dist/pet.html`（缺省回退 `app/ui/pets.html`），收敛 `main.mjs`、`review-main.mjs`、`review-policy.mjs`、`friend-complete-main.mjs`、`friend-extensions.mjs` 全部桌宠命令至单一 `DesktopPets`；
    - 完整删除 `native-companion/`、`app/ui/coop-motion/`、`app/desktop/native-companion.mjs`、`app/desktop/coop-motion-window.mjs`、`app/desktop/coop-motion-preload.cjs`、`app/desktop/friend-pets.mjs` 及对应旧验证/暂存脚本（顺带消除了 2 条 `desktop-no-tools-dependency` 警告，9 → 7）；
    - 同步更新 IPC 契约目录、Ruff/CI、打包白名单并新增 `app/test/desktop-pets.test.mjs`。
  - **验收标准**：桌面宠物交互功能完整，仓库移除全部 Python/Win32 桌宠与第三方 Coopanion 外挂壳，全量前后端与打包校验全绿。

---

## Stage 4 — 构建与分发体系现代化（消灭手写白名单打包器）

> **阶段目标**：告别 5 个手写 150 个文件清单的 Python 打包脚本，回归标准 Electron 工程构建体系。

- [x] **BUILD-01：用 `electron-builder` + 轻量安全预检脚本替换 5 个 `tools/package-*.py`**
  - **现状问题**：`tools/package-{friend-trial,review,friend-full,standalone,friend-complete}.py` 各自手工维护文件白名单，维护成本高且强耦合旧目录结构。
  - **落地动作**：
    - 引入 `electron-builder` 与声明式配置 `app/electron-builder.yml`（启用 ASAR 并自动解包 `sharp`/`@img` 原生二进制，产出 Windows x64 免安装目录与便携 ZIP），在 `app/package.json` 提供单命令 `npm run preflight` / `preflight:release` / `build:dir` / `build:win`；
    - 新增独立安全预检与清单脚本 `tools/preflight-security.mjs`（含 `app/test/preflight-security.test.mjs` 回归测试），守住明文密钥/个人路径扫描、Electron 沙箱与生产 CSP 不变量校验、禁止状态文件入包检查与确定性 SHA-256 `build-manifest.json` + `SHA256SUMS.txt` 生成；
    - 解耦 `tools/stage-friend-recall.py`，正式下线 5 个手写白名单 Python 打包器（`package-{friend-trial,review,friend-full,standalone,friend-complete}.py`）及 2 个绑定旧打包器的归档验收脚本，同步更新 `.github/workflows/ci.yml`、`README.md`、`AGENTS.md` 与项目技能文档。
  - **验收标准**：单条命令完成 `app/web` 构建 + 安全预检 + Electron 打包 + SHA-256 清单生成；5 个旧 Python 打包脚本下线且 CI / 测试全绿。

---

## 归档：已完成基线（Phase 1–3，提交 `1c68151`..`b537c7e`）

- [x] **BASE-01**：内置 `sharp` GIF 分镜回退，消除 `ffmpeg` 硬依赖；测试临时目录全部迁移至 `os.tmpdir()`（`1c68151`）。
- [x] **BASE-02**：清理 9 个过期脚本与 50 个历史一次性失效测试，修复 65 处 Ruff 告警（`00cd8cf`）。
- [x] **BASE-03**：建立 ESLint、Prettier、`dependency-cruiser`、Ruff、`.editorconfig` 与 GitHub Actions CI（`b6f2fd9`）。
- [x] **BASE-04**：Prettier 展开并统一格式化 157 个单行压缩前端/后端文件（`1db6bbf`）。
- [x] **BASE-05**：拆分 `desktop/commands.mjs`（CC 200 → 10）、`Studio.generate`（162 → 22）、`review-policy.mjs`（134 → 22）、`memory-store.mjs`（107 → 37）、`ui/app.js`（8,909 行拆为 9 个零环视图模块，max CC → 34）、`native-companion/bridge.py` 与 `tools/_friend_check_common.py`（`4ebce5d`..`b537c7e`）。

## 接手版日用验收

本阶段在当前 Windows 电脑验收日用流程，覆盖本机模型连续私聊、记忆原话与撤回、编号回合重开、备份与只读恢复，以及日用桌宠。

- [x] Vue 私聊从原消息保存记忆。自动化用合成资料验证了源消息撤回后停止召回，同时仍可查阅历史原话。
- [x] 原档试接提交走编号回合，草稿按会话保存。在打包运行时中用合成原档续写到第二稿，并核对了源库哈希。
- [x] 日用单机档的已核验纯文字私聊走编号回合。自动化覆盖回执丢失时的原编号重试，以及带图、记忆提案和剧情会话的发送路径。
- [x] Windows 包默认进入独立单机档。包内已核对 Vue 主界面、桌宠资源、隔离恢复页面、SQLite V12 和本机备份恢复。
- [x] 自动化覆盖客厅位置变动、桌宠按角色同步状态、暂停，以及回原私聊的事件。
- [x] 工作台、快捷命令和主舞台按宿主开放范围显示功能入口。原档试接提供共同空间查阅，群组写入和客厅发话按档位权限控制。
- [x] 模型页接回本机示例。新包的运行时已验证单机档启用示例，专项回归覆盖切换后角色身份和人设版本，以及原档试接的模型配置权限。
- [x] 16 个旧测试文件使用统一的系统临时目录。Windows 上的默认套件实测 1000 项通过、4 项按条件跳过、0 失败。
- [x] 编号回合被明确拒绝时保留草稿。编号与正文冲突须由用户重新发送。受理回执丢失时，界面按原编号查回执。
- [x] 原档试接首开进入绑定的私聊。回归覆盖宿主后台刷新先返回时的导航，以及随后自行回客厅。
- [x] 同一会话刷新时可继续核对出处，切换会话时关闭出处。记忆书架按宿主核对结果显示「可召回」和「仅查阅」。
- [x] Vue 记忆提案可查看原话、采纳或婉拒。决定使用当前提案的版本和核对值，来源失效后停用采纳。Vue 回归 32 项通过。
- [x] Windows x64 候选 `handoff-2026-12-04.3` 的 ZIP 逐项核对了 121 个文件。用包内运行时和页面复测了私聊、编号回合、原话核对与撤回、记忆提案采纳、桌宠位置同步、隔离恢复查阅和合成原档续稿，源库哈希一致。候选目录中的 `verification.json` 和 `SHA256SUMS.txt` 记录了对应结果。
- [x] 原档试接仅在绑定私聊展示记忆写入入口，其他私聊仍可查阅原话。按宿主策略隐藏新建角色、新主题、家庭记事写入和备份恢复入口，保留安全模式。Vue 33 项和包内原档界面回归均通过。
- [x] 从旧项目参考目录找到 2026 年 11 月 7 日的三个构建，按测试固定的 SHA-256 核对后，在临时目录用新包和旧构建完成合成资料往返。历史兼容 23 项通过，迁移、撤回、人设连续性、回合和隔离恢复专项 99 项通过。
- [x] 实窗工具支持 `--report`，记录候选的 `CoNest.exe` 和 `app.asar` 的 SHA-256、Electron 的退出状态和实窗验证结果。实窗流程会核对三个独立窗口的句柄、桌宠截图的透明像素，以及恢复副本在只读查阅前后的文件名和校验值。
- [x] 第 4 批候选修复了编号回合回执丢失后，同一段正文通过附图或记忆提案再次提交的问题。用合成资料在包内界面复测了原编号重试，SQLite 的历史只新增了一条消息。候选 ZIP 核对了 121 个文件，Vue 37 项通过，资料边界专项 40 项通过。[第 4 批验收记录](../release/handoff-2026-12-04.4/verification.json)
- [x] 实窗工具逐项核对运行时版本、三个窗口、桌宠透明像素和隔离副本校验值。报告缺字段、截断或重复时会判为失败，并保留 Electron 的退出码。报告判定的 3 项回归通过。
- [x] 第 4 批用当前 Windows 用户重新解包后，直接启动 `CoNest.exe`，观察到真实主窗口和新建的测试资料库。三窗口验收使用校验过的同版本 Electron 和第 4 批的 `app.asar`，共通过 5 轮。实测覆盖客厅位置同步、透明像素、桌宠暂停、返回原私聊和隔离副本只读查阅。恢复副本查阅前后的文件名和 SHA-256 一致。[启动记录](../release/handoff-2026-12-04.4/desktop-fresh-extraction.json) · [三窗口报告](../release/handoff-2026-12-04.4/desktop-verification.json)
- [x] 第 4 批完成本机初版验收。ZIP 内 121 个文件经逐项核对，命令行与 Windows 合成语音回归通过，交付校验和验收记录已归档。[第 4 批验收记录](../release/handoff-2026-12-04.4/verification.json)
- [x] 第 5 批允许先读取本机免密模型列表，再为当前伙伴保存配置。切换地址时清空旧密钥、丢弃迟到的列表。用真实本机模型验证了首次回复和重开后的聊天与原话记忆，角色、人设版本和私聊保持连续。ZIP 中 121 个文件经校验，直接启动与三窗口验收通过。[第 5 批验收记录](../release/handoff-2026-12-04.5/verification.json)
- [x] 第 6 批调整客厅、私聊和设置的布局。新资料默认收起右侧栏，私聊输入区单独占一行，设置改为文字入口。用 1,240 和 940 像素宽的实窗复核浅色、深色、记忆入口及窄窗设置。主窗口、透明桌宠、隔离恢复和真实本机模型首聊复测通过。[第 6 批验收记录](../release/handoff-2026-12-04.6/verification.json)
- [x] 桌面界面回退到第 5 批。重新构建的 8 个前端文件与第 5 批归档逐项一致。三栏玻璃风格来自重构分支 `d897006`，接手点 `f46371a` 已包含这套界面。更早的 `main` 基线 `e545ad4` 使用 `app/ui` 的原生页面。[第 5 批回退验收](../release/handoff-2026-12-04.5/rollback-verification.json)
- [x] 第 7 批可在「工作台 → 安全」按登记编号打开最近的恢复副本。Windows 实窗验证该操作直接打开只读窗口，查阅前后的副本文件和校验值一致。手动选择副本的入口继续可用。[第 7 批验收记录](../release/handoff-2026-12-07.7/verification.json)
- [x] 第 8 批把记忆面板中的便签草稿、更正和操作回执绑定到对应角色及会话。用 Windows 实窗验证切换角色再切回可继续编辑，用回归测试验证迟到的撤回回执不会关闭另一段会话的原文窗口。已验证重启后可直接打开同一份恢复副本。[第 8 批验收记录](../release/handoff-2026-12-07.8/verification.json)
- [x] 第 9 批用 Windows 实窗验证，同一次运行中收起再打开记忆面板，原会话的便签与更正草稿仍可继续编辑。已有新版本时显示当前内容，停用旧草稿的保存入口，核对后可以从新版继续更正。[第 9 批验收记录](../release/handoff-2026-12-07.9/verification.json)
- [x] 第 10 批在编号私聊的输入区显示受理和回复状态。Windows 实窗使用合成本机服务复测了断线、服务拒绝和恢复后的下一条消息。断线回合沿用原编号再次提交时，聊天历史里仍只有一条原话，也没有再次请求模型。[第 10 批验收记录](../release/handoff-2026-12-07.10/verification.json)
- [x] 第 11 批在 Windows 实窗复测了带图和开启记忆提案的私聊。提交被拒绝时保留草稿和附件。正文已入库后遇到模型断线，界面清空这次已保存的输入，原私聊显示回复待核对，历史只保留一条原话。模型恢复后，新的记忆提案可以生成并进入待确认列表。[第 11 批验收记录](../release/handoff-2026-12-07.11/verification.json)
- [x] 第 12 批把已核验私聊的纯文字、附图和记忆提案都接到编号回合。实窗从正文入库后截断回执并重开应用，三种私聊都按原编号确认了消息。重复使用同一编号时，每次只保留一条原话和一次模型调用。[第 12 批验收记录](../release/handoff-2026-12-07.12/verification.json)
- [x] 第 13 批恢复了第五版「两侧守护」图标。用 Windows 从新 `CoNest.exe` 提取的 32 像素图标与原图逐像素相同，程序里的 7 种图标尺寸也逐一核对。实窗确认左上角门牌加载了对应原图。[第 13 批验收记录](../release/handoff-2026-12-07.13/verification.json)
- [x] 第 14 批修复了单机版重开后未发草稿丢失的问题。Windows 实窗验证原私聊可恢复正常退出前的最新编辑。暂未查到回执且附图已过期时，重新选择或取消附图都能按原编号手动发送，各保留一条消息。[第 14 批验收记录](../release/handoff-2026-12-07.14/verification.json)
- [x] 第 15 批每页私聊历史只核对一次撤回见证，仍逐条检查来源。Windows 打包版本用 60 条合成原话对照，底层读取中位数从 419.88 毫秒降到 15.91 毫秒，原话和顺序一致。撤回后原话仍可查，见证失败时该页保留原话供查阅，所有条目停止召回。[第 15 批验收记录](../release/handoff-2026-12-07.15/verification.json)
- [x] 第 16 批在 Windows 实窗关闭仍在流式回复的私聊，重开后按原编号显示「消息已保存，回复结果待核对」。原话只保存一次，半截回复未入库，模型未再次调用，另一段私聊仍能恢复自己的草稿。[第 16 批验收记录](../release/handoff-2026-12-07.16/verification.json)
- [x] 第 17 批将 Vue 和 TypeScript 主工作台、桌宠纳入原有 `arch:check`，移除客厅类型定义引起的循环引用。回归验证拦截 Node、Electron 和宿主的运行时导入，允许 IPC 类型引用。[第 17 批验收记录](../release/handoff-2026-12-07.17/verification.json)
- [x] 第 18 批用第 16 批 Windows 包核对 V6、V9、V10 合成旧库升级到 V12。V7、V10、V11 各自验证了切片未注册时安全报错和迁移异常时回滚。用旧版生成的三种备份复核隔离恢复，其中 V6 备份在 Windows 只读窗口显示了原话。[第 18 批验收记录](../release/handoff-2026-12-07.18/verification.json)
- [x] 第 19 批在所有窗口关闭后移除宿主请求处理器。Windows 实窗在宿主开始退出后发出读取和写入请求，两者均收到 `REVIEW_EXITING`。生成中关窗的回合恢复、三窗口、原图标和旧库迁移已用同一打包版本复测。[第 19 批验收记录](../release/handoff-2026-12-07.19/verification.json)
- [x] 第 20 批在 Windows 解压版和 ZIP 的打包流程中验证包内迁移代码。真实构建完成 V6、V9、V10 三种合成旧库升级与旧版备份隔离恢复，省略群聊切片的测试构建在生成 ZIP 前失败。[第 20 批验收记录](../release/handoff-2026-12-07.20/verification.json)
- [x] 第 21 批把编号私聊的六种重开场景并入常规 Windows 实窗验收。`arch:check` 增加核心体量及复杂度检查，报告新增超线和基线热点的继续增长。[第 21 批验收记录](../release/handoff-2026-12-07.21/verification.json)
- [x] 第 22 批便携试用包升至 0.27.1。私聊的「本轮记忆依据」按需核对记忆版本和来源原话。Windows 实窗核对了跨角色拒绝、更正后隐藏旧版正文、新回复采用第 2 版，以及撤回后隐藏正文并保留聊天历史。Vue 回归覆盖了迟到返回和来源核对失败。[第 22 批验收记录](../release/handoff-2026-12-07.22/verification.json)
- [x] 第 23 批 `0.27.2` 用明确的双字称呼、带引号的姓名和字母数字代号核对私聊记忆。Windows 实窗覆盖相似称呼、缺细节、改期和撤回。用实际本机模型验证了同版重开、从 `0.27.1` 续用测试资料以及撤回记忆保持不可召回。[第 23 批验收记录](../release/handoff-2026-12-07.23/verification.json)
- [x] 第 24 批 `0.27.3` 将模型请求和上下文状态并入重启与隔离恢复共用计划。准备阶段中断时记为未提交，释放已有预留。已经记录提交的请求保留待核对状态。请求、任务和尝试的提交状态在一个事务中保存。使用最终包内代码验证了 50 次子进程强制终止，并复测只读恢复。[第 24 批验收记录](../release/handoff-2026-12-07.24/verification.json)
- [x] 第 25 批 `0.27.4` 修复照片和相册的同义问法漏召回。本机实窗验证能找到原话，缺价格时要求进一步确认，撤回后停止召回，并在只读恢复窗口翻页找到历史原话。实际本机模型重开后可继续核对相册颜色。[第 25 批验收记录](../release/handoff-2026-12-07.25/verification.json)
- [x] 第 26 批 `0.27.5` 将主窗口的资料变更通知合并到一个桌面监听。实窗同时展开 12 条「本轮记忆依据」，撤回来源后两处已打开的原话均隐藏，切换伙伴会清除展开状态。复测未再出现监听数量警告。[第 26 批验收记录](../release/handoff-2026-12-07.26/verification.json)
- [x] 第 27 批 `0.27.6` 修复自行车轮胎的同义问法。实窗验证了汽车维修和车锁金额的干扰、缺价格时澄清，以及撤回来源后保留历史。本机模型在重开后仍能依据同一原话答出修补套件。固定样本首条命中从 9/13 提升到 10/13，7 条不确定问句均未选中记忆。[第 27 批验收记录](../release/handoff-2026-12-07.27/verification.json)
- [x] 第 28 批 `0.27.7` 修复「就寝前那台风扇」的同义问法。实窗覆盖空调、午睡安排、缺操作、两条约定相反和撤回后保留历史。实际本机模型在重开后仍能依据同一原话答出关掉风扇。固定样本首条命中从 10/13 提升到 11/13，7 条不确定问句均未选中记忆。[第 28 批验收记录](../release/handoff-2026-12-07.28/verification.json)
- [x] 第 29 批 `0.27.8` 修复山坡野餐和咖啡机蒸汽管的同义问法。主题和证据规则从召回排序中拆出时，20 条固定样本的结果逐项一致。加入新规则后，有答案的首条命中从 11/13 提升到 13/13，7 条不确定问句均未选中记忆。本机模型复测了两种问法在重开与撤回后的表现。[第 29 批验收记录](../release/handoff-2026-12-07.29/verification.json)
- [x] 第 30 批 `0.27.9` 对明确追问旧记录且证据不足的文字私聊直接保存本机澄清。真实模型实测确认撤回后正文和依据都请用户确认，这轮没有登记模型请求。新的咨询仍调用模型。再重开可按原编号读取澄清回复与依据。故障注入复核了写入失败时两者一起回滚。[第 30 批验收记录](../release/handoff-2026-12-07.30/verification.json)
- [x] 第 31 批 `0.27.10` 复测同一话题的普通咨询和明确追问。实际本机模型在新野餐咨询中给出建议，依据为零条。明确追问核对了原话，撤回后请用户补线索。[本机模型验收](../release/handoff-2026-12-08.31/local-model-picnic-verification.json)
- [x] 第 31 批让记忆书架和私聊输入框在 `940 × 640` 窗口里同时可用，书架长标签可换行。消息旁的「记住」一直可见，实际点选保存并重开后，同一条消息仍显示「已记住」。[第 31 批验收记录](../release/handoff-2026-12-08.31/verification.json)
- [x] 第 32 批 `0.27.11` 为只问旧记录且有单条文字或概念证据支持所问细节的文字私聊直接引用记录。对照「检查餐盒」曾被答成「检查野餐篮」的样本，实窗在两次启动中重复问六次，六次均照录核对过的记录，模型请求计数未增加。继续参考旧约定或另开新咨询时实测调用模型。测试同时覆盖更正、撤回、原编号回读和写入依据失败时整轮回滚。[第 32 批验收记录](../release/handoff-2026-12-08.32/verification.json)
- [x] 第 33 批 `0.27.12` 在右栏切换为收起的同一次界面更新中释放聊天区。用实窗鼠标事件在两种窗口尺寸切换伙伴和开合右栏各 24 次，收起耗时中位数由 506 毫秒降至 15 毫秒。重开后仍读到上次展开的偏好，便签在切换伙伴、收起和重开书架后继续显示。[第 33 批验收记录](../release/handoff-2026-12-08.33/verification.json)
- [x] 第 33 批用三次短间隔启动复测真实本机模型连续私聊。重开原会话后模型接上「给窗台上的薄荷浇三勺水」，换话题后给出两个书签名。撤回这条计划的来源后，聊天原文仍可查，依赖来源的旧编号回复停止提供正文。[本机对话实测](../release/handoff-2026-12-08.33/local-model-continuity.json)
- [x] 第 34 批 `0.27.13` 重开可直达上次停留的本机伙伴和私聊主题。用同一个伙伴的两条主题在新旧 Windows 包实测，从点伙伴和主题两次缩减到零次。原主题的历史、编号回复和未发送草稿可读回，另一主题的草稿保留在自己的输入框。主动回客厅或上次主题已关闭时，从客厅打开。[第 34 批验收记录](../release/handoff-2026-12-08.34/verification.json)
- [x] 第 35 批 `0.27.14` 在普通私聊接通「聊天记录」，支持更早消息、按原话查找和定位前后文。Windows 窄窗实测按顺序读完 137 条，切到同一伙伴的另一主题后只查到该主题的内容。撤回原话仍可查看，那里标记「仅供查看」。重开后可在原主题继续查询，原草稿仍在输入框。直接运行解包程序复测了按 `Z-42` 定位。[第 35 批验收记录](../release/handoff-2026-12-08.35/verification.json)
- [x] 第 36 批 `0.27.15` 为可编辑的本机私聊自动保存文字草稿。Windows 实测输入两个主题、等待保存、强制结束进程并重新进入，两份草稿均完整恢复。清空和显式发送后重开，对应草稿为空，发送原话只有一条。直接运行解包程序也复测了强制结束与原草稿恢复。[第 36 批验收记录](../release/handoff-2026-12-08.36/verification.json)
- [x] 第 37 批 `0.27.16` 把最近的私聊位置写进本机资料库。Windows 在两个主题间切换并强制结束进程，旧包重开先到客厅，新包直接回原伙伴和主题，读回各自的草稿。直接运行解包程序复测了强制退出和零点击恢复。已关闭的主题经启动时核对后回到客厅。[第 37 批验收记录](../release/handoff-2026-12-08.37/verification.json)
- [x] 第 38 批 `0.27.17` 接通单机版客厅的小屋日常。三次从源码启动 Windows 实窗，在隔离资料和测试时钟下，角色第一次由后台定时器自动读到第 3 页，重开到次日保留书签并休息，第三天从原书签继续读到第 6 页。客厅和桌宠都可回到同一角色的本机私聊。活动经过 SQLite 落盘，三次启动的模型请求均为零。[第 38 批验收记录](../release/handoff-2026-12-08.38/verification.json)
- [x] 第 39 批 `0.27.18` 在桌宠上显示同一角色最近的小屋活动。Windows 实窗隐藏客厅后，后台定时器触发读书，桌宠随即显示。次日重开显示「补记」，暂停和回家均收起活动。位置继续读客厅的当前分配，两次启动的模型请求均为零。[第 39 批验收记录](../release/handoff-2026-12-08.39/verification.json)
- [x] 第 40 批 `0.27.19` 让同一位伙伴的本机主私聊能按最近一段已结束的离家记录回答近况，紧接着追问可回答书签页码。两次 Windows 源码启动实测了运行时阅读和次日补记。回复可打开原记录。撤回后，客厅原记录可查阅，依赖它的编号回复停止提供正文，同样的问法改为说明无可核对记录。[第 40 批验收记录](../release/handoff-2026-12-08.40/verification.json)
- [x] 第 41 批 `0.27.20` 接通短时离家的阅读。隔离资料实窗在固定作息时段之外运行，离开满 10 分钟后后台记录阅读，桌宠与客厅同步显示书签。当天第二次离开 12 分钟保留原页，重开错过短读时间的片段没有生成短读记录。「回家聊聊」从客厅直接打开同一角色的本机私聊，由两次点击缩为一次。[第 41 批验收记录](../release/handoff-2026-12-08.41/verification.json)
- [x] 第 42 批 `0.27.21` 在最近一次没有新活动时提供「查看此前活动」，一次点击打开同一位伙伴前一段有内容的记录。Windows 实窗分别问「刚才」和「今天」，核对了最近一段与同一天两段活动、书签追问、跨午夜和撤回。撤回早上的来源后，重新查询只引用午后的记录。[第 42 批验收记录](../release/handoff-2026-12-08.42/verification.json)
- [x] 第 43 批 `0.27.22` 让主私聊标题和桌宠使用同一份小屋活动。Windows 实窗核对了运行时阅读、跨日重开的补记、切换伙伴、正在接话及回家后的状态。全局、角色或当前会话暂停时，私聊会停用发送并保留草稿。[第 43 批验收记录](../release/handoff-2026-12-08.43/verification.json)
- [x] 第 44 批 `0.27.22` 用相同 SHA-256 的 Electron 文件复现低完整性标记引起的开窗前退出。将运行时放到当前用户的普通目录，普通源码入口和本机快捷方式的启动命令都能开窗。启动跟踪验证普通入口自动返回私聊。另两次源码实窗在正常退出后读回原伙伴、原主题及逐字相同的两行草稿，另一主题的草稿仍保存在各自范围。[第 44 批验收记录](../release/handoff-2026-12-08.44/verification.json)
- [x] 共栖迭代表 T15。Windows 标准单机模式的两次源码实窗使用隔离档和受控时钟。「趁我不在的时候，在客厅有没有做点什么？」和「我回来啦，你刚才在干嘛？」引用同一次阅读。客厅、桌宠和私聊记录对应，跨天重开后同一角色可接着回答书签页码。另一角色无法读取出处，撤回后再问显示缺少可核对记录。这些近况回合的模型请求为零。[问法与范围回归](../app/test/home-away-host.test.mjs)
- [x] 共栖迭代表 D02（T03、T04），源码构建 `rc.1-106a0992`。普通桌面私聊按来源核对后的现行记忆接话，将被更正的完整来信及其当轮回复移出模型上下文，聊天记录和来源原话仍可查询。Windows 标准单机实窗用本机模型核对了第 2 版「一分糖」。今天这杯及其追问答「三分糖」，再问平时和重开仍答「一分糖」，记忆指针保持在第 2 版。另一角色读不到原话。同一构建也复测了 T15 的两种首问和书签接续。[第 45 批验收记录](../release/handoff-2026-12-08.45/verification.json)
- [x] 共栖迭代表 D01，源码构建 `rc.1-1d3053c2`。Windows 实窗在同一角色有进行中的共创时，主输入框仍按日常私聊发送。故事面板的发送按钮生成本轮唯一一稿，私聊草稿可以留待另发。共创长回复可按需展开。用同一本机模型复测六轮日常对话，回复完成时间中位数由 24.5 秒降至 7.6 秒。重开复测记忆更正和小屋书签接续。[本机实窗对照](../release/handoff-2026-12-09.1/verification.json)
- [x] 源码构建 `rc.1-5b7297c1`。主私聊收到明确的陪坐、安静或晚安时，本机一句收尾。Windows 实窗在模型接口离线时发送四条，约 0.30–0.48 秒显示回复，重开可查。询问已识别的小屋近况时，私聊可说明记忆同步关闭、离家尚未结束或缺少记录。复查了跨天书签、角色隔离和撤回。[Windows 实窗记录](../release/handoff-2026-12-09.2/verification.json)
- [x] 源码构建 `rc.1-dfeff420`。同一条日常消息同时问小屋近况和个人偏好时，沿用普通私聊并带入对应的活动和记忆原话。Windows 实窗用同一个本机模型对照，回复从虚构整理旧物改为按记录读到第 2 页，并答对第 2 版甜度。81 条记忆的书架刷新中位时间从 602 毫秒降至 17 毫秒，单问小屋近况从 2.63 秒降至 0.26 秒。复测了跨角色和撤回。实测回复仍漏接了用户说的疲惫。[Windows 实窗对照](../release/handoff-2026-12-09.3/verification.json)
- [x] 源码构建 `rc.1-7e1a19c7`。一句里同时请伙伴陪坐和问小屋近况，Windows 实窗用一条回复接住两件事。单次同句对照从 7.11 秒降至 0.55 秒。撤回活动出处后，仍回应陪坐，活动改为提示缺少可核对记录。[Windows 实窗对照](../release/handoff-2026-12-09.4/verification.json)
- [x] 源码构建 `rc.1-db46169c`。后台刷新时保留私聊阅读位置，切换伙伴时立即换掉原会话的消息列表。收到保存回执后主动显示原话。Windows 实窗在本机模型等待期间已看到消息，切走再回来均已核对，原话只保存一条。[Windows 实窗对照](../release/handoff-2026-12-09.5/verification.json)
- [x] 源码构建 `rc.1-09bab811`。读取一页私聊时复用同页已核对的上游出处。48 轮合成私聊在 Windows 实窗切回伙伴并看到末条消息的中位耗时由 483 毫秒降至 71 毫秒。撤回首条来信后，历史保留原文，依赖它的回复停止提供可引用状态。[Windows 实窗与本机对照](../release/handoff-2026-12-09.6/verification.json)
- [x] 源码构建 `rc.1-bd4dd21e`。主私聊明确说「先让我说完」时，本机回「好，我在听」。同句实窗对照约 6.00 秒和 0.16 秒。接口离线仍可回应，重开后从原回合查得。QQAgent 候选也识别句末的明确请求，取消同会话未发送的旧建议。本机模型与模拟 QQ 端核对了唯一一次发送。[共栖实窗对照](../release/handoff-2026-12-09.7/verification.json) [QQ 候选验证](../../QQAgent-自研原型/runtime/private-listen-tail-verification.json)
- [x] 日常问法可接上有出处的个人习惯。Windows 实窗用隔离档问出「蓝色封皮的云栖册」，耗时 213 毫秒。只存了物品而被问时间时，请用户补充。撤回后旧编号回复停止提供正文，重开后继续澄清。另一位伙伴能接上自己的「鸟鸣册」。[习惯接续验收](../release/handoff-2026-12-09.8/habit-verification.json)
- [x] 单机源码实窗接通角色授权、按时段的站内问候、今日勿扰和通知跳转。用合成模型和通知替身验证了默认关闭、同日一次、切换伙伴、后台更新时保留设置草稿，以及用户先发消息时取消迟到的问候。客厅回归验证设置默认限额前后均可三位接话。[问候验收](../release/handoff-2026-12-09.8/verification.json)
- [x] 共栖迭代表 D09、T16。单机版可为小屋伙伴选择「回家后，有新活动时」。Windows 实窗把同一条运行时阅读推进三次，只产生一条问候。开启前、勿扰期间和只有补记时均为零。提议可展开原文、地点和时间。撤回后收件箱停止展示正文，原小屋记录仍可查。用户先在私聊开口时，迟到的问候未落为消息。固定时段问候也通过复测。[第 9 批验收](../release/handoff-2026-12-09.9/verification.json)
- [x] Windows 实窗用同机模型对照一条复合私聊，先回应疲惫，再引用小屋阅读与第 2 版甜度。单次从约 8.4 秒降至 0.37 秒。撤回活动后旧编号回复停止提供正文，新回复保留可核对的甜度。明确请求代浇水、取快递和定时提醒时，本机给出能力范围内的答复。书签命名和日常计划追问仍由模型接话。[第 10 批验收](../release/handoff-2026-12-09.10/verification.json)
- [x] 共栖迭代表 T18。标准单机版从主私聊已保存的回复点「朗读」，打字、切换伙伴或单击停止会终止本机语音。实窗复测中单次最多一个语音进程，输出设备失败时正文仍可读。用系统中文合成器从同一入口生成两段音频。[第 11 批验收](../release/handoff-2026-12-09.11/verification.json)
- [ ] 共栖迭代表 T19。用同一系统中文音色复测长句，三条多句样本的最长静音段由 940–960 毫秒降至 460–480 毫秒。实窗生成了安慰和书签两组同句录音，新节奏仍能回读「第七页」。Piper 长句样本误读页码，继续做离线对照。实体扬声器的音色与语态待复听。[验收记录](../release/handoff-2026-12-09.13/verification.json) [同句试听](../release/handoff-2026-12-09.13/同句停顿对照.wav)
- [x] 共栖迭代表 T20。独立本机共享演练通过两次 Windows 实窗。桌面与真实 CLI 同号提交只产生一个回合，额外的角色和会话字段被拒绝。停止共享后旧配对失效。重开继续按原编号检查未知结果，撤回正文保持收起。QQAgent 源码另用模拟 QQ 验证了逗号后的「先让我说完吧」，旧草稿作废，只收到一次新回复。[共享演练](../release/handoff-2026-12-09.12/shared-turn-verification.json) [QQ 渠道验收](../release/handoff-2026-12-09.12/qq-channel-verification.json)
- [ ] 用独立单机档的正式资料做长时间日用观察。Electron 依赖升级后，重新核对本机快捷方式对应的运行时版本。
- [ ] 扩充原固定样本之外的日常问法与干扰记录。增加价格与部件分句记载的样本，核对何时应继续澄清。
- [ ] 用隔日资料和更长的私聊历史继续复测上下文接续。在开放闲聊里补「跟你说一声」「终于松了口气」的样本，减少追问和生活指导。[第 10 批开放闲聊样本](../release/handoff-2026-12-09.10/verification.json)
