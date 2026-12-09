extends Node2D

const GRID_PATH := "res://assets/cabin/data/home-grid.json"
const SEASIDE_PATH := "res://assets/cabin/seaside/"
const ACTOR_PATH := "res://assets/cabin/actors/xiaojingyu-walk.png"
const SAVE_PATH := "user://home_visual_state.json"
const WORLD_SCALE := 1.04
const WORLD_OFFSET := Vector2(68, -14)
const ShotLib := preload("res://scripts/shot.gd")
const ACTOR_FRAME := Rect2(0, 0, 313, 313)
const ACTOR_SCALE := 0.36

## 小屋场景区域 → CoNest 核心家具 id。装饰件留空，只记录位置。
const CORE_FURNITURE := {
	"xj_sofa": "sofa",
	"xj_bed": "bed",
	"xj_shelf": "bookshelf",
	"xj_notes": "table",
	"xj_desk": "table",
	"xj_tank": "",
	"xj_album": "",
	"xj_draw": "",
	"xj_accessories": "",
}

## 反过来：核心家具摆在小屋的哪个区域，用来把「放下的东西」画出来。
const CORE_TO_ZONES := {
	"sofa": ["xj_sofa"],
	"bed": ["xj_bed"],
	"bookshelf": ["xj_shelf"],
	"table": ["xj_notes", "xj_desk"],
}

var core_items: Dictionary = {}
var item_marks: Node2D
var mark_labels: Dictionary = {}

var grid: Dictionary = {}
var scene_data: Dictionary = {}
var world_root: Node2D
var player: Sprite2D
var player_shadow: Polygon2D
var player_pos := Vector2(753, 574)
var current_zone := "门口"
var events: Array = []
var font: Font
var hud: Label
var hint := "WASD 走路 · E 使用 · R 重置"


func _ready() -> void:
	var system_font := SystemFont.new()
	system_font.font_names = PackedStringArray(["Microsoft YaHei", "Microsoft JhengHei", "SimHei", "Noto Sans CJK SC", "Arial"])
	font = system_font

	var text := FileAccess.get_file_as_string(GRID_PATH)
	var parsed = JSON.parse_string(text)
	if typeof(parsed) != TYPE_DICTIONARY:
		push_error("home-grid.json 读取失败")
		return
	grid = parsed
	scene_data = grid.get("sceneData", {})
	world_root = Node2D.new()
	world_root.position = WORLD_OFFSET
	world_root.scale = Vector2(WORLD_SCALE, WORLD_SCALE)
	add_child(world_root)
	_build_ground()
	_build_layers()
	_build_actor()
	_build_hud()
	_load_state()
	_update_player()
	_update_hud()
	queue_redraw()
	await _sync_from_core()
	await ShotLib.maybe_capture(self)


## 从核心读取家庭状态。桥没开时保持离线模式，不阻塞游戏。
func _sync_from_core() -> void:
	if not HomePort.configured():
		_add_event("核心桥未连接，当前是离线模式。")
		return
	var list = await HomePort.fetch_residents()
	if not list.is_empty() and list.get("ok", false):
		var entries = list.get("residents", [])
		if entries is Array:
			HomePort.residents = entries
			for i in range(entries.size()):
				var entry = entries[i]
				if typeof(entry) == TYPE_DICTIONARY and str(entry.get("id", "")) == HomePort.role_id:
					HomePort.resident_index = i
	var identity = await HomePort.fetch_role()
	if not identity.is_empty() and identity.get("ok", false):
		var record = identity.get("role", {})
		if typeof(record) == TYPE_DICTIONARY:
			HomePort.remember_role(record)
			var line := "这是" + HomePort.role_name + "的家。"
			if HomePort.role_persona_version > 0:
				line += "（设定第 " + str(HomePort.role_persona_version) + " 版）"
			_add_event(line)
			if not HomePort.role_persona_summary.is_empty():
				_add_event("他是这样的：" + HomePort.role_persona_summary)
			_update_hud()
	var result = await HomePort.fetch_state()
	if result.is_empty() or not result.get("ok", false):
		_add_event("核心桥暂时连不上：" + HomePort.last_error)
		return
	var state = result.get("state", {})
	if typeof(state) != TYPE_DICTIONARY:
		return
	var actor = state.get("actor", {})
	if typeof(actor) == TYPE_DICTIONARY:
		var place := str(actor.get("place", "home"))
		if place != "home":
			# 存档里人还在外面，先把小屋当作当前视角，不伪造他在屋里。
			_add_event("他这会儿在" + _place_name(place) + "。")
		var fx = actor.get("x", null)
		var fy = actor.get("y", null)
		if typeof(fx) in [TYPE_FLOAT, TYPE_INT] and typeof(fy) in [TYPE_FLOAT, TYPE_INT]:
			var point := Vector2(float(fx), float(fy))
			var walk: Dictionary = scene_data.get("walk", {})
			var bounds := Rect2(float(walk.get("x", 84)), float(walk.get("y", 69)), float(walk.get("w", 860)), float(walk.get("h", 555)))
			if bounds.has_point(point):
				player_pos = point
				_update_player()
	var furniture = state.get("furniture", {})
	core_items.clear()
	if typeof(furniture) == TYPE_DICTIONARY:
		var remembered := PackedStringArray()
		for id in furniture.keys():
			var entry = furniture[id]
			if typeof(entry) != TYPE_DICTIONARY:
				continue
			var items = entry.get("items", [])
			if not (items is Array) or items.size() == 0:
				continue
			core_items[str(id)] = items
			var latest = items[items.size() - 1]
			if typeof(latest) == TYPE_DICTIONARY:
				var when := ""
				var at = latest.get("at", null)
				if typeof(at) in [TYPE_FLOAT, TYPE_INT]:
					when = "（" + _relative_day(int(at)) + "）"
				remembered.append(str(entry.get("name", id)) + "上有" + str(latest.get("text", "")) + when)
		if remembered.size() > 0:
			_add_event("核心记得：" + "，".join(remembered) + "。")
	_build_item_marks()
	var stored_events = state.get("events", [])
	if stored_events is Array and stored_events.size() > 0:
		var memorised := 0
		for item in stored_events:
			if typeof(item) == TYPE_DICTIONARY and not str(item.get("memoryId", "")).is_empty():
				memorised += 1
		if memorised > 0:
			_add_event("核心里有 " + str(memorised) + " 条家事记忆，桌面聊天能想起来。")
	_update_hud()


