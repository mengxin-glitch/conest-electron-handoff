# CoNest (共栖) — Agent 工程规约与开发宪法

本文件是本仓库对所有 AI 编程助手（Antigravity / Codex / Claude Code / Cursor 等）与维护者的**最高行为约束**。
在修改任何代码前，必须先读懂并遵守以下原则；如遇复杂调试、架构拆分或交付验证，请同时按需加载 `.agents/skills/` 中对应的专题技能。

## 产品方向与接手约定

共栖是本地多角色陪伴软件。提到“整体进度”“体验”或“超越原版”时，从平常的一天选场景：没有任务时也能随意聊两句，隔天回来还是熟悉的伙伴，换模型后能接上旧事，伙伴间的私事有边界，想安静时可以安静。角色说起自己的近况，应和小屋里实际发生的活动对得上。

给需求排序时，先说清用户平常会遇到什么，以及改完以后哪一步会更自然或更省心。共创、写作等专项按用户当轮点名的范围开展。专项里发现疑似共性问题时，先用一段普通对话独立复现，再决定是否进入主线。交接时把助手自选的示例标为示例，下一轮按用户最近确认的目标选题。

---

## 1. 核心开发理念（反“瞎写乱写”与反“补丁文化”）

借鉴 Karpathy LLM Coding Guidelines、Clean Architecture 与 Superpowers 工程纪律，所有任务必须遵守四条底线：

1. **先想清再动手（Think Before Coding）**
   - 动代码前必须先读清目标模块的真实调用链与边界，禁止靠猜写代码。
   - 遇到模糊需求、架构取舍或会触及核心不变量的改动，**显式说明假设、权衡和影响范围**，不自作主张默默拍板。
   - 先查 `docs/architecture-diagnosis.md` 和 `docs/refactor-backlog.md`，确认是否已有既定演进方向。

2. **单一实现与克制简洁（Simplicity & N-to-1 First）**
   - **严禁为一个功能再写第二套平行实现**（严禁再造新的桌宠实现、新的桌面入口、新的发消息接口或新的打包脚本）。
   - **严禁按历史测试/发布阶段命名并堆叠外壳文件**（禁止新增 `review-*`、`friend-*`、`integration-*`、`trial-*`、`daily-candidate-*` 等补丁式旁路文件）；差异化能力必须通过声明式 `Profile / Capabilities` 配置或标准 Feature 插件表达。
   - 拒绝过度设计和无意义的“一次性抽象”：只有在消除真实重复或隔离明确边界时才引入抽象。

3. **只修根因，严禁打补丁（Root-Cause Only & Surgical Changes）**
   - **严禁症状级打补丁**：禁止用吞错 `catch {}`、临时 `if (specialMode)` 绕过、调大魔法超时、注释测试、关掉 lint/arch 规则来“假装修好”。
   - **精确手术式修改**：只改与当前任务直接相关的代码，不做无关的“顺手重写”；修改老代码时，确保改动后的代码比原来更清晰、耦合更低。
   - 任何错误都不能被静默吞掉成模糊文案（反面教材：`app/core/model.mjs` 提交前校验被泛化吞错）。

4. **证据先于结论（Goal-Driven Verification）**
   - 写完代码 ≠ 完成；**没有新鲜运行通过的命令输出，严禁宣称“已修复/已通过/已完成”**。
   - 修复 Bug 必须补最小可复现回归测试（先复现失败，再修根因，再验证通过）。
   - 不做大爆炸推倒重写：所有重构必须小步提交，每一步保持现有测试套件全绿。

---

## 2. 模块化架构红线

目标依赖方向必须**严格单向**，禁止反向穿透与跨层捷径：

```text
Renderer UI (Vue 3 app/web/ 或遗留 app/ui/)
    │  仅通过 preload 暴露的类型化 IPC 契约通信
    ▼
Desktop Host (app/desktop/)
    │  窗口生命周期、CSP、IPC 路由、本地适配器（语音/向量/世界/密钥）
    ▼
Core Kernel (app/core/ 内核)  ◀──── Feature Slices (可插拔业务切片)
```

### 硬性依赖边界（由 `app/.dependency-cruiser.cjs` 守护）
- **零循环依赖**：生产代码严禁任何 circular dependency。
- **Core 不向上依赖**：`app/core/**` 严禁 `import` `desktop`、`ui`、`web`、`trial`、`local-ipc`、`plugins` 或 `../tools`。
- **UI 零 Node/Core 渗透**：渲染层严禁直接访问 Node 内置模块、文件系统、`core/` 或 `desktop/`。
- **微内核零可选业务泄漏**：禁止向内核文件（`service.mjs`、`schema.mjs`、`database.mjs`、`memory-store.mjs`、`task-runner.mjs`、`backup.mjs`）新增对可选业务（`bili-*`、`web-study`、`reading-plans`、`study-drafts`、`onebot`、`group-simulation`、`proactive-contact`、`contact-*`）的直接静态依赖；只能通过注册表 / 生命周期钩子注入，且只能减少、绝不能增加现有 `depcruise` warning 数。
- **外部工具一律适配器化**：语音、向量检索（`recall-engine`）、Godot 世界（`world`）、QQ 等可选外部能力必须藏在清晰 Adapter 接口后，缺失时优雅降级，内核无感知。
- **前端边界**：`app/ui/` 处于维护冻结态，新界面将在 `app/web/`（Vue 3 + Vite）建设；不要再往 `app/ui/` 堆大段新功能代码，后端新增或调整 IPC 时必须同步维护前后端契约。

