# desktop（Windows の窓）

iris を Windows の .exe として使うための殻。中身は本体（リポジトリの `server/`）そのままで、この窓が Linux の systemd の代わりをする。

```
iris.exe                      … Electron の窓。トレイに常駐する
  resources/app                 … 本体（server/ shared/ web/ package.json）。node_modules は初回の起動で窓が自分で入れる
  resources/node/node.exe       … 本体を動かす Node 24（win-x64）。npm も入っているので、初回の npm ci もこれで回す
    └ 本体が SDK で起こす claude.exe（win32-x64、依存として入る）
```

## 何を引き受けるか

| Linux（systemd） | Windows（この窓） |
| --- | --- |
| `Restart=always` | 本体が終わったら起こし直す（`server-process.js`） |
| `StartLimitBurst` | すぐ落ちる失敗が続いたら、1秒→2秒→4秒…最大30秒あける |
| 再起動（設定画面の「再起動」ボタン）の `process.exit(0)` | 終わったのを見て起こし直し、応答し始めたら窓に画面を出し直す。だから本体側の変更は要らない |
| `journalctl --user -u iris` | `%APPDATA%\iris\iris.log` |

- 窓を閉じても裏で動き続ける（終了はトレイの「終了」から）。トレイから `Windows にサインインしたら開く` を切り替えられる
- 本体は asar の外（`resources/app`）に置く。秘書が自分の体を書き換えて、設定画面の「再起動」ボタンで反映できるようにするため
- **設定（`config.json`）はデータと同じ `%USERPROFILE%\.iris` に置く**。版のフォルダの中に置くと、新しい版の zip を別のフォルダに解いたときに設定（モデルなど）が既定に戻ってしまうため。前の版のフォルダに `resources\app\config.json` があれば、窓が起動時にそこへ移す（本体側 `server/config.ts` も同じ移行をする）

## 初回の準備（`install-deps.js`）

本体は `resources/app` のソースをそのまま動かすので、動かす前に本体の依存（Claude Code など、1GBほど）が要る。それを窓が自分でやる。

- `resources/app/node_modules` に要る物（hono・claude-agent-sdk・zod）が無ければ、同梱の node と npm で `npm ci` を回す
- その間は窓に「初回の準備をしています…」と、npm の出力の最後の1行を出す（失敗したら、npm のエラーの最後の6行を添えてダイアログを出す）
- 入れる場所は `resources/app` なので、**書き込める場所に置かれている必要がある**（`%LOCALAPPDATA%\iris` や、書けるフォルダに解凍した zip なら問題ない）
- Electron を読み込まないので、Linux の手元でも単体で試せる（実際に試した: 入る道と、失敗したときの道の両方）

## 組む

Windows の .exe は Linux では作れない（wine が要る）。GitHub Actions の `windows` ワークフローが `windows-latest` で組む。手元（Windows）で組むなら:

```powershell
cd desktop
npm ci
npm run build      # = アイコン生成 → 同梱する Node 取得 → electron-builder --win
```

出来るもの: `../dist-desktop/iris-<版>-win-x64-setup.exe` と `...-win-x64.zip`。

## まだ確かめていないこと

- Windows 実機での窓・トレイの動き
- Git for Windows（Bash 道具）との噛み合わせ。無いと Claude Code は PowerShell 道具に落ちる
- Ollama（Windows 版）との噛み合わせ
- 初回の npm ci を Windows 実機で回したこと（Linux では入る道・失敗の道とも確かめた）

Linux で確かめたこと: 見張りの道（起こす・起こし直す・落ちても起こし直す・止めたら起きてこない）と、組んだ `resources/app` の木がそのまま本体として起動して画面（`/`）と `/api/state` を返すこと。
