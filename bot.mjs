// Fee Harvester — paper bot DLMM (PAPER, dry-run, tanpa wallet/key/uang).
// Desain dari analisis lessons.json Meridian 25-30 Des 2026:
// gate fee/activeTVL >= 0,6% adalah pembeda utama profit vs rugi.
// Verdict memakai model fee simulasi bin datapi Meteora whole (median fee nyata Meridian), bukan whole-deposit.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const numEnv = (k, d) => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) ? v : d;
};

export const CFG = {
  // modal & ukuran
  initialSol: numEnv("FH_INITIAL_SOL", 60),
  positionSol: numEnv("FH_POSITION_SOL", 0.75),
  maxPositions: numEnv("FH_MAX_POSITIONS", 70),
  totalStopSol: numEnv("FH_TOTAL_STOP_SOL", 48),
  // entry gate
  feeRatioMinPct: numEnv("FH_FEE_RATIO_MIN_PCT", 0.4),
  activeTvlMinUsd: numEnv("FH_ACTIVE_TVL_MIN_USD", 2_000),
  activeTvlMaxUsd: numEnv("FH_ACTIVE_TVL_MAX_USD", 30_000),
  mcapMinUsd: numEnv("FH_MCAP_MIN_USD", 100_000),
  mcapMaxUsd: numEnv("FH_MCAP_MAX_USD", 1_000_000),
  vol30MinUsd: numEnv("FH_VOL30_MIN_USD", 1_000),
  swap30Min: numEnv("FH_SWAP30_MIN", 15),
  volatilityMin: numEnv("FH_VOLATILITY_MIN", 2),
  volatilityMax: numEnv("FH_VOLATILITY_MAX", 7),
  botsMaxPct: numEnv("FH_BOTS_MAX_PCT", 40),
  holdersMin: numEnv("FH_HOLDERS_MIN", 300),
  holdersMax: numEnv("FH_HOLDERS_MAX", 2500),
  price30mMaxPct: numEnv("FH_PRICE30M_MAX_PCT", 20),
  price30mMinPct: numEnv("FH_PRICE30M_MIN_PCT", -25),
  // range bid-ask satu sisi SOL di bawah harga
  binsMin: numEnv("FH_BINS_MIN", 25),
  binsMax: numEnv("FH_BINS_MAX", 69),
  // exit
  trailingTpPct: numEnv("FH_TRAILING_TP_PCT", 5),
  trailingArmPct: numEnv("FH_TRAILING_ARM_PCT", 2),
  trailingDropPct: numEnv("FH_TRAILING_DROP_PCT", 1),
  stopLossPct: numEnv("FH_STOP_LOSS_PCT", -8),
  feeDeadPct: numEnv("FH_FEE_DEAD_PCT", 0.15),
  feeDeadTicks: numEnv("FH_FEE_DEAD_TICKS", 2),
  feeDeadMinHoldMin: numEnv("FH_FEE_DEAD_MIN_HOLD_MIN", 20),
  oorAboveMaxMin: numEnv("FH_OOR_ABOVE_MAX_MIN", 30),
  rebalanceAfterMin: numEnv("FH_REBALANCE_AFTER_MIN", 15),
  rebalanceMax: numEnv("FH_REBALANCE_MAX", 2),
  rebalanceFeeMinPct: numEnv("FH_REBALANCE_FEE_MIN_PCT", 1.0),
  timestopReviewMin: numEnv("FH_TIMESTOP_REVIEW_MIN", 90),
  timestopExtendFeePct: numEnv("FH_TIMESTOP_EXTEND_FEE_PCT", 0.6),
  timestopCloseFeePct: numEnv("FH_TIMESTOP_CLOSE_FEE_PCT", 0.3),
  maxHoldMin: numEnv("FH_MAX_HOLD_MIN", 240),
  // re-entry
  reentryCooldownMin: numEnv("FH_REENTRY_COOLDOWN_MIN", 30),
  dumpNoReentryPct: numEnv("FH_DUMP_NO_REENTRY_PCT", 15),
  dumpNoReentryMin: numEnv("FH_DUMP_NO_REENTRY_MIN", 60),
  // biaya
  openCostSol: numEnv("FH_OPEN_COST_SOL", 0.002),
  closeCostSol: numEnv("FH_CLOSE_COST_SOL", 0.002),
  swapCostPct: numEnv("FH_SWAP_COST_PCT", 0.5),
  // verdict: per strategi, bukan total. 100 close total dengan
  // 7 arm paralel hanya ~14 close per strategi.
  verdictClosesPerStrategy: numEnv("FH_VERDICT_CLOSES_PER_STRATEGY", 30),
  verdictDays: numEnv("FH_VERDICT_DAYS", 14),
  // runtime
  port: numEnv("FH_PORT", 8793),
  statePath: process.env.FH_STATE_PATH ||
    path.join(HERE, "state-fee-harvester.json"),
  maxAccrualMin: numEnv("FH_MAX_ACCRUAL_MIN", 10),
};

const SOL_MINT = "So11111111111111111111111111111111111111112";
const STABLE_MINTS = new Set([
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo",
]);
const STABLE_SYMBOLS = new Set(["USDC", "USDT", "PYUSD", "USD1", "USDG",
  "FDUSD", "DAI", "USDS", "USDE", "USDY", "UXD", "CASH", "USDC.E", "USDT.E"]);
const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export const num = (v) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

async function fetchJson(url, timeoutMs = 20000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error("HTTP " + res.status + " " + url.split("?")[0]);
  return res.json();
}

// ------------------------------------------------------------ discovery
// Endpoint & field sama persis dengan bot alert trenches:
// pool-discovery-api.datapi.meteora.ag, timeframe=30m,
// fee_active_tvl_ratio (%), active_tvl, volatility, pool_price_change_pct.
export function meteoraPool(p) {
  const x = p.token_x, y = p.token_y;
  const swapped = x?.address === SOL_MINT &&
    Boolean(y?.address) && y.address !== SOL_MINT;
  const base = swapped ? y : x;
  const quote = swapped ? x : y;
  const chg = num(p.pool_price_change_pct);
  const price30m = swapped && chg !== null && chg > -100
    ? (1 / (1 + chg / 100) - 1) * 100 : chg;
  const basePriceUsd = num(base?.price);
  const solPriceUsd = num(quote?.price);
  return {
    token: base?.address || null,
    symbol: base?.symbol || null,
    pool: p.pool_address || null,
    poolType: p.pool_type || null,
    pairSol: quote?.address === SOL_MINT &&
      base?.address !== SOL_MINT && !STABLE_MINTS.has(base?.address),
    stable: STABLE_MINTS.has(base?.address) ||
      STABLE_SYMBOLS.has(String(base?.symbol || "").toUpperCase()),
    blacklisted: p.is_blacklisted === true,
    tvl: num(p.tvl),
    activeTvl: num(p.active_tvl),
    feeRatioPct: num(p.fee_active_tvl_ratio),
    vol30m: num(p.volume),
    swap30m: num(p.swap_count),
    fee30mUsd: num(p.fee),
    volatility30m: num(p.volatility),
    price30m,
    binStep: num(p.dlmm_params?.bin_step),
    mcap: num(base?.market_cap) || num(base?.fdv),
    holders: num(base?.holders),
    organicScore: num(base?.organic_score),
    mintAuthority: typeof base?.has_mint_authority === "boolean"
      ? base.has_mint_authority : null,
    freezeAuthority: typeof base?.has_freeze_authority === "boolean"
      ? base.has_freeze_authority : null,
    botsPct: null,
    // Harga token dalam SOL dari pool yang sama (harga USD kedua sisi
    // payload pool ini), bukan harga agregat pool lain.
    priceSol: basePriceUsd !== null && solPriceUsd
      ? basePriceUsd / solPriceUsd : null,
    solPriceUsd,
    poolCreatedAtMs: num(p.pool_created_at),
  };
}