---

## 3. 代码整洁度与复杂度硬指标

所有新增或重点修改的代码必须满足以下质量基线：

| 维度 | 强制要求 |
| :--- | :--- |
| **函数圈复杂度（CC）** | 新增函数目标 `<= 15`，硬上限 `<= 25`；修改老函数只降不升 |
| **模块与文件体量** | 单个新文件原则上 `<= 400` 行；禁止新增超过 `500` 行的上帝类或大杂烩文件 |
| **单模块扇出（Fan-out）** | 新增业务模块本地依赖原则上 `<= 10`；禁止继续往 `Studio` 构造函数里硬 `new` 子系统 |
| **格式与静态检查** | JS/CSS/HTML 必须通过 Prettier + ESLint；Python 必须通过 Ruff（`pyproject.toml`） |
| **测试隔离与零污染** | 测试临时目录一律使用 `os.tmpdir()`（通过 `app/test/test-temp.mjs`），**严禁写入 `app/reports/` 或污染仓库目录** |
| **环境无关性** | **严禁硬编码个人绝对路径**（如 `E:\...`、`C:\Users\...`）、硬编码密钥或依赖未声明的第三方本机软件安装目录 |
| **显式清理** | 合并/替代旧实现时必须同时删除废弃代码与死导出，禁止留注释掉的大块代码或无引用孤儿文件 |

---

## 4. 不可妥协的核心安全与数据不变量

CoNest 最核心的资产是本地数据完整性与安全边界，**任何重构都绝不可削弱以下不变量**：

1. **撤回账本完整性**：撤回走独立哈希链账本（库内 + 库外 witness），已撤回记录绝不从历史上下文或召回中复活。
2. **记忆溯源核对**：每条记忆按原文 + 哈希 + 来源 + 受众 + 版本实时核对，不得退化为不可核验的裸摘要。
3. **单写者与原子落盘**：业务库与独立执行锁库（`.cohabit-executor.sqlite`）的单写约束、幂等提交 ID 去重及未知结果不自动重试原则不可破坏。
4. **隔离恢复红线**：备份恢复只能写到新目录生成隔离副本，且隔离副本强制关闭模型、渠道并清空凭据，绝不覆盖原档。
5. **Electron 渲染层沙箱**：保持 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`、严格 CSP（开发态 Vite HMR 仅限 `127.0.0.1` 条件放行，生产态严禁放宽 `connect-src` / `script-src`）。
6. **密钥保护**：模型 API Key 与敏感凭据必须通过系统级加密（Electron `safeStorage` / DPAPI），严禁明文落盘到业务库、日志或打包产物。

---

## 5. 强制验证门禁（提交或汇报完成前必跑）

在仓库根目录完成代码改动后，按改动范围执行以下检查并确认全部通过：

```powershell
# 1. JS 格式、静态检查、架构边界、安全预检与测试（在 app/ 目录）
Set-Location app
npm run format:check
npm run lint
npm run arch:check
npm run preflight
npm test

# 2. Vue 3 前端检查（改动 app/web/ 或 IPC 契约时必跑，在 app/ 目录）
npm run web:typecheck
npm run web:test
npm run web:build

# 3. Python 检查（改动 tools/ 时必跑，在仓库根目录）
uvx ruff check tools
```

> **并行测试说明**：Windows 下 105 个测试文件并发跑时，`test/friend-voice.test.mjs` 偶发系统 SAPI 语音进程 CPU 争用超时（`VOICE_TIMEOUT`）；如遇该单项超时，需单独运行 `node --test test/friend-voice.test.mjs` 复核确认是否真通过，禁止直接跳过或删测试。

---

## 6. 配套专题技能与活文档索引

遇到以下场景时，**主动加载对应项目技能**（位于 `.agents/skills/`）：
- 排查 Bug、偶发故障、静默报错 → `.agents/skills/systematic-debugging/SKILL.md`
- 拆解耦合、做“N 合 1”收敛、新增模块或 IPC 动作 → `.agents/skills/modular-refactoring/SKILL.md`
- 准备汇报完成、提交代码或合入阶段改动 → `.agents/skills/verification-gate/SKILL.md`

项目诊断与逐条落地清单（随重构进度持续更新，每完成一项即勾选关闭）：
- 现状诊断与目标架构：[docs/architecture-diagnosis.md](docs/architecture-diagnosis.md)
- 分阶段重构与问题追踪清单：[docs/refactor-backlog.md](docs/refactor-backlog.md)
- Vue 3 前端接管边界与接口约定：[docs/vue-frontend-boundary.md](docs/vue-frontend-boundary.md)
