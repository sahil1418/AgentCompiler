import { spawn, type ChildProcess } from 'node:child_process';

// `npm run dev`: runs the API (with the in-process worker) and the Vite dev server together.
// Written as a tiny script instead of adding a dependency such as `concurrently`.
const children: ChildProcess[] = [
  spawn('npx', ['tsx', 'watch', 'src/server/index.ts'], { stdio: 'inherit', shell: true }),
  spawn('npx', ['vite'], { stdio: 'inherit', shell: true }),
];

function stopAll(): void {
  for (const child of children) child.kill();
}

for (const child of children) {
  child.on('exit', (code) => {
    // If either one stops, stop the other too, so nothing is left running in the background.
    stopAll();
    process.exit(code ?? 0);
  });
}
process.on('SIGINT', stopAll);
process.on('SIGTERM', stopAll);
