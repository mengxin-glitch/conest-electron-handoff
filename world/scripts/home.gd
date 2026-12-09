extends Node2D

const SAVE_PATH := "user://home_state.json"
const WORLD_RECT := Rect2(0, 0, 1280, 720)

const ROOMS := [
	{"id": "living", "name": "客厅", "rect": Rect2(40, 120, 380, 500), "color": Color(0.12, 0.17, 0.20)},
	{"id": "bedroom", "name": "卧室", "rect": Rect2(440, 120, 380, 500), "color": Color(0.15, 0.14, 0.20)},
	{"id": "kitchen", "name": "厨房", "rect": Rect2(840, 120, 380, 500), "color": Color(0.17, 0.15, 0.12)},
]

const FURNITURE := [
	{"id": "sofa", "name": "沙发", "room": "living", "rect": Rect2(80, 210, 170, 72), "color": Color(0.42, 0.31, 0.36), "verb": "坐下"},
	{"id": "table", "name": "桌子", "room": "living", "rect": Rect2(300, 300, 100, 70), "color": Color(0.44, 0.36, 0.25), "verb": "放书"},
	{"id": "chair", "name": "椅子", "room": "living", "rect": Rect2(300, 405, 58, 58), "color": Color(0.38, 0.34, 0.27), "verb": "坐下"},
	{"id": "rug", "name": "地毯", "room": "living", "rect": Rect2(105, 335, 220, 110), "color": Color(0.28, 0.20, 0.24), "verb": "踩上去"},
	{"id": "bed", "name": "床", "room": "bedroom", "rect": Rect2(485, 215, 210, 125), "color": Color(0.37, 0.28, 0.38), "verb": "躺下"},
	{"id": "bookshelf", "name": "书架", "room": "bedroom", "rect": Rect2(725, 210, 60, 165), "color": Color(0.29, 0.35, 0.32), "verb": "抽书"},
	{"id": "lamp", "name": "台灯", "room": "bedroom", "rect": Rect2(735, 420, 46, 70), "color": Color(0.75, 0.58, 0.25), "verb": "开关灯"},
	{"id": "counter", "name": "料理台", "room": "kitchen", "rect": Rect2(880, 220, 230, 72), "color": Color(0.44, 0.34, 0.26), "verb": "看看"},
	{"id": "fridge", "name": "冰箱", "room": "kitchen", "rect": Rect2(1120, 210, 70, 165), "color": Color(0.32, 0.38, 0.40), "verb": "打开"},
]

var player_pos := Vector2(225, 520)
var ai_pos := Vector2(520, 410)
var ai_sitting := false
var book_on_table := false
var lamp_on := true
var current_room := "客厅"
var hint := "走到家具旁，按 E 使用。"
var events: Array = []
var font: Font
var portrait: Texture2D
var note_texture: Texture2D


func _ready() -> void:
	var system_font := SystemFont.new()
	system_font.font_names = PackedStringArray(["Microsoft YaHei", "Microsoft JhengHei", "SimHei", "Noto Sans CJK SC", "Arial"])
	font = system_font
	if ResourceLoader.exists("res://assets/cabin/portraits/xiaojingyu.png"):
		portrait = load("res://assets/cabin/portraits/xiaojingyu.png")
	if ResourceLoader.exists("res://assets/cabin/world/owner-note.png"):
		note_texture = load("res://assets/cabin/world/owner-note.png")
	_load_state()
	queue_redraw()


func _process(delta: float) -> void:
	var direction := Vector2.ZERO
	if Input.is_key_pressed(KEY_A) or Input.is_key_pressed(KEY_LEFT):
		direction.x -= 1
	if Input.is_key_pressed(KEY_D) or Input.is_key_pressed(KEY_RIGHT):
		direction.x += 1
	if Input.is_key_pressed(KEY_W) or Input.is_key_pressed(KEY_UP):
		direction.y -= 1
	if Input.is_key_pressed(KEY_S) or Input.is_key_pressed(KEY_DOWN):
		direction.y += 1
	if direction != Vector2.ZERO:
		player_pos += direction.normalized() * 220.0 * delta
		player_pos.x = clampf(player_pos.x, 62, 1198)
		player_pos.y = clampf(player_pos.y, 145, 590)
		var room := _room_at(player_pos)
		if room != current_room:
			current_room = room
			_add_event("你走进了" + room)
		queue_redraw()


func _unhandled_input(event: InputEvent) -> void:
	if event is InputEventKey and event.pressed and not event.echo:
		match event.keycode:
			KEY_E:
				_interact()
			KEY_R:
				_reset_home()
			KEY_ESCAPE:
				get_tree().quit()


