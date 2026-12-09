extends Node2D

const WORLD_PATH := "res://assets/cabin/data/park-world.json"
const ASSET_DIR := "res://assets/cabin/"
const ACTOR_PATH := "res://assets/cabin/actors/xiaojingyu-walk.png"
const SAVE_PATH := "user://park_state.json"
const ShotLib := preload("res://scripts/shot.gd")

var scene_data: Dictionary
var player_pos := Vector2(460, 615)
var current_zone := "公园门口"
var events: Array = []
var font: Font
var hud: Label
var player: Sprite2D
var player_shadow: Polygon2D
var world_root: Node2D
var hint := "WASD 走路 · E 互动 · 回家"


func _ready() -> void:
	var system_font := SystemFont.new()
	system_font.font_names = PackedStringArray(["Microsoft YaHei", "Microsoft JhengHei", "SimHei", "Noto Sans CJK SC", "Arial"])
	font = system_font
	var parsed = JSON.parse_string(FileAccess.get_file_as_string(WORLD_PATH))
	if typeof(parsed) != TYPE_DICTIONARY:
		push_error("park-world.json 读取失败")
		return
	scene_data = parsed.get("scenes", {}).get("qianxia-park", {})
	world_root = Node2D.new()
	world_root.position = Vector2(160, 40)
	add_child(world_root)
	_build_ground()
	_build_objects()
	_build_actor()
	_build_hud()
	_load_state()
	_update_player()
	_update_hud()
	await _sync_with_core()
	await ShotLib.maybe_capture(self)


## 进公园先向核心登记地点；桥不在时保持离线。
func _sync_with_core() -> void:
	if not HomePort.configured():
		_add_event("核心桥未连接，公园处于离线模式。")
		return
	var identity = await HomePort.fetch_role()
	if not identity.is_empty() and identity.get("ok", false):
		var record = identity.get("role", {})
		if typeof(record) == TYPE_DICTIONARY:
			HomePort.role_name = str(record.get("name", ""))
	var moved = await HomePort.apply({"action": "move", "place": "park", "x": player_pos.x, "y": player_pos.y})
	if moved.is_empty() or not moved.get("ok", false):
		_add_event("核心桥暂时连不上：" + HomePort.last_error)
		return
	var state = moved.get("state", {})
	if typeof(state) == TYPE_DICTIONARY:
		var actor = state.get("actor", {})
		if typeof(actor) == TYPE_DICTIONARY:
			var fx = actor.get("x", null)
			var fy = actor.get("y", null)
			if typeof(fx) in [TYPE_FLOAT, TYPE_INT] and typeof(fy) in [TYPE_FLOAT, TYPE_INT]:
				var point := Vector2(float(fx), float(fy))
				if point.x >= 20 and point.x <= 940 and point.y >= 20 and point.y <= 620:
					player_pos = point
					_update_player()
	_add_event(HomePort.result_text(moved, "你走进了公园。"))
	_update_hud()


func _build_ground() -> void:
	var grass := _texture("map-pieces/ground-grass.png")
	if grass:
		var bg := TextureRect.new()
		bg.texture = grass
		bg.size = Vector2(960, 640)
		bg.stretch_mode = TextureRect.STRETCH_TILE
		bg.texture_repeat = CanvasItem.TEXTURE_REPEAT_ENABLED
		world_root.add_child(bg)
	var path := _texture("map-pieces/ground-path.png")
	if path:
		for rect in [Rect2(370, 0, 100, 640), Rect2(0, 300, 960, 100)]:
			var p := TextureRect.new()
			p.texture = path
			p.position = rect.position
			p.size = rect.size
			p.stretch_mode = TextureRect.STRETCH_TILE
			p.texture_repeat = CanvasItem.TEXTURE_REPEAT_ENABLED
			p.modulate = Color(0.95, 0.88, 0.72, 0.8)
			world_root.add_child(p)
	var water := _texture("map-pieces/ground-water.png")
	if water:
		var river := TextureRect.new()
		river.texture = water
		river.position = Vector2(840, 0)
		river.size = Vector2(120, 640)
		river.stretch_mode = TextureRect.STRETCH_TILE
		river.texture_repeat = CanvasItem.TEXTURE_REPEAT_ENABLED
		world_root.add_child(river)