## 把核心记下的物品摆到对应家具上：小纸片标记，走近才显示文字。
func _build_item_marks() -> void:
	if item_marks:
		item_marks.queue_free()
	mark_labels.clear()
	item_marks = Node2D.new()
	item_marks.z_index = 1500
	world_root.add_child(item_marks)
	var zones: Dictionary = scene_data.get("zones", {})
	for core_id in core_items.keys():
		var zone_ids: Array = CORE_TO_ZONES.get(core_id, [])
		var items: Array = core_items[core_id]
		if items.is_empty() or zone_ids.is_empty():
			continue
		for zone_id in zone_ids:
			var point = zones.get(zone_id, null)
			if typeof(point) != TYPE_DICTIONARY:
				continue
			var origin := Vector2(float(point.get("x", 0)), float(point.get("y", 0)))
			var latest = items[items.size() - 1]
			var text := "" if typeof(latest) != TYPE_DICTIONARY else str(latest.get("text", ""))
			var paper := ColorRect.new()
			paper.color = Color(0.97, 0.93, 0.79, 0.92)
			paper.size = Vector2(13, 10)
			paper.position = origin - Vector2(6, 5)
			paper.rotation = -0.16 if core_id != "bed" else 0.14
			item_marks.add_child(paper)
			if items.size() > 1:
				var count := Label.new()
				count.text = "×" + str(items.size())
				count.add_theme_font_override("font", font)
				count.add_theme_font_size_override("font_size", 9)
				count.add_theme_color_override("font_color", Color(0.42, 0.32, 0.18))
				count.position = origin + Vector2(5, -12)
				item_marks.add_child(count)
			var label := Label.new()
			label.text = text
			label.visible = false
			label.add_theme_font_override("font", font)
			label.add_theme_font_size_override("font_size", 10)
			label.add_theme_color_override("font_color", Color(0.18, 0.14, 0.10))
			label.position = origin + Vector2(-10, -26)
			item_marks.add_child(label)
			mark_labels[core_id] = {"label": label, "zones": zone_ids}
			break
	_refresh_mark_labels()


## 只在玩家靠近对应家具时露出文字，平时只留一个小纸片。
func _refresh_mark_labels() -> void:
	if mark_labels.is_empty():
		return
	var near := str(_nearest_zone().get("id", ""))
	for core_id in mark_labels.keys():
		var entry = mark_labels[core_id]
		var matched := false
		for zone_id in entry["zones"]:
			if str(zone_id) == near:
				matched = true
				break
		entry["label"].visible = matched


func _relative_day(ms: int) -> String:
	if ms <= 0:
		return "时间不详"
	var now := int(Time.get_unix_time_from_system())
	var days := int((now - int(ms / 1000)) / 86400)
	if days <= 0:
		return "今天"
	if days == 1:
		return "昨天"
	return str(days) + " 天前"


func _place_name(id: String) -> String:
	return {"home": "小屋", "park": "公园"}.get(id, id)


