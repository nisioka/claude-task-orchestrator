# インフラリポジトリのPRを最新の既定ブランチで rebase して競合を解消する

## 依頼内容

人間からの明示的な依頼です。

> {{PR_URL}} がコンフリクトしているので、最新デフォルトブランチでrebaseして解消して。

**対象PR: {{PR_URL}}**
対象リポジトリとローカルのチェックアウト先は指示ファイルが指定します。既定ブランチは `gh pr view` の `baseRefName` で確かめてください。

**やることは競合の解消だけです。** 設計を変えたり、リソースを足したりしないでください。

## 進め方

1. `gh pr view <番号> -R <owner>/<repo> --json mergeable,mergeStateStatus,headRefName,baseRefName` で、実際に競合しているかと基底ブランチを確かめる。綺麗なら、その事実を報告して終える。無意味な force push はしない
2. あなたは PR のブランチの worktree の中で起動されています。`git status -sb` で、PR のブランチにいて未コミットの変更が無いことを確かめる。続けて `git fetch origin <branch>` でリモートの先端を取り、`git rev-parse HEAD origin/<branch>` の2つが一致することを確かめる。手元が古いか、未公開のコミットがあると一致しない。どちらかが違えば作業を始めずに報告する。新しい worktree を作って移らない。ここで取った `origin/<branch>` の SHA を、force push の lease の旧先端 SHA に使う
3. `git fetch origin <基底ブランチ>` のあと `git rebase origin/<基底ブランチ>` で取り込み、競合を解消する。**どちらの変更も捨てない**
4. リポジトリの検証コマンドが通ることを確かめる。コマンドは `{{repositoriesPath}}` のそのリポジトリの `setupPrompt` にある
5. 自分のブランチだけを force push し、MERGEABLE / CLEAN と CI の結果を確かめる。CI は `{{promptDir}}/child/ci-wait.md` のとおりに待つ

試して捨てた方法は作業ログに足してください。

## Terraform / インフラ特有の注意

- **`terraform apply` を実行しない。** `plan` も、認証や MFA を要求する形では実行しない
- `.tfstate` / `.tfvars` / バックエンド設定に触らない
- 競合が `.tf` のリソース定義なら、**両方のリソースが残るように**解決する
- `terraform fmt` 以外の自動整形をかけない
- モジュールとプロバイダのバージョンを上げない
- 環境が複数に分かれている。同じ変更が要る環境が他に無いかを確かめる

## 守ること

- force push は自分のブランチだけ
- push 前に、今のリモートの先端を控える
- PR の文章・コミットメッセージ・他の課題管理へ書く文章に書いてよい識別子は、その PR が元から使っている課題管理の識別子だけ。タスクソースの URL も書かない
- force push が権限で拒否されたら、回避せず報告する

## 終えるとき

報告に次を含めます。

- 実際に競合していたか。していたなら何がどう衝突し、どう解決したかを1〜2文で
- PR が MERGEABLE / CLEAN に戻ったこと。CI の結果
- 同じ変更が要る他の環境が無いかを確かめた結果
- worktree の絶対パス
- 他の課題管理へ書いたなら、そのチケットの識別子と書いた内容
- **確かめられていないこと。** `plan` を流していないことは書く

`common.md` の「人間へ渡すとき」のとおりに渡します。rebase を通して PR が MERGEABLE に戻ったなら、`In Progress` のまま置かずに `In Review` へ動かします。手で解決すべきファイルが多すぎて着手せずに渡すなら、ステータスは動かしません。`Done` / `Canceled` / `Duplicate` へは動かしません。

```bash
npx tsx {{coreDir}}/src/cli/personal-status.ts --id=<ISSUE-ID> --status="In Review"
```
