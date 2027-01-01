import React, {
  Key, ReactNode, RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState,
} from 'react';
import { sampleListPaint } from '../utils/performance-samples';

interface Range {
  start: number;
  end: number;
  before: number;
  after: number;
}

interface Anchor {
  key: Key;
  index: number;
  offset: number;
}

const anchors = new Map<string, Anchor>();
const MAX_ANCHORS = 32;
const OVERSCAN = 2;

export function clearGridAnchor(key: string) {
  anchors.delete(key);
}

export function windowedRows(count: number, columns: number, stride: number, top: number, height: number): Range {
  const rows = Math.ceil(count / columns);
  const first = Math.max(0, Math.min(rows, Math.floor(top / stride) - OVERSCAN));
  const end = Math.max(first, Math.min(rows, Math.ceil((top + height) / stride) + OVERSCAN));
  return {
    start: first * columns,
    end: Math.min(count, end * columns),
    before: first * stride,
    after: (rows - end) * stride,
  };
}

interface Props<T> {
  items: readonly T[];
  viewport: RefObject<HTMLDivElement>;
  scrollKey: string;
  itemKey: (item: T) => Key;
  renderItem: (item: T, index: number) => ReactNode;
  className: string;
  /** 高度随列宽变化的正方形封面，追加固定像素正文。 */
  squareCaption?: number;
  dataGuide?: string;
  samplePage?: Parameters<typeof sampleListPaint>[0];
  onContextMenu?: React.MouseEventHandler<HTMLUListElement>;
}

/** 计算视口内的网格行，用 padding 保留其余行的滚动距离。 */
export function WindowedGrid<T>({
  items, viewport, scrollKey, itemKey, renderItem, className, squareCaption, dataGuide,
  samplePage, onContextMenu,
}: Props<T>) {
  const grid = useRef<HTMLUListElement>(null);
  const pendingScroll = useRef<number>();
  const geometryKey = useRef('');
  const [range, setRange] = useState<Range>(() => ({
    // 在首次绘制前测量 CSS 列宽，避免先构造一批随后立即卸载的卡片。
    start: 0, end: 0, before: 0, after: 0,
  }));
  const [squareRow, setSquareRow] = useState<number>();

  const measure = useCallback((restore = false, save = false) => {
    const element = grid.current;
    const scroller = viewport.current;
    if (!element || !scroller || !scroller.clientHeight || !items.length) return;
    const css = getComputedStyle(element);
    const tracks = css.gridTemplateColumns.split(/\s+/).filter((track) => track.endsWith('px'));
    const columns = Math.max(1, tracks.length);
    const row = squareCaption === undefined
      ? Number.parseFloat(css.gridAutoRows)
      : Number.parseFloat(tracks[0]) + squareCaption;
    if (!Number.isFinite(row) || row <= 0) {
      setRange((old) => old.end ? old : { ...old, end: Math.min(items.length, 12) });
      return;
    }
    if (squareCaption !== undefined) setSquareRow(row);
    const stride = row + (Number.parseFloat(css.rowGap) || 0);
    const offset = element.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientTop;
    const physicalTop = -offset;
    const geometry = `${columns}:${stride}`;
    const needsRestore = restore || (geometryKey.current !== '' && geometryKey.current !== geometry);
    geometryKey.current = geometry;
    let top = physicalTop;
    if (needsRestore) {
      const anchor = anchors.get(scrollKey);
      if (anchor) {
        const found = items[anchor.index] && itemKey(items[anchor.index]) === anchor.key
          ? anchor.index
          : items.findIndex((item) => itemKey(item) === anchor.key);
        const index = found < 0 ? Math.min(items.length - 1, anchor.index) : found;
        top = Math.floor(index / columns) * stride + anchor.offset;
      } else if (restore) {
        top = -Math.max(0, scroller.scrollTop + offset);
      }
      const height = Math.ceil(items.length / columns) * stride;
      const nextTop = Math.max(-scroller.scrollTop - offset, Math.min(top, Math.max(0, height - scroller.clientHeight)));
      pendingScroll.current = Math.max(0, scroller.scrollTop + offset + nextTop);
      top = nextTop;
    }

    if (save && !needsRestore) {
      const index = Math.max(0, Math.min(items.length - 1, Math.floor(top / stride) * columns));
      const first = Math.floor(index / columns) * stride;
      anchors.delete(scrollKey);
      anchors.set(scrollKey, { key: itemKey(items[index]), index, offset: top - first });
      if (anchors.size > MAX_ANCHORS) anchors.delete(anchors.keys().next().value!);
    }

    const next = windowedRows(items.length, columns, stride, top, scroller.clientHeight);
    setRange((old) => old.start === next.start && old.end === next.end &&
      old.before === next.before && old.after === next.after ? old : next);
  }, [items, itemKey, scrollKey, squareCaption, viewport]);

  useLayoutEffect(() => measure(true), [measure]);

  useLayoutEffect(() => {
    const scroller = viewport.current;
    if (!scroller || pendingScroll.current === undefined) return;
    const top = pendingScroll.current;
    pendingScroll.current = undefined;
    if (Math.abs(scroller.scrollTop - top) > 1) scroller.scrollTop = top;
  }, [range, squareRow, viewport, measure]);

  useEffect(() => {
    const element = grid.current;
    const scroller = viewport.current;
    if (!element || !scroller) return;
    measure(geometryKey.current === '');
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    const scroll = () => measure(false, true);
    scroller.addEventListener('scroll', scroll, { passive: true });
    const resize = new ResizeObserver(schedule);
    resize.observe(scroller);
    resize.observe(element);
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      scroller.removeEventListener('scroll', scroll);
    };
  }, [measure, viewport]);

  const shown = items.slice(range.start, range.end);
  useLayoutEffect(() => {
    if (samplePage) return sampleListPaint(samplePage, shown.length);
  }, [samplePage, shown.length]);

  return (
    <ul ref={grid} className={className} data-guide={dataGuide}
      onContextMenu={onContextMenu}
      style={{ paddingTop: range.before, paddingBottom: range.after, gridAutoRows: squareRow }}>
      {shown.map((item, index) => renderItem(item, range.start + index))}
    </ul>
  );
}
