# Offline translation for Savalet

Savalet uses the [Bergamot translation engine](https://github.com/mozilla/translations)
from Firefox. The JavaScript loader in `apps/server/src/vendor/bergamot-translator.cjs`
is the [Mozilla source at revision 48d55cf](https://github.com/mozilla-firefox/firefox/blob/48d55cf7ec80093903e2ef7f58b61a84a22ef716/toolkit/components/translations/bergamot-translator/bergamot-translator.js)
with a CommonJS export appended. It is shipped as source in the runtime's
`scripts/vendor` directory. The SHA-256 of the original file is
`faff1ef6285b0d26f01787776fd49299dfb756ecb9688aa990c250e66797b47d`.

When you open the offline translation panel, Savalet checks the default Firefox
profile locations for compatible [Remote Settings attachments](https://github.com/mozilla-firefox/firefox/blob/main/services/settings/Attachments.sys.mjs).
It verifies each file's size and SHA-256 before copying it. Firefox files stay
untouched. Installation downloads missing bytes directly from Mozilla and can
resume after a restart. The optional pack contains the original
[Bergamot WASM v3](https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-wasm/records)
and [en to zh-Hans v3 base-memory files](https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-models-v2/records).
The pinned binary sizes and hashes are in `packages/web-tools/src/translation-pack.ts`.
See Mozilla's [source and build instructions](https://github.com/mozilla/translations/tree/eea6e5a80aa4ddd86d9cc35ce9a65b79aa3ab96d/inference)
and [model training project](https://github.com/mozilla/translations).
These Mozilla components are available under the [Mozilla Public License 2.0](https://www.mozilla.org/en-US/MPL/2.0/).