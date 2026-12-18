# Build test-only fixture using exact previous public plugin inputs.
param(
    [Parameter(Mandatory=$true)][string]$PreviousInputs,
    [string]$ReleaseRoot=(Split-Path -Parent $PSScriptRoot)
)
$ErrorActionPreference='Stop'
$root=(Resolve-Path -LiteralPath $ReleaseRoot).Path
$old=(Resolve-Path -LiteralPath $PreviousInputs).Path
$known=[ordered]@{
  AppleMusicShell='58339fbffa0f457361655a5849c972f590907dba29a6ead7d602a714bd17993f'
  AppleMusicShellLyrics='b2c232e2efc8498a72e8a105f315dc75894d1d8e9184eb77bc1e9653108e3fd8'
}
$oldResources=@()
foreach($slug in $known.Keys){
  $oldPath=Join-Path $old ($slug+'.plugin')
  if((Get-FileHash -LiteralPath $oldPath -Algorithm SHA256).Hash -ne $known[$slug]){throw "Not the exact prior public plugin: $slug"}
  $oldResources+=('/resource:'+$oldPath+',Synthetic.Previous.'+$slug)
}
$tmp=Join-Path ([IO.Path]::GetTempPath()) ('AMS-Upgrade-CI-'+[guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path $tmp
$work=Join-Path $tmp 'fixture'
$null=New-Item -ItemType Directory -Path $work,(Join-Path $work 'src'),(Join-Path $work 'Inputs')
foreach($p in 'Detection.cs','UpgradeInstaller.cs','Ui.cs','UpgradeVerify.cs','AssemblyInfo.cs','Release.cs','OneClick.xaml','setup.manifest'){
  Copy-Item -LiteralPath (Join-Path $root "src\$p") -Destination (Join-Path $work "src\$p")
}
foreach($slug in $known.Keys){
  Copy-Item -LiteralPath (Join-Path $root ("Inputs\"+$slug+'.plugin')) -Destination (Join-Path $work ("Inputs\"+$slug+'.plugin'))
}
$script=[IO.File]::ReadAllText((Join-Path $root 'Build.ps1'))
$patch='$options+=$assetArgs'
if(!$script.Contains($patch)){throw 'Cannot prepare test-only compiler options'}
$source=($oldResources|ForEach-Object { "'" + $_.Replace("'","''") + "'" }) -join ','
$script=$script.Replace($patch,($patch+'`r`n'+'$options+="/define:TEST_UPGRADE"'+ '`r`n'+'$options+=@('+$source+')').Replace('`r`n', [Environment]::NewLine))
$script=$script.Replace('AppleMusicStyle-for-NetEase-Setup-win-x64.exe','TEST-ONLY-AppleMusicStyle-PairMigration.exe')
$copy=Join-Path $work 'Build-Fixture.ps1'
[IO.File]::WriteAllText($copy,$script,[Text.UTF8Encoding]::new($false))
& $copy | Out-Null
$info=[Diagnostics.ProcessStartInfo]::new((Join-Path $work 'dist\TEST-ONLY-AppleMusicStyle-PairMigration.exe'),'--verify')
$info.UseShellExecute=$false;$info.CreateNoWindow=$true;$info.WindowStyle='Hidden';$info.RedirectStandardOutput=$true;$info.RedirectStandardError=$true
$p=[Diagnostics.Process]::Start($info)
if(!$p.WaitForExit(60000)){throw 'Fixture timed out'}
$out=$p.StandardOutput.ReadToEnd();$errText=$p.StandardError.ReadToEnd()
if($p.ExitCode -ne 0 -or $errText -or $out -notmatch 'PASS: exact previous public v0.1.0 artifacts'){throw "Fixture failed: $errText $out"}
$out
# Test-only compiler artifacts intentionally remain outside the release output tree.
