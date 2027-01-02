const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// 全部输入均为合成案例，用于验证判定规则；不是已核实的 HPOI 站点样本。
const ref = (type, id, name, field) => ({
  type,
  id,
  name,
  field,
  url: id > 0 ? `https://www.hpoi.net/${type}/${id}` : '',
});
const item = (event, detail, time = '刚刚') => ({ event, detail, time });
const detail = ({ refs = [], process = [], specs = {}, releaseDate } = {}) => ({
  refs,
  process,
  specs,
  releaseDate,
});

async function main() {
  const { getHpoiProductFacts } = await import(
    pathToFileURL(path.join(__dirname, '..', 'src', 'services', 'hpoi-product-facts.ts')).href
  );

  const cases = [
    [
      '空数据返回 unknown 与空厂商',
      () =>
        assert.deepEqual(getHpoiProductFacts(detail()), {
          makers: [],
          preorder: { status: 'unknown' },
          release: { status: 'unknown' },
        }),
    ],
    [
      '厂商只取制作字段，按正整数 ID 去重并保留顺序与同名不同 ID',
      () => {
        const facts = getHpoiProductFacts(
          detail({
            refs: [
              ref('company', 11, 'Alpha', '制作'),
              ref('company', 12, 'Distributor', '发行'),
              ref('works', 13, 'Work', '制作'),
              ref('company', 11, 'Alpha duplicate', '制作'),
              ref('company', 14, 'Alpha', '制作'),
              ref('company', 0, 'Zero', '制作'),
              ref('company', -5, 'Negative', '制作'),
              ref('company', 1.5, 'Fraction', '制作'),
              ref('company', 15, 'Beta', '制作厂商'),
              ref('person', 16, 'Person', '制作'),
              ref('company', 17, 'Agent', '代理'),
            ],
          }),
        );
        assert.deepEqual(facts.makers, [
          { id: 11, name: 'Alpha' },
          { id: 14, name: 'Alpha' },
          { id: 15, name: 'Beta' },
        ]);
        assert.deepEqual(facts.preorder, { status: 'unknown' });
        assert.deepEqual(facts.release, { status: 'unknown' });
      },
    ],
    [
      '只公布开订日期为 scheduled，不把发布时间当作开订日期',
      () => {
        const facts = getHpoiProductFacts(
          detail({
            process: [item('预订时间', '预订时间已公布：2026年10月15日', '5小时前')],
            releaseDate: '2026年12月',
          }),
        );
        assert.deepEqual(facts.preorder, {
          status: 'scheduled',
          date: '2026-10-15',
          evidence: '预订时间已公布：2026年10月15日',
        });
        assert.deepEqual(facts.release, {
          status: 'planned',
          date: '2026-12',
          evidence: '2026年12月',
        });
      },
    ],
    [
      '明确已开订为 open，仅有相对更新时间时不产出日期',
      () => {
        const facts = getHpoiProductFacts(
          detail({
            process: [item('预订时间', '已开订', '5小时前')],
            releaseDate: '2026-09',
          }),
        );
        assert.deepEqual(facts.preorder, { status: 'open', evidence: '已开订' });
        assert.deepEqual(facts.release, { status: 'planned', date: '2026-09', evidence: '2026-09' });
      },
    ],
    [
      '新预订截止覆盖更早的已开订',
      () => {
        const facts = getHpoiProductFacts(
          detail({
            process: [
              item('预订截止', '预订已于2026年9月30日截止', '2小时前'),
              item('预订时间', '已开订', '1年前'),
            ],
          }),
        );
        assert.deepEqual(facts.preorder, {
          status: 'closed',
          date: '2026-09-30',
          evidence: '预订已于2026年9月30日截止',
        });
        assert.deepEqual(facts.release, { status: 'unknown' });
      },
    ],
    [
      '已过的计划日期仍只证明 planned/scheduled，保留原精度',
      () => {
        const facts = getHpoiProductFacts(
          detail({
            releaseDate: '2020-01',
            specs: { 出货日: '2020年1月', 预订日: '2019年12月' },
            process: [],
          }),
        );
        assert.deepEqual(facts.preorder, {
          status: 'scheduled',
          date: '2019-12',
          evidence: '2019年12月',
        });
        assert.deepEqual(facts.release, {
          status: 'planned',
          date: '2020-01',
          evidence: '2020年1月',
        });
      },
    ],
    [
      '出荷延期覆盖旧计划并使用新的计划日期',
      () => {
        const facts = getHpoiProductFacts(
          detail({
            releaseDate: '2026-09',
            specs: { 出货日: '2026年9月' },
            process: [item('出荷延期', '出荷延期，新发售日：2026年12月', '1天前')],
          }),
        );
        assert.deepEqual(facts.preorder, { status: 'unknown' });
        assert.deepEqual(facts.release, {
          status: 'delayed',
          date: '2026-12',
          evidence: '出荷延期，新发售日：2026年12月',
        });
      },
    ],
    [
      '延期后新日期未定时不继续暴露旧日期',
      () => {
        const facts = getHpoiProductFacts(
          detail({
            releaseDate: '2026-09',
            specs: { 出货日: '2026-09' },
            process: [item('出荷延期', '出荷延期，新日期未定', '1天前')],
          }),
        );
        assert.deepEqual(facts.release, {
          status: 'delayed',
          evidence: '出荷延期，新日期未定',
        });
        assert.equal(facts.release.date, undefined);
      },
    ],
    [
      '明确已发售为 released，且不把旧计划日期当作实际发售日',
      () => {
        const facts = getHpoiProductFacts(
          detail({
            releaseDate: '2026-09',
            process: [item('发售时间', '已发售', '5小时前')],
          }),
        );
        assert.deepEqual(facts.release, { status: 'released', evidence: '已发售' });
        assert.equal(facts.release.date, undefined);
      },
    ],
    [
      '明确带日期的已发售保留实际日期',
      () => {
        const facts = getHpoiProductFacts(
          detail({ process: [item('发售时间', '2026年9月20日已发售')] }),
        );
        assert.deepEqual(facts.release, {
          status: 'released',
          date: '2026-09-20',
          evidence: '2026年9月20日已发售',
        });
      },
    ],
    [
      '否定与预告不被判为已发生',
      () => {
        const notOpen = getHpoiProductFacts(
          detail({ process: [item('预订时间', '暂未开订，开订时间待定')] }),
        );
        assert.deepEqual(notOpen.preorder, {
          status: 'unknown',
          evidence: '暂未开订，开订时间待定',
        });

        const soonOpen = getHpoiProductFacts(
          detail({ process: [item('预订时间', '即将开启预订')] }),
        );
        assert.equal(soonOpen.preorder.status, 'scheduled');
        assert.equal(soonOpen.preorder.date, undefined);

        const notReleased = getHpoiProductFacts(
          detail({ process: [item('发售时间', '尚未发售，官方仅预计出货')] }),
        );
        assert.equal(notReleased.release.status, 'planned');
        assert.notEqual(notReleased.release.status, 'released');
        assert.equal(notReleased.release.date, undefined);
      },
    ],
    [
      '预订与发售两条线独立取值，并忽略官图更新',
      () => {
        const facts = getHpoiProductFacts(
          detail({
            releaseDate: '2026-10',
            process: [
              item('官图更新', '2026年12月1日官图更新，预订时间已公布'),
              item('发售时间', '2026年9月20日已发售', '5小时前'),
              item('预订时间', '2025年10月1日已开订', '1天前'),
            ],
          }),
        );
        assert.deepEqual(facts.preorder, {
          status: 'open',
          date: '2025-10-01',
          evidence: '2025年10月1日已开订',
        });
        assert.deepEqual(facts.release, {
          status: 'released',
          date: '2026-09-20',
          evidence: '2026年9月20日已发售',
        });
      },
    ],
    [
      '只有无关进程时回退到规格与 releaseDate 的计划',
      () => {
        const facts = getHpoiProductFacts(
          detail({
            releaseDate: '2026-12',
            specs: { 预订日: '2026-10-15' },
            process: [item('官图更新', '2026年12月1日官图更新，预订时间已公布')],
          }),
        );
        assert.deepEqual(facts.preorder, {
          status: 'scheduled',
          date: '2026-10-15',
          evidence: '2026-10-15',
        });
        assert.deepEqual(facts.release, {
          status: 'planned',
          date: '2026-12',
          evidence: '2026-12',
        });
      },
    ],
    [
      '证据只返回短纯文本，排除 HTML 与相对时间推算',
      () => {
        const facts = getHpoiProductFacts(
          detail({ process: [item('预订时间', '<b>已开订</b>', '5小时前')] }),
        );
        assert.deepEqual(facts.preorder, { status: 'open', evidence: '已开订' });
        assert.equal(facts.preorder.date, undefined);
      },
    ],
    [
      '最新取消覆盖旧计划，不继续返回旧日期',
      () => {
        const releaseFacts = getHpoiProductFacts(
          detail({
            releaseDate: '2026-09',
            specs: { 出货日: '2026年9月' },
            process: [item('发售时间', '发售取消')],
          }),
        );
        assert.deepEqual(releaseFacts.release, { status: 'unknown', evidence: '发售取消' });
        assert.equal(releaseFacts.release.date, undefined);

        const preorderFacts = getHpoiProductFacts(
          detail({
            process: [
              item('预订时间', '预订取消', '1小时前'),
              item('预订时间', '已开订', '1年前'),
            ],
          }),
        );
        assert.deepEqual(preorderFacts.preorder, { status: 'unknown', evidence: '预订取消' });
        assert.equal(preorderFacts.preorder.date, undefined);
      },
    ],
    [
      '延期文本仅含原定日期时不把旧日期当新日期',
      () => {
        const facts = getHpoiProductFacts(
          detail({
            releaseDate: '2026-09',
            process: [item('出荷延期', '原定2026年9月出荷，现延期')],
          }),
        );
        assert.deepEqual(facts.release, {
          status: 'delayed',
          evidence: '原定2026年9月出荷，现延期',
        });
        assert.equal(facts.release.date, undefined);
      },
    ],
    [
      '开订和出货分句，截止预告不能提前关闭预订',
      () => {
        for (const text of [
          '已开订，预计2027年9月出货',
          '现已开订，预订截止为2027年3月1日',
          '已开订，2027年10月出货',
        ]) {
          const facts = getHpoiProductFacts(detail({ process: [item('预订时间', text)] }));
          assert.equal(facts.preorder.status, 'open');
          assert.equal(facts.preorder.date, undefined);
        }
      },
    ],
    [
      '预定发售是发售计划，不能当成开订或实际出货',
      () => {
        const facts = getHpoiProductFacts(
          detail({ process: [item('预定发售', '预定2027年1月正式出货')] }),
        );
        assert.equal(facts.release.status, 'planned');
        assert.equal(facts.release.date, '2027-01');
        assert.equal(facts.preorder.status, 'unknown');
      },
    ],
    [
      '辟谣不能触发发售提醒',
      () => {
        const facts = getHpoiProductFacts(
          detail({ process: [item('出荷时间', '官方辟谣：“已发售”为不实消息')] }),
        );
        assert.equal(facts.release.status, 'unknown');
      },
    ],
    [
      '跳过无关更新，证据取实际命中的标题',
      () => {
        const update = item('出荷时间', '补充包装说明');
        const older = item('出荷时间', '现已出荷');
        const facts = getHpoiProductFacts(detail({ process: [update, older] }));
        assert.equal(facts.release.status, 'released');
        const title = '官方确认已发售';
        const fromTitle = getHpoiProductFacts(detail({ process: [{ ...update, title }] }));
        assert.deepEqual(fromTitle.release, { status: 'released', evidence: title });
      },
    ],
    [
      '延期未定不沿用旧年份或月份',
      () => {
        for (const text of ['原定2026年出荷，现延期，新日期未定', '2027年9月出荷延期，新日期未定']) {
          const facts = getHpoiProductFacts(
            detail({ process: [item('出荷延期', text)], releaseDate: '2026-09' }),
          );
          assert.equal(facts.release.status, 'delayed');
          assert.equal(facts.release.date, undefined);
        }
      },
    ],
    [
      '非法日期不退化为年份，合法年份与闰日保留精度',
      () => {
        for (const [releaseDate, expected] of [
          ['2026年2月30日', undefined], ['2027-13', undefined],
          ['2027年', '2027'], ['2028-02-29', '2028-02-29'],
        ]) {
          const facts = getHpoiProductFacts(detail({ releaseDate }));
          assert.equal(facts.release.date, expected);
        }
      },
    ],
    [
      '实际发售日与同一条记录内的包装图更新日期分开',
      () => {
        const facts = getHpoiProductFacts(detail({
          process: [item('出荷时间', '已于2026年5月1日发售；2026年6月1日补充包装图')],
        }));
        assert.equal(facts.release.status, 'released');
        assert.equal(facts.release.date, '2026-05-01');
      },
    ],
    [
      '规格优先于 releaseDate，截止日期不当成开订日',
      () => {
        const facts = getHpoiProductFacts(detail({
          process: [item('预订时间', '预订将于2027年5月1日截止')],
          specs: { 出货日: '2027年3月' }, releaseDate: '2027-01-01',
        }));
        assert.equal(facts.preorder.date, undefined);
        assert.equal(facts.release.status, 'planned');
        assert.equal(facts.release.date, '2027-03');
      },
    ],
    [
      '预订区间取起始日，延期只取明确的新日期',
      () => {
        const facts = getHpoiProductFacts(detail({
          specs: { 预订时间: '2027年2月1日至2027年3月1日' },
          process: [item('出荷延期', '由2027年9月延期至2028年1月')],
        }));
        assert.equal(facts.preorder.date, '2027-02-01');
        assert.equal(facts.release.date, '2028-01');
      },
    ],
    [
      '同句的出货计划不能改变明确的开订事实',
      () => {
        const facts = getHpoiProductFacts(detail({
          process: [item('预订时间', '已开订 预计2027年10月出货')],
        }));
        assert.equal(facts.preorder.status, 'open');
        assert.equal(facts.preorder.date, undefined);
      },
    ],
    [
      '公布发售时间与仅标明日期的正式发售均不足以证实发售',
      () => {
        for (const text of ['已于2027年1月公布发售时间', '2027年1月正式发售']) {
          const facts = getHpoiProductFacts(detail({ process: [item('发售时间', text)] }));
          assert.notEqual(facts.release.status, 'released');
        }
      },
    ],
    [
      '同条明确截止覆盖开订，独立截止日期不充当开订日期',
      () => {
        const closed = getHpoiProductFacts(detail({
          process: [item('预订时间', '已开订，现已截止')],
        }));
        assert.equal(closed.preorder.status, 'closed');
        const deadline = getHpoiProductFacts(detail({
          process: [item('预订截止时间', '2027年2月10日')],
        }));
        assert.deepEqual(deadline.preorder, { status: 'unknown' });
      },
    ],
    [
      '简短的已取消状态阻止旧计划回填',
      () => {
        const facts = getHpoiProductFacts(detail({
          process: [item('预订时间', '已取消'), item('出荷时间', '出荷已取消')],
          specs: { 预订日: '2027-01' }, releaseDate: '2027-09',
        }));
        assert.equal(facts.preorder.status, 'unknown');
        assert.equal(facts.release.status, 'unknown');
        assert.equal(facts.preorder.date, undefined);
        assert.equal(facts.release.date, undefined);
      },
    ],
  ];

  let passed = 0;
  for (const [index, [name, run]] of cases.entries()) {
    try {
      await run();
      passed += 1;
    } catch (error) {
      console.error(`FAIL [${index + 1}/${cases.length}] ${name}`);
      console.error(error);
      process.exitCode = 1;
    }
  }
  console.log(
    `HPOI product facts synthetic QA: ${passed}/${cases.length} passed, ${cases.length - passed} failed (${cases.length} cases; all inputs synthetic).`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
