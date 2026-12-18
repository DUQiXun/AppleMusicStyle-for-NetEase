# Windows 安装助手

为 Windows x64 网易云音乐 **3.1.45.205680** 同时安装公开界面和配套歌词插件。安装器不包含网易云客户端，仅升级完整、未经修改的公开 0.1.0 插件对，不会覆盖未知或冲突的插件。项目与 Apple、网易无官方关联。

## 安装

1. 若网易云不在默认目录，先打开它，再启动安装助手定位客户端。
2. 从系统托盘完全退出网易云，点击「安装」或「升级」。如果 Windows 请求权限，请用当前账户确认。
3. 显示「已安装」后重新打开网易云。

支持默认 BetterNCM 配置目录。已有相同 BetterNCM 1.3.4 时，安装两个插件不需要联网；没有该版本时，会从 [BetterNCM 1.3.4 官方发布](https://github.com/std-microblock/chromatic/releases/tag/1.3.4)下载 x64 运行时，核验 SHA-256 后按照[维护者的说明](https://github.com/std-microblock/BetterNCM-Installer#手动安装流程)部署，不会打开第二个安装向导。发现冲突的运行时、旧歌词插件或开发版时会中止，不会覆盖原文件。请不要手工混用新旧两份插件。如果错误提示未能完整恢复，原文件备份会保留在插件文件夹（扩展名为 .rollback）；请保留两份备份并通过项目主页反馈，不要尝试把不成对的版本重新启动。安装器不会修改浏览器安全策略，不会关闭播放器，也不动账号或歌单。

## 构建和自检

在 Windows x64 使用 .NET Framework 4.8 和 PowerShell。将与版本对应的公开插件放入 `Inputs/AppleMusicShell.plugin` 和 `Inputs/AppleMusicShellLyrics.plugin`。固定哈希见 `src/Release.cs`。

```powershell
.\Build.ps1
$p = Start-Process .\dist\AppleMusicStyle-for-NetEase-Setup-win-x64.exe -ArgumentList '--verify' -WindowStyle Hidden -Wait -PassThru
$p.ExitCode
```

退出码 0 表示自检通过。测试限于临时 NTFS 目录，不会启动、停止或安装真实播放器，也不代表已实测播放和歌词效果。构建脚本不覆盖已有 EXE，请在新工作副本中重建。

来源和许可证见[项目主页](https://github.com/DUQiXun/AppleMusicStyle-for-NetEase)及两个插件自带的声明。安装器不内置 BetterNCM DLL，上游下载件的 SHA-256 为 `a7c77af418d7940e63faa58ea036fba1f4baad497947109ea52ed78c8e86608f`。
### 升级事务的测试

将完整的 0.1.0 公开插件对放进新目录，再从 Windows 运行 `./ci/Verify-Upgrade.ps1 -PreviousInputs <目录>`。脚本核对两个旧哈希，用临时副本额外测试已知旧版升级、失败回滚和混装拒绝。测试 EXE 不会写入发布目录。
