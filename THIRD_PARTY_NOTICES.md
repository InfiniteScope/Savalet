# Third-party notices

The [Apache License 2.0](LICENSE) covers original Savalet code. A license on a
package does not replace the licenses of its dependencies, sample data or media.
Earlier grants remain in effect. Use of the Savalet name and logo to imply an
official distribution or endorsement is not granted by the software license.

## Android test builds

The optional QR scanner uses [ZXing Android Embedded](https://github.com/journeyapps/zxing-android-embedded)
and [ZXing Core](https://github.com/zxing/zxing) under Apache-2.0.
The transport uses [OkHttp](https://github.com/square/okhttp) and
[Okio](https://github.com/square/okio) under Apache-2.0.
The APK includes notices and the license in its assets.

## Desktop distributions

Optional mobile relay connections use [ws](https://github.com/websockets/ws)
under the MIT license. The standalone relay uses the same library.

See `runtime/licenses/` in the installed application. The build copies license
texts for Node.js, bundled JavaScript libraries, the bundled translator loader,
and a per-target Rust dependency inventory with license texts in `Rust.txt`.
The original notices of each component apply. The inventory excludes tools used
only for building, and does not describe separately installed system libraries.

- Desktop phone pairing loads [uqr](https://github.com/unjs/uqr) for QR generation and
  [selfsigned](https://github.com/jfromaniello/selfsigned) to create an ephemeral certificate.
- The optional local plugin runner uses [QuickJS](https://bellard.org/quickjs/)
  compiled to WebAssembly and [quickjs-emscripten](https://github.com/justjake/quickjs-emscripten).
  The desktop inventory includes the binding and single-file runtime notices.
  User-imported plugins retain their own licenses.

- Tauri and many Rust dependencies offer Apache-2.0 or MIT. The application
  retains the available upstream notices. The unmodified MPL-2.0
  [option-ext 0.2.0](https://crates.io/crates/option-ext/0.2.0) source and
  license are included under `licenses/option-ext-0.2.0/`.
- React, xterm.js and associated terminal add-ons are MIT licensed. Highlight.js
  and Mammoth use BSD licenses. Savalet uses [JSZip](https://github.com/Stuk/jszip)
  under its MIT option. Their upstream license files accompany the runtime.
- The [Mozilla translation loader](https://github.com/mozilla-firefox/firefox/blob/48d55cf7ec80093903e2ef7f58b61a84a22ef716/toolkit/components/translations/bergamot-translator/bergamot-translator.js)
  remains under [MPL-2.0](https://www.mozilla.org/MPL/2.0/). Its source, including
  the CommonJS export added by Savalet, is in `scripts/vendor/bergamot-translator.cjs`
  in the runtime. See [translation notices](docs/translation-notices.md) or
  `licenses/Bergamot.md` for the separate, optional language pack.
- PDF.js is Apache-2.0. The color profile, character maps, fonts and WebAssembly
  modules have additional notices in `node_modules/pdfjs-dist/`. Liberation Sans
  1.07.4 retains the [Liberation font license](https://github.com/liberationfonts/liberation-1.7-fonts/blob/master/License.txt)
  (GPL v2 with exceptions). The [original source archive](https://archive.debian.org/debian/pool/main/f/fonts-liberation/fonts-liberation_1.07.4.orig.tar.gz)
  including the build scripts and license is in `licenses/fonts-liberation_1.07.4.orig.tar.gz`.
- The native PDF canvas binding is distributed with its package license and the
  upstream software bill of materials when supplied. See [canvas](https://github.com/Brooooooklyn/canvas)
  for native dependencies including [Skia](https://skia.googlesource.com/skia/+/main/LICENSE).

## Repository content

- The [InfBlog evaluation snapshots](eval/datasets/infblog-snapshot/) retain
  their authors' rights and licenses. The [TypeScript tutorial](eval/datasets/infblog-snapshot/content/blog/typescript-tutorial.md)
  credits [前端极客探险家](https://blog.csdn.net/idree/article/details/147563077) and
  includes additions by the blog author. The adapted article, converted to
  Markdown with evaluation metadata, remains under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
  These snapshots are not included in the desktop distribution.
- See the [website artwork record](apps/site/ARTWORK.md) for media provenance.
  Material indexed by a user or linked through Discover stays subject to its
  own terms. Connecting an external Agent does not bundle that client.
