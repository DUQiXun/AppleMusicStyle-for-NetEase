# 第三方项目与致谢

## 界面和播放

| 项目 | 在本项目中的用途 | 本仓库如何处理 |
| --- | --- | --- |
| [Apple Music-like Lyrics（AMLL）](https://github.com/amll-dev/applemusic-like-lyrics) · SteveXMH 与 AMLL 社区 | **歌词界面使用 AMLL 渲染核心**；逐字同步和歌词动画并不是本项目从零实现的。 | 公开版安装器包含单独的歌词适配组件。使用 [AMLL v3.1.0 对应提交](https://github.com/amll-dev/applemusic-like-lyrics/tree/ebb5942fb850b61c676477de96f440c18aa75c07) 的渲染核心，保留 GPL-3.0 许可与源码，不分发原版 AMLL BetterNCM 插件。GPU 流体背景另采用 [GPL 网格源码 86970f7](https://github.com/amll-dev/applemusic-like-lyrics/tree/86970f78ee5fd1bcaa01e9aad45b0f9cd963746c)，与 hls.js、gl-matrix 的相应声明见[歌词插件许可](lyrics/THIRD_PARTY_NOTICES.md)。|
| [BetterNCM 1.3.4](https://github.com/std-microblock/chromatic/releases/tag/1.3.4) · std-microblock 与贡献者 | 网易云音乐 Windows 客户端的插件加载框架。 | 安装时缺少框架会从该上游发行版下载并校验；本仓库、安装包本体均不收录该二进制。[该版本许可证：GPL-3.0](https://github.com/std-microblock/chromatic/blob/1.3.4/LICENSE)。 |
| [YesPlayMusic](https://github.com/qier222/YesPlayMusic) · qier222 与贡献者 | 网易云播放器的界面设计参考，原项目清单亦标注了界面资源来源。 | 保留 [MIT 许可证及原版权声明](LICENSES/YesPlayMusic.txt)；不分发整套播放器。 |
| [LibFrontendPlay](https://github.com/BetterNCM/LibFrontendPlay) · BetterNCM 社区 | 开发播放兼容层时研究过它的前端播放方式。 | 仅作技术参考，不是运行依赖，不随仓库分发。[上游许可证：GPL-3.0](https://github.com/BetterNCM/LibFrontendPlay/blob/main/LICENSE)。 |
| [Lucide](https://github.com/lucide-icons/lucide) · Lucide 贡献者与 Cole Bemis | 公开版本的界面图标，替换原测试包使用的 SF Symbols 图形。 | 通过 npm 依赖使用。Lucide 为 ISC，源自 Feather 的部分为 MIT；见[原声明](LICENSES/Lucide.txt)。 |
| [Vue](https://github.com/vuejs/core) 与 [Vue Router](https://github.com/vuejs/router) · Vue 社区 | 前端组件、响应式状态与页面路由。 | 通过 npm 依赖使用。见 [Vue 的 MIT 声明](LICENSES/Vue.txt)与 [Vue Router 的 MIT 声明](LICENSES/Vue-Router.txt)。 |

## 构建工具与依赖

[Vite](https://github.com/vitejs/vite) 和 [Vue SFC 插件](https://github.com/vitejs/vite-plugin-vue) 负责编译与打包，使用 MIT 许可证；[Dart Sass](https://github.com/sass/dart-sass) 编译样式，使用 MIT；[TypeScript](https://github.com/microsoft/TypeScript) 提供类型与编译支持，使用 Apache-2.0；[DefinitelyTyped](https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/node) 提供 Node.js 类型，使用 MIT。它们是开发工具，不作为独立应用分发。

[DEPENDENCIES.md](DEPENDENCIES.md) 列出依赖锁定版本（含传递依赖）。各依赖继续遵循其各自的许可证。

本项目不隶属于 Apple 或网易，不分发网易云音乐客户端、音乐、专辑图片或 Apple SF Symbols。
