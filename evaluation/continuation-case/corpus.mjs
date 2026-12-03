const targetMeetings = [
  ['2026-09-14', [
    ['scope-options', ['candidate'], 'Tessaly 報表平台啟動會上，Oskar 提議把每週營運總覽和財務明細都列入首期。'],
    ['sample-request', [], 'Tessaly 啟動會後，Oskar 同意提供已去識別的匯入樣本供欄位盤點。'],
    ['demo-estimate demo-estimate-confirmed', ['estimate'], 'Tessaly 團隊估計兩週後可展示基礎架構，Oskar 確認這是展示估計，首期報表的交付日還沒承諾。'],
    ['timezone', ['current'], 'Tessaly 與 Oskar 確認營運總覽一律用台北時區切分工作日。'],
  ]],
  ['2026-09-18', [
    ['scope-weekly scope-finance', ['current'], 'Tessaly 與 Oskar 確認首期只做每週營運總覽，財務明細留到下一階段另議。'],
    ['export-format export-acceptance', ['current'], 'Tessaly 的每週營運總覽先提供 CSV，Oskar 確認這就能支援首期驗收。'],
    ['first-milestone', ['current'], 'Tessaly 的第一個里程碑是匯入樣本、檢查欄位並產出一份營運總覽。'],
    ['sample-delivered', [], 'Oskar 已在 Tessaly 的共用資料夾放上去識別的樣本，內含同一週的早晚批次。'],
  ]],
  ['2026-09-25', [
    ['region-required region-reject-missing', ['superseded'], 'Tessaly 欄位盤點會上，Oskar 同意地區代碼暫列為必填，缺值時先擋下整筆。'],
    ['totals-check', ['current'], 'Tessaly 驗收時要比對原始樣本和總覽的筆數，即使同一個識別碼重複也要能追查。'],
    ['dropped-inputs', ['current'], 'T 案的匯入摘要要列出被略過的資料筆數及原因。'],
    ['qa-fixture', [], 'Oskar 建議 Tessaly 的測試樣本保留一筆跨日資料，方便重跑切日檢查。'],
  ]],
  ['2026-10-02', [
    ['demo-held', [], 'Tessaly 向 Oskar 展示了基礎架構，畫面從樣本匯入一路跑到空白總覽。'],
    ['demo-feedback', ['current'], 'Oskar 看完 Tessaly 展示後，希望匯入出錯時仍能下載可讀的錯誤清單。'],
    ['roles', ['current'], 'Tessaly 首期只有檢視和下載兩種操作，Oskar 同意沿用既有存取分組。'],
    ['export-order', ['current'], 'Tessaly 的 CSV 先依工作日排序，同一天內依批次順序排列。'],
  ]],
  ['2026-10-09', [
    ['region-optional region-import-blank', ['current'], '10 月 9 日 Tessaly 報表欄位會議上，Oskar 把地區代碼改成選填，空白也可匯入。'],
    ['required-columns', ['current'], '10 月 9 日 Tessaly 報表欄位定案，Oskar 確認必填欄位為工作日、來源批次和總筆數。'],
    ['missing-region-display', ['current'], 'Tessaly 的報表欄位若缺地區代碼，總覽顯示未分類，CSV 保留空白。'],
    ['owner-column owner-overview-exclusion', ['current'], 'Oskar 確認 Tessaly 的承辦人欄位留在匯入紀錄，首期營運總覽不顯示。'],
  ]],
  ['2026-10-13', [
    ['comparison-example', [], 'Tessaly 用缺地區代碼的樣本重跑成功，Oskar 檢查總覽的未分類筆數與 CSV 空白筆數相同。'],
    ['review-order', ['current'], 'Tessaly 與 Oskar 確認驗收順序為先核對匯入摘要，再核對總覽，最後下載 CSV。'],
    ['draft-review', [], 'T 案在交接前先走讀過驗收清單，跨日那筆要手動對照來源批次。'],
  ]],
  ['2026-10-16', [
    ['acceptance-date acceptance-overview acceptance-deidentified-sample', ['current'], 'Tessaly 與 Oskar 約定 11 月 3 日做首期營運總覽驗收，當天用已去識別的樣本。'],
    ['sample-cutoff sample-no-replacement', ['current'], 'Oskar 確認 Tessaly 驗收沿用目前的樣本批次，驗收前先不替換資料。'],
    ['acceptance-owner', ['current'], 'Tessaly 驗收時由 Oskar 做欄位核對，平台端負責走完匯入和下載。'],
  ]],
  ['2026-10-23', [
    ['handover-state handover-recipient handover-first-phase', ['current', 'handover'], 'Tessaly 最新交接給 Oskar：每週營運總覽已能從樣本重跑、下載 CSV，下一步照清單做首期驗收。'],
    ['outstanding-action', ['open-action', 'handover'], 'Oskar 要在 Tessaly 的驗收會前回覆誰可代理欄位核對，交接當天仍待回覆。'],
    ['handover-location handover-receipt', ['current', 'handover'], 'Tessaly 交接清單和重跑步驟已放進共用資料夾，Oskar 確認收到了。'],
    ['handover-reminder', ['current', 'handover'], 'Tessaly 交接時提醒，驗收須帶有空白地區代碼的樣本，才能覆蓋未分類的流程。'],
  ]],
];

