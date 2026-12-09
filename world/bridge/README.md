# 家庭核心桥

这个桥把 Godot 世界客户端接到 CoNest 的 `HomeState`。它只做本机 HTTP，不直接改 Godot 存档，也不让客户端读 SQLite。

## 启动

```text
node world/bridge/home-core-bridge.mjs --library .\profiles\test-home-core --ensure-role 测试角色 --port 8765 --token local-home-token
```

- `--library`：CoNest 资料库目录（包含 `life.sqlite`）
- `--role`：已有角色的 `roleId`；或者用 `--ensure-role` 建一个测试角色
- `--token`：本机桥令牌，必须设置

启动后会生成 `world/data/home-bridge.json`：

```json
{"url":"http://127.0.0.1:8765","token":"local-home-token","roleId":"..."}
```

## 多住户

一份资料库可以有多位住户，每人一个自己的家，互不串。

```text
node world/bridge/home-core-bridge.mjs --library <资料库> --roles <角色1>,<角色2> --port 8766 --token <令牌>
```

- 不写 `--roles` 时，自动把资料库里现有角色都当住户。
- `--role` 仍可用，等同于只服务一个角色。
- 名单里第一位是默认住户。
- 请求带 `roleId` 就路由到那个人的家；不在名单里直接 403。
- 世界端按 `Tab` 切换住户，状态栏显示「住户 2/3」。

## 接口

- `GET /v1/health`：无鉴权，确认桥在跑
- `GET /v1/residents`：住户名单与人设版本
- `GET /v1/role?roleId=`：某个住户的身份快照
- `GET /v1/home?roleId=`：某个住户的家庭状态
- `GET /v1/home/events?roleId=&after=0&limit=50`：某个住户的家庭事件
- `POST /v1/home/apply`：提交 `move / use / place / reset`，`roleId` 决定是谁的家

除 health 外都要带：

```text
Authorization: Bearer local-home-token
```

## 边界

- 角色 ID 固定，客户端不能靠显示名冒充角色。
- 长期记忆和身份仍在 CoNest 核心；Godot 只拿家庭状态和提交动作。
- 一个桥进程服务一个资料库，可带多位住户；每人的家按角色编号分开。
- 测试角色和资料库是隔离的，不要指向正在使用的正式库。
