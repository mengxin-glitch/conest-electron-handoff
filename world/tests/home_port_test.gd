extends SceneTree

## 端到端验证：Godot 侧的 HomePort 能否真的读写 CoNest 核心。
## 运行：Godot --headless --path world --script res://tests/home_port_test.gd

func _initialize() -> void:
	await _run()


func _run() -> void:
	var port = load("res://scripts/home_port.gd").new()
	root.add_child(port)
	await process_frame

	if not port.configured():
		print("FAIL 未配置核心桥：", port.last_error)
		quit(1)
		return

	var state = await port.fetch_state()
	if state.is_empty() or not state.get("ok", false):
		print("FAIL 读取状态失败：", port.last_error)
		quit(1)
		return
	var actor = state.get("state", {}).get("actor", {})
	print("OK 读取状态 place=", actor.get("place"), " room=", actor.get("room"))

	var moved = await port.apply({"action": "move", "place": "park", "x": 460, "y": 615})
	if moved.is_empty() or not moved.get("ok", false):
		print("FAIL 提交地点失败：", port.last_error)
		quit(1)
		return
	print("OK 提交地点 ->", moved.get("event", {}).get("text"))

	var after = await port.fetch_state()
	var actor2 = after.get("state", {}).get("actor", {})
	if str(actor2.get("place")) != "park":
		print("FAIL 核心没有记住公园，实际=", actor2.get("place"))
		quit(1)
		return
	print("OK 核心记住地点 place=", actor2.get("place"))

	var used = await port.apply({"action": "use", "object": "sofa"})
	if used.is_empty() or not used.get("ok", false):
		print("FAIL 提交家具失败：", port.last_error)
		quit(1)
		return
	print("OK 提交家具 ->", used.get("event", {}).get("text"))

	var events = await port.fetch_events(0, 10)
	var list = events.get("events", [])
	print("OK 事件数=", list.size(), " 最后一条=", (list[-1].get("text") if list.size() > 0 else "无"))

	await port.apply({"action": "move", "place": "home"})
	print("PASS 端到端家庭核心桥验证通过")
	quit(0)
