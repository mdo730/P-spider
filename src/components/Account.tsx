import { App, Avatar, ButtonProps, Form, Input, Modal } from 'antd';
import React, { useEffect, useState } from 'react';
import { useAppStateStore } from '../stores/app-state';
import { getAccountInfo } from '../twitter/api';
import { TwitterAccountInfo } from '../interfaces/TwitterAccountInfo';
import { LogoutOutlined, QuestionCircleOutlined } from '@ant-design/icons';
import FormItem from 'antd/es/form/FormItem';
import { useForm } from 'antd/es/form/Form';
import { parseCookie, stringifyCookie } from '../utils/cookie';
import { useSettingsStore } from '../stores/settings';
import { mediaProxyUrl } from '../utils/media-proxy';
import { getErrorMessage } from '../utils/error';
import clsx from 'clsx';

export const Account: React.FC = () => {
  const [cookieString, setCookieString] = useAppStateStore((state) => [
    state.cookieString,
    state.setCookieString,
  ]);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalLoading, setModalLoading] = useState(false);
  const [accountInfo, setAccountInfo] = useState<TwitterAccountInfo | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [form] = useForm();
  const { message } = App.useApp();
  const iconOnly = useSettingsStore((s) => s.sidebar?.iconOnly === true);

  // 真机引导可以请求打开/关闭登录弹窗（例如引导「填写 auth_token / ct0」步骤）
  useEffect(() => {
    const openLogin = () => setModalOpen(true);
    const closeLogin = () => setModalOpen(false);
    window.addEventListener('p-spider:open-account-login', openLogin);
    window.addEventListener('p-spider:close-account-login', closeLogin);
    return () => {
      window.removeEventListener('p-spider:open-account-login', openLogin);
      window.removeEventListener('p-spider:close-account-login', closeLogin);
    };
  }, []);

  useEffect(() => {
    let alive = true;
    let retryTimer: number | undefined;
    (async () => {
      if (!cookieString) {
        if (alive) setAccountInfo(null);
        return;
      }
      if (alive) setLoading(true);
      // 启动时内置代理/代理节点可能仍在预热（刚 spawn / 节点刚加载），
      // 首次校验失败不代表 Cookie 失效：自动退避重试几次，避免误报“获取账号信息失败”
      const MAX_ATTEMPTS = 6;
      let lastErr: unknown;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
        if (!alive) return;
        try {
          const info = await getAccountInfo(cookieString);
          if (alive) {
            setAccountInfo(info);
            setLoading(false);
          }
          return;
        } catch (err: unknown) {
          lastErr = err;
          if (!alive) return;
          if (attempt < MAX_ATTEMPTS - 1) {
            const wait = Math.min(500 * (attempt + 1), 2500);
            await new Promise<void>((resolve) => {
              retryTimer = window.setTimeout(resolve, wait);
            });
          }
        }
      }
      if (alive) {
        setLoading(false);
        message.error('获取账号信息失败，请检查 Cookie 或代理配置是否正确');
        log.error(lastErr);
      }
    })();
    return () => {
      alive = false;
      if (retryTimer) window.clearTimeout(retryTimer);
    };
  }, [cookieString]);

  const onFormFinished = async (values: Record<string, string>) => {
    // 清理粘贴时可能带上的首尾空白/换行，避免 Cookie 头格式异常
    const cleaned: Record<string, string> = {};
    for (const [k, v] of Object.entries(values)) {
      cleaned[k] = String(v ?? '').trim();
    }
    if (!cleaned.auth_token || !cleaned.ct0) {
      message.error('请填写 auth_token 和 ct0');
      return;
    }
    const newCookieString = stringifyCookie(cleaned);
    setModalLoading(true);
    try {
      // 手动登录也做少量重试，兼容代理刚切换/首包偶发返回异常页的情况
      let accountInfo: TwitterAccountInfo | null = null;
      let lastErr: unknown;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          accountInfo = await getAccountInfo(newCookieString);
          break;
        } catch (err: unknown) {
          lastErr = err;
          if (attempt < 2) {
            await new Promise<void>((resolve) =>
              window.setTimeout(resolve, 500 * (attempt + 1)),
            );
          }
        }
      }
      if (!accountInfo) throw lastErr;
      setAccountInfo(accountInfo);
      setModalOpen(false);
      setCookieString(newCookieString);
    } catch (err: unknown) {
      log.error(err);
      message.error(
        `无法登录：${getErrorMessage(err) || '请检查 Cookie 或代理配置是否正确'}`,
      );
    } finally {
      setModalLoading(false);
    }
  };

  const onModalOk = async () => {
    form.submit();
  };

  const cookies = parseCookie(cookieString);

  return (
    <>
      <div className={iconOnly ? 'px-1' : 'px-4'}>
        <section
          aria-label="个人信息"
          data-guide="sidebar-account"
          className={clsx(
            'flex flex-col justify-center items-center border-b-[1px] border-[rgba(255,255,255,0.5)]',
            iconOnly ? 'py-3' : 'py-6',
          )}
        >
          {!accountInfo && (
            <>
              <button
                disabled={loading}
                className={clsx(
                  'bg-transparent',
                  loading && 'hover:cursor-wait',
                )}
                onClick={() => setModalOpen(true)}
              >
                <Avatar size={iconOnly ? 36 : 50}>
                  {loading ? '加载中' : '登录'}
                </Avatar>
              </button>
              <span className="sr-only" role="alert">
                账号未登录
              </span>
            </>
          )}
          {accountInfo && (
            <>
              <span className="sr-only" role="alert">
                账号 {accountInfo.screenName} 已登录
              </span>
              <a
                className="focus:outline !outline-4 !outline-black"
                title="前往个人主页"
                aria-label="前往个人主页"
                target="_blank"
                href={`https://twitter.com/${accountInfo.screenName}`}
                rel="noreferrer"
              >
                <Avatar
                  size={iconOnly ? 36 : 50}
                  src={
                    accountInfo.avatar
                      ? mediaProxyUrl(accountInfo.avatar)
                      : undefined
                  }
                  alt="头像"
                />
              </a>
              {!iconOnly && (
                <div className="text-white mt-1 font-bold">
                  {accountInfo.screenName}
                </div>
              )}
              <div>
                <button
                  onClick={() => {
                    setCookieString('');
                  }}
                  title="登出"
                  className="text-white bg-transparent hover:text-gray-200 transition-colors text-sm"
                >
                  <LogoutOutlined aria-hidden />
                  {!iconOnly && <span className="ml-1">登出</span>}
                </button>
              </div>
            </>
          )}
        </section>
      </div>
      <Modal
        onOk={onModalOk}
        confirmLoading={modalLoading}
        onCancel={() => setModalOpen(false)}
        open={modalOpen}
        title="登录 X"
        okButtonProps={
          { 'data-guide': 'account-modal-submit' } as unknown as ButtonProps
        }
      >
        <p className="mt-3 text-sm text-app-text-4">
          登录后可在「探索 → X」查找作者。选择订阅后，更新会出现在「动态」。使用本地库可跳过登录。请勿分享 Cookie。
        </p>
        <Form
          labelCol={{ span: 5 }}
          form={form}
          className="mt-4"
          onFinish={onFormFinished}
          initialValues={cookies}
        >
          <FormItem
            name="auth_token"
            label="auth_token"
            rules={[
              {
                type: 'string',
                required: true,
              },
            ]}
          >
            <Input
              data-guide="account-modal-auth-token"
              type="password"
              autoComplete="off"
              placeholder="名称为 auth_token 的值"
            />
          </FormItem>
          <FormItem
            name="ct0"
            label="ct0"
            rules={[
              {
                type: 'string',
                required: true,
              },
            ]}
          >
            <Input data-guide="account-modal-ct0" type="password" autoComplete="off" placeholder="名称为 ct0 的值" />
          </FormItem>
        </Form>
        <p className="mt-2">
          <button
            onClick={() => {
              Modal.confirm({
                title: '寻找 CookieString 的方法',
                icon: null,
                content: (
                  <>
                    <p>1. 打开推特并登录。</p>
                    <p>2. 按【F12】打开开发者工具。</p>
                    <p>3. 找到【应用程序（Applications）】选项卡。</p>
                    <p>
                      4.
                      在左侧列表中找到【Cookie】，展开并选中【https://twitter.com】。
                    </p>
                    <p>
                      5.
                      在右侧找到名称为【auth_token】和【ct0】的项目，复制相应值填写表单即可。
                    </p>
                  </>
                ),
              });
            }}
            className="text-ant-color-link flex items-center bg-transparent"
          >
            <QuestionCircleOutlined
              className="transform translate-y-[0.6px]"
              aria-hidden
            />
            <span className="ml-1">寻找 CookieString 的方法</span>
          </button>
        </p>
        {modalLoading && (
          <span className="sr-only" role="status">
            登录中，请稍候
          </span>
        )}
      </Modal>
    </>
  );
};
