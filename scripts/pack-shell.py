"""Package the already-built public shell using a fixed, explicit input set."""
import zipfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
out = root / "dist" / "AppleMusicShell.plugin"
files = {
    **{name: root / "dist" / name for name in ("am-shell.js", "style.css", "manifest.json")},
    **{name: root / name for name in ("LICENSE", "THIRD_PARTY_NOTICES.md")},
    **{f"LICENSES/{name}.txt": root / "LICENSES" / f"{name}.txt"
       for name in ("Lucide", "Vue-Router", "Vue", "YesPlayMusic")},
}
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
    for name, source in sorted(files.items()):
        info = zipfile.ZipInfo(name, (2020, 1, 1, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = 0o644 << 16
        archive.writestr(info, source.read_bytes())
print(out)
