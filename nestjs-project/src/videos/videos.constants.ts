export const ALLOWED_VIDEO_CONTENT_TYPES = [
  'video/mp4',
  'video/quicktime',
  'video/x-matroska',
  'video/webm',
] as const;

export const MAX_PART_NUMBERS_PER_REQUEST = 100;
export const MAX_MULTIPART_PARTS = 10000;
export const PUBLIC_ID_MAX_ATTEMPTS = 5;

export const VIDEO_ERROR_REASONS = {
  PROCESSING_FAILED: 'processing_failed',
  UPLOAD_ABANDONED: 'upload_abandoned',
  UPLOAD_INCOMPLETE: 'upload_incomplete',
  ENQUEUE_FAILED: 'enqueue_failed',
} as const;
