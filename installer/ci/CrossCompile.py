"""Build a Windows x64 .NET 4.8 WPF PE with a verified local .NET SDK and references.

This script does not run the binary, download anything, or publish artifacts.
Release pins remain in src/Release.cs and are checked before compilation.
Use the Windows self-test before calling a release Windows-tested.
"""
import argparse
import hashlib
from pathlib import Path
import re
import subprocess

p=argparse.ArgumentParser()
p.add_argument('--root', type=Path, default=Path(__file__).resolve().parent.parent)
p.add_argument('--sdk', type=Path, required=True, help='Exact SDK installation root with bin layouts provided by Microsoft')
p.add_argument('--net48', type=Path, required=True, help='The .NET 4.8 reference directory from a verified Microsoft nupkg')
p.add_argument('--dest', type=Path, required=True, help='New destination EXE filename; never overwritten')
a=p.parse_args()
root=a.root.resolve()
src=root/'src'
dist=a.dest.resolve()
if dist.exists(): raise SystemExit('Output already exists; refuses to overwrite.')
refs=a.net48.resolve()
sdk=a.sdk.resolve()
options=['/nologo','/nostdlib+','/target:winexe','/platform:x64','/langversion:5','/deterministic+','/optimize+','/debug-','/codepage:65001','/out:'+str(dist)]
pins=(src/'Release.cs').read_text(encoding='utf-8')
for slug, symbol in [('AppleMusicShell','PluginHash'),('AppleMusicShellLyrics','LyricsHash')]:
    m=re.search(r'const string '+symbol+r'="([a-f0-9]{64})";',pins)
    f=root/'Inputs'/(slug+'.plugin')
    if not m or hashlib.sha256(f.read_bytes()).hexdigest()!=m.group(1):raise SystemExit(f'Unexpected {slug} build input.')
    options.append(f'/resource:{f},Public.{slug}.plugin')
for ref in 'mscorlib System System.Core System.IO.Compression System.Web.Extensions System.Xaml System.Xml PresentationFramework PresentationCore WindowsBase'.split():
    options.append('/reference:'+str(refs/(ref+'.dll')))
options += ['/win32manifest:'+str(src/'setup.manifest'),'/resource:'+str(src/'OneClick.xaml')+',Public.Setup.xaml']
options += [str(src/f) for f in 'Detection.cs UpgradeInstaller.cs Ui.cs UpgradeVerify.cs AssemblyInfo.cs Release.cs'.split()]
compilers=list(sdk.glob('sdk/*/Roslyn/bincore/csc.dll'))
if len(compilers)!=1:raise SystemExit('Exactly one SDK install expected.')
dist.parent.mkdir(parents=True,exist_ok=True)
subprocess.run([str(sdk/'dotnet'),str(compilers[0]),*options],check=True)
print(hashlib.sha256(dist.read_bytes()).hexdigest()+'  '+dist.name)
