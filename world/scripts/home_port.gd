extends Node

## Godot 侧的 CoNest 家庭核心客户端。
## 共栖内打开的小屋从子进程环境读取单次会话；独立启动仍读旧配置。
## 桥不可用时退回离线模式：世界仍然能玩，但状态只留在本地缓存。

const FRIEND_SESSION_ENV := "CONEST_FRIEND_WORLD_SESSION"
const CONFIG_PATH := "res://data/home-bridge.json"
const TIMEOUT := 6.0

var base_url := ""
var token := ""
var role_id := ""
var online := false
var last_error := ""
var role_name := ""
var role_aliases := PackedStringArray()
var role_persona_version := 0
var role_persona_summary := ""
var residents: Array = []
var resident_index := -1
var _friend_session := false


## 把当前住户拼进查询串，桥按角色路由到各自的家。
func _with_role(path: String) -> String:
	if role_id.is_empty():
		return path
	var sep := "&" if "?" in path else "?"
	return path + sep + "roleId=" + role_id.uri_encode()


## 读取住户名单；只有一个住户时也能正常工作。
func fetch_residents() -> Dictionary:
	return await _request("/v1/residents", HTTPClient.METHOD_GET, {})


## 切换到名单里的某个住户，返回新的身份记录。
func select_resident(index: int) -> Dictionary:
	if residents.is_empty():
		return {}
	var wrapped := posmod(index, residents.size())
	var entry = residents[wrapped]
	if typeof(entry) != TYPE_DICTIONARY:
		return {}
	resident_index = wrapped
	role_id = str(entry.get("id", role_id))
	return entry


func current_resident_name() -> String:
	return role_name if not role_name.is_empty() else "住户"


## 记住核心给出的身份快照。所有场景共用，不各存一份。
func remember_role(record: Dictionary) -> void:
	if record.is_empty():
		return
	role_name = str(record.get("name", ""))
	var aliases = record.get("aliases", [])
	role_aliases = PackedStringArray(aliases) if aliases is Array else PackedStringArray()
	role_persona_version = int(record.get("personaVersion", 0))
	role_persona_summary = str(record.get("personaSummary", ""))


func _ready() -> void:
	if OS.has_environment(FRIEND_SESSION_ENV):
		# A missing or invalid managed capability never opens the legacy file.
		_load_friend_session(OS.get_environment(FRIEND_SESSION_ENV))
		return
	if not FileAccess.file_exists(CONFIG_PATH):
		last_error = "没有找到 home-bridge.json，处于离线模式"
		return
	var parsed = JSON.parse_string(FileAccess.get_file_as_string(CONFIG_PATH))
	if typeof(parsed) != TYPE_DICTIONARY:
		last_error = "home-bridge.json 格式无效"
		return
	base_url = str(parsed.get("url", "")).strip_edges()
	token = str(parsed.get("token", "")).strip_edges()
	role_id = str(parsed.get("roleId", "")).strip_edges()
	if base_url.is_empty() or token.is_empty() or role_id.is_empty():
		last_error = "home-bridge.json 缺少 url、token 或 roleId"
		return
	online = true


func _load_friend_session(raw: String) -> void:
	last_error = "共栖小屋会话配置无效，处于离线模式"
	if raw.length() > 512:
		return
	var json := JSON.new()
	if json.parse(raw) != OK or not json.data is Dictionary:
		return
	var config: Dictionary = json.data
	if config.size() != 3:
		return
	var target = config.get("url")
	var bearer = config.get("token")
	var id = config.get("roleId")
	if not target is String or not bearer is String or not id is String:
		return
	var uri := RegEx.create_from_string("\\Ahttp://127\\.0\\.0\\.1:([1-9][0-9]{0,4})\\z").search(target)
	var token_pattern := RegEx.create_from_string("\\A[0-9a-f]{64}\\z")
	var role_pattern := RegEx.create_from_string("\\A[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\\z")
	if uri == null or int(uri.get_string(1)) > 65535 or token_pattern.search(bearer) == null or role_pattern.search(id) == null:
		return
	base_url = target
	token = bearer
	role_id = id
	_friend_session = true
	online = true
	last_error = ""


func configured() -> bool:
	return online


func _request(path: String, method: int, payload: Dictionary) -> Dictionary:
	if not online:
		return {}
	var http := HTTPRequest.new()
	http.timeout = TIMEOUT
	if _friend_session:
		http.max_redirects = 0
		http.body_size_limit = 2 * 1024 * 1024
	add_child(http)
	var headers := PackedStringArray([
		"Authorization: Bearer " + token,
		"Content-Type: application/json; charset=utf-8",
	])
	var body := "" if payload.is_empty() else JSON.stringify(payload)
	var err := http.request(base_url + path, headers, method, body)
	if err != OK:
		http.queue_free()
		last_error = "请求无法发出（" + str(err) + "）"
		return {}
	var response = await http.request_completed
	http.queue_free()
	if typeof(response) != TYPE_ARRAY or response.size() < 4:
		last_error = "桥返回异常"
		return {}
	var code := int(response[1])
	var raw := response[3] as PackedByteArray
	var text := raw.get_string_from_utf8()
	if code != 200:
		last_error = "桥返回 " + str(code) + "：" + text.substr(0, 120)
		return {}
	var parsed = JSON.parse_string(text)
	if typeof(parsed) != TYPE_DICTIONARY:
		last_error = "桥返回内容无法解析"
		return {}
	return parsed


## 读取家庭状态。返回 {ok, state} 或 {}。
func fetch_state() -> Dictionary:
	return await _request(_with_role("/v1/home"), HTTPClient.METHOD_GET, {})


## 读取角色身份。返回 {ok, role} 或 {}。
func fetch_role() -> Dictionary:
	return await _request(_with_role("/v1/role"), HTTPClient.METHOD_GET, {})


## 读取家庭事件。返回 {ok, events} 或 {}。
func fetch_events(after: int = 0, limit: int = 30) -> Dictionary:
	return await _request(_with_role("/v1/home/events?after=" + str(after) + "&limit=" + str(limit)), HTTPClient.METHOD_GET, {})


## 提交一个家庭动作，角色由当前住户决定。
func apply(payload: Dictionary) -> Dictionary:
	var body := payload.duplicate()
	if not role_id.is_empty():
		body["roleId"] = role_id
	return await _request("/v1/home/apply", HTTPClient.METHOD_POST, body)


## 动作成功后取出事件文字，失败时给一句可读的说明。
func result_text(result: Dictionary, fallback: String) -> String:
	if result.is_empty() or not result.get("ok", false):
		return fallback + ("（离线）" if not online else "（同步失败）")
	var event = result.get("event", {})
	if typeof(event) != TYPE_DICTIONARY:
		return fallback
	var text := str(event.get("text", fallback))
	if event.get("memoryRetracted", false):
		return text + "（这条已不再作为记忆）"
	if not str(event.get("memoryId", "")).is_empty():
		return text + "（已记进记忆）"
	if not str(event.get("memoryError", "")).is_empty():
		return text + "（记忆没写上）"
	return text
