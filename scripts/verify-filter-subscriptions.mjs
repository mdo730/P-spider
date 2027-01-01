/* eslint-env node */
/* eslint-disable no-console */
import assert from 'node:assert/strict';
import {
  effectiveSubscriptionStatus,
  filterSubscriptions,
  matchesSubscriptionKeyword,
  receiveModeOfSubscription,
  sourceOfSubscription,
} from '../src/utils/filter-subscriptions.ts';

/**
 * 合成订阅样例（全部为虚构数据，不读取真实订阅或凭据）。
 * 覆盖：同名跨站、缺失 source 的旧记录、停用暂停、超长数字 ID、
 * Pawchive service/ID、观察模式、同名重复记录。
 */
function makeSub(overrides = {}) {
  return {
    id: 'sub-default',
    source: 'twitter',
    username: 'default_user',
    displayName: '默认作者',
    intervalMin: 720,
    enabled: true,
    mediaTypes: ['photo'],
    downloadedCount: 0,
    dailyStats: {},
    status: 'idle',
    ...overrides,
  };
}

const legacyX = makeSub({
  id: 'x-legacy',
  username: 'Legacy_Mikan',
  displayName: '旧版作者',
  observe: undefined,
});
delete legacyX.source;

const subs = [
  makeSub({
    id: 'x-mikan',
    source: 'twitter',
    username: 'Mikan_Sora',
    displayName: '蜜柑',
    observe: true,
    status: 'idle',
    enabled: true,
    lastCheckedAt: undefined,
  }),
  makeSub({
    id: 'px-mikan',
    source: 'pixiv',
    username: '7654321',
    displayName: '蜜柑',
    observe: false,
    status: 'error',
    enabled: true,
    lastCheckedAt: 1700000000000,
  }),
  makeSub({
    id: 'pw-mikan',
    source: 'pawchive',
    username: 'patreon/3295915',
    displayName: '蜜柑',
    observe: true,
    retweetMode: 'only',
    status: 'idle',
    enabled: true,
  }),
  legacyX,
  makeSub({
    id: 'x-paused-idle',
    source: 'twitter',
    username: 'paused_idle',
    displayName: '暂停作者',
    observe: false,
    enabled: false,
    status: 'idle',
  }),
  makeSub({
    id: 'x-enabled-paused',
    source: 'twitter',
    username: 'enabled_paused',
    displayName: '启用但状态暂停',
    observe: false,
    enabled: true,
    status: 'paused',
  }),
  makeSub({
    id: 'x-error',
    source: 'twitter',
    username: 'Error_User',
    displayName: '异常作者',
    observe: false,
    enabled: true,
    status: 'error',
    lastCheckedAt: 1700000000000,
  }),
  makeSub({
    id: 'px-huge',
    source: 'pixiv',
    username: '900719925474099312345678901234567890',
    displayName: '超长数字',
    observe: true,
    status: 'idle',
    enabled: true,
  }),
  makeSub({
    id: 'pw-fanbox',
    source: 'pawchive',
    username: 'fanbox/99887766554433221100',
    displayName: '服务前缀',
    observe: false,
    status: 'running',
    enabled: true,
  }),
  makeSub({
    id: 'x-mikan-dup',
    source: 'twitter',
    username: 'mikan_sora',
    displayName: '蜜柑',
    observe: false,
    status: 'running',
    enabled: true,
  }),
  makeSub({
    id: 'legacy-kemono',
    source: 'kemono',
    username: 'patreon/555',
    displayName: '旧 Kemono',
    observe: false,
    status: 'idle',
    enabled: true,
  }),
];

const ids = (list) => list.map((item) => item.id);
const snapshot = JSON.stringify(subs);
const originalRefs = [...subs];

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`FAIL ${name}: ${err instanceof Error ? err.message : err}`);
  }
}

test('空条件返回全部，保留输入顺序与记录引用', () => {
  for (const filter of [undefined, null, {}, { keyword: '   ' }]) {
    const result = filterSubscriptions(subs, filter);
    assert.notEqual(result, subs);
    assert.deepEqual(ids(result), ids(subs));
    result.forEach((item, index) => assert.equal(item, originalRefs[index]));
  }
});

test('缺失 source 视为 twitter，旧 kemono 视为 pawchive', () => {
  assert.equal(sourceOfSubscription(legacyX), 'twitter');
  assert.equal(sourceOfSubscription({ source: 'kemono' }), 'pawchive');
  assert.deepEqual(ids(filterSubscriptions(subs, { source: 'twitter' })), [
    'x-mikan',
    'x-legacy',
    'x-paused-idle',
    'x-enabled-paused',
    'x-error',
    'x-mikan-dup',
  ]);
  assert.ok(
    ids(filterSubscriptions(subs, { source: 'pawchive' })).includes(
      'legacy-kemono',
    ),
  );
});

test('同名跨站：平台筛选分别命中，关键词保留全部同名记录', () => {
  assert.deepEqual(ids(filterSubscriptions(subs, { source: 'pixiv' })), [
    'px-mikan',
    'px-huge',
  ]);
  assert.deepEqual(ids(filterSubscriptions(subs, { source: 'pawchive' })), [
    'pw-mikan',
    'pw-fanbox',
    'legacy-kemono',
  ]);
  assert.deepEqual(ids(filterSubscriptions(subs, { keyword: '蜜柑' })), [
    'x-mikan',
    'px-mikan',
    'pw-mikan',
    'x-mikan-dup',
  ]);
});