const DISCOVERY = "https://pool-discovery-api.datapi.meteora.ag/pools";
export async function fetchPools(fetcher = fetchJson) {
  const jobs = [
    "pool_type=dlmm&&volume>=" + CFG.vol30MinUsd,
    "pool_type=dlmm",
  ];
  const cats = ["trending", "new"];
  const settled = await Promise.allSettled(jobs.map((f, i) =>
    fetcher(DISCOVERY + "?page_size=200&timeframe=30m&category=" + cats[i] +
      "&filter_by=" + encodeURIComponent(f))));
  const byPool = new Map();
  let ok = 0;
  for (const r of settled) {
    if (r.status !== "fulfilled") continue;
    ok++;
    for (const p of (Array.isArray(r.value?.data) ? r.value.data : [])) {
      if (!p || typeof p !== "object") continue;
      const c = meteoraPool(p);
      if (!c.token || !MINT_RE.test(c.token) || !c.pool || c.blacklisted)
        continue;
      if (!byPool.has(c.pool)) byPool.set(c.pool, c);
    }
  }
  if (!ok) return null;
  return [...byPool.values()];
}

export async function fetchPoolByAddress(pool, fetcher = fetchJson) {
  const data = await fetcher(DISCOVERY +
    "?page_size=5&timeframe=30m&category=trending&filter_by=" +
    encodeURIComponent("pool_address=" + pool));
  const p = (Array.isArray(data?.data) ? data.data : [])
    .find((x) => x?.pool_address === pool);
  return p ? meteoraPool(p) : null;
}

// Jupiter datapi untuk bots % + authority (sama seperti bot alert).
export async function enrichJupiter(c, fetcher = fetchJson) {
  try {
    const data = await fetcher("https://datapi.jup.ag/v1/assets/search?query=" +
      encodeURIComponent(c.token), 12000);
    const t = (Array.isArray(data) ? data : [data])
      .find((x) => x?.id === c.token);
    if (!t) return c;
    const a = t.audit || {};
    if (typeof a.mintAuthorityDisabled === "boolean")
      c.mintAuthority = !a.mintAuthorityDisabled;
    if (typeof a.freezeAuthorityDisabled === "boolean")
      c.freezeAuthority = !a.freezeAuthorityDisabled;
    c.botsPct = num(a.botHoldersPercentage) ?? c.botsPct;
    if (c.mcap === null) c.mcap = num(t.mcap) || num(t.fdv);
  } catch { /* bots/authority tetap tidak terukur */ }
  return c;
}

// ----------------------------------------------------------------- gate
// Mengembalikan daftar alasan penolakan; kosong = lolos.
// Data hilang untuk fee/TVL/mcap/volatilitas/harga/bin_step = tolak.
export function gateRejects(c, cfg = CFG) {
  const r = [];
  if (c.poolType !== "dlmm") r.push("bukan DLMM klasik");
  if (!c.pairSol || c.stable) r.push("bukan pair token/SOL");
  if (c.feeRatioPct === null) r.push("fee/activeTVL tidak terukur");
  else if (c.feeRatioPct < cfg.feeRatioMinPct)
    r.push("fee/activeTVL " + c.feeRatioPct.toFixed(3) + "% < " +
      cfg.feeRatioMinPct + "%");
  if (c.activeTvl === null) r.push("activeTVL tidak terukur");
  else if (c.activeTvl < cfg.activeTvlMinUsd ||
      c.activeTvl > cfg.activeTvlMaxUsd)
    r.push("activeTVL $" + Math.round(c.activeTvl) + " di luar $" +
      cfg.activeTvlMinUsd + "-" + cfg.activeTvlMaxUsd);
  if (c.mcap === null) r.push("mcap tidak terukur");
  else if (c.mcap < cfg.mcapMinUsd || c.mcap > cfg.mcapMaxUsd)
    r.push("mcap $" + Math.round(c.mcap) + " di luar $" +
      cfg.mcapMinUsd + "-" + cfg.mcapMaxUsd);
  if (c.volatility30m === null) r.push("volatilitas tidak terukur");
  else if (c.volatility30m < cfg.volatilityMin ||
      c.volatility30m > cfg.volatilityMax)
    r.push("volatilitas " + c.volatility30m.toFixed(2) + " di luar " +
      cfg.volatilityMin + "-" + cfg.volatilityMax);
  if (c.vol30m === null || c.vol30m < cfg.vol30MinUsd)
    r.push("vol30 $" + Math.round(c.vol30m || 0) + " < $" + cfg.vol30MinUsd);
  if (c.swap30m === null || c.swap30m < cfg.swap30Min)
    r.push("swap30 " + (c.swap30m ?? "?") + " < " + cfg.swap30Min);
  if (c.priceSol === null || c.priceSol <= 0)
    r.push("harga pool tidak terukur");
  if (c.binStep === null || c.binStep <= 0)
    r.push("bin step tidak terukur");
  if (c.mintAuthority === true || c.freezeAuthority === true)
    r.push("mint/freeze authority AKTIF");
  if (c.holders !== null && c.holders !== undefined &&
      (c.holders < cfg.holdersMin || c.holders > cfg.holdersMax))
    r.push("holders " + c.holders + " di luar " +
      cfg.holdersMin + "-" + cfg.holdersMax);
  if (c.price30m !== null && c.price30m !== undefined &&
      (c.price30m > cfg.price30mMaxPct || c.price30m < cfg.price30mMinPct))
    r.push("harga30m " + c.price30m.toFixed(1) + "% di luar " +
      cfg.price30mMinPct + " sampai +" + cfg.price30mMaxPct + "%");
  if (c.botsPct !== null && c.botsPct > cfg.botsMaxPct)
    r.push("bots (Jupiter) " + c.botsPct.toFixed(1) + "% > " +
      cfg.botsMaxPct + "%");
  return r;
}

// ------------------------------------------------------- simulasi posisi
// Bid-ask satu sisi SOL di bawah harga: bobot bin naik menjauhi harga
// (w_i sebanding i+1, i=0 bin teratas tepat di bawah harga entry).
export function binsBelow(volatility, cfg = CFG) {
  const n = Math.round(volatility * 10);
  return Math.max(cfg.binsMin, Math.min(cfg.binsMax, n));
}
export function binWeights(n, shape = "bid_ask") {
  const raw = Array.from({ length: n }, (_, i) =>
    shape === "spot" || shape === "spot_two" || shape === "spot30" || shape === "ask" ? 1
    : shape === "curve" ? n - i
    : shape === "hybrid_reb" ? 0.5 / n + 0.5 * (i + 1) / (n * (n + 1) / 2)
    : i + 1);
  const sum = raw.reduce((a, b) => a + b, 0);
  return raw.map((w) => w / sum);
}
export const STRATEGIES = ["bid_ask", "spot", "curve", "spot_two", "spot30", "ba_flip", "hybrid_reb"];
// Harga relatif bin i terhadap harga entry (bin step dalam bps).
export const binRelPrice = (i, binStep) =>
  Math.pow(1 + binStep / 10000, -(i + 1));
