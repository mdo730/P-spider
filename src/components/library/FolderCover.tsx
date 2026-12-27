/* eslint-disable react/prop-types */
import { FolderFilled, PlayCircleFilled } from '@ant-design/icons';
import React from 'react';
import { LibraryMediaKind } from '../../utils/library';
import { LocalThumb } from './LocalThumb';

interface Props {
  name: string;
  coverPath?: string;
  coverKind?: LibraryMediaKind;
  /** 图片元素 class */
  className?: string;
  /** 外层容器 class（尺寸） */
  wrapperClassName?: string;
  /** 封面资源加载失败回调（上层据此回退到默认封面） */
  onError?: () => void;
}

/** 文件夹封面：图片走缩略图缓存，视频/无媒体降级为占位图标 */
export const FolderCover: React.FC<Props> = React.memo(
  ({ name, coverPath, coverKind, className, wrapperClassName, onError }) => {
    const wrapper = wrapperClassName || 'w-full h-full';

    if (coverPath && coverPath.startsWith('data:') && coverKind === 'image') {
      return (
        <div className={wrapper}>
          <img
            src={coverPath}
            alt={name}
            className={className || 'object-cover w-full h-full'}
            onError={onError}
          />
        </div>
      );
    }

    if (coverPath && coverKind === 'image') {
      return (
        <LocalThumb
          filePath={coverPath}
          alt={name}
          className={className}
          wrapperClassName={wrapper}
          onError={onError}
        />
      );
    }

    if (coverPath && coverKind === 'video') {
      // 视频封面：走 ffmpeg 首帧缩略图（与本地库视频一致）
      return (
        <div className={`relative ${wrapper}`}>
          <LocalThumb
            kind="video"
            filePath={coverPath}
            alt={name}
            className={className}
            wrapperClassName={wrapper}
            onError={onError}
          />
          <PlayCircleFilled className="absolute right-1 bottom-1 text-xl text-white/90 drop-shadow" />
        </div>
      );
    }

    return (
      <div
        className={`flex flex-col items-center justify-center bg-app-surface-2 text-app-text-5 ${wrapper}`}
      >
        <FolderFilled className="text-4xl" />
        <span className="mt-1 text-xs">无媒体</span>
      </div>
    );
  },
);
