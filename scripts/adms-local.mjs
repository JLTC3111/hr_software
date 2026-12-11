import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import cdata from '../api/adms/cdata.js';
import devicecmd from '../api/adms/devicecmd.js';
import getrequest from '../api/adms/getrequest.js';
import ping from '../api/adms/ping.js';

const { rewrites } = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
const functions = new Map([
  ['/api/adms/cdata', cdata],
  ['/api/adms/getrequest', getrequest],
  ['/api/adms/devicecmd', devicecmd],
  ['/api/adms/ping', ping],
]);

export function createAdmsLocalServer() {
  return createServer((request, response) => {
    const pathname = request.url.split('?')[0];
    const destination = rewrites.find(route => route.source === pathname)?.destination ?? pathname;
    const handler = functions.get(destination);
    if (handler) return handler(request, response);
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end('Not found');
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.ADMS_MODE !== 'local') throw new Error('Set ADMS_MODE=local for the loopback server');
  const port = Number(process.env.ADMS_LOCAL_PORT ?? 4198);
  createAdmsLocalServer().listen(port, '127.0.0.1', () => {
    console.log(`ADMS listening on http://127.0.0.1:${port}`);
  });
}
