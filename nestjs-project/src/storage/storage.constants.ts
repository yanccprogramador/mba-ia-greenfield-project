export const STORAGE_CLIENT = Symbol('STORAGE_CLIENT');

export function videoSourceKey(channelId: string, videoId: string): string {
  return `videos/${channelId}/${videoId}/source`;
}

export function videoThumbnailKey(videoId: string): string {
  return `thumbnails/${videoId}.jpg`;
}
