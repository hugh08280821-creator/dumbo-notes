// The laptop's own certificate authority. Its certificate (ca.crt) is installed and trusted
// once on the iPad/iPhone; the server certificate it signs covers the laptop's current
// addresses and is re-made automatically when they change.
import forge from 'node-forge';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CERT_DIR, log } from './config.ts';

const pki = forge.pki;

function serial() {
  return '01' + forge.util.bytesToHex(forge.random.getBytesSync(15));
}

function days(n: number) {
  return new Date(Date.now() + n * 86_400_000);
}

interface Ca {
  key: forge.pki.rsa.PrivateKey;
  cert: forge.pki.Certificate;
  pem: string;
}

function loadOrMakeCa(): Ca {
  const keyFile = path.join(CERT_DIR, 'ca.key');
  const certFile = path.join(CERT_DIR, 'ca.crt');
  if (existsSync(keyFile) && existsSync(certFile)) {
    const pem = readFileSync(certFile, 'utf8');
    return { key: pki.privateKeyFromPem(readFileSync(keyFile, 'utf8')), cert: pki.certificateFromPem(pem), pem };
  }
  log('새 인증 기관(CA) 만드는 중…');
  const keys = pki.rsa.generateKeyPair(2048);
  const cert = pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = serial();
  cert.validity.notBefore = days(-1);
  cert.validity.notAfter = days(3650);
  const name = [
    { name: 'commonName', value: `Dumbo Notes (${os.hostname()})` },
    { name: 'organizationName', value: 'Dumbo Notes' },
  ];
  cert.setSubject(name);
  cert.setIssuer(name);
  cert.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const pem = pki.certificateToPem(cert);
  writeFileSync(keyFile, pki.privateKeyToPem(keys.privateKey));
  writeFileSync(certFile, pem);
  return { key: keys.privateKey, cert, pem };
}

export interface ServerCert {
  key: string;
  cert: string;
  caPem: string;
}

/** Server certificate for these names; re-used while it still covers them and is not near expiry. */
export function ensureCerts(ips: string[]): ServerCert {
  mkdirSync(CERT_DIR, { recursive: true });
  const ca = loadOrMakeCa();
  const host = os.hostname();
  const dns = [...new Set([host, `${host}.local`, 'localhost'])];
  const allIps = [...new Set(['127.0.0.1', ...ips])];
  const want = JSON.stringify({ dns, ips: allIps.slice().sort() });
  const keyFile = path.join(CERT_DIR, 'server.key');
  const certFile = path.join(CERT_DIR, 'server.crt');
  const metaFile = path.join(CERT_DIR, 'server.json');
  if (existsSync(keyFile) && existsSync(certFile) && existsSync(metaFile)) {
    const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as { names: string; until: number };
    if (meta.names === want && meta.until > Date.now() + 30 * 86_400_000) {
      return { key: readFileSync(keyFile, 'utf8'), cert: readFileSync(certFile, 'utf8'), caPem: ca.pem };
    }
  }
  log('서버 인증서 만드는 중…', dns.join(', '), allIps.join(', '));
  const keys = pki.rsa.generateKeyPair(2048);
  const cert = pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = serial();
  cert.validity.notBefore = days(-1);
  cert.validity.notAfter = days(800); // Apple: TLS server certificates at most 825 days
  cert.setSubject([{ name: 'commonName', value: host }]);
  cert.setIssuer(ca.cert.subject.attributes);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    {
      name: 'subjectAltName',
      altNames: [...dns.map((value) => ({ type: 2, value })), ...allIps.map((ip) => ({ type: 7, ip }))],
    },
    { name: 'subjectKeyIdentifier' },
    { name: 'authorityKeyIdentifier', keyIdentifier: ca.cert.generateSubjectKeyIdentifier().getBytes() },
  ]);
  cert.sign(ca.key, forge.md.sha256.create());
  const out = { key: pki.privateKeyToPem(keys.privateKey), cert: pki.certificateToPem(cert) + ca.pem, caPem: ca.pem };
  writeFileSync(keyFile, out.key);
  writeFileSync(certFile, out.cert);
  writeFileSync(metaFile, JSON.stringify({ names: want, until: cert.validity.notAfter.getTime() }));
  return out;
}
