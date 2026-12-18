# AppleMusicShell 歌词

独立 BetterNCM 扩展，通过 AppleMusicShell 提供的只读播放/歌词接口同步逐字 YRC 和逐行 LRC，支持翻译歌词。界面使用 SteveXMH 与 AMLL 贡献者开发的歌词渲染组件。不包含旧 AMLL BetterNCM 插件，不改写网易云安全设置，不使用外部歌词镜像、WASM 或动态下载代码。装有旧 AMLL 插件时不要同时启用两个歌词界面。

## 原生动态封面

安装后，歌词页右上角「动态封面」可启用或关闭联网匹配。默认不联网。启用后，曲名、歌手、专辑和歌曲编号可能按匹配顺序发给 artwork.m8tec.top、Apple 的 iTunes 搜索服务和 music.op.wiki；仅从 mvod.itunes.apple.com 播放匹配到的静音封面视频。不会发送账号、凭据、播放列表或本机路径。某张专辑没有动封、服务不可用、平台禁止访问或用户要求减少动画时，保留静态封面。作品与服务由各自权利人提供，仓库不分发它们的音视频。

曲目匹配、限量预热、码率选择、场景色板、封面遮罩和解码器接管由作者 R19 动封模块移植。转场按真实混音进度混合，不用播放器截图或生成旋转特效模拟。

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

使用系统 FFmpeg 和 Chromium 可运行 node fixtures/motion.mjs。测试用本地生成的两段视频走真实 HLS 解码、叠化和换轨，既不读取音乐收藏也不向在线曲库查询。

## 源码白名单

`README.md`、`THIRD_PARTY_NOTICES.md`、`LICENSE`、`manifest.json`、`package.json`、`package-lock.json`、`src/*.ts、src/animated-artwork/*`、`scripts/build.mjs`、`scripts/pack.py`、`fixtures/{test,motion}.mjs`、`vendor/amll-core/src/{interfaces.ts,types.d.ts,lyric-player/,utils/}`、`licenses/runtime-dependencies.json` 和 `licenses/*.txt`。不要把 node_modules、npm 缓存、测试日志、dist 或下载的出版物归档提交至源码。

### 歌词背景与动效

动态背景取当前已解码的静态封面，用 GPL 版 AMLL 的 WebGL 网格绘制；不会为背景另开视频。可设置流速、帧率、渲染精度、冻结，以及歌词的模糊、缩放和弹簧。同 R19 一样，“流体 / 网格 / 新流体”是同一网格引擎的兼容名称；“纯色”不创建 WebGL。窗口隐藏或歌词页关闭后不继续绘制。无 WebGL 或封面不允许跨域读取时，保留可读的静态背景，不绕过安全策略。动封场景继续由其独立图层呈现。新版点阵随机算法不是本次 GPL 源码的一部分，见 [来源与差异](vendor/amll-mesh/NOTICE.md)。

这层网格可以消费同页宿主提供的真实低频值；宿主未提供时，背景按流速运动，但不伪造随音乐变化的脉冲。实际 Windows 宿主信号须单独核验。

构建和模拟测试：`npm ci --ignore-scripts && npm run build`，然后 `node fixtures/visuals.mjs`。显卡测试使用真实 WebGL 画布、合成封面、无真实账户的本地页面。运行 `python3 scripts/pack.py` 同时生成运行插件和歌词适配器的可重建源码 ZIP；源码白名单见 `scripts/source-files.json`，包括本次增加的 mesh 源码、GLSL、配置模块、构建脚本和授权文件。
