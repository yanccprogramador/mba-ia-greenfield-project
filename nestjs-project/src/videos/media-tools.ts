import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 10 * 1024 * 1024;

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  duration?: string;
  bit_rate?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
}

interface FfprobeOutput {
  format?: {
    format_name?: string;
    duration?: string;
    bit_rate?: string;
    size?: string;
    nb_streams?: number;
  };
  streams?: FfprobeStream[];
}

export interface ProbeResult {
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  metadata: Record<string, unknown>;
}

function toFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export async function probeVideo(filePath: string): Promise<ProbeResult> {
  let stdout: string;
  try {
    const result = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        filePath,
      ],
      { maxBuffer: MAX_BUFFER },
    );
    stdout = result.stdout;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`ffprobe failed: ${message}`);
  }

  let parsed: FfprobeOutput;
  try {
    parsed = JSON.parse(stdout) as FfprobeOutput;
  } catch {
    throw new Error('ffprobe returned invalid JSON');
  }

  const streams = parsed.streams ?? [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  const formatDuration = toFiniteNumber(parsed.format?.duration);
  const streamDuration = toFiniteNumber(videoStream?.duration);
  const durationSeconds =
    formatDuration !== null && formatDuration > 0
      ? formatDuration
      : streamDuration !== null && streamDuration > 0
        ? streamDuration
        : null;

  const metadata: Record<string, unknown> = {
    format_name: parsed.format?.format_name ?? null,
    bit_rate: toFiniteNumber(parsed.format?.bit_rate),
    size: toFiniteNumber(parsed.format?.size),
    nb_streams: parsed.format?.nb_streams ?? streams.length,
    video_codec: videoStream?.codec_name ?? null,
    video_bit_rate: toFiniteNumber(videoStream?.bit_rate),
    frame_rate:
      videoStream?.avg_frame_rate ?? videoStream?.r_frame_rate ?? null,
    has_audio: Boolean(audioStream),
    audio_codec: audioStream?.codec_name ?? null,
  };

  return {
    durationSeconds,
    width: typeof videoStream?.width === 'number' ? videoStream.width : null,
    height: typeof videoStream?.height === 'number' ? videoStream.height : null,
    metadata,
  };
}

export async function generateThumbnail(
  filePath: string,
  outputPath: string,
  durationSeconds: number | null,
): Promise<void> {
  const seek =
    durationSeconds !== null && durationSeconds > 0
      ? Math.min(1, durationSeconds * 0.1)
      : 0;

  const args = [
    '-y',
    '-v',
    'error',
    ...(seek > 0 ? ['-ss', seek.toFixed(3)] : []),
    '-i',
    filePath,
    '-frames:v',
    '1',
    '-vf',
    "scale='min(640,iw)':-2",
    '-q:v',
    '2',
    outputPath,
  ];

  try {
    await execFileAsync('ffmpeg', args, { maxBuffer: MAX_BUFFER });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`ffmpeg thumbnail generation failed: ${message}`);
  }
}