const otherMemories = {
  O: [
    ['2026-09-24', 'intern-index intern-index-first intern-index-topics', 'Oskar 的實習交接先整理走讀文件索引，逐一補上主題和閱讀順序。'],
    ['2026-09-24', 'intern-log', 'Oskar 示範如何在實習交接日誌上記錄訪查時間和所見。'],
    ['2026-09-28', 'intern-permission intern-permission-folder', 'Oskar 請接手的實習生先申請素材資料夾的唯讀權限。'],
    ['2026-09-28', 'intern-questions intern-questions-application intern-questions-compiled', 'Oskar 把新人常問的申請方式整理到實習交接首頁。'],
    ['2026-10-08', 'intern-tour', 'Oskar 和新進實習生走過一次器材借用登記流程。'],
    ['2026-10-08', 'intern-return intern-return-last-day', 'Oskar 確認實習最後一天要把門卡交回櫃檯。'],
    ['2026-10-20', 'intern-contact', 'Oskar 在實習交接筆記留下值班窗口，讓下一位遇到問題時能找人。'],
    ['2026-10-20', 'intern-review intern-handbook-walkthrough', 'Oskar 已走讀最新版實習交接手冊並補上索引。'],
  ],
  S: [
    ['2026-09-16', 'inventory-scope inventory-history-by-branch', '館藏盤點報表先做借出與歸還，各館別的歷史明細留到下一個里程碑。'],
    ['2026-09-16', 'inventory-columns', '館藏盤點報表欄位暫列館別、館藏編號、歸還時間。'],
    ['2026-09-23', 'inventory-time', '館藏盤點報表對逾期狀態只計到閉館時間。'],
    ['2026-09-23', 'inventory-key', '盤點報表用館藏編號對照借還紀錄，驗收時會抽查。'],
    ['2026-10-09', 'inventory-room', '10 月 9 日館藏盤點報表欄位會議決定保管室欄位改為選填。'],
    ['2026-10-09', 'inventory-copy', '10 月 9 日館藏盤點報表會議決定輸出一份唯讀副本給各館。'],
    ['2026-10-15', 'inventory-acceptance', '館藏盤點報表的驗收要從借還紀錄抽查同一日的資料。'],
    ['2026-10-15', 'inventory-handover', '館藏盤點報表交接清單標上各館驗收窗口。'],
    ['2026-10-21', 'inventory-milestone', '館藏盤點報表的下一個里程碑是加上預約統計。'],
    ['2026-10-21', 'inventory-rehearsal', '盤點報表彩排時發現閉館後的歸還紀錄需要隔日再查。'],
  ],
  U: [
    ['2026-10-26', 'research-sampling', '模型研究先分開檢查長指令和短指令的抽樣結果。'],
    ['2026-10-26', 'research-log research-log-fields-added research-log-reruns', '模型實驗簿新增隨機種子與前處理設定，方便重跑。'],
    ['2026-10-27', 'research-split research-split-discussion', '研究讀書會討論怎麼把重複的段落移出評估集。'],
    ['2026-10-27', 'research-review', '研究筆記把錯誤類型分成格式和語意兩欄。'],
    ['2026-10-29', 'fundraising-notes', '募資會談先整理常見問題，再回頭調整簡報順序。'],
    ['2026-10-29', 'fundraising-invite', '募資聯繫信等會議日期確認後一起寄。'],
    ['2026-10-30', 'fundraising-review', '募資資料夾補上問答紀錄，原始訪談筆記另存。'],
    ['2026-10-30', 'fundraising-calendar fundraising-tentative-drafts', '募資行事曆只排已確認的會談，暫定時段留在草稿。'],
    ['2026-11-02', 'ci-cache ci-cache-key-change ci-cache-stale-dependencies', 'CI 快取改用鎖檔雜湊，避免安裝步驟沿用舊依賴。'],
    ['2026-11-02', 'ci-isolation', 'CI 把共用暫存目錄改成每個工作各自建立。'],
    ['2026-11-04', 'ci-reproduction', 'CI 排查時保留失敗案例的重跑指令。'],
    ['2026-11-04', 'ci-logs', 'CI 摘要只留下最後失敗的步驟名稱和錯誤碼。'],
  ],
};

