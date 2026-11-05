# iris

**あなたのことを覚えている、1人の秘書。**

名前は、ギリシャ神話で女神ヘラのそばに仕え、言葉を届けて返事を持ち帰った虹の女神イリスから。

秘書（メインセッション）はあなたと話し、仕事を作業役（セッション）に振り、結果をまとめて返す。あなたにも決めてほしいことを回す。優秀に振る舞えるのは、あなたとのやり取りを覚えているから。

記憶＝そのとき秘書に見えているもの。別の記憶の仕組み（データベース・埋め込み・整理）は持たない。メインセッションを1つだけ持ち、同じセッションをずっと再開し続ける。古いやり取りの要約は Claude Code の自動圧縮に任せる。要約のときに残してほしいことがあれば、データの側の `~/.iris/prompts/main-compact.md` に書いておくと、その中身を要約の指示として渡す（無ければ標準の挙動のまま。ソースには人ごとの指示を置かない）。

## 役割

- **メインセッション**（記憶役）：ふだん人とやり取りするのはこれ。できることは主に2つ。
  1. 新しいセッションを作って指示を渡す（必要ならあとから追加で送る）
  2. 専用フォルダ（`~/.iris/main/`）の中のファイルを読み書きする。何に使うかは決めず、「自由に使ってよい」とだけ伝えている
  - そのほかに Web の検索と取得、タスク画面（ToDo と結果）を見る・片づけることができる
  - 渡す標準の道具は WebSearch・WebFetch・Read・Write・Edit・Grep・Glob だけ（シェルは渡さない）。ファイルの道具は、PreToolUse hook で専用フォルダの外を指したら断る（たどった先の実体で確かめる。切れたリンクや `~` で始まるものも断る）
  - この制限は、うっかり外を触らないためのもので、安全の境界ではない。メインは Web で読んだ内容を受けて、制限の無いセッションを作れる
  - 利用者の Claude Code の設定（CLAUDE.md・プラグイン・hook）は何も読ませない
  - メインはいつも Claude で動く（モデルは Claude の中で選べる）
- **作ったセッション**：実際の作業をする。制限はかけない（標準の道具も利用者の設定も使える）。頭（プラグイン）を選べる。
  - 1ターンの終わりに必ず「結果」を1件だけ出す。種類は 完了／質問／途中 のどれかで、中身は1つの欄
  - 結果はタスク画面に載り、メインにもメッセージとして届く
  - 登録した**機器**（Ubuntu サーバーや Windows PC）の上で動かせる。メインが `start_session` で機器を指すと、そのセッションは SSH 越しにその機器の上で動き、その機器を操作する

### 機器の上で動かすしくみ（[server/devices.ts](server/devices.ts)）

```
[iris] ─ start_session(device="winpc") ─▶ ssh winpc ─▶ Claude Code（Windows の上：PowerShell・ファイル・アプリ）
   ▲                                                         │
   └──── 結果（submit_result）・Stop hook・ToDo は標準入出力のやり取りで戻る ───┘
```

- Agent SDK の `spawnClaudeCodeProcess` で、Claude Code を「ssh で機器の上に起こす」に差し替えている。システムプロンプト・iris の道具・hook は標準入出力のやり取りで渡るので、SSH の上でもそのまま届く
- 毎ターン、起こすための小さなスクリプト（Linux は sh、Windows は cmd）を機器に置いて実行する。Windows で PowerShell を通さないのは、標準出力を書き換えて流れを壊すため
- 機器の上で動かせるのは、今は Claude の頭だけ
- 機器に要るもの：SSH サーバー・iris の公開鍵・Claude Code（iris と同じ版）・トークン。後ろの2つは、つながれば「機器」の画面のボタンで iris から入れられる
- **トークン**はプラグインの画面で、トークンのアカウント（`claude setup-token` で作ったもの）として預かり、「ログインを配る」で機器の本人だけが読める所（`~/.config/iris/token`）に置く。トークンは毎回のスクリプトやコマンドラインには載せない（そのほかの環境変数はスクリプトに書かれる。Linux はスクリプトが読み込まれたらすぐ消え、Windows は次に置くときに6時間より古いものを消す）
- 機器の上のセッションからは、iris の記録や画面から預かったファイルは見えない（別の機械なので）
- 画面を見てクリックする操作（GUI）はまだできない。SSH の中には画面が無いので、コマンド・ファイル・スクリプトでの操作になる

