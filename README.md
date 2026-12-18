# AppleMusicStyle-for-NetEase

给 Windows 版网易云音乐换上 Apple Music 风格的界面。项目原名 AppleMusicShell，基于 BetterNCM，不是独立播放器，也不是 Apple 或网易的官方项目。

## Windows 一键安装

打开 [发布页](https://github.com/DUQiXun/AppleMusicStyle-for-NetEase/releases) 下载 `AppleMusicStyle-for-NetEase-Setup-win-x64.exe`。先安装兼容的 Windows x64 网易云音乐 `3.1.45.205680`，退出客户端（包括托盘），再打开安装器点「安装」。界面与歌词会一起安装；首次缺少 BetterNCM 时会从上游下载并校验，需联网。

如果已装了来源不同的 AppleMusicShell 或旧版独立 AMLL，安装器会停止而不是覆盖。请先备份并通过现有框架正常卸载旧插件。安装器不包含网易云音乐本体，不修改它的内容安全策略。

## 功能

- 播放器、侧栏、搜索、资料库和播放队列采用统一界面；仍使用网易云音乐的播放与账号能力。
- 支持主题、专辑配色、毛玻璃、快捷键和性能选项；歌词页使用 **[Apple Music-like Lyrics](https://github.com/amll-dev/applemusic-like-lyrics)** 的渲染核心；歌曲有逐字时间数据时逐字同步，其他歌曲按行显示。
- 提供交叉淡化和基于本地分析的自动过渡。拍点或音源不满足条件时，回退到普通淡化或正常切歌。

## 致谢

**歌词界面来自 SteveXMH 和 AMLL 社区的 [Apple Music-like Lyrics](https://github.com/amll-dev/applemusic-like-lyrics)**。插件加载由 [BetterNCM](https://github.com/std-microblock/chromatic/releases/tag/1.3.4) 提供；界面参考 [YesPlayMusic](https://github.com/qier222/YesPlayMusic)，公开版图标来自 [Lucide](https://github.com/lucide-icons/lucide)。各项目的用途、许可证和是否随仓库发布，见 [第三方项目与致谢](THIRD_PARTY_NOTICES.md)。

## 构建

推荐 Node.js 22 或 24。进入仓库目录：

```sh
npm ci
npm run build
```

构建产物在 `dist/`。歌词组件与安装器的构建说明分别见 [lyrics/](lyrics/) 和 [installer/](installer/)。需使用兼容的 Windows 网易云音乐与 BetterNCM。开发基线为 Windows x64 网易云音乐 `3.1.45.205680`，其他版本不保证适配。

## 公开版范围

本仓库提供界面插件、独立歌词组件适配和安装器源码，不包含网易云音乐原程序、BetterNCM 二进制或原版 AMLL BetterNCM 插件。相比私人测试版，已移除指定歌手退出、收款码、固定到个人电脑的下载功能及未核实可再分发的混音实现和图标；自动过渡保留本地分析和淡化路径。

## 许可证

本仓库中本项目原创部分采用 [MIT](LICENSE)。第三方代码、依赖及参考项目保留各自许可证，见 [第三方项目与致谢](THIRD_PARTY_NOTICES.md)。
