# 足跡帳（そくせきちょう）

スマホの GPS で歩いた道を記録し、地図上に「足跡」として表示・再生する PWA です。
記録はすべて端末内（IndexedDB）に保存され、外部には送信しません。

## 機能

- **記録**: `watchPosition` で位置を取得。精度が悪い点（既定 30m 超）や GPS の飛びは捨て、5m 以上動いたとき（止まっているときは 30 秒ごと）に 1 点保存
- **ポケットモード**: 記録中、画面をつけたまま真っ黒にして誤操作を防ぐ。タップして輪を2秒長押しすると解除（電源ボタンで画面を消すと記録は止まる）
- **足跡表示**: Leaflet + 地理院タイル（既定）または OpenStreetMap（設定で切り替え）。日付ごとに色を変えた点線で描画し、日付で絞り込みが可能。現在地も表示
- **再生**: タイムラインのスライダーでその時刻までの足跡を表示。▶ で時間順に伸びていくアニメーション（1x / 10x / 60x / 300x、長い空白はとばす）
- **統計**: 表示中の足跡の総距離と記録時間
- **GPX**: 全件・1 件ずつの書き出し、他アプリの GPX の取り込み
- **バックアップ**: JSON / GPX で書き出し。パスワードを付けると AES-GCM（鍵は PBKDF2-SHA256、60 万回）で暗号化。暗号化ファイルからの復元（同じ記録は重複しない）。最後のバックアップから 14 日たつとお知らせ
- **データ保護**: `navigator.storage.persist()` を要求し、結果を設定画面に表示。ホーム画面に追加していなければ案内を表示
- **パスコードロック**（任意）: 起動時と、1 分以上アプリを離れたときにロック
- **オフライン**: Service Worker でアプリ本体と、一度表示した地図タイルだけ（最大 3000 枚）をキャッシュ。先読みや一括ダウンロードはしない
- **地図の読み込み失敗時**: エラー画像を並べず「地図を読み込めませんでした」と理由つきで表示

## ファイル構成

```
index.html             画面本体（CSP を meta で設定）
manifest.webmanifest   PWA 設定
sw.js                  Service Worker（アプリ本体と地図タイルのキャッシュ）
css/style.css          見た目
js/app.js              起動処理と UI のつなぎ込み
js/db.js               IndexedDB
js/recorder.js         GPS 記録と Wake Lock
js/mapview.js          Leaflet の描画
js/playback.js         タイムラインと再生
js/pocket.js           ポケットモード（画面を真っ黒にして誤操作を防ぐ）
js/gpx.js              GPX の書き出し・読み込み
js/backup.js           バックアップと復元
js/crypto.js           AES-GCM / PBKDF2
js/lock.js             パスコードロック
js/storage.js          永続ストレージ・ホーム画面追加・バックアップ期限
js/util.js             共通関数
vendor/leaflet/        Leaflet 1.9.4（同梱、BSD-2-Clause）
icons/                 アイコン（オリジナル）
```

ビルドは不要です。

## GitHub Pages で公開する

1. GitHub に新しいリポジトリを作り、このフォルダの中身を push する
2. リポジトリの **Settings → Pages** で、Source を「Deploy from a branch」、Branch を `main` / `/ (root)` にする
3. 数分後に `https://<ユーザー名>.github.io/<リポジトリ名>/` で開ける（HTTPS なので位置情報が使える）
4. スマホで開き、ホーム画面に追加する

> パスはすべて相対パスなので、サブディレクトリ（`/<リポジトリ名>/`）でもそのまま動きます。

### 手元で試す

**index.html をダブルクリックで直接開いても動きません**（`file://` ではブラウザが JavaScript モジュールの読み込みを禁止するため）。

- Windows: `start.bat` をダブルクリック → `http://localhost:8000/` が開きます
- そのほか: フォルダ内で `python -m http.server 8000` を実行し、`http://localhost:8000/` を開く

localhost は HTTPS でなくても位置情報が使えます。スマホから `http://192.168.x.x:8000/` のように開くと位置情報が使えないので、スマホでは GitHub Pages（https）で開いてください。

### 更新するとき

ファイルを変えたら **`sw.js` の `VERSION` を上げてください**。上げないと、利用者の端末に古いキャッシュが残り続けます。

## 制限事項（重要）

- **画面を消す・別のアプリに切り替えると記録が止まることがあります。** 特に iPhone の Safari ではブラウザ上のアプリは裏で動けません。記録中はアプリを表示したままにしてください。
- 対応端末（Android の Chrome、iOS 16.4 以降の Safari など）では、記録中は Screen Wake Lock API で画面が自動で消えないようにします。電源ボタンで消すと止まります。
- 止まっていた間の足跡は直線でつながります。アプリが落ちても、次回の起動時に「続きから記録」できます。
- Safari は、ホーム画面に追加していないサイトのデータを、7 日間使わないと消すことがあります。ホーム画面への追加と、定期的なバックアップをおすすめします。
- パスコードロックは画面ののぞき見を防ぐ機能です。IndexedDB 内の記録そのものは暗号化されません。

## プライバシーと通信

- 位置データを外部に送る処理はありません
- アクセス解析・外部 CDN・外部フォントは使っていません
- CSP により、通信先は自分自身と地図タイル（`cyberjapandata.gsi.go.jp`、`tile.openstreetmap.org`）だけに制限しています
- リファラーポリシーは `strict-origin-when-cross-origin` です。地図サーバーに伝わるのはサイトのドメイン（例: `https://xxx.github.io/`）だけで、位置データは送られません。
  - **`no-referrer` にしないでください。** OpenStreetMap のタイルサーバーは Referer のない要求を 403（Access blocked）で拒否します。
- 地図タイルは [地理院タイル利用規約](https://maps.gsi.go.jp/development/ichiran.html) と [OpenStreetMap のタイル利用ポリシー](https://operations.osmfoundation.org/policies/tiles/) に従って利用しています。表示した範囲だけを取得し、先読みや一括ダウンロードはしません。
- タイルサーバーを追加・変更するときは、次の3か所をそろえて変更してください
  - `js/mapview.js` の `BASEMAPS`
  - `index.html` の CSP（`img-src` と `connect-src`）
  - `sw.js` の `TILE_HOSTS`（と `VERSION`）

## ライセンス表記

- 地理院タイル（出典：国土地理院）
- 地図データ © OpenStreetMap contributors（ODbL）
- Leaflet © Vladimir Agafonkin（BSD-2-Clause、`vendor/leaflet/LICENSE`）
