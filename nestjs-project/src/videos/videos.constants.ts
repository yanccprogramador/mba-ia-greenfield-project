export enum VideoStatus {
  DRAFT = 'draft',
  PROCESSING = 'processing',
  READY = 'ready',
  ERROR = 'error',
}

export const VIDEO_PROCESSING_JOB = 'process-video';
export const DEFAULT_VIDEO_QUEUE_NAME = 'video-processing';
export const VIDEO_PROCESSING_ATTEMPTS = 3;
export const VIDEO_PROCESSING_BACKOFF_MS = 1000;
export const VIDEO_PROCESSING_REMOVE_ON_COMPLETE = 100;
export const VIDEO_PROCESSING_REMOVE_ON_FAIL = 100;
export const MAX_PART_NUMBER = 10000;
export const MAX_PART_URLS_PER_REQUEST = 100;

export interface VideoProcessingJobData {
  videoId: string;
}
