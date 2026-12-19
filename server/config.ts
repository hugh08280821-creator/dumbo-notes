// Where the server keeps its settings and bookkeeping (never inside the repo):
//   ~/.dumbo-notes/config.json  root folder, connection code, ports
//   ~/.dumbo-notes/state.json   library + which file belongs to which lecture
//   ~/.dumbo-notes/img/         pictures placed on pages
//   ~/.dumbo-notes/certs/       the laptop's own certificate authority + server certificate
// The lecture files themselves live under `root`: <root>\<학기>\<과목>\<N주차>\<강의>.pdf
// (DUMBO_HOME points somewhere else, for trying things out without touching the real setup.)
import { randomInt } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOME = process.env.DUMBO_HOME || path.join(os.homedir(), '.dumbo-notes');
export const IMG_DIR = path.join(HOME, 'img');
export const CERT_DIR = path.join(HOME, 'certs');
export const STATE_FILE = path.join(HOME, 'state.json');
const CONFIG_FILE = path.join(HOME, 'config.json');
const LOG_FILE = path.join(HOME, 'server.log');

export interface Config {
  root: string;
  code: string; // connection code typed once on the iPad
  httpPort: number; // setup page, certificate download, laptop viewer
  httpsPort: number; // sync API for the iPad / iPhone
  studyOs: string; // the study-os folder (engine + built course apps in dist/)
}

/** Easy to read and type: no 0/O, 1/I/L. */
function newCode(): string {
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const part = () => Array.from({ length: 4 }, () => abc[randomInt(abc.length)]).join('');
  return `${part()}-${part()}`;
}

export function loadConfig(): Config {
  mkdirSync(HOME, { recursive: true });
  mkdirSync(IMG_DIR, { recursive: true });
  let c: Partial<Config> = {};
  if (existsSync(CONFIG_FILE)) c = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
  const full: Config = {
    root: c.root ?? path.join(os.homedir(), 'Documents', 'Dumbo Notes'),
    code: c.code ?? newCode(),
    httpPort: c.httpPort ?? 8764,
    httpsPort: c.httpsPort ?? 8765,
    studyOs: c.studyOs ?? path.join(os.homedir(), 'Desktop', '3-2', 'study-os'),
  };
  if (JSON.stringify(full) !== JSON.stringify(c)) saveConfig(full);
  return full;
}

export function saveConfig(c: Config) {
  writeFileSync(CONFIG_FILE, JSON.stringify(c, null, 2));
}

export function log(...parts: unknown[]) {
  const line = `[${new Date().toLocaleString('ko-KR')}] ${parts.map((p) => (p instanceof Error ? p.stack ?? p.message : String(p))).join(' ')}`;
  console.log(line);
  try {
    appendFileSync(LOG_FILE, line + '\n');
  } catch {
    /* logging must never stop the server */
  }
}

/** IPv4 addresses on the home network (not loopback, not link-local). */
export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) out.push(a.address);
    }
  }
  return out;
}
