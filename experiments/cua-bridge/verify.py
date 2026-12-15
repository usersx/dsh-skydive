"""Run mock-only contract tests with the installed DSH Desktop bridge and Zod."""
import json
from pathlib import Path
import struct
import subprocess
import tempfile

archive = Path('/Applications/DeepSeek Harness.app/Contents/Resources/app.asar')
tests = Path(__file__).with_name('bridge.test.mjs')
with archive.open('rb') as f, tempfile.TemporaryDirectory() as temp:
    _, header_size, _, length = struct.unpack('<IIII', f.read(16))
    modules = json.loads(f.read(length))['files']['dsh']['files']['node_modules']['files']
    cua = modules['@deepseek-ai']['files']['dsh-cua']['files']

    def read(entry):
        f.seek(8 + header_size + int(entry['offset']))
        return f.read(entry['size'])

    def copy_zod(files, dest):
        for name, entry in files.items():
            if Path(name).name != name or name in ('.', '..'):
                raise ValueError(name)
            if 'files' in entry:
                copy_zod(entry['files'], dest / name)
            elif name == 'package.json' or name.endswith('.js'):
                dest.mkdir(parents=True, exist_ok=True)
                (dest / name).write_bytes(read(entry))

    print('Bundled CUA', json.loads(read(cua['package.json']))['version'], flush=True)
    root = Path(temp)
    copy_zod(modules['zod']['files'], root / 'node_modules' / 'zod')
    (root / 'bridge.mjs').write_bytes(read(cua['lib']['files']['bridge.js']))
    (root / tests.name).write_bytes(tests.read_bytes())
    subprocess.run(['node', '--test', tests.name], cwd=root, check=True)
