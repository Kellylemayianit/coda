import { spawn } from 'node:child_process';

/** Asks FFmpeg what a file contains. Works with a bare ffmpeg binary (no ffprobe needed). */
export function probe(ffmpeg, file) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ['-hide_banner', '-nostdin', '-i', file], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', () => {
      const dur = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
      resolve({
        hasVideo: /Stream #\S+.*Video:/.test(err.split('\n').filter((l) => !/attached pic/.test(l)).join('\n')),
        hasAudio: /Stream #\S+.*Audio:/.test(err),
        durationSec: dur ? Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]) : undefined,
        unreadable: /Invalid data found|No such file|moov atom not found/.test(err) && !dur,
      });
    });
  });
}