// Nilai harga posisi (faktor terhadap deposit) pada harga relatif q.
// Bin yang sudah dilewati harga turun berubah jadi token.
export function priceValueFactor(q, n, binStep, shape = "bid_ask") {
  const above = shape === "ask" ? n : shape === "spot_two" ? Math.floor(n / 2) : 0;
  const below = n - above;
  const w = binWeights(n, shape);
  let v = 0;
  for (let i = 0; i < below; i++)
    v += w[i] * Math.min(1, q / binRelPrice(i, binStep));
  for (let j = 0; j < above; j++) {
    const rel = Math.pow(1 + binStep / 10000, j + 1);
    v += w[below + j] * Math.min(q, rel);
  }
  return v;
}
// Porsi nilai posisi yang berbentuk token (kena biaya swap saat close).
export function tokenValueFactor(q, n, binStep, shape = "bid_ask") {
  const above = shape === "ask" ? n : shape === "spot_two" ? Math.floor(n / 2) : 0;
  const below = n - above;
  const w = binWeights(n, shape);
  let v = 0;
  for (let i = 0; i < below; i++)
    if (q < binRelPrice(i, binStep)) v += w[i] * (q / binRelPrice(i, binStep));
  for (let j = 0; j < above; j++) {
    const rel = Math.pow(1 + binStep / 10000, j + 1);
    if (q < rel) v += w[below + j] * q;
  }
  return v;
}
// Bobot bin aktif pada harga relatif q; 0 bila di luar range.
export function activeBinWeight(q, n, binStep) {
  if (q >= 1) return 0;
  const w = binWeights(n);
  for (let i = 0; i < n; i++)
    if (q >= binRelPrice(i, binStep)) return w[i];
  return 0; // di bawah range
}
// Fee satu interval, dua model. ratePct = fee/activeTVL % per 30 menit.
export function feeAccrual(depositSol, ratePct, dtMin, q, n, binStep, shape = "bid_ask") {
  const above = shape === "ask" ? n : shape === "spot_two" ? Math.floor(n / 2) : 0;
  const qMax = above ? Math.pow(1 + binStep / 10000, above) : 1;
  const qMin = shape === "ask" ? 1 : binRelPrice(n - above - 1, binStep);
  if (ratePct === null || dtMin <= 0 || q >= qMax || q < qMin)
    return { whole: 0, activeBin: 0 };
  const base = depositSol * (ratePct / 100) * (dtMin / 30);
  return { whole: base, activeBin: base * 0.30 }; // kalibrasi fee nyata Meridian 25-30 Des: faktor median 0,296 (n=41 bid_ask)
}

// Simulasi bin ala playground: fee pool 30m nyata dari datapi Meteora
// dibagi menurut porsi likuiditas bin aktif kita terhadap activeTVL.
// Hanya bin aktif yang menghasilkan fee; di luar range fee nol.
export function feeAccrualBin(pos, snap, dtMin, q) {
  const shape = pos.flipped ? "ask" : pos.strategy;
  const above = shape === "ask" ? pos.bins : shape === "spot_two" ? Math.floor(pos.bins / 2) : 0;
  const qMax = above ? Math.pow(1 + pos.binStep / 10000, above) : 1;
  const qMin = shape === "ask" ? 1 : binRelPrice(pos.bins - above - 1, pos.binStep);
  if (dtMin <= 0 || q >= qMax || q < qMin) return null;
  if (snap.fee30mUsd === null || snap.activeTvl === null ||
      snap.activeTvl <= 0 || !snap.solPriceUsd) return null;
  const w = binWeights(pos.bins, shape);
  let idx;
  if (q >= 1) idx = (pos.bins - above) + Math.min(above - 1,
    Math.floor(Math.log(q) / Math.log(1 + pos.binStep / 10000)));
  else {
    idx = 0;
    while (idx < pos.bins - above - 1 && q < binRelPrice(idx, pos.binStep)) idx++;
  }
  const ourActiveSol = pos.depositSol * w[idx];
  const poolActiveSol = snap.activeTvl / snap.solPriceUsd;
  const poolFeeSol = snap.fee30mUsd / snap.solPriceUsd;
  return poolFeeSol * (ourActiveSol / (poolActiveSol + ourActiveSol)) * (dtMin / 30);
}

export function positionPnl(pos, q, cfg = CFG) {
  const priceValue = pos.depositSol *
    priceValueFactor(q, pos.bins, pos.binStep, pos.flipped ? "ask" : pos.strategy);
  const tokenValue = pos.depositSol *
    tokenValueFactor(q, pos.bins, pos.binStep, pos.flipped ? "ask" : pos.strategy);
  const swapCost = tokenValue * (cfg.swapCostPct / 100);
  // Net dihitung terhadap deposit AWAL, bukan deposit hasil reset
  // flip/rebalance: reset mengkristalkan fee dan memotong biaya
  // tutup+buka ke deposit baru, jadi rugi sebelum flip/rebalance
  // tetap terbawa dan tidak hilang dari statistik close.
  const initialDeposit = pos.initialDepositSol ?? pos.depositSol;
  const net = priceValue + pos.feeActiveBinSol - cfg.closeCostSol -
    swapCost - initialDeposit - cfg.openCostSol;
  const netWhole = priceValue + pos.feeWholeSol - cfg.closeCostSol -
    swapCost - initialDeposit - cfg.openCostSol;
  return {
    priceValue, tokenValue, swapCost,
    pricePnlSol: priceValue - initialDeposit,
    netSol: net, netPct: (net / initialDeposit) * 100,
    netWholeSol: netWhole, netWholePct: (netWhole / initialDeposit) * 100,
  };
}

// Keputusan exit murni, bisa diuji tanpa jaringan.
export function exitReason(pos, snap, nowMs, cfg = CFG) {
  const holdMin = (nowMs - pos.openedAtMs) / 60000;
  const pnl = positionPnl(pos, snap.q, cfg);
  if (pnl.netPct <= cfg.stopLossPct) return "stop-loss";
  if (pos.peakPnlPct >= cfg.trailingArmPct &&
      pnl.netPct <= pos.peakPnlPct - cfg.trailingDropPct)
    return "trailing-tp";
  if (pos.oorAboveSinceMs &&
      nowMs - pos.oorAboveSinceMs >= cfg.oorAboveMaxMin * 60000)
    return "oor-atas";
  if (holdMin >= cfg.feeDeadMinHoldMin &&
      pos.feeDeadStreak >= cfg.feeDeadTicks)
    return "fee-mati";
  if (holdMin >= cfg.maxHoldMin) return "maks-hold";
  if (holdMin >= cfg.timestopReviewMin && !pos.timestopExtended) {
    if (pnl.netPct <= 0 || snap.feeRatioPct === null ||
        snap.feeRatioPct < cfg.timestopCloseFeePct)
      return "timestop-120";
    if (snap.feeRatioPct < cfg.timestopExtendFeePct)
      return "timestop-120";
  }
  return null;
}

// ----------------------------------------------------------------- state
export function freshState(nowMs) {
  return {
    version: 1, startedAtMs: nowMs, ticks: 0, stopped: null,
    entriesStopped: false, verdictNote: null,
    cashSol: CFG.initialSol, positions: [], closes: [],
    cooldowns: {}, priceHistory: {}, lastScan: null,
  };
}
function loadState(nowMs) {
  try {
    const s = JSON.parse(fs.readFileSync(CFG.statePath, "utf8"));
    if (s && s.version === 1 && Array.isArray(s.positions)) return s;
  } catch { /* state baru */ }
  return freshState(nowMs);
}
function saveState(s) {
  const tmp = CFG.statePath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(s, null, 1));
  fs.renameSync(tmp, CFG.statePath);
}

