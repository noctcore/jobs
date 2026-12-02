import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:tls';

/**
 * A TLS front for the plain test Redis, with a throwaway private CA, so the
 * integration suite proves a private CA, a client certificate and a server name
 * reach every connection without a certificate-aware Redis image.
 *
 * Keys are generated with the `openssl` binary at test time; nothing secret is
 * committed. The proxy demands a client certificate signed by the CA.
 */
export interface TlsFront {
  /** `rediss://localhost:<port>`: the name the server certificate is valid for. */
  readonly url: string;
  readonly port: number;
  readonly ca: string;
  /** A client certificate and key signed by the CA. */
  readonly client: { readonly cert: string; readonly key: string };
  /** A CA that signed nothing here, for the "wrong CA" case. */
  readonly strangerCa: string;
  stop(): Promise<void>;
}

/** True when the `openssl` binary can be run. */
export function hasOpenssl(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });

    return true;
  } catch {
    return false;
  }
}

function openssl(cwd: string, ...args: string[]): void {
  execFileSync('openssl', args, { cwd, stdio: 'ignore' });
}

function makeCa(dir: string, name: string): void {
  openssl(
    dir,
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '2',
    '-subj',
    `/CN=${name}`,
    '-keyout',
    `${name}.key`,
    '-out',
    `${name}.crt`,
  );
}

function makeLeaf(dir: string, name: string, cn: string, san: string, extUsage: string): void {
  openssl(
    dir,
    'req',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-subj',
    `/CN=${cn}`,
    '-keyout',
    `${name}.key`,
    '-out',
    `${name}.csr`,
  );

  writeFileSync(
    join(dir, `${name}.ext`),
    `subjectAltName=${san}\nextendedKeyUsage=${extUsage}\nbasicConstraints=CA:FALSE\n`,
  );

  openssl(
    dir,
    'x509',
    '-req',
    '-in',
    `${name}.csr`,
    '-CA',
    'ca.crt',
    '-CAkey',
    'ca.key',
    '-CAcreateserial',
    '-days',
    '2',
    '-extfile',
    `${name}.ext`,
    '-out',
    `${name}.crt`,
  );
}

export async function startTlsFront(target: URL): Promise<TlsFront> {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-tls-'));

  makeCa(dir, 'ca');
  makeCa(dir, 'stranger');
  makeLeaf(dir, 'server', 'localhost', 'DNS:localhost,IP:127.0.0.1', 'serverAuth');
  makeLeaf(dir, 'client', 'jobs-client', 'DNS:jobs-client', 'clientAuth');

  const read = (file: string): string => readFileSync(join(dir, file), 'utf8');

  const server: Server = createServer(
    {
      key: read('server.key'),
      cert: read('server.crt'),
      ca: read('ca.crt'),
      requestCert: true,
      rejectUnauthorized: true,
    },
    (client) => {
      const upstream = connect(Number(target.port), target.hostname);

      for (const socket of [client, upstream]) socket.on('error', () => socket.destroy());

      client.on('close', () => upstream.destroy());
      upstream.on('close', () => client.destroy());
      client.pipe(upstream).pipe(client);
    },
  );

  // A client the handshake refused emits this; the test asserts on the client side.
  server.on('tlsClientError', () => undefined);

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  const { port } = server.address() as AddressInfo;

  return {
    url: `rediss://localhost:${port}`,
    port,
    ca: read('ca.crt'),
    client: { cert: read('client.crt'), key: read('client.key') },
    strangerCa: read('stranger.crt'),
    stop: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
