import { MediaProcessingError } from './media-processing.error';

export interface ProbeResult {
  durationSeconds: number;
  metadata: Record<string, unknown>;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  channels?: number;
  duration?: string;
}

interface FfprobeOutput {
  format?: { duration?: string; format_name?: string; bit_rate?: string };
  streams?: FfprobeStream[];
}

const toPositiveNumber = (value: string | undefined): number | null => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

const frameRate = (value: string | undefined): number | null => {
  const [num, den] = (value ?? '').split('/').map(Number);
  return num > 0 && den > 0 ? Math.round((num / den) * 100) / 100 : null;
};

export function parseFfprobeOutput(raw: string): ProbeResult {
  let parsed: FfprobeOutput;
  try {
    parsed = JSON.parse(raw) as FfprobeOutput;
  } catch {
    throw new MediaProcessingError('ffprobe returned invalid JSON');
  }

  const streams = parsed.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video');
  if (!video) {
    throw new MediaProcessingError('File has no video stream');
  }
  const audio = streams.find((s) => s.codec_type === 'audio');

  const durationSeconds =
    toPositiveNumber(parsed.format?.duration) ??
    toPositiveNumber(video.duration);
  if (durationSeconds === null) {
    throw new MediaProcessingError('Could not determine the video duration');
  }

  return {
    durationSeconds,
    metadata: {
      format: parsed.format?.format_name ?? null,
      bitRate: toPositiveNumber(parsed.format?.bit_rate),
      video: {
        codec: video.codec_name ?? null,
        width: video.width ?? null,
        height: video.height ?? null,
        frameRate: frameRate(video.avg_frame_rate),
      },
      audio: audio
        ? { codec: audio.codec_name ?? null, channels: audio.channels ?? null }
        : null,
    },
  };
}
