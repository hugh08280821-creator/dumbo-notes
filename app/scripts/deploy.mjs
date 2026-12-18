// Build the app and publish app/dist to the gh-pages branch (served by GitHub Pages).
// Usage: npm run deploy   (from the app folder)
import { execSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(app, 'dist');
const run = (cmd, cwd = app) => execSync(cmd, { cwd, stdio: 'inherit' });
const out = (cmd, cwd = app) => execSync(cmd, { cwd }).toString().trim();

const remote = out('git remote get-url origin');
const sha = out('git rev-parse --short HEAD');
const name = out('git config user.name');
const email = out('git config user.email');

run('npm run build');
writeFileSync(join(dist, '.nojekyll'), '');
rmSync(join(dist, '.git'), { recursive: true, force: true });
run('git init -q -b gh-pages', dist);
run(`git -c user.name="${name}" -c user.email="${email}" add -A`, dist);
run(`git -c user.name="${name}" -c user.email="${email}" commit -q -m "Deploy ${sha}"`, dist);
run(`git push -q -f "${remote}" gh-pages`, dist);
rmSync(join(dist, '.git'), { recursive: true, force: true });
console.log(`Deployed ${sha} to gh-pages`);
