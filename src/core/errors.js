// 終了コード（docs/design.md §4）
export const EXIT = {
  OK: 0,
  GAME: 1,
  USAGE: 2,
  NO_SESSION: 3,
  WRONG_MODE: 4,
  TIMEOUT: 5,
  DEAD: 6,
  CONFLICT: 7,
};

export class GodraError extends Error {
  constructor(code, message, { exit = EXIT.GAME, hint } = {}) {
    super(message);
    this.code = code;
    this.exit = exit;
    this.hint = hint;
  }
}