func _interact() -> void:
	var target := _nearest_furniture()
	if target.is_empty():
		hint = "这里没有可用的家具，再靠近一点。"
		queue_redraw()
		return
	var furniture_name: String = target.name
	match target.id:
		"sofa", "chair":
			ai_sitting = true
			ai_pos = (target.rect as Rect2).get_center()
			hint = "他在" + current_room + "的" + furniture_name + "上坐下了。"
			_add_event(hint)
		"bed":
			ai_sitting = false
			ai_pos = (target.rect as Rect2).get_center()
			hint = "他躺到床上，闭上了眼睛。"
			_add_event(hint)
		"table":
			if not book_on_table:
				book_on_table = true
				hint = "他把一本旧书放在桌上，书页停在第 37 页。"
			else:
				hint = "桌上的书还摊开着，停在原来的那一页。"
			_add_event(hint)
		"bookshelf":
			hint = "他从书架抽出一本书，又放了回去。"
			_add_event(hint)
		"lamp":
			lamp_on = not lamp_on
			hint = "他按了一下台灯，" + ("暖光亮了起来。" if lamp_on else "房间暗了一格。")
			_add_event(hint)
		"fridge":
			hint = "他打开冰箱看了一眼，冷气扑到手背上。"
			_add_event(hint)
		"counter":
			hint = "料理台上还留着上次切菜的水痕。"
			_add_event(hint)
		"rug":
			hint = "他在地毯上停了一会儿，脚尖蹭了蹭绒面。"
			_add_event(hint)
		_:
			hint = "他碰了碰" + furniture_name + "。"
			_add_event(hint)
	queue_redraw()


func _nearest_furniture() -> Dictionary:
	var best := {}
	var best_distance := 9999.0
	for item in FURNITURE:
		var rect: Rect2 = item.rect
		if rect.grow(38).has_point(player_pos):
			var distance := rect.get_center().distance_to(player_pos)
			if distance < best_distance:
				best_distance = distance
				best = item
	return best


func _room_at(pos: Vector2) -> String:
	for room in ROOMS:
		if (room.rect as Rect2).has_point(pos):
			return room.name
	return current_room


func _reset_home() -> void:
	player_pos = Vector2(225, 520)
	ai_pos = Vector2(520, 410)
	ai_sitting = false
	book_on_table = false
	lamp_on = true
	current_room = "客厅"
	hint = "你把家重新收拾回了刚进门的样子。"
	events.clear()
	_add_event("你推开门，家里亮着一盏灯。")
	queue_redraw()


func _add_event(text: String) -> void:
	events.append({"at": Time.get_time_string_from_system(), "text": text})
	while events.size() > 30:
		events.pop_front()
	_save_state()


func _save_state() -> void:
	var data := {
		"player": [player_pos.x, player_pos.y],
		"ai": [ai_pos.x, ai_pos.y],
		"ai_sitting": ai_sitting,
		"book_on_table": book_on_table,
		"lamp_on": lamp_on,
		"current_room": current_room,
		"events": events,
	}
	var file := FileAccess.open(SAVE_PATH, FileAccess.WRITE)
	if file:
		file.store_string(JSON.stringify(data))
		file.close()


func _load_state() -> void:
	if not FileAccess.file_exists(SAVE_PATH):
		events = [{"at": Time.get_time_string_from_system(), "text": "你推开门，家里亮着一盏灯。"}]
		_save_state()
		return
	var file := FileAccess.open(SAVE_PATH, FileAccess.READ)
	if not file:
		return
	var parsed = JSON.parse_string(file.get_as_text())
	file.close()
	if typeof(parsed) != TYPE_DICTIONARY:
		return
	if parsed.has("player") and parsed.player is Array and parsed.player.size() == 2:
		player_pos = Vector2(float(parsed.player[0]), float(parsed.player[1]))
	if parsed.has("ai") and parsed.ai is Array and parsed.ai.size() == 2:
		ai_pos = Vector2(float(parsed.ai[0]), float(parsed.ai[1]))
	ai_sitting = bool(parsed.get("ai_sitting", false))
	book_on_table = bool(parsed.get("book_on_table", false))
	lamp_on = bool(parsed.get("lamp_on", true))
	current_room = str(parsed.get("current_room", "客厅"))
	if parsed.has("events") and parsed.events is Array:
		events = parsed.events


