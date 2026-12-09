# Vue 3 前端接管边界与接口约定

本文档用于规范即将新建的 **Vue 3 前端（`app/web/`）** 与现有 Electron 宿主 / Core 后端之间的清晰边界，确保你在重写前端时不再受遗留 `app/ui/` 和后端历史债务拖累。

---

## 1. 新旧前端隔离与平滑切换策略

- **遗留 `app/ui/` 进入维护冻结态**：只做必要回归保活，不再投入新功能开发。
- **新前端独立建在 `app/web/`**：采用 `Vue 3 + TypeScript + Vite + Pinia`（多页面入口同时承载主工作台 `index.html` 与透明桌宠 `pet.html`）。
- **编译产物隔离**：`app/web/dist/` 作为生产态渲染资源；过渡期通过环境变量或配置在 `app/desktop/window-shell.mjs` 中切换加载 `app/web/` 与 `app/ui/`，待 Vue 3 功能覆盖完毕后一次性移除 `app/ui/`。

在 `app/` 运行 `npm run arch:check` 会检查工作台和桌宠的 TypeScript 与 Vue 单文件组件。渲染层通过 preload 调用桌面能力，可以从 `desktop/ipc/studio-api.d.ts` 引入类型。架构检查会拒绝对 Node 内置模块、Electron、宿主和核心代码的运行时导入，并检查循环依赖。

---

## 2. 宿主加载与 CSP 安全约定（对应 `HOST-01`）

为了不破坏 CoNest 最核心的渲染层零权限边界，开发态与生产态必须严格区分：

| 维度 | 开发态（`CONEST_WEB_DEV_URL` 已设置） | 生产态（默认） |
| :--- | :--- | :--- |
| **加载来源** | 仅允许 `http://127.0.0.1:<port>` 或 `http://localhost:<port>`（拒绝任何远程主机） | 本地 `app/web/dist/index.html`（或过渡期 `app/ui/index.html`） |
| **Electron 安全配置** | `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false` | 同左（永不放宽） |
| **CSP 策略** | 仅对本地 Vite 端口放行 HMR WebSocket 与模块脚本 | 严格 `default-src 'self'; script-src 'self'; connect-src 'none'` |
| **导航与弹窗拦截** | 拦截非允许来源的 `will-navigate` 与 `setWindowOpenHandler` | 严禁任何外链跳转与新窗口逃逸 |

---

## 3. 前后端 IPC 通信契约（对应 `IPC-01` & `MODEL-01`）

### 3.1 告别裸字符串，按业务域暴露类型化客户端
当前 `app/desktop/preload.cjs` 只暴露了无类型的 `window.studio.invoke(action, args)`。Stage 1 完成后，将提供统一生成的 `studio-api.d.ts`（并可按域封装客户端调用），涵盖核心业务域：

- `chat`：会话、历史、统一回合提交（含流式订阅）、撤回与修复、记忆候选
- `roles`：角色 CRUD、人设版本与授权核对
- `memory`：记忆书架、溯源查看、受众与撤回账本状态、导出
- `family`：客厅、同住状态、共同活动
- `story`：故事工坊、续写草案与版本
- `home`：离家/回家、主动联系、插件管理
- `social`：群聊模拟、QQ 接入状态（可选能力）
- `study`：网页学习、阅读计划、学习草稿、B 站分镜与反馈（可选能力）
- `runtime`：模型配置与连通性测试、安全模式、备份/恢复、任务状态、可用适配器能力清单

标准单机版的「联系」面板按角色调用 `contact.status`、`contact.save`、`contact.dnd` 和 `contact.review`。`contact.budget` 只接收首次默认限额请求，已有配置时返回冲突；客厅仍按用户为本轮选择的接话人数运行。通知点击通过 `onNavigate` 提供角色和桌面会话。收到 `onChange` 后，打开的面板重新核对附近记录，并保留同一角色未保存的时段设置。

`contact.save` 的 `rules.trigger` 支持固定时段 `allowed_interval` 和小屋活动 `home_activity`。活动选项只在 `contact.status` 返回 `supportsHomeActivity` 时可用。活动型问候使用已结束离家片段中的运行时记录。`events[].activity` 随会话范围和来源状态核对，撤回后返回空值。旧资料里缺少 `trigger` 的授权继续使用固定时段。

标准单机版通过 `integration.workspaceCapabilities['voice-playback']` 显示主私聊朗读。`private.voice.speak` 接收角色、会话和已保存的回复编号。宿主在启动朗读前核对原话及授权。切换伙伴、离开主私聊或继续打字会发出 `private.voice.stop`。同一私聊受理新消息时也会中断朗读，重试已受理的编号会继续播放。

### 3.2 流式回复事件通道（供 Vue 聊天气泡打字机渲染）
- 保持原有单向命令调用返回 `{ ok: true, value } | { ok: false, code?, error }`。
- 流式增量通过单独的只读事件订阅通道推送（如 `window.studio.onTurnEvent(cb)`，返回 `unsubscribe` 函数）：
  - `turn:start`（`{ turnId, roleId, room }`）
  - `turn:delta`（`{ turnId, text }`）
  - `turn:done`（`{ turnId, message }` — **仅以最终落盘核对后的 `message` 为准**，确保撤回/原子落盘不变量不被破坏）
  - `turn:error`（`{ turnId, code, error }` — 透传真实可读错误原因）

