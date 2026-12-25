// scripts/test.mjs 用の reporter。落ちたテストのあるファイルの一覧（絶対パス）を、JSON の配列で出力する（出力先は --test-reporter-destination）。
// スナップショットやサブテストの失敗は、どれもファイル単位にまとめる。
export default async function* failedFiles(source) {
  const failed = new Set();
  for await (const e of source) {
    if (e.type === 'test:fail' && e.data?.file) failed.add(e.data.file);
  }
  yield `${JSON.stringify([...failed])}\n`;
}