export function stats(closes, startedAtMs, nowMs) {
  const v = closes.map((c) => c.netPct);
  const wins = v.filter((x) => x > 0);
  const losses = v.filter((x) => x < 0);
  const grossWin = wins.reduce((a, b) => a + b, 0);
  const grossLoss = -losses.reduce((a, b) => a + b, 0);
  const days = Math.max((nowMs - startedAtMs) / 86400000, 1 / 24);
  return {
    closes: v.length,
    winRatePct: v.length ? (wins.length / v.length) * 100 : null,
    meanPct: v.length ? v.reduce((a, b) => a + b, 0) / v.length : null,
    medianPct: v.length
      ? [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] : null,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : null,
    pacePerDay: v.length / days,
    worstPct: v.length ? Math.min(...v) : null,
    bestPct: v.length ? Math.max(...v) : null,
  };
}

// Verdict tercapai bila SETIAP strategi sudah punya cukup close,
// atau batas hari lewat. Bukan total close semua strategi.
export function verdictReached(closes, startedAtMs, nowMs, cfg = CFG) {
  if (nowMs - startedAtMs >= cfg.verdictDays * 86400000) return true;
  return STRATEGIES.every((s) =>
    closes.filter((c) => c.strategy === s).length >=
      cfg.verdictClosesPerStrategy);
}

// ------------------------------------------------------------------ tick
function recordPrice(state, c, nowMs) {
  if (c.priceSol === null) return;
  const h = state.priceHistory[c.pool] || [];
  h.push([nowMs, c.priceSol]);
  state.priceHistory[c.pool] =
    h.filter(([t]) => nowMs - t <= 2 * 3600000).slice(-40);
}
function dumpLastHour(state, c, nowMs) {
  const h = state.priceHistory[c.pool] || [];
  const old = h.filter(([t]) => nowMs - t >= 50 * 60000).at(-1);
  if (old && c.priceSol)
    return (c.priceSol / old[1] - 1) * 100 <= -CFG.dumpNoReentryPct;
  return c.price30m !== null && c.price30m <= -CFG.dumpNoReentryPct;
}

async function scanCandidates(fetcher) {
  const pools = await fetchPools(fetcher);
  if (pools === null) return null;
  const dlmmSol = pools.filter((c) =>
    c.poolType === "dlmm" && c.pairSol && !c.stable);
  // Enrich Jupiter hanya yang lolos gate pool, hemat request.
  const prelim = dlmmSol.filter((c) => gateRejects(c).length === 0);
  for (const c of prelim.slice(0, 20)) await enrichJupiter(c, fetcher);
  const evaluated = dlmmSol.map((c) => ({ c, rejects: gateRejects(c) }));
  const passed = evaluated.filter((e) => e.rejects.length === 0)
    .map((e) => e.c)
    .sort((a, b) => b.feeRatioPct - a.feeRatioPct);
  return { scanned: pools.length, dlmmSol: dlmmSol.length, evaluated, passed };
}

function nearestRejects(evaluated) {
  const byGate = new Map();
  for (const e of evaluated) {
    if (e.rejects.length !== 1) continue;
    const gate = e.rejects[0].split(" ")[0];
    if (!byGate.has(gate)) byGate.set(gate, e);
  }
  return [...byGate.values()].slice(0, 8)
    .map((e) => (e.c.symbol || "?") + ": " + e.rejects[0] +
      " (fee " + (e.c.feeRatioPct?.toFixed(3) ?? "?") +
      "%, aTVL $" + Math.round(e.c.activeTvl || 0) +
      ", mcap $" + Math.round(e.c.mcap || 0) +
      ", vol " + (e.c.volatility30m?.toFixed(2) ?? "?") + ")");
}

