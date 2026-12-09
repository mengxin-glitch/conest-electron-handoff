# 共栖 CoNest

一个**本地优先**的多角色 AI 小家。不是聊天客户端，不是机器人框架，是一套让多个 AI 角色长期生活、并且始终「是同一个人」的内核。

> 目标不是功能多，而是：换模型、换界面、隔多久再打开，进来还是同一个人。

---

## 它解决什么

普通 AI 角色扮演有几个绕不过去的问题，共栖的架构就是被这三个问题逼出来的：

| 问题 | 普通做法 | 共栖的做法 |
|---|---|---|
| 换个模型后难以接续 | 提示词和会话各自管理 | `roleId`、人设版本和原私聊独立于模型配置；模型表达效果单独验证 |
| 记忆是摘要，无法核对 | 对话压缩成摘要，错了查不出来 | 每条记忆存**原话 + 哈希 + 来源 + 受众 + 版本** |
| 撤回等于删除或等于没撤 | 硬删，或标记了但仍从历史召回 | 撤回是**哈希链账本**，原记录保留但不再引用 |

---

## 核心设计

### 身份
- 角色唯一锚点是 `roleId`，显示名可以重名、可以改
- 人设修改 = 新增版本，旧版本可回看
- 模型配置版本化且不可变（`model_configs` 有 immutable 触发器）

### 记忆
- 记忆 = 原话正文 + 内容哈希 + 来源会话 + 受众范围 + 版本号
- 性质分级：交流观察 / 待确认判断 / 外部资料 / 虚构剧情
- 读取时**每次都重新核对**：哈希、受众、撤回状态、来源有效性
- 撤回走独立账本（库内 + 库外 witness），防止已撤回内容从旧上下文复活（注：witness 与账本位于本机同一用户目录下，用于防范意外回滚、误拷贝与崩溃窗口，而非对抗已获取同机文件权限的恶意改写）

### 回合
- 单写者：同一份资料同一时刻只有一个进程能写（独立执行锁库 `.cohabit-executor.sqlite` 持有 `BEGIN EXCLUSIVE` 并校验文件身份，业务库事务使用 `BEGIN IMMEDIATE`）
- 有编号的桌面回合按提交 ID 去重，返回已经保存的受理状态
- 原子落盘 + 断点恢复：崩溃不留半条消息
- 未知结果不自动重试，必须人工核对

### 恢复
- 备份包含 SQLite 在线快照 + 附件 + 清单哈希
- 恢复**只能到新目录**，生成隔离副本，绝不覆盖原档
- 隔离副本强制：模型关闭、渠道关闭、凭据清空

---

## 目录结构

```
app/
  core/          内核（ES Modules）
    memory-*.mjs       记忆、来源、候选、主人决定
    withdrawal-*.mjs   撤回账本
    family-*.mjs       家庭客厅
    group-*.mjs        共同空间
    story-*.mjs        共创故事
    runtime-*.mjs      任务状态机与幂等
    backup.mjs         备份与隔离恢复
    schema.mjs         数据库版本与迁移
  desktop/       主进程、预载、桌宠
  ui/            渲染层（原生 DOM，无框架）
  test/          核心及集成测试
tools/           构建与验收工具
world/           Godot 小屋世界（实验）
```

---

## 运行与开发

**环境**：Windows x64，Node.js 22.15 或以上版本（GIF 动图分镜已内置 `sharp` 渲染回退，无需额外安装 `ffmpeg`）。

```powershell
Set-Location app
npm ci
npm test              # 默认核心测试套件
npm run lint          # ESLint 静态检查
npm run arch:check    # dependency-cruiser 架构依赖边界检查
npm run format:check  # Prettier 代码格式检查
```

本地快速试跑（无需预先准备旧日用副本）：

```powershell
Set-Location app
npm run start:rehearsal   # 独立演练档（记忆与故事续写）
npm run start:candidate   # 自用候选合成档
npm run start:review      # 完整日用/评审宿主入口
```

> 如需启用本机中文语义向量召回，另在仓库根目录运行 `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\recall-engine\install.ps1` 安装 `recall-engine` 隔离依赖（详见 [recall-engine/README.md](recall-engine/README.md)）。

应用与打包说明见[使用说明](docs/guides/使用说明.md)，完整文档目录与重构路线见[文档导航](docs/README.md)。Windows 打包版双击启动会打开独立单机档，资料位于 `%LOCALAPPDATA%\CoNest\profile\library`。源码的 `npm start` 仍使用历史查阅档（`daily-copy`），源码可用 `npm run start:standard` 打开同一单机档。

