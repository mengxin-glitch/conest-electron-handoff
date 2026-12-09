# CoNest (共栖) 现状诊断与目标架构蓝图

> **基线版本**：分支 `refactor/cleanup-and-standards` @ `b537c7e`（2026-12-01）
> **核心策略**：**尽量保留全部用户功能，大砍重复与旁路实现，重建软件工程模块化边界**，同时为前端切换至 **Vue 3** 打好接口与宿主地基。

---

## 1. 当前工程基线（已完成 Phase 1–3 清理后的真实数据）

经过前期清理、格式化、高复杂度函数拆解与基础门禁建设，仓库已处于可运行、可测试的干净基线：

| 指标 | 当前基线 |
| :--- | :--- |
| 自动化测试 | `npm test` 962 个用例（单跑 `friend-voice.test.mjs` 8/8 通过；零 `app/reports/` 污染） |
| JS 圈复杂度上限 | 由初始 **200** 降至 **70**（全库仅剩 1 个函数 ≥ 60：`turn-repair-state.mjs :: explainTurnIssue` CC=70） |
| 静态格式与 Lint | Prettier 0 违规、ESLint 0 errors、Ruff 0 findings |
| 架构依赖扫描（`depcruise`） | 178 模块 / 539 条依赖，**0 errors、0 循环依赖**，但仍存 **23 条架构警告** |
| Python 代码健康度 | 重复率 5.6% → 1.3%，`pyscn` 健康分 91 → 94（Grade A） |

**但架构级结构债仍未根本消除**，集中表现为两大顽疾：

---

## 2. 两大核心病根（实测证据）

### 病根 A：同一个功能叠了 N 套平行实现（“版本分支当模块写”）

