import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createVSIX, listFiles, PackageManager } from '@vscode/vsce';
import { root, artifactDirectory } from './demo-repo.mjs';
import { expectedPackageFiles, verifyVsix } from './verify-vsix.mjs';

const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const packagePath = join(artifactDirectory, `${manifest.name}-${manifest.version}.vsix`);
await mkdir(artifactDirectory, { recursive: true });
const staging = await mkdtemp(join(artifactDirectory, 'packaging-'));
const candidatePath = join(staging, `${manifest.name}-${manifest.version}.vsix`);
// vsce 自动调用 vscode:prepublish，随后只校验、不发布或修改 Git。
await createVSIX({ cwd: root, packagePath: candidatePath, dependencies: false, skipLicense: true,
  githubBranch: 'main', rewriteRelativeLinks: false, gitTagVersion: false, updatePackageJson: false });
const expected = await expectedPackageFiles();
const listed = await listFiles({ cwd: root, packageManager: PackageManager.None });
assert.deepEqual(new Set(listed), expected, '打包白名单与生产构建不一致。');
await verifyVsix(candidatePath);
// 只有经过校验的候选包才更新交付路径；失败时保留已有交付包。
await copyFile(candidatePath, packagePath);
await verifyVsix(packagePath);
console.log('此包用于本地开发测试；项目本身的分发许可证尚待项目所有者确定。');