func _build_objects() -> void:
	var modules: Dictionary = scene_data.get("modules", {})
	var names := {
		"bench": "qianxia-park--bench.png",
		"swing": "qianxia-park--swing.png",
		"seesaw": "qianxia-park--seesaw.png",
		"rider": "qianxia-park--rider.png",
	}
	for key in names.keys():
		var module = modules.get(key, null)
		if typeof(module) != TYPE_DICTIONARY:
			continue
		var texture := _texture("park/" + names[key])
		if not texture:
			continue
		var sprite := Sprite2D.new()
		sprite.texture = texture
		sprite.centered = false
		sprite.position = Vector2(float(module.get("x", 0)), float(module.get("y", 0)))
		sprite.scale = Vector2(float(module.get("w", texture.get_width())) / texture.get_width(), float(module.get("h", texture.get_height())) / texture.get_height())
		sprite.z_index = int(module.get("depth", 1))
		world_root.add_child(sprite)


func _build_actor() -> void:
	var texture := load(ACTOR_PATH) as Texture2D
	if not texture:
		return
	var atlas := AtlasTexture.new()
	atlas.atlas = texture
	atlas.region = Rect2(0, 0, 313, 313)
	player = Sprite2D.new()
	player.texture = atlas
	player.centered = false
	player.scale = Vector2(0.30, 0.30)
	player.z_index = 2000
	world_root.add_child(player)
	player_shadow = Polygon2D.new()
	player_shadow.polygon = PackedVector2Array([
		Vector2(-20, 0), Vector2(-12, -6), Vector2(12, -6), Vector2(20, 0),
		Vector2(12, 6), Vector2(-12, 6),
	])
	player_shadow.color = Color(0, 0, 0, 0.28)
	player_shadow.z_index = 1999
	world_root.add_child(player_shadow)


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


func _texture(relative: String) -> Texture2D:
	var path := ASSET_DIR + relative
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
		player_pos += direction.normalized() * 100.0 * delta
		player_pos.x = clampf(player_pos.x, 20, 940)
		player_pos.y = clampf(player_pos.y, 20, 620)
		_update_player()
		_update_hud()
		_save_state()


func _unhandled_input(event: InputEvent) -> void:
	if event is InputEventKey and event.pressed and not event.echo:
		if event.keycode == KEY_E:
			if player_pos.distance_to(Vector2(20, 344)) < 120:
				_leave_park()
			else:
				_touch_zone()
		elif event.keycode == KEY_ESCAPE:
			get_tree().quit()


func _leave_park() -> void:
	hint = "你顺着小路走回小屋。"
	_update_hud()
	if HomePort.configured():
		await HomePort.apply({"action": "move", "place": "home"})
	get_tree().change_scene_to_file("res://scenes/home_visual.tscn")


func _touch_zone() -> void:
	current_zone = _zone_at(player_pos)
	if HomePort.configured():
		var result = await HomePort.apply({"action": "move", "place": "park", "x": player_pos.x, "y": player_pos.y})
		if not result.is_empty() and result.get("ok", false):
			_add_event("在公园里看了看" + current_zone + "。")
		else:
			_add_event("在公园里看了看" + current_zone + "。（核心未同步）")
	else:
		_add_event("在公园里看了看" + current_zone + "。")
	_update_hud()


func _zone_at(pos: Vector2) -> String:
	var zones: Dictionary = scene_data.get("zones", {})
	var names := {"bench": "长椅", "swing": "秋千", "seesaw": "跷跷板", "rider": "鲸鱼摇摇乐", "flowers": "花坛", "pier": "钓鱼栈桥", "riverbank": "小河边", "bridge": "木桥"}
	var best := "草地"
	var distance := 90.0
	for key in zones.keys():
		var p = zones[key]
		if typeof(p) != TYPE_DICTIONARY:
			continue
		var d := pos.distance_to(Vector2(float(p.get("x", 0)), float(p.get("y", 0))))
		if d < distance:
			distance = d
			best = names.get(key, key)
	return best


func _update_player() -> void:
	if player:
		var size := Vector2(313, 313) * 0.30
		player.position = player_pos - Vector2(size.x * 0.5, size.y)
	if player_shadow:
		player_shadow.position = player_pos


func _update_hud() -> void:
	if not hud:
		return
	var who := HomePort.role_name if not HomePort.role_name.is_empty() else "小鲸鱼"
	hud.text = "共栖 · " + who + "在小屋旁的公园  |  当前：" + current_zone + "  |  " + hint + "  |  核心：" + ("已连接" if HomePort.configured() else "离线")
	var log := hud.get_parent().get_node_or_null("EventLog") as Label
	if log:
		var lines := PackedStringArray(["公园里最近发生的事"])
		for i in range(mini(6, events.size())):
			lines.append("· " + str(events[events.size() - 1 - i].get("text", "")))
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
		events = [{"at": Time.get_time_string_from_system(), "text": "你从小屋门口走进了公园。"}]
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
	current_zone = str(parsed.get("zone", "公园门口"))
	if parsed.has("events") and parsed.events is Array:
		events = parsed.events
