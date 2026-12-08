# インフラ（Terraform）リポジトリの実装

`impl-from-triage.md` と併せて読んでください。ここに書いてあるのは差分だけです。

リポジトリごとのレイアウト、基底ブランチ、検証コマンド、`plan` を回せるかとその認証手順、触ってはいけないファイルは、`{{repositoriesPath}}` のそのリポジトリの `setupPrompt` にあります。先に読んでください。

## 成果物は PR まで

**変更するのはコードだけで、環境は変えません。** 適用は人間がやります。次は理由を問わず叩かないでください。「先に確認するために1回だけ」も含みます。

- `terraform apply` / `destroy` / `import` / `taint` / `untaint` / `force-unlock`、`terraform state` 系
- それらを包む make ターゲット。`make apply` / `make destroy` / `make import` / `make apply/with-secret`
- `make setup-secrets` / `make setup-kms`
- AWS CLI の書き込み系、1Password CLI
- `vagrant up` / `provision` / `reload` / `destroy`

判断に迷うコマンドがあれば、叩かずに報告してください。

## 検証は認証を要さない範囲で

テストはありません。`terraform validate` と `fmt` が検証です。

```bash
terraform -chdir=<ルートモジュールのディレクトリ> init -backend=false
terraform -chdir=<ルートモジュールのディレクトリ> validate
terraform -chdir=<ルートモジュールのディレクトリ> fmt -recursive
```

- `init` には **`-backend=false` を必ず付ける。** 素の `init` と `make init` は AWS 認証が要る
- **`fmt` を忘れない。** 書式だけで CI やレビューが赤くなる

## plan を回すとき

plan は、既に認証が通っているときだけ回します。


- 回せるかと認証の手順は `setupPrompt` に従う。回せない構造のものは試さない
- 回してよいときも、始める前に認証が生きているかを、標準入力を閉じたコマンドで確かめる。`< /dev/null` を付ければ、失効していても MFA の入力待ちにならずに失敗する
- **MFA コードを人間に要求しない。** plan 無しで PR を出すのが通常運転です
- 回せたときも、自分が変更したディレクトリだけにする

## 触らないもの

`common.md` の「リポジトリに手を入れるとき」に加えて次があります。

- `*.tfvars` / `*.tfvars.json`。`secret.tfvars` を含む
- `.envrc`。編集すると、人間が `direnv allow` を打ち直すまでその環境の認証が壊れる
- `*.s3.tfbackend` / `.terraform/` / `*.tfstate*` / `.env.*`
- `-out` で書いた plan ファイル。コミットしない
- プロバイダのバージョン。環境ごとに意図的にずれているので、別件のついでに揃えない

plan の出力を PR に貼るときは、sensitive な値と SSM の実値を落とします。`(sensitive value)` のまま貼るのは構いません。

## PR を作る・直すとき

`impl-from-triage.md` の「PR を作る・直すとき」に加えて、本文に次の2つを必ず書きます。インフラの PR はレビュアーが適用者なので、これが無いとレビューが止まります。

1. **plan を回したか。** 回したなら対象ディレクトリと AWS アカウント、回していないなら「plan 未実行」と明記する
2. **人間が適用する手順。** どのディレクトリを、どの順で。モジュール間に `terraform_remote_state` の依存があるなら順序を書く