test('X @用户名前缀与空白、大小写归一', () => {
  assert.deepEqual(
    ids(filterSubscriptions(subs, { keyword: '  @MIKAN_SORA  ' })),
    ['x-mikan', 'x-mikan-dup'],
  );
  assert.deepEqual(
    ids(filterSubscriptions(subs, { keyword: '@legacy_mikan' })),
    ['x-legacy'],
  );
  assert.equal(
    matchesSubscriptionKeyword({ username: '@AtUser' }, 'atuser'),
    true,
  );
});

test('pixiv 超长数字 ID 全程按字符串精确匹配', () => {
  const huge = '900719925474099312345678901234567890';
  assert.deepEqual(ids(filterSubscriptions(subs, { keyword: ` ${huge} ` })), [
    'px-huge',
  ]);
  assert.deepEqual(
    ids(filterSubscriptions(subs, { keyword: huge.slice(0, -1) + '1' })),
    [],
  );
  assert.equal(subs[7].username, huge);
  assert.equal(typeof subs[7].username, 'string');
});

test('Pawchive service/ID 与数字部分均可搜索', () => {
  assert.deepEqual(
    ids(filterSubscriptions(subs, { keyword: 'PATREON/3295915' })),
    ['pw-mikan'],
  );
  assert.deepEqual(ids(filterSubscriptions(subs, { keyword: '3295915' })), [
    'pw-mikan',
  ]);
  assert.deepEqual(
    ids(filterSubscriptions(subs, { keyword: 'FANBOX/99887766554433221100' })),
    ['pw-fanbox'],
  );
  assert.deepEqual(
    ids(filterSubscriptions(subs, { keyword: '99887766554433221100' })),
    ['pw-fanbox'],
  );
});

test('内部订阅记录 ID 不作为平台作者标识搜索', () => {
  assert.deepEqual(
    ids(filterSubscriptions(subs, { keyword: 'x-mikan-trap' })),
    [],
  );
  const trap = makeSub({
    id: 'hidden-internal-record-id',
    username: 'real_author',
    displayName: '真实作者',
  });
  assert.deepEqual(
    filterSubscriptions([trap], { keyword: 'hidden-internal' }),
    [],
  );
});

test('组合条件取交集', () => {
  assert.deepEqual(
    ids(
      filterSubscriptions(subs, {
        source: 'pixiv',
        receiveMode: 'updates-only',
        status: 'idle',
        keyword: '9007199254740993',
      }),
    ),
    ['px-huge'],
  );
  assert.deepEqual(
    ids(
      filterSubscriptions(subs, {
        source: 'pawchive',
        receiveMode: 'updates-only',
        status: 'idle',
        keyword: '3295915',
      }),
    ),
    ['pw-mikan'],
  );
  assert.deepEqual(
    ids(
      filterSubscriptions(subs, {
        source: 'pixiv',
        receiveMode: 'auto-download',
        status: 'error',
        keyword: '7654321',
      }),
    ),
    ['px-mikan'],
  );
});

test('空结果返回空数组', () => {
  assert.deepEqual(
    filterSubscriptions(subs, { source: 'twitter', keyword: '7654321' }),
    [],
  );
  assert.deepEqual(
    filterSubscriptions(subs, {
      source: 'pixiv',
      receiveMode: 'updates-only',
      status: 'error',
    }),
    [],
  );
});

test('enabled=false 优先归为 paused，不被原 status 命中', () => {
  const paused = filterSubscriptions(subs, { status: 'paused' });
  assert.deepEqual(ids(paused), ['x-paused-idle', 'x-enabled-paused']);
  assert.equal(
    effectiveSubscriptionStatus({
      enabled: false,
      status: 'running',
    }),
    'paused',
  );
  const twitterIdle = filterSubscriptions(subs, {
    source: 'twitter',
    status: 'idle',
  });
  assert.deepEqual(ids(twitterIdle), ['x-mikan', 'x-legacy']);
  assert.ok(!ids(twitterIdle).includes('x-paused-idle'));
});

test('idle 只匹配记录已有值，不把 lastCheckedAt 当成功时间', () => {
  const errors = filterSubscriptions(subs, { status: 'error' });
  assert.deepEqual(ids(errors), ['px-mikan', 'x-error']);
  const idle = filterSubscriptions(subs, { status: 'idle' });
  assert.deepEqual(ids(idle), [
    'x-mikan',
    'pw-mikan',
    'x-legacy',
    'px-huge',
    'legacy-kemono',
  ]);
});

test('observe 决定接收方式；不计算全局暂停与仅转贴', () => {
  assert.equal(receiveModeOfSubscription({ observe: true }), 'updates-only');
  assert.equal(receiveModeOfSubscription({ observe: false }), 'auto-download');
  assert.equal(receiveModeOfSubscription({}), 'auto-download');
  assert.deepEqual(
    ids(filterSubscriptions(subs, { receiveMode: 'updates-only' })),
    ['x-mikan', 'pw-mikan', 'px-huge'],
  );
  const auto = filterSubscriptions(subs, { receiveMode: 'auto-download' });
  assert.deepEqual(ids(auto), [
    'px-mikan',
    'x-legacy',
    'x-paused-idle',
    'x-enabled-paused',
    'x-error',
    'pw-fanbox',
    'x-mikan-dup',
    'legacy-kemono',
  ]);
});

test('输入数据未被修改', () => {
  assert.equal(JSON.stringify(subs), snapshot);
  assert.deepEqual(ids(subs), ids(originalRefs));
});

printSummary();

function printSummary() {
  console.log(`\n${passed}/${passed + failures.length} checks passed`);
  if (failures.length > 0) {
    process.exitCode = 1;
  }
}
