export const QUEUES = {
  VIDEO_PROCESSING: 'video-processing',
  VIDEO_MAINTENANCE: 'video-maintenance',
} as const;

export const JOBS = {
  PROCESS_VIDEO: 'process-video',
  SWEEP_ABANDONED_UPLOADS: 'sweep-abandoned-uploads',
} as const;

export const SWEEPER_SCHEDULER_ID = 'abandoned-upload-sweeper';

export const PROCESSING_ATTEMPTS = 3;
export const PROCESSING_BACKOFF_DELAY_MS = 5000;

export interface ProcessVideoJobData {
  videoId: string;
}
