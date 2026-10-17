// Codex の hook として動く小さなコマンド。
// Codex が標準入力に渡す hook の入力を、そのまま iris（mcp-http.ts の /hook/...）へ送り、返ってきた答えを標準出力に出す。
// 使い方: node codex-hook.mjs <iris の hook の URL>
// iris に届かないときは何も出さずに終わる（Codex はそのまま続ける）。

const url = process.argv[2];
let input = '';
process.stdin.setEncoding('utf8');
for await (const c of process.stdin) input += c;
try {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: input || '{}' });
  const out = await res.text();
  if (res.ok && out && out !== '{}') process.stdout.write(out);
} catch {
  // 届かなければ、止めも断りもしない
}
