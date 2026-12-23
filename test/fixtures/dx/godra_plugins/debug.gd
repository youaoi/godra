extends RefCounted

var calls := 0
var tree: SceneTree

func godra_setup(t: SceneTree) -> void:
	tree = t

func godra_commands() -> Dictionary:
	return {"echo": echo, "add": func(a, b): return a + b}

func echo(v):
	calls += 1
	return v

func godra_state() -> Dictionary:
	return {"calls": calls, "ready": tree != null}
