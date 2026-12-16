# プラグイン構成（OpenCode V2）

[中文](plugin-architecture.md) | [English](plugin-architecture.en.md) | [日本語](plugin-architecture.ja.md)

`opencode-statusline` は OpenCode V2 の TUI-only プラグインです。

## 目的

- prompt footer に設定可能な statusline を表示する。
- サードパーティ provider の quota/balance を表示する。
- モデルのコンテキストを汚染しない。
- V2 のホストデータを再利用し、session/model/token/cost を再実装しない。

## パッケージ構成

```text
src/
  tui.tsx                  V2 plugin entry
  lib/
    statusline.ts          snapshot + pure field rendering
    statusline-view.tsx    prompt.footer.status component
    statusline-config.ts   field definitions, defaults, argument parsing
    statusline-editor.ts   /statusline selector and save queue
    statusline-events.ts   event refresh, badge, family sync controller
    statusline-view-logic.ts  pure subtree and family sync helpers
    subagent-badge.ts      subagent completion tracker
    legacy-config.ts       one-time import of V1 statusline-plugin.json
    quota.ts               built-in Go usage + provider collector bridge
    quota-dialog.tsx       /quota dialog
    providers.ts           provider barrel
    providers/             adapter registry + provider collectors
    credentials.ts         V2 credential store + env fallback
    usage-format.ts        quota report formatting
    format.ts              shared formatting
scripts/
  prepare-tui-dist.mjs     Babel/Solid precompile for dist/**/*.jsx
```

`package.json` は `./tui` のみを export します。TUI-only パッケージなので、`cli.json` の `plugins` に設定します。`opencode.json` や旧 `tui.json` は使いません。

## エントリ

```ts
export default Plugin.define({
  id: "opencode-statusline",
  setup(context) {
    context.storage.store("settings", ...)
    context.ui.slot({ append: "prompt.footer.status", render })
    context.keymap.layer(() => ({ commands: [...] }))
  }
})
```

plugin id は組み込みの `opencode.` namespace を避けます。

## Slot レイアウト

公開されている prompt footer path:

```text
prompt.footer
prompt.footer.status
prompt.footer.file
```

ホストの構造:

```text
[location ........][plugin statusline][file][built-in context/cost/commands]
```

プラグインは `append: "prompt.footer.status"` を使い、location の後、組み込み `PromptFooter` の前に表示します。

- 組み込み `opencode.prompt.footer` は `prompt.footer` に append され、内部順序は固定です。
- プラグインは組み込みブロックとの前後関係だけを制御できます。内部へのフィールド挿入はできません。
- 完全な順序変更には `replace: "prompt.footer"` が必要で、spinner/location/file/goal/context/cost をすべて引き継ぐため非推奨です。
- プラグインは `<text truncate flexShrink={1} minWidth={0}>` を 1 つ返し、prompt model row の幅計算はしません。

## データソース

| データ | V2 API |
| --- | --- |
| 選択モデル | `context.ui.model.current()` |
| session model | `context.data.session.get(id)?.model` |
| session family | `context.data.session.family(id)` |
| session cost/tokens | `SessionInfo.cost` / `SessionInfo.tokens` |
| context tokens | `context.data.session.message.list(id)` + 最後の usage 付き assistant |
| subagent transcript | host message store と `context.client.message.list()` の直接読み込みをマージ（OpenCode 2.5 native TUI の未フォロー subagent も対象、直近最大 1000 件） |
| context limit | `context.data.location.model.list(location)` |
| branch | `context.data.location.vcs.info(location)?.branch.current` |
| git diff stats | `context.client.vcs.status({ location })` |
| provider 情報 | `context.data.location.provider.list(location)` |
| credential | `context.client.credential.list()` |
| OpenCode Go usage | `context.client.experimental.usage.limits()` |
| 設定 | `context.storage.store()` |

V2 データは reactive なので、以下は不要です。

- `model.json` polling
- `session_prompt` wrapping
- 手動の child session 全量走査（未フォロー subagent transcript のオンデマンド直接読み込みのみ）
- `git diff` subprocess
- event 後の遅延再構築
- 手動 dialog lifecycle / esc binding

## 更新モデル

- session/message/model/provider は Solid store で更新されます。
- git diff と quota は以下で更新します。
  - `session.execution.succeeded`
  - `session.execution.failed`
  - `session.execution.interrupted`
  - quota または git diff フィールド有効時の 60 秒 interval
- 非同期結果は key と version でガードし、provider/location 切替時に前のデータを表示しません。
- サードパーティ provider collector は 30 秒 fresh cache、10 分 stale fallback を使い、stale 結果は `Cache: stale` と表示します。OpenCode Go の組み込み usage は 30 秒 fresh cache、5 分 stale fallback を使います。

## フィールド

定義は `statusline-config.ts`、描画は `statusline.ts` です。

デフォルトは組み込み footer にない能力だけです。

```text
repo | branch | git_diff_stats | quota_5h | quota_weekly | provider_balance
```

