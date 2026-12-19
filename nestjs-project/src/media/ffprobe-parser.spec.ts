import { parseFfprobeOutput } from './ffprobe-parser';
import { MediaProcessingError } from './media-processing.error';

const output = (value: object): string => JSON.stringify(value);

describe('parseFfprobeOutput', () => {
  it('should extract duration and stream metadata', () => {
    const result = parseFfprobeOutput(
      output({
        format: {
          duration: '3.000000',
          format_name: 'mov,mp4',
          bit_rate: '1000',
        },
        streams: [
          {
            codec_type: 'video',
            codec_name: 'h264',
            width: 320,
            height: 240,
            avg_frame_rate: '15/1',
          },
          { codec_type: 'audio', codec_name: 'aac', channels: 2 },
        ],
      }),
    );

    expect(result.durationSeconds).toBe(3);
    expect(result.metadata).toEqual({
      format: 'mov,mp4',
      bitRate: 1000,
      video: { codec: 'h264', width: 320, height: 240, frameRate: 15 },
      audio: { codec: 'aac', channels: 2 },
    });
  });

  it('should report audio as null when the file has no audio stream', () => {
    const result = parseFfprobeOutput(
      output({
        format: { duration: '1.5' },
        streams: [{ codec_type: 'video', codec_name: 'vp9' }],
      }),
    );

    expect(result.metadata.audio).toBeNull();
  });

  it('should fall back to the stream duration when the format has none (mkv/webm)', () => {
    const result = parseFfprobeOutput(
      output({
        format: {},
        streams: [{ codec_type: 'video', duration: '7.25' }],
      }),
    );

    expect(result.durationSeconds).toBe(7.25);
  });

  it('should reject a file without a video stream', () => {
    expect(() =>
      parseFfprobeOutput(
        output({
          format: { duration: '3' },
          streams: [{ codec_type: 'audio' }],
        }),
      ),
    ).toThrow(MediaProcessingError);
  });

  it('should reject a missing or zero duration', () => {
    expect(() =>
      parseFfprobeOutput(
        output({
          format: { duration: 'N/A' },
          streams: [{ codec_type: 'video' }],
        }),
      ),
    ).toThrow('duration');
  });

  it('should reject output that is not JSON', () => {
    expect(() => parseFfprobeOutput('garbage')).toThrow(MediaProcessingError);
  });
});
