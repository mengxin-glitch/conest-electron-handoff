---
name: verification-gate
description: >-
  Enforces evidence-before-completion verification in CoNest before claiming a
  task is fixed, passing, or ready to commit. Use this skill at the end of every
  code, config, script, or refactoring task before reporting completion to the user.
---

# Verification Gate — 证据先于结论的交付门禁

本技能改编自 `obra/superpowers` 的 *Verification Before Completion* 铁律。

**核心规则：没有在本次最终改动后新鲜运行并亲眼看到通过输出的命令结果，严禁宣称“已修复 / 测试通过 / 无问题 / 已完成”。**

---

## 必跑门禁清单（按改动范围执行）

### 1. JavaScript / Electron / 核心逻辑改动（必跑全部 4 项）
在 `app/` 目录下执行：
```powershell
Set-Location app
npm run format:check
npm run lint
npm run arch:check
npm test
```
检查要求：
- `format:check`：0 违规。
- `lint`：0 errors（不新增 warnings）。
- `arch:check`：**0 errors，0 circular dependencies**，且 `warnings` 数量只允许**持平或下降**（当前基线：23 warnings），严禁新增任何内核泄漏或 `desktop -> tools` 警告。
- `npm test`：全部用例通过；若并发跑时仅 `test/friend-voice.test.mjs` 因 Windows SAPI 争用出现 `VOICE_TIMEOUT`，必须单独运行 `node --test test/friend-voice.test.mjs` 验证其 100% 通过，并在汇报中如实说明，不得隐瞒或跳过。

### 2. Python 文件改动（改动 `native-companion/` 或 `tools/` 时必跑）
在仓库根目录执行：
```powershell
uvx ruff check tools
```
若调整了 `.py` 语法，再做语法编译校验：
```powershell
$pyFiles = Get-ChildItem -Recurse -File -Filter *.py | Where-Object { $_.FullName -notmatch '\\(\.git|node_modules|fixtures)\\' } | Select-Object -ExpandProperty FullName
python -m py_compile $pyFiles
```

### 3. 安全预检与构建契约（每次增删改运行时或前端文件必跑）
在 `app/` 目录运行安全预检（校验无明文密钥/个人路径、Electron 沙箱与生产 CSP 不变量、以及构建产物完整性）：
```powershell
Set-Location app
npm run preflight:release
```

### 4. 工作区与 Diff 卫生核对（每次必跑）
```powershell
git status --short
git diff --stat
```
确认：
- **零仓库污染**：`app/reports/` 未产生测试产物，无遗留临时文件或调试脚本。
- **零硬编码路径/密钥**：新增 diff 中不包含 `E:\`、`C:\Users\`、明文 API Key 或第三方本机安装路径。
- **改动范围精确**：只包含与当前任务相关的文件，没有夹带无关的“顺手修改”。

---

## 汇报规范
汇报完成时，必须列出实际执行的验证命令与关键结果摘要（如通过数、warning 变化、是否单跑复核了 `friend-voice`），禁止用“应该没问题”“理论上已修复”等模糊措辞替代实测证据。
