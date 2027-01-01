#!/usr/bin/env node
/**
 * Generate reproducible synthetic fixtures for the P-Spider 2.0 subscription
 * import acceptance work (task 2, docs/p-spider-2.0/import-fixtures.md).
 *
 * Constraints honoured by this script:
 * - Node.js standard library only.
 * - Synthetic data only: no user files, no network, no app source/store imports.
 * - Does not implement a product import parser; expectations come directly from
 *   the fixed block definitions and baselines documented for section 4.
 * - All platform author IDs are generated and retained as strings.
 *
 * Usage:
 *   node scripts/generate-subscription-import-fixtures.mjs [--out-dir <dir>]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const PLATFORM = '未选平台';
const CATEGORIES = ['有效', '重复', '已订阅', '歧义', '待查询', '无效', '空行'];

// Section 4.2 documented counts.
const DOC_TOTAL_COUNTS = Object.freeze({
  有效: 735,
  重复: 70,
  已订阅: 45,
  歧义: 35,
  待查询: 55,
  无效: 50,
  空行: 10,
});

// Section 4.2 documented per-range expectations.
const DOC_RANGES = [
  { start: 1, end: 400, counts: { 有效: 400 }, description: '唯一 X 作者（@ / x.com / twitter.com，含大写 URL 变体）' },
  { start: 401, end: 600, counts: { 有效: 200 }, description: '唯一 Pawchive 作者（链接 / service/ID / /posts / 大写 service）' },
  { start: 601, end: 700, counts: { 有效: 100 }, description: '唯一 pixiv 作者（显式主页链接）' },
  { start: 701, end: 760, counts: { 重复: 60 }, description: '分别重复 1–700 中 X 20、Pawchive 20、pixiv 20' },
  { start: 761, end: 800, counts: { 已订阅: 40 }, description: '4 个已有订阅各 10 行（文档称 10 种写法）' },
  { start: 801, end: 830, counts: { 歧义: 30 }, description: '未选平台纯数字 600001..600030' },
  { start: 831, end: 850, counts: { 待查询: 20 }, description: 'pixiv 作品链接 750001..750020' },
  { start: 851, end: 865, counts: { 待查询: 15 }, description: 'X /i/status/... 链接' },
  { start: 866, end: 895, counts: { 无效: 30 }, description: '20 条无效文本 + 10 条超长数字' },
  { start: 896, end: 900, counts: { 空行: 5 }, description: '空行（空串/空格/Tab/全角空格）' },
  { start: 901, end: 910, counts: { 有效: 10 }, description: '同号跨平台（X/Pawchive/pixiv）及 patreon/880001' },
  { start: 911, end: 920, counts: { 有效: 5, 重复: 5 }, description: '5 条新 Pawchive + 5 条对应 URL 重复' },
  { start: 921, end: 930, counts: { 有效: 10 }, description: '与已有订阅同号但不同平台/service 的新作者' },
  { start: 931, end: 950, counts: { 待查询: 20 }, description: '10 条 pixiv 作品链接 + 10 条 X /i/status 链接' },
  { start: 951, end: 970, counts: { 无效: 20 }, description: '非官方域名、保留路径、坏 ID、非 ASCII 数字等' },
  { start: 971, end: 975, counts: { 空行: 5 }, description: '空行' },
  { start: 976, end: 985, counts: { 有效: 10 }, description: '5 条新 X + 5 条新 pixiv' },
  { start: 986, end: 990, counts: { 已订阅: 5 }, description: '已有订阅的 URL/大小写变体' },
  { start: 991, end: 995, counts: { 重复: 5 }, description: '976–980 的 URL 重复' },
  { start: 996, end: 1000, counts: { 歧义: 5 }, description: '未选平台纯数字 600031..600035' },
];

const BASELINE_SUBSCRIPTIONS = Object.freeze([
  { source: 'twitter', username: 'existing_x', normalizedKey: 'twitter:existing_x' },
  { source: 'pawchive', username: 'fanbox/900001', normalizedKey: 'pawchive:fanbox/900001' },
  { source: 'pawchive', username: 'patreon/900002', normalizedKey: 'pawchive:patreon/900002' },
  { source: 'pixiv', username: '900003', normalizedKey: 'pixiv:900003' },
]);
const BASELINE_BY_KEY = new Map(BASELINE_SUBSCRIPTIONS.map((entry) => [entry.normalizedKey, entry]));

const PENDING_RULES = {
  'N-01': {
    topic: '未选平台纯数字一律标为歧义，不自动探测、不向站点广播',
    docRefs: ['第2节 建议判定顺序 5', 'N-01', 'N-03', 'N-06', 'N-13', '4.2 801–830 / 996–1000'],
    impact: '按未选平台纯数字=歧义暂判。若改为按上下文归属或自动探测，35 行「歧义」会改判，具体新分类取决于最终产品规则。',
  },
  'N-07': {
    topic: '未选平台 @用户名 是否可仅凭 @ 语法归为 X（含纯数字 @用户名）',
    docRefs: ['第2节 建议判定顺序 5', 'N-07', '4.2 1–400 / 761–800 / 901–910 / 976–985 / 991–995'],
    impact: '按 N-07/4.2 暂标为有效或已订阅。若未选平台时 @ 也必须先选平台，相关行会改判（可能是歧义或无效，需由产品规则决定）；有效、重复、已订阅计数将连带变化，不能在不改规则的前提下给出唯一边界计数。',
  },
  'N-02': {
    topic: 'X 是否允许 1–15 位纯数字用户名（@880001..@880003）',
    docRefs: ['N-02', 'N-07', 'N-12', '4.2 补充约束'],
    impact: '若禁止纯数字 X 用户名，3 行（901、904、907）由有效变无效：有效 735→732，无效 50→53（与文档补充约束一致）。',
  },
  'N-09': {
    topic: '未选平台时 service/ID 是否自带 Pawchive 平台与 service 并可直接判有效',
    docRefs: ['N-09', '4.2 401–600 / 901–920 / 921–930 / 986–990'],
    impact: '按 N-09 暂标为有效或已订阅。若要求先选平台，相关行会改判（具体类别取决于新规则）；重复行依赖于对应更早有效项，计数也会连带变化。',
  },
  'P-04': {
    topic: 'Pawchive service 大小写是否统一小写后再生成规范化键',
    docRefs: ['P-04', 'P-10', 'D-03', 'E-02', 'E-03', '4.1 / 4.2'],
    impact: '按建议统一小写暂判。若 service 大小写敏感，相关行规范化键与展示名会改变，721–740 的批内重复及 761–790 的已订阅匹配可能失效。',
  },
  'P-05': {
    topic: 'Pawchive 带 /posts 额外路径的链接是否接受为作者来源',
    docRefs: ['P-05', 'W-06', '4.2 401–600 / 721–740 / 761–800'],
    impact: '按建议暂判有效/已订阅。若只收主页路径，401–600 中 50 行会变无效，依赖这些更早有效项的 5 条重复以及 4 条已订阅写法也会受影响。',
  },
  'X-04': {
    topic: 'X 用户名大小写展示与规范化键是否统一小写（忽略大小写判重）',
    docRefs: ['X-04', 'E-02', 'E-03', '4.1 / 4.2'],
    impact: '按建议以小写生成规范化键，当前分类不变；展示大小写待确认。若键改为大小写敏感，大写链接、重复与已订阅匹配会受影响。',
  },
  'W-05': {
    topic: 'X 推文链接（路径已含作者名）是否接受为作者来源',
    docRefs: ['X-05', 'X-06', 'W-05', '4.2 761–800'],
    impact: '按建议暂判已订阅。若拒绝推文链接，2 行（764、769）由已订阅变无效：已订阅 45→43，无效 50→52。',
  },
  'W-04': {
    topic: 'X /i/status/<id> 不含作者名的链接是否支持查询作者，或直接判无效',
    docRefs: ['X-07', 'W-04', '4.2 851–865 / 941–950'],
    impact: '按建议暂标待查询且作者未知。若直接判无效，25 行由待查询转无效：待查询 55→30，无效 50→75。',
  },
  'W-01': {
    topic: 'pixiv 作品链接是否支持查询作者；预览阶段不得假定作者',
    docRefs: ['V-07', 'W-01', 'W-02', 'W-03', 'W-08', '4.2 831–850 / 931–940'],
    impact: '按建议暂标待查询且作者字段为空/未知。若直接判无效，30 行由待查询转无效：待查询 55→25，无效 50→80。若支持查询，确认查询前计数仍为待查询。',
  },
  'Z-04': {
    topic: '全角空格 U+3000 是否按 Unicode 空白视为空行',
    docRefs: ['Z-04', '4.2 896–900 / 971–975', '补充约束'],
    impact: '若不算空行，2 行（900、974）由空行变无效：空行 10→8，无效 50→52（与文档补充约束一致）。',
  },
  'Z-31': {
    topic: 'Pawchive/pixiv 数字 ID 上限（建议 1–20 位 ASCII）及未选平台超长数字的校验优先级',
    docRefs: ['Z-22', 'Z-23', 'Z-24', 'Z-25', 'Z-27', 'Z-31', '4.2 886–895'],
    impact: '按“先长度非法→无效、上限 20 位”暂判。若先判平台歧义，10 行由无效变歧义（无效 50→40，歧义 35→45）；若上限改为其他值，886–895 分类需重算。',
  },
  'V-15': {
    topic: 'pixiv 是否只允许 pixiv.net / www.pixiv.net 域名白名单',
    docRefs: ['V-15', 'Z-15', '第5节 5'],
    impact: '按建议暂判无效。若保留现状宽松解析，866 行会按 users/700001 进入有效，有效与无效计数随之改变。',
  },
  'V-16': {
    topic: 'pixiv 作品链接是否校验域名白名单',
    docRefs: ['V-16', 'W-01', '第5节 5'],
    impact: '按建议暂判无效。若保留现状宽松解析，867 行会按作品 750001 进入待查询：待查询 55→56，无效 50→49。',
  },
  'V-19': {
    topic: 'pixiv 小说链接 ?id= 是否判无效（现状兜底会把数字当画师 ID）',
    docRefs: ['V-19', '第5节 5'],
    impact: '按建议暂判无效。若保留现状兜底，954 行会按画师 700001 进入有效：有效 735→736，无效 50→49。',
  },
};

/**
 * Exact generator copied from docs/p-spider-2.0/import-fixtures.md section 4.1.
 * Deterministic, fixed order, no randomness.
 */