export async function tick(nowMs = Date.now(), fetcher = fetchJson) {
  const state = loadState(nowMs);
  state.ticks++;
  const log = [];
  const scan = await scanCandidates(fetcher);
  if (scan === null) {
    log.push("scan gagal: discovery tidak menjawab, tick dilewati");
    saveState(state);
    return { state, log };
  }
  const byPool = new Map(scan.evaluated.map((e) => [e.c.pool, e.c]));
  for (const c of byPool.values()) recordPrice(state, c, nowMs);
  state.lastScan = {
    atMs: nowMs, scanned: scan.scanned, dlmmSol: scan.dlmmSol,
    passed: scan.passed.length,
    passedSymbols: scan.passed.map((c) => c.symbol),
  };

  // Update posisi terbuka: harga pool sama, fee accrual, exit.
  const stillOpen = [];
  for (const pos of state.positions) {
    let snap = byPool.get(pos.pool);
    if (!snap) {
      try { snap = await fetchPoolByAddress(pos.pool, fetcher); }
      catch { snap = null; }
    }
    if (!snap || snap.priceSol === null) {
      pos.staleTicks = (pos.staleTicks || 0) + 1;
      log.push(pos.symbol + ": harga pool tidak terbaca, posisi ditahan");
      stillOpen.push(pos);
      continue;
    }
    const q = snap.priceSol / pos.entryPriceSol;
    const dtMin = Math.min(
      (nowMs - pos.lastTickMs) / 60000, CFG.maxAccrualMin);
    const fee = feeAccrual(pos.depositSol, snap.feeRatioPct, dtMin,
      q, pos.bins, pos.binStep, pos.flipped ? "ask" : pos.strategy);
    pos.feeWholeSol += fee.whole;
    const binFee = feeAccrualBin(pos, snap, dtMin, q);
    pos.feeActiveBinSol += binFee !== null ? binFee : fee.activeBin;
    pos.feeModel = binFee !== null ? "bin-datapi" : "kalibrasi";
    pos.lastTickMs = nowMs;
    pos.lastQ = q;
    pos.lastFeeRatioPct = snap.feeRatioPct;
    if (snap.feeRatioPct !== null && snap.feeRatioPct < CFG.feeDeadPct)
      pos.feeDeadStreak = (pos.feeDeadStreak || 0) + 1;
    else pos.feeDeadStreak = 0;
    const qMaxPos = pos.flipped ? Math.pow(1 + pos.binStep / 10000, pos.bins)
      : pos.strategy === "spot_two"
        ? Math.pow(1 + pos.binStep / 10000, Math.floor(pos.bins / 2)) : 1;
    if (q >= qMaxPos) pos.oorAboveSinceMs = pos.oorAboveSinceMs || nowMs;
    else pos.oorAboveSinceMs = null;
    const qBelow = binRelPrice(pos.bins - (pos.strategy === "spot_two" ? Math.floor(pos.bins/2) : 0) - 1, pos.binStep);
    if (q < qBelow) pos.oorBelowSinceMs = pos.oorBelowSinceMs || nowMs;
    else pos.oorBelowSinceMs = null;
    if (pos.strategy === "ba_flip" && !pos.flipped && q <= 0.85 &&
        positionPnl(pos, q).netPct > CFG.stopLossPct) {
      const before = positionPnl(pos, q);
      pos.depositSol = Math.max(0.01, before.priceValue + pos.feeActiveBinSol - CFG.closeCostSol - CFG.openCostSol);
      pos.entryPriceSol = snap.priceSol;
      pos.feeWholeSol = 0; pos.feeActiveBinSol = 0;
      pos.flipped = true; pos.peakPnlPct = -Infinity;
      // Ask murni di atas harga flip sampai sekitar harga entry awal
      // (+17,6% dari -15%), bukan spot dua sisi.
      pos.bins = Math.max(10, Math.min(69,
        Math.ceil(Math.log(1 / 0.85) / Math.log(1 + pos.binStep / 10000))));
      pos.oorAboveSinceMs = null; pos.oorBelowSinceMs = null;
      log.push("FLIP ba_flip " + pos.symbol + " terisi di support, jadi ask di atas, deposit " + pos.depositSol.toFixed(4) + " SOL");
      stillOpen.push(pos); continue;
    }
    const oorMs = Math.max(pos.oorAboveSinceMs ? nowMs - pos.oorAboveSinceMs : 0,
      pos.oorBelowSinceMs ? nowMs - pos.oorBelowSinceMs : 0);
    const hybridMove = pos.strategy === "hybrid_reb" && (q >= 1.10 || q <= 0.90);
    if (positionPnl(pos, q).netPct > CFG.stopLossPct &&
        (hybridMove || oorMs >= CFG.rebalanceAfterMin * 60000) &&
        (pos.rebalances || 0) < (pos.strategy === "hybrid_reb" ? 4 : CFG.rebalanceMax) &&
        snap.feeRatioPct !== null && snap.feeRatioPct >= CFG.rebalanceFeeMinPct) {
      const before = positionPnl(pos, q);
      pos.depositSol = Math.max(0.01, before.priceValue + pos.feeActiveBinSol - CFG.closeCostSol - CFG.openCostSol);
      pos.entryPriceSol = snap.priceSol;
      pos.feeWholeSol = 0; pos.feeActiveBinSol = 0;
      pos.oorAboveSinceMs = null; pos.oorBelowSinceMs = null;
      pos.rebalances = (pos.rebalances || 0) + 1;
      pos.peakPnlPct = -Infinity;
      log.push("REBALANCE " + pos.strategy + " " + pos.symbol + " ke-" + pos.rebalances + ", deposit baru " + pos.depositSol.toFixed(4) + " SOL");
      stillOpen.push(pos); continue;
    }
    const pnl = positionPnl(pos, q);
    pos.peakPnlPct = Math.max(pos.peakPnlPct || -Infinity, pnl.netPct);
    const holdMin = (nowMs - pos.openedAtMs) / 60000;
    if (holdMin >= CFG.timestopReviewMin && !pos.timestopExtended &&
        pnl.netPct > 0 && snap.feeRatioPct !== null &&
        snap.feeRatioPct >= CFG.timestopExtendFeePct) {
      pos.timestopExtended = true;
      log.push(pos.symbol + ": timestop 120 lolos perpanjangan ke 240");
    }
    const reason = state.stopped ? "total-stop" :
      exitReason(pos, { q, feeRatioPct: snap.feeRatioPct }, nowMs);
    if (!reason) { stillOpen.push(pos); continue; }
    const proceeds = pnl.priceValue + pos.feeActiveBinSol -
      CFG.closeCostSol - pnl.swapCost;
    state.cashSol += proceeds;
    const close = {
      symbol: pos.symbol, token: pos.token, pool: pos.pool, strategy: pos.strategy,
      openedAtMs: pos.openedAtMs, closedAtMs: nowMs,
      holdMin: Math.round(holdMin * 10) / 10, reason,
      depositSol: pos.depositSol, bins: pos.bins, binStep: pos.binStep,
      entryFeeRatioPct: pos.entryFeeRatioPct,
      entryActiveTvl: pos.entryActiveTvl, entryMcap: pos.entryMcap,
      entryVolatility: pos.entryVolatility,
      exitQ: q,
      pricePnlSol: pnl.pricePnlSol,
      feeActiveBinSol: pos.feeActiveBinSol,
      feeWholeSol: pos.feeWholeSol,
      costsSol: CFG.openCostSol + CFG.closeCostSol + pnl.swapCost,
      netSol: pnl.netSol, netPct: pnl.netPct,
      netWholeSol: pnl.netWholeSol, netWholePct: pnl.netWholePct,
    };
    state.closes.push(close);
    const dump = dumpLastHour(state, snap, nowMs);
    state.cooldowns[pos.pool] = {
      untilMs: nowMs + (dump ? CFG.dumpNoReentryMin
        : CFG.reentryCooldownMin) * 60000,
      lastCloseNetPct: pnl.netPct, dump,
    };
    log.push("CLOSE " + pos.symbol + " " + reason + " net " +
      pnl.netPct.toFixed(2) + "% (harga " +
      pnl.pricePnlSol.toFixed(4) + " SOL, fee aktif " +
      pos.feeActiveBinSol.toFixed(4) + ", fee whole " +
      pos.feeWholeSol.toFixed(4) + ")");
  }
  state.positions = stillOpen;

  const equity = state.cashSol + state.positions.reduce((sum, pos) => {
    const pnl = positionPnl(pos, pos.lastQ ?? 1);
    return sum + pnl.priceValue + pos.feeActiveBinSol;
  }, 0);
  if (!state.stopped && equity <= CFG.totalStopSol) {
    state.stopped = "total-stop equity " + equity.toFixed(3) + " SOL";
    log.push("TOTAL STOP: equity " + equity.toFixed(3) + " SOL");
  }
  // Verdict hanya menghentikan entry baru. Posisi terbuka tetap
  // ditutup oleh aturan exit-nya sendiri, bukan ditutup paksa
  // berlabel total-stop pada tick berikutnya.
  if (!state.entriesStopped &&
      verdictReached(state.closes, state.startedAtMs, nowMs)) {
    state.entriesStopped = true;
    state.verdictNote = "verdict tercapai (" + state.closes.length +
      " close, " + CFG.verdictClosesPerStrategy +
      " per strategi atau " + CFG.verdictDays +
      " hari), entry baru berhenti, posisi terbuka close alami";
    log.push(state.verdictNote);
  }

  // Entry baru.
  if (!state.stopped && !state.entriesStopped) {
    for (const c of scan.passed) {
      if (state.positions.length >= CFG.maxPositions) break;
      if (state.positions.some((p) => p.pool === c.pool || p.token === c.token)) continue;
      if (state.cashSol < STRATEGIES.length * (CFG.positionSol + CFG.openCostSol)) break;
      const cd = state.cooldowns[c.pool];
      if (cd && nowMs < cd.untilMs) continue;
      if (cd && cd.lastCloseNetPct <= 0 &&
          nowMs - cd.untilMs < CFG.reentryCooldownMin * 60000) {
        // Close sebelumnya rugi: tunggu satu cooldown lagi.
        continue;
      }
      if (dumpLastHour(state, c, nowMs)) {
        state.cooldowns[c.pool] = {
          untilMs: nowMs + CFG.dumpNoReentryMin * 60000,
          lastCloseNetPct: cd?.lastCloseNetPct ?? null, dump: true,
        };
        log.push("SKIP " + c.symbol + ": dump >= " +
          CFG.dumpNoReentryPct + "%/jam, no-reentry");
        continue;
      }
      for (const strategy of STRATEGIES) {
      if (state.positions.length >= CFG.maxPositions) break;
      if (state.cashSol < CFG.positionSol + CFG.openCostSol) break;
      state.cashSol -= CFG.positionSol + CFG.openCostSol;
      const pos = { strategy, subId: c.pool.slice(0, 8),
        symbol: c.symbol, token: c.token, pool: c.pool,
        depositSol: CFG.positionSol, initialDepositSol: CFG.positionSol,
        bins: strategy === "spot30" || strategy === "ba_flip" || strategy === "hybrid_reb" ? Math.max(10, Math.min(69, Math.ceil(Math.log(0.7) / Math.log(1 - c.binStep / 10000)))) : binsBelow(c.volatility30m), binStep: c.binStep, entryPrice30m: c.price30m,
        entryPriceSol: c.priceSol, openedAtMs: nowMs, lastTickMs: nowMs,
        entryFeeRatioPct: c.feeRatioPct, entryActiveTvl: c.activeTvl,
        entryMcap: c.mcap, entryVolatility: c.volatility30m,
        feeWholeSol: 0, feeActiveBinSol: 0, feeDeadStreak: 0,
        oorAboveSinceMs: null, oorBelowSinceMs: null, rebalances: 0, peakPnlPct: -Infinity,
        timestopExtended: false, lastQ: 1, lastFeeRatioPct: c.feeRatioPct,
      };
      state.positions.push(pos);
      log.push("OPEN " + strategy + " " + c.symbol + " " + CFG.positionSol +
        " SOL, fee/aTVL " + c.feeRatioPct.toFixed(3) +
        "%, aTVL $" + Math.round(c.activeTvl) + ", mcap $" +
        Math.round(c.mcap) + ", vol " + c.volatility30m.toFixed(2) +
        ", bins " + pos.bins + " step " + c.binStep);
      }
    }
  }
  saveState(state);
  return { state, log, scan };
}