### 頭（プラグイン、[plugins/](plugins/)）

実際に考えて動く部分。本体は [shared/plugin.ts](shared/plugin.ts) の約束だけを通して使う。

| プラグイン | 動かすもの | モデル | ログイン |
|---|---|---|---|
| Claude | Claude Agent SDK（Claude Code） | Claude のモデル。メインはいつもこれ。Ollama のモデルも、Claude Code を Ollama に向けて動かす | 画面から（`claude auth login`）か、`claude setup-token` で作ったトークンを貼る。アカウントを複数持てる |
| Codex | Codex SDK（`codex exec`） | ChatGPT のアカウントで使えるモデル | 画面から（`codex login --device-auth`）。アカウントを複数持てる |
| GitHub Copilot | GitHub Copilot SDK（Copilot CLI） | Copilot の契約で使えるモデル | GitHub のトークン（Copilot Requests の権限）を貼る |
| Gemini CLI | Gemini CLI（`gemini -p … --output-format stream-json`） | Gemini のモデル | Gemini の API キーを貼る |
| Ollama | 自分では動かさない（Ollama の場所とログインを受け持つ） | ログインしてあれば、Claude のモデル一覧に Ollama のモデルが出る | 画面から（ollama.com のアカウント）。利用枠を出すなら API キーを貼る |

- 設定画面でモデルを足すとき、モデルの名前はプラグインが出す一覧から選べる（Claude は Claude Code に、Codex は `codex debug models` に、Copilot は Copilot CLI に、Gemini は Gemini の API に聞く）
- 結果を出し忘れたときは、Claude・Codex・Copilot は Stop hook で止め、Gemini はターンのあとで iris がもう一度頼む

### 結果が必ず1件になるしくみ

1. 作ったセッションには `submit_result` という道具を渡す。1ターンに何回呼んでも、残るのは最後の1件
2. ターンを終えようとしたとき（Stop hook）、このターンに `submit_result` が呼ばれたかをサーバーが確かめる。呼ばれていなければ一度だけ止めて呼ばせる（中身で判定はしない）
3. それでも呼ばれなかったときや、エラー・中断で終わったときは、仕組みが最後の返答から「途中」の結果を作る（タスク画面ではそう分かるように出る）

### 作業中に届いたメッセージ（[server/waiting.ts](server/waiting.ts)）

作ったセッションが作業中に届いたメッセージは待たせ、そのターンが終わってから次のターンとしてまとめて渡す。

- 先に届く今のターンの結果には、待たせたメッセージがまだ反映されていない。メインへ送る結果にはその旨を添え（タスク画面の結果には載せない）、`send_to_session` も「次の結果を待って」と返す。メインが確認を重ねて送らないように
- 待たせたメッセージを渡すときは、前のターンの作業中に送られたことを前置きする（済んでいる内容なら、作業し直さず短く返せばよい、と）
- ターンがエラーで止まったら（人が止めたときは、待たせたものごと捨てる）、待たせたメッセージは流さずに**保留**する。すぐ流すと同じエラーでまた止まるため。再開のしかたは止まったわけで決める
  - 名前解決・接続のエラー（`EAI_AGAIN`・`ENOTFOUND`・`Can't reach the API server` など）：少し間を置いて、名前が引けるようになったら自動で始める（最長 10 分待つ。過ぎたら保留のまま）
  - 利用枠の上限（`You've hit your session limit · resets 10:30pm (Asia/Tokyo)` など）：リセットの時刻が読めたら、その 2 分あとに自動で始める。読めなければ保留のまま
  - それ以外：保留のまま
  - どの場合も、保留中にそのセッションへメッセージが届いたら（メイン・タスク画面の返信・ToDo のコメント）、保留分と合わせて1ターンにまとめてすぐ始める。止めれば保留も消える
- 保留（わけ・再開の予定）はセッションに保存し、iris が起き直したら予定を張り直す（期限が過ぎていればすぐ始める）。画面ではセッションに「保留」と出る
- メインのセッションは今までどおり、待たせたものをすぐ渡す

## 画面