| 功能域 | 现状（多套平行实现并存） | 问题本质 |
| :--- | :--- | :--- |
| **桌面宠物** | 4 套并行：`app/desktop/pets.mjs`（Electron 透明窗）、`app/desktop/native-companion.mjs` + `native-companion/`（3000+ 行 Python/Pillow/Win32 分层窗）、`app/desktop/coop-motion-window.mjs`（硬编码读取 `%LOCALAPPDATA%\Programs\Coopanion\`）、`app/desktop/friend-pets.mjs`（模式切换壳） | 为一个桌宠引入整套独立 Python 运行时、Win32 ctypes 与第三方目录黑科技，维护成本极高 |
| **桌面入口与运行模式** | 4 个独立入口文件：`app/desktop/main.mjs`（494 行）、`app/desktop/review-main.mjs`（449 行）、`app/desktop/friend-complete-main.mjs`（55 行）、`app/trial/main.mjs`（188 行）；外加 **23 个按历史测试阶段命名的补丁壳文件**（`original-trial-*` 2 个、`review-*` 4 个、`daily-candidate.mjs` 1 个、`integration-*` 6 个、`friend-*` 10 个） | 每次进入新测试阶段就复制外壳叠加布尔开关（`review`/`friend`/`completeFriend`/`standalone`/`daily`/`coreEdition`/`originalTrial`/`rehearsal`/`candidate`/`archive`），毫无统一配置抽象 |
| **对话 / 回合提交接口** | 3 套重叠通道：`chat.send`（`app/desktop/commands/conversation.mjs`）、`core.turn.{submit,status,read}`（`app/core/core-turn-api.mjs` + `main.mjs`）、`review.turn.{submit,status,read}`（`app/desktop/review-policy.mjs`），外加 `private.draft.*`（`app/desktop/continuity-service.mjs`） | 同一件事多套校验与状态流，新前端接入必须踩坑 |
| **IPC 命令面** | `app/desktop/commands/` 注册 124 个命令 + `main.mjs` / `review-main.mjs` / `review-policy.mjs` 分散拦截数十个动作，共 ~150+ 个 `studio:command` 字符串动作，由 `app/desktop/preload.cjs` 裸透传 `invoke(action, args)` | 无统一注册表、无 Schema 契约、无 `.d.ts` 类型定义 |
| **打包脚本** | 5 个各自 ~500 行的手写 Python 打包脚本（`tools/package-{friend-trial,review,friend-full,standalone,friend-complete}.py`），手工维护 ~150 个源码路径白名单 | 每次改目录结构都要同步改多份 Python 白名单 |
| **外部工具与模型网关** | `app/desktop/friend-voice.mjs`（403 行）每次靠子进程调用 PowerShell `.NET System.Speech`；`app/core/model.mjs` 硬编码 `stream: false` 且第 86–96 行吞掉真实提交前报错 | 语音易受 CPU 争用超时；模型配置错时用户看不到真实原因，且无法支持流式打字机体验 |

### 病根 B：星型上帝类耦合与微内核泄漏

核心文件直接本地依赖扇出（Fan-out）实测：

| 文件 | 行数 | 直接本地 `import` 数 | 结构问题 |
| :--- | ---: | ---: | :--- |
| `app/core/service.mjs` | 1,309 | **28** | 上帝类 `Studio` 构造函数硬 `new` 14 个子系统，同时揉合核心回合与 B 站/网页学习/QQ/群聊/主动联系 |
| `app/desktop/main.mjs` | 494 | **21** | 宿主入口混杂业务命令拦截、演练档初始化与 7 处 `../tools/verify-*.mjs` 动态钩子 |
| `app/desktop/review-main.mjs` | 449 | **17** | 与 `main.mjs` 大量重复的另一套主入口 |
| `app/core/schema.mjs` | 455 | **13** | 核心表结构硬依赖可选业务 schema，且含 V1–V11 重复列检查块 |
| `app/core/memory-store.mjs` | 2,075 | **12** | 记忆图/溯源/上下文装配/撤回核对单文件过胖，需按职责拆子模块 |
| `app/core/database.mjs` | 440 | **11** | 数据访问门面承担过多业务查询方法 |
| `app/core/task-runner.mjs` | 951 | **6** | 核心任务调度器直接依赖 `core/onebot.mjs` |
| `app/core/backup.mjs` | 785 | **6** | 核心备份模块直接依赖 `core/reading-plan-schema.mjs` |

`npm run arch:check` 明确暴露的 **23 条依赖警告**：
- **14 条 `core-kernel-no-optional-feature-leak`**：
  - `core/service.mjs` → `web-study`, `study-drafts`, `reading-plans`, `proactive-contact`, `onebot`, `group-simulation`, `contact-answer`, `bili-storyboard`, `bili-feedback`（9 条）
  - `core/schema.mjs` → `study-draft-schema`, `reading-plan-schema`, `group-simulation-schema`（3 条）
  - `core/task-runner.mjs` → `onebot`（1 条）
  - `core/backup.mjs` → `reading-plan-schema`（1 条）
- **9 条 `desktop-no-tools-dependency`**：
  - `desktop/main.mjs`（7 条）、`desktop/review-main.mjs`（1 条）、`trial/main.mjs`（1 条）直接动态引用 `../tools/verify-*.mjs`。

---

## 3. 必须完整保留的核心资产（绝不破坏）

CoNest 真正有工程含金量、值得保留并继续强化的底座：
1. **角色身份锚定**：`roleId` + 人设版本历史 + 不可变 `model_configs` 触发器。
2. **可追溯记忆系统**：原文 + 内容哈希 + 来源会话 + 受众范围 + 版本号，读取时实时核对。
3. **哈希链撤回账本**：库内 + 库外 witness，确保已撤回记忆不会从历史上下文或召回中复活。
4. **单写者与原子回合**：`.cohabit-executor.sqlite` 排他执行锁、`BEGIN IMMEDIATE` 事务、提交 ID 幂等去重、崩溃断点恢复与未知结果禁止自动重试。
5. **隔离恢复与系统加密**：备份只能恢复到新目录且强制关闭模型/渠道/清空凭据；API Key 走 Electron `safeStorage`/DPAPI。
6. **渲染层强安全边界**：`sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`、严格 CSP。

---

## 4. 目标架构：4 层单向依赖 + 微内核与垂直切片

### 4.1 保留功能 vs. 收敛实现总表

| 能力域 | 保留的功能 | 砍掉/替代的冗余实现 |
| :--- | :--- | :--- |
| **桌宠** | 桌面陪伴、立绘/动作、轻量互动 | 砍 `native-companion/`（Python/Win32）、`coop-motion-window.mjs`、`friend-pets.mjs`；收敛为 **1 个 Electron 透明窗 + Vue 入口** |
| **运行模式** | 正常日用、演练沙盒、隔离只读恢复、旧档导入 | 砍 4 套入口与 23 个历史阶段壳文件；收敛为 **1 个 `desktop/main.mjs` + `Profile / Capabilities` 配置** |
| **对话回合** | 私聊、草稿续写、撤回重算、修复、取消 | 砍 3 套分散接口；收敛为 **1 个统一 `TurnService` API + 可选流式输出** |
| **核心与扩展功能** | 客厅/同住、故事工坊、外出日常、群聊、B 站、网页学习、主动联系、QQ 桥接 | 功能全留，但代码从上帝类剥离为**独立可插拔 Feature 垂直切片** |
| **可选外部能力** | 本机向量召回（`recall-engine`）、语音播报、Godot 世界（`world`）、GIF 分镜 | GIF 仅用内置 `sharp`（去掉 `ffmpeg` 配置）；其余全部藏在标准 Adapter 接口后，缺省优雅降级 |
| **构建打包** | Windows 绿色/安装包 + 安全与哈希预检 | 砍 5 个手写白名单 Python 打包器；收敛为 **`electron-builder` + 1 个轻量安全审计脚本** |

### 4.2 目标目录与依赖拓扑

```text
app/
├── core/
│   ├── kernel/                    # 零可选业务依赖的稳定微内核
│   │   ├── database.mjs           # SQLite 连接、事务、声明式 migration 收集器
│   │   ├── memory/                # 拆解后的记忆图、溯源校验、上下文装配
│   │   ├── withdrawal/            # 哈希链撤回账本与 witness
│   │   ├── runtime/               # 单写锁、TaskRunner、安全模式、预算与修复状态
│   │   ├── model.mjs              # OpenAI 兼容网关（真实报错透传 + 可选 SSE 流式）
│   │   ├── backup.mjs             # 在线快照、附件清单与隔离恢复
│   │   └── studio.mjs             # 容器 + FeatureRegistry + 回合生命周期管线
│   │
│   └── features/                  # 自包含的业务垂直切片（只依赖 kernel 契约）
│       ├── chat/                  # 角色、对话、统一 TurnService、记忆候选
│       ├── family/                # 客厅、同住、共同活动
│       ├── story/                 # 故事工坊
│       ├── home-away/             # 外出与离线日常
│       ├── groups/                # [可插拔] 群聊模拟
│       ├── bili/                  # [可插拔] B 站视频分镜与反馈
│       ├── web-study/             # [可插拔] 网页学习、阅读计划、学习草稿
│       ├── qq-onebot/             # [可插拔] QQ OneBot 桥接
│       └── proactive-contact/     # [可插拔] 主动联系与答复策略
│
├── desktop/                       # 薄宿主层（无核心业务逻辑）
│   ├── main.mjs                   # 唯一主入口 + Profile/Capabilities 启动器
│   ├── window-shell.mjs           # 窗口、CSP、Vite Dev HMR / 生产 dist 加载
│   ├── ipc/                       # 统一 IPC Registry + studio-api.d.ts 生成
│   ├── adapters/                  # voice / recall / world / credential-vault
│   ├── pets.mjs                   # 唯一透明桌宠窗口
│   └── preload.cjs                # 按业务域分组暴露的安全 API
│
├── web/                           # 新前端：Vue 3 + Vite + Pinia（含主界面与桌宠多入口）
└── ui/                            # 遗留原生 DOM 界面（维护冻结，待 web/ 接管后下线）
```

### 4.3 微内核插件契约（彻底打断 `Studio` 扇出=28）

每个业务切片通过统一契约向 `Studio` 注册，内核只面向接口编排，彻底消除 `core-kernel-no-optional-feature-leak`：

```js
export const featureContract = {
  id: 'feature-id',
  enabledByDefault: true,
  migrations: [],                 // 表结构与升级脚本，由 database 启动时统一收集
  backupTables: [],               // 声明需纳入快照/恢复检查的表，不再让 backup.mjs 硬 import
  createService(kernel) {},       // 仅注入 kernel 提供的 db/memory/model/tasks/events
  taskHandlers(service) {},       // 向 TaskRunner 注册后台任务处理器，替代 hard import
  turnHooks: {                    // 挂载到标准回合管线
    beforeTurn(ctx) {},
    buildContext(ctx) {},
    afterTurn(ctx) {},
  },
  commands(service) {},           // 注册本域的 IPC 动作与参数校验规则
};
```