// --------------------------------------------------------------- dry-run
export async function dryRun(fetcher = fetchJson) {
  const scan = await scanCandidates(fetcher);
  if (scan === null) return "scan gagal: discovery tidak menjawab";
  const gateCounts = new Map();
  for (const e of scan.evaluated)
    for (const r of e.rejects) {
      const g = r.split(" ")[0];
      gateCounts.set(g, (gateCounts.get(g) || 0) + 1);
    }
  const lines = [
    "PAPER dry-run fee-harvester",
    "discan: " + scan.scanned + " pool, DLMM token/SOL: " + scan.dlmmSol,
    "lolos gate: " + scan.passed.length,
    ...scan.passed.map((c) => "  LOLOS " + c.symbol +
      " fee/aTVL " + c.feeRatioPct.toFixed(3) + "%, aTVL $" +
      Math.round(c.activeTvl) + ", mcap $" + Math.round(c.mcap) +
      ", vol " + c.volatility30m.toFixed(2) + ", vol30 $" +
      Math.round(c.vol30m) + ", swap30 " + c.swap30m +
      ", bots " + (c.botsPct === null ? "?" : c.botsPct.toFixed(1) + "%")),
    "penolakan per gate: " + [...gateCounts.entries()]
      .map(([g, n]) => g + "=" + n).join(", "),
    "penolakan terdekat (gagal satu gate):",
    ...nearestRejects(scan.evaluated).map((s) => "  " + s),
  ];
  return lines.join("\n");
}

// --------------------------------------------------------------- miniapp
const esc = (s) => String(s ?? "").replace(/[&<>"']/g,
  (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;",
    '"': "&quot;", "'": "&#39;" }[ch]));