- **メイン**：メインセッションとのやり取り。モデル（Claude のモデル）もここで切り替える（次のターンから）。
- **タスク**：作ったセッションごとに、最新の結果を1件ずつ並べる。質問を上に。返事を書くとそのセッションに届く。「確認した」で下へ片づく。あなたのToDo（`add_user_todo`）もここ。
- **セッション**：メインが作ったセッションの一覧と中身（思考・ツール・差分・サブエージェント）。下の欄から送れる。
- **通話**（右上の電話）：声でセッションとやり取りする。OpenAI の Realtime API を使うと声から声へ直接話せ、雑談はその場で返り、調べものや作業は「iris に聞く」道具を通して Claude の通話専用セッションに渡る（API キーが無いときは、Chrome の音声認識か Whisper ＋ 読み上げで動く）。
- **設定**（右上の歯車）：
  - **プラグイン**：頭（Claude・Codex・GitHub Copilot・Gemini CLI・Ollama）を入れる・外す・ログインする（アカウントの切り替え、トークンやキーを貼る）。プラグインごとの設定（Ollama の場所など）と、使うモデルを足すのもここ（名前はプラグインが出す一覧から選べる）。
  - **作業セッションの既定**：メインがセッションを作るときの頭・モデル・考える量。
  - **音声通話**：OpenAI の API キー（`~/.iris/secrets.json` にだけ保存。画面には戻さない）、Realtime のモデルと声。キーを入れると通話画面で Realtime を選べる。
  - **機器**：iris 自身（最初からあって既定。docker ならその入れ物）と、登録した機器。登録・確かめる・Claude Code を入れる・トークンを配る。iris の公開鍵と、Ubuntu／Windows のつなぎ方もここに出る。
  - **再起動**：確かめてから、動いているセッションが区切りに来たところで iris を起こし直す。
- **考える量**：選べるモデル（Claude・Codex）では、セッションごとに考える量（エフォート）を選べる。
- **利用枠**：頭ごとに、契約の使った割合（5時間・週）が分かると、ヘッダーに出る（Claude・Codex・Ollama）。

画面から添えたファイルは `~/.iris/uploads/<日付>/` に置かれ、その絶対パスがそのままセッションへのメッセージに添えられる。1つ32MBまで。

## しくみ

```
画面 ─話す─▶ サーバー ─▶ メイン（Claude Code）─▶ Anthropic
                │              │  道具：専用フォルダ・セッションを作る/送る
                │              ▼
                │        作ったセッション（Claude・Codex・Copilot・Gemini）─ 1ターンに1件の結果 ─▶ タスク画面・メイン
                └─ 返事・送る ─┘
```

- セッションは頭（プラグイン）で動かす。1ターンごとに呼び、頭の側の会話の ID で続きを再開する。
- システムプロンプトは Claude Code の標準に、この仕組みの約束を数行だけ足す（[server/prompts.ts](server/prompts.ts)）。ソースには人格や振る舞い、何を覚えるかの指示は含めない（人ごとに決めたいメインの要約の指示は `~/.iris/prompts/main-compact.md`）。
- 道具は [server/tools.ts](server/tools.ts)。メイン：`delete_file`・`start_session`（機器を指せる。既定は iris 自身）・`send_to_session`・`list_todos`・`finish_todo`・`update_todo`・`delete_todo`・`list_results`（読む・書く・探すは標準の道具）。作ったセッション：`submit_result`・`add_user_todo`。iris 自身の再起動は道具ではなく、設定画面の「再起動」ボタンで人が行う。
- 全セッションの記録は `~/.iris/sessions/<ID>/` に残る（`transcript.md` が読みやすい形）。Claude Code 自身の自動メモリ（Markdown のメモ）は使わない。

## 入れ方（docker）

iris と Ollama を docker で動かす。リポジトリは入れ物に焼き込まず差し込むので、設定画面の「再起動」ボタンを押して入れ物が起き直ると、ソースの変更が反映される。

```bash
git clone https://github.com/itukikikuti/iris.git ~/iris
cd ~/iris
mkdir -p ~/.iris                            # 先に作る（無いと docker が root の持ち物で作ってしまう）
docker compose up -d --build
docker compose exec ollama ollama signin    # Ollama のクラウドモデルを使うなら、初回だけ
docker compose exec -it iris gh auth login   # iris 自身が GitHub へ push できるように、初回だけ
```

