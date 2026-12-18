# AppleMusicShell 歌词

独立 BetterNCM 扩展，通过 AppleMusicShell 提供的只读播放/歌词接口同步逐字 YRC 和逐行 LRC，支持翻译歌词。界面使用 SteveXMH 与 AMLL 贡献者开发的歌词渲染组件。不包含旧 AMLL BetterNCM 插件，不改写网易云安全设置，不使用外部歌词镜像、WASM 或动态下载代码。装有旧 AMLL 插件时不要同时启用两个歌词界面。

## 构建

需要 Node.js 20+、npm 和 Python 3。在此目录运行：

```sh
npm ci --ignore-scripts
npm run build
npm run pack:plugin
```

产物为 `dist/AppleMusicShellLyrics.plugin`。本目录是对应插件的构建源码，含原样收录的 AMLL 渲染器源码、依赖锁、构建脚本和许可。未使用的上游 BetterNCM 插件代码、Pixi 背景及声学模块不参与构建。

## 合成测试

`npm exec -- playwright-core install chromium`，然后运行 `npm test`。也可以由 `CHROMIUM` 环境变量提供已安装的 Chromium 可执行文件。测试不连接网易云、不使用用户账户；本地模拟播放状态和歌词。浏览器需要允许组件自身的内联样式，测试不会也不应改变宿主的内容安全策略。Windows 版网易云的实际安装与视觉表现需另行核验。

## 源码白名单

`README.md`、`THIRD_PARTY_NOTICES.md`、`LICENSE`、`manifest.json`、`package.json`、`package-lock.json`、`src/*.ts`、`scripts/build.mjs`、`scripts/pack.py`、`fixtures/test.mjs`、`vendor/amll-core/src/{interfaces.ts,types.d.ts,lyric-player/,utils/}`、`licenses/runtime-dependencies.json` 和 `licenses/*.txt`。不要把 node_modules、npm 缓存、测试日志、dist 或下载的出版物归档提交至源码。
