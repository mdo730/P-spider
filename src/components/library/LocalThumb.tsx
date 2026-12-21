/* eslint-disable react/prop-types */
import { EyeOutlined, LoadingOutlined } from '@ant-design/icons';
import { Image } from 'antd';
import React, { useEffect, useRef, useState } from 'react';
import { toAssetUrl } from '../../utils/asset';
import {
  deleteCachedThumb,
  generateImageThumbUrl,
  generateVideoThumbUrl,
} from '../../utils/thumbnail';

/**
 * 缩略图生成失败回退原图时的全局并发上限：
 * 超大图/不支持格式直接交给 <img> 解码会吃大量内存，限制同时在途的原图数量。
 */
const MAX_ORIGINAL_FALLBACK = 2;
let activeFallbacks = 0;
const fallbackQueue: (() => void)[] = [];

function acquireOriginalFallback(): Promise<() => void> {
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const next = fallbackQueue.shift();
    if (next) next();
    else activeFallbacks -= 1;
  };
  if (activeFallbacks < MAX_ORIGINAL_FALLBACK) {
    activeFallbacks += 1;
    return Promise.resolve(release);
  }
  return new Promise<() => void>((resolve) => {
    fallbackQueue.push(() => resolve(release));
  });
}

interface Props {
  filePath?: string;
  alt: string;
  /** 图片元素 class（尺寸/裁剪） */
  className?: string;
  /** 外层容器 class（决定占位尺寸） */
  wrapperClassName?: string;
  /** 是否接入 antd Image 全屏预览（PreviewGroup） */
  preview?: boolean;
  /** 媒体种类：video 时生成并缓存视频首帧缩略图（勿与 preview 同用） */
  kind?: 'image' | 'video';
  /** 资源加载失败时回调（封面路径失效时用于回退/清理） */
  onError?: () => void;
}

/**
 * 全局共享的 IntersectionObserver：避免「每张缩略图一个 observer」（长列表可达上千个）。
 * 元素进入视口即回调一次并停止观察。
 */
type VisibleCb = () => void;
const visibleCallbacks = new Map<Element, VisibleCb>();
let sharedObserver: IntersectionObserver | null = null;

function getSharedObserver(): IntersectionObserver {
  if (sharedObserver) return sharedObserver;
  sharedObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const cb = visibleCallbacks.get(entry.target);
        if (cb) {
          visibleCallbacks.delete(entry.target);
          sharedObserver?.unobserve(entry.target);
          cb();
        }
      }
    },
    { rootMargin: '150px' },
  );
  return sharedObserver;
}

function observeOnce(el: Element, cb: VisibleCb): () => void {
  visibleCallbacks.set(el, cb);
  getSharedObserver().observe(el);
  return () => {
    visibleCallbacks.delete(el);
    sharedObserver?.unobserve(el);
  };
}

/**
 * 本地图片缩略图：优先用磁盘缓存，命中即秒开；
 * 未命中时进入视口才解码生成（并发受限），并写回缓存目录。
 *
 * 注意：preview 模式下**始终挂载 antd Image**（缩略图未就绪时用占位层覆盖），
 * 以保证 PreviewGroup 的注册顺序与文件顺序一致（右侧信息条按 index 取文件）。
 */
