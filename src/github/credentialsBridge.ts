import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as net from 'node:net';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { GitRunOptions } from '../git/cli';
export async function withGithubCredentials<T>(token: string,helper: string,storage: string,operation: (args: string[],options: GitRunOptions) => Promise<T>,repositoryUrl?: string): Promise<T> {
  const scope = repositoryUrl ? new URL(repositoryUrl) : undefined;
  if (scope && (scope.origin !== 'https://github.com' || scope.username || scope.password || !/^\/[\w.-]+\/[\w.-]+\.git$/.test(scope.pathname))) throw new Error('GitHub 凭据范围无效。');
  const nonce = randomBytes(32).toString('hex');
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => {
    sockets.add(socket); socket.setTimeout(10000,() => socket.destroy());
    socket.on('close',() => sockets.delete(socket));
    let data = '';
    socket.on('data',chunk => {
      data += chunk.toString('utf8');
      if (data.length > 16384) { socket.destroy(); return; }
      if (!data.includes('\n')) return;
      try {
        const value = JSON.parse(data.trim()) as {nonce: string; prompt: string};
        if (typeof value.nonce !== 'string' || value.nonce.length !== nonce.length
          || !timingSafeEqual(Buffer.from(value.nonce),Buffer.from(nonce))) throw new Error();
        const urlText = /'(https:\/\/[^']+)'/.exec(value.prompt)?.[1];
        if (!urlText) throw new Error();
        const url = new URL(urlText);
        if (url.origin !== 'https://github.com' || (scope && url.pathname !== scope.pathname)) throw new Error();
        const answer = /^Username/i.test(value.prompt) ? 'x-access-token' : /^Password/i.test(value.prompt) ? token : '';
        socket.end(JSON.stringify({answer}));
      } catch { socket.end('{}'); }
    });
  });
  await new Promise<void>((resolve,reject) => { server.once('error',reject); server.listen(0,'127.0.0.1',resolve); });
  const address = server.address() as net.AddressInfo;
  const wrapper = path.join(storage,`askpass-${nonce.slice(0,16)}${process.platform === 'win32' ? '.cmd' : '.sh'}`);
  const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  const content = process.platform === 'win32' ? `@"${process.execPath}" "${helper}" %*\r\n` : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(helper)} "$@"\n`;
  try {
    await fs.mkdir(storage,{recursive:true,mode:0o700});
    await fs.writeFile(wrapper,content,{flag:'wx',mode:0o700});
    return await operation(['-c','credential.helper=','-c','credential.useHttpPath=true','-c',`core.askPass=${wrapper}`],{env:{
      GIT_ASKPASS:wrapper,GIT_GUI_CREDENTIAL_PORT:String(address.port),GIT_GUI_CREDENTIAL_NONCE:nonce,
      ELECTRON_RUN_AS_NODE:'1',GIT_TERMINAL_PROMPT:'0',
    }});
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.unlink(wrapper).catch(() => {});
  }
}