func _build_ground() -> void:
	var ground = grid.get("manifest", {}).get("ground", {})
	var file = str(ground.get("file", ""))
	if file.is_empty():
		return
	var texture := _load_texture(file)
	if not texture:
		return
	var sprite := Sprite2D.new()
	sprite.texture = texture
	sprite.centered = false
	sprite.position = Vector2(float(ground.get("x", 0)), float(ground.get("y", 0)))
	sprite.scale = Vector2(float(ground.get("w", texture.get_width())) / texture.get_width(), float(ground.get("h", texture.get_height())) / texture.get_height())
	sprite.z_index = -100
	world_root.add_child(sprite)


func _build_layers() -> void:
	var layers: Array = grid.get("manifest", {}).get("layers", [])
	layers.sort_custom(func(a, b): return int(a.get("depth", 0)) < int(b.get("depth", 0)))
	for layer in layers:
		var file := str(layer.get("file", ""))
		if file.is_empty():
			continue
		var texture := _load_texture(file)
		if not texture:
			continue
		var sprite := Sprite2D.new()
		sprite.texture = texture
		sprite.centered = false
		sprite.position = Vector2(float(layer.get("x", 0)), float(layer.get("y", 0)))
		sprite.scale = Vector2(float(layer.get("w", texture.get_width())) / texture.get_width(), float(layer.get("h", texture.get_height())) / texture.get_height())
		sprite.z_index = int(layer.get("depth", 1))
		world_root.add_child(sprite)


func _build_actor() -> void:
	var texture := load(ACTOR_PATH) as Texture2D
	if not texture:
		push_warning("角色行走图没有加载成功")
		return
	var atlas := AtlasTexture.new()
	atlas.atlas = texture
	atlas.region = ACTOR_FRAME
	var shadow := Polygon2D.new()
	shadow.polygon = PackedVector2Array([
		Vector2(-26, 0), Vector2(-16, -7), Vector2(16, -7), Vector2(26, 0),
		Vector2(16, 7), Vector2(-16, 7),
	])
	shadow.color = Color(0, 0, 0, 0.28)
	shadow.z_index = 1999
	world_root.add_child(shadow)
	player_shadow = shadow
	player = Sprite2D.new()
	player.texture = atlas
	player.centered = false
	player.scale = Vector2(ACTOR_SCALE, ACTOR_SCALE)
	player.z_index = 2000
	world_root.add_child(player)


func _build_hud() -> void:
	var layer := CanvasLayer.new()
	add_child(layer)
	var bar := ColorRect.new()
	bar.name = "Bar"
	bar.color = Color(0.03, 0.045, 0.055, 0.90)
	bar.position = Vector2(0, get_viewport_rect().size.y - 86)
	bar.size = Vector2(get_viewport_rect().size.x, 86)
	layer.add_child(bar)
	hud = Label.new()
	hud.position = Vector2(28, get_viewport_rect().size.y - 66)
	hud.size = Vector2(get_viewport_rect().size.x - 56, 60)
	hud.add_theme_font_override("font", font)
	hud.add_theme_font_size_override("font_size", 18)
	hud.add_theme_color_override("font_color", Color(0.94, 0.88, 0.72))
	layer.add_child(hud)
	var panel := ColorRect.new()
	panel.name = "LogPanel"
	panel.color = Color(0.03, 0.045, 0.055, 0.82)
	panel.position = Vector2(get_viewport_rect().size.x - 336, 16)
	panel.size = Vector2(320, 210)
	layer.add_child(panel)
	var log := Label.new()
	log.name = "EventLog"
	log.position = Vector2(get_viewport_rect().size.x - 322, 26)
	log.size = Vector2(292, 190)
	log.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	log.add_theme_font_override("font", font)
	log.add_theme_font_size_override("font_size", 14)
	log.add_theme_color_override("font_color", Color(0.60, 0.72, 0.72))
	layer.add_child(log)


func _load_texture(file: String) -> Texture2D:
	var base := file.get_file()
	var path := SEASIDE_PATH + base
	if not ResourceLoader.exists(path):
		return null
	return load(path) as Texture2D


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
		player_pos += direction.normalized() * 120.0 * delta
		var walk = scene_data.get("walk", {})
		player_pos.x = clampf(player_pos.x, float(walk.get("x", 84)), float(walk.get("x", 84)) + float(walk.get("w", 860)))
		player_pos.y = clampf(player_pos.y, float(walk.get("y", 69)), float(walk.get("y", 69)) + float(walk.get("h", 555)))
		_update_player()
		_refresh_mark_labels()
		_update_hud()
		_save_state()


func _unhandled_input(event: InputEvent) -> void:
	if event is InputEventKey and event.pressed and not event.echo:
		if event.keycode == KEY_E:
			_interact()
		elif event.keycode == KEY_R:
			player_pos = Vector2(753, 574)
			events.clear()
			_add_event("你回到小屋门口。")
			_update_player()
			_update_hud()
		elif event.keycode == KEY_TAB:
			_switch_resident()
		elif event.keycode == KEY_ESCAPE:
			get_tree().quit()


