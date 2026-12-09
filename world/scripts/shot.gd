class_name Shot

## 开发辅助：给带 --shot=<路径> 的启动截一张真实画面，然后退出。
## 用法：Godot --path world -- --shot=<output-image>

static func shot_path() -> String:
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--shot="):
			return arg.substr(7)
	return ""


static func maybe_capture(node: Node) -> void:
	var path := shot_path()
	if path.is_empty():
		return
	# 等两帧让布局和贴图都稳定，再抓渲染结果。
	await node.get_tree().process_frame
	await node.get_tree().process_frame
	await RenderingServer.frame_post_draw
	var image := node.get_viewport().get_texture().get_image()
	var error := image.save_png(path)
	if error == OK:
		print("SHOT ", path)
	else:
		push_error("截图失败：" + str(error))
	node.get_tree().quit()
