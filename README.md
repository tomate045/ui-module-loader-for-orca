# UI Module Loader for Orca

![UI Module Loader](overview.png)

Windows 版 Orca（1.4.274+）で複数の UI 拡張プラグインを競合なく安全に読み込むための基盤ローダーです。

`index.html` への 1 行ローダー挿入と `ui-module-loader/registry.js` の管理を一元化し、各 UI プラグインが本体を直接書き換えることによる競合を防ぎます。

導入版は起動時とプラグイン更新時に、同じプロファイルの `plugins.lock.json` から UI Runtime・Chat Prompt Suggest・Gemini Web Mode の導入先を特定し、各 `assets/ui-module.json` に記載されたファイルを配置します。有効状態と再承認の要否は実行前に Orca API で確認します。Chat UI Enhance は本体の互換性検査後に自身で配置します。更新を検知できなかった場合は「モジュール一覧を再構築」を実行してください。

## 主な機能

- **単一エントリ管理**: `index.html` へのローダー挿入とバックアップ（`index.html.uml-orig`）をこのプラグインだけで管理
- **依存解決・読み込み順制御**: SemVer 依存（`requires`）とレイヤー（`runtime` / `theme` / `feature`）に基づく安全なマウント順
- **エラー隔離 & セーフモード**: 個別モジュールの失敗を隔離し、設定やコマンドから全子モジュールを一時停止可能
- **コマンド操作**: レジストリ再構築・セーフモード切替・Orca 本体の変更復元に対応

## インストール

- **Orca の設定画面から**: 「設定 → プラグイン → プラグインを追加」でリポジトリ URL（`https://github.com/tomate045/ui-module-loader-for-orca`）を指定
- **CLI から**:

```powershell
orca plugin install https://github.com/tomate045/ui-module-loader-for-orca
```

通常は共通ランタイムの [UI Runtime for Orca](https://github.com/tomate045/ui-runtime-for-orca) とセットで導入します。有効化後、Orca を 1 回再起動してください。

## 主なコマンド

- `UI Module Loader: モジュール一覧を再構築` — 配置済みモジュールから `registry.js` を再生成
- `UI Module Loader: セーフモードを切り替え` — 全子 UI モジュールを一時停止／再開
- `UI Module Loader: 本体の変更を元に戻す` — `index.html` を元の状態へ復元（無効化・削除前に実行）

## テスト

```powershell
node --test tests/loader.test.mjs
```

## ライセンス

[MIT](LICENSE)