func _switch_resident() -> void:
	if HomePort.residents.size() < 2:
		hint = "这份资料库里只有一位住户。"
		_update_hud()
		return
	var next = HomePort.select_resident(HomePort.resident_index + 1)
	if next.is_empty():
		return
	events.clear()
	_add_event("换成了" + HomePort.role_name + "，这里是他的家。")
	await _sync_from_core()
	_update_hud()


func _interact() -> void:
	var zone := _nearest_zone()
	if zone.is_empty():
		hint = "附近没有可互动的家具。"
		_update_hud()
		return
	var zone_id := str(zone.get("id", ""))
	if zone_id == "xj_door":
		hint = "你推门出去，走向小屋旁的公园。"
		_update_hud()
		if HomePort.configured():
			await HomePort.apply({"action": "move", "place": "park"})
		get_tree().change_scene_to_file("res://scenes/park_visual.tscn")
		return
	current_zone = str(zone.get("name", "房间"))
	var core_id: String = str(CORE_FURNITURE.get(zone_id, ""))
	if HomePort.configured():
		var payload := {"action": "use", "object": core_id, "x": player_pos.x, "y": player_pos.y}
		if core_id.is_empty():
			# 装饰件不进核心家具表，只用移动记录位置。
			payload = {"action": "move", "room": "living", "x": player_pos.x, "y": player_pos.y}
		var result = await HomePort.apply(payload)
		hint = HomePort.result_text(result, "你看了看" + current_zone + "。")
	else:
		hint = "你看了看" + current_zone + "。"
	_add_event(hint)
	_update_hud()


func _nearest_zone() -> Dictionary:
	var zones: Dictionary = scene_data.get("zones", {})
	var best := {}
	var best_distance := 80.0
	for key in zones.keys():
		var point = zones[key]
		if typeof(point) != TYPE_DICTIONARY:
			continue
		var distance := player_pos.distance_to(Vector2(float(point.get("x", 0)), float(point.get("y", 0))))
		if distance < best_distance:
			best_distance = distance
			best = {"id": key, "name": _zone_name(str(key)), "point": point}
	return best


func _zone_name(id: String) -> String:
	var names := {
		"xj_door": "门口", "xj_bed": "鲸鱼床", "xj_desk": "电脑桌", "xj_shelf": "书架",
		"xj_album": "相册柜", "xj_draw": "画架", "xj_notes": "书桌", "xj_accessories": "收纳桌",
		"xj_window": "圆窗", "xj_rug": "波浪地毯", "xj_tank": "鱼缸", "xj_sofa": "懒人沙发",
		"xj_beach": "海边"
	}
	return names.get(id, id)


func _update_player() -> void:
	if player:
		var size := ACTOR_FRAME.size * ACTOR_SCALE
		# player_pos 当作脚底，精灵往左上偏移，人物才站在该站的位置。
		player.position = player_pos - Vector2(size.x * 0.5, size.y)
	if player_shadow:
		player_shadow.position = player_pos


func _update_hud() -> void:
	if not hud:
		return
	var who := HomePort.role_name if not HomePort.role_name.is_empty() else "小鲸鱼"
	var version := "" if HomePort.role_persona_version <= 0 else " · 设定第 " + str(HomePort.role_persona_version) + " 版"
	var who_index := ""
	if HomePort.residents.size() > 1:
		who_index = " · 住户 " + str(HomePort.resident_index + 1) + "/" + str(HomePort.residents.size()) + "（Tab 切换）"
	hud.text = "共栖 · " + who + "的小屋" + version + who_index + "  |  当前：" + current_zone + "  |  " + hint + "  |  核心：" + ("已连接" if HomePort.configured() else "离线")
	var log := hud.get_parent().get_node_or_null("EventLog") as Label
	if log:
		var lines := PackedStringArray(["家里最近发生的事"])
		for i in range(mini(6, events.size())):
			var event = events[events.size() - 1 - i]
			lines.append("· " + str(event.get("text", "")))
		log.text = "\n".join(lines)


func _add_event(text: String) -> void:
	events.append({"at": Time.get_time_string_from_system(), "text": text})
	while events.size() > 30:
		events.pop_front()
	_save_state()


func _save_state() -> void:
	var file := FileAccess.open(SAVE_PATH, FileAccess.WRITE)
	if file:
		file.store_string(JSON.stringify({"player": [player_pos.x, player_pos.y], "zone": current_zone, "events": events}))
		file.close()


func _load_state() -> void:
	if not FileAccess.file_exists(SAVE_PATH):
		_add_event("你推开门，回到了小鲸鱼的小屋。")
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
	current_zone = str(parsed.get("zone", "门口"))
	if parsed.has("events") and parsed.events is Array:
		events = parsed.events
