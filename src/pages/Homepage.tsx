import { Avatar, Button, Input, Space, App } from 'antd';
import React, { useRef } from 'react';
import { PageHeader } from '../components/PageHeader';
import { PostListGridView } from '../components/homepage/PostListGridView';
import { DownloadController } from '../components/homepage/DownloadController';
import { SampleBrowsePreview } from '../components/browse/SampleBrowsePreview';
import { useRealGuideStore } from '../stores/real-guide';
import { useAppStateStore } from '../stores/app-state';
import { useHomepageStore } from '../stores/homepage';
import { buildUserUrl } from '../twitter/url';
import { parseTwitterScreenName } from '../utils/twitter-input';
import { mediaProxyUrl } from '../utils/media-proxy';

export const Homepage: React.FC = () => {
  const { message } = App.useApp();
  const {
    keyword,
    setKeyword,
    userInfo,
    clearUser,
    loadUser,
    clearPostList: clearMediaList,
  } = useHomepageStore();
  const { searchHistory, addSearchHistory, clearSearchHistory, cookieString } =
    useAppStateStore((s) => ({
      searchHistory: s.searchHistory,
      addSearchHistory: s.addSearchHistory,
      clearSearchHistory: s.clearSearchHistory,
      cookieString: s.cookieString,
    }));
  const searchAbortControllerRef = useRef<AbortController>();
  const browseGuideActive = useRealGuideStore((s) => s.tour?.id === 'browse');

  const startSearch = async (input: string) => {
    if (!input) return;
    // 支持：用户名 / @用户名 / 主页链接 / 推文链接
    const sn = parseTwitterScreenName(input);
    if (!sn) {
      message.error('无法识别，请输入用户名、主页链接或推文链接');
      return;
    }
    setKeyword(sn);

    if (searchAbortControllerRef.current) {
      searchAbortControllerRef.current.abort('Another search');
    }

    clearUser();
    clearMediaList();

    try {
      await loadUser(sn);
      addSearchHistory(sn);
    } catch (err: unknown) {
      log.error(err);
      message.error('加载失败，请检查用户名 / 链接是否正确');
    }
  };

  return (
    <div className="flex flex-col h-screen">
      <div>
        <PageHeader />
        <div className="shrink-0">
          <section aria-label="搜索用户" data-guide="browse-search">
            <Space.Compact block>
              <Input
                type="search"
                autoComplete="search"
                disabled={userInfo.loading || !cookieString}
                onPressEnter={() => startSearch(keyword)}
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder={
                  cookieString
                    ? '用户名 / 主页链接 / 推文链接（如 shiratamacaron）'
                    : '请先登录后再搜索'
                }
                className="text-center"
              />
              <Button
                disabled={!keyword || !cookieString}
                loading={userInfo.loading}
                onClick={() => startSearch(keyword)}
                type="primary"
              >
                加载
              </Button>
              {userInfo.loading && (
                <span className="sr-only" role="status">
                  加载用户信息中
                </span>
              )}
            </Space.Compact>
            {searchHistory.length > 0 && (
              <section
                aria-label="搜索历史"
                className="text-sm mt-2"
                tabIndex={0}
              >
                <span>
                  搜索历史（
                  <Button
                    type="link"
                    size="small"
                    onClick={clearSearchHistory}
                    className="!p-0"
                  >
                    清空
                    <span className="sr-only">历史记录</span>
                  </Button>
                  ） ：
                </span>
                <ul className="inline">
                  {searchHistory.map((sn) => (
                    <li key={sn} className="inline">
                      <Button
                        disabled={userInfo.loading}
                        type="link"
                        size="small"
                        onClick={() => {
                          setKeyword(sn);
                          startSearch(sn);
                        }}
                      >
                        <span className="sr-only">搜索</span>
                        {sn}
                      </Button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </section>
          {userInfo.data && (
            <>
              <DownloadController />
              <section
                aria-label="用户信息"
                data-guide="browse-user-info"
                className="bg-app-surface border-[1px] border-app-border-3 rounded-md mt-4"
              >
                <span className="sr-only" role="status">
                  用户信息加载完成，当前搜索用户：
                  {userInfo.data.name || '未知用户'}
                </span>
                <a
                  title="跳转到主页"
                  className="flex items-center p-4 focus:outline !outline-4 !outline-cyan-200"
                  href={
                    userInfo.data.screenName
                      ? buildUserUrl(userInfo.data.screenName)
                      : 'javascript:void(0);'
                  }
                  target="_blank"
                  rel="noreferrer"
                >
                  <div>
                    <Avatar
                      src={
                        userInfo.data.avatar
                          ? mediaProxyUrl(userInfo.data.avatar)
                          : undefined
                      }
                      size={50}
                      alt="头像"
                    />
                  </div>
                  <div className="ml-2">
                    <p>
                      {userInfo.data.name || '未知用户'}
                      <span className="text-app-text-5">
                        （共 {userInfo.data.mediaCount || 0} 个媒体）
                      </span>
                    </p>
                    {userInfo.data.screenName ? (
                      <p className="text-ant-color-text-secondary text-sm mt-1">
                        @{userInfo.data.screenName}
                      </p>
                    ) : undefined}
                  </div>
                </a>
              </section>
            </>
          )}
        </div>
      </div>
      {userInfo.data && (
        <section
          className="relative grow mt-4 pb-4 overflow-hidden h-full min-h-[50vh]"
          aria-label="内容预览"
          data-guide="browse-media-grid"
        >
          <PostListGridView />
        </section>
      )}
      {browseGuideActive && !userInfo.data && (
        <section
          className="relative grow mt-4 pb-4 overflow-y-auto h-full min-h-[50vh]"
          aria-label="示例预览"
        >
          <SampleBrowsePreview platform="x" />
        </section>
      )}
    </div>
  );
};
