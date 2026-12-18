# Third-party notices

## Apple Music-like Lyrics

Apple Music-like Lyrics core lyric renderer, by SteveXMH (Steve-xmh) and the AMLL contributors. Upstream tag [v3.1.0](https://github.com/amll-dev/applemusic-like-lyrics/tree/ebb5942fb850b61c676477de96f440c18aa75c07), exact commit `ebb5942fb850b61c676477de96f440c18aa75c07`, package/core version 0.1.0. [Upstream corresponding source archive](https://github.com/amll-dev/applemusic-like-lyrics/archive/refs/tags/v3.1.0.zip). That revision uses GNU GPL version 3, included as `LICENSE`. Unmodified renderer sources needed by this plugin are provided under `vendor/amll-core/src` in this plugin's build source. The AppleMusicShellLyrics bridge, parser and UI are provided under GPL-3.0-only. This is not the discontinued upstream BetterNCM plugin and contains no upstream BetterNCM host modification code.

## Bundled JavaScript dependency notices

Version, license, and verbatim license-file provenance are in `licenses/runtime-dependencies.json`. For rebuilds, exact dependency distributions and integrity checks are pinned in `package-lock.json`. Build tools are not shipped inside the plugin.

| Package | Version | License | Notice |
| --- | --- | --- | --- |
| @babel/runtime | 7.29.20 | MIT | [License text](licenses/babel-runtime-7.29.20.txt) |
| bezier-easing | 2.1.0 | MIT | [License text](licenses/bezier-easing-2.1.0.txt) |
| css-vendor | 2.0.8 | MIT | [License text](licenses/css-vendor-2.0.8.txt) |
| hyphenate-style-name | 1.1.0 | BSD-3-Clause | [License text](licenses/hyphenate-style-name-1.1.0.txt) |
| is-in-browser | 1.1.3 | MIT | [License text](licenses/is-in-browser-1.1.3.txt) |
| jss | 10.10.0 | MIT | [License text](licenses/jss-10.10.0.txt) |
| jss-plugin-camel-case | 10.10.0 | MIT | [License text](licenses/jss-plugin-camel-case-10.10.0.txt) |
| jss-plugin-compose | 10.10.0 | MIT | [License text](licenses/jss-plugin-compose-10.10.0.txt) |
| jss-plugin-default-unit | 10.10.0 | MIT | [License text](licenses/jss-plugin-default-unit-10.10.0.txt) |
| jss-plugin-expand | 10.10.0 | MIT | [License text](licenses/jss-plugin-expand-10.10.0.txt) |
| jss-plugin-extend | 10.10.0 | MIT | [License text](licenses/jss-plugin-extend-10.10.0.txt) |
| jss-plugin-global | 10.10.0 | MIT | [License text](licenses/jss-plugin-global-10.10.0.txt) |
| jss-plugin-nested | 10.10.0 | MIT | [License text](licenses/jss-plugin-nested-10.10.0.txt) |
| jss-plugin-props-sort | 10.10.0 | MIT | [License text](licenses/jss-plugin-props-sort-10.10.0.txt) |
| jss-plugin-rule-value-function | 10.10.0 | MIT | [License text](licenses/jss-plugin-rule-value-function-10.10.0.txt) |
| jss-plugin-rule-value-observable | 10.10.0 | MIT | [License text](licenses/jss-plugin-rule-value-observable-10.10.0.txt) |
| jss-plugin-template | 10.10.0 | MIT | [License text](licenses/jss-plugin-template-10.10.0.txt) |
| jss-plugin-vendor-prefixer | 10.10.0 | MIT | [License text](licenses/jss-plugin-vendor-prefixer-10.10.0.txt) |
| jss-preset-default | 10.10.0 | MIT | [License text](licenses/jss-preset-default-10.10.0.txt) |
| symbol-observable | 1.2.0 | MIT | [License text](licenses/symbol-observable-1.2.0.txt) |

## Dynamic artwork

The R19 album mapping, provider, session/quality selection, palette and styles are supplied under GPL-3.0-only. The public adapter adds an opt-in metadata lookup and a restricted HTTPS loader for the project’s R19 code. The bundled [hls.js](https://github.com/video-dev/hls.js/tree/v1.6.16) light playback library is Apache-2.0; [upstream notices](licenses/hls.js-1.6.16.txt), [full Apache license](licenses/Apache-2.0-full.txt). No third-party audio, videos, albums, account tokens or remote code are redistributed.

## AMLL Mesh Gradient Renderer and gl-matrix

The lyric engine and mesh engine come from **different** GPLv3 upstream snapshots. The locally modified mesh renderer is from [AMLL commit 86970f78](https://github.com/amll-dev/applemusic-like-lyrics/tree/86970f78ee5fd1bcaa01e9aad45b0f9cd963746c/packages/core/src/bg-render/mesh-renderer). See [source, provenance and changes](vendor/amll-mesh/NOTICE.md) and [upstream license](vendor/amll-mesh/LICENSE). The runtime additionally bundles [gl-matrix](https://github.com/toji/gl-matrix), version 4.0.0-beta.2 ([MIT license](licenses/gl-matrix-4.0.0-beta.2.txt)).
