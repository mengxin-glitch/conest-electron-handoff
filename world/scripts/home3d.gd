extends Node3D

const SAVE_PATH := "user://home_state.json"
const SCALE := 100.0

const ROOMS := [
	{"name": "客厅", "center": Vector3(-4.0, 0.0, 0.0), "size": Vector3(3.8, 0.12, 5.0), "color": Color(0.15, 0.22, 0.26)},
	{"name": "卧室", "center": Vector3(0.0, 0.0, 0.0), "size": Vector3(3.8, 0.12, 5.0), "color": Color(0.20, 0.17, 0.26)},
	{"name": "厨房", "center": Vector3(4.0, 0.0, 0.0), "size": Vector3(3.8, 0.12, 5.0), "color": Color(0.25, 0.20, 0.14)},
]

const FURNITURE := [
	{"id": "sofa", "name": "沙发", "room": "客厅", "rect": Rect2(80, 210, 170, 72), "color": Color(0.50, 0.34, 0.42), "height": 0.55},
	{"id": "table", "name": "桌子", "room": "客厅", "rect": Rect2(300, 300, 100, 70), "color": Color(0.55, 0.42, 0.28), "height": 0.55},
	{"id": "chair", "name": "椅子", "room": "客厅", "rect": Rect2(300, 405, 58, 58), "color": Color(0.45, 0.37, 0.27), "height": 0.75},
	{"id": "bed", "name": "床", "room": "卧室", "rect": Rect2(485, 215, 210, 125), "color": Color(0.44, 0.32, 0.48), "height": 0.45},
	{"id": "bookshelf", "name": "书架", "room": "卧室", "rect": Rect2(725, 210, 60, 165), "color": Color(0.32, 0.43, 0.36), "height": 1.15},
	{"id": "lamp", "name": "台灯", "room": "卧室", "rect": Rect2(735, 420, 46, 70), "color": Color(0.88, 0.66, 0.26), "height": 0.65},
	{"id": "counter", "name": "料理台", "room": "厨房", "rect": Rect2(880, 220, 230, 72), "color": Color(0.52, 0.38, 0.27), "height": 0.85},
	{"id": "fridge", "name": "冰箱", "room": "厨房", "rect": Rect2(1120, 210, 70, 165), "color": Color(0.37, 0.45, 0.48), "height": 1.45},
]

var player2d := Vector2(225, 520)
var ai2d := Vector2(520, 410)
var ai_sitting := false
var book_on_table := false
var lamp_on := true
var current_room := "客厅"
var events: Array = []
var player_node: MeshInstance3D
var ai_node: MeshInstance3D
var book_node: MeshInstance3D
var label: Label


func _ready() -> void:
	_build_world()
	_load_state()
	_update_actors()
	label = Label.new()
	label.position = Vector2(24, 18)
	label.add_theme_font_size_override("font_size", 18)
	label.text = "3D 参观模式 · WASD 走动 · 与 2D 共用同一份 home_state.json"
	add_child(label)