`http://<マシンのIP>:3170` を開き、設定の「プラグイン」で Claude にログインする。機器は設定の「機器」で登録する（このマシン自身は、ホストを `host.docker.internal` にすれば登録できる）。

- データ（設定・記録・メインの専用フォルダ・SSH 鍵・Claude Code の記録）はホストの `~/.iris` に置く。入れ物を作り直しても残る
- ログ：`docker compose logs -f iris`
- 入れ物の中は uid 1000 で動く（Claude Code は root では許可なしに動かせない）。ホストの `~/iris` と `~/.iris` も uid 1000 の持ち物にしておく
- 同じネットワークの誰でも開けるので、そのまま家の外には出さない。外から使うなら Cloudflare Access などの認証の裏に置き、合言葉（`~/.iris/config.json` の `authToken`）もかける。ホストの 3170 番は LAN から直接届くので、認証の裏に置いても、LAN の中からはそこを通らずに開ける
- 設定画面の「再起動」で反映されるのはソースの変更だけ。`Dockerfile` と `docker-compose.yml` の変更は、`docker compose up -d --build` で入れ物を作り直すと反映される

## 入れ方（Ubuntu・docker を使わない・sudo 不要）

```bash
git clone https://github.com/itukikikuti/iris.git ~/iris
cd ~/iris
./deploy/install.sh        # Node.js 24・Claude Code・Ollama を入れ、systemd で常駐させる
ollama signin              # Ollama のクラウドモデルを使うなら、初回だけ
```

`http://<マシンのIP>:3170` を開く（外から開くには `config.json` の `host` を `0.0.0.0` に）。モデルなどは画面の設定から変えられる。

- ログ：`journalctl --user -u iris -f`
- ログアウト中も動かす：`sudo loginctl enable-linger "$USER"`（一度だけ）
- Claude（Anthropic）のモデルを使うなら、画面の設定の「プラグイン」で Claude にログインする（アカウントごとのフォルダに入る）
- セッションは許可を求めずに動く。**root では動かさない**。
- 同じネットワークの誰でも開けるので、家の外には出さない。合言葉をかけるなら `config.json` の `authToken`。

## 入れ方（Windows・管理者不要）

