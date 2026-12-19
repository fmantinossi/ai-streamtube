/** Object keys for a video, all under the `videos/{id}/` prefix. */
export const videoPrefix = (videoId: string): string => `videos/${videoId}/`;

const extensionOf = (filename: string): string => {
  const match = /\.([a-z0-9]{1,10})$/i.exec(filename);
  return match ? match[1].toLowerCase() : 'bin';
};

export const originalKey = (videoId: string, filename: string): string =>
  `${videoPrefix(videoId)}original.${extensionOf(filename)}`;

export const thumbnailKey = (videoId: string): string =>
  `${videoPrefix(videoId)}thumbnail.jpg`;
