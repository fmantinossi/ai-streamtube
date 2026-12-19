import { registerAs } from '@nestjs/config';

export default registerAs('videos', () => ({
  maxSizeBytes: parseInt(process.env.VIDEO_MAX_SIZE_BYTES ?? '10737418240', 10),
  partSizeBytes: parseInt(process.env.VIDEO_PART_SIZE_BYTES ?? '104857600', 10),
  abandonAfterHours: parseInt(
    process.env.UPLOAD_ABANDON_AFTER_HOURS ?? '48',
    10,
  ),
  sweepIntervalMs: parseInt(process.env.SWEEP_INTERVAL_MS ?? '3600000', 10),
}));