[リリース](https://github.com/itukikikuti/iris/releases/latest) から取ってくる。PowerShell は要らない。

- **インストーラ**: `iris-<版>-win-x64-setup.exe` をダブルクリック
- **持ち運びたいとき**: `iris-<版>-win-x64.zip` を書き込める場所に解凍して、`iris.exe` を叩く（インストール不要）

どちらも**初回の起動で、本体の依存（1GBほど）を自分で取ってくる**。窓に「初回の準備をしています…」と出て、5〜10分かかる。2回目からはすぐ開く。

- 画面は `iris.exe` の窓に出る。トレイに常駐し、閉じても裏で動き続ける（終了はトレイの「終了」から）
- **Linux の systemd がやっていたことは、この窓がやる**：落ちたら起こし直す、設定画面の「再起動」ボタンの受け皿になる、すぐ落ちる失敗が続いたら間隔を空ける
- Node.js はアプリに同梱のものを使う（本体は Node 24 で動く）。Claude Code も本体の依存として、win32 版の `claude.exe` ごと入る
- Git for Windows と Ollama は入っていないと働かない所がある（Git が無いと Bash 道具、Ollama が無いと Ollama のモデル）。手で入れるなら公式のインストーラ、winget なら `winget install Git.Git Ollama.Ollama`
- ログ：`%APPDATA%\iris\iris.log`、データと設定：`%USERPROFILE%\.iris`（`config.json` もここ。だから新しい版に入れ替えても、モデルの設定は残る）
- 窓は [desktop/](desktop/)。組むのは `desktop/` で `npm run build`（中身は [desktop/tools/build.mjs](desktop/tools/build.mjs) が決める）。**インストーラ（setup.exe）は本物の Windows でしか組めない**ので、配る物は GitHub Actions の `windows` ワークフローが組む。手元が Windows でなければ zip だけを組む（wine が無いと、中身の入っていない setup.exe が黙って出来るため）

### まとめて入れたいとき（PowerShell）

`deploy/install.ps1` は、リリースの zip を `%LOCALAPPDATA%\iris` に置き、Git for Windows と Ollama を winget で入れ、依存も先に入れて、スタートメニューに登録する道具。窓が自分でやれるようになったので、もう必須ではない。

```powershell
git clone https://github.com/itukikikuti/iris.git $env:USERPROFILE\iris
cd $env:USERPROFILE\iris
.\deploy\install.ps1
```

### 自分を改良させるには

セッションは `~/iris` のソースを書き換えられる。反映は人が設定画面の「再起動」ボタンで行う。型チェック・画面のビルド・読み込みの確認が通ったときだけ、動いているセッションが区切りに来たところで再起動する（画面は脇に組んでから入れ替えるので、確かめている間も今の画面のまま）。Linux（systemd）で人が手で反映するときは `npm run restart`。

### 外から作業を頼む（API）

`POST /api/sessions` に `{ "title": "…", "message": "…" }`（任意で `modelId`・`effort`）を送ると、作業セッションを1つ作って頼む（既定は設定の「作業セッションの既定」）。合言葉をかけているときは `x-iris-token` ヘッダーで渡す。ブラウザが別のサイトから送る書き換えの要求（`Sec-Fetch-Site` が cross-site・same-site のもの）は断る。

## 設定（config.json）

置き場所は `~/.iris/config.json`（データと同じ所。版のフォルダの外なので、入れ替えても残る）。環境変数 `IRIS_CONFIG` で別の場所を指せる。以前の版の `config.json`（本体のフォルダ）があれば、起動時に新しい場所へ移す。

画面から変えられないもの：

| 項目 | 意味 |
| --- | --- |
| `host` / `port` | 画面を開く場所（既定 `127.0.0.1:3170`） |
| `dataDir` | データの置き場所（既定 `~/.iris`） |
| `defaultCwd` | 作ったセッションの既定の作業フォルダ |
| `timezone` | 画面から預かったファイルを置く日付のフォルダ（`uploads/<日付>/`）の地域 |
| `authToken` | 画面と API の合言葉（空なら無し） |

環境変数：`IRIS_HOST`（待ち受ける場所。`host` より強い。docker では `0.0.0.0`）、`IRIS_CONFIG`（config.json の場所）。

## 開発

```bash
npm install
npm run dev       # サーバー（server/ を変更すると再起動）
npm run dev:web   # 画面（http://localhost:5173、API はサーバーへ中継）
npm run check     # 型チェック・画面のビルド・読み込みの確認
```

サーバーは TypeScript をビルドせずに Node でそのまま動かしている（配る物と docker は Node 24）。

## ライセンス

MIT（[LICENSE](LICENSE)）。

配布物（Windows の .exe など）には third-party のコードが混ざっている。その著作権表示とライセンス文は [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt) にまとめてある（`desktop/tools/make-notices.mjs` がビルドのたびに作る）。Electron・Chromium・Node.js・npm のライセンス文は、それぞれの配布物の中にそのまま入っている。

本体の依存（hono、Claude Code など）は配布物には入っていない。初回の起動で npm から取ってくるので、ライセンス文もそのときについてくる。

## 以前の名前（allama）

v0.4 までは allama という名前だった。

- データの置き場所は `~/.allama` だった。起動したとき（窓・導入スクリプトも）、`~/.iris` が無ければ丸ごと `~/.iris` へ移す。`config.json` の `dataDir` が `~/.allama` のままなら `~/.iris` に直す。メインの作業フォルダが移っても、Claude Code は同じ ID の会話を探して続きから再開する。
- Linux では `deploy/install.sh` をもう一度実行すると、`allama.service` を止めて外し、`iris.service` に入れ替える。
- Windows の窓は別のアプリ（`%LOCALAPPDATA%\iris`）として入る。古い `%LOCALAPPDATA%\allama` とスタートメニューの allama は、要らなければ手で消してよい。

記憶の仕組みがあった頃（v0.4 まで）のデータは、この版では使わない。起動したとき `~/.iris/state/` のセッション・タスク・目覚まし（古い形のもの）は `legacy-*.json` に退ける（セッションごとの記録 `sessions/<ID>/` はそのまま残る）。`memory.sqlite` と `backups/` も、もう読まない。

さらに前の allama（あなたとAIの仕事を1つのタスクリストに集める Windows 向けの仕事管理 CLI、v0.2.1）の履歴も、このリポジトリに残っている。その最後の状態はコミット `3a22da1` で見られる。
