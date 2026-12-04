import { spawn } from 'node:child_process';

export class GitCliError extends Error {
  readonly exitCode: number | null;

  constructor(commandSummary: string, exitCode: number | null, detail?: string) {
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
  return undefined;
}

export class GitCli {
  private readonly executable: string;

  constructor(executable = 'git') {
    this.executable = executable;
  }

  async runText(args: string[], cwd: string): Promise<string> {
    const output = await this.runBuffer(args, cwd);
    return output.toString('utf8');
  }

  runBuffer(args: string[], cwd: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(this.executable, args, {
          cwd,
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch {
        reject(new GitCliError(commandSummary(args), null));
        return;
      }

      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let settled = false;

      child.stdout!.on('data', (chunk: Buffer) => {
        stdout.push(Buffer.from(chunk));
      });
      child.stderr!.on('data', (chunk: Buffer) => {
        stderr.push(Buffer.from(chunk));
      });

      child.once('error', (error: NodeJS.ErrnoException) => {
        if (settled) {
          return;
        }
        settled = true;
        const detail = error.code && /^[A-Z0-9_]+$/.test(error.code)
          ? `系统错误代码：${error.code}。`
          : undefined;
        reject(new GitCliError(commandSummary(args), null, detail));
      });

      child.once('close', (code) => {
        if (settled) {
          return;
        }
        settled = true;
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
