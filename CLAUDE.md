# CLAUDE.md

## 公開版

- アプリ: https://www.hikaruna.net/sqlite-sheet/ （main への push で GitHub Pages に公開される）
- ブランチ上のプロジェクトファイルを公開版で確かめる URL:
  `https://www.hikaruna.net/sqlite-sheet/?project=https://raw.githubusercontent.com/hikaruna/sqlite-sheet/<ブランチ>/docs/examples/<名前>.sqlitesheet`

## サンプル

- ホームの「✨ サンプル」のメニューに出す4つは `js/main.js` の `SAMPLES` に並べている
- `docs/examples/sample.*`: 小さな商品の例
- `docs/examples/images.*`: セルの画像・URL・長い文の見え方を確かめる例（外部の画像と、開けない URL の行はわざと入れている）
- `docs/examples/views.*`: INSTEAD OF トリガーで編集できるビュー（`v_item`・`v_join`）と、トリガーのない `v_ro`（`category_id` は外部キーから来た列で、読み取り専用でもラベルとリンクが出るのを確かめる）。`review` は `item` を指す表で、ビューのカードの関連（`v_item`・`v_join` の `id` 列から `review` が出る）を確かめるためのもの。`v_review`（review JOIN item、UPDATE のトリガーつき）は、外部キーから来た列（`item_id`）に参照先のラベルとリンクが出るのを確かめるためのもの
  - クエリ `商品と分類`（item JOIN category）は、クエリでも参照先のラベルとリンク（`category_id`）とカードの関連（`id` から `review`）が出て、クエリの中の表に戻る関連（`分類id` から `item`）は出ないのを確かめるためのもの。クエリ `分類ごとの件数` は、GROUP BY のクエリでも参照先のラベルが出るのを確かめるためのもの
  - `授業`（主キーが（年度, 科目コード）の組）とそれを指す表は、複合外部キーの関連を確かめるためのもの：`担当` は純粋な中間テーブル（「先生（担当 経由）」）、`履修` は2本の複合外部キー（振替の方は参照先の列を省いて主キーで補う）、`シラバス` は has one、`v_授業` はビューのカードの関連、`v_シラバス`（授業 JOIN シラバス USING (年度, 科目コード)、UPDATE のトリガーつき）は USING のビューでキー（年度・科目コード）と元の列が推測されるのを確かめるためのもの、`v_担当`（授業 NATURAL JOIN 担当、UPDATE のトリガーつき）は NATURAL のビューで同じことを確かめるためのもの（キーは 担当 の主キーの3列）
- `docs/examples/checks.*`: 入力の補助を確かめる例。CHECK からの推測（選択肢・チェック・日付・JSON・数）と、プロジェクトの `inputs` の設定（E メール・URL・電話番号、`公開` を数に）。表 `task`・STRICT の表 `tag`（ANY の列で文字の '1' と数の 3。`名前` の `number` は型に合わないので、開くと消える）・元の表をたどる書き込めるビュー `v_task`
- `docs/examples/met.*`: メトロポリタン美術館のオープンアクセス（ハイライト作品・パブリックドメイン）から作った所蔵品の DB。`時代` の区分（古代〜近代と世紀）はこのサンプルでの決め事
  - 日本語の名前：作品・作者・タグは Wikidata の日本語ラベル（なければ英語のまま）。部門・素材・種類・役割はこのサンプルで付けた訳。元の英語は `原名`・`原題` 列に残す
  - Wikidata のラベルの誤りを手で直したもの：Timothy H. O'Sullivan →「ティモシー・H・オサリバン」、Tunic with Confronting Catfish →「向かい合うナマズの上着」
  - `作者` のラベルは式（`label.sql`）の例：生没年があれば「名前（生年〜没年）」
  - `作品.画像` は長辺 160px の JPEG の BLOB。Met の画像サーバーに負荷をかけないよう、URL の画像は使わない
