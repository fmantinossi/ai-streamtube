/** Failure of ffprobe/ffmpeg. The message never carries a (signed) URL. */
export class MediaProcessingError extends Error {
  constructor(message: string) {
    super(MediaProcessingError.sanitize(message));
    this.name = 'MediaProcessingError';
  }

  static sanitize(message: string): string {
    return message.replace(/https?:\/\/\S+/g, '<url>').slice(0, 500);
  }
}
