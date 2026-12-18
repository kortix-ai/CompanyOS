import { execFile } from 'node:child_process';
import sharp from 'sharp';
import { z } from 'zod';

// A poster or a sample of a film cannot establish that a frame is absent.
// Keep the bounded path for short silent H.264 clips. Anything else needs a person.
const MAX_FRAMES = 24;
const WIDTH = 512;
const HEIGHT = 288;
const FRAME_BYTES = WIDTH * HEIGHT * 3;
const MAX_INPUT_BYTES = 8 * 1024 * 1024;

function decode(tool: 'ffprobe' | 'ffmpeg', args: string[], bytes: Buffer, maxBuffer: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const proc = execFile(tool, args, {
      encoding: 'buffer', timeout: 10_000, killSignal: 'SIGKILL', maxBuffer,
      // Neither the decoder nor an input file gets the API's credentials.
      env: { PATH: '/usr/bin:/usr/local/bin:/opt/homebrew/bin' },
    }, (error, stdout, stderr) => {
      if (error || stderr.length) reject(new Error('Video inspection unavailable'));
      else resolve(stdout);
    });
    // Early decoder rejection closes stdin before the upload has finished.
    proc.stdin?.on('error', () => undefined);
    proc.stdin?.end(bytes);
  });
}

const metadata = z.object({
  streams: z.tuple([z.object({
    codec_type: z.literal('video'),
    codec_name: z.literal('h264'),
    nb_frames: z.coerce.number().int().positive().max(MAX_FRAMES),
    width: z.number().int().positive().max(1920),
    height: z.number().int().positive().max(1920),
  })]),
  frames: z.array(z.object({
    best_effort_timestamp_time: z.coerce.number().nonnegative().finite(),
  })).min(1).max(MAX_FRAMES),
});

export async function reviewVideoFrames(bytes: Buffer) {
  if (bytes.length > MAX_INPUT_BYTES) throw new Error('Video too large');
  const input = [
    '-v', 'error', '-max_alloc', '67108864', '-threads', '1', '-max_pixels', '2073600',
    '-protocol_whitelist', 'pipe', '-codec_whitelist', 'h264', '-f', 'mov', '-i', 'pipe:0',
  ];
  const probe = await decode('ffprobe', [
    '-show_entries', 'stream=codec_type,codec_name,width,height,nb_frames:frame=best_effort_timestamp_time',
    '-of', 'json', ...input,
  ], bytes, 16 * 1024);
  const { frames, streams } = metadata.parse(JSON.parse(probe.toString('utf8')));
  if (frames.length !== streams[0].nb_frames) throw new Error('Incomplete frame metadata');
  const raw = await decode('ffmpeg', [
    '-xerror', ...input, '-map', '0:v:0', '-fps_mode', 'passthrough', '-frames:v', String(MAX_FRAMES + 1),
    '-vf', `scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease,pad=${WIDTH}:${HEIGHT}:(ow-iw)/2:(oh-ih)/2`,
    '-c:v', 'rawvideo', '-threads', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
  ], bytes, FRAME_BYTES * (MAX_FRAMES + 1));
  if (raw.length !== frames.length * FRAME_BYTES) throw new Error('Incomplete video');
  const result = [];
  for (const [index, frame] of frames.entries()) {
    const pixels = raw.subarray(index * FRAME_BYTES, (index + 1) * FRAME_BYTES);
    const jpeg = await sharp(pixels, { raw: { width: WIDTH, height: HEIGHT, channels: 3 } }).jpeg().toBuffer();
    result.push({ seconds: frame.best_effort_timestamp_time, jpeg });
  }
  return result;
}

export async function reviewImageBytes(bytes: Buffer): Promise<Buffer> {
  if (bytes.length > MAX_INPUT_BYTES) throw new Error('Image too large');
  const image = sharp(bytes, { limitInputPixels: 16_000_000, failOn: 'warning' });
  const info = await image.metadata();
  if (!['png', 'jpeg', 'webp'].includes(info.format) || (info.pages ?? 1) > 1) throw new Error('Unsupported image');
  return image.rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).flatten({ background: 'white' }).jpeg({ quality: 90 }).toBuffer();
}
