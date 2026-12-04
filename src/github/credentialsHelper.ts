import * as net from 'node:net';
const port = Number(process.env.GIT_GUI_CREDENTIAL_PORT);
const nonce = process.env.GIT_GUI_CREDENTIAL_NONCE;
if (!Number.isInteger(port) || port < 1 || port > 65535 || !nonce) process.exit(1);
const socket = net.connect(port,'127.0.0.1');
let data = '';
const timer = setTimeout(() => { socket.destroy(); process.exitCode = 1; },10000);
socket.on('connect', () => socket.write(JSON.stringify({nonce,prompt:process.argv.slice(2).join(' ')})+'\n'));
socket.on('data', chunk => { data += chunk.toString('utf8'); if (data.length > 65536) socket.destroy(); });
socket.on('error', () => { clearTimeout(timer); process.exitCode = 1; });
socket.on('end', () => {
  clearTimeout(timer);
  try { const response = JSON.parse(data) as {answer?: string}; if (!response.answer) throw new Error(); process.stdout.write(response.answer+'\n'); }
  catch { process.exitCode = 1; }
});
