extends RefCounted
# ホットリロードのとき、start --rng-seed / --clock の差し替え先（time.gd）への中継。
# 起動が済むと res://.godra_bridge/ は外れているので、読み直すスクリプトから preload できない。
# このファイルは実際のパスで preload させて、実行のときに、読み込み済みの time.gd（状態を持つ本体）を呼ぶ。
# 型は time.gd と同じ（`var t := Time.get_…()` の型推論を壊さないため）。

const T := "res://.godra_bridge/ext/time.gd"

static func new_rng() -> RandomNumberGenerator: return load(T).new_rng()
static func randomize_global() -> void: load(T).randomize_global()
static func rerandomize(o): return load(T).rerandomize(o)
static func get_unix_time_from_system() -> float: return load(T).get_unix_time_from_system()
static func get_datetime_dict_from_system(utc: bool = false) -> Dictionary: return load(T).get_datetime_dict_from_system(utc)
static func get_date_dict_from_system(utc: bool = false) -> Dictionary: return load(T).get_date_dict_from_system(utc)
static func get_time_dict_from_system(utc: bool = false) -> Dictionary: return load(T).get_time_dict_from_system(utc)
static func get_datetime_string_from_system(utc: bool = false, use_space: bool = false) -> String: return load(T).get_datetime_string_from_system(utc, use_space)
static func get_date_string_from_system(utc: bool = false) -> String: return load(T).get_date_string_from_system(utc)
static func get_time_string_from_system(utc: bool = false) -> String: return load(T).get_time_string_from_system(utc)
static func get_time_zone_from_system() -> Dictionary: return load(T).get_time_zone_from_system()
