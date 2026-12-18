from pathlib import Path
import argparse
import json
import subprocess
import tempfile

parser = argparse.ArgumentParser(description='Read PE resource hashes without executing the EXE.')
parser.add_argument('--sdk', type=Path, required=True)
parser.add_argument('exe')
parser.add_argument('shell')
parser.add_argument('lyrics')
args = parser.parse_args()
sdk = args.sdk.resolve()
dot = str(sdk/'dotnet')
script = Path(__file__).resolve()
csc = next(sdk.glob('sdk/*/Roslyn/bincore/csc.dll'))
ref = next(sdk.glob('packs/Microsoft.NETCore.App.Ref/*/ref/net10.0'))
version = next(sdk.glob('shared/Microsoft.NETCore.App/*')).name
with tempfile.TemporaryDirectory(prefix='ams-inspect-') as d:
    program = Path(d)/'Audit.dll'
    subprocess.run([dot,str(csc),'/nologo','/nostdlib+','/target:exe','/out:'+str(program),
        *['/reference:'+str(r) for r in ref.glob('*.dll')],str(script.with_suffix('.cs'))],check=True)
    program.with_suffix('.runtimeconfig.json').write_text(json.dumps({
        'runtimeOptions':{'tfm':'net10.0','framework':{'name':'Microsoft.NETCore.App','version':version}}}))
    subprocess.run([dot,str(program),args.exe,args.shell,args.lyrics],check=True)
