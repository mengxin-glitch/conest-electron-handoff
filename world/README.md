# 共栖 · 小屋世界

共栖自己的 Godot 4.7.2 世界客户端。核心是他和家；素材是从 Cabin World 复用的外壳。

## 运行

最简单：双击 `start-all.cmd`，先起家庭核心桥，再开小屋。

单独启动：

| 目的 | 命令 |
| --- | --- |
| 发布版素材小屋（默认） | `start.cmd` |
| 公园 | `start-park.cmd` |
| 3D 参观模式 | `start3d.cmd` |
| 旧色块原型 | `start-proto.cmd` |
| 家庭核心桥 | `bridge\start-bridge.cmd` |

命令行等价写法：

```text
Godot_v4.7.2-stable_win64.exe --path .\world
Godot_v4.7.2-stable_win64.exe --path .\world res://scenes/park_visual.tscn
node world\bridge\home-core-bridge.mjs --library <资料库> --ensure-role 测试角色 --port 8766 --token <令牌>
```

## 核心与客户端的边界

```text
CoNest 核心（app/core/home-state.mjs）
  roleId、人设版本、房间、家具、物品、家庭事件、地点
        │ 本机 HTTP
world/bridge/home-core-bridge.mjs
        │
Godot 客户端（home_visual.gd / park_visual.gd）
  HomePort 读快照、提交动作；桥不在时退回离线缓存
```

- 家的权威状态在核心，不在 Godot 的 `user://` 缓存里。
- 家里发生的事（出门、回家、进房间、用家具、放东西）会作为角色级记忆写进核心，桌面私聊能想起来；界面上会显示「已记进记忆」。
- 要用 `--no-memory-sync` 启动桥可以临时关闭记忆同步，适合隔离测试。
- 角色身份是 `roleId`；客户端改名只改显示，不改身份。
- 桥只监听本机，需要 Bearer 令牌；客户端拿不到 SQLite。

## 目录

```text
scenes/home_visual.tscn   发布版素材小屋（默认主场景）
scenes/park_visual.tscn   公园
scenes/home3d.tscn        3D 参观模式
scenes/home.tscn          旧色块原型
scripts/home_visual.gd    加载发布版素材、走路、互动
scripts/park_visual.gd    公园场景
scripts/home_port.gd      CoNest 家庭核心客户端（自动加载单例）
scripts/home3d.gd         3D 白盒
bridge/                   家庭核心桥与说明
tests/home_port_test.gd   端到端验证
assets/cabin/             从 Cabin World 复用的素材（见 ASSETS-LICENSE.md）
data/home-bridge.json     桥地址与角色 ID（桥启动时生成）
```

## 验证

```text
Godot --headless --path world --script res://tests/home_port_test.gd
node --test app/test/home-state.test.mjs
```

端到端测试会依次读取状态、去公园、使用家具、读事件，最后把角色放回小屋。
