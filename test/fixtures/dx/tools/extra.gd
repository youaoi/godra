extends Node

func godra_commands() -> Dictionary:
	return {"where": func(): return str(get_path())}
