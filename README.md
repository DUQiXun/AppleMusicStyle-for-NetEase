# AppleMusicStyle-for-NetEase

给 Windows 版网易云音乐换上 Apple Music 风格的界面。项目原名 AppleMusicShell，基于 BetterNCM，不是独立播放器，也不是 Apple 或网易的官方项目。

## 功能

- 播放器、侧栏、搜索、资料库和播放队列采用统一界面；仍使用网易云音乐的播放与账号能力。
- 支持主题、专辑配色、毛玻璃、快捷键和性能选项；逐字歌词页由可另装的 **[Apple Music-like Lyrics](https://github.com/amll-dev/applemusic-like-lyrics)** 提供。
- 提供交叉淡化和基于本地分析的自动过渡。拍点或音源不满足条件时，回退到普通淡化或正常切歌。

## 致谢

**歌词界面来自 SteveXMH 和 AMLL 社区的 [Apple Music-like Lyrics](https://github.com/amll-dev/applemusic-like-lyrics)**。插件加载由 [BetterNCM](https://github.com/std-microblock/chromatic/releases/tag/1.3.4) 提供；界面参考 [YesPlayMusic](https://github.com/qier222/YesPlayMusic)，公开版图标来自 [Lucide](https://github.com/lucide-icons/lucide)。各项目的用途、许可证和是否随仓库发布，见 [第三方项目与致谢](THIRD_PARTY_NOTICES.md)。

## 构建

推荐 Node.js 22 或 24。进入仓库目录：

```sh
npm ci
npm run build
```

构建产物在 `dist/`。需另行安装兼容的 Windows 网易云音乐与 BetterNCM，再通过 BetterNCM 加载该目录的插件。开发基线为 Windows x64 网易云音乐 `3.1.45.205680`，不保证适配其他版本。本公开构建只通过编译及产物检查，尚未做 Windows 实机回归。

## 公开版范围

本仓库只提供界面插件源码和构建配置，不包含安装器、网易云音乐原程序、BetterNCM 二进制或独立歌词插件。相比私人测试版，已移除指定歌手退出、收款码、固定到个人电脑的下载功能及未核实可再分发的混音实现和图标；自动过渡保留本地分析和淡化路径。

## 许可证

本仓库中本项目原创部分采用 [MIT](LICENSE)。第三方代码、依赖及参考项目保留各自许可证，见 [第三方项目与致谢](THIRD_PARTY_NOTICES.md)。
