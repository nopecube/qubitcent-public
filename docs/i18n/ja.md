# Qubitcent 入門

> Translation pending payment terminology review. [English reference](../../README.md).

[言語一覧](README.md) · [英語版トップ](../../README.md)

Qubitcent は研究用の決済プロトコルを TypeScript で実装した参照コードです。決済には ML-DSA-65 と SLH-DSA-SHA2-192s の両方の署名が必要です。同じブロックに署名するバリデーターの投票権は、全体の 3 分の 2 を超える必要があります。

[Bitcointalk の Qubitcent スレッド（英語）](https://bitcointalk.org/index.php?topic=5602770.0)でご意見をお聞かせください。公開の場ですので、個人情報の投稿やセキュリティ上の問題の報告はお控えください。

**現在はローカルテストのみ利用できます。** 誰でもオブザーバーになれる公開テストネットを準備中です。メインネットは保留中で、一般販売もありません。テスト単位 tQC に金銭的価値はありません。開始には独立した運営者、署名済みの初期配分、復旧訓練、外部レビューに関する基準を満たす必要があります。

## ローカルで実行

Node.js 24 と OpenSSL 3.5 を用意し、新たに取得したプロジェクトのルートで実行します。既存の `devnet/` がないことを確認してください。

```sh
npm ci
npm run typecheck
npm run vectors
npm test
npm run devnet:init
npm run devnet:start
```

別のターミナルで `npm run web:dev` を実行し、表示されたローカル URL を開きます。各プロセスは `Ctrl+C` で停止できます。

**安全上の注意。** テスト用の鍵だけを使用してください。起動ツールは `devnet/wallets/` にテスト用の鍵を平文で保存します。ファイルの公開、実際の送金、復元用パスワードの共有はしないでください。同一端末上の 4 つのバリデーターでは運営の独立性を証明できません。セキュリティの問題は非公開で報告してください。

## 英語の資料

[仕様書](../../PROTOCOL.md) · [オブザーバー向けガイド](../observer.md) · [開始基準](../launch.md) · [ネットワークの安全性](../network-security.md) · [貢献ガイド](../../CONTRIBUTING.md) · [セキュリティ報告](../../SECURITY.md)
