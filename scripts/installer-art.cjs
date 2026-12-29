// Wrapper invoking scripts/installer-art.py (Pillow pixel-art 3D planet + satellites renderer).
const { spawnSync } = require('child_process')
const { existsSync } = require('fs')
const { join } = require('path')

const script = join(__dirname, 'installer-art.py')
const venvPy = join(__dirname, '..', 'voice', '.venv', 'Scripts', 'python.exe')
const py = existsSync(venvPy) ? venvPy : 'python'
const res = spawnSync(py, [script], { stdio: 'inherit' })
process.exit(res.status ?? 1)
