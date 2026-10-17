// Codex の hook として動く小さなコマンド（Codex プラグインのもの）。
// Codex が標準入力に渡す hook の入力を読み、iris の hook の入り口に「止めるか・断るか」を聞いて、Codex の形で答える。
// 使い方: node hook.mjs <Stop|PreToolUse> <iris の hook の URL>
// iris に届かないときは何も出さずに終わる（Codex はそのまま続ける）。

const [event, url] = process.argv.slice(2);
let raw = '';
process.stdin.setEncoding('utf8');
for await (const c of process.stdin) raw += c;

let input = {};
try {
  input = JSON.parse(raw || '{}');
} catch {
  // 読めなければ空のまま
}

try {
  // iris には、頭によらない形で聞く
  const body = event === 'Stop' ? { stopHookActive: !!input.stop_hook_active } : { tool: String(input.tool_name ?? ''), input: input.tool_input };
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const { reason } = res.ok ? await res.json() : {};
  if (reason) {
    const out =
      event === 'Stop'
        ? { decision: 'block', reason }
        : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
    process.stdout.write(JSON.stringify(out));
  }
} catch {
  // 届かなければ、止めも断りもしない
}
