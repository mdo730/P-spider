import { getErrorMessage } from '../utils/error';
import {
  CopyOutlined,
  FolderOpenOutlined,
  LinkOutlined,
  ScissorOutlined,
  TagsOutlined,
} from '@ant-design/icons';
import { MenuProps } from 'antd';
import { useSettingsStore } from '../stores/settings';
import assistantIcon from '../assistant/icon.png';
import { imageReference, useAgentImageStore } from '../stores/agent-image';
import { useWd14PromptStore } from '../stores/wd14-prompt';
import {
  copyImageUrlToClipboard,
  copyLocalImageToClipboard,
  copyTextToClipboard,
} from './clipboard';
import { openUrl, showInFolder } from './shell';
import { copySplitImageToClipboard } from './split-image';

export interface ImageMenuCtx {
  /** 本地文件路径（有则「复制图像」走本地，并提供「打开本地储存位置」） */
  localPath?: string;
  /** 远程原图 URL（无本地时「复制图像」用它） */
  remoteUrl?: string;
  /** 原网页 URL */
  postUrl?: string;
  /** 作者 ID（如 `@username`）；开启「附带作者/原帖信息」时与原文链接一起写剪贴板 */
  author?: string;
  /** 远程取图需要的请求头（如 pixiv 的 Referer），「复制图像」时带上 */
  headers?: Record<string, string>;
}

interface Msg {
  success: (content: string) => void;
  error: (content: string) => void;
  info?: (content: string) => void;
  loading?: (content: string, duration?: number) => (() => void) | void;
}

export const IMAGE_MENU = {
  copy: 'img:copy',
  split: 'img:split',
  reveal: 'img:reveal',
  post: 'img:post',
  copyPost: 'img:copy-post',
  wd14: 'img:wd14',
  agent: 'img:agent',
} as const;

/**
 * 统一的图片右键菜单项：复制图像 / 复制切割图像 / 打开本地储存位置 / 打开原网页。
 * 按可用性显示：无图源则不显示前两项；无本地路径不显示「打开本地储存位置」；无原网页不显示「打开原网页」。
 */
export function imageMenuItems(
  ctx: ImageMenuCtx,
): NonNullable<MenuProps['items']> {
  const split = useSettingsStore.getState().split;
  const hasSrc = !!(ctx.localPath || ctx.remoteUrl);
  return [
    ...(hasSrc
      ? [
          {
            key: IMAGE_MENU.copy,
            label: '复制图像',
            icon: <CopyOutlined />,
          },
          {
            key: IMAGE_MENU.split,
            label: `复制切割图像（${split.parts} 条）`,
            icon: <ScissorOutlined />,
          },
          {
            key: IMAGE_MENU.wd14,
            label: 'WD14 识别标签',
            icon: <TagsOutlined />,
          },
          {
            key: IMAGE_MENU.agent,
            label: '发送到助手',
            icon: <img src={assistantIcon} alt="" className="h-4 w-4 rounded-full bg-white" />,
          },
        ]
      : []),
    ...(ctx.localPath
      ? [
          {
            key: IMAGE_MENU.reveal,
            label: '打开本地储存位置',
            icon: <FolderOpenOutlined />,
          },
        ]
      : []),
    ...(ctx.postUrl
      ? [
          {
            key: IMAGE_MENU.post,
            label: '打开原网页',
            icon: <LinkOutlined />,
          },
          {
            key: IMAGE_MENU.copyPost,
            label: '复制原网页',
            icon: <CopyOutlined />,
          },
        ]
      : []),
  ];
}

/** 处理统一图片菜单键；命中（含出错）返回 true，未命中返回 false 交调用方处理扩展项 */
export async function handleImageMenuKey(
  key: string,
  ctx: ImageMenuCtx,
  message: Msg,
): Promise<boolean> {
  try {
    if (key === IMAGE_MENU.copy) {
      if (ctx.localPath) await copyLocalImageToClipboard(ctx.localPath);
      else if (ctx.remoteUrl)
        await copyImageUrlToClipboard(ctx.remoteUrl, ctx.headers);
      else return true;
      message.success('图片已复制到剪贴板');
      return true;
    }
    if (key === IMAGE_MENU.split) {
      const src = ctx.localPath || ctx.remoteUrl;
      if (!src) return true;
      const split = useSettingsStore.getState().split;
      const infoParts = [ctx.author, ctx.postUrl].filter(Boolean) as string[];
      const info = split.appendSourceInfo ? infoParts.join('  ') : '';
      const n = await copySplitImageToClipboard(
        src,
        split.direction,
        split.parts,
        info || undefined,
      );
      message.success(
        split.appendSourceInfo
          ? info
            ? `已复制 ${n} 条切割图像（含作者/原帖，文本也在剪贴板）`
            : `已复制 ${n} 条切割图像（未匹配到作者/原帖信息）`
          : `已复制 ${n} 条切割图像到剪贴板`,
      );
      return true;
    }
    if (key === IMAGE_MENU.reveal) {
      // 打开「所在目录」并选中该文件（否则 explorer <文件> 会用默认程序打开文件）
      if (ctx.localPath) await showInFolder(ctx.localPath, true);
      return true;
    }
    if (key === IMAGE_MENU.post) {
      if (ctx.postUrl) openUrl(ctx.postUrl);
      return true;
    }
    if (key === IMAGE_MENU.copyPost) {
      if (ctx.postUrl) {
        await copyTextToClipboard(ctx.postUrl);
        message.success('原网页链接已复制');
      }
      return true;
    }
    if (key === IMAGE_MENU.wd14) {
      useWd14PromptStore.getState().openWith(ctx);
      return true;
    }
    if (key === IMAGE_MENU.agent) {
      const text = imageReference(ctx);
      if (text) useAgentImageStore.setState({ reference: { text } });
      else message.error('无法获取图片的相对位置');
      return true;
    }
    return false;
  } catch (err: unknown) {
    message.error(getErrorMessage(err) || '操作失败');
    return true;
  }
}