export function dashboardHtml(state, nowMs = Date.now(), livePrices = new Map()) {
  const st = stats(state.closes, state.startedAtMs, nowMs);
  const equity = state.cashSol + state.positions.reduce((sum, pos) => {
    const pnl = positionPnl(pos, pos.lastQ ?? 1);
    return sum + pnl.priceValue + pos.feeActiveBinSol;
  }, 0);
  const fmt = (v, d = 2) => v === null || v === undefined
    ? "—" : Number(v).toFixed(d);
  const sign = (v, d = 2) => (v > 0 ? "+" : "") + fmt(v, d);
  const cls = (v) => v > 0 ? "pos" : v < 0 ? "neg" : "";
  const pnlSol = equity - CFG.initialSol;
  const pnlPct = pnlSol / CFG.initialSol * 100;
  const stratRows = STRATEGIES.map((stg) => {
    const a = stats(state.closes.filter((c) => c.strategy === stg), state.startedAtMs, nowMs);
    const open = state.positions.filter((p) => p.strategy === stg).length;
    const bar = Math.min(100, Math.abs(a.meanPct || 0) * 20);
    return "<tr><td class=mono>" + stg + "</td><td>" + open + "</td><td>" + a.closes +
      "</td><td>" + fmt(a.winRatePct, 1) + "%</td><td class=" + cls(a.meanPct) + ">" +
      sign(a.meanPct, 3) + "%</td><td>" + fmt(a.profitFactor) + "</td><td class=" +
      cls(a.worstPct) + ">" + sign(a.worstPct) + "%</td>" +
      "<td class=barcell><div class=bar><div class='fill " + (a.meanPct >= 0 ? "up" : "down") +
      "' style='width:" + bar + "%'></div></div></td></tr>";
  }).join("");
  const subs = new Map();
  for (const pos of state.positions) {
    const key = pos.pool;
    if (!subs.has(key)) subs.set(key, []);
    subs.get(key).push(pos);
  }
  const posRows = [...subs.values()].map((group) => {
    const first = group[0];
    const live = livePrices.get(first.pool);
    const q = live ? live / first.entryPriceSol : (first.lastQ ?? 1);
    const px = (v) => v ? Number(v).toExponential(3) : "—";
    const avgPnl = group.reduce((sum, pos) => sum + positionPnl(pos, q).netPct, 0) / group.length;
    const rows = group.map((pos) => {
      const pnl = positionPnl(pos, q);
      return "<tr><td class=mono>" + esc(pos.strategy) + "</td><td>" + fmt(pos.depositSol) +
        " SOL</td><td class=" + cls(pnl.netPct) + ">" + sign(pnl.netPct) +
        "%</td><td>" + fmt(pos.feeActiveBinSol, 4) + " SOL</td><td>" +
        (pos.rebalances || 0) + "</td></tr>";
    }).join("");
    return "<details class=sub><summary><b>" + esc(first.symbol) + "</b>" +
      "<span class=muted>" + group.length + " strategi · umur " +
      fmt((nowMs - first.openedAtMs) / 60000, 0) + " mnt · entry " + px(first.entryPriceSol) +
      " · live " + px(live) + "</span><span class='" + cls(q - 1) + "'>" + sign((q - 1) * 100) +
      "%</span><span class='" + cls(avgPnl) + "'>avg " + sign(avgPnl) + "%</span></summary>" +
      "<table><tr><th>Strategi</th><th>Deposit</th><th>PnL live</th><th>Fee</th><th>Rebalance</th></tr>" +
      rows + "</table></details>";
  }).join("");
  const closeRows = state.closes.slice(-15).reverse().map((c) =>
    "<tr><td><b>" + esc(c.symbol) + "</b></td><td class=mono>" + esc(c.strategy || "-") +
    "</td><td>" + esc(c.reason) + "</td><td>" + fmt(c.holdMin, 0) +
    " mnt</td><td class=" + cls(c.netPct) + ">" + sign(c.netPct) + "%</td><td class=" +
    cls(c.pricePnlSol) + ">" + sign(c.pricePnlSol, 4) + "</td><td class=pos>+" +
    fmt(c.feeActiveBinSol, 4) + "</td><td class=neg>-" + fmt(c.costsSol, 4) +
    "</td></tr>").join("");
  const kpi = (label, value, sub, c) =>
    "<div class=kpi><div class=klabel>" + label + "</div><div class='kval " + (c || "") +
    "'>" + value + "</div><div class=ksub>" + sub + "</div></div>";
  return "<!doctype html><html lang=\"id\"><head><meta charset=\"utf-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
    "<meta http-equiv=\"refresh\" content=\"15\">" +
    "<title>Fee Harvester — Dashboard PAPER</title><style>" +
    "*{box-sizing:border-box}body{font-family:Inter,system-ui,-apple-system,'Segoe UI',sans-serif;margin:0;color:#e8ecf6;background:radial-gradient(900px 500px at 15% -5%,#1c2a52 0%,transparent 60%),radial-gradient(800px 450px at 90% 0%,#123a34 0%,transparent 55%),#070a12;min-height:100vh}" +
    ".wrap{max-width:1080px;margin:0 auto;padding:26px 16px 44px}" +
    "header{display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:12px;margin-bottom:20px}" +
    "h1{font-size:26px;margin:0;font-weight:800;letter-spacing:.2px}h1 span{background:linear-gradient(90deg,#f5b301,#ff8a00);-webkit-background-clip:text;background-clip:text;color:transparent}" +
    ".badge{background:linear-gradient(90deg,#f5b301,#ff8a00);color:#141414;font-weight:800;padding:6px 14px;border-radius:999px;font-size:11px;letter-spacing:1.5px;box-shadow:0 4px 18px rgba(245,179,1,.35)}" +
    ".sub{color:#8b96b5;font-size:13px;margin-top:5px}" +
    ".kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:18px}" +
    ".kpi{background:linear-gradient(160deg,rgba(255,255,255,.055),rgba(255,255,255,.015));border:1px solid rgba(255,255,255,.09);border-radius:16px;padding:15px 16px;backdrop-filter:blur(8px)}" +
    ".klabel{color:#8b96b5;font-size:10px;text-transform:uppercase;letter-spacing:1.4px;font-weight:700}" +
    ".kval{font-size:23px;font-weight:800;margin:7px 0 3px;letter-spacing:-.3px}.ksub{color:#8b96b5;font-size:12px}" +
    ".pos{color:#34d399}.neg{color:#fb7185}" +
    "section{background:linear-gradient(160deg,rgba(255,255,255,.045),rgba(255,255,255,.012));border:1px solid rgba(255,255,255,.09);border-radius:18px;padding:18px;margin-bottom:18px;overflow-x:auto;backdrop-filter:blur(8px)}" +
    "h2{font-size:14px;margin:0 0 14px;letter-spacing:1.2px;text-transform:uppercase;color:#c7d0e8}" +
    "table{border-collapse:collapse;width:100%;font-size:13px}" +
    "th{color:#7c87a6;text-align:left;font-weight:700;font-size:11px;text-transform:uppercase;letter-spacing:.8px;padding:8px;border-bottom:1px solid rgba(255,255,255,.1)}" +
    "td{padding:9px 8px;border-bottom:1px solid rgba(255,255,255,.05)}tr:last-child td{border-bottom:none}" +
    ".mono{font-family:ui-monospace,'SF Mono',monospace;color:#a5b8f3}" +
    ".bar{background:rgba(255,255,255,.08);border-radius:6px;height:8px;width:90px;overflow:hidden}" +
    ".fill{height:100%;border-radius:6px}.fill.up{background:linear-gradient(90deg,#059669,#34d399)}.fill.down{background:linear-gradient(90deg,#e11d48,#fb7185)}" +
    ".empty{color:#8b96b5;padding:10px 8px}.muted{color:#8b96b5;font-size:12px}" +
    ".sub{border:1px solid rgba(255,255,255,.09);border-radius:14px;padding:13px 15px;margin-bottom:10px;background:rgba(10,14,24,.55)}" +
    ".sub summary{cursor:pointer;display:flex;gap:14px;align-items:center;flex-wrap:wrap;font-size:15px;list-style:none}" +
    ".sub summary::-webkit-details-marker{display:none}" +
    ".sub summary::before{content:'›';color:#f5b301;font-weight:800;transition:transform .15s}" +
    ".sub[open] summary::before{transform:rotate(90deg)}" +
    "footer{color:#5c6884;font-size:12px;text-align:center;margin-top:10px}" +
    "@media(max-width:640px){.kval{font-size:19px}h1{font-size:22px}table{font-size:12px}td,th{padding:7px 5px}}" +
"</style></head><body><div class=wrap>" +
    "<header><div><h1>Fee Harvester <span>DLMM</span></h1>" +
    "<div class=sub>Multi-strategy paper trading · Meteora DLMM · fee simulasi bin datapi Meteora · harga live, refresh 15 detik</div></div>" +
    "<div class=badge>PAPER — TANPA UANG</div></header>" +
    (state.stopped ? "<section class=neg><b>STOP:</b> " + esc(state.stopped) + "</section>" : "") +
    (state.verdictNote ? "<section><b>VERDICT:</b> " + esc(state.verdictNote) + "</section>" : "") +
    "<div class=kpis>" +
    kpi("Equity", fmt(equity, 3) + " SOL", "modal " + fmt(CFG.initialSol) + " SOL") +
    kpi("PnL", sign(pnlSol, 3) + " SOL", sign(pnlPct) + "% dari modal", cls(pnlSol)) +
    kpi("Kas", fmt(state.cashSol, 3) + " SOL", "siap deploy") +
    kpi("Posisi terbuka", state.positions.length + "/" + CFG.maxPositions, STRATEGIES.length + " strategi paralel") +
    kpi("Close", st.closes, "pace " + fmt(st.pacePerDay, 1) + "/hari") +
    kpi("Winrate", fmt(st.winRatePct, 1) + "%", "mean " + sign(st.meanPct, 3) + "%/trade", cls(st.meanPct)) +
    kpi("Profit factor", fmt(st.profitFactor), "worst " + sign(st.worstPct) + "%") +
    kpi("Scan terakhir", state.lastScan ? state.lastScan.passed + " lolos" : "—",
      state.lastScan ? state.lastScan.scanned + " pool · " + esc(state.lastScan.passedSymbols.join(", ") || "tidak ada") : "belum ada") +
    "</div>" +
    "<section><h2>Performa per strategi</h2><table><tr><th>Strategi</th><th>Open</th><th>Close</th><th>Winrate</th><th>Mean</th><th>PF</th><th>Worst</th><th></th></tr>" +
    stratRows + "</table></section>" +
    "<section><h2>Posisi terbuka per sub pool</h2>" + (posRows ||
      "<div class=empty>Tidak ada posisi terbuka. Menunggu kandidat lolos gate.</div>") + "</section>" +
    "<section><h2>Close terakhir</h2>" + (closeRows
      ? "<table><tr><th>Token</th><th>Strategi</th><th>Alasan</th><th>Hold</th><th>Net</th><th>Harga (SOL)</th><th>Fee (SOL)</th><th>Biaya (SOL)</th></tr>" + closeRows + "</table>"
      : "<div class=empty>Belum ada close.</div>") + "</section>" +
    "<footer>Paper trading untuk verdict strategi. Bukan uang sungguhan, bukan jaminan profit.</footer>" +
    "</div></body></html>";
}
function serve() {
  const server = http.createServer(async (req, res) => {
    const state = loadState(Date.now());
    const livePrices = new Map();
    await Promise.all([...new Set(state.positions.map((p) => p.pool))].map(async (pool) => {
      try {
        const snap = await fetchPoolByAddress(pool);
        if (snap && snap.priceSol) livePrices.set(pool, snap.priceSol);
      } catch {}
    }));
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(dashboardHtml(state, Date.now(), livePrices));
  });
  server.listen(CFG.port, () =>
    console.log("fee-harvester PAPER miniapp port " + CFG.port));
}

