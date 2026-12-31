import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

/**
 * Where a finished video goes. Coda only records the address the runner reports, so storage is your choice:
 *  - OUTPUT_COMMAND: a command you control (rclone, aws s3 cp, curl -T ...). It receives CODA_OUTPUT_FILE, CODA_PROJECT,
 *    CODA_JOB and CODA_KIND in its environment and prints the public URL as its last line of output.
 *  - otherwise the file is kept in OUT_DIR and reported as a file:// address (only meaningful on that machine).
 */
export async function deliver({ file, projectId, jobId, kind }, { outDir = './out', command } = {}) {
  if (command) {
    const out = await new Promise((resolve, reject) => {
      const p = spawn('sh', ['-c', command], { env: { ...process.env, CODA_OUTPUT_FILE: file, CODA_PROJECT: projectId, CODA_JOB: jobId, CODA_KIND: kind }, stdio: ['ignore', 'pipe', 'inherit'] });
      let buf = '';
      p.stdout.on('data', (d) => (buf += d));
      p.on('error', reject);
      p.on('close', (code) => (code === 0 ? resolve(buf) : reject(new Error(`OUTPUT_COMMAND exited with ${code}`))));
    });
    const url = out.trim().split('\n').pop()?.trim();
    if (!url) throw new Error('OUTPUT_COMMAND printed no URL');
    return url;
  }
  mkdirSync(outDir, { recursive: true });
  const dest = path.resolve(outDir, `${projectId}-${jobId}-${kind}.mp4`);
  copyFileSync(file, dest);
  return `file://${dest}`;
}
