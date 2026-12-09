# 家庭事件接口（预留）

Godot 原型目前把事件写在 `user://home_state.json`。接 CoNest 时，把 `_add_event()` 改为双写：

```gdscript
# 本地仍然保留，CoNest 可用时再发
func _emit_to_conest(kind: String, text: String, payload: Dictionary = {}) -> void:
    var body := {
        "roleId": "ROLE_ID",
        "kind": kind,
        "text": text,
        "at": Time.get_datetime_string_from_system(),
        "payload": payload,
    }
    var request := HTTPRequest.new()
    add_child(request)
    request.request(
        "http://127.0.0.1:PORT/v1/world/event",
        ["Content-Type: application/json", "Authorization: Bearer TOKEN"],
        HTTPClient.METHOD_POST,
        JSON.stringify(body)
    )
```

约定：

- `roleId` 是 CoNest 的唯一身份，Godot 的 actor 只是它的世界绑定。
- `kind`: `room.enter` / `furniture.use` / `item.place` / `state.change`
- CoNest 只在收到 `completed` 回执后写入长期记忆；`running` 不写。
- Godot 存档和 CoNest 记忆分开：世界状态归 Godot，长期记忆归 CoNest。
