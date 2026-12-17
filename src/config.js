/*
 * 全球大戶資金流向 — 靜態設定（市場、資產分類、流動性數列）
 *
 * 呢個檔案係「單一事實來源」：
 *  - fetch-data.mjs 用佢決定要抓邊啲 CFTC 合約、Yahoo 代號、FRED 數列
 *  - engine.js 用佢將持倉張數換算做名義金額（valuePerPoint × 價格）
 *  - app.js 用佢顯示中文名同分組
 *
 * UMD：瀏覽器入面掛喺 window.MF.config；Node 入面 require() 即可。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else { root.MF = root.MF || {}; root.MF.config = factory(); }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------- 大戶類別（CFTC 持倉分類） ---------- */
  var GROUPS = {
    lev: {
      zh: '對沖基金／CTA',
      short: '對沖基金',
      desc: '金融期貨嘅 Leveraged Funds；商品期貨嘅 Managed Money。通常係順勢、短中線資金。'
    },
    am: {
      zh: '資產管理機構',
      short: '資管機構',
      desc: 'Asset Managers／Institutional（只有金融期貨有）。退休基金、共同基金等長線機構。'
    },
    dl: {
      zh: '券商／商業對沖者',
      short: '券商對沖',
      desc: '金融期貨嘅 Dealer（銀行／券商）；商品期貨嘅 Producer／Merchant（生產商、貿易商）。多數係對沖盤。'
    }
  };

  /* ---------- 資產大類（Sankey 節點） ---------- */
  var BUCKETS = {
    us_equity: { zh: '美股指數', kind: '股票' },
    us_rates:  { zh: '美國國債', kind: '債券', caution: '基差交易' },
    gold:      { zh: '黃金', kind: '商品' },
    silver_pm: { zh: '白銀鉑鈀', kind: '商品' },
    copper:    { zh: '銅', kind: '商品' },
    energy:    { zh: '能源', kind: '商品' },
    usd:       { zh: '美元', kind: '貨幣' },
    eur:       { zh: '歐元', kind: '貨幣' },
    jpy:       { zh: '日圓', kind: '貨幣' },
    gbp:       { zh: '英鎊', kind: '貨幣' },
    fx_other:  { zh: '其他貨幣', kind: '貨幣' },
    crypto:    { zh: '加密貨幣', kind: '加密' }
  };
  var BUCKET_ORDER = ['us_equity', 'us_rates', 'gold', 'silver_pm', 'copper', 'energy',
                      'usd', 'eur', 'jpy', 'gbp', 'fx_other', 'crypto'];

  /*
   * ---------- CFTC 合約 ----------
   * report : 'tff'（Traders in Financial Futures）或 'disagg'（Disaggregated，商品）
   * code   : CFTC contract market code
   * like   : market_and_exchange_names 嘅 SQL LIKE 後備（大寫），code 查唔到先用
   * vpp    : value per point — 價格每變 1.00，一張合約嘅美元價值變幾多
   *          （債券：面值 / 100；外匯：合約單位數量，價格以 USD/單位 計）
   * sym    : Yahoo Finance 連續合約代號（用嚟將張數換算做名義金額）
   * unit   : 單張合約名義金額嘅合理範圍（美元）。用嚟偵測「價格單位錯咗」。
   * signal : 係咪會出現喺「訊號」分析（排除基差交易嘅美債）
   * roll   : 係咪每季轉倉會令「轉倉週」報告失真（美股指數期貨）。見下面 ROLL。
   */
  function m(id, zh, bucket, report, code, like, vpp, sym, unit, extra) {
    var o = { id: id, zh: zh, bucket: bucket, report: report, code: code, like: like,
              vpp: vpp, sym: sym, unit: unit, signal: false, caution: null, roll: false };
    if (extra) for (var k in extra) o[k] = extra[k];
    return o;
  }

  var MARKETS = [
    m('ES',  '標普500 E-mini',   'us_equity', 'tff', '13874A', 'E-MINI S&P 500 -%',          50,      'ES=F',  [1e5, 9e5],   { signal: true, roll: true }),
    m('NQ',  '納指100 E-mini',   'us_equity', 'tff', '209742', 'NASDAQ MINI -%',             20,      'NQ=F',  [1.5e5, 1.2e6], { signal: true, roll: true }),
    m('RTY', '羅素2000 E-mini',  'us_equity', 'tff', '239742', 'RUSSELL E-MINI -%',          50,      'RTY=F', [5e4, 4e5], { roll: true }),
    m('YM',  '道指 E-mini',      'us_equity', 'tff', '124603', 'DJIA X $5 -%',               5,       'YM=F',  [1e5, 5e5], { roll: true }),

    m('ZT',  '美債 2年',         'us_rates',  'tff', '042601', 'UST 2Y NOTE -%',             2000,    'ZT=F',  [1.5e5, 2.6e5], { caution: '基差交易' }),
    m('ZF',  '美債 5年',         'us_rates',  'tff', '044601', 'UST 5Y NOTE -%',             1000,    'ZF=F',  [8e4, 1.4e5],  { caution: '基差交易' }),
    m('ZN',  '美債 10年',        'us_rates',  'tff', '043602', 'UST 10Y NOTE -%',            1000,    'ZN=F',  [8e4, 1.5e5],  { caution: '基差交易' }),
    m('TN',  '美債 超長10年',    'us_rates',  'tff', '043607', 'ULTRA UST 10Y -%',           1000,    'TN=F',  [8e4, 1.6e5],  { caution: '基差交易' }),
    m('ZB',  '美債 30年',        'us_rates',  'tff', '020601', 'UST BOND -%',                1000,    'ZB=F',  [8e4, 1.8e5],  { caution: '基差交易' }),
    m('UB',  '美債 超長債',      'us_rates',  'tff', '020604', 'ULTRA UST BOND%',            1000,    'UB=F',  [8e4, 2e5],    { caution: '基差交易' }),

    m('GC',  '黃金',             'gold',      'disagg', '088691', 'GOLD - COMMODITY EXCHANGE%',     100,   'GC=F', [1e5, 9e5],  { signal: true }),
    m('SI',  '白銀',             'silver_pm', 'disagg', '084691', 'SILVER - COMMODITY EXCHANGE%',   5000,  'SI=F', [6e4, 6e5],  { signal: true }),
    m('PL',  '鉑金',             'silver_pm', 'disagg', '076651', 'PLATINUM - NEW YORK MERCANTILE%', 50,   'PL=F', [2.5e4, 2e5]),
    m('PA',  '鈀金',             'silver_pm', 'disagg', '075651', 'PALLADIUM - NEW YORK MERCANTILE%', 100, 'PA=F', [4e4, 3.5e5]),
    m('HG',  '銅',               'copper',    'disagg', '085692', 'COPPER%COMMODITY EXCHANGE%',     25000, 'HG=F', [5e4, 3e5],  { signal: true }),
    m('CL',  '原油 (WTI)',       'energy',    'disagg', '067651', 'WTI-PHYSICAL - NEW YORK MERCANTILE%', 1000, 'CL=F', [2.5e4, 1.6e5], { signal: true }),
    m('NG',  '天然氣',           'energy',    'disagg', '023651', 'NAT GAS NYME - NEW YORK MERCANTILE%', 10000, 'NG=F', [1e4, 1e5]),

    m('DX',  '美元指數',         'usd',       'tff', '098662', 'USD INDEX - ICE FUTURES U.S.%', 1000,   'DX-Y.NYB',  [6e4, 1.5e5], { signal: true }),
    m('6E',  '歐元',             'eur',       'tff', '099741', 'EURO FX - CHICAGO MERCANTILE%', 125000, '6E=F',  [9e4, 2.2e5], { signal: true }),
    m('6J',  '日圓',             'jpy',       'tff', '097741', 'JAPANESE YEN - CHICAGO MERCANTILE%', 12500000, '6J=F', [4.5e4, 1.6e5], { signal: true }),
    m('6B',  '英鎊',             'gbp',       'tff', '096742', 'BRITISH POUND%CHICAGO MERCANTILE%', 62500, '6B=F', [5e4, 1.3e5], { signal: true }),
    m('6S',  '瑞郎',             'fx_other',  'tff', '092741', 'SWISS FRANC - CHICAGO MERCANTILE%', 125000, '6S=F', [8e4, 2.2e5]),
    m('6C',  '加元',             'fx_other',  'tff', '090741', 'CANADIAN DOLLAR - CHICAGO MERCANTILE%', 100000, '6C=F', [4.5e4, 1.2e5]),
    m('6A',  '澳元',             'fx_other',  'tff', '232741', 'AUSTRALIAN DOLLAR - CHICAGO MERCANTILE%', 100000, '6A=F', [4e4, 1.2e5]),
    m('6M',  '墨西哥披索',       'fx_other',  'tff', '095741', 'MEXICAN PESO - CHICAGO MERCANTILE%', 500000, '6M=F', [1.5e4, 5.5e4]),
    m('6N',  '紐元',             'fx_other',  'tff', '112741', 'NZ DOLLAR - CHICAGO MERCANTILE%', 100000, '6N=F', [4e4, 1e5]),

    m('BTC', '比特幣',           'crypto',    'tff', '133741', 'BITCOIN - CHICAGO MERCANTILE%', 5,      'BTC=F', [6e4, 1.5e6], { signal: true }),
    m('ETH', '以太幣',           'crypto',    'tff', '146021', 'ETHER CASH SETTLED - CHICAGO MERCANTILE%', 50, 'ETH=F', [3e4, 5e5])
  ];

  var marketById = {};
  MARKETS.forEach(function (x) { marketById[x.id] = x; });

  /*
   * ---------- 全球資產（價量熱力圖）----------
   * 用 ETF 做代理。成交額係真實量度；「資金壓力 CMF」係價量估算，唔係真實申購／贖回。
   */
  var ASSET_CLASSES = ['美股', '國際股票', '債券', '商品', '貨幣', '加密', '其他'];
  var ASSETS = [
    ['SPY',  '美股大型 S&P500', '美股'],
    ['QQQ',  '美股科技 納指100', '美股'],
    ['IWM',  '美股小型 羅素2000', '美股'],
    ['VGK',  '歐洲股市', '國際股票'],
    ['EWJ',  '日本股市', '國際股票'],
    ['MCHI', '中國股市', '國際股票'],
    ['EWH',  '香港股市', '國際股票'],
    ['INDA', '印度股市', '國際股票'],
    ['EWY',  '南韓股市', '國際股票'],
    ['EEM',  '新興市場股票', '國際股票'],
    ['SHY',  '美債 1-3年', '債券', true],
    ['IEF',  '美債 7-10年', '債券'],
    ['TLT',  '美債 20年+', '債券'],
    ['TIP',  '抗通脹債 TIPS', '債券'],
    ['LQD',  '投資級公司債', '債券'],
    ['HYG',  '高收益債', '債券'],
    ['EMB',  '新興市場債', '債券'],
    ['GLD',  '黃金', '商品'],
    ['SLV',  '白銀', '商品'],
    ['CPER', '銅', '商品'],
    ['USO',  '原油', '商品'],
    ['DBC',  '大宗商品籃子', '商品'],
    ['UUP',  '美元指數', '貨幣'],
    ['FXE',  '歐元', '貨幣'],
    ['FXY',  '日圓', '貨幣'],
    ['IBIT', '比特幣 ETF', '加密'],
    ['ETHA', '以太幣 ETF', '加密'],
    ['VNQ',  '房地產 REITs', '其他'],
    ['BIL',  '短期國庫券（現金）', '其他', true]
  ].map(function (a) {
    // 第 4 個欄位 true = 價格幾乎唔郁（現金類），價量訊號只係雜訊，唔出訊號
    return { sym: a[0], zh: a[1], cls: a[2], quiet: !!a[3] };
  });
  var assetBySym = {};
  ASSETS.forEach(function (x) { assetBySym[x.sym] = x; });

  /*
   * ---------- 場外資金／流動性 ----------
   * scale  ：將來源單位換成「十億美元」（已對照 FRED 真實回應驗證：WALCL、WTREGEN、MMMFFAQ027S 係百萬美元）
   * expect ：最新值合理範圍（十億美元），超出就當單位有問題
   * maxAge ：最新一點最多可以幾多日前；超過就當數列已停更／過期，唔顯示（防止顯示舊數字扮最新）
   *
   * 貨幣基金：FRED 嘅機構貨幣基金（WIMFNS）同季調版本已經停更（最後一點 2021-02），所以只用
   * 零售貨幣基金（每週，WRMFNS，只係貨幣基金嘅一部分）同 Z.1 貨幣基金總資產（季度，落後得多但係全貌）。
   */
  var FRED = [
    { id: 'WRMFNS',      key: 'mmf_retail', zh: '零售貨幣基金（每週）',     scale: 1,     expect: [500, 6000],   maxAge: 75 },
    { id: 'MMMFFAQ027S', key: 'mmf_total',  zh: '貨幣基金總資產（季度）',   scale: 0.001, expect: [3000, 20000], maxAge: 200 },
    { id: 'WALCL',       key: 'fed_assets', zh: '聯儲局總資產',             scale: 0.001, expect: [3000, 12000], maxAge: 21 },
    { id: 'WTREGEN',     key: 'tga',        zh: '財政部 TGA 帳戶',          scale: 0.001, expect: [50, 1500],    maxAge: 21 },
    { id: 'RRPONTSYD',   key: 'rrp',        zh: '隔夜逆回購 RRP',           scale: 1,     expect: [0, 3000],     maxAge: 10 }
  ];

  var STABLECOIN = { key: 'stable', zh: '穩定幣總供應', expect: [50, 2000], maxAge: 7 };

  /* ---------- 數據源描述（方法頁用） ---------- */
  var SOURCES = {
    cftc: {
      name: 'CFTC Commitments of Traders',
      zh: '美國期貨業監管機構 持倉報告',
      url: 'https://www.cftc.gov/MarketReports/CommitmentsofTraders/index.htm',
      lag: '每週五公佈，內容係報告日（通常係星期二）嘅持倉'
    },
    yahoo: {
      name: 'Yahoo Finance',
      zh: '價格、成交量（ETF 同期貨）',
      url: 'https://finance.yahoo.com',
      lag: '日線，延遲約 1 個交易日；非官方接口，只供個人用途'
    },
    fred: {
      name: 'FRED (St. Louis Fed)',
      zh: '貨幣基金、聯儲局資產負債表',
      url: 'https://fred.stlouisfed.org',
      lag: '每週更新（周三／周四）'
    },
    defillama: {
      name: 'DefiLlama Stablecoins',
      zh: '穩定幣總供應',
      url: 'https://stablecoins.llama.fi',
      lag: '每日'
    }
  };

  /*
   * 轉倉週（美股指數期貨每季 3、6、9、12 月）
   * 換月嗰一週新舊兩個合約同時存在，未平倉量（OI）暫時脹，大戶淨倉亦會失真；下一週舊合約到期，OI 回落。
   * ES、NQ、RTY、YM 同日到期，所以季度月份只要其中一隻 OI 單週升 ≥ jump，呢週四隻都當轉倉週。
   * 用過去 6 年（312 週）CFTC 真實數據量度：
   *   - 共標記 26 週（約 24 個季度，另 2 週只有單一合約提早升）；之後一週 OI 回落 ≥ 5% 嘅有 92/100（市場 × 週），
   *     即係合約重疊，唔係真實增倉；
   *   - 淨倉變動喺下一週平均回吐 24% ± 15%（標普 78% ± 36%、納指 35% ± 30%、羅素同道指約 10%）。
   *     統計證據只屬中等，所以做保守處理：唔採用轉倉週嘅報告，變動併入下一份報告（兩週合計），
   *     最新一週係轉倉週就暫時唔計。
   * 其他市場（外匯、美債、商品、加密）冇呢個特徵，唔處理。
   */
  var ROLL = { months: [3, 6, 9, 12], jump: 0.08 };

  /* 時間窗（單位：週）— COT 係週頻數據 */
  var WINDOWS = [
    { weeks: 1,  zh: '1週' },
    { weeks: 4,  zh: '4週' },
    { weeks: 13, zh: '13週' },
    { weeks: 26, zh: '26週' }
  ];

  return {
    GROUPS: GROUPS,
    BUCKETS: BUCKETS,
    BUCKET_ORDER: BUCKET_ORDER,
    MARKETS: MARKETS,
    marketById: marketById,
    ASSET_CLASSES: ASSET_CLASSES,
    ASSETS: ASSETS,
    assetBySym: assetBySym,
    FRED: FRED,
    STABLECOIN: STABLECOIN,
    SOURCES: SOURCES,
    WINDOWS: WINDOWS,
    ROLL: ROLL,
    SCHEMA: 1
  };
});
