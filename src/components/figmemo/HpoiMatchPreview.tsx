import { useRemoteImageSrc } from '../../hooks/useRemoteImage';
import { hpoiCoverUrl, hpoiDetailUrl } from '../../services/hpoi';
import type { HpoiMatch } from '../../services/hpoi';

const coverOptions = {
  bypassProxy: true,
  headers: { Referer: 'https://www.hpoi.net/' },
};

export function HpoiMatchPreview({ match }: { match: HpoiMatch }) {
  const src = useRemoteImageSrc(hpoiCoverUrl(match.cover), coverOptions);
  const details = [
    match.companyName,
    match.scale ? `1/${match.scale}` : '',
    `#${match.itemId}`,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <div className="mt-2 flex items-center gap-3 rounded-lg border border-app-border-1 p-2">
      {src ? (
        <img
          src={src}
          alt={`${match.nameCN} 缩略图`}
          className="h-20 w-20 shrink-0 rounded object-contain"
        />
      ) : (
        <div className="flex h-20 w-20 shrink-0 items-center justify-center rounded bg-app-surface-2 text-xs">
          无缩略图
        </div>
      )}
      <div className="min-w-0 space-y-1">
        <a
          href={hpoiDetailUrl(match.itemId)}
          target="_blank"
          rel="noreferrer"
          className="break-words font-medium"
        >
          {match.nameCN}
        </a>
        {match.name && match.name !== match.nameCN && (
          <div className="break-words text-sm">{match.name}</div>
        )}
        <div className="text-xs text-app-text-4">{details}</div>
      </div>
    </div>
  );
}
