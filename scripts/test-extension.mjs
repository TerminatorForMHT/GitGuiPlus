import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath, runTests } from '@vscode/test-electron';
import { newDemo, root, gitEnvironment, artifactDirectory } from './demo-repo.mjs';
import { verifyVsix } from './verify-vsix.mjs';

async function availablePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function main() {
  const env = gitEnvironment();
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
  Object.assign(process.env, env);
  delete process.env.ELECTRON_RUN_AS_NODE;
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.argv.includes('--under-xvfb')) {
    const child = spawn('xvfb-run', ['-a', process.execPath, fileURLToPath(import.meta.url),
      ...process.argv.slice(2), '--under-xvfb'], { stdio: 'inherit', env: process.env });
    child.on('error', error => { console.error(`无法启动 Xvfb：${error.message}`); process.exitCode = 1; });
    child.on('exit', code => { process.exitCode = code ?? 1; });
    return;
  }
  const installed = process.argv.includes('--installed');
  const guiPort = process.argv.includes('--gui') ? await availablePort() : undefined;
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const vscodeVersion = process.env.VSCODE_TEST_VERSION ?? '1.105.0';
  const executable = await downloadAndUnzipVSCode({ version: vscodeVersion, cachePath: join(root, '.vscode-test'), timeout: 120000 });
  const demo = await newDemo();
  await mkdir(join(root, '.vscode-test', 'runs'), { recursive: true });
  const profile = await mkdtemp(join(root, '.vscode-test', 'runs', installed ? 'installed-' : 'development-'));
  const extensionsDir = join(profile, 'extensions');
  const userDataDir = join(profile, 'user-data');
  await mkdir(extensionsDir);
  await mkdir(join(userDataDir, 'User'), { recursive: true });
  await writeFile(join(userDataDir, 'User', 'settings.json'), JSON.stringify({
    'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'extensions.autoUpdate': false,
    'extensions.autoCheckUpdates': false, 'workbench.enableExperiments': false,
    'git.autofetch': false, 'git.confirmSync': false, 'security.workspace.trust.enabled': false,
    'window.dialogStyle': 'custom',
  }, null, 2));
  let developmentPath = root;
  if (installed) {
    const vsix = join(artifactDirectory, `${manifest.name}-${manifest.version}.vsix`);
    await verifyVsix(vsix);
    const [cli, ...cliArgs] = resolveCliArgsFromVSCodeExecutablePath(executable, { reuseMachineInstall: true });
    const install = spawnSync(cli, [...cliArgs, '--user-data-dir', userDataDir,
      '--extensions-dir', extensionsDir, '--no-sandbox', '--install-extension', vsix],
    { stdio: 'inherit', env: gitEnvironment(), timeout: 120000, shell: process.platform === 'win32' });
    if (install.error) throw install.error;
    if (install.status !== 0) throw new Error(`VSIX 安装失败：${install.status}`);
    // 独立测试扩展仅承载官方 extensionTestsPath；被测插件从 VSIX 安装目录加载。
    developmentPath = join(profile, 'test-harness');
    await mkdir(developmentPath);
    await writeFile(join(developmentPath, 'package.json'), JSON.stringify({
      name: 'git-gui-plus-test-harness', publisher: 'local-tests', version: '0.0.0', engines: { vscode: '^1.105.0' },
    }));
  }
  await mkdir(artifactDirectory, { recursive: true });
  const report = join(artifactDirectory, installed ? 'host-installed.report.json' : guiPort ? 'host-gui-development.report.json' : 'host-development.report.json');
  console.log(`真实宿主测试：VS Code ${vscodeVersion}，${installed ? 'VSIX 安装模式' : '开发模式'}\n隔离工作区：${demo.workspace}`);
  const launchArgs = [demo.workspace, '--user-data-dir', userDataDir, '--extensions-dir', extensionsDir,
    '--disable-gpu', '--disable-dev-shm-usage', '--skip-add-to-recently-opened',
    ...(guiPort ? [`--remote-debugging-port=${guiPort}`, '--remote-debugging-address=127.0.0.1'] : [])];
  const extensionTestsEnv = { ...gitEnvironment(),
    GIT_AUTHOR_NAME:'GUI 宿主测试',GIT_AUTHOR_EMAIL:'host@example.invalid',
    GIT_COMMITTER_NAME:'GUI 宿主测试',GIT_COMMITTER_EMAIL:'host@example.invalid',
    GGP_EXPECTED_EXTENSION_ROOT: installed ? extensionsDir : root,
    GGP_EXTENSION_ID: `${manifest.publisher}.${manifest.name}`, GGP_HOST_REPORT: report,
    GGP_FIXTURE_ROOT: demo.destination, GGP_HOST_MODE: installed ? 'installed' : 'development',
    GGP_GUI_PORT: guiPort ? String(guiPort) : '',
  };
  if (guiPort) {
    // 官方 integration 模式禁用 modal prompt；独立测试扩展自动运行同一套件，保留真实确认框。
    const harness = join(profile, 'gui-harness');
    await mkdir(harness);
    await writeFile(join(harness, 'package.json'), JSON.stringify({
      name:'git-gui-plus-gui-harness', publisher:'local-tests', version:'0.0.0',
      engines:{vscode:'^1.105.0'}, activationEvents:['*'],
      main:'./main.cjs',
      extensionDependencies:[`${manifest.publisher}.${manifest.name}`],
    }));
    await writeFile(join(harness,'main.cjs'),`module.exports = require(${JSON.stringify(join(root,'out','extension-tests','suite.js'))});\n`);
    await new Promise((resolve,reject) => {
      const child = spawn(executable,[...launchArgs,'--no-sandbox',
        ...(installed ? [] : [`--extensionDevelopmentPath=${root}`]),
        `--extensionDevelopmentPath=${harness}`],
      {stdio:'inherit',env:{...process.env,...extensionTestsEnv,GGP_GUI_AUTORUN:'1'}});
      const timer = setTimeout(() => {child.kill();reject(new Error('隔离 GUI 宿主超时。'));},300000);
      child.once('error',error => {clearTimeout(timer);reject(error);});
      child.once('exit',code => {clearTimeout(timer);code === 0 ? resolve() : reject(new Error(`GUI 宿主退出：${code}`));});
    });
    const result = JSON.parse(await readFile(`${report}.result.json`,'utf8'));
    if (!result.passed) throw new Error(result.error || 'GUI 套件失败。');
    const details = JSON.parse(await readFile(report,'utf8'));
    for (const item of details.results) console.log(`${item.status === 'passed' ? '通过' : '失败'}：${item.name}`);
  } else {
    await runTests({vscodeExecutablePath:executable,extensionDevelopmentPath:developmentPath,
      extensionTestsPath:join(root,'out','extension-tests','suite.js'),reuseMachineInstall:false,
      launchArgs,extensionTestsEnv});
  }
  console.log(`真实宿主测试完成，报告：${report}`);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
