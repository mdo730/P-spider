import React from 'react';
import { useNearViewport } from '../../hooks/useNearViewport';
import { useMakerLogo } from '../../hooks/useMakerLogo';

/** 厂商图标：无来源/加载中/失败时用首字母占位 */
export const MakerLogo: React.FC<{
  name: string;
  size?: number;
  className?: string;
}> = ({ name, size = 20, className }) => {
  const [ref, near] = useNearViewport<HTMLSpanElement>();
  const src = useMakerLogo(name, near);
  return (
    <span ref={ref} style={{ width: size, height: size, fontSize: Math.round(size * 0.55) }}
      className={`shrink-0 inline-flex items-center justify-center rounded bg-app-surface-2 text-app-text-5 leading-none ${className || ''}`}>
      {src ? (
        <img src={src} alt="" width={size} height={size} decoding="async"
          className="w-full h-full rounded object-cover" />
      ) : name.slice(0, 1)}
    </span>
  );
};