// -------------------------------------------------------------- self-test
export function selfTest() {
  let pass = 0, fail = 0;
  const eq = (name, got, want) => {
    const ok = typeof want === "number"
      ? Math.abs(got - want) < 1e-9 : got === want;
    if (ok) pass++; else { fail++; console.log("FAIL", name, got, want); }
  };
  const ok = (name, cond) => eq(name, Boolean(cond), true);
  const good = {
    poolType: "dlmm", pairSol: true, stable: false, feeRatioPct: 1.2, holders: 1000, price30m: 0,
    activeTvl: 10000, mcap: 500000, volatility30m: 4.5, vol30m: 8000,
    swap30m: 100, priceSol: 0.001, binStep: 100,
    mintAuthority: false, freezeAuthority: false, botsPct: 10,
  };
  eq("gate lolos", gateRejects(good).length, 0);
  ok("fee rendah ditolak",
    gateRejects({ ...good, feeRatioPct: 0.39 }).length > 0);
  ok("fee hilang ditolak",
    gateRejects({ ...good, feeRatioPct: null }).length > 0);
  ok("tvl besar ditolak",
    gateRejects({ ...good, activeTvl: 50000 }).length > 0);
  ok("mcap besar ditolak",
    gateRejects({ ...good, mcap: 3000000 }).length > 0);
  ok("authority aktif ditolak",
    gateRejects({ ...good, mintAuthority: true }).length > 0);
  ok("bots tinggi ditolak",
    gateRejects({ ...good, botsPct: 60 }).length > 0);
  ok("stable ditolak", gateRejects({ ...good, stable: true }).length > 0);
  eq("bins clamp bawah", binsBelow(1), CFG.binsMin);
  eq("bins clamp atas", binsBelow(20), CFG.binsMax);
  eq("nilai di harga entry", priceValueFactor(1, 40, 100), 1);
  ok("nilai turun saat harga turun",
    priceValueFactor(0.9, 40, 100) < 1);
  ok("nilai tidak nol di bawah range",
    priceValueFactor(0.5, 40, 100) > 0);
  eq("token factor di atas range", tokenValueFactor(1.05, 40, 100), 0);
  eq("ask di harga flip", priceValueFactor(1, 21, 80, "ask"), 1);
  ok("ask naik terbatas saat rebound",
    priceValueFactor(1.176, 21, 80, "ask") > 1 &&
    priceValueFactor(1.176, 21, 80, "ask") < 1.176);
  ok("ask turun penuh saat harga jatuh",
    Math.abs(priceValueFactor(0.9, 21, 80, "ask") - 0.9) < 1e-9);
  eq("fee ask jalan di atas harga flip",
    feeAccrual(1, 1, 30, 1.05, 21, 80, "ask").whole, 0.01);
  eq("fee ask nol di bawah harga flip",
    feeAccrual(1, 1, 30, 0.95, 21, 80, "ask").whole, 0);
  const flippedPos = { depositSol: 0.70, initialDepositSol: 0.75,
    bins: 21, binStep: 80, strategy: "ba_flip", flipped: true,
    feeWholeSol: 0, feeActiveBinSol: 0 };
  ok("net flip dihitung dari deposit awal",
    positionPnl(flippedPos, 1).netPct < -6);
  const fee = feeAccrual(1.5, 0.6, 30, 0.99, 40, 100);
  eq("fee whole 30mnt", fee.whole, 1.5 * 0.006);
  ok("fee kalibrasi lebih kecil", fee.activeBin < fee.whole);
  ok("fee kalibrasi positif in-range", fee.activeBin > 0);
  eq("fee nol OOR atas", feeAccrual(1.5, 0.6, 30, 1.05, 40, 100).whole, 0);
  const pos = {
    depositSol: 1.5, bins: 40, binStep: 100, openedAtMs: 0,
    feeWholeSol: 0, feeActiveBinSol: 0, peakPnlPct: 0,
    feeDeadStreak: 0, oorAboveSinceMs: null, timestopExtended: false,
  };
  eq("belum exit", exitReason(pos, { q: 1, feeRatioPct: 0.8 }, 600000), null);
  eq("timestop 120 rugi",
    exitReason(pos, { q: 0.99, feeRatioPct: 0.8 }, 121 * 60000),
    "timestop-120");
  eq("maks hold",
    exitReason({ ...pos, timestopExtended: true },
      { q: 1, feeRatioPct: 0.8 }, 241 * 60000), "maks-hold");
  eq("fee mati",
    exitReason({ ...pos, feeDeadStreak: 2 },
      { q: 1, feeRatioPct: 0.1 }, 30 * 60000), "fee-mati");
  eq("stop loss",
    exitReason(pos, { q: 0.6, feeRatioPct: 0.8 }, 30 * 60000),
    "stop-loss");
  eq("trailing arm +2% lalu drop 1%",
    exitReason({ ...pos, peakPnlPct: 2.5 }, { q: 1, feeRatioPct: 0.8 },
      30 * 60000),
    "trailing-tp");
  eq("peak di bawah arm belum trailing",
    exitReason({ ...pos, peakPnlPct: 1.9 }, { q: 1, feeRatioPct: 0.8 },
      30 * 60000),
    null);
  const st = stats([{ netPct: 2 }, { netPct: -1 }, { netPct: 1 }], 0, 86400000);
  eq("stats mean", st.meanPct, 2 / 3);
  eq("stats PF", st.profitFactor, 3);
  const pool = meteoraPool({
    pool_address: "PoolX", pool_type: "dlmm", tvl: 12000,
    active_tvl: 10000, fee_active_tvl_ratio: 0.8, volume: 9000,
    swap_count: 120, volatility: 4.5, pool_price_change_pct: -5,
    dlmm_params: { bin_step: 100 },
    token_x: { address: "TokenMint1111111111111111111111111111111111",
      symbol: "ABC", price: 0.06, market_cap: 500000,
      has_mint_authority: false, has_freeze_authority: false },
    token_y: { address: SOL_MINT, symbol: "SOL", price: 60 },
  });
  eq("meteora fee ratio", pool.feeRatioPct, 0.8);
  eq("meteora harga SOL", pool.priceSol, 0.001);
  const closes14 = STRATEGIES.flatMap((s) =>
    Array.from({ length: 14 }, () => ({ strategy: s, netPct: 0 })));
  eq("98 close total belum verdict", verdictReached(closes14, 0, 86400000), false);
  const closes30 = STRATEGIES.flatMap((s) =>
    Array.from({ length: CFG.verdictClosesPerStrategy },
      () => ({ strategy: s, netPct: 0 })));
  eq("30 close per strategi verdict", verdictReached(closes30, 0, 86400000), true);
  eq("batas hari verdict", verdictReached([], 0, CFG.verdictDays * 86400000), true);
  ok("dashboard PAPER", dashboardHtml(freshState(0), 0).includes("PAPER"));
  console.log("self-test: " + pass + " lulus, " + fail + " gagal");
  return fail === 0;
}

// ------------------------------------------------------------------- main
const isMain = process.argv[1] &&
  (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) ||
    path.basename(process.argv[1]) === "bot.mjs" ||
    process.env.pm_id !== undefined);
if (isMain) {
  const arg = process.argv[2] || "--tick";
  if (arg === "--self-test") process.exit(selfTest() ? 0 : 1);
  else if (arg === "--dry-run") console.log(await dryRun());
  else if (arg === "--serve") serve();
  else if (arg === "--tick") {
    const { log } = await tick();
    for (const line of log) console.log(new Date().toISOString(), line);
    if (!log.length) console.log(new Date().toISOString(), "tick ok, tanpa aksi");
  } else {
    console.error("pakai: node bot.mjs --tick|--dry-run|--self-test|--serve");
    process.exit(2);
  }
}
