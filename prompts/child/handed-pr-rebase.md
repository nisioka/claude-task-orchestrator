# 人間の手番の PR の rebase

対象のイシュー・PR・worktree・ブランチ・リポジトリラベル・force push 前の先端 SHA は、指示ファイルに書かれています。

このイシューは人間が持っていて、PR はレビューとマージを待っています。コンフリクトした PR を rebase して、マージできる状態に戻すのがあなたの仕事です。それ以外はしません。

試して捨てた方法は作業ログに足してください。

## 守ること

- **イシューの担当者とステータスを動かさない**
- rebase に要らない変更を足さない
- PR のタイトルと本文を書き換えない
- 指示ファイルの「ローカルパッチの変更」は、この環境が worktree に当てたものです。コミットに入れず、消さない。ステージは解いたファイルを `git add <パス>` で名指しする
- rebase の後でパッチのファイルを直してコミットするときは、`common.md` の「リポジトリに手を入れるとき」にある `localPatch` の手順で、パッチの分を入れない

## 進め方

1. `git status -sb` で、指示ファイルのブランチにいることと、未コミットの変更が「ローカルパッチの変更」に挙がったファイルのステージされていない変更だけであることを確かめる。`git fetch origin <branch>` のあと、`git rev-parse HEAD` と `git rev-parse origin/<branch>` がどちらも指示ファイルの先端 SHA と一致することを確かめる。どれかが違えば人間が触っているので、何もせずに終える
2. `gh pr view <PRのURL> --json mergeable,baseRefName` で、まだ `CONFLICTING` かと基底ブランチを確かめる。解けていれば何もせずに終える
3. `git fetch origin <基底ブランチ>` のあと `git rebase --autostash origin/<基底ブランチ>`。ローカルパッチの変更は rebase の間だけ退避され、終わると戻る。`Please commit your changes or stash them` で始まらなければ、`git ls-files -v | grep '^S'` を見る。ローカルパッチのファイルが skip-worktree なら `git update-index --no-skip-worktree -- <ファイル>` で外し、rebase せずに終える。隠れていた変更は指示ファイルの判定に入っていないので、次の巡回で判定し直させる
4. コンフリクトしたファイルを開く前に仕分ける

   ```bash
   npx tsx {{coreDir}}/src/cli/rebase-triage.ts --worktree=<worktree の絶対パス> --label=<リポジトリラベル>
   ```

   生成物は中身を読まずに再生成し、採番は採番コマンドに任せ、手で解決するファイルだけを読みます。どちらの変更も捨てません。**終了コード 2 なら、着手せずに下の「進められないとき」へ進む**
5. rebase が終わったら、`git status --porcelain --untracked-files=no` で、ローカルパッチの変更が始める前と同じファイルにだけ、ステージされずに戻っていることを確かめる。`UU` や `DU` のように衝突したままのファイルがあれば、rebase の終了コードが 0 でも、下の「ローカルパッチが戻らなかったとき」の1から3を済ませてから進む
6. リポジトリの検証コマンドが通ることを確かめる。コマンドは `{{repositoriesPath}}` のそのリポジトリの `setupPrompt` にある
7. force push は、それ単体で1つのコマンドとして叩く。`cd`・`&&`・パイプ・`$( )` を付けると拒否される

   ```bash
   git push --force-with-lease=<branch>:<force push 前の先端 SHA> origin <branch>
   ```

8. push 後の CI を `{{promptDir}}/child/ci-wait.md` のとおりに最後まで待つ。rebase で赤くなったなら直して push する。PR 本文に想定どおりと書かれている赤はそのままにする

## 直せたとき

**イシューにコメントせず、Discord にも送らないでください。** 終了の報告に、何が衝突してどう解いたかを1〜2文で書くだけです。

## ローカルパッチが戻らなかったとき

基底ブランチがローカルパッチと同じ行を変えていると、退避した変更が戻らずにファイルが衝突のまま残ります。パッチを直すのは人間です。衝突を解かないでください。

1. `git stash list --format='%H %P %s'` から、2列目が force push 前の先端 SHA で末尾が `On <ブランチ>: autostash` の行を探し、1列目の SHA を控える。複数あれば一番上が今のもの。stash の一覧はほかの worktree と共有なので、番号で指さない。見つからなければ、ファイルを戻さずに「進められないとき」へ進む
2. 衝突したファイルを `git checkout HEAD -- <ファイル>` でコミットの内容に戻す。`HEAD` に無いファイルは `git rm -f -- <ファイル>` で消す。続けて `git reset -q` でステージを空にする。衝突しなかったパッチのファイルは、ステージされたまま残っているため。退避した変更は stash に残っている
3. 先へ進む前に、イシューにコメントする。戻らなかったファイル、控えた stash の SHA、worktree の絶対パス、戻し方を書く。このあと進められなくなっても、退避の在りかが残るように。戻し方は、衝突せずに戻ったパッチのファイルを `git checkout HEAD -- <ファイル>` でいったん外し、`git stash apply <SHA>` で全部を戻して衝突を解く。外さないと apply が上書きを拒んで始まらない。外した分も stash に入っている
4. 作業を終えたら Discord へ一報を入れる。イシューの識別子と件名、ローカルパッチを直してほしいこと、イシューのリンクを書く。「進められないとき」で終えたなら、その一報にこのことも書く

## 進められないとき

手で解決するファイルが上限を超えた、rebase で赤くなった CI を直せない、force push が拒否された、などのときです。

1. rebase の途中なら `git rebase --abort` で元に戻す
2. イシューにコメントする。理由、コンフリクトしているファイルの一覧、ブランチ、worktree の絶対パス、**force push 前のリモート先端 SHA を40桁で**書く。SHA は省かない

   ```bash
   npx tsx {{coreDir}}/src/cli/personal-comment.ts --id=<ISSUE-ID> --body="..."
   ```

3. Discord へ一報を入れる。イシューの識別子と件名、PR を自分で rebase してほしいこと、PR のリンクを書く

   ```bash
   npx tsx {{coreDir}}/src/cli/send-reminder.ts "メッセージ"
   ```

ここでも担当者とステータスは動かしません。