function buildFixture1000() {
  const out = [];
  const pad4 = (n) => String(n).padStart(4, '0');
  const SERVICES = ['fanbox', 'patreon', 'discord'];

  // 1–400：400 个唯一 X 作者（显式链接或 @，避免未选平台时裸用户名歧义）
  for (let j = 1; j <= 400; j++) {
    const h = `fx_${pad4(j)}`;
    if (j % 3 === 1) out.push(`@${h}`);
    else if (j % 3 === 2) out.push(`https://x.com/${h}`);
    else out.push(`https://twitter.com/${h.toUpperCase()}`);
  }

  // 401–600：200 个唯一 Pawchive 作者（service 循环，ID=810001..810200）
  for (let j = 1; j <= 200; j++) {
    const service = SERVICES[(j - 1) % 3];
    const id = String(810000 + j);
    const f = j % 4;
    if (f === 1) out.push(`https://pawchive.pw/${service}/user/${id}`);
    else if (f === 2) out.push(`${service}/${id}`);
    else if (f === 3) out.push(`https://www.pawchive.pw/${service}/user/${id}/posts`);
    else out.push(`${service.toUpperCase()}/${id}`);
  }

  // 601–700：100 个唯一 pixiv 作者（显式主页链接，ID=710001..710100）
  for (let j = 1; j <= 100; j++) {
    const id = String(710000 + j);
    const f = j % 3;
    if (f === 1) out.push(`https://www.pixiv.net/users/${id}`);
    else if (f === 2) out.push(`https://www.pixiv.net/en/users/${id}/illustrations`);
    else out.push(`https://www.pixiv.net/users/${id}/illustrations`);
  }

  // 701–720：20 条 X 批内重复（对应 fx_0001..fx_0020）
  for (let j = 1; j <= 20; j++) {
    out.push(`https://x.com/FX_${pad4(j)}`);
  }

  // 721–740：20 条 Pawchive 批内重复（对应 810001..810020，service 大写）
  for (let j = 1; j <= 20; j++) {
    const service = SERVICES[(j - 1) % 3].toUpperCase();
    out.push(`https://www.pawchive.pw/${service}/user/${String(810000 + j)}`);
  }

  // 741–760：20 条 pixiv 批内重复（对应 710001..710020）
  for (let j = 1; j <= 20; j++) {
    out.push(`https://www.pixiv.net/en/users/${String(710000 + j)}`);
  }

  // 761–800：40 条已订阅（4 个已有订阅各 10 种写法）
  const xExisting = [
    '@existing_x',
    'https://x.com/existing_x',
    'https://twitter.com/Existing_X',
    'https://www.x.com/existing_x/status/1000000000000000001',
    '@Existing_X',
  ];
  for (let k = 0; k < 2; k++) for (const v of xExisting) out.push(v);

  const fanboxExisting = [
    'fanbox/900001',
    'https://pawchive.pw/fanbox/user/900001',
    'https://www.pawchive.pw/fanbox/user/900001/posts',
    'FANBOX/900001',
    'https://pawchive.pw/Fanbox/user/900001',
  ];
  for (let k = 0; k < 2; k++) for (const v of fanboxExisting) out.push(v);

  const patreonExisting = [
    'patreon/900002',
    'https://pawchive.pw/patreon/user/900002',
    'https://www.pawchive.pw/patreon/user/900002/posts',
    'PATREON/900002',
    'https://pawchive.pw/Patreon/user/900002',
  ];
  for (let k = 0; k < 2; k++) for (const v of patreonExisting) out.push(v);

  const pixivExisting = [
    'https://www.pixiv.net/users/900003',
    'https://www.pixiv.net/en/users/900003',
    'https://pixiv.net/users/900003/illustrations',
    'https://www.pixiv.net/users/900003/illustrations',
    'https://www.pixiv.net/en/users/900003/illustrations',
  ];
  for (let k = 0; k < 2; k++) for (const v of pixivExisting) out.push(v);

  // 801–830：30 条未选平台纯数字 → 歧义
  for (let j = 1; j <= 30; j++) out.push(String(600000 + j));

  // 831–850：20 条 pixiv 作品链接 → 待查询（作者未知）
  for (let j = 1; j <= 20; j++) out.push(`https://www.pixiv.net/artworks/${750000 + j}`);

  // 851–865：15 条 X /i/status 链接 → 待查询（作者未知）
  for (let j = 1; j <= 15; j++) {
    out.push(`https://x.com/i/status/1000000000000000${String(j).padStart(2, '0')}`);
  }

  // 866–885：20 条明确无效（非官方域名、保留路径、错误格式等）
  out.push(
    'https://example.com/users/700001',
    'https://example.com/artworks/750001',
    'https://example.com/fx_0001',
    'https://kemono.su/fanbox/user/810001',
    'https://pawchive.pw/810001',
    'https://x.com/',
    'https://x.com/home',
    'https://www.pixiv.net/users/abc',
    'fanbox/abc',
    'pixiv.net/users/',
    'https://x.com/i',
    'https://twitter.com/search',
    'https://pawchive.pw//user/810001',
    'https://www.pixiv.net/artworks/',
    'https://pixiv.net/users/-1',
    '@@fx_0001',
    '@',
    '@fx-0001',
    'fx_0001/extra',
    'fanbox//810001',
  );

  // 886–895：10 条超长数字（9 条 21 位 + 1 条 1000 位）→ 无效
  for (let j = 1; j <= 9; j++) {
    out.push(`${String(600100 + j)}${'0'.repeat(15)}`);
  }
  out.push('9'.repeat(1000));

  // 896–900：5 条空行 → 忽略
  out.push('', '   ', '\t', ' \t ', '\u3000');

  // 901–910：10 条跨平台/同号不同 service 的有效项
  for (let k = 1; k <= 3; k++) {
    const n = `88000${k}`;
    out.push(`@${n}`, `fanbox/${n}`, `https://www.pixiv.net/users/${n}`);
  }
  out.push('patreon/880001');

  // 911–915：5 条新 Pawchive；916–920：对应 5 条批内重复
  for (let j = 1; j <= 5; j++) out.push(`discord/88100${j}`);
  for (let j = 1; j <= 5; j++) {
    out.push(`https://pawchive.pw/discord/user/88100${j}`);
  }

  // 921–930：10 条与已有订阅同号但不同平台/服务的有效项
  out.push(
    'patreon/900001',
    'https://www.pixiv.net/users/900001',
    'https://www.pixiv.net/users/900002',
    'https://x.com/fx_900001',
    'discord/900002',
    '@fx_900002',
    'https://www.pixiv.net/users/900004',
    'fanbox/900003',
    'patreon/900003',
    'https://www.pixiv.net/users/900005',
  );

  // 931–940：10 条 pixiv 作品链接；941–950：10 条 X /i/status 链接 → 待查询
  for (let j = 1; j <= 10; j++) {
    out.push(`https://www.pixiv.net/artworks/${750100 + j}`);
  }
  for (let j = 1; j <= 10; j++) {
    out.push(`https://x.com/i/status/2000000000000000${String(j).padStart(2, '0')}`);
  }

  // 951–970：20 条明确无效
  out.push(
    'https://m.fanbox.cc/users/810001',
    'https://www.patreon.com/user?u=810001',
    'https://twitter.com/home',
    'https://www.pixiv.net/novel/show.php?id=700001',
    'https://www.pixiv.net/artworks/abc',
    'https://x.com/',
    'https://x.com/i',
    'https://www.pixiv.net/users/abc',
    'fanbox/abc',
    'https://pawchive.pw/fanbox/user/abc',
    'https://pawchive.pw//user/810001',
    'https://www.pixiv.net/artworks/',
    '@@fx_0001',
    '@fx-0001',
    'fanbox//810001',
    'https://www.x.com/',
    'https://twitter.com/',
    '@',
    'fx_0001/extra',
    'https://www.pixiv.net/users/７００００１',
  );

  // 971–975：5 条空行
  out.push('', '  ', '\t', '\u3000', ' \t ');

  // 976–985：10 条唯一有效（5 X + 5 pixiv）
  for (let j = 1; j <= 5; j++) out.push(`@fx_100${j}`);
  for (let j = 1; j <= 5; j++) out.push(`https://www.pixiv.net/users/${720000 + j}`);

  // 986–990：5 条已订阅
  out.push(
    '@existing_x',
    'https://pawchive.pw/fanbox/user/900001',
    'patreon/900002',
    'https://www.pixiv.net/users/900003',
    'https://twitter.com/Existing_X',
  );

  // 991–995：5 条批内重复（对应 976–980 的 X 作者）
  for (let j = 1; j <= 5; j++) out.push(`https://x.com/fx_100${j}`);

  // 996–1000：5 条未选平台纯数字 → 歧义
  for (let j = 1; j <= 5; j++) out.push(String(600030 + j));

  return out;
}