数据保存在用户目录的 SQLite 文件中。本机示例在本地运行。配置并使用外部模型时，共栖把本轮所需且获准引用的上下文发给该服务。

在「工作台 → 模型」可为当前伙伴启用本机示例，或从已配置的外部模型切回本机示例。默认单机档开放私聊、客厅、共同空间、记忆和故事。B 站、网页共读、主动联系和 QQ 等入口由当前宿主提供的功能决定。

---

## 本地资料与模型接入

- 渲染层 CSP：`script-src 'self'`，`connect-src 'none'`
- 渲染层拿不到 Node、拿不到文件系统
- 只有主进程一个 IPC 入口（`studio:command`），按宿主模式实施动作级白名单，并在回合、联系、故事、候选与扩展等关键域实施严格字段校验
- 模型密钥用系统级加密（Electron safeStorage / DPAPI）
- 备份与恢复全部在本机完成

---

## 当前版本

**Windows x64 免安装版 0.27.22** 已于 2026 年 12 月 8 日完成本机验收。将 ZIP 完整解压到新目录，双击 `CoNest.exe` 即可打开。程序未签名。[下载 ZIP](release/windows-0.27.22/CoNest-0.27.22-win-x64.zip) · [SHA-256](release/windows-0.27.22/SHA256SUMS.txt) · [验收记录](release/windows-0.27.22/verification.json)

灯下小屋、原私聊、记忆书架、共创稿件和桌宠共用同一套核心。客厅、桌宠和主私聊可查看同一伙伴的小屋近况。重开时会回到上次的私聊并恢复草稿。本次用 0.27.16 的隔离测试资料升级，核对了原主题和未发送的草稿。语音和 QQ 接入另行验证。

原档试接版面向已存在的旧日用资料。在新的本机目录保留原角色、原私聊和现有作品，用本机示例试续写。支持当前格式、闭合一致且尚未建立独立撤回账本的旧资料。试接产生的记录留在试接副本。已有恢复标记或独立账本的资料仍按既有恢复流程查阅。

Windows 打包版可用 `.\CoNest.exe --conest-profile=origin-trial` 启动原档试接。普通单机档的隔离恢复入口在「工作台 → 安全」。先用备份清单生成副本，再用「打开隔离恢复副本」选择该副本中的 `life.sqlite`。

Windows 桌面构建已统一至 `electron-builder` + 独立安全预检脚本 `tools/preflight-security.mjs`：

```powershell
Set-Location app
npm run preflight          # 源码安全与沙箱不变量预检
npm run build:dir          # Vue 3 构建 + 安全预检 + Windows x64 解压版 + SHA-256 清单
npm run build:win          # Vue 3 构建 + 安全预检 + Windows x64 免安装 ZIP + SHA-256 清单
```

两个 Windows 构建命令都会从产物的 `resources/app.asar` 读取迁移代码，在系统临时目录验证 V6、V9、V10 旧库和旧备份的迁移与隔离恢复。检查通过后才会生成本次 ZIP。也可以从 `app` 目录运行 `node scripts/verify-packaged-migrations.mjs "<解包目录>"` 复验现有包。

本机试用时，用当前 Windows 用户把 ZIP 完整解压到新目录，再打开其中的 `CoNest.exe`。从仓库根目录运行 `node tools/verify-desktop-window.mjs "<解包目录>" --report "<新报告路径>.json"` 可用合成资料复测主窗口、透明桌宠和隔离恢复窗口。同一命令也会复测私聊的记忆原话、更正与撤回，以及编号回合的回执丢失、生成中退出、重开草稿和过期附图处理。复测使用由当前用户安装的 Electron 依赖。

`npm run arch:check` 也检查核心文件的行数及函数圈复杂度。新增超线和历史热点继续增长都会报出位置；已有热点的上限记录在 `app/core-growth-baseline.json`。

Git 仓库存放程序源码、测试与构建工具。程序包、用户资料、凭据和本机验收产物保存在各自目录。

---

## 项目目标

因为「让 AI 角色长期保持是同一个人」这件事，值得有人认真做一遍。
如果你也在做类似的东西，欢迎看看这里的记忆证据链和撤回账本设计——那部分是我认为最有价值的地方。

---

## 许可

（待定）
