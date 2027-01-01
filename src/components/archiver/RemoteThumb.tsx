/* eslint-disable react/prop-types */
import React from 'react';
import { useNearViewport } from '../../hooks/useNearViewport';
import { useRemoteImage } from '../../hooks/useRemoteImage';

interface RemoteThumbProps {
  src?: string;
  alt: string;
  className?: string;
  /** 占位高度（无图/加载中时撑起格子） */
  placeholderClassName?: string;
}

/**
 * 经 Rust 后端拉取缩略图（按应用代理设置），转 blob URL 显示。
 * 进入视口才发起请求（懒加载，控制并发）。
 */
export const RemoteThumb: React.FC<RemoteThumbProps> = React.memo(
  ({ src, alt, className, placeholderClassName }) => {
    const [containerRef, near] = useNearViewport<HTMLDivElement>();
    const { src: blobUrl, failed } = useRemoteImage(src, {
      enabled: near,
      fallbackToUrl: false,
    });

    const placeholder = (
      <div
        className={`w-full h-full flex items-center justify-center text-app-text-5 bg-app-surface-2 ${
          placeholderClassName || ''
        }`}
      >
        {src && !failed ? '加载中' : '无图'}
      </div>
    );

    return (
      <div ref={containerRef} className="w-full h-full">
        {blobUrl ? (
          <img src={blobUrl} alt={alt} loading="lazy" decoding="async" className={className} />
        ) : (
          placeholder
        )}
      </div>
    );
  },
);
