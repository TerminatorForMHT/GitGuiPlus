import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';

export interface GitRunOptions {
  input?: Buffer | string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  maxBytes?: number;
  progress?: (text: string) => void;
}

export class GitCliError extends Error {
  readonly exitCode: number | null;

  constructor(commandSummary: string, exitCode: number | null, detail?: string, readonly code?: string) {
    const suffix = detail ? ` ${detail}` : '';
    const status = exitCode === null ? '无法启动' : `退出码 ${exitCode}`;
    super(`Git 命令 ${commandSummary} 失败（${status}）。${suffix}`);
    this.name = 'GitCliError';
    this.exitCode = exitCode;
  }
}

function commandSummary(args: readonly string[]): string {
  const subcommand = args[0];
  return typeof subcommand === 'string' && /^[a-z][a-z0-9-]*$/.test(subcommand)
    ? `git ${subcommand}`
    : 'git';
}

function safeStderrDetail(stderr: Buffer): string | undefined {
  const text = stderr.toString('utf8');
  if (/not a git repository/i.test(text)) {
    return '目标目录不是 Git 仓库。';
  }
  if (/unknown revision|bad revision|bad object|invalid object name|ambiguous argument/i.test(text)) {
    return '指定的 Git 引用或对象无效。';
  }
  if (/no such ref|does not exist/i.test(text)) {
    return '指定的 Git 引用或对象不存在。';
  }
  if (/authentication failed|could not read Username|permission denied|access denied/i.test(text)) return '认证失败，请检查账户、SSH 密钥或凭据管理器。';
  if (/non-fast-forward|fetch first|rejected/i.test(text)) return '远程拒绝更新，请先获取并检查分叉；不会自动强制推送。';
  if (/conflict|unmerged|resolve your current index/i.test(text)) return '存在冲突，请检查文件并完成或中止当前操作。';
  if (/hook|gpg failed|signing failed/i.test(text)) return 'Git hook 或提交签名失败，未绕过检查。';
  if (/could not resolve host|unable to access|connection|timed out/i.test(text)) return '网络连接失败，请检查网络和远程地址。';
  return undefined;
}

export class GitCli {
  private readonly executable: string | (() => string);

  constructor(executable: string | (() => string) = 'git') {
    this.executable = executable;
  }

  async runText(args: string[], cwd: string, options: GitRunOptions = {}): Promise<string> {
    const output = await this.runBuffer(args, cwd, options);
    return output.toString('utf8');
  }

  async runBuffer(args: string[], cwd: string, options: GitRunOptions = {}): Promise<Buffer> {
    try {
      if (!(await fs.stat(cwd)).isDirectory()) throw Object.assign(new Error(),{code:'ENOTDIR'});
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN';
      throw new GitCliError(commandSummary(args),null,`工作区 cwd 不可用，请检查宿主与仓库目录。系统错误代码：${code}。`,code);
    }
    const executable = typeof this.executable === 'function' ? this.executable() : this.executable;
    return new Promise((resolve, reject) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(executable, args, {
          cwd,
          shell: false,
          windowsHide: true,
          stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...options.env },
          signal: options.signal,
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        reject(new GitCliError(commandSummary(args), null, code ? `启动失败，系统错误代码：${code}。` : undefined, code));
        return;
      }

      if (options.input !== undefined) {
        child.stdin!.on('error', () => { /* 子进程提前退出时以退出码报告。 */ });
        child.stdin!.end(options.input);
      }
      let total = 0;
      let exceeded = false;
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let settled = false;

      child.stdout!.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > (options.maxBytes ?? 32 * 1024 * 1024)) { exceeded = true; child.kill(); return; }
        stdout.push(Buffer.from(chunk));
      });
      child.stderr!.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > (options.maxBytes ?? 32 * 1024 * 1024)) { exceeded = true; child.kill(); return; }
        stderr.push(Buffer.from(chunk));
        options.progress?.(chunk.toString('utf8').replace(/https?:\/\/\S+/g, '[远程地址]'));
      });

      child.once('error', (error: NodeJS.ErrnoException) => {
        if (settled) {
          return;
        }
        // 取消时等待子进程 close 后才释放仓库写入守卫。
        if (error.code === 'ABORT_ERR') return;
        settled = true;
        const detail = error.code && /^[A-Z0-9_]+$/.test(error.code)
          ? `cwd 启动前检查通过，但 Git 启动失败；可能是可执行文件、启动依赖或目录在检查后变化，无法确定单一来源。系统错误代码：${error.code}。`
          : undefined;
        reject(new GitCliError(commandSummary(args), null, detail, error.code));
      });

      child.once('close', (code) => {
        if (settled) {
          return;
        }
        settled = true;
        if (exceeded) { reject(new Error('Git 输出超过安全预算，操作已停止，请检查实际状态。')); return; }
        if (options.signal?.aborted) { reject(new Error('操作已取消，请检查实际本地及远程状态。')); return; }
        if (code === 0) {
          resolve(Buffer.concat(stdout));
          return;
        }
        reject(new GitCliError(
          commandSummary(args),
          code,
          safeStderrDetail(Buffer.concat(stderr)),
        ));
      });
    });
  }
}
