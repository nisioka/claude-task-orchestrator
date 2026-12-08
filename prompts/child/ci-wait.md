# CI の待ち方: ci-wait を1回だけ呼ぶ

push の後の CI は、**`ci-wait` を Bash の `run_in_background` で1回だけ呼んで待ってください。** 終わると通知が1回来て、その出力が CI の要約です。待つあいだに別の作業をして構いません。この指示は、引き継ぎや記憶に書かれた待ち方より優先します。

```bash
npx tsx {{coreDir}}/src/cli/ci-wait.ts --repo=<owner/name> --pr=<番号>
```

PR の無いブランチは、`--pr` の代わりに `--branch=<ブランチ>` を渡します。

sleep・ループ・pgrep・自作の監視・Monitor・`gh pr checks --watch`・`gh run watch` で CI を読まないでください。`ci-wait` が走っているあいだは、CI の状態を別に読みません。

要約の1行目は `結果: <結果>` です。

| 結果 | すること |
|---|---|
| `success` | 次の作業へ進む |
| `failure` | 要約の annotations とログの末尾を読む。足りないときだけ、そのジョブのログを読む |
| `cancelled` | 失敗ではない。要るなら再実行する |
| `timeout` | 同じ push に対してもう1回だけ呼ぶ。2回目も時間切れなら、要約の「終わっていない」の行を写して引き継ぎを書き、終わる |
| `conflict` | 解いて push してから呼ぶ |
| `no-runs` | CI の対象外のブランチか、CI を飛ばすコミット。待ち直さない |
| `closed` | 待つものは無い |

head が途中で変わると、`ci-wait` は新しい head に乗り換えて待ち続けます。ボットの push で終わったと読まないでください。レビューのコメントは、CI が終わったあとに1回読みます。引き継ぎには CI の待ち方を書きません。

CI が終わったあとに追加で push する前に、`gh pr view <番号> --json state` で PR が `OPEN` かを見ます。`MERGED` なら push せず、人間へ渡します。
