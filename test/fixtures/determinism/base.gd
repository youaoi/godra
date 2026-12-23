class_name DetBase
extends Node2D
var base_day := Time.get_date_string_from_system()


func today() -> String:
	return Time.get_date_string_from_system()