export const LocalThumb: React.FC<Props> = React.memo(
  ({
    filePath,
    alt,
    className,
    wrapperClassName,
    preview,
    kind = 'image',
    onError,
  }) => {
    const containerRef = useRef<HTMLDivElement>(null);
    const [visible, setVisible] = useState(false);
    const [src, setSrc] = useState<string>();
    const [failed, setFailed] = useState(false);
    const [retryToken, setRetryToken] = useState(0);
    const retriedRef = useRef(false);
    const fallbackActiveRef = useRef(false);
    const releaseFallbackRef = useRef<(() => void) | null>(null);
    const releaseFallback = () => {
      const release = releaseFallbackRef.current;
      if (release) {
        releaseFallbackRef.current = null;
        release();
      }
    };

    const handleError = () => {
      // 缓存缩略图损坏/缺失：清掉该缓存并自动重生成一次（避免永久显示「无图」）
      if (!fallbackActiveRef.current && !retriedRef.current && filePath) {
        retriedRef.current = true;
        releaseFallback();
        setSrc(undefined);
        setFailed(false);
        void deleteCachedThumb(filePath).finally(() =>
          setRetryToken((n) => n + 1),
        );
        return;
      }
      releaseFallback();
      setFailed(true);
      onError?.();
    };

    const handleLoad = () => {
      // 原图回退已开始解码/加载完成：释放并发槽，允许下一张回退
      releaseFallback();
    };

    useEffect(() => {
      setSrc(undefined);
      setVisible(false);
      setFailed(false);
      retriedRef.current = false;
      fallbackActiveRef.current = false;
      if (!filePath) return;
      const el = containerRef.current;
      if (!el) return;
      return observeOnce(el, () => setVisible(true));
    }, [filePath]);

    useEffect(() => {
      if (!filePath || !visible) return;
      let cancelled = false;
      (async () => {
        // generateImageThumbUrl / generateVideoThumbUrl 内部会先查缓存
        const generated =
          kind === 'video'
            ? // 视频走 Rust ffmpeg 取帧（约 0.15s/个，写缓存）
              await generateVideoThumbUrl(filePath)
            : await generateImageThumbUrl(filePath);
        if (cancelled) return;
        if (generated) {
          fallbackActiveRef.current = false;
          setSrc(generated);
          return;
        }
        // 视频无缩略图时不回退原文件（<img> 放不了视频），交给外层占位/播放按钮
        if (kind === 'video') return;
        const release = await acquireOriginalFallback();
        if (cancelled) {
          release();
          return;
        }
        releaseFallbackRef.current = release;
        fallbackActiveRef.current = true;
        setSrc(toAssetUrl(filePath));
      })();
      return () => {
        cancelled = true;
        releaseFallback();
      };
    }, [filePath, visible, kind, retryToken]);

    // 原图回退时监听原生 img 加载/失败以释放并发槽（antd Image 不透传外部 onLoad）
    useEffect(() => {
      if (!src || !releaseFallbackRef.current) return;
      const img = containerRef.current?.querySelector('img');
      if (!img) return;
      if (img.complete && img.naturalWidth > 0) {
        releaseFallback();
        return;
      }
      const done = () => releaseFallback();
      img.addEventListener('load', done);
      img.addEventListener('error', done);
      return () => {
        img.removeEventListener('load', done);
        img.removeEventListener('error', done);
      };
    }, [src]);

    const placeholder = (
      <div
        className={`flex items-center justify-center bg-app-surface-2 text-app-text-5 ${
          wrapperClassName || 'w-full h-full'
        }`}
      >
        {filePath ? <LoadingOutlined /> : '无图'}
      </div>
    );

    const brokenPlaceholder = (
      <div
        className={`flex items-center justify-center bg-app-surface-2 text-app-text-5 ${
          wrapperClassName || 'w-full h-full'
        }`}
      >
        无图
      </div>
    );

    if (failed) {
      return (
        <div ref={containerRef} className={wrapperClassName || 'w-full h-full'}>
          {brokenPlaceholder}
        </div>
      );
    }

    return (
      <div ref={containerRef} className={wrapperClassName || 'w-full h-full'}>
        {preview ? (
          <div className="relative w-full h-full">
            <Image
              src={src}
              alt={alt}
              className={className}
              wrapperClassName="w-full h-full"
              onError={handleError}
              onLoad={handleLoad}
              preview={{
                src: filePath ? toAssetUrl(filePath) : undefined,
                mask: <EyeOutlined />,
              }}
            />
            {!src && (
              <div className="absolute inset-0 flex items-center justify-center bg-app-surface-2 text-app-text-5">
                {filePath ? <LoadingOutlined /> : '无图'}
              </div>
            )}
          </div>
        ) : src ? (
          <img
            src={src}
            alt={alt}
            loading="lazy"
            className={className}
            onError={handleError}
            onLoad={handleLoad}
          />
        ) : (
          placeholder
        )}
      </div>
    );
  },
);