function timestamp(date) {
  return Date.parse(`${date}T09:00:00Z`);
}

const namedMemories = [
  ...targetMeetings.flatMap(([meetingDate, entries]) => entries.map(([facts, roles, body]) => ({
    id: `t-memory-${facts.split(' ')[0]}`, group: 'T', factIds: facts.split(' '), body,
    createdAtMs: timestamp(meetingDate), meetingDate, roles,
  }))),
  ...Object.entries(otherMemories).flatMap(([group, entries]) => entries.map(([date, facts, body]) => {
    const factIds = facts.split(' ');
    return { id: `${group.toLowerCase()}-memory-${factIds[0]}`, group, factIds, body, createdAtMs: timestamp(date) };
  })),
];

const cardEntries = [
  ['T', 'kickoff', '2026-09-14', ['candidate', 'estimate'], 'Tessaly 報表平台啟動會',
    'Oskar 提議第一期做每週營運總覽和財務明細。團隊估計兩週能展示基礎架構，首期交付還沒定日期。',
    'scope-options demo-estimate'],
  ['T', 'scope', '2026-09-18', ['current'], 'Tessaly 首期範圍會議',
    '與 Oskar 定案，首期只交付每週營運總覽和 CSV，財務明細下一階段再議。',
    'scope-weekly scope-finance export-format'],
  ['T', 'inventory', '2026-09-25', ['superseded'], 'Tessaly 欄位盤點會議',
    'Oskar 當時同意缺地區代碼的資料先擋下。', 'region-reject-missing'],
  ['T', 'fields', '2026-10-09', ['current'], 'Tessaly 10 月 9 日報表欄位定案',
    'Oskar 改定地區代碼選填。工作日、來源批次、總筆數必填。缺地區時，總覽顯示未分類，CSV 留空。承辦人留在匯入紀錄。',
    'region-optional required-columns missing-region-display owner-column'],
  ['T', 'acceptance', '2026-10-16', ['current'], 'Tessaly 首期驗收會議',
    'Tessaly 和 Oskar 約定 11 月 3 日用目前的樣本驗收，Oskar 核對欄位，平台端負責匯入和下載。',
    'acceptance-date sample-cutoff acceptance-owner'],
  ['T', 'handover', '2026-10-23', ['current', 'handover', 'open-action'], 'Tessaly 最新交接',
    '每週營運總覽可從樣本重跑和下載 CSV，交接清單與重跑步驟放在共用資料夾。等 Oskar 回覆欄位核對的代理人，再照清單驗收。',
    'handover-state outstanding-action handover-location'],
  ['O', 'intern-files', '2026-09-28', [], 'Oskar 的實習交接文件',
    'Oskar 已為走讀文件加上索引和閱讀順序。接手的實習生先申請唯讀權限，再看首頁的常見問題。',
    'intern-index intern-permission intern-questions'],
  ['O', 'intern-close', '2026-10-20', [], 'Oskar 的實習交接走讀',
    'Oskar 已為最新版實習手冊補完索引，值班聯絡方式也寫進交接筆記。離開前把門卡還給櫃檯。',
    'intern-review intern-contact intern-return'],
  ['S', 'scope', '2026-09-16', [], '館藏盤點報表範圍',
    '這次做借出及歸還。欄位先列館別、館藏編號和歸還時間；歷史明細放到下個里程碑。',
    'inventory-scope inventory-columns'],
  ['S', 'fields', '2026-10-09', [], '館藏盤點 10 月 9 日報表欄位會議',
    '保管室設為選填，報表另輸出唯讀副本給各館。', 'inventory-room inventory-copy'],
  ['S', 'acceptance', '2026-10-15', [], '館藏盤點報表驗收交接',
    '交接清單附各館驗收窗口，驗收時抽查同一天的借還紀錄。', 'inventory-acceptance inventory-handover'],
  ['U', 'research', '2026-10-27', [], '模型研究會後筆記',
    '實驗簿要填種子和前處理設定，評估集要清掉重複段落。', 'research-log research-split'],
  ['U', 'fundraising', '2026-10-30', [], '募資準備事項',
    '先整理常見問題再排簡報，已確認的會談才放行事曆。', 'fundraising-notes fundraising-calendar'],
  ['U', 'ci', '2026-11-04', [], 'CI 維護筆記',
    '快取看鎖檔雜湊，失敗案例保留重跑指令。', 'ci-cache ci-reproduction'],
];