context/cost/subagent/agent status は選択可能ですが、重複を避けるためデフォルトでは無効です。

`generation_metrics` の `gen` はメインエージェントの直近の生成速度です。エージェントごとに今回のリクエストの直近 3 件の有効なステップを使い、出力と推論のトークン数の合計を生成時間で割ります。OpenCode 2.5 以降の `firstToken` がある場合は最初のトークンまでの待ち時間を除外し、古い記録では `created` を使います。

`family_generation` はデフォルトで無効です。`all gen` は `gen` に各サブエージェントの直近の速度を加算してから丸めます。逐次実行でも並列実行でも、完了済みを含め各エージェントを 1 回ずつ数えます。完了通知で親が再開しても集計を続け、次のユーザー入力でリセットします。

`all gen 160+ tok/s` は、他の子セッションを読み込んでいる間の判明分の合計です。`~` は推定値を含むことを示します。生成中のステップを 3 件のうちの 1 件とし、使用量が確定したら推定値を置き換えます。差分を受信できない環境では、本文の取得、断片の終了、またはステップの確定まで更新されない場合があります。

差分イベントは文字の重みだけを集計し、250 ms ごとにまとめて更新します。断片の終了時に差分を確定した内容で置き換えます。ASCII 文字 4 文字またはそれ以外の文字 1 文字を約 1 トークンとします。本文の開始から 1.5 秒間差分がなければ、ステップごとに最大 1 回、最新のメッセージだけを取得します。推定値は使用量や履歴に書き込みません。

エージェントごとに重複する生成区間をまとめます。時刻の単位はミリ秒です。今回開始または再開した子タスクは、親が待機状態になっても完了まで集計します。前回のリクエストに属すると分かる処理は除きます。

```text
activeMs = duration(union([firstToken ?? created, streamed]))
tokensPerSecond = 1000 * sum(output + reasoning) / activeMs
```

ステップのイベント、ホストのキャッシュ、ページ単位の履歴をメッセージ ID で統合します。子の累積使用量が一致する場合は再取得せず、ステップの欠落、状態の変化、完了通知があれば差分を取得します。開始位置が不明な間は速度を表示しません。

## コマンド

### `/statusline`

- 引数なし: フィールド選択 dialog。
- 引数あり: フィールドを置換（例 `/statusline branch repo quota_5h`）。
- `clear`: フィールドを空にする。
- `slash.arguments: true` を宣言し、コマンド文字列が通常の prompt として送信されないようにします。
- `context.storage.store("settings")` に保存します。

### `/quota`

- 現在の route/session/model/provider を解決します。
- OpenCode Console integration に紐づく Go provider は `client.experimental.usage.limits()` の `data.go` を使います。
- 独立した `opencode-go` integration は組み込み Console データを読まず、自分の key collector を使います。
- その他の provider は collector を使います。
- dialog は `scrollbox` で高さを制限します。
- 会話には書き込みません。

## Provider 層

`providers.ts` は barrel です。各 provider は `providers/` の adapter として実装し、`registry.ts` が静的な exact alias Map で選択します。integration の fail-closed、credential 解決、cache key、TTL/stale/inflight は registry が集中管理し、adapter は取得と解析だけを担当します。

すべての adapter は `UsageReport` に正規化します。

```ts
{
  ok, providerID, providerName, modelID, generatedAtMs,
  auth, plan, windows, balances, items, error
}
```

各 collector:

1. V2 credential store または env から credential を解決
2. provider endpoint を呼び出す
3. quota/balance を正規化
4. 例外ではなく error report を返す

Credential 順:

1. `context.client.credential.list()` の integrationID に一致する active credential
2. 環境変数

`auth.json` は読みません。OpenAI OAuth は `openai`/`codex`/`chatgpt` integration のみを受け入れ、OpenCode Console token が ChatGPT endpoint に送られないようにします。

OpenCode Go が組み込み `usage.limits` を使えるのは `integrationID === "opencode"` の場合だけです。独立した `opencode-go` integration は `OPENCODE_API_KEY` または自分の integration key を使い、Console credential は読みません。

## ビルド

- `tsc` が `.js` / `.jsx` / `.d.ts` を出力。
- `scripts/prepare-tui-dist.mjs` が `dist/**/*.jsx` を Babel + `babel-preset-solid` で変換。
- `dist/tui.js` が V2 TUI entry。
- 依存:
  - `@opencode/plugin` / `@opencode/client` は peer + dev dependency
  - `@opentui/core` / `@opentui/solid` / `solid-js` は peer

## 制限

- `prompt.footer.status` はブロック単位で、組み込み context/cost とフィールドを交互に並べることはできません。
- 狭い terminal では末尾フィールドが truncate されます。`/statusline` で順序を変更してください。
- サードパーティ usage endpoint は非公開で変更される可能性があります。
- OpenCode Console/Zen の workspace limits は組み込み `/usage` が担当します。
