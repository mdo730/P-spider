import { getErrorMessage } from '../../utils/error';
import {
  App,
  Button,
  Checkbox,
  DatePicker,
  Form,
  Popconfirm,
  Select,
} from 'antd';
import { CheckOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import React, { useState } from 'react';
import MediaType from '../../enums/MediaType';
import { DownloadFilter } from '../../interfaces/DownloadFilter';
import { useArchiverBrowseStore } from '../../stores/archiver-browse';
import { useDownloadStore } from '../../stores/download';
import { useSubscriptionStore } from '../../stores/subscription';
import { RetweetMode } from '../../interfaces/Subscription';
import { RETWEET_MODE_OPTIONS } from '../../constants/subscription';

const INTERVAL_OPTIONS = [
  { value: 15, label: '15 分钟' },
  { value: 30, label: '30 分钟' },
  { value: 60, label: '1 小时' },
  { value: 180, label: '3 小时' },
  { value: 360, label: '6 小时' },
  { value: 720, label: '12 小时' },
  { value: 1440, label: '1 天' },
];

/**
 * Pawchive 批量下载 + 订阅：
 * - 批量下载：创建爬虫任务（爬全部页），目录走归档站两级文件夹逻辑
 * - 订阅：按当前创作者建 Pawchive 订阅，新帖自动下载
 */
export const ArchiverDownloadController: React.FC = () => {
  const { message } = App.useApp();
  const { creator, sources } = useArchiverBrowseStore();
  const { createCreationTask } = useDownloadStore();
  const { addSubscription, removeSubscription, subscriptions } =
    useSubscriptionStore();
  const [filter, setFilter] = useState<DownloadFilter>({
    mediaTypes: [MediaType.Photo, MediaType.Video, MediaType.Gif],
    source: 'medias',
  });
  const [intervalMin, setIntervalMin] = useState(720);
  const [retweetMode, setRetweetMode] = useState<RetweetMode>('off');
  const [subscribing, setSubscribing] = useState(false);

  // 当前创作者的订阅（Pawchive 订阅按 service/id 匹配）
  const existingSub = subscriptions.find(
    (s) =>
      s.source === 'pawchive' &&
      !!creator &&
      s.username.toLowerCase() === creator.username.toLowerCase(),
  );

  const onUnsubscribe = () => {
    if (!existingSub) return;
    removeSubscription(existingSub.id);
    message.success(
      `已取消订阅 ${creator?.name || creator?.username || ''}`.trim(),
    );
  };

  const onStartDownload = async () => {
    if (!creator) {
      message.info('请先检索创作者');
      return;
    }
    if (!filter.mediaTypes || filter.mediaTypes.length === 0) {
      message.error('请至少选择一个媒体类型');
      return;
    }
    const available = sources.filter((s) => !s.failed && s.posts.length > 0);
    if (available.length === 0) {
      message.info('还没有内容');
      return;
    }
    for (const s of available) {
      createCreationTask(s.source, creator, {
        mediaTypes: filter.mediaTypes,
        source: 'medias',
        dateRange: filter.dateRange,
      });
    }
    message.success('已创建下载任务，请到下载管理页查看');
  };

  const onSubscribe = async () => {
    if (!creator) return;
    if (!filter.mediaTypes || filter.mediaTypes.length === 0) {
      message.error('请至少选择一个媒体类型');
      return;
    }
    setSubscribing(true);
    try {
      // 已存在则更新选项（不会重复添加）
      const result = await addSubscription({
        source: 'pawchive',
        username: creator.username,
        intervalMin,
        mediaTypes: filter.mediaTypes,
        retweetMode,
        observe: false,
      });
      if (result === 'updated') {
        message.success(
          `已更新 ${creator.name || creator.username} 的订阅选项`,
        );
      } else {
        message.success(
          `已订阅 ${creator.name || creator.username}，将每 ${intervalMin} 分钟检查一次新帖并自动下载`,
        );
      }
    } catch (err: unknown) {
      log.error(err);
      message.error(`订阅失败：${getErrorMessage(err) || '未知原因'}`);
    } finally {
      setSubscribing(false);
    }
  };

  const onObserve = async () => {
    if (!creator) return;
    setSubscribing(true);
    try {
      const result = await addSubscription({
        source: 'pawchive',
        username: creator.username,
        intervalMin,
        mediaTypes: filter.mediaTypes?.length
          ? filter.mediaTypes
          : [MediaType.Photo, MediaType.Video, MediaType.Gif],
        retweetMode,
        observe: true,
      });
      message.success(
        result === 'updated'
          ? `已切换 ${creator.name || creator.username} 为观察（只进时间流）`
          : `已观察 ${creator.name || creator.username}（只进时间流，不下载）`,
      );
    } catch (err: unknown) {
      log.error(err);
      message.error(`观察失败：${getErrorMessage(err) || '未知原因'}`);
    } finally {
      setSubscribing(false);
    }
  };

  return (
    <section
      data-guide="browse-download-config"
      className="p-4 bg-app-surface rounded-md mt-3 border-[1px]"
    >
      <h2 className="font-bold mb-4">批量下载与订阅</h2>
      <Form<DownloadFilter>
        layout="inline"
        initialValues={filter}
        onValuesChange={(_, values) => setFilter(values)}
      >
        <Form.Item name="dateRange" label="日期范围">
          <DatePicker.RangePicker
            presets={[
              { label: '至今', value: [dayjs.unix(0), dayjs()] },
              {
                label: '最近 7 天',
                value: [dayjs().subtract(7, 'day'), dayjs()],
              },
              {
                label: '最近 30 天',
                value: [dayjs().subtract(30, 'day'), dayjs()],
              },
              {
                label: '最近 90 天',
                value: [dayjs().subtract(90, 'day'), dayjs()],
              },
              {
                label: '最近 1 年',
                value: [dayjs().subtract(1, 'year'), dayjs()],
              },
            ]}
            disabledDate={(cur) => cur && cur > dayjs().endOf('day')}
          />
        </Form.Item>
        <Form.Item name="mediaTypes" label="媒体类型">
          <Checkbox.Group
            options={[
              { label: '照片', value: MediaType.Photo },
              { label: '视频', value: MediaType.Video },
              { label: 'GIF', value: MediaType.Gif },
            ]}
          />
        </Form.Item>
      </Form>
      <hr className="my-4" />
      <section
        data-guide="browse-subscribe-row"
        className="flex items-center space-x-2"
      >
        <Button type="primary" onClick={onStartDownload} disabled={!creator}>
          开始下载全部
        </Button>
        <Select
          value={intervalMin}
          onChange={setIntervalMin}
          options={INTERVAL_OPTIONS}
          style={{ width: 110 }}
          title="订阅刷新间隔"
        />
        <Select
          value={retweetMode}
          onChange={setRetweetMode}
          options={RETWEET_MODE_OPTIONS}
          style={{ width: 190 }}
          title="转贴（转贴从不下载，只进时间流）"
        />
        {existingSub && !existingSub.observe ? (
          <Popconfirm
            title={`取消订阅 ${creator?.name || creator?.username || ''}？`}
            okText="取消订阅"
            cancelText="再想想"
            onConfirm={onUnsubscribe}
          >
            <Button type="default" danger icon={<CheckOutlined />}>
              已订阅
            </Button>
          </Popconfirm>
        ) : (
          <Button
            onClick={onSubscribe}
            loading={subscribing}
            disabled={!creator || !filter.mediaTypes?.length}
          >
            订阅
          </Button>
        )}
        {existingSub?.observe ? (
          <Popconfirm
            title={`取消观察 ${creator?.name || creator?.username || ''}？`}
            okText="取消观察"
            cancelText="再想想"
            onConfirm={onUnsubscribe}
          >
            <Button type="default" danger icon={<CheckOutlined />}>
              已观察
            </Button>
          </Popconfirm>
        ) : (
          <Button onClick={onObserve} loading={subscribing} disabled={!creator}>
            👀 观察
          </Button>
        )}
        <span className="text-sm text-app-text-5">
          下载到 保存目录/创作者名/帖子标题
        </span>
      </section>
    </section>
  );
};