func _draw() -> void:
	draw_rect(WORLD_RECT, Color(0.035, 0.045, 0.06), true)
	draw_string(font, Vector2(40, 52), "共栖 · 小屋世界", HORIZONTAL_ALIGNMENT_LEFT, -1, 30, Color(0.92, 0.84, 0.70))
	draw_string(font, Vector2(40, 82), "最小可玩原型 · 三个房间 · 本地存档", HORIZONTAL_ALIGNMENT_LEFT, -1, 16, Color(0.55, 0.64, 0.66))

	for room in ROOMS:
		var rect: Rect2 = room.rect
		draw_rect(rect, room.color, true)
		draw_rect(rect, Color(0.30, 0.34, 0.35), false, 2.0)
		draw_string(font, rect.position + Vector2(18, 30), room.name, HORIZONTAL_ALIGNMENT_LEFT, -1, 22, Color(0.86, 0.82, 0.72))

	for item in FURNITURE:
		var rect: Rect2 = item.rect
		var color: Color = item.color
		if item.id == "lamp" and lamp_on:
			draw_circle(rect.get_center(), 42, Color(1.0, 0.72, 0.25, 0.10))
		draw_rect(rect, color, true)
		draw_rect(rect, Color(0.06, 0.07, 0.08), false, 2.0)
		var label_y := rect.position.y + 24
		if item.id == "table" and book_on_table:
			draw_rect(Rect2(rect.position.x + 34, rect.position.y + 22, 30, 22), Color(0.78, 0.68, 0.45), true)
			draw_string(font, rect.position + Vector2(8, 18), "书", HORIZONTAL_ALIGNMENT_LEFT, -1, 15, Color(0.10, 0.08, 0.06))
			label_y = rect.position.y + 58
		draw_string(font, Vector2(rect.position.x + 8, label_y), item.name, HORIZONTAL_ALIGNMENT_LEFT, -1, 16, Color(0.95, 0.92, 0.84))

	# 靠近提示
	var target := _nearest_furniture()
	if not target.is_empty():
		var target_rect: Rect2 = target.rect
		draw_rect(target_rect.grow(3), Color(1.0, 0.82, 0.40, 0.9), false, 2.0)
		draw_string(font, Vector2(target_rect.position.x, target_rect.position.y - 10), "按 E · " + str(target.verb), HORIZONTAL_ALIGNMENT_LEFT, -1, 14, Color(1.0, 0.82, 0.40))

	# 角色
	draw_circle(ai_pos, 17, Color(0.46, 0.72, 0.88))
	draw_circle(ai_pos, 7, Color(0.92, 0.82, 0.68))
	draw_string(font, ai_pos + Vector2(-18, -28), "他", HORIZONTAL_ALIGNMENT_LEFT, -1, 17, Color(0.80, 0.90, 0.96))
	if ai_sitting:
		draw_line(ai_pos + Vector2(-28, 25), ai_pos + Vector2(28, 25), Color(0.80, 0.90, 0.96), 2.0)

	draw_circle(player_pos, 15, Color(0.95, 0.78, 0.35))
	draw_circle(player_pos, 6, Color(0.30, 0.24, 0.14))
	draw_string(font, player_pos + Vector2(-18, -26), "你", HORIZONTAL_ALIGNMENT_LEFT, -1, 16, Color(1.0, 0.90, 0.58))

	if portrait:
		draw_texture_rect(portrait, Rect2(1080, 550, 120, 120), false, Color(1, 1, 1, 0.92))
		draw_string(font, Vector2(1072, 542), "他", HORIZONTAL_ALIGNMENT_LEFT, -1, 16, Color(0.75, 0.86, 0.92))
	if note_texture:
		draw_texture_rect(note_texture, Rect2(1010, 548, 52, 52), false, Color(1, 1, 1, 0.85))

	# 底部状态栏
	draw_rect(Rect2(0, 635, 1280, 85), Color(0.025, 0.035, 0.045), true)
	draw_string(font, Vector2(40, 666), "WASD / 方向键 走路    E 使用家具    R 重置    Esc 退出", HORIZONTAL_ALIGNMENT_LEFT, -1, 17, Color(0.66, 0.76, 0.78))
	draw_string(font, Vector2(40, 696), "当前：" + current_room + "    " + hint, HORIZONTAL_ALIGNMENT_LEFT, -1, 18, Color(0.94, 0.88, 0.72))
	var event_y := 106
	draw_string(font, Vector2(900, 86), "家里最近发生的事", HORIZONTAL_ALIGNMENT_LEFT, -1, 17, Color(0.82, 0.72, 0.55))
	for i in range(mini(6, events.size())):
		var event = events[events.size() - 1 - i]
		draw_string(font, Vector2(900, event_y), "· " + str(event.get("text", "")), HORIZONTAL_ALIGNMENT_LEFT, -1, 15, Color(0.58, 0.70, 0.70))
		event_y += 24
