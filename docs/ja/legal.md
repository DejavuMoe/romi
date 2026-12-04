# ライセンスとロゴ

romi は Dejavu Moe が MIT ライセンスで公開しています。ライセンス全文はリポジトリのルートにある [LICENSE](https://github.com/DejavuMoe/romi/blob/master/LICENSE) を参照してください。

リリースされるバイナリと Agent イメージに含まれるサードパーティコンポーネントのバージョン、ライセンス、原文は [THIRD_PARTY_LICENSES.txt](https://github.com/DejavuMoe/romi/blob/master/THIRD_PARTY_LICENSES.txt) にあります。
これはロックファイルから生成され、CI で照合され、各リリースのアーカイブと Agent イメージ（`/licenses/`）に同梱されて配布されます。
概要と、リポジトリ内のその他の素材（ステータスページの地球と昼夜の図で使う world-atlas の陸地データなど）の出所は [THIRD_PARTY_NOTICES.md](https://github.com/DejavuMoe/romi/blob/master/THIRD_PARTY_NOTICES.md) にあります。

UI はシステムフォントのみを使用し、フォントファイルは配布しません。

## romi のロゴ

romi は小文字の名前を使います。ロゴは小文字の `r` を骨格とし、肩の弧が軌道へと伸び、前方の円点がプローブを表します。メインカラーは紫の `#5a44ee` です。

ドキュメントサイトは、公開ページのブラウザーアイコンと同じ静的な SVG を使っており、ファイルは `docs/public/logo.svg` です。製品内のロゴは `web/src/components/ui/brand.tsx` で定義されています。プローブの色はノード全体の状態に応じて変わりますが、ドキュメントサイトの静的なロゴは稼働状態を表しません。