const cards = cardEntries.map(([group, name, date, roles, title, body, facts]) => {
  const factIds = facts.split(' ');
  return {
    id: `${group.toLowerCase()}-card-${name}`, group, factIds, title, body, date: timestamp(date),
    sourceMemories: namedMemories.filter(memory => memory.factIds.some(id => factIds.includes(id)))
      .map(memory => memory.id),
    ...(group === 'T' && { meetingDate: date, roles }),
  };
});

const authoredFactIds = [...new Set([...namedMemories, ...cards].flatMap(item => item.factIds))];

export const defaultFiller = 300;

const fillerTeams = ['蘆汀小組', '岫柏小組', '霧藤小組', '青磯小組'];
const fillerProjects = ['松岬值班簿', '梨塢調度表', '杉汊申請單', '石葦排程表'];
const fillerNotes = [
  '會議談到哪裡了？先看上次留下的待辦。',
  '週報的報表欄位暫列班別、件數和備註。',
  '小組決定把重複的登記合併到同一張表。',
  '交接時把共用資料夾的位置和更新方式寫進清單。',
  '本週進度已更新，還有一份樣本等覆核。',
  '下一個里程碑是讓輪值人員試填一次。',
  '驗收時抽查一筆補登的紀錄，確認能找到原始單據。',
];

export function generateFiller(count = defaultFiller, seed = 0x94caf831) {
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('filler must be a nonnegative integer');
  let state = seed >>> 0;
  const choose = items => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return items[Math.floor((state / 2 ** 32) * items.length)];
  };
  return Array.from({ length: count }, (_, index) => {
    const serial = index + 1;
    const team = choose(fillerTeams);
    const project = choose(fillerProjects);
    // Include every template in the prefix so vocabulary coverage holds for any seed.
    const note = fillerNotes[index] ?? choose(fillerNotes);
    return {
      id: `f-memory-${serial}`, group: 'F', factIds: [`filler-${serial}`],
      createdAtMs: timestamp('2026-08-01') + index * 1000,
      body: `${team}｜${project}｜工作筆記第 ${serial} 則。${note}`,
    };
  });
}

export function buildCorpus(filler = defaultFiller) {
  const generated = generateFiller(filler);
  const memories = [...namedMemories, ...generated];
  const target = [...namedMemories, ...cards].filter(item => item.group === 'T');
  const queries = [
    ['Q1', 'Tessaly', target],
    ['Q2', 'Oskar', target],
    ['Q3', 'Tessaly Oskar 我們談到哪裡了', target],
    ['Q4', 'Tessaly 10 月 9 日會議 報表欄位決定了什麼', target.filter(item => item.meetingDate === '2026-10-09')],
    ['Q5', 'T 案 交接', target],
  ].map(([id, query, relevant]) => ({ id, query, relevantIds: relevant.map(item => item.id) }));
  return { memories, cards, factIds: [...authoredFactIds, ...generated.flatMap(item => item.factIds)], queries };
}