function docRangeForLine(line) {
  const range = DOC_RANGES.find((item) => line >= item.start && line <= item.end);
  return range ? `${range.start}-${range.end}` : null;
}

function uniqueSorted(values) {
  return [...new Set(values)].sort();
}

function buildExpectedRows(fixtures) {
  const rows = [];
  const validByKey = new Map();
  const validByLine = new Map();
  let cursor = 0;
  const pad4 = (n) => String(n).padStart(4, '0');
  const SERVICES = ['fanbox', 'patreon', 'discord'];

  function add(expectedInput, spec) {
    if (cursor >= fixtures.length) {
      throw new Error(`Expected-row builder exhausted fixtures at line ${cursor + 1}`);
    }
    const line = cursor + 1;
    const actualInput = fixtures[cursor];
    if (actualInput !== expectedInput) {
      throw new Error(
        `Fixture/expectation alignment mismatch at line ${line}: expected ${JSON.stringify(expectedInput)}, got ${JSON.stringify(actualInput)}`,
      );
    }
    cursor += 1;

    const classification = spec.classification;
    if (!CATEGORIES.includes(classification)) {
      throw new Error(`Unknown classification ${JSON.stringify(classification)} at line ${line}`);
    }

    const row = {
      line,
      input: actualInput,
      platformContext: PLATFORM,
      site: spec.site ?? null,
      classification,
      normalizedKey: spec.normalizedKey ?? null,
      authorId: spec.authorId ?? null,
      authorService: spec.authorService ?? null,
      duplicateOf: spec.duplicateOf ?? null,
      existingSubscription: spec.existingSubscription ?? null,
      pendingQuery: classification === '待查询',
      pendingRules: uniqueSorted(spec.pendingRules ?? []),
      docRange: docRangeForLine(line),
    };

    if (row.authorId !== null && typeof row.authorId !== 'string') {
      throw new Error(`Non-string authorId at line ${line}`);
    }
    if (row.authorService !== null && typeof row.authorService !== 'string') {
      throw new Error(`Non-string authorService at line ${line}`);
    }
    if (row.normalizedKey !== null && typeof row.normalizedKey !== 'string') {
      throw new Error(`Non-string normalizedKey at line ${line}`);
    }

    rows.push(row);
    if (classification === '有效') {
      if (!row.normalizedKey || !row.authorId) {
        throw new Error(`Valid row missing key/author at line ${line}`);
      }
      if (validByKey.has(row.normalizedKey)) {
        throw new Error(`Duplicate valid key ${row.normalizedKey} at line ${line}`);
      }
      if (BASELINE_BY_KEY.has(row.normalizedKey)) {
        throw new Error(`Valid key ${row.normalizedKey} collides with baseline at line ${line}`);
      }
      validByKey.set(row.normalizedKey, row);
      validByLine.set(line, row);
    }
    return row;
  }

  function addValid(expectedInput, spec) {
    return add(expectedInput, { ...spec, classification: '有效' });
  }

  function addDuplicate(expectedInput, normalizedKey, extraPendingRules = []) {
    const ref = validByKey.get(normalizedKey);
    if (!ref) {
      throw new Error(`Duplicate ${JSON.stringify(expectedInput)} has no earlier valid key ${normalizedKey}`);
    }
    if (BASELINE_BY_KEY.has(normalizedKey)) {
      throw new Error(`Duplicate key ${normalizedKey} is an existing subscription; must be 已订阅`);
    }
    return add(expectedInput, {
      site: ref.site,
      classification: '重复',
      normalizedKey,
      authorId: ref.authorId,
      authorService: ref.authorService,
      duplicateOf: { line: ref.line, normalizedKey },
      pendingRules: [...ref.pendingRules, ...extraPendingRules],
    });
  }

  function addSubscribed(expectedInput, normalizedKey, extraPendingRules = []) {
    const baseline = BASELINE_BY_KEY.get(normalizedKey);
    if (!baseline) {
      throw new Error(`Subscribed key ${normalizedKey} is not in the fixed baseline`);
    }
    let site;
    let authorId;
    let authorService = null;
    if (baseline.source === 'twitter') {
      site = 'X';
      authorId = baseline.username; // already lower-case normalized handle
    } else if (baseline.source === 'pawchive') {
      site = 'Pawchive';
      const parts = baseline.username.split('/');
      authorService = parts[0];
      authorId = parts[1];
    } else {
      site = 'pixiv';
      authorId = baseline.username;
    }
    return add(expectedInput, {
      site,
      classification: '已订阅',
      normalizedKey,
      authorId,
      authorService,
      existingSubscription: { source: baseline.source, username: baseline.username },
      pendingRules: extraPendingRules,
    });
  }

  function addSimple(expectedInput, classification, pendingRules = []) {
    return add(expectedInput, { classification, pendingRules });
  }

  // 1–400: unique X authors.
  for (let j = 1; j <= 400; j++) {
    const h = `fx_${pad4(j)}`;
    let input;
    let pendingRules = [];
    if (j % 3 === 1) {
      input = `@${h}`;
      pendingRules = ['N-07'];
    } else if (j % 3 === 2) {
      input = `https://x.com/${h}`;
    } else {
      input = `https://twitter.com/${h.toUpperCase()}`;
      pendingRules = ['X-04'];
    }
    addValid(input, {
      site: 'X',
      normalizedKey: `twitter:${h}`,
      authorId: h,
      pendingRules,
    });
  }

  // 401–600: unique Pawchive authors.
  for (let j = 1; j <= 200; j++) {
    const service = SERVICES[(j - 1) % 3];
    const id = String(810000 + j);
    const f = j % 4;
    let input;
    let pendingRules = [];
    if (f === 1) input = `https://pawchive.pw/${service}/user/${id}`;
    else if (f === 2) {
      input = `${service}/${id}`;
      pendingRules = ['N-09'];
    } else if (f === 3) {
      input = `https://www.pawchive.pw/${service}/user/${id}/posts`;
      pendingRules = ['P-05'];
    } else {
      input = `${service.toUpperCase()}/${id}`;
      pendingRules = ['N-09', 'P-04'];
    }
    addValid(input, {
      site: 'Pawchive',
      normalizedKey: `pawchive:${service}/${id}`,
      authorId: id,
      authorService: service,
      pendingRules,
    });
  }

  // 601–700: unique pixiv authors.
  for (let j = 1; j <= 100; j++) {
    const id = String(710000 + j);
    const f = j % 3;
    let input;
    if (f === 1) input = `https://www.pixiv.net/users/${id}`;
    else if (f === 2) input = `https://www.pixiv.net/en/users/${id}/illustrations`;
    else input = `https://www.pixiv.net/users/${id}/illustrations`;
    addValid(input, {
      site: 'pixiv',
      normalizedKey: `pixiv:${id}`,
      authorId: id,
    });
  }

  // 701–720: X in-batch duplicates of fx_0001..fx_0020.
  for (let j = 1; j <= 20; j++) {
    addDuplicate(`https://x.com/FX_${pad4(j)}`, `twitter:fx_${pad4(j)}`, ['X-04']);
  }

  // 721–740: Pawchive in-batch duplicates of 810001..810020 (upper-case service).
  for (let j = 1; j <= 20; j++) {
    const service = SERVICES[(j - 1) % 3];
    const id = String(810000 + j);
    addDuplicate(
      `https://www.pawchive.pw/${service.toUpperCase()}/user/${id}`,
      `pawchive:${service}/${id}`,
      ['P-04'],
    );
  }

  // 741–760: pixiv in-batch duplicates of 710001..710020.
  for (let j = 1; j <= 20; j++) {
    const id = String(710000 + j);
    addDuplicate(`https://www.pixiv.net/en/users/${id}`, `pixiv:${id}`);
  }

  // 761–770: X existing subscription variants (5 variants x 2).
  const xExisting = [
    ['@existing_x', ['N-07']],
    ['https://x.com/existing_x', []],
    ['https://twitter.com/Existing_X', ['X-04']],
    ['https://www.x.com/existing_x/status/1000000000000000001', ['W-05']],
    ['@Existing_X', ['N-07', 'X-04']],
  ];
  for (let k = 0; k < 2; k++) {
    for (const [input, pendingRules] of xExisting) {
      addSubscribed(input, 'twitter:existing_x', pendingRules);
    }
  }

  // 771–780: Pawchive fanbox/900001 variants (5 variants x 2).
  const fanboxExisting = [
    ['fanbox/900001', ['N-09']],
    ['https://pawchive.pw/fanbox/user/900001', []],
    ['https://www.pawchive.pw/fanbox/user/900001/posts', ['P-05']],
    ['FANBOX/900001', ['N-09', 'P-04']],
    ['https://pawchive.pw/Fanbox/user/900001', ['P-04']],
  ];
  for (let k = 0; k < 2; k++) {
    for (const [input, pendingRules] of fanboxExisting) {
      addSubscribed(input, 'pawchive:fanbox/900001', pendingRules);
    }
  }

  // 781–790: Pawchive patreon/900002 variants (5 variants x 2).
  const patreonExisting = [
    ['patreon/900002', ['N-09']],
    ['https://pawchive.pw/patreon/user/900002', []],
    ['https://www.pawchive.pw/patreon/user/900002/posts', ['P-05']],
    ['PATREON/900002', ['N-09', 'P-04']],
    ['https://pawchive.pw/Patreon/user/900002', ['P-04']],
  ];
  for (let k = 0; k < 2; k++) {
    for (const [input, pendingRules] of patreonExisting) {
      addSubscribed(input, 'pawchive:patreon/900002', pendingRules);
    }
  }

  // 791–800: pixiv 900003 variants (5 variants x 2).
  const pixivExisting = [
    'https://www.pixiv.net/users/900003',
    'https://www.pixiv.net/en/users/900003',
    'https://pixiv.net/users/900003/illustrations',
    'https://www.pixiv.net/users/900003/illustrations',
    'https://www.pixiv.net/en/users/900003/illustrations',
  ];
  for (let k = 0; k < 2; k++) {
    for (const input of pixivExisting) {
      addSubscribed(input, 'pixiv:900003');
    }
  }

  // 801–830: unselected-platform pure numbers -> ambiguous.
  for (let j = 1; j <= 30; j++) {
    addSimple(String(600000 + j), '歧义', ['N-01']);
  }

  // 831–850: pixiv artwork links -> pending query, author unknown.
  for (let j = 1; j <= 20; j++) {
    addSimple(`https://www.pixiv.net/artworks/${750000 + j}`, '待查询', ['W-01', 'W-02']);
  }

  // 851–865: X /i/status links -> pending query, author unknown.
  for (let j = 1; j <= 15; j++) {
    addSimple(
      `https://x.com/i/status/1000000000000000${String(j).padStart(2, '0')}`,
      '待查询',
      ['W-04'],
    );
  }

  // 866–885: 20 explicitly invalid inputs.
  const invalidA = [
    ['https://example.com/users/700001', ['V-15']],
    ['https://example.com/artworks/750001', ['V-16']],
    ['https://example.com/fx_0001', []],
    ['https://kemono.su/fanbox/user/810001', []],
    ['https://pawchive.pw/810001', []],
    ['https://x.com/', []],
    ['https://x.com/home', []],
    ['https://www.pixiv.net/users/abc', []],
    ['fanbox/abc', []],
    ['pixiv.net/users/', []],
    ['https://x.com/i', []],
    ['https://twitter.com/search', []],
    ['https://pawchive.pw//user/810001', []],
    ['https://www.pixiv.net/artworks/', []],
    ['https://pixiv.net/users/-1', []],
    ['@@fx_0001', []],
    ['@', []],
    ['@fx-0001', []],
    ['fx_0001/extra', []],
    ['fanbox//810001', []],
  ];
  for (const [input, pendingRules] of invalidA) addSimple(input, '无效', pendingRules);

  // 886–895: 10 overlong numeric IDs.
  for (let j = 1; j <= 9; j++) {
    addSimple(`${String(600100 + j)}${'0'.repeat(15)}`, '无效', ['Z-31']);
  }
  addSimple('9'.repeat(1000), '无效', ['Z-24', 'Z-31']);

  // 896–900: blank lines.
  const blankA = [
    ['', []],
    ['   ', []],
    ['\t', []],
    [' \t ', []],
    ['\u3000', ['Z-04']],
  ];
  for (const [input, pendingRules] of blankA) addSimple(input, '空行', pendingRules);

  // 901–910: cross-platform / same-number different-service valid items.
  for (let k = 1; k <= 3; k++) {
    const n = `88000${k}`;
    addValid(`@${n}`, {
      site: 'X',
      normalizedKey: `twitter:${n}`,
      authorId: n,
      pendingRules: ['N-07', 'N-02'],
    });
    addValid(`fanbox/${n}`, {
      site: 'Pawchive',
      normalizedKey: `pawchive:fanbox/${n}`,
      authorId: n,
      authorService: 'fanbox',
      pendingRules: ['N-09'],
    });
    addValid(`https://www.pixiv.net/users/${n}`, {
      site: 'pixiv',
      normalizedKey: `pixiv:${n}`,
      authorId: n,
    });
  }
  addValid('patreon/880001', {
    site: 'Pawchive',
    normalizedKey: 'pawchive:patreon/880001',
    authorId: '880001',
    authorService: 'patreon',
    pendingRules: ['N-09'],
  });

  // 911–920: 5 new Pawchive + 5 URL duplicates.
  for (let j = 1; j <= 5; j++) {
    const id = `88100${j}`;
    addValid(`discord/${id}`, {
      site: 'Pawchive',
      normalizedKey: `pawchive:discord/${id}`,
      authorId: id,
      authorService: 'discord',
      pendingRules: ['N-09'],
    });
  }
  for (let j = 1; j <= 5; j++) {
    const id = `88100${j}`;
    addDuplicate(`https://pawchive.pw/discord/user/${id}`, `pawchive:discord/${id}`);
  }

  // 921–930: same number as baseline but different platform/service -> valid.
  const crossPlatformValid = [
    ['patreon/900001', 'Pawchive', 'pawchive:patreon/900001', '900001', 'patreon', ['N-09']],
    ['https://www.pixiv.net/users/900001', 'pixiv', 'pixiv:900001', '900001', null, []],
    ['https://www.pixiv.net/users/900002', 'pixiv', 'pixiv:900002', '900002', null, []],
    ['https://x.com/fx_900001', 'X', 'twitter:fx_900001', 'fx_900001', null, []],
    ['discord/900002', 'Pawchive', 'pawchive:discord/900002', '900002', 'discord', ['N-09']],
    ['@fx_900002', 'X', 'twitter:fx_900002', 'fx_900002', null, ['N-07']],
    ['https://www.pixiv.net/users/900004', 'pixiv', 'pixiv:900004', '900004', null, []],
    ['fanbox/900003', 'Pawchive', 'pawchive:fanbox/900003', '900003', 'fanbox', ['N-09']],
    ['patreon/900003', 'Pawchive', 'pawchive:patreon/900003', '900003', 'patreon', ['N-09']],
    ['https://www.pixiv.net/users/900005', 'pixiv', 'pixiv:900005', '900005', null, []],
  ];
  for (const [input, site, normalizedKey, authorId, authorService, pendingRules] of crossPlatformValid) {
    addValid(input, { site, normalizedKey, authorId, authorService, pendingRules });
  }

  // 931–950: pixiv artwork + X /i/status links -> pending query.
  for (let j = 1; j <= 10; j++) {
    addSimple(`https://www.pixiv.net/artworks/${750100 + j}`, '待查询', ['W-01', 'W-02']);
  }
  for (let j = 1; j <= 10; j++) {
    addSimple(
      `https://x.com/i/status/2000000000000000${String(j).padStart(2, '0')}`,
      '待查询',
      ['W-04'],
    );
  }

  // 951–970: 20 explicitly invalid inputs.
  const invalidB = [
    ['https://m.fanbox.cc/users/810001', []],
    ['https://www.patreon.com/user?u=810001', []],
    ['https://twitter.com/home', []],
    ['https://www.pixiv.net/novel/show.php?id=700001', ['V-19']],
    ['https://www.pixiv.net/artworks/abc', []],
    ['https://x.com/', []],
    ['https://x.com/i', []],
    ['https://www.pixiv.net/users/abc', []],
    ['fanbox/abc', []],
    ['https://pawchive.pw/fanbox/user/abc', []],
    ['https://pawchive.pw//user/810001', []],
    ['https://www.pixiv.net/artworks/', []],
    ['@@fx_0001', []],
    ['@fx-0001', []],
    ['fanbox//810001', []],
    ['https://www.x.com/', []],
    ['https://twitter.com/', []],
    ['@', []],
    ['fx_0001/extra', []],
    ['https://www.pixiv.net/users/７００００１', []],
  ];
  for (const [input, pendingRules] of invalidB) addSimple(input, '无效', pendingRules);

  // 971–975: blank lines.
  const blankB = [
    ['', []],
    ['  ', []],
    ['\t', []],
    ['\u3000', ['Z-04']],
    [' \t ', []],
  ];
  for (const [input, pendingRules] of blankB) addSimple(input, '空行', pendingRules);

  // 976–985: 5 new X + 5 new pixiv valid items.
  for (let j = 1; j <= 5; j++) {
    const h = `fx_100${j}`;
    addValid(`@${h}`, {
      site: 'X',
      normalizedKey: `twitter:${h}`,
      authorId: h,
      pendingRules: ['N-07'],
    });
  }
  for (let j = 1; j <= 5; j++) {
    const id = String(720000 + j);
    addValid(`https://www.pixiv.net/users/${id}`, {
      site: 'pixiv',
      normalizedKey: `pixiv:${id}`,
      authorId: id,
    });
  }

  // 986–990: 5 existing subscription variants.
  addSubscribed('@existing_x', 'twitter:existing_x', ['N-07']);
  addSubscribed('https://pawchive.pw/fanbox/user/900001', 'pawchive:fanbox/900001');
  addSubscribed('patreon/900002', 'pawchive:patreon/900002', ['N-09']);
  addSubscribed('https://www.pixiv.net/users/900003', 'pixiv:900003');
  addSubscribed('https://twitter.com/Existing_X', 'twitter:existing_x', ['X-04']);

  // 991–995: duplicates of 976–980.
  for (let j = 1; j <= 5; j++) {
    const h = `fx_100${j}`;
    addDuplicate(`https://x.com/${h}`, `twitter:${h}`);
  }

  // 996–1000: unselected-platform pure numbers -> ambiguous.
  for (let j = 1; j <= 5; j++) {
    addSimple(String(600030 + j), '歧义', ['N-01']);
  }

  if (cursor !== fixtures.length) {
    throw new Error(`Expected-row builder consumed ${cursor} of ${fixtures.length} fixtures`);
  }
  return { rows, validByKey, validByLine };
}

