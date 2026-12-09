---
name: systematic-debugging
description: >-
  Enforces root-cause debugging and bans symptom-level band-aid patching in CoNest.
  Use this skill whenever investigating a bug, test failure, unexpected runtime error,
  IPC rejection, flaky timeout, or silent failure before proposing or writing any fix.
---

# Systematic Debugging — 根因排查与反补丁协议

本技能改编自 `obra/superpowers` 的 *Systematic Debugging* 纪律，专门治理 AI 编程常见的“猜一枪打个补丁、吞掉报错、加个 if 绕过去”恶习。

**铁律：未定位到可证实的根因之前，严禁修改业务代码。**

---

## 四阶段排障流程

### Phase 1 — 精确复现（Reproduce）
1. 拿到可稳定触发问题的最小命令、输入参数与完整错误栈，拒绝凭感觉推测。
2. 明确区分**产品缺陷**与**环境现象**：
   - 例如 Windows 105 文件并发 `npm test` 时 `test/friend-voice.test.mjs` 的 `VOICE_TIMEOUT` 可能是系统 SAPI PowerShell 争用，必须单跑 `node --test test/friend-voice.test.mjs` 复核；单跑失败才算真故障。
   - 例如在非交互式后台终端中启动 Electron GUI 窗口不可见，不属于应用渲染崩溃。

### Phase 2 — 追踪调用链并锁定根因（Isolate Root Cause）
1. 从失败点**反向沿调用链读真实源码**，逐层确认数据/状态在哪里偏离预期：
   - 渲染层 / IPC 参数 → `app/desktop/commands.mjs`（或宿主入口拦截）→ `app/core/` 业务与存储层 → SQLite / 外部适配器。
2. 检查是否存在**错误信息被吞掉**的中间层（例如 `app/core/model.mjs` 中 `catch {}` 将校验失败吞成泛化文案，或 IPC 外层截断错误）。
3. 形成明确的**根因假设**并用读代码/最小日志/单测证伪，直到有唯一确定证据；若连续两次猜测均未命中，停下来重读整条数据流，禁止连续盲改试错。

### Phase 3 — 只修根因并补回归测试（Root-Cause Fix + Regression Test）
1. **先写或明确失败用例**：针对该根因写最小化单元测试/集成测试（临时目录一律走 `app/test/test-temp.mjs` 的 `os.tmpdir()`），确认修改前复现失败。
2. **修在根因层，不打症状补丁**：
   - 必须保持错误码与真实提示透传，禁止新增空 `catch {}` 或宽泛 `try/catch` 掩盖异常。
   - 禁止通过新增 `if (isReviewMode)` / `if (isFriendMode)` 特判来绕过共性 Bug。
   - 禁止通过注释断言、跳过用例、放宽 ESLint / `dependency-cruiser` 规则来让测试“变绿”。
   - 禁止在测试里用无条件 `sleep` 掩盖竞态。

### Phase 4 — 完整门禁复核（Verify）
1. 先跑新增回归测试确认由红转绿。
2. 再按 `.agents/skills/verification-gate/SKILL.md` 执行完整验证门禁，确认未引入副作用或目录污染。

---

## CoNest 高发踩坑速查

- **模型调用报错模糊**：检查 `app/core/model.mjs`（`complete()` 的提交前校验与 `beforeSubmit` 门禁）及 `app/core/model-outcome.mjs`。
- **写操作冲突或锁异常**：检查独立执行锁 `.cohabit-executor.sqlite` 单写锁与 `BEGIN IMMEDIATE` 事务边界，严禁为图省事去掉锁或改成忽略锁失败。
- **记忆/撤回测试失败**：撤回账本（库内 + 库外 witness）和内容哈希核对是核心安全不变量，失败时必须查清哪一步篡改或漏校验，绝不可放宽核对条件。
- **发布安全预检失败**：运行 `npm run preflight` 查看具体违规项（疑似密钥/个人绝对路径、运行时目录残留 `.sqlite`/`.env`、Electron 沙箱或生产 CSP 不变量被削弱），必须修根因而非绕过规则。