### 3.3 能力探测驱动界面显隐（Feature Capabilities）
前端读取初始化快照的 `integration.workspaceCapabilities`，据此显示侧边栏、快捷命令和模块入口。桌面宿主结合已挂载功能和当前档位的命令范围生成这份数据。共同空间的查阅和编辑分别声明，允许查阅历史的档位会显示相应记录。

桌面宿主在每次实际操作时继续核对命令、会话和安全状态。外部适配器的运行状态在工作台的模型页显示。

有隔离恢复查阅能力的宿主通过 `maintenance.status` 提供最近一次已登记恢复的编号与时间。`review.backup.open` 可以按该编号打开，或在参数为空时让用户选择文件。两种入口复用同一套登记和只读核对。

「模型」页通过 `model.list` 读取当前表单的服务地址。常用单机档支持在保存前读取 `127.0.0.1` 或 `[::1]` 上的免密 HTTP `/v1` 模型列表。其他接口从当前角色已保存的地址读取。宿主继续执行安全模式与原档试接的限制。切换角色、地址或验证方式会丢弃之前的列表。

单机版客厅从 `integration.homeAway` 读取小屋日常的状态。出门用 `home.away.leave` 提交当前状态版本，回家用 `home.away.return` 提交当前片段编号。界面用 `home.away.read` 查阅已记录活动和书签，分别标明运行时记录与按时间补记。最近一段为空时，「查看此前活动」按同一角色查找前一段有记录的活动。

### 3.4 私聊记忆提案

`memory.candidates` 返回当前角色私聊的记录数组，Vue 显示其中待确认的提案及其原话。主人采纳或婉拒时，`memory.candidate.review` 传入提案 `id`、当前 `expectedVersion` 和 `reviewHash`。来源核对失败时，界面保留原话入口，采纳按钮停用。实际采纳在核心事务内重新核对原话和权限。

私聊历史的 `recallMessageIds` 标出留有召回记录的助手回复。打开「本轮记忆依据」时，`recall.basis` 按角色、会话和回复核对当时带入的记忆版本。打开来源原话时，`recall.source` 再核对指定的来源和版本。窗口内的 `onChange` 订阅共用一个桌面监听，最后一个订阅注销时释放监听。宿主发来变更事件时，界面清除已打开的原话并重新读取依据。更正、撤回或不可核对的条目只显示版本和状态。来源请求失败时，界面清除已加载的依据，收起再展开可重新核对。

单机版主私聊按问法核对小屋活动。「刚才」查看最近 24 小时内结束的最后一段离家记录。「今天」按北京时间从仍保留的已结束片段中核对当天活动，紧接其后的书签追问沿用同一日期范围。小屋活动使用 `method: 'home'` 通过同一条 `recall.basis` 和 `recall.source` 链路显示。撤回会话来源后，原活动仍可在客厅回顾。

已核验的 Vue 私聊通过 `turn.submit` 提交纯文字、附图和记忆提案请求。编号绑定正文和发送选项，同一个编号只受理一次。窗口暂存待查编号和是否有附图，重开原私聊后使用 `turn.status` 核对。单机版复用 `private.draft.get` 和 `private.draft.put`，在发送和正常退出前把草稿保存在对应私聊的本地资料库。消息一经受理，正文可从聊天记录读取。

主输入框提交 `storyId: null` 进入日常私聊。故事面板提交当前作品的 `storyId`，沿用同一编号回合，私聊草稿可以留待另发。旧调用省略 `storyId` 时沿用原有行为。

单机版通过 `private.resume.put` 存放最近私聊的角色、房间和会话标识。主动返回客厅时保存空会话。启动时 `private.resume.get` 在宿主重新核对已有私聊的受众与状态。旧版窗口设置仅在资料库没有启动位置记录时参与首次恢复。

暂未查到受理回执时，原编号会留给下一次手动发送。之前选过附图的发送需要重新选择图片，界面也提供「取消附图」。旧版本留下的编号仍可核对，附图提示从本批提交的消息开始可用。

剧情等其他会话可以通过 `chat.send` 的 `withReceipt: true` 读取保存和回复状态。省略 `withReceipt` 的调用继续读取回复文本或错误。

---

## 4. 桌宠多入口约定（对应 `CONSOL-04`）

- `app/web/` 通过 Vite 多入口构建出极轻量的 `pet.html`（无主界面重依赖）。
- `app/desktop/pets.mjs` 创建透明无边框 Electron 窗口加载 `pet.html`，通过同一套受限 `preload` 只订阅桌宠状态与动作事件。
- 单机版桌宠接收离家片段内最近一次活动的角色编号、标题、地点、时间和来源。只有同一角色的卡片显示「最近」或「补记」，暂停或回家后收起。活动发生地可悬停查看，卡片的位置使用客厅当前分配。
- 同一位伙伴的本机主私聊从 `integration.homeActivity` 读取相同的近况。会话用 `runtime.pausedScopes` 核对角色和场景暂停，暂停时停止发送并保留草稿。
- 该页面验证通过后，即可整体下线 `native-companion/`（Python/Win32 桌宠）和第三方 `coop-motion-window.mjs`。
