import { useLayoutEffect, useState } from 'react';
import { imageBlobCache, ImageLane, ImageLoader } from '../utils/blob-cache';

export function useImageBlob(
  key: string | undefined,
  load: ImageLoader,
  lane: ImageLane = 'regular',
) {
  const [result, setResult] = useState<{ key: string; url?: string }>();

  useLayoutEffect(() => {
    setResult(undefined);
    if (!key) return;
    return imageBlobCache.subscribe(key, lane, load, (url) => {
      setResult({ key, url });
    });
  }, [key, lane, load]);

  return result?.key === key ? result : undefined;
}
