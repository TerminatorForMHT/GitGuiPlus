import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { root } from './demo-repo.mjs';

// 明确传入测试文件，兼容 Node 22 和不展开 glob 的 Windows shell。
const directory = join(root, 'out', 'tests');
const tests = (await readdir(directory)).filter(name => name.endsWith('.test.js')).sort().map(name => join(directory, name));
assert(tests.length > 0, '没有编译后的回归测试。');
const child = spawn(process.execPath, ['--test', ...tests], { cwd: root, stdio: 'inherit' });
child.on('error', error => { console.error(error); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code ?? 1; });
