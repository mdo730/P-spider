import type { HpoiDetail, HpoiRef } from './hpoi-intel';

export interface HpoiProductFacts {
  makers: Pick<HpoiRef, 'id' | 'name'>[];
  preorder: {
    status: 'unknown' | 'scheduled' | 'open' | 'closed';
    date?: string;
    evidence?: string;
  };
  release: {
    status: 'unknown' | 'planned' | 'delayed' | 'released';
    date?: string;
    evidence?: string;
  };
}

const MAKER_FIELDS = new Set(['制作', '制作厂商', '制造商']);

function plain(value: unknown): string {
  return String(value ?? '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function validDay(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= days[month - 1];
}

function formatDate(
  year: string,
  month: string,
  day?: string,
): string | undefined {
  const y = Number(year);
  const m = Number(month);
  const d = day === undefined ? undefined : Number(day);
  if (m < 1 || m > 12 || (d !== undefined && !validDay(y, m, d)))
    return undefined;
  const mm = String(m).padStart(2, '0');
  if (d === undefined) return `${year}-${mm}`;
  return `${year}-${mm}-${String(d).padStart(2, '0')}`;
}

type Preorder = HpoiProductFacts['preorder'];
type Release = HpoiProductFacts['release'];

const PREORDER = /预订|预定|开订|开定|预约/;
const RELEASE = /发售|出货|出荷|上市/;
const DELAY = /延期|推迟|延后|延迟|改期|改至|延至|发售日(?:变更|调整)/;
const UNCERTAIN = /辟谣|不实|未经证实|未确认|否认|传闻|是否|[?？]/;
const PENDING = /待定|未定|待公布|另行通知/;
const FUTURE = /即将|预计|计划|将于|定于|拟于|预定\s*(?:于|\d|发售|出货|出荷)/;
const NOT_YET =
  /尚未|暂未|还未|未(?:正式|开始|开放|开订|发售|出货|出荷)|待开订/;

function readDate(text: string): string | undefined {
  // 首个日期是区间起点。年月日无效时，不能把年份单独当作有效日期。
  const match = text.match(
    /(?<!\d)((?:19|20)\d{2})\s*(?:年|[./-])\s*(\d{1,2})(?!\d)(?:\s*(?:月|[./-])\s*(\d{1,2})(?!\d)\s*日?)?/,
  );
  if (match) return formatDate(match[1], match[2], match[3]);
  return text.match(/(?<!\d)((?:19|20)\d{2})(?:年(?!\s*\d)|$)/)?.[1];
}

function fact<S extends string>(status: S, evidence: string, date?: string) {
  return { status, evidence: evidence.slice(0, 120), ...(date && { date }) };
}

// 只使用同一分句里的日期。time 是页面更新时间，不能当成商品日期。
function clauses(text: string) {
  return text
    .split(/[，,。；;！!\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function readPreorder(event: string, text: string): Preorder | undefined {
  if (
    UNCERTAIN.test(text) ||
    /取消预[订定]|预[订定](?:已)?取消|^(?:已)?取消$/.test(text)
  )
    return fact('unknown', text);
  let plan: Preorder | undefined;
  let opened: Preorder | undefined;
  for (const part of clauses(text)) {
    if (RELEASE.test(part)) {
      // 同一分句同时指向开订和出货时，无法断定日期归属。
      if (/已开订|已开启预订/.test(part) && !NOT_YET.test(part))
        opened = fact('open', part);
      continue;
    }
    const date = readDate(part);
    if (/截止|结束|关闭|截订|截单|停止预[订定]/.test(part)) {
      if (/未截止|未结束|尚未|还未/.test(part)) continue;
      if (
        /已(?:于[\d年月日./\s-]+)?(?:截止|结束|关闭|截订|截单)/.test(part) ||
        /^(?:预[订定])?(?:截止|结束|关闭|截订|截单|停止预[订定])$/.test(part)
      )
        return fact('closed', part, date);
      // 截止预告不说明已经截止，也不提供预订开始日期。
      continue;
    }
    if (NOT_YET.test(part) || PENDING.test(part)) return fact('unknown', text);
    if (
      PREORDER.test(part) &&
      !FUTURE.test(part) &&
      /已(?:于[\d年月日./\s-]+)?(?:正式)?开[订定]|预[订定]已开始|已(?:开启|开始|开放)预[订定]|预[订定]进行中|正在预[订定]/.test(
        part,
      )
    )
      opened = fact('open', part, date);
    if (/截止|结束/.test(event)) continue;
    if (
      (PREORDER.test(part) && (FUTURE.test(part) || /公布|公告/.test(part))) ||
      (date && (PREORDER.test(part) || /^\d{4}/.test(part)))
    )
      plan = fact('scheduled', part, date);
  }
  return opened ?? plan;
}

function readRelease(event: string, text: string): Release | undefined {
  if (
    UNCERTAIN.test(text) ||
    /取消(?:发售|出货|出荷)|(?:发售|出货|出荷)(?:已)?取消|^(?:已)?取消$|(?:停止|中止|终止|不再)发售/.test(
      text,
    )
  )
    return fact('unknown', text);
  if (DELAY.test(event) || DELAY.test(text)) {
    // 只有明确指向变更后时间的文字才能作为新计划，排除原定时间。
    const target = text.match(
      /(?:至|到|改为|现定|现为|新(?:发售|出货|出荷)?(?:日|时间|日期))\s*[:：]?\s*(\d{4}[^，,。；;]*)/,
    );
    return fact(
      'delayed',
      text || event,
      target && !PENDING.test(text) ? readDate(target[1]) : undefined,
    );
  }

  let plan: Release | undefined;
  for (const part of clauses(text)) {
    const date = readDate(part);
    const relevant = RELEASE.test(part);
    if (PENDING.test(part)) return fact('unknown', text);
    if (
      !relevant &&
      (PREORDER.test(part) || !date || !/^\d{4}[年./\d月日\s-]*$/.test(part))
    )
      continue;
    if (NOT_YET.test(part)) {
      plan = fact('unknown', text);
      continue;
    }
    if (
      !FUTURE.test(part) &&
      !FUTURE.test(event) &&
      /已(?:于[\d年月日./\s-]+)?(?:正式)?(?:发售|上市|出货|出荷)|(?:发售|出货)中/.test(
        part,
      )
    )
      return fact('released', part, date);
    if (date || FUTURE.test(part) || /公布|确定/.test(part))
      plan = fact('planned', part, date);
  }
  return plan;
}

function specDate(specs: Record<string, string>, field: RegExp) {
  for (const [key, raw] of Object.entries(specs)) {
    if (!field.test(plain(key).replace(/\s+/g, ''))) continue;
    const evidence = plain(raw);
    if (/取消|截止|待定|未定/.test(evidence)) continue;
    const date = readDate(evidence);
    if (date) return { date, evidence: evidence.slice(0, 120) };
  }
}

export function getHpoiProductFacts(
  detail: Pick<HpoiDetail, 'refs' | 'process' | 'specs' | 'releaseDate'>,
): HpoiProductFacts {
  const makers: Pick<HpoiRef, 'id' | 'name'>[] = [];
  const seen = new Set<number>();
  for (const ref of detail.refs || []) {
    if (!ref || ref.type !== 'company') continue;
    if (!Number.isSafeInteger(ref.id) || ref.id <= 0) continue;
    if (!MAKER_FIELDS.has(plain(ref.field))) continue;
    const name = plain(ref.name);
    if (!name || seen.has(ref.id)) continue;
    seen.add(ref.id);
    makers.push({ id: ref.id, name });
  }

  // HPOI 按新到旧排列。无关更新可跳过，取消或否定则阻止旧计划回填。
  let preorder: Preorder | undefined;
  let release: Release | undefined;
  for (const item of detail.process) {
    const event = plain(item.event);
    const isRelease = RELEASE.test(event);
    const isPreorder = !isRelease && PREORDER.test(event);
    if (!isRelease && !isPreorder) continue;
    const sources = [plain(item.detail), plain(item.title)].filter(Boolean);
    if (!sources.length || /取消|已开订|已发售|已出荷|已出货/.test(event))
      sources.unshift(event);
    if (isRelease && !release) {
      for (const text of sources) {
        release = readRelease(event, text);
        if (release) break;
      }
    }
    if (isPreorder && !preorder) {
      for (const text of sources) {
        preorder = readPreorder(event, text);
        if (preorder) break;
      }
    }
    if (preorder && release) break;
  }

  if (!preorder || (preorder.status === 'scheduled' && !preorder.date)) {
    const spec = specDate(
      detail.specs,
      /^(?:预订|预定|开订|开定|预约)(?:开始|开启)?(?:日|日期|时间)?$/,
    );
    if (spec) preorder = { status: 'scheduled', ...spec };
  }
  if (!release || (release.status === 'planned' && !release.date)) {
    const spec = specDate(
      detail.specs,
      /^(?:发售|出货|出荷|上市)(?:日|日期|时间)?$/,
    );
    const raw = plain(detail.releaseDate);
    const date = readDate(raw);
    if (spec) release = { status: 'planned', ...spec };
    else if (date) release = fact('planned', raw, date);
  }
  return {
    makers,
    preorder: preorder ?? { status: 'unknown' },
    release: release ?? { status: 'unknown' },
  };
}
