---
name: modular-refactoring
description: >-
  Enforces clean modular architecture, N-to-1 implementation consolidation, and
  microkernel/feature-slice decoupling in CoNest. Use this skill before adding
  any new feature, introducing IPC actions, splitting large files, or refactoring
  modules under app/core/, app/desktop/, or app/web/.
---

# Modular Refactoring — 模块化设计与重构守则

本技能确保所有新功能与重构严格符合软件工程模块化原则，彻底终结“多套平行实现 + 上帝类硬耦合”的历史顽疾。

---

## 动手前必做的三项设计检查（Design Before Code）

在写第一行代码前，先回答以下三个问题（若触及架构边界，先与维护者对齐）：

1. **是否已存在同类实现？**
   - 若同类功能已有实现（桌宠、桌面入口、回合提交、打包器、适配器等），**必须复用或收敛为单一实现**，严禁另起炉灶写第 N 套。
   - 对照 `docs/refactor-backlog.md`，确认本改动属于哪个阶段及对应编号，顺手消债而非造新债。
2. **归属哪一层？依赖方向是否单向？**
   - `Renderer UI (app/web/ | app/ui/)` → `Typed IPC (preload + ipc registry)` → `Desktop Host (app/desktop/)` → `Core Kernel + Feature Slices (app/core/)`。
   - **禁止跨层直连**，禁止内核反依赖可选业务，禁止 `app/desktop/` 新增对 `../tools/` 的动态耦合。
3. **如何拆成可验证的小步？**
   - 任何重构都必须拆成“每步可独立通过全套测试”的增量提交，禁止跨 30+ 文件的大爆炸改动。

---

## Feature Module 标准切片契约（解耦 `app/core/` 时遵循）

向 `app/core/` 新增业务或从上帝类 `Studio`（`app/core/service.mjs`）剥离可选功能时，按**垂直切片**组织，每个功能通过标准契约向微内核注册，而不是让内核 `import` 功能模块：

```js
export const exampleFeature = {
  id: 'example',
  // 1. 声明该功能自己的 schema / migration（不再全塞进 schema.mjs）
  migrations: [],
  // 2. 仅依赖 kernel 提供的稳定能力（db / memory / model / tasks / events）
  createService(kernel) {
    return {};
  },
  // 3. 通过生命周期钩子介入回合，而不是在 Studio.generate() 里写满 if
  turnHooks: {
    beforeTurn(ctx) {},
    buildContext(ctx) {},
    afterTurn(ctx) {},
  },
  // 4. 注册本域的 IPC 动作与参数校验
  commands(service) {
    return {};
  },
};
```

### 强制约束
- **微内核保护**：`service.mjs`、`schema.mjs`、`database.mjs`、`memory-store.mjs`、`task-runner.mjs`、`backup.mjs` 不得新增任何对可选业务的静态 `import`。
- **严禁历史阶段壳命名**：禁止创建 `review-*`、`friend-*`、`integration-*`、`original-trial-*`、`daily-candidate-*` 新文件；宿主运行模式一律通过 `Capabilities / Profile` 配置表达。
- **IPC 契约同步**：新增或变更 `studio:command` 动作时，必须在统一命令模块与前端接口契约（`docs/vue-frontend-boundary.md` 及未来的 `studio-api.d.ts`）中保持单一事实来源，并确保安全模式守卫与字段校验到位。

---

## 代码整洁度与拆解门槛

1. **函数复杂度**：新增函数圈复杂度目标 `<= 15`、硬上限 `<= 25`；每当修改老函数时，优先抽离纯辅助函数、卫语句（early return）或策略表，确保复杂度只降不升。
2. **文件体量**：新文件原则上控制在 `<= 400` 行内；禁止制造新的 `> 500` 行巨石文件。
3. **死代码清零**：旧实现被合并或替代后，**同一提交内清理废弃文件、无用导出与失效测试**，不留注释掉的“尸体代码”。
4. **安全预检同步**：增删或重命名 `app/core/`、`app/desktop/`、`app/ui/`、`app/web/` 文件后，执行 `npm run preflight`（及发布前 `npm run preflight:release`）验证无明文路径/密钥泄漏且沙箱与 CSP 不变量完好。

---

## 收尾动作

完成某项架构/重构条目后：
1. 按 `.agents/skills/verification-gate/SKILL.md` 跑完所有验证门禁。
2. 更新 `docs/refactor-backlog.md` 中对应条目状态与最新基线数据，保证活文档与代码一致。