func _build_world() -> void:
	var environment := WorldEnvironment.new()
	var env := Environment.new()
	env.background_mode = Environment.BG_COLOR
	env.background_color = Color(0.025, 0.035, 0.045)
	env.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
	env.ambient_light_color = Color(0.65, 0.70, 0.78)
	env.ambient_light_energy = 0.9
	environment.environment = env
	add_child(environment)

	var light := DirectionalLight3D.new()
	light.rotation_degrees = Vector3(-55, -30, 0)
	light.light_energy = 1.2
	add_child(light)

	var camera := Camera3D.new()
	camera.position = Vector3(0.0, 5.5, 7.0)
	camera.fov = 55.0
	camera.current = true
	add_child(camera)
	camera.look_at(Vector3(0.0, 0.0, 0.0))

	for room in ROOMS:
		var mesh := BoxMesh.new()
		mesh.size = room.size
		var node := MeshInstance3D.new()
		node.mesh = mesh
		node.position = room.center
		node.material_override = _material(room.color)
		add_child(node)
		var room_label := Label3D.new()
		room_label.text = room.name
		room_label.font_size = 34
		room_label.modulate = Color(0.90, 0.84, 0.70)
		room_label.position = room.center + Vector3(0.0, 0.35, -2.1)
		add_child(room_label)

	for item in FURNITURE:
		var mesh := BoxMesh.new()
		mesh.size = Vector3(item.rect.size.x / SCALE, item.height, item.rect.size.y / SCALE)
		var node := MeshInstance3D.new()
		node.mesh = mesh
		node.position = _map(item.rect.get_center()) + Vector3(0.0, item.height * 0.5, 0.0)
		node.material_override = _material(item.color)
		add_child(node)

	player_node = _actor_node(Color(0.95, 0.78, 0.32))
	ai_node = _actor_node(Color(0.45, 0.72, 0.90))
	book_node = MeshInstance3D.new()
	var book_mesh := BoxMesh.new()
	book_mesh.size = Vector3(0.32, 0.08, 0.22)
	book_node.mesh = book_mesh
	book_node.material_override = _material(Color(0.80, 0.68, 0.42))
	book_node.position = _map(Vector2(350, 335)) + Vector3(0.0, 0.62, 0.0)
	book_node.visible = false
	add_child(book_node)


func _actor_node(color: Color) -> MeshInstance3D:
	var mesh := CapsuleMesh.new()
	mesh.radius = 0.22
	mesh.height = 0.9
	var node := MeshInstance3D.new()
	node.mesh = mesh
	node.material_override = _material(color)
	add_child(node)
	return node


func _material(color: Color) -> StandardMaterial3D:
	var mat := StandardMaterial3D.new()
	mat.albedo_color = color
	mat.roughness = 0.82
	return mat


func _map(point2d: Vector2) -> Vector3:
	return Vector3((point2d.x - 640.0) / SCALE, 0.12, (point2d.y - 360.0) / SCALE)


func _update_actors() -> void:
	player_node.position = _map(player2d) + Vector3(0.0, 0.45, 0.0)
	ai_node.position = _map(ai2d) + Vector3(0.0, 0.45, 0.0)
	book_node.visible = book_on_table
	if ai_sitting:
		ai_node.position.y = 0.30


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
		player2d += direction.normalized() * 220.0 * delta
		player2d.x = clampf(player2d.x, 62, 1198)
		player2d.y = clampf(player2d.y, 145, 590)
		current_room = "客厅" if player2d.x < 440 else ("卧室" if player2d.x < 840 else "厨房")
		_update_actors()
		_save_state()


func _unhandled_input(event: InputEvent) -> void:
	if event is InputEventKey and event.pressed and not event.echo:
		if event.keycode == KEY_E:
			book_on_table = not book_on_table
			_update_actors()
			_save_state()
		elif event.keycode == KEY_ESCAPE:
			get_tree().quit()


func _save_state() -> void:
	var data := {
		"player": [player2d.x, player2d.y],
		"ai": [ai2d.x, ai2d.y],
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
		return
	var file := FileAccess.open(SAVE_PATH, FileAccess.READ)
	if not file:
		return
	var parsed = JSON.parse_string(file.get_as_text())
	file.close()
	if typeof(parsed) != TYPE_DICTIONARY:
		return
	if parsed.has("player") and parsed.player is Array and parsed.player.size() == 2:
		player2d = Vector2(float(parsed.player[0]), float(parsed.player[1]))
	if parsed.has("ai") and parsed.ai is Array and parsed.ai.size() == 2:
		ai2d = Vector2(float(parsed.ai[0]), float(parsed.ai[1]))
	ai_sitting = bool(parsed.get("ai_sitting", false))
	book_on_table = bool(parsed.get("book_on_table", false))
	lamp_on = bool(parsed.get("lamp_on", true))
	current_room = str(parsed.get("current_room", "客厅"))
	if parsed.has("events") and parsed.events is Array:
		events = parsed.events
