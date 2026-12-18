# Compile with Windows PowerShell/PowerShell and .NET Framework 4.8 on Windows x64.
$ErrorActionPreference='Stop'
$here=$PSScriptRoot
$framework=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$csc=Join-Path $framework 'csc.exe'
$source=Join-Path $here 'src'
$pins=[IO.File]::ReadAllText((Join-Path $source 'Release.cs'))
$plugins=[ordered]@{AppleMusicShell='PluginHash';AppleMusicShellLyrics='LyricsHash'}
$assetArgs=@()
foreach($slug in $plugins.Keys){
  $m=[regex]::Match($pins,'const string '+$plugins[$slug]+'="([a-f0-9]{64})";')
  if(!$m.Success){throw "No known hash for $slug"}
  $p=Join-Path (Join-Path $here 'Inputs') ($slug+'.plugin')
  if((Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash -ne $m.Groups[1].Value){throw "Wrong file for $slug"}
  $assetArgs+=('/resource:'+$p+',Public.'+$slug+'.plugin')
}
$outDir=Join-Path $here 'dist'
if(-not (Test-Path -LiteralPath $outDir)){$null=New-Item -Path $outDir -ItemType Directory}
$out=Join-Path $outDir 'AppleMusicStyle-for-NetEase-Setup-win-x64.exe'
if(Test-Path -LiteralPath $out){throw 'dist output already exists; build in a fresh staging directory.'}
$wpf=Join-Path $framework 'WPF'
$refs='System.dll','System.Core.dll','System.IO.Compression.dll','System.Web.Extensions.dll','System.Xaml.dll','System.Xml.dll'
$options=@('/nologo','/target:winexe','/platform:x64','/optimize+','/debug-','/codepage:65001',"/out:$out")
foreach($ref in $refs){$options+=('/reference:'+(Join-Path $framework $ref))}
foreach($ref in 'PresentationFramework.dll','PresentationCore.dll','WindowsBase.dll'){$options+=('/reference:'+(Join-Path $wpf $ref))}
$options+=('/win32manifest:'+(Join-Path $source 'setup.manifest'))
$options+=('/resource:'+(Join-Path $source 'OneClick.xaml')+',Public.Setup.xaml')
$options+=$assetArgs
foreach($f in 'Detection.cs','UpgradeInstaller.cs','Ui.cs','UpgradeVerify.cs','AssemblyInfo.cs','Release.cs'){$options+=(Join-Path $source $f)}
& $csc @options
if($LASTEXITCODE -ne 0){throw 'C# compilation failed'}
Get-FileHash -Algorithm SHA256 -LiteralPath $out
