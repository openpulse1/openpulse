#!/usr/bin/env python3
"""Package a completed standalone build without developer configuration."""
import argparse
import json
import zipfile
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('checkout', type=Path)
parser.add_argument('archive', type=Path)
args = parser.parse_args()
checkout = args.checkout.resolve()
standalone = checkout / '.next/standalone'
if not (standalone / 'server.js').is_file():
    raise SystemExit('Standalone server missing: build with OPENPULSE_AZURE_BACKEND=true first')
if not (standalone / 'node_modules/next/package.json').is_file():
    raise SystemExit('Traced runtime dependencies missing')
if (standalone / 'node_modules').is_symlink():
    raise SystemExit('Dependency directory is external: rebuild with a real node_modules directory')
archive = args.archive.resolve()
if archive.is_relative_to(checkout):
    raise SystemExit('Archive must be outside the checkout')
if archive.exists():
    raise SystemExit('Refusing to overwrite an existing release artifact')
files = {}
for base, prefix in [(standalone, ''), (checkout / '.next/static', '.next/static'), (checkout / 'public', 'public')]:
    if not base.exists():
        continue
    for file in sorted(base.rglob('*')):
        if file.is_symlink() and file.is_dir():
            raise SystemExit('Unexpected directory symlink in build output')
        if not file.is_file():
            continue
        relative = file.relative_to(base)
        if any(part.startswith('.env') or part in {'.git', '.aws', '.azure', '.vercel', '.next/cache'} for part in relative.parts):
            raise SystemExit('Unexpected private configuration in build output')
        name = str(Path(prefix) / relative)
        if name in files:
            raise SystemExit('Artifact file collision')
        files[name] = file
manifest = {'format': 1, 'runtime': 'node22', 'files': len(files), 'startup': 'node server.js'}
with zipfile.ZipFile(archive, 'x', compression=zipfile.ZIP_DEFLATED) as output:
    for name, file in files.items():
        output.write(file, name)
    output.writestr('release-manifest.json', json.dumps(manifest))
print(json.dumps({'archive': str(archive), 'files': len(files), 'bytes': archive.stat().st_size}))
