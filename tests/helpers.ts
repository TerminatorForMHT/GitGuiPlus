import { spawn } from 'node:child_process';

export function runGit(
  args: string[],
  cwd: string,
  allowedExitCodes: readonly number[] = [0],
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(Buffer.from(chunk)));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(Buffer.from(chunk)));
    child.once('error', reject);
    child.once('close', (code) => {
      const output = Buffer.concat(stdout).toString('utf8');
      if (code !== null && allowedExitCodes.includes(code)) {
        resolve(output);
        return;
      }
      reject(new Error(`git ${args.join(' ')} exited with ${code}: ${Buffer.concat(stderr).toString('utf8')}`));
    });
  });
}
