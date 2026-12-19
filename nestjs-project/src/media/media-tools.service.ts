import { spawn } from 'child_process';
import { Injectable } from '@nestjs/common';
import { parseFfprobeOutput, type ProbeResult } from './ffprobe-parser';
import { MediaProcessingError } from './media-processing.error';

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
/** Thumbnail is taken at this fraction of the duration. */
const THUMBNAIL_POSITION = 0.1;
const JPEG_MAGIC = [0xff, 0xd8, 0xff];

interface RunResult {
  stdout: Buffer;
  stderr: string;
}

@Injectable()
export class MediaToolsService {
  /** Reads duration and stream info over (ranged) HTTP; the file is never downloaded whole. */
  async probe(
    url: string,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<ProbeResult> {
    const { stdout } = await this.run(
      'ffprobe',
      [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        url,
      ],
      timeoutMs,
    );
    return parseFfprobeOutput(stdout.toString('utf8'));
  }

  /** Returns a JPEG taken at ~10% of the duration. */
  async extractThumbnail(
    url: string,
    durationSeconds: number,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<Buffer> {
    const seek = Math.max(0, durationSeconds * THUMBNAIL_POSITION);
    const { stdout } = await this.run(
      'ffmpeg',
      [
        '-v',
        'error',
        '-ss',
        seek.toFixed(3),
        '-i',
        url,
        '-frames:v',
        '1',
        '-q:v',
        '2',
        '-f',
        'image2',
        'pipe:1',
      ],
      timeoutMs,
    );
    const isJpeg = JPEG_MAGIC.every((byte, i) => stdout[i] === byte);
    if (!isJpeg) {
      throw new MediaProcessingError('ffmpeg produced no thumbnail');
    }
    return stdout;
  }

  /** No shell: arguments are passed as an array, so the URL cannot inject commands. */
  private run(
    command: 'ffprobe' | 'ffmpeg',
    args: string[],
    timeoutMs: number,
  ): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const out: Buffer[] = [];
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);

      child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-2000);
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(
          new MediaProcessingError(
            `${command} failed to start: ${error.message}`,
          ),
        );
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (timedOut) {
          reject(
            new MediaProcessingError(
              `${command} timed out after ${timeoutMs}ms`,
            ),
          );
        } else if (code !== 0) {
          reject(
            new MediaProcessingError(
              `${command} exited with code ${code}: ${stderr.trim()}`,
            ),
          );
        } else {
          resolve({ stdout: Buffer.concat(out), stderr });
        }
      });
    });
  }
}