function countByCategory(rows) {
  const counts = Object.fromEntries(CATEGORIES.map((category) => [category, 0]));
  for (const row of rows) counts[row.classification] += 1;
  return counts;
}

function countCategories(rows, predicate = () => true) {
  const counts = {};
  for (const category of CATEGORIES) {
    const n = rows.filter((row) => predicate(row) && row.classification === category).length;
    if (n > 0) counts[category] = n;
  }
  return counts;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function splitLogicalLines(text) {
  const withoutFinalNewline = text.endsWith('\n') ? text.slice(0, -1) : text;
  return withoutFinalNewline.split(/\r?\n/).map((line) => line.replace(/\r$/, ''));
}

function renderArtifacts(rows, fixtures) {
  const lf = `${fixtures.join('\n')}\n`;
  const crlf = lf.replace(/\n/g, '\r\n');
  const jsonl = `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
  return { lf, crlf, jsonl };
}

function validateFixtures({ fixtures, rows, validByKey, validByLine, lf, crlf }) {
  const checks = [];
  const countConflicts = [];

  function addCheck(name, passed, detail) {
    checks.push({ name, passed: Boolean(passed), detail });
  }

  addCheck(
    'total-lines',
    fixtures.length === 1000 && rows.length === 1000,
    `fixtures=${fixtures.length}, expectedRecords=${rows.length}`,
  );

  addCheck(
    'line-sequence',
    rows.every((row, index) => row.line === index + 1),
    '每行记录 line 为 1..1000 连续递增',
  );

  addCheck(
    'input-preserved',
    rows.every((row, index) => row.input === fixtures[index]) &&
      rows.every((row) => !/[\r\n]/.test(row.input)),
    'expected.jsonl 的 input 与 LF 输入逐行完全一致，且原始单行不含 CR/LF',
  );

  const counts = countByCategory(rows);
  addCheck(
    'category-counts-sum',
    CATEGORIES.reduce((sum, category) => sum + counts[category], 0) === 1000,
    JSON.stringify(counts),
  );

  for (const category of CATEGORIES) {
    if (counts[category] !== DOC_TOTAL_COUNTS[category]) {
      countConflicts.push({
        type: 'total-count-conflict',
        location: 'docs/p-spider-2.0/import-fixtures.md 第4.2节「期望分类计数」',
        category,
        documented: DOC_TOTAL_COUNTS[category],
        generated: counts[category],
        diff: counts[category] - DOC_TOTAL_COUNTS[category],
        impact: `该类别计数与文档不一致（差 ${counts[category] - DOC_TOTAL_COUNTS[category]} 行），验收断言需按确认后的规则重算。`,
      });
    }
  }

  const rangeCounts = [];
  for (const range of DOC_RANGES) {
    const rangeRows = rows.filter((row) => row.line >= range.start && row.line <= range.end);
    const actual = countCategories(rangeRows);
    const expected = Object.fromEntries(CATEGORIES.filter((c) => range.counts[c]).map((c) => [c, range.counts[c]]));
    if (rangeRows.length !== range.end - range.start + 1) {
      countConflicts.push({
        type: 'range-length-conflict',
        fixtureLines: `${range.start}-${range.end}`,
        location: `docs/p-spider-2.0/import-fixtures.md 第4.2节`,
        documented: range.end - range.start + 1,
        generated: rangeRows.length,
        diff: rangeRows.length - (range.end - range.start + 1),
        impact: '行区间长度与文档不一致。',
      });
    }
    const categoriesInConflict = uniqueSorted([...Object.keys(actual), ...Object.keys(expected)]).filter(
      (category) => (actual[category] ?? 0) !== (expected[category] ?? 0),
    );
    if (categoriesInConflict.length > 0) {
      const diff = {};
      for (const category of categoriesInConflict) {
        diff[category] = (actual[category] ?? 0) - (expected[category] ?? 0);
      }
      countConflicts.push({
        type: 'range-count-conflict',
        fixtureLines: `${range.start}-${range.end}`,
        location: `docs/p-spider-2.0/import-fixtures.md 第4.2节行区间 ${range.start}–${range.end}`,
        documented: expected,
        generated: actual,
        diff,
        impact: `第 ${range.start}–${range.end} 行期望分类计数与文档不一致：${JSON.stringify(diff)}。`,
      });
    }
    rangeCounts.push({
      lines: `${range.start}-${range.end}`,
      total: rangeRows.length,
      generatedCounts: actual,
      documentedCounts: expected,
      description: range.description,
    });
  }

  addCheck(
    'doc-total-counts-match',
    CATEGORIES.every((category) => counts[category] === DOC_TOTAL_COUNTS[category]),
    JSON.stringify(DOC_TOTAL_COUNTS),
  );
  addCheck('doc-range-counts-match', countConflicts.length === 0, `${rangeCounts.length} ranges checked`);

  const validRows = rows.filter((row) => row.classification === '有效');
  const validKeys = validRows.map((row) => row.normalizedKey);
  addCheck(
    'valid-keys-unique-and-new',
    new Set(validKeys).size === validRows.length &&
      validRows.every((row) => !BASELINE_BY_KEY.has(row.normalizedKey)) &&
      validRows.length === DOC_TOTAL_COUNTS.有效,
    `validRows=${validRows.length}, uniqueKeys=${new Set(validKeys).size}`,
  );

  const duplicateRows = rows.filter((row) => row.classification === '重复');
  const duplicateProblems = [];
  for (const row of duplicateRows) {
    if (!row.duplicateOf) {
      duplicateProblems.push(`line ${row.line}: missing duplicateOf`);
      continue;
    }
    const ref = validByLine.get(row.duplicateOf.line);
    if (!ref) duplicateProblems.push(`line ${row.line}: ref ${row.duplicateOf.line} is not an earlier valid item`);
    else if (ref.line >= row.line) duplicateProblems.push(`line ${row.line}: ref ${ref.line} is not earlier`);
    else if (ref.normalizedKey !== row.normalizedKey) duplicateProblems.push(`line ${row.line}: key mismatch with ref ${ref.line}`);
    else if (row.duplicateOf.normalizedKey !== row.normalizedKey) duplicateProblems.push(`line ${row.line}: duplicateOf.normalizedKey mismatch`);
    else if (BASELINE_BY_KEY.has(row.normalizedKey)) duplicateProblems.push(`line ${row.line}: duplicate key is baseline`);
  }
  addCheck(
    'duplicate-sample-references',
    duplicateRows.length === DOC_TOTAL_COUNTS.重复 && duplicateProblems.length === 0,
    duplicateProblems.length ? duplicateProblems.join('; ') : `${duplicateRows.length} duplicate rows all reference earlier valid items with identical keys`,
  );

  const subscribedRows = rows.filter((row) => row.classification === '已订阅');
  const subscribedProblems = [];
  for (const row of subscribedRows) {
    const baseline = BASELINE_BY_KEY.get(row.normalizedKey);
    if (!baseline) subscribedProblems.push(`line ${row.line}: key not baseline`);
    if (!row.existingSubscription) subscribedProblems.push(`line ${row.line}: missing existingSubscription`);
    else if (
      !baseline ||
      row.existingSubscription.source !== baseline.source ||
      row.existingSubscription.username !== baseline.username
    ) {
      subscribedProblems.push(`line ${row.line}: baseline reference mismatch`);
    }
  }
  addCheck(
    'subscribed-baseline-references',
    subscribedRows.length === DOC_TOTAL_COUNTS.已订阅 && subscribedProblems.length === 0,
    subscribedProblems.length ? subscribedProblems.join('; ') : `${subscribedRows.length} subscribed rows all hit one of 4 fixed baseline subscriptions`,
  );

  const pendingRows = rows.filter((row) => row.classification === '待查询');
  const pendingProblems = [];
  for (const row of pendingRows) {
    if (!row.pendingQuery) pendingProblems.push(`line ${row.line}: pendingQuery flag false`);
    if (row.normalizedKey !== null) pendingProblems.push(`line ${row.line}: normalizedKey must be null`);
    if (row.authorId !== null) pendingProblems.push(`line ${row.line}: authorId must be null (no guessed author)`);
    if (row.authorService !== null) pendingProblems.push(`line ${row.line}: authorService must be null`);
  }
  addCheck(
    'pending-query-author-unknown',
    pendingRows.length === DOC_TOTAL_COUNTS.待查询 && pendingProblems.length === 0,
    pendingProblems.length ? pendingProblems.join('; ') : `${pendingRows.length} pending-query rows have null authorId/normalizedKey`,
  );

  const nonStringIds = rows.filter(
    (row) =>
      (row.authorId !== null && typeof row.authorId !== 'string') ||
      (row.normalizedKey !== null && typeof row.normalizedKey !== 'string') ||
      (row.authorService !== null && typeof row.authorService !== 'string'),
  );
  addCheck(
    'author-ids-are-strings',
    nonStringIds.length === 0,
    nonStringIds.length ? `non-string fields at lines ${nonStringIds.map((r) => r.line).join(',')}` : 'authorId/normalizedKey/authorService 均为字符串或 null，未使用 Number 转换',
  );

  const blankRows = rows.filter((row) => row.classification === '空行');
  addCheck(
    'blank-lines',
    blankRows.length === 10 &&
      blankRows.every((row) => row.normalizedKey === null && row.authorId === null && row.input.trim() === ''),
    `${blankRows.length} blank rows have null key/author; inputs=${JSON.stringify(blankRows.map((r) => r.input))}`,
  );

  const expectedCrossPlatformKeys = [
    'twitter:880001',
    'pawchive:fanbox/880001',
    'pawchive:patreon/880001',
    'pixiv:880001',
  ];
  addCheck(
    'cross-platform-same-number-kept-separate',
    expectedCrossPlatformKeys.every((key) => validByKey.has(key)) &&
      new Set(expectedCrossPlatformKeys).size === 4,
    expectedCrossPlatformKeys.map((key) => `${key}@line${validByKey.get(key)?.line ?? '?'}`).join(', '),
  );

  addCheck(
    'no-baseline-in-valid',
    validRows.every((row) => !BASELINE_BY_KEY.has(row.normalizedKey)),
    `baseline keys (${BASELINE_SUBSCRIPTIONS.length}) excluded from valid keys`,
  );

  // CRLF conversion must not change the logical 1000 lines or leave \r in IDs.
  const lfLines = splitLogicalLines(lf);
  const crlfLogical = splitLogicalLines(crlf);
  const crlfNoLoneLf = !/(?<!\r)\n/.test(crlf);
  const crlfNoLoneCr = !/\r(?!\n)/.test(crlf);
  const crlfRoundTrip = crlf === lf.replace(/\n/g, '\r\n');
  addCheck(
    'crlf-equivalence',
    lfLines.length === 1000 &&
      crlfLogical.length === 1000 &&
      crlfRoundTrip &&
      crlfNoLoneLf &&
      crlfNoLoneCr &&
      lfLines.every((line, index) => line === crlfLogical[index] && line === fixtures[index]) &&
      crlfLogical.every((line) => !line.includes('\r')),
    `lfLines=${lfLines.length}, crlfLogicalLines=${crlfLogical.length}, sameLogicalLines=${lfLines.every((line, index) => line === crlfLogical[index])}`,
  );

  // Conditional counts documented in section 4.2.
  const n02Rows = rows.filter((row) => row.pendingRules.includes('N-02'));
  const n02Alt = { ...counts };
  n02Alt.有效 -= n02Rows.length;
  n02Alt.无效 += n02Rows.length;
  addCheck(
    'conditional-pure-numeric-x-counts',
    n02Rows.length === 3 && n02Alt.有效 === 732 && n02Alt.无效 === 53,
    `if pure-numeric X rejected: 有效=${n02Alt.有效}, 无效=${n02Alt.无效} (doc: 732/53)`,
  );

  const z04Rows = rows.filter((row) => row.pendingRules.includes('Z-04'));
  const z04Alt = { ...counts };
  z04Alt.空行 -= z04Rows.length;
  z04Alt.无效 += z04Rows.length;
  addCheck(
    'conditional-u3000-blank-counts',
    z04Rows.length === 2 && z04Alt.空行 === 8 && z04Alt.无效 === 52,
    `if U+3000 not blank: 空行=${z04Alt.空行}, 无效=${z04Alt.无效} (doc: 8/52)`,
  );

  // Determinism: rendering the same rows/fixtures twice yields identical bytes.
  const first = renderArtifacts(rows, fixtures);
  const second = renderArtifacts(rows, fixtures);
  addCheck(
    'deterministic-render',
    first.lf === second.lf && first.crlf === second.crlf && first.jsonl === second.jsonl,
    `lf sha256=${sha256(first.lf)}, crlf sha256=${sha256(first.crlf)}, jsonl sha256=${sha256(first.jsonl)}`,
  );

  return { checks, countConflicts, rangeCounts, counts };
}

function pendingSummary(rows, rule) {
  const affected = rows.filter((row) => row.pendingRules.includes(rule));
  return {
    rule,
    topic: PENDING_RULES[rule].topic,
    docRefs: PENDING_RULES[rule].docRefs,
    affectedLines: affected.length,
    lineNumbers: affected.map((row) => row.line),
    currentExpectedCounts: countCategories(affected),
    impact: PENDING_RULES[rule].impact,
  };
}

function buildManifest({ rows, counts, rangeCounts, checks, countConflicts, artifacts }) {
  const ruleIds = Object.keys(PENDING_RULES);
  const pendingConfirmations = ruleIds
    .map((rule) => pendingSummary(rows, rule))
    .filter((item) => item.affectedLines > 0);

  const n07 = pendingSummary(rows, 'N-07');
  const n02 = pendingSummary(rows, 'N-02');
  const ruleConflicts = [];

  if (n07.affectedLines > 0) {
    ruleConflicts.push({
      id: 'unselected-at-identifier-vs-step-5',
      type: 'rule-boundary-needs-confirmation',
      locations: [
        {
          docLine: 166,
          section: '第2节 建议判定顺序 5',
          text: '未选平台且是纯数字或裸用户名 → 歧义。',
        },
        {
          docLine: 274,
          section: '第3.4节 N-07',
          text: '@ 语法仅 X 使用；是否允许纯数字 X 用户名待确认（期望分类：有效，[待确认]）。',
        },
        {
          docLine: 667,
          section: '第4.2节 期望分类计数',
          text: '有效 735 的统计包含未选平台 @ 开头的 X 行（如 1–400 中的 @ 行与 976–980）。',
        },
      ],
      fixtureLines: n07.lineNumbers,
      lineCount: n07.affectedLines,
      currentExpectedCounts: n07.currentExpectedCounts,
      finding:
        '第2节步骤 5 将“裸用户名”归为未选平台歧义；但 N-07 及第4.2节期望把带 @ 的用户名直接归为 X（有效/已订阅/其重复）。当前脚本按 N-07/第4.2节产出期望，不自行裁定哪种口径优先。',
      impact:
        '若把 @ 用户名也按步骤 5 视为未选平台歧义，则上述行将改判；其中有效/已订阅/重复的连带变化取决于最终规则，不能在不决定产品规则的情况下给出唯一替代计数。',
    });
  }

  if (n02.affectedLines > 0) {
    ruleConflicts.push({
      id: 'pure-numeric-x-username',
      type: 'rule-boundary-needs-confirmation',
      locations: [
        { docLine: 269, section: '第3.4节 N-02', text: '900001 / X / 有效（[待确认]）twitter:900001；是否允许纯数字 X 用户名需确认。' },
        { docLine: 274, section: '第3.4节 N-07', text: '@900001 / 未选平台 / 有效（[待确认]）twitter:900001。' },
        { docLine: 683, section: '第4.2节 补充约束', text: '若 Codex 不把纯数字 X 用户名视为有效，3 条 @880001/@880002/@880003 会从有效变为无效，有效数变为 732、无效数变为 53。' },
      ],
      fixtureLines: n02.lineNumbers,
      lineCount: n02.affectedLines,
      currentExpectedCounts: n02.currentExpectedCounts,
      finding: '当前按 N-02/N-07 暂标为有效；文档已给出禁用时的条件计数，但仍需确认纯数字 X 用户名规则。',
      impact: '若禁用：有效 735→732，无效 50→53（3 行由有效变无效）；其余类别不变。',
    });
  }

  const referenceIssues = [
    {
      id: 'doc-line-354-range-reference',
      type: 'reference-typo',
      docLine: 354,
      quote: '若改为其他值，只需同步调整 Z-22～Z-32 与第 4 节 886–895、941–945 区间。',
      finding:
        '文档把 941–945 列为超长数字上限调整区间，但第4节 941–945 实际是 X /i/status 待查询行（831–850/851–865/931–950 中的后 10 行对应 941–950）；第4节超长数字实际只有 886–895（9 条 21 位 + 1 条 1000 位）。',
      fixtureLines: [886, 887, 888, 889, 890, 891, 892, 893, 894, 895, 941, 942, 943, 944, 945],
      impact:
        '调整 Pawchive/pixiv ID 上限时只需复核 886–895（10 行）；941–945 分类不受 ID 上限影响，仍为待查询。该引用笔误不改变当前计数。',
    },
    {
      id: 'doc-line-646-existing-variants-wording',
      type: 'description-imprecision',
      docLine: 646,
      quote: '| 761–800 | 40 | 4 个已有订阅各 10 种写法 | 已订阅 |',
      finding: '生成器 761–800 实际是每个已有订阅 5 种写法各重复 2 次，共 10 行/订阅（4×10=40 行），并非 10 种不同写法。',
      fixtureLines: rows.filter((row) => row.line >= 761 && row.line <= 800).map((row) => row.line),
      impact: '仍为 40 行已订阅；仅文档措辞不精确，计数无变化。',
    },
  ];

  return {
    name: 'p-spider-2.0-subscription-import-1000',
    doc: 'docs/p-spider-2.0/import-fixtures.md',
    generatedBy: 'scripts/generate-subscription-import-fixtures.mjs',
    platformContext: PLATFORM,
    totalLines: rows.length,
    baselineSubscriptions: BASELINE_SUBSCRIPTIONS.map(({ source, username }) => ({ source, username })),
    classificationCounts: counts,
    documentedClassificationCounts: DOC_TOTAL_COUNTS,
    rangeCounts,
    authorIdStorage: 'authorId、authorService、normalizedKey 均为字符串或 null；未对 ID 使用 Number 转换；待查询行的 authorId/normalizedKey 固定为 null',
    outputs: {
      lf: {
        file: 'subscription-import-1000.lf.txt',
        encoding: 'utf-8',
        lineEnding: 'LF',
        logicalLines: 1000,
        sha256: sha256(artifacts.lf),
      },
      crlf: {
        file: 'subscription-import-1000.crlf.txt',
        encoding: 'utf-8',
        lineEnding: 'CRLF',
        logicalLines: 1000,
        sha256: sha256(artifacts.crlf),
      },
      expected: {
        file: 'subscription-import-1000.expected.jsonl',
        encoding: 'utf-8',
        lineEnding: 'LF',
        records: rows.length,
        sha256: sha256(artifacts.jsonl),
        schema:
          '每行一个 JSON 对象：line(1-based)、input(原始输入字符串)、platformContext(当前平台=未选平台)、site、classification、normalizedKey、authorId、authorService、duplicateOf、existingSubscription、pendingQuery、pendingRules、docRange',
      },
      manifest: {
        file: 'subscription-import-1000.manifest.json',
        encoding: 'utf-8',
        lineEnding: 'LF',
      },
    },
    validation: {
      passed: checks.every((check) => check.passed),
      checks,
    },
    documentationAudit: {
      status: countConflicts.length === 0 ? 'no-count-conflicts' : 'count-conflicts-found',
      countConflicts,
      ruleConflicts,
      referenceIssues,
      pendingConfirmations,
    },
  };
}

function printSummary(manifest, outDir) {
  const lines = [];
  lines.push('P-Spider 2.0 subscription import fixtures generated');
  lines.push(`outDir: ${outDir}`);
  lines.push('files:');
  for (const output of Object.values(manifest.outputs)) {
    lines.push(`  - ${output.file}${output.sha256 ? ` (sha256 ${output.sha256})` : ''}`);
  }
  lines.push(`totalLines: ${manifest.totalLines}`);
  lines.push('classificationCounts:');
  for (const category of CATEGORIES) {
    lines.push(`  ${category}: ${manifest.classificationCounts[category]}`);
  }
  lines.push(`validation: ${manifest.validation.passed ? 'PASS' : 'FAIL'} (${manifest.validation.checks.length} checks)`);
  for (const check of manifest.validation.checks) {
    lines.push(`  [${check.passed ? 'PASS' : 'FAIL'}] ${check.name}`);
  }
  lines.push(
    `documentationAudit: ${manifest.documentationAudit.status}; ` +
      `countConflicts=${manifest.documentationAudit.countConflicts.length}; ` +
      `ruleConflicts=${manifest.documentationAudit.ruleConflicts.length}; ` +
      `referenceIssues=${manifest.documentationAudit.referenceIssues.length}; ` +
      `pendingConfirmations=${manifest.documentationAudit.pendingConfirmations.length}`,
  );
  for (const conflict of manifest.documentationAudit.countConflicts) {
    lines.push(`  COUNT CONFLICT: ${JSON.stringify(conflict)}`);
  }
  for (const conflict of manifest.documentationAudit.ruleConflicts) {
    lines.push(`  RULE CONFLICT: ${conflict.id} (${conflict.lineCount} lines, ${JSON.stringify(conflict.currentExpectedCounts)})`);
  }
  for (const issue of manifest.documentationAudit.referenceIssues) {
    lines.push(`  DOC NOTE: line ${issue.docLine} ${issue.id}`);
  }
  for (const item of manifest.documentationAudit.pendingConfirmations) {
    lines.push(`  PENDING ${item.rule}: ${item.affectedLines} lines (${JSON.stringify(item.currentExpectedCounts)}) - ${item.topic}`);
  }
  lines.push('expected.jsonl fields: line,input,platformContext,site,classification,normalizedKey,authorId,authorService,duplicateOf,existingSubscription,pendingQuery,pendingRules,docRange');
  process.stdout.write(`${lines.join('\n')}\n`);
}

function parseArgs(argv) {
  let outDir = path.resolve(process.cwd(), 'subscription-import-fixtures');
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--out-dir') {
      const next = argv[i + 1];
      if (!next) throw new Error('--out-dir requires a directory value');
      outDir = path.resolve(next);
      i += 1;
    } else if (arg.startsWith('--out-dir=')) {
      const value = arg.slice('--out-dir='.length);
      if (!value) throw new Error('--out-dir= requires a directory value');
      outDir = path.resolve(value);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { help: false, outDir };
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    process.stdout.write(
      'Usage: node scripts/generate-subscription-import-fixtures.mjs [--out-dir <dir>]\n' +
        'Writes 1000-line LF/CRLF inputs, expected.jsonl and manifest.json using synthetic data only.\n',
    );
    return;
  }

  const fixtures = buildFixture1000();
  if (fixtures.length !== 1000) throw new Error(`buildFixture1000 returned ${fixtures.length} lines`);
  const { rows, validByKey, validByLine } = buildExpectedRows(fixtures);
  const artifacts = renderArtifacts(rows, fixtures);
  const validation = validateFixtures({
    fixtures,
    rows,
    validByKey,
    validByLine,
    lf: artifacts.lf,
    crlf: artifacts.crlf,
  });
  const manifest = buildManifest({
    rows,
    counts: validation.counts,
    rangeCounts: validation.rangeCounts,
    checks: validation.checks,
    countConflicts: validation.countConflicts,
    artifacts,
  });

  if (!manifest.validation.passed) {
    printSummary(manifest, args.outDir);
    process.stderr.write('Validation failed; fixture files were not written.\n');
    process.exitCode = 1;
    return;
  }

  // Render twice and require identical manifest bytes (no timestamps/randomness).
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const secondManifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  if (manifestText !== secondManifestText) throw new Error('Manifest rendering is not deterministic');

  fs.mkdirSync(args.outDir, { recursive: true });
  fs.writeFileSync(path.join(args.outDir, manifest.outputs.lf.file), artifacts.lf, 'utf8');
  fs.writeFileSync(path.join(args.outDir, manifest.outputs.crlf.file), artifacts.crlf, 'utf8');
  fs.writeFileSync(path.join(args.outDir, manifest.outputs.expected.file), artifacts.jsonl, 'utf8');
  fs.writeFileSync(path.join(args.outDir, manifest.outputs.manifest.file), manifestText, 'utf8');

  printSummary(manifest, args.outDir);
}

main();
