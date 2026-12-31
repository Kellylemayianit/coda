// Turns a render plan into FFmpeg arguments. Only numbers go into the filter graph (never clip or asset names),
// and file paths are passed as separate arguments (never through a shell), so nothing in a project can inject a command.
const n6 = (x) => String(Math.round(x * 1e6) / 1e6);

export class RenderError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/**
 * @param plan   RenderPlan from coda-edl compilePlan
 * @param files  Map uri -> { path, hasVideo, hasAudio }
 * @returns { args, filter, audioClips }
 */
export function buildCommand(plan, files, outPath) {
  const { width: W, height: H, durationSec: D } = plan;
  const FPS = `${plan.fps.num}/${plan.fps.den}`;
  const preview = plan.quality === 'preview';
  const args = ['-hide_banner', '-nostdin', '-y', '-progress', 'pipe:1', '-nostats'];
  const filters = [`color=c=black:s=${W}x${H}:r=${FPS}:d=${n6(D)},format=yuv420p[b0]`];
  const audioLabels = [];
  let input = 0, cur = 'b0', v = 0, a = 0;

  const addInput = (clip, file) => {
    const k = input++;
    if (clip.kind === 'image') args.push('-loop', '1', '-framerate', FPS, '-t', n6(clip.duration), '-i', file.path);
    else args.push('-ss', n6(clip.srcIn), '-t', n6(clip.duration), '-i', file.path);
    return k;
  };
  const audioChain = (k, clip) => {
    const ms = Math.round(clip.start * 1000);
    a++;
    filters.push(`[${k}:a]asetpts=PTS-STARTPTS,volume=${n6(clip.volume)},aresample=48000,aformat=channel_layouts=stereo,adelay=${ms}|${ms}[a${a}]`);
    audioLabels.push(`[a${a}]`);
  };

  for (const c of plan.video) {
    const file = files.get(c.uri);
    if (!file) throw new RenderError('MISSING_INPUT', `input for clip ${c.id} was not prepared`);
    if (!file.hasVideo) throw new RenderError('NO_VIDEO_STREAM', `clip ${c.id} points at a file with no video stream`);
    const k = addInput(c, file);
    v++;
    filters.push(`[${k}:v]setpts=PTS-STARTPTS,fps=${FPS},scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p,setpts=PTS+${n6(c.start)}/TB[v${v}]`);
    filters.push(`[${cur}][v${v}]overlay=eof_action=pass:enable='between(t,${n6(c.start)},${n6(c.start + c.duration)})'[b${v}]`);
    cur = `b${v}`;
    // A video clip plays its own sound at the clip volume, if the file has any. Set the volume to 0 to mute it.
    if (c.kind === 'video' && c.volume > 0 && file.hasAudio) audioChain(k, c);
  }
  for (const c of plan.audio) {
    const file = files.get(c.uri);
    if (!file) throw new RenderError('MISSING_INPUT', `input for clip ${c.id} was not prepared`);
    if (!file.hasAudio) throw new RenderError('NO_AUDIO_STREAM', `clip ${c.id} points at a file with no audio stream`);
    if (c.volume > 0) audioChain(addInput(c, file), c);
  }
  if (audioLabels.length === 1) filters.push(`${audioLabels[0]}anull[aout]`);
  else if (audioLabels.length > 1) filters.push(`${audioLabels.join('')}amix=inputs=${audioLabels.length}:duration=longest:normalize=0[aout]`);

  args.push('-filter_complex', filters.join(';'), '-map', `[${cur}]`);
  if (audioLabels.length) args.push('-map', '[aout]', '-c:a', 'aac', '-b:a', preview ? '128k' : '192k');
  else args.push('-an');
  args.push('-c:v', 'libx264', '-preset', preview ? 'veryfast' : 'medium', '-crf', preview ? '30' : '20', '-pix_fmt', 'yuv420p', '-r', FPS,
    '-t', n6(D), '-movflags', '+faststart', outPath);
  return { args, filter: filters.join(';'), audioClips: audioLabels.length };
}

/** Parses `-progress pipe:1` output into a 0..1 fraction. */
export function parseProgress(chunk, durationSec) {
  let frac = null;
  for (const line of String(chunk).split('\n')) {
    const m = /^out_time_(?:us|ms)=(\d+)/.exec(line.trim());
    if (m) frac = Math.min(1, Number(m[1]) / 1e6 / durationSec);
    if (line.trim() === 'progress=end') frac = 1;
  }
  return frac;
}
