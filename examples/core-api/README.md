# 共栖核心回合接口 v0.1：本机命令行客户端

在整合版根目录使用 Node 22 或更高版本。CLI 有两种运行方式，只使用各自登记的合成演练资料。

## 共享已运行的桌面演练

在桌面 `core-share-lab` 合成演练窗口开启本机共享，使用窗口当前显示的临时配对码。共享接口只监听本机回环；配对成功的本机客户端只能在桌面已绑定的合成会话里提交、查询和读取回合。CLI 不打开数据库、不启动独立 Host；连接失败也不会切换到独立模式。`--shared` 与 `--profile` 互斥。

```powershell
node .\examples\core-api\client.mjs --shared status
node .\examples\core-api\client.mjs --shared submit share-smoke-01 "在桌面演练里继续这一回合。" --no-wait
node .\examples\core-api\client.mjs --shared status --submission-id share-smoke-01
node .\examples\core-api\client.mjs --shared read TURN_ID
```

每条命令都从 stdin 读取当前配对码。交互时看到提示后可粘贴，输入不回显；用退格修正，Enter 确认，Ctrl+C 取消。管道输入只读 UTF-8 首行（最多 52 字节，不含换行；支持 LF 或 CRLF）。脚本可把内存中的配对码直接送入子进程 stdin，例如 PowerShell 的 `$pairing | node .\examples\core-api\client.mjs --shared status`。请勿把配对码放在命令参数、环境变量或日志中；CLI 不从这些位置读取。

`submit` 默认等待回合终态。共享 `submit` 在正文后加 `--no-wait` 时，收到受理回执即退出，回执中的 `state` 可能仍是 `queued` 或 `running`。CLI 断开、共享停止或配对码到期，不会撤销桌面已受理的回合；用原提交号查询，再用回合号读取。若连接失败，先核对窗口仍在共享，再复制当前配对码；如果提交结果未确认，先查原提交号，不要换新号重提。

stdout 每次只写一行 JSON 回执；交互提示和帮助走 stderr。`SHARE_PAIRING_REQUIRED`、`SHARE_PAIRING_INVALID` 表示 stdin 缺码或格式不对（退出码 `2`）；`SHARE_UNAVAILABLE` 表示当前共享不可用，`SHARE_AUTH` 表示配对失败（退出码 `1`）。`WAIT_TIMEOUT`（退出码 `3`）只表示等待超时，请用原提交号核对结果。

## 独立运行（原有模式）

独立模式下，[`host.mjs`](host.mjs) 与 [`client.mjs`](client.mjs) 以 stdin/stdout JSONL 交换本机请求，不监听网络；CLI 子进程内打开共栖 Studio，复用同一份 SQLite 执行锁。

默认资料为 `core-api-lab`。Host 在创建或打开资料库前核对目录、数据库结构与接口演练标记；仅允许这个默认档或测试工具创建的 `verify-ui-<12位小写十六进制>` 档。普通日用资料与原档副本不在允许列表。

```powershell
node .\examples\core-api\client.mjs --profile=core-api-lab status
node .\examples\core-api\client.mjs --profile=core-api-lab submit [客户端提交号] "继续当前会话中的演练。"
node .\examples\core-api\client.mjs --profile=core-api-lab status --submission-id [客户端提交号]
node .\examples\core-api\client.mjs --profile=core-api-lab read [回合号]
```

`submit` 等待终态再返回回执。传输中断后，使用原提交号查询，重发相同文本只读回原回合。把同一编号配上不同正文会返回 `SUBMISSION_CONFLICT`。逐行协议字段与大小界限见 [`protocol.mjs`](protocol.mjs)。

客户端错误码还包括 `TURN_ARGUMENTS`、`TURN_SCOPE`、`TURN_RECORD_INVALID`、`MODEL_CONFIGURATION` 和 `RUNTIME_STOPPED`。读取只返回已完成且来源仍可核对的回复和稿件；来源更正、撤回或会话范围改变后，正文状态变成 `withheld`。

## 复跑

在整合版根目录使用 Node 22 或更高版本：

```powershell
node --no-warnings --test .\app\test\core-turn-api.test.mjs .\app\test\core-api-protocol.test.mjs .\app\test\core-share-transport.test.mjs
py -3.12 -I -B -X utf8 .\tools\check-core-share-window.py
py -3.12 -I -B -X utf8 .\tools\check-core-turn-window.py
```

测试包含一个真实子进程在模型已提交、结果未保存时突然退出的场景，核对重开后未知回合不被自动重发。共享实窗用桌面和独立 CLI 同时连接同一个核心；旧独立模式仍按「桌面完全退出 → CLI 打开合成档」顺序执行。两种模式都保持一个 SQLite 写入者。操作说明见[本机共享演练](../../docs/specs/本机共享演练.md)。
