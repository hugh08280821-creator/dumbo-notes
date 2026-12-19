// Answer the iPad's marked questions by hand, from a Claude Code session on this laptop
// ("질문 답해줘"). Talks to the running server (it owns the files).
//   node qa-cli.ts list                     questions waiting, with the picture/context files to read
//   node qa-cli.ts answer <askId> <file.md>  give the answer (markdown, math as $…$)
//   node qa-cli.ts login                    sign Claude Code in once, so the server can answer by itself
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { loadConfig } from './config.ts';
import { findClaude } from './qa.ts';

const { httpPort } = loadConfig();
const base = `http://localhost:${httpPort}`;
const H = { 'x-dumbo': '1', 'content-type': 'application/json' };
const [cmd, a, b] = process.argv.slice(2);

async function call(path: string, init?: RequestInit) {
  let r: Response;
  try {
    r = await fetch(base + path, { ...init, headers: H });
  } catch {
    console.error(`Dumbo Notes 서버가 꺼져 있어요 (${base}). server\\start-hidden.vbs 로 켜 주세요.`);
    process.exit(1);
  }
  const j = await r.json();
  if (!r.ok) {
    console.error('실패:', j.error ?? r.status);
    process.exit(1);
  }
  return j;
}

if (cmd === 'list') {
  const { pending } = (await call('/qa/list')) as { pending: { askId: string; q: string; dir?: string; context?: string; error?: string }[] };
  if (!pending.length) console.log('답을 기다리는 질문이 없어요.');
  for (const p of pending) {
    console.log(`\n==== ${p.q}  askId=${p.askId}`);
    if (p.error) console.log('준비 실패:', p.error);
    else console.log(`폴더: ${p.dir}\n${p.context}`);
  }
} else if (cmd === 'answer' && a && b) {
  await call('/qa/answer', { method: 'POST', body: JSON.stringify({ askId: a, text: fs.readFileSync(b, 'utf8') }) });
  console.log('저장했어요. 아이패드에서 동기화하면 답 카드가 보여요.');
} else if (cmd === 'login') {
  const claude = await findClaude();
  if (!claude) {
    console.error('Claude Code를 찾지 못했어요. Claude 데스크톱 앱을 설치하거나 Claude Code를 설치해 주세요.');
    process.exit(1);
  }
  console.log('브라우저가 열리면 로그인하세요:', claude);
  spawnSync(claude, ['auth', 'login'], { stdio: 'inherit' });
} else {
  console.log('node qa-cli.ts list | node qa-cli.ts answer <askId> <file.md> | node qa-cli.ts login');
  process.exit(2);
}
