# SPDX-License-Identifier: GPL-3.0-only
import hashlib
import json
from pathlib import Path
import zipfile

base = Path(__file__).resolve().parent.parent
items = json.loads((base / 'licenses/runtime-dependencies.json').read_text())
runtime_files = ['manifest.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'licenses/Apache-2.0-full.txt', 'licenses/runtime-dependencies.json']
runtime_files += ['vendor/amll-mesh/LICENSE', 'vendor/amll-mesh/NOTICE.md']
runtime_files += [f'licenses/{item["file"]}' for item in items]
payload = {name: (base / name).read_bytes() for name in runtime_files}
payload['ams-lyrics.js'] = (base / 'dist/ams-lyrics.js').read_bytes()
allowed_sources = json.loads((base / 'scripts/source-files.json').read_text())
required = set(runtime_files) | {'package.json', 'package-lock.json', 'scripts/source-files.json', 'src/visuals.ts','src/visual-config.ts','vendor/amll-mesh/src/bg-render/mesh-renderer/index.ts'}
assert required.issubset(allowed_sources)
assert len(set(allowed_sources)) == len(allowed_sources)
for rel in allowed_sources:
    path=Path(rel)
    assert '..' not in path.parts and not path.is_absolute() and not path.name.startswith('.') and all(not (base / Path(*path.parts[:i])).is_symlink() for i in range(1,len(path.parts)+1)), rel
    assert (base / path).is_file(), rel
source_out = base / 'dist/AppleMusicShellLyrics-source.zip'
with zipfile.ZipFile(source_out,'w',compression=zipfile.ZIP_DEFLATED,compresslevel=9) as outsrc:
    for rel in sorted(allowed_sources):
        e=zipfile.ZipInfo(rel, (2024,2,21,0,0,0));e.compress_type=zipfile.ZIP_DEFLATED;e.external_attr=0o100644 << 16
        outsrc.writestr(e,(base / rel).read_bytes(),compresslevel=9)
with zipfile.ZipFile(source_out) as verify:
    assert verify.testzip() is None and set(verify.namelist()) == set(allowed_sources)
payload['corresponding-source.zip'] = source_out.read_bytes()
out = base / 'dist/AppleMusicShellLyrics.plugin'
with zipfile.ZipFile(out, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as f:
    for name, data in sorted(payload.items()):
        entry = zipfile.ZipInfo(name, (2024, 2, 21, 0, 0, 0))
        entry.compress_type = zipfile.ZIP_DEFLATED
        entry.external_attr = 0o100644 << 16
        f.writestr(entry, data, compresslevel=9)
with zipfile.ZipFile(out, 'r') as f:
    assert f.testzip() is None
    assert sorted(f.namelist()) == sorted(payload)
    for name, data in payload.items():
        assert f.read(name) == data
print(f'{out.name} {out.stat().st_size} bytes sha256:{hashlib.sha256(out.read_bytes()).hexdigest()}')
