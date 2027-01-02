// Paste into a standalone Google Apps Script project using the V8 runtime.
// Keep runPaperTrader() as the FIRST function in this file so Apps Script's Run button
// and new Triggers default to it automatically.
//
// Required Script Properties (set manually):
//   SUPABASE_URL, SUPABASE_SECRET_KEY, OPENROUTER_API_KEY
//   (COINGECKO_DEMO_API_KEY is no longer required for BTC-only swing trading.)
//
// Managed Script Properties (written automatically by GAS):
//   FLAT_SKIP_UNTIL         - epoch ms of current 15m candle end while flat; lets 1m triggers exit
//                             locally in <0.5s with 0 API calls on the 14 in-between minutes.
//   HOLDING_STATE           - JSON snapshot of the open BTC_IDR position (including locked 4h ATR
//                             exit targets and peakRawPct) until the current 15m candle end; lets
//                             1m triggers check Tokocrypto BTC_IDR bid depth with 0 Supabase & 0
//                             Gemini calls on quiet mid-15m minutes. Any TP/SL trigger ALWAYS
//                             re-verifies against live Supabase before writing a SELL.
//   GATE_12H_CACHE          - Cached Gemini decision for the latest closed 12h BTCUSDT candle so
//                             the 12h macro gate only calls Gemini twice per day (00:00 & 12:00 UTC).
//   TOKOCRYPTO_BTC_IDR_INFO - 6-hour cached Tokocrypto BTC_IDR lot/notional rules.
//   USD_IDR_FX_CACHE        - 1-hour cached USD/IDR rate (used ONLY if Tokocrypto depth is unreachable).
//
// Trigger & execution architecture (set manually in Apps Script -> Triggers: Every 1 minute):
//   - Flat (asset == 0): runs once per 15m candle (in-between 14 mins skip via FLAT_SKIP_UNTIL).
//     1) Checks the closed 12h macro gate (cached 12h). If 12h BUY < 70%, stands down immediately
//        with 0 entry Gemini calls.
//     2) If 12h BUY >= 70%, computes dynamic required entry threshold sliding linearly from
//        session.probability_threshold (75%) down to -5% (70%) as 12h rises from 70% to 80%.
//     3) Scores 1h (weight 2/3) on Binance BTCUSDT; applies upper-bound pruning; scores 15m
//        (weight 1/3) only if blended score can mathematically reach requiredEntry.
//     4) On qualifying BUY, computes closed 4h ATR(14)%, locks RAW exit targets
//        TP arm = max(floor, 2.0 * ATR), Trail = max(floor, 1.0 * ATR), SL = max(floor, 1.5 * ATR),
//        and fills by walking Tokocrypto's live BTC_IDR ask orderbook (spread + slippage baked in).
//   - Holding (asset > 0): skips Gemini completely. Every 1m checks live Tokocrypto BTC_IDR bid
//     VWAP (for the exact held BTC size) against locked RAW TP arm, trailing pullback from peak
//     RAW %, and SL. Quiet mid-15m checks do not write DB rows; 15m boundaries log HOLD snapshots;
//     exits write SELL immediately and wait for the next 15m bar before hunting again.
const CONFIG = {
  PAIR_SYMBOL: 'BTC_IDR',
  CANDLE_SYMBOL: 'BTCUSDT',
  BASE_ASSET: 'BTC',
  QUOTE_ASSET: 'IDR',
  TIMEFRAME: '15m',
  PRIMARY_TIMEFRAME: '1h',
  CONFIRM_TIMEFRAME: '15m',
  GATE_TIMEFRAME: '12h',
  ATR_TIMEFRAME: '4h',
  PRIMARY_WEIGHT: 2 / 3,
  CONFIRM_WEIGHT: 1 / 3,
  GATE_MIN: 0.70,
  GATE_MAX: 0.80,
  ENTRY_RELAX_SPAN: 0.05,
  ATR_PERIOD: 14,
  ATR_TP_MULT: 2.0,
  ATR_TRAIL_MULT: 1.0,
  ATR_SL_MULT: 1.5,
  MODEL: '~google/gemini-decision-latest',
  BINANCE_URL: 'https://data-api.binance.vision',
  TOKOCRYPTO_URL: 'https://www.tokocrypto.com',
  FX_URL: 'https://open.er-api.com/v6/latest/USD',
  DEPTH_LIMIT: 20,
  FX_CACHE_MS: 60 * 60 * 1000,
  SYMBOL_CACHE_MS: 6 * 60 * 60 * 1000,
  FALLBACK_HALF_SPREAD: 0.0004, // 0.04% per side (0.08% full spread) if Tokocrypto depth unavailable
  CANDLE_COUNT: 500,
  GATE_CANDLE_COUNT: 351,
  ATR_CANDLE_COUNT: 120,
  MIN_INDICATOR_BARS: 300,
};

// Default Tokocrypto BTC_IDR order rules (refreshed live every 6h from /open/v1/common/symbols).
const DEFAULT_BTC_IDR_RULES = {
  step: '0.00001',
  minQty: '0.00001',
  maxQty: '0.56053679',
  minNotional: '20000',
  maxNotional: '9000000000',
};

const SCALE = BigInt('1' + '0'.repeat(24));
const ZERO = BigInt('0');
const FLAT_SKIP_KEY = 'FLAT_SKIP_UNTIL';
const HOLDING_STATE_KEY = 'HOLDING_STATE';
const GATE_12H_CACHE_KEY = 'GATE_12H_CACHE';
const TOKOCRYPTO_RULES_KEY = 'TOKOCRYPTO_BTC_IDR_INFO';
const USD_IDR_FX_KEY = 'USD_IDR_FX_CACHE';

function runPaperTrader() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  const properties = PropertiesService.getScriptProperties();
  let session = null;
  let candleCloseAt = null;
  let indicators = {};
  let balances = null;
  let answer = null;
  const symbol = CONFIG.PAIR_SYMBOL;
  let holding = false;
  let fallbackModelId = CONFIG.MODEL;
  try {
    // Fast-path 1: flat between 15m boundaries (0 API calls).
    if (shouldSkipFlat(properties)) {
      console.log('Flat skip until ' + new Date(Number(properties.getProperty(FLAT_SKIP_KEY))).toISOString());
      return;
    }

    // Fast-path 2: holding between 15m boundaries (0 Supabase calls, 0 Gemini calls, 1 depth call).
    // If TP/SL fires here, fall through to live Supabase verification before writing any SELL.
    let prefetchedOrderbook = null;
    const cachedHold = readHoldingState(properties);
    if (cachedHold) {
      const book = fetchTokocryptoOrderbook(properties);
      const heldQty = decimal(cachedHold.asset);
      const exitExec = walkBidsForQuantity(book.bids, heldQty, book.bid);
      const cachedPeakRaw = cachedHold.peakRawPct !== null && cachedHold.peakRawPct !== undefined
        ? Number(cachedHold.peakRawPct) : null;
      const cachedPeakNet = cachedHold.peakNetPnlUsdt !== null && cachedHold.peakNetPnlUsdt !== undefined
        ? signedDecimal(cachedHold.peakNetPnlUsdt) : null;
      const check = positionCheck(
        {
          sell_fee_rate: cachedHold.sellFeeRate,
          tpArmRate: Number(cachedHold.tpArmRate),
          trailRate: Number(cachedHold.trailRate),
          slRate: Number(cachedHold.slRate),
        },
        { asset: heldQty },
        { notional_usdt: cachedHold.entryUsdt, fill_price: cachedHold.entryPrice },
        exitExec.vwap,
        cachedPeakRaw,
        cachedPeakNet
      );
      if (!check.trigger) {
        const nextPeakRaw = check.peakRawPercent;
        const nextPeakNet = formatSignedDecimal(check.peakNetPnlUsdt);
        if (cachedPeakRaw === null || nextPeakRaw > cachedPeakRaw ||
            cachedPeakNet === null || check.peakNetPnlUsdt > cachedPeakNet) {
          updateHoldingPeak(properties, cachedHold, nextPeakRaw, nextPeakNet);
        }
        const trailNote = check.trailingArmed
          ? `, trail armed peak ${check.peakRawPercent}% / floor ${check.trailingFloorRawPercent}% raw`
          : '';
        console.log(`${book.observedAt} ${symbol} HOLD (raw ${check.rawPnlPercent}%, net ${check.netPnlPercent}%${trailNote}, 1m cached check)`);
        return;
      }
      prefetchedOrderbook = book;
    }

    const props = readSecrets();
    session = currentSession(props);
    if (!session) throw new Error('No paper-trading session exists');
    if (session.timeframe !== CONFIG.TIMEFRAME) {
      throw new Error(`GAS timeframe (${CONFIG.TIMEFRAME}) differs from current Supabase session (${session.timeframe})`);
    }
    const latest = latestRun(props, session.id);
    if (latest && latest.model_id) fallbackModelId = latest.model_id;
    balances = latest
      ? { cash: decimal(latest.cash_after), asset: decimal(latest.asset_after) }
      : { cash: decimal(session.initial_cash_usdt), asset: ZERO };
    const latestCloseMs = latest ? Date.parse(latest.candle_close_at) : NaN;
    const inCurrentCandle = Number.isFinite(latestCloseMs) && latestCloseMs > Date.now();

    // =========================================================================
    // HOLDING BRANCH: BTC position open -> skip Gemini, check 4h-ATR RAW exits every 1m
    // =========================================================================
    if (balances.asset > ZERO) {
      clearFlatSkipUntil(properties);
      holding = true;
      const entry = latestBuyRun(props, session.id, symbol);
      if (!entry) throw new Error('No opening BUY run found for held position ' + symbol);
      const entryAt = entry.quote_observed_at || entry.candle_close_at;
      const lockedTargets = resolveLockedExitTargets(session, entry);
      const prevPeakRaw = resolvePeakRawPct(properties, session.id, symbol, entryAt, latest);
      const prevPeakNet = resolvePeakNetPnl(properties, session.id, symbol, entryAt, latest);

      if (inCurrentCandle) {
        const book = prefetchedOrderbook || fetchTokocryptoOrderbook(properties);
        const exitExec = walkBidsForQuantity(book.bids, balances.asset, book.bid);
        const check = positionCheck(
          Object.assign({ sell_fee_rate: session.sell_fee_rate }, lockedTargets),
          balances, entry, exitExec.vwap, prevPeakRaw, prevPeakNet
        );
        if (!check.trigger) {
          saveHoldingState(
            properties, session, symbol, entryAt, formatDecimal(balances.asset),
            entry.notional_usdt, entry.fill_price, lockedTargets,
            check.peakRawPercent, formatSignedDecimal(check.peakNetPnlUsdt), latestCloseMs
          );
          console.log(`${book.observedAt} ${symbol} HOLD (raw ${check.rawPnlPercent}%, net ${check.netPnlPercent}%, 1m check)`);
          return;
        }
        const btcUsdt = tryFreshBinancePrice();
        const interval = candleIntervalMs(CONFIG.TIMEFRAME);
        const exitCloseMs = latestCloseMs + 1;
        const exitCloseAt = new Date(exitCloseMs).toISOString();
        const exitIndicators = {
          strategy: 'tokocrypto_btc_swing',
          exit_basis: 'raw_price',
          snapshot_at: book.observedAt,
          candle_open_at: new Date(latestCloseMs - interval).toISOString(),
          last_candle_is_closed: false,
          binance_price_usdt: btcUsdt,
          implied_usdt_idr: btcUsdt ? r4(Number(book.mark) / Number(SCALE) / btcUsdt) : null,
        };
        const active = currentSession(props);
        if (!active || active.id !== session.id) return;
        const result = evaluatePosition(
          session, symbol, exitCloseAt, exitIndicators, balances, entry, lockedTargets,
          book, exitExec, fallbackModelId, prevPeakRaw, prevPeakNet
        );
        insertRun(props, result);
        setFlatSkipUntil(properties, exitCloseMs);
        console.log(`${book.observedAt} ${symbol} ${result.action} (${result.indicators.exit_trigger}, raw ${result.indicators.raw_pnl_percent}%, net ${result.indicators.net_pnl_percent}%, 1m exit)`);
        return;
      }

      // 15m boundary while holding: always record a HOLD or SELL snapshot.
      let bar;
      try {
        bar = latestCandleTime(CONFIG.CANDLE_SYMBOL, CONFIG.TIMEFRAME);
        candleCloseAt = new Date(bar.closeTime + 1).toISOString();
        indicators = {
          strategy: 'tokocrypto_btc_swing',
          exit_basis: 'raw_price',
          snapshot_at: new Date(bar.observedAt).toISOString(),
          candle_open_at: new Date(bar.openTime).toISOString(),
          last_candle_is_closed: bar.closeTime + 1 <= bar.observedAt,
        };
      } catch (error) {
        throw new Error('Could not load the latest Binance candle: ' + error.message);
      }
      if (latest && latestCloseMs >= Date.parse(candleCloseAt)) return;

      let book;
      try {
        book = fetchTokocryptoOrderbook(properties);
      } catch (error) {
        throw stageError('market_data_failed', error);
      }
      const exitExec = walkBidsForQuantity(book.bids, balances.asset, book.bid);
      const btcUsdt = tryFreshBinancePrice();
      indicators.binance_price_usdt = btcUsdt;
      indicators.implied_usdt_idr = btcUsdt ? r4(Number(book.mark) / Number(SCALE) / btcUsdt) : null;

      const active = currentSession(props);
      if (!active || active.id !== session.id) return;

      const result = evaluatePosition(
        session, symbol, candleCloseAt, indicators, balances, entry, lockedTargets,
        book, exitExec, fallbackModelId, prevPeakRaw, prevPeakNet
      );
      insertRun(props, result);
      if (result.asset_after === '0') {
        setFlatSkipUntil(properties, Date.parse(candleCloseAt));
      } else {
        saveHoldingState(
          properties, session, symbol, entryAt, result.asset_after,
          entry.notional_usdt, entry.fill_price, lockedTargets,
          result.indicators.peak_raw_percent, result.indicators.peak_net_pnl_usdt, Date.parse(candleCloseAt)
        );
      }
      console.log(`${candleCloseAt} ${symbol} ${result.action} (raw ${result.indicators.raw_pnl_percent}%, net ${result.indicators.net_pnl_percent}%)` +
        (result.indicators.exit_trigger ? ` [${result.indicators.exit_trigger}]` : ' [holding]'));
      return;
    }

    clearHoldingState(properties);

    // =========================================================================
    // FLAT BRANCH: skip until next 15m candle close
    // =========================================================================
    if (inCurrentCandle) {
      setFlatSkipUntil(properties, latestCloseMs);
      console.log('Already recorded this 15m candle. Next scan starts ' + latest.candle_close_at);
      return;
    }

    // Fetch 15m BTCUSDT snapshot to anchor the candle timestamp.
    let snap15m;
    try {
      snap15m = candleSnapshot(CONFIG.CANDLE_SYMBOL, CONFIG.TIMEFRAME, false);
    } catch (error) {
      throw new Error('Could not load the latest Binance 15m candle: ' + error.message);
    }
    const last15m = snap15m.bars[snap15m.bars.length - 1];
    candleCloseAt = new Date(last15m.closeTime + 1).toISOString();
    const binanceCloseUsdt = last15m.close;
    indicators = {
      strategy: 'tokocrypto_btc_swing',
      exit_basis: 'raw_price',
      position_mode: 'flat',
      snapshot_at: new Date(snap15m.observedAt).toISOString(),
      candle_open_at: new Date(last15m.openTime).toISOString(),
      last_candle_is_closed: last15m.closeTime + 1 <= snap15m.observedAt,
      binance_price_usdt: priceValue(binanceCloseUsdt),
      atr_floor_tp_percent: Number(session.take_profit_percent),
      atr_floor_trail_percent: Number(session.trailing_stop_percent || 0),
      atr_floor_sl_percent: Number(session.stop_loss_percent),
      take_profit_percent: Number(session.take_profit_percent),
      trailing_stop_percent: Number(session.trailing_stop_percent || 0),
      stop_loss_percent: Number(session.stop_loss_percent),
    };
    if (latest && latestCloseMs >= Date.parse(candleCloseAt)) return;

    // Step 1: Closed 12h Macro Gate (cached per closed 12h candle -> max 2 Gemini calls/day).
    let gate12h;
    try {
      gate12h = evaluate12hGate(properties, props);
    } catch (error) {
      throw error.code ? error : stageError('model_failed', error);
    }
    let totalCost = 0;
    let costUnknown = false;
    function addCost(cost) {
      if (cost === null || cost === undefined) costUnknown = true;
      else totalCost += cost;
    }
    addCost(gate12h.fromCache ? 0 : gate12h.cost);

    const p12h = gate12h.buy;
    const baseThreshold = Number(session.probability_threshold);
    indicators.gate_12h_timeframe = CONFIG.GATE_TIMEFRAME;
    indicators.gate_12h_min = CONFIG.GATE_MIN;
    indicators.gate_12h_max = CONFIG.GATE_MAX;
    indicators.gate_12h_close_at = new Date(gate12h.closeTime + 1).toISOString();
    indicators.gate_12h_cached = gate12h.fromCache;
    indicators.buy_probability_12h = r4(p12h);
    indicators.mtf_indicators_12h = gate12h.indicators;

    // Gate closed (< 70%): stand down immediately with 0 entry Gemini calls.
    if (p12h < CONFIG.GATE_MIN - 1e-12) {
      indicators.gate_12h_blocked = true;
      indicators.required_entry_threshold = null;
      let book;
      try {
        book = fetchTokocryptoOrderbook(properties);
      } catch (error) {
        throw stageError('market_data_failed', error);
      }
      indicators.implied_usdt_idr = r4(Number(book.mark) / Number(SCALE) / binanceCloseUsdt);
      const active = currentSession(props);
      if (!active || active.id !== session.id) return;

      const row = {
        session_id: session.id,
        candle_close_at: candleCloseAt,
        symbol: symbol,
        rotation: null,
        model_id: gate12h.model || fallbackModelId,
        openrouter_cost_usd: costUnknown ? null : totalCost,
        indicators: indicators,
        buy_probability: null,
        sell_probability: null,
        selected_signal: null,
        action: 'HOLD',
        market: formatBookMarket(book, null),
        mark_price: formatDecimal(book.mark),
        quote_observed_at: book.observedAt,
        cash_before: formatDecimal(balances.cash),
        asset_before: formatDecimal(balances.asset),
        cash_after: formatDecimal(balances.cash),
        asset_after: formatDecimal(balances.asset),
      };
      insertRun(props, row);
      setFlatSkipUntil(properties, Date.parse(candleCloseAt));
      console.log(`${candleCloseAt} ${symbol} HOLD (12h gate blocked: ${(p12h * 100).toFixed(1)}% < ${(CONFIG.GATE_MIN * 100).toFixed(0)}%${gate12h.fromCache ? ', cached' : ''})`);
      return;
    }

    // Step 2: Gate open (>= 70%) -> compute dynamic entry threshold (75% -> 70% across 12h 70% -> 80%).
    const requiredEntry = dynamicEntryThreshold(baseThreshold, p12h);
    indicators.gate_12h_blocked = false;
    indicators.required_entry_threshold = r4(requiredEntry);

    // Step 3: Fetch 1h candles (primary 2/3) + 4h closed candles (for ATR(14)%) in parallel.
    let snap1h, snap4hClosed;
    try {
      snap1h = candleSnapshot(CONFIG.CANDLE_SYMBOL, CONFIG.PRIMARY_TIMEFRAME, false);
      snap4hClosed = closedCandleSnapshot(CONFIG.CANDLE_SYMBOL, CONFIG.ATR_TIMEFRAME, CONFIG.ATR_CANDLE_COUNT, 30);
    } catch (error) {
      throw stageError('indicator_failed', error);
    }
    let ind1h, ind15m, atr4hPct, atrTargets;
    try {
      if (snap1h.bars.length < CONFIG.MIN_INDICATOR_BARS) {
        throw new Error(`Fewer than ${CONFIG.MIN_INDICATOR_BARS} ${CONFIG.PRIMARY_TIMEFRAME} candles`);
      }
      if (snap15m.bars.length < CONFIG.MIN_INDICATOR_BARS) {
        throw new Error(`Fewer than ${CONFIG.MIN_INDICATOR_BARS} ${CONFIG.CONFIRM_TIMEFRAME} candles`);
      }
      ind1h = technicalPayload(snap1h.bars, CONFIG.CANDLE_SYMBOL, CONFIG.PRIMARY_TIMEFRAME);
      ind15m = technicalPayload(snap15m.bars, CONFIG.CANDLE_SYMBOL, CONFIG.CONFIRM_TIMEFRAME);
      atr4hPct = calculateAtrPercent(snap4hClosed.bars, CONFIG.ATR_PERIOD);
      atrTargets = computeAtrExitTargets(session, atr4hPct);
    } catch (error) {
      throw stageError('indicator_failed', error);
    }

    indicators.atr_4h_percent = r4(atr4hPct);
    indicators.atr_tp_arm_percent = r4(atrTargets.tpArmRate);
    indicators.atr_trail_percent = r4(atrTargets.trailRate);
    indicators.atr_sl_percent = r4(atrTargets.slRate);
    indicators.take_profit_percent = r4(atrTargets.tpArmRate);
    indicators.trailing_stop_percent = r4(atrTargets.trailRate);
    indicators.stop_loss_percent = r4(atrTargets.slRate);

    // Ask Gemini 1h (weight 2/3).
    let primaryAnswer;
    try {
      primaryAnswer = askDecisionModel(props, ind1h);
      addCost(primaryAnswer.cost);
    } catch (error) {
      if (error && error.openrouterCostUsd !== undefined) addCost(error.openrouterCostUsd);
      throw error.code ? error : stageError('model_failed', error);
    }

    // Upper-bound pruning: only call 15m if (2/3 * p1h + 1/3 * 1.0) >= requiredEntry.
    let confirmAnswer = null;
    let mtfChecked = false;
    let mtfSkipReason = null;
    let finalAnswer = primaryAnswer;
    if (shouldConfirmHigherTimeframe(primaryAnswer.buy, requiredEntry)) {
      try {
        confirmAnswer = askDecisionModel(props, ind15m);
        addCost(confirmAnswer.cost);
        finalAnswer = blendDecisionAnswers(primaryAnswer, confirmAnswer);
        mtfChecked = true;
      } catch (error) {
        if (error && error.openrouterCostUsd !== undefined) addCost(error.openrouterCostUsd);
        throw error.code ? error : stageError('model_failed', error);
      }
    } else {
      mtfSkipReason = 'below_primary_floor';
    }

    indicators.mtf_primary_timeframe = CONFIG.PRIMARY_TIMEFRAME;
    indicators.mtf_timeframe = CONFIG.CONFIRM_TIMEFRAME;
    indicators.mtf_weight_primary = r4(CONFIG.PRIMARY_WEIGHT);
    indicators.mtf_weight_confirm = r4(CONFIG.CONFIRM_WEIGHT);
    indicators.buy_probability_1h = r4(primaryAnswer.buy);
    indicators.mtf_checked = mtfChecked;
    indicators.buy_probability_15m = mtfChecked ? r4(confirmAnswer.buy) : null;
    indicators.mtf_indicators = mtfChecked ? ind15m : null;
    if (!mtfChecked && mtfSkipReason) indicators.mtf_skip_reason = mtfSkipReason;
    // Store primary (1h) indicators at top level for the Model Inputs view.
    Object.assign(indicators, ind1h);

    answer = Object.assign({}, finalAnswer, { cost: costUnknown ? null : totalCost });

    // Fetch live Tokocrypto BTC_IDR orderbook + rules after Gemini inference.
    let book, rules;
    try {
      book = fetchTokocryptoOrderbook(properties);
      rules = fetchTokocryptoRules(properties);
    } catch (error) {
      throw stageError('market_data_failed', error);
    }
    indicators.implied_usdt_idr = r4(Number(book.mark) / Number(SCALE) / binanceCloseUsdt);

    const active = currentSession(props);
    if (!active || active.id !== session.id) return;

    const result = buildBuyRun(session, symbol, candleCloseAt, indicators, balances, answer, requiredEntry, book, rules);
    insertRun(props, result);
    if (result.asset_after === '0') {
      setFlatSkipUntil(properties, Date.parse(candleCloseAt));
    } else {
      const entryAt = result.quote_observed_at || result.candle_close_at;
      saveHoldingState(
        properties, session, symbol, entryAt, result.asset_after,
        result.notional_usdt, result.fill_price, atrTargets,
        null, null, Date.parse(candleCloseAt)
      );
    }
    const mtfNote = mtfChecked
      ? ` [12h ${(p12h * 100).toFixed(1)}% -> req ${(requiredEntry * 100).toFixed(1)}% | 1h ${(primaryAnswer.buy * 100).toFixed(1)}% + 15m ${(confirmAnswer.buy * 100).toFixed(1)}% = ${(answer.buy * 100).toFixed(1)}%]`
      : ` [12h ${(p12h * 100).toFixed(1)}% -> req ${(requiredEntry * 100).toFixed(1)}% | 1h ${(primaryAnswer.buy * 100).toFixed(1)}% (15m pruned)]`;
    console.log(`${candleCloseAt} ${symbol} ${result.action}` +
      (result.skip_reason ? ` (${result.skip_reason})` : '') + mtfNote +
      ` [ATR4h ${atr4hPct.toFixed(2)}% -> TP +${(atrTargets.tpArmRate * 100).toFixed(2)}% / Trail ${(atrTargets.trailRate * 100).toFixed(2)}% / SL -${(atrTargets.slRate * 100).toFixed(2)}%, ${book.priceSource}]`);
  } catch (error) {
    if (session && candleCloseAt && balances && error.code &&
        ['indicator_failed', 'model_failed', 'invalid_model_response', 'market_data_failed'].includes(error.code)) {
      const props = readSecrets();
      const active = currentSession(props);
      if (active && active.id === session.id) {
        insertRun(props, {
          session_id: session.id,
          symbol: symbol,
          rotation: null,
          candle_close_at: candleCloseAt,
          model_id: answer ? answer.model : error.modelId || fallbackModelId,
          openrouter_cost_usd: holding ? 0 : (answer ? answer.cost :
            (error.openrouterCostUsd === undefined ? null : error.openrouterCostUsd)),
          indicators: indicators,
          action: 'ERROR',
          error_code: error.code,
          cash_before: formatDecimal(balances.cash),
          asset_before: formatDecimal(balances.asset),
          cash_after: formatDecimal(balances.cash),
          asset_after: formatDecimal(balances.asset),
        });
        if (!holding && balances.asset === ZERO) {
          setFlatSkipUntil(properties, Date.parse(candleCloseAt));
        }
      }
    }
    console.error(`Paper trader stopped: ${error.message}`);
    throw error;
  } finally {
    lock.releaseLock();
  }
}

// =============================================================================
// Dynamic Gate, ATR Exit Sizing, and Caching Helpers
// =============================================================================

function dynamicEntryThreshold(baseThreshold, p12h) {
  const relax = Math.min(CONFIG.ENTRY_RELAX_SPAN, Math.max(0, baseThreshold - 0.50));
  const span = CONFIG.GATE_MAX - CONFIG.GATE_MIN;
  const t = span > 0 ? Math.max(0, Math.min(1, (p12h - CONFIG.GATE_MIN) / span)) : 0;
  return baseThreshold - relax * t;
}

function computeAtrExitTargets(session, atr4hPct) {
  const atrRate = atr4hPct / 100;
  const tpFloor = Number(session.take_profit_percent);
  const trailFloor = Number(session.trailing_stop_percent || 0);
  const slFloor = Number(session.stop_loss_percent);
  const tpArmRate = Math.max(tpFloor, CONFIG.ATR_TP_MULT * atrRate);
  const trailRate = trailFloor > 0 ? Math.max(trailFloor, CONFIG.ATR_TRAIL_MULT * atrRate) : 0;
  const slRate = Math.max(slFloor, CONFIG.ATR_SL_MULT * atrRate);
  return { atr4hPct, tpArmRate, trailRate, slRate };
}

function resolveLockedExitTargets(session, entry) {
  const num = v => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  const tpArmRate = num(entry.atr_tp_arm_percent) ?? Number(session.take_profit_percent);
  const trailRate = num(entry.atr_trail_percent) ?? Number(session.trailing_stop_percent || 0);
  const slRate = num(entry.atr_sl_percent) ?? Number(session.stop_loss_percent);
  const atr4hPct = num(entry.atr_4h_percent);
  return { atr4hPct, tpArmRate, trailRate, slRate };
}

function evaluate12hGate(properties, props) {
  const snap = closedCandleSnapshot(CONFIG.CANDLE_SYMBOL, CONFIG.GATE_TIMEFRAME, CONFIG.GATE_CANDLE_COUNT, CONFIG.MIN_INDICATOR_BARS);
  const lastClosed = snap.bars[snap.bars.length - 1];
  const saved = properties.getProperty(GATE_12H_CACHE_KEY);
  if (saved) {
    try {
      const cached = JSON.parse(saved);
      if (cached && cached.closeTime === lastClosed.closeTime &&
          typeof cached.buy === 'number' && Number.isFinite(cached.buy) &&
          cached.requestedModel === CONFIG.MODEL) {
        return {
          closeTime: cached.closeTime,
          buy: cached.buy,
          sell: cached.sell,
          choice: cached.choice,
          model: cached.model || CONFIG.MODEL,
          cost: 0,
          fromCache: true,
          indicators: cached.indicators || null,
        };
      }
    } catch (_) { /* ignore stale cache */ }
  }
  const ind12h = technicalPayload(snap.bars, CONFIG.CANDLE_SYMBOL, CONFIG.GATE_TIMEFRAME);
  const res = askDecisionModel(props, ind12h);
  properties.setProperty(GATE_12H_CACHE_KEY, JSON.stringify({
    closeTime: lastClosed.closeTime,
    requestedModel: CONFIG.MODEL,
    buy: res.buy,
    sell: res.sell,
    choice: res.choice,
    model: res.model,
    observedAt: new Date().toISOString(),
    indicators: ind12h,
  }));
  return {
    closeTime: lastClosed.closeTime,
    buy: res.buy,
    sell: res.sell,
    choice: res.choice,
    model: res.model,
    cost: res.cost,
    fromCache: false,
    indicators: ind12h,
  };
}

function shouldSkipFlat(properties) {
  const until = Number(properties.getProperty(FLAT_SKIP_KEY));
  const now = Date.now();
  return Number.isFinite(until) && until > now && until - now <= candleIntervalMs(CONFIG.TIMEFRAME) + 5000;
}

function setFlatSkipUntil(properties, ms) {
  clearHoldingState(properties);
  if (Number.isFinite(ms) && ms > Date.now()) {
    properties.setProperty(FLAT_SKIP_KEY, String(ms));
  } else {
    properties.deleteProperty(FLAT_SKIP_KEY);
  }
}

function clearFlatSkipUntil(properties) {
  properties.deleteProperty(FLAT_SKIP_KEY);
}

function readHoldingState(properties) {
  const raw = properties.getProperty(HOLDING_STATE_KEY);
  if (!raw) return null;
  try {
    const state = JSON.parse(raw);
    const now = Date.now();
    const until = Number(state && state.until);
    if (!state || typeof state.sessionId !== 'string' ||
        state.symbol !== CONFIG.PAIR_SYMBOL ||
        typeof state.entryAt !== 'string' ||
        typeof state.asset !== 'string' || typeof state.entryUsdt !== 'string' ||
        typeof state.entryPrice !== 'string' || typeof state.sellFeeRate !== 'string' ||
        typeof state.tpArmRate !== 'string' || typeof state.slRate !== 'string' ||
        typeof state.trailRate !== 'string' ||
        !Number.isFinite(until) || until <= now ||
        until - now > candleIntervalMs(CONFIG.TIMEFRAME) + 5000) {
      return null;
    }
    return state;
  } catch (_) {
    return null;
  }
}

function readCachedPeakRaw(properties, sessionId, symbol, entryAt) {
  const raw = properties.getProperty(HOLDING_STATE_KEY);
  if (!raw) return null;
  try {
    const state = JSON.parse(raw);
    if (state && state.sessionId === sessionId && state.symbol === symbol &&
        state.entryAt === entryAt && state.peakRawPct !== null && state.peakRawPct !== undefined &&
        Number.isFinite(Number(state.peakRawPct))) {
      return Number(state.peakRawPct);
    }
  } catch (_) { return null; }
  return null;
}

function readCachedPeakNet(properties, sessionId, symbol, entryAt) {
  const raw = properties.getProperty(HOLDING_STATE_KEY);
  if (!raw) return null;
  try {
    const state = JSON.parse(raw);
    if (state && state.sessionId === sessionId && state.symbol === symbol &&
        state.entryAt === entryAt && typeof state.peakNetPnlUsdt === 'string') {
      return signedDecimal(state.peakNetPnlUsdt);
    }
  } catch (_) { return null; }
  return null;
}

function resolvePeakRawPct(properties, sessionId, symbol, entryAt, latest) {
  const cached = readCachedPeakRaw(properties, sessionId, symbol, entryAt);
  let db = null;
  if (latest && latest.action === 'HOLD' && latest.symbol === symbol &&
      latest.entry_at === entryAt && latest.peak_raw_percent !== null && latest.peak_raw_percent !== undefined &&
      Number.isFinite(Number(latest.peak_raw_percent))) {
    db = Number(latest.peak_raw_percent);
  }
  if (cached === null) return db;
  if (db === null) return cached;
  return Math.max(cached, db);
}

function resolvePeakNetPnl(properties, sessionId, symbol, entryAt, latest) {
  const cachedPeak = readCachedPeakNet(properties, sessionId, symbol, entryAt);
  let dbPeak = null;
  if (latest && latest.action === 'HOLD' && latest.symbol === symbol &&
      latest.entry_at === entryAt && typeof latest.peak_net_pnl_usdt === 'string') {
    try { dbPeak = signedDecimal(latest.peak_net_pnl_usdt); } catch (_) { dbPeak = null; }
  }
  if (cachedPeak === null) return dbPeak;
  if (dbPeak === null) return cachedPeak;
  return maxBig(cachedPeak, dbPeak);
}

function saveHoldingState(properties, session, symbol, entryAt, assetStr, entryUsdtStr, entryPriceStr, targets, peakRawPct, peakNetPnlStr, untilMs) {
  clearFlatSkipUntil(properties);
  if (!Number.isFinite(untilMs) || untilMs <= Date.now()) {
    clearHoldingState(properties);
    return;
  }
  properties.setProperty(HOLDING_STATE_KEY, JSON.stringify({
    sessionId: String(session.id),
    symbol: symbol,
    entryAt: String(entryAt),
    asset: String(assetStr),
    entryUsdt: String(entryUsdtStr),
    entryPrice: String(entryPriceStr),
    sellFeeRate: String(session.sell_fee_rate),
    tpArmRate: String(targets.tpArmRate),
    trailRate: String(targets.trailRate),
    slRate: String(targets.slRate),
    peakRawPct: peakRawPct === null || peakRawPct === undefined ? null : String(peakRawPct),
    peakNetPnlUsdt: peakNetPnlStr === null || peakNetPnlStr === undefined ? null : String(peakNetPnlStr),
    until: untilMs,
  }));
}

function updateHoldingPeak(properties, state, peakRawPct, peakNetPnlStr) {
  properties.setProperty(HOLDING_STATE_KEY, JSON.stringify(
    Object.assign({}, state, {
      peakRawPct: String(peakRawPct),
      peakNetPnlUsdt: String(peakNetPnlStr),
    })
  ));
}

function clearHoldingState(properties) {
  properties.deleteProperty(HOLDING_STATE_KEY);
}

// =============================================================================
// Secrets, HTTP, Supabase, Binance, and Tokocrypto Orderbook Clients
// =============================================================================

function readSecrets() {
  const properties = PropertiesService.getScriptProperties();
  const result = {
    supabaseUrl: properties.getProperty('SUPABASE_URL'),
    supabaseKey: properties.getProperty('SUPABASE_SECRET_KEY'),
    openRouterKey: properties.getProperty('OPENROUTER_API_KEY'),
  };
  if (!result.supabaseUrl || !result.supabaseKey || !result.openRouterKey) {
    throw new Error('Set SUPABASE_URL, SUPABASE_SECRET_KEY, OPENROUTER_API_KEY in Script Properties');
  }
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/.test(result.supabaseUrl)) {
    throw new Error('SUPABASE_URL must be your HTTPS Supabase project URL');
  }
  result.supabaseUrl = result.supabaseUrl.replace(/\/$/, '');
  return result;
}

function parseJsonResponse(response) {
  const status = response.getResponseCode();
  if (status === 429) {
    const error = new Error('HTTP 429: rate limit reached');
    error.status = status;
    const headers = response.getHeaders();
    const retry = headers['Retry-After'] || headers['retry-after'];
    error.retryAt = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
    throw error;
  }
  const raw = response.getContentText();
  let data;
  try { data = raw ? JSON.parse(raw) : null; }
  catch (_) { throw new Error(`Invalid JSON from remote API (HTTP ${status})`); }
  if (status < 200 || status >= 300) {
    const message = data && (data.msg || data.message || data.error || data.code);
    const error = new Error(`Remote API HTTP ${status}: ${String(message || 'request failed').slice(0, 160)}`);
    error.status = status;
    throw error;
  }
  return data;
}

function requestJson(url, options) {
  const response = UrlFetchApp.fetch(url, Object.assign({ muteHttpExceptions: true }, options || {}));
  return parseJsonResponse(response);
}

function binanceJson(path) {
  const url = CONFIG.BINANCE_URL + path;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return requestJson(url);
    } catch (error) {
      if ((error.status !== 418 && error.status !== 429) || attempt === 2) throw error;
      Utilities.sleep(500);
    }
  }
}

function tokocryptoJson(path) {
  const url = CONFIG.TOKOCRYPTO_URL + path;
  const opts = { headers: { Accept: 'application/json' } };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = requestJson(url, opts);
      if (res && typeof res.code === 'number' && res.code !== 0) {
        throw new Error(`Tokocrypto code ${res.code}: ${res.msg || 'error'}`);
      }
      return res;
    } catch (error) {
      if (error.status !== 429 || attempt === 1) throw error;
      Utilities.sleep(500);
    }
  }
}

function fetchUsdIdrRate(properties) {
  const now = Date.now();
  const saved = properties.getProperty(USD_IDR_FX_KEY);
  if (saved) {
    try {
      const parsed = JSON.parse(saved);
      if (parsed && Number.isFinite(parsed.rate) && parsed.rate > 1000 &&
          Number.isFinite(parsed.fetchedAt) && now - parsed.fetchedAt < CONFIG.FX_CACHE_MS) {
        return parsed.rate;
      }
    } catch (_) { /* refresh */ }
  }
  const data = requestJson(CONFIG.FX_URL);
  const rate = Number(data && data.rates && data.rates.IDR);
  if (!Number.isFinite(rate) || rate < 1000) throw new Error('Invalid USD/IDR fallback FX rate');
  properties.setProperty(USD_IDR_FX_KEY, JSON.stringify({ rate, fetchedAt: now }));
  return rate;
}

function fetchTokocryptoOrderbook(properties) {
  try {
    const res = tokocryptoJson(`/open/v1/market/depth?symbol=${encodeURIComponent(CONFIG.PAIR_SYMBOL)}&limit=${CONFIG.DEPTH_LIMIT}`);
    const data = res && res.data;
    if (!data || !Array.isArray(data.bids) || !Array.isArray(data.asks) ||
        !data.bids.length || !data.asks.length) {
      throw new Error('Empty Tokocrypto BTC_IDR orderbook');
    }
    const bids = data.bids.map(lvl => ({ price: decimal(lvl[0]), qty: decimal(lvl[1]) }))
      .filter(lvl => lvl.price > ZERO && lvl.qty > ZERO);
    const asks = data.asks.map(lvl => ({ price: decimal(lvl[0]), qty: decimal(lvl[1]) }))
      .filter(lvl => lvl.price > ZERO && lvl.qty > ZERO);
    if (!bids.length || !asks.length) throw new Error('Invalid Tokocrypto depth levels');
    const bid = bids[0].price;
    const ask = asks[0].price;
    if (bid <= ZERO || ask < bid) throw new Error('Bad Tokocrypto bid/ask spread');
    const mark = (bid + ask) / BigInt(2);
    const spreadPercent = r4(Number((ask - bid) * BigInt(1000000) / mark) / 10000);
    return {
      symbol: CONFIG.PAIR_SYMBOL,
      baseAsset: CONFIG.BASE_ASSET,
      quoteAsset: CONFIG.QUOTE_ASSET,
      bid, ask, mark, bids, asks,
      spreadPercent,
      priceSource: 'tokocrypto_orderbook',
      observedAt: new Date().toISOString(),
    };
  } catch (tokoError) {
    // Transparent fallback if Tokocrypto's edge is temporarily unavailable from Google Cloud IPs.
    const book = binanceJson(`/api/v3/ticker/bookTicker?symbol=${encodeURIComponent(CONFIG.CANDLE_SYMBOL)}`);
    const fx = fetchUsdIdrRate(properties);
    const rawMidUsd = (Number(book.bidPrice) + Number(book.askPrice)) / 2;
    if (!Number.isFinite(rawMidUsd) || rawMidUsd <= 0) {
      throw new Error('Both Tokocrypto depth and Binance fallback failed: ' + tokoError.message);
    }
    const midIdr = Math.round(rawMidUsd * fx);
    const bidNum = Math.round(midIdr * (1 - CONFIG.FALLBACK_HALF_SPREAD));
    const askNum = Math.round(midIdr * (1 + CONFIG.FALLBACK_HALF_SPREAD));
    const bid = decimal(String(bidNum));
    const ask = decimal(String(askNum));
    const mark = decimal(String(midIdr));
    const hugeQty = decimal('10');
    return {
      symbol: CONFIG.PAIR_SYMBOL,
      baseAsset: CONFIG.BASE_ASSET,
      quoteAsset: CONFIG.QUOTE_ASSET,
      bid, ask, mark,
      bids: [{ price: bid, qty: hugeQty }],
      asks: [{ price: ask, qty: hugeQty }],
      spreadPercent: r4(CONFIG.FALLBACK_HALF_SPREAD * 200),
      priceSource: 'binance_usdt_fx_fallback',
      fallbackReason: String(tokoError.message || 'unavailable').slice(0, 120),
      observedAt: new Date().toISOString(),
    };
  }
}

function fetchTokocryptoRules(properties) {
  const now = Date.now();
  const saved = properties.getProperty(TOKOCRYPTO_RULES_KEY);
  if (saved) {
    try {
      const parsed = JSON.parse(saved);
      if (parsed && parsed.rules && Number.isFinite(parsed.fetchedAt) &&
          now - parsed.fetchedAt < CONFIG.SYMBOL_CACHE_MS) {
        return parseRulesObject(parsed.rules);
      }
    } catch (_) { /* refresh */ }
  }
  try {
    const res = tokocryptoJson('/open/v1/common/symbols');
    const list = res && res.data && res.data.list;
    const sym = Array.isArray(list) ? list.find(s => s.symbol === CONFIG.PAIR_SYMBOL) : null;
    if (sym && Array.isArray(sym.filters)) {
      const lot = sym.filters.find(f => f.filterType === 'LOT_SIZE');
      const mLot = sym.filters.find(f => f.filterType === 'MARKET_LOT_SIZE');
      const notional = sym.filters.find(f => f.filterType === 'NOTIONAL' || f.filterType === 'MIN_NOTIONAL');
      const step = (lot && Number(lot.stepSize) > 0 ? lot.stepSize : DEFAULT_BTC_IDR_RULES.step);
      const minQty = (lot && Number(lot.minQty) > 0 ? lot.minQty : DEFAULT_BTC_IDR_RULES.minQty);
      const maxCandidates = [lot && lot.maxQty, mLot && mLot.maxQty].filter(v => Number(v) > 0).map(Number);
      const maxQty = maxCandidates.length ? String(Math.min.apply(null, maxCandidates)) : DEFAULT_BTC_IDR_RULES.maxQty;
      const minNotional = (notional && Number(notional.minNotional) > 0 ? notional.minNotional : DEFAULT_BTC_IDR_RULES.minNotional);
      const maxNotional = (notional && Number(notional.maxNotional) > 0 ? notional.maxNotional : DEFAULT_BTC_IDR_RULES.maxNotional);
      const rules = { step, minQty, maxQty, minNotional, maxNotional };
      properties.setProperty(TOKOCRYPTO_RULES_KEY, JSON.stringify({ fetchedAt: now, rules }));
      return parseRulesObject(rules);
    }
  } catch (_) { /* fall back to verified live constants */ }
  return parseRulesObject(DEFAULT_BTC_IDR_RULES);
}

function parseRulesObject(r) {
  return {
    step: decimal(r.step),
    minQty: decimal(r.minQty),
    maxQty: decimal(r.maxQty),
    minNotional: decimal(r.minNotional),
    maxNotional: r.maxNotional ? decimal(r.maxNotional) : null,
  };
}

// Walks live ask levels to compute exact volume-weighted fill price for a Market BUY.
// Guarantees notional === fillPrice * quantity / SCALE (exact 24-decimal PostgreSQL match).
function walkAsksForCash(asks, cashBudget, maxCash, step, fallbackAsk) {
  if (cashBudget <= ZERO || step <= ZERO) {
    return { quantity: ZERO, fillPrice: fallbackAsk, notional: ZERO, slippagePercent: 0 };
  }
  let remCash = cashBudget;
  let estQty = ZERO;
  let lastPrice = fallbackAsk;
  for (let i = 0; i < asks.length && remCash > ZERO; i++) {
    const lvl = asks[i];
    lastPrice = lvl.price;
    const lvlCost = lvl.price * lvl.qty / SCALE;
    if (lvlCost <= remCash) {
      estQty += lvl.qty;
      remCash -= lvlCost;
    } else {
      estQty += remCash * SCALE / lvl.price;
      remCash = ZERO;
    }
  }
  if (remCash > ZERO && lastPrice > ZERO) {
    estQty += remCash * SCALE / lastPrice;
  }
  let quantity = estQty / step * step;
  while (quantity > ZERO) {
    const exec = walkSideForQuantity(asks, quantity, fallbackAsk);
    const notional = exec.vwap * quantity / SCALE;
    if (notional <= maxCash) {
      const topAsk = asks.length ? asks[0].price : fallbackAsk;
      const slip = topAsk > ZERO ? r4(Number((exec.vwap - topAsk) * BigInt(1000000) / topAsk) / 10000) : 0;
      return { quantity, fillPrice: exec.vwap, notional, slippagePercent: Math.max(0, slip) };
    }
    quantity -= step;
  }
  return { quantity: ZERO, fillPrice: fallbackAsk, notional: ZERO, slippagePercent: 0 };
}

function walkBidsForQuantity(bids, quantity, fallbackBid) {
  const exec = walkSideForQuantity(bids, quantity, fallbackBid);
  const topBid = bids.length ? bids[0].price : fallbackBid;
  const slip = topBid > ZERO ? r4(Number((topBid - exec.vwap) * BigInt(1000000) / topBid) / 10000) : 0;
  return { vwap: exec.vwap, grossProceeds: exec.vwap * quantity / SCALE, slippagePercent: Math.max(0, slip) };
}

function walkSideForQuantity(levels, quantity, fallbackPrice) {
  if (quantity <= ZERO || !levels || !levels.length) return { vwap: fallbackPrice };
  let rem = quantity;
  let totalCost = ZERO;
  let lastPrice = fallbackPrice;
  for (let i = 0; i < levels.length && rem > ZERO; i++) {
    const lvl = levels[i];
    lastPrice = lvl.price;
    const take = rem < lvl.qty ? rem : lvl.qty;
    totalCost += take * lvl.price / SCALE;
    rem -= take;
  }
  if (rem > ZERO) {
    totalCost += rem * lastPrice / SCALE;
  }
  const vwap = totalCost * SCALE / quantity;
  return { vwap: vwap > ZERO ? vwap : fallbackPrice };
}

function formatBookMarket(book, rules, extra) {
  const out = {
    bid_price: formatDecimal(book.bid),
    ask_price: formatDecimal(book.ask),
    mark_price: formatDecimal(book.mark),
    spread_percent: book.spreadPercent,
    price_source: book.priceSource,
  };
  if (book.fallbackReason) out.fallback_reason = book.fallbackReason;
  if (rules) {
    out.quantity_step = formatDecimal(rules.step);
    out.min_quantity = formatDecimal(rules.minQty);
    out.max_quantity = formatDecimal(rules.maxQty);
    out.min_notional = formatDecimal(rules.minNotional);
    out.max_notional = rules.maxNotional === null ? null : formatDecimal(rules.maxNotional);
  }
  if (extra) Object.assign(out, extra);
  return out;
}

function tryFreshBinancePrice() {
  try {
    const last = binanceJson(`/api/v3/ticker/price?symbol=${encodeURIComponent(CONFIG.CANDLE_SYMBOL)}`);
    const val = Number(last && last.price);
    return Number.isFinite(val) && val > 0 ? priceValue(val) : null;
  } catch (_) { return null; }
}

function supabaseRequest(props, table, query, method, body) {
  const headers = { apikey: props.supabaseKey };
  if (body) headers.Prefer = 'return=representation';
  const options = {
    method: method || 'get',
    headers: headers,
    contentType: 'application/json',
  };
  if (body) options.payload = JSON.stringify(body);
  return requestJson(`${props.supabaseUrl}/rest/v1/${table}${query || ''}`, options);
}

function currentSession(props) {
  const select = 'id,timeframe,quote_currency,initial_cash_usdt::text,' +
    'probability_threshold::text,min_trade_fraction::text,max_trade_fraction::text,' +
    'minimum_trade_usdt::text,buy_fee_rate::text,sell_fee_rate::text,' +
    'take_profit_percent::text,trailing_stop_percent::text,stop_loss_percent::text';
  const rows = supabaseRequest(props, 'ai_paper_trader_sessions',
    `?select=${encodeURIComponent(select)}&order=started_at.desc,id.desc&limit=1`);
  return rows[0] || null;
}

function latestRun(props, sessionId) {
  const select = 'candle_close_at,symbol,action,model_id,cash_after::text,asset_after::text,' +
    'peak_raw_percent:indicators->>peak_raw_percent,' +
    'peak_net_pnl_usdt:indicators->>peak_net_pnl_usdt,' +
    'entry_at:indicators->>entry_at';
  const rows = supabaseRequest(props, 'ai_paper_trader_runs',
    `?select=${encodeURIComponent(select)}&session_id=eq.${sessionId}` +
    '&order=candle_close_at.desc&limit=1');
  return rows[0] || null;
}

function latestBuyRun(props, sessionId, symbol) {
  const select = 'notional_usdt::text,fill_price::text,candle_close_at,quote_observed_at,' +
    'atr_4h_percent:indicators->>atr_4h_percent,' +
    'atr_tp_arm_percent:indicators->>atr_tp_arm_percent,' +
    'atr_trail_percent:indicators->>atr_trail_percent,' +
    'atr_sl_percent:indicators->>atr_sl_percent,' +
    'binance_price_usdt:indicators->>binance_price_usdt';
  const rows = supabaseRequest(props, 'ai_paper_trader_runs',
    `?select=${encodeURIComponent(select)}` +
    `&session_id=eq.${sessionId}&symbol=eq.${encodeURIComponent(symbol)}&action=eq.BUY` +
    '&order=candle_close_at.desc&limit=1');
  return rows[0] || null;
}

function insertRun(props, row) {
  try {
    return supabaseRequest(props, 'ai_paper_trader_runs', '', 'post', row);
  } catch (error) {
    const rows = supabaseRequest(props, 'ai_paper_trader_runs',
      `?select=id,action&session_id=eq.${row.session_id}` +
      `&candle_close_at=eq.${encodeURIComponent(row.candle_close_at)}&limit=1`);
    if (rows.length) return rows;
    throw error;
  }
}

// =============================================================================
// Position Check (RAW Price % against Locked 4h ATR Exits) & Run Builders
// =============================================================================

function positionCheck(exitCfg, balances, entry, exitBid, prevPeakRawPct, prevPeakNetUsdt) {
  const sellFeeRateStr = String(exitCfg.sell_fee_rate);
  const sellFeeRate = decimal(sellFeeRateStr);
  const entryUsdt = decimal(entry.notional_usdt);
  const entryPrice = decimal(entry.fill_price);
  if (entryUsdt <= ZERO || entryPrice <= ZERO) throw new Error('Invalid entry cost for held position');

  const grossProceeds = exitBid * balances.asset / SCALE;
  if (grossProceeds <= ZERO) throw new Error('Invalid exit value for held position');
  const exitFee = grossProceeds * sellFeeRate / SCALE;
  const netProceeds = grossProceeds - exitFee;
  const netPnlUsdt = netProceeds - entryUsdt;
  const pctOfEntry = val => r4(Number(val * BigInt(1000000) / entryUsdt) / 10000);
  const netPnlPercent = pctOfEntry(netPnlUsdt);
  const peakNetPnlUsdt = prevPeakNetUsdt !== null && prevPeakNetUsdt !== undefined && prevPeakNetUsdt > netPnlUsdt
    ? prevPeakNetUsdt : netPnlUsdt;
  const peakNetPnlPercent = pctOfEntry(peakNetPnlUsdt);

  // RAW price % trigger (exact match with validated 2-year Tokocrypto BTC Swing backtest).
  const rawPnlPercent = r4(Number((exitBid - entryPrice) * BigInt(1000000) / entryPrice) / 10000);
  const peakRawPercent = prevPeakRawPct !== null && prevPeakRawPct !== undefined && Number.isFinite(prevPeakRawPct) && prevPeakRawPct > rawPnlPercent
    ? r4(prevPeakRawPct) : rawPnlPercent;

  const tpArmPct = exitCfg.tpArmRate * 100;
  const trailPct = exitCfg.trailRate * 100;
  const slPct = exitCfg.slRate * 100;
  const trailingEnabled = trailPct > 0;
  const trailingArmed = trailingEnabled && peakRawPercent >= tpArmPct;
  let trailingFloorRawPercent = null;
  let trigger = null;

  if (!trailingEnabled) {
    if (rawPnlPercent >= tpArmPct) trigger = 'take_profit';
    else if (rawPnlPercent <= -slPct) trigger = 'stop_loss';
  } else if (trailingArmed) {
    trailingFloorRawPercent = r4(peakRawPercent - trailPct);
    if (rawPnlPercent <= trailingFloorRawPercent) {
      trigger = netPnlUsdt >= ZERO ? 'take_profit' : 'stop_loss';
    }
  } else if (rawPnlPercent <= -slPct) {
    trigger = 'stop_loss';
  }

  return {
    sellFeeRateStr, entryUsdt, entryPrice,
    grossProceeds, exitFee, netProceeds,
    netPnlUsdt, netPnlPercent,
    peakNetPnlUsdt, peakNetPnlPercent,
    rawPnlPercent, peakRawPercent,
    trailingArmed, trailingFloorRawPercent,
    trigger,
  };
}

function evaluatePosition(session, symbol, candleCloseAt, indicators, balances, entry, targets, book, exitExec, modelId, prevPeakRawPct, prevPeakNetUsdt) {
  const check = positionCheck(
    Object.assign({ sell_fee_rate: session.sell_fee_rate }, targets),
    balances, entry, exitExec.vwap, prevPeakRawPct, prevPeakNetUsdt
  );
  const meta = Object.assign({}, indicators, {
    position_mode: 'holding',
    exit_basis: 'raw_price',
    entry_usdt: formatDecimal(check.entryUsdt),
    entry_price: formatDecimal(check.entryPrice),
    entry_binance_price_usdt: entry.binance_price_usdt ? Number(entry.binance_price_usdt) : null,
    entry_at: entry.quote_observed_at || entry.candle_close_at,
    atr_4h_percent: targets.atr4hPct,
    atr_tp_arm_percent: r4(targets.tpArmRate),
    atr_trail_percent: r4(targets.trailRate),
    atr_sl_percent: r4(targets.slRate),
    take_profit_percent: r4(targets.tpArmRate),
    trailing_stop_percent: r4(targets.trailRate),
    stop_loss_percent: r4(targets.slRate),
    raw_pnl_percent: check.rawPnlPercent,
    peak_raw_percent: check.peakRawPercent,
    trailing_floor_raw_percent: check.trailingFloorRawPercent,
    net_pnl_usdt: formatSignedDecimal(check.netPnlUsdt),
    net_pnl_percent: check.netPnlPercent,
    peak_net_pnl_usdt: formatSignedDecimal(check.peakNetPnlUsdt),
    peak_net_pnl_percent: check.peakNetPnlPercent,
    trailing_armed: check.trailingArmed,
    trailing_floor_percent: check.trailingFloorRawPercent,
    exit_trigger: check.trigger,
  });

  const row = {
    session_id: session.id,
    candle_close_at: candleCloseAt,
    symbol: symbol,
    rotation: null,
    model_id: modelId || CONFIG.MODEL,
    openrouter_cost_usd: 0,
    indicators: meta,
    buy_probability: null,
    sell_probability: null,
    selected_signal: null,
    action: check.trigger ? 'SELL' : 'HOLD',
    trade_fraction: check.trigger ? '1' : null,
    market: formatBookMarket(book, null, {
      vwap_exit_bid: formatDecimal(exitExec.vwap),
      slippage_percent: exitExec.slippagePercent,
    }),
    mark_price: formatDecimal(book.mark),
    quote_observed_at: book.observedAt,
    cash_before: formatDecimal(balances.cash),
    asset_before: formatDecimal(balances.asset),
    cash_after: formatDecimal(balances.cash),
    asset_after: formatDecimal(balances.asset),
  };

  if (check.trigger) {
    // Full 100% exit at exact orderbook bid VWAP so buy-fee dust never locks the pair.
    row.fill_price = formatDecimal(exitExec.vwap);
    row.quantity_asset = formatDecimal(balances.asset);
    row.notional_usdt = formatDecimal(check.grossProceeds);
    row.fee_asset = CONFIG.QUOTE_ASSET;
    row.fee_rate = check.sellFeeRateStr;
    row.fee_amount = formatDecimal(check.exitFee);
    row.cash_after = formatDecimal(balances.cash + check.grossProceeds - check.exitFee);
    row.asset_after = '0';
  }
  return row;
}

function buildBuyRun(session, symbol, candleCloseAt, indicators, balances, answer, requiredEntryNum, book, rules) {
  const cash = balances.cash;
  const asset = balances.asset;
  const buyDec = decimal(answer.buy.toFixed(12));
  const reqDec = decimal(requiredEntryNum.toFixed(12));
  const row = {
    session_id: session.id,
    candle_close_at: candleCloseAt,
    symbol: symbol,
    rotation: null,
    model_id: answer.model || CONFIG.MODEL,
    openrouter_cost_usd: answer.cost,
    indicators: indicators,
    buy_probability: answer.buy,
    sell_probability: answer.sell,
    selected_signal: answer.choice,
    action: 'HOLD',
    market: formatBookMarket(book, rules),
    mark_price: formatDecimal(book.mark),
    quote_observed_at: book.observedAt,
    cash_before: formatDecimal(cash),
    asset_before: formatDecimal(asset),
    cash_after: formatDecimal(cash),
    asset_after: formatDecimal(asset),
  };

  // Flat swing hunter only enters on qualifying BUY signals (never SKIPs on SELL while flat).
  if (answer.choice !== 'BUY' || buyDec < reqDec) return row;

  const minFraction = decimal(session.min_trade_fraction);
  const maxFraction = decimal(session.max_trade_fraction);
  const denom = SCALE - reqDec;
  const fraction = denom > ZERO
    ? minFraction + (buyDec - reqDec) * (maxFraction - minFraction) / denom
    : maxFraction;
  row.trade_fraction = formatDecimal(fraction);

  const cashBudget = cash * fraction / SCALE;
  const exec = walkAsksForCash(book.asks, cashBudget, cash, rules.step, book.ask);
  row.market = formatBookMarket(book, rules, {
    vwap_entry_ask: formatDecimal(exec.fillPrice),
    slippage_percent: exec.slippagePercent,
  });

  let reason = null;
  if (cash === ZERO) reason = 'no_cash';
  else if (exec.quantity === ZERO || exec.quantity < rules.minQty) reason = 'below_minimum_quantity';
  else if (exec.notional < decimal(session.minimum_trade_usdt)) reason = 'below_minimum_trade';
  else if (exec.notional < rules.minNotional) reason = 'below_exchange_minimum_notional';
  else if (exec.quantity > rules.maxQty) reason = 'above_exchange_maximum_quantity';
  else if (rules.maxNotional !== null && exec.notional > rules.maxNotional) {
    reason = 'above_exchange_maximum_notional';
  }
  if (reason) {
    row.action = 'SKIP';
    row.skip_reason = reason;
    return row;
  }

  const buyFeeRateStr = String(session.buy_fee_rate);
  const fee = exec.quantity * decimal(buyFeeRateStr) / SCALE;
  row.action = 'BUY';
  row.fill_price = formatDecimal(exec.fillPrice);
  row.quantity_asset = formatDecimal(exec.quantity);
  row.notional_usdt = formatDecimal(exec.notional);
  row.fee_rate = buyFeeRateStr;
  row.fee_asset = CONFIG.BASE_ASSET;
  row.fee_amount = formatDecimal(fee);
  row.cash_after = formatDecimal(cash - exec.notional);
  row.asset_after = formatDecimal(asset + exec.quantity - fee);
  return row;
}

// =============================================================================
// Multi-Timeframe Blending, Candles, Indicators & Gemini Decision API
// =============================================================================

function shouldConfirmHigherTimeframe(primaryBuy, threshold) {
  if (!CONFIG.CONFIRM_TIMEFRAME || CONFIG.CONFIRM_TIMEFRAME === CONFIG.PRIMARY_TIMEFRAME) return false;
  if (!Number.isFinite(primaryBuy) || !Number.isFinite(threshold)) return false;
  const minPrimaryBuy = (threshold - CONFIG.CONFIRM_WEIGHT) / CONFIG.PRIMARY_WEIGHT;
  return primaryBuy >= minPrimaryBuy - 1e-12;
}

function blendDecisionAnswers(primary, confirm) {
  const buy = Math.min(1, Math.max(0,
    primary.buy * CONFIG.PRIMARY_WEIGHT + confirm.buy * CONFIG.CONFIRM_WEIGHT));
  const sell = 1 - buy;
  const cost = primary.cost === null || confirm.cost === null
    ? null : primary.cost + confirm.cost;
  return {
    choice: buy >= sell ? 'BUY' : 'SELL',
    buy: buy,
    sell: sell,
    model: primary.model || confirm.model || CONFIG.MODEL,
    cost: cost,
  };
}

function candleIntervalMs(timeframe) {
  const intervals = {
    '5m': 300000,
    '15m': 900000,
    '30m': 1800000,
    '1h': 3600000,
    '4h': 14400000,
    '12h': 43200000,
    '1d': 86400000,
  };
  if (!intervals[timeframe]) throw new Error('Unsupported timeframe: ' + timeframe);
  return intervals[timeframe];
}

function latestCandleTime(symbol, timeframe) {
  const tf = timeframe || CONFIG.TIMEFRAME;
  const interval = candleIntervalMs(tf);
  for (let attempt = 0; attempt < 3; attempt++) {
    const raw = binanceJson(`/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${tf}&limit=1`);
    const observedAt = Date.now();
    if (!Array.isArray(raw) || !raw.length) throw new Error('Binance klines were empty');
    const expectedOpen = Math.floor(observedAt / interval) * interval;
    const k = raw[raw.length - 1];
    const openTime = Number(k[0]), closeTime = Number(k[6]);
    if (Number.isFinite(openTime) && Number.isFinite(closeTime) &&
        openTime === expectedOpen && closeTime === openTime + interval - 1) {
      return { openTime, closeTime, observedAt };
    }
    if (attempt < 2) Utilities.sleep(1500);
  }
  throw new Error(`Latest ${tf} candle timestamp is unavailable`);
}

function parseBars(raw, interval) {
  if (!Array.isArray(raw)) throw new Error('Binance klines were not an array');
  const bars = raw.map(k => ({
    openTime: Number(k[0]), closeTime: Number(k[6]),
    high: Number(k[2]), low: Number(k[3]), close: Number(k[4]),
  }));
  const valid = bars.every((k, i) =>
    Number.isFinite(k.close) && Number.isFinite(k.high) &&
    Number.isFinite(k.low) && Number.isFinite(k.openTime) &&
    k.low > 0 && k.high >= k.low && k.close >= k.low && k.close <= k.high &&
    k.closeTime === k.openTime + interval - 1 &&
    (i === 0 || k.openTime === bars[i - 1].openTime + interval)
  );
  return valid ? bars : null;
}

function candleSnapshot(symbol, timeframe, allowShort) {
  const tf = timeframe || CONFIG.TIMEFRAME;
  const interval = candleIntervalMs(tf);
  for (let attempt = 0; attempt < 3; attempt++) {
    const raw = binanceJson(`/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${tf}&limit=${CONFIG.CANDLE_COUNT}`);
    const observedAt = Date.now();
    const expectedOpen = Math.floor(observedAt / interval) * interval;
    const bars = parseBars(raw, interval);
    if (bars && (bars.length >= CONFIG.MIN_INDICATOR_BARS || (allowShort && bars.length > 0)) &&
        bars[bars.length - 1].openTime === expectedOpen) {
      return { bars, observedAt };
    }
    if (attempt < 2) Utilities.sleep(1500);
  }
  throw new Error(`Latest ${tf} candle snapshot is unavailable`);
}

function closedCandleSnapshot(symbol, timeframe, limit, minBars) {
  const interval = candleIntervalMs(timeframe);
  for (let attempt = 0; attempt < 3; attempt++) {
    const raw = binanceJson(`/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${timeframe}&limit=${limit}`);
    const observedAt = Date.now();
    const bars = parseBars(raw, interval);
    if (bars && bars.length) {
      const closed = bars[bars.length - 1].closeTime >= observedAt ? bars.slice(0, -1) : bars;
      if (closed.length >= minBars) return { bars: closed, observedAt };
    }
    if (attempt < 2) Utilities.sleep(1500);
  }
  throw new Error(`Closed ${timeframe} candles unavailable for ${symbol}`);
}

function r4(value) {
  if (!Number.isFinite(value)) throw new Error('Indicator is not finite');
  return Math.round(value * 10000) / 10000;
}

function calculateEMA(closes, span) {
  const alpha = 2 / (span + 1);
  const ema = [];
  closes.forEach((price, i) => {
    if (i === 0) ema.push(price);
    else ema.push(alpha * price + (1 - alpha) * ema[i - 1]);
  });
  return ema;
}

// TradingView's ta.rma starts with the SMA of the first `period` non-null values.
function calculateRMA(values, period) {
  const result = new Array(values.length).fill(null);
  const alpha = 1 / period;
  let count = 0, sum = 0, average = null;
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (value === null) continue;
    if (average === null) {
      sum += value;
      count++;
      if (count === period) average = sum / period;
    } else {
      average = alpha * value + (1 - alpha) * average;
    }
    result[i] = average;
  }
  return result;
}

function calculateAtrPercent(bars, period) {
  const p = period || CONFIG.ATR_PERIOD;
  if (!Array.isArray(bars) || bars.length < p + 2) {
    throw new Error(`Not enough bars to compute ATR(${p})`);
  }
  const tr = new Array(bars.length).fill(null);
  for (let i = 1; i < bars.length; i++) {
    const h = bars[i].high, l = bars[i].low, pc = bars[i - 1].close;
    tr[i] = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
  }
  const atr = calculateRMA(tr, p);
  const lastAtr = atr[atr.length - 1];
  const lastClose = bars[bars.length - 1].close;
  if (!Number.isFinite(lastAtr) || !Number.isFinite(lastClose) || lastClose <= 0) {
    throw new Error('ATR calculation produced a non-finite value');
  }
  return (lastAtr / lastClose) * 100;
}

function calculateRSI(closes, period) {
  const rsi = new Array(closes.length).fill(null);
  const gains = new Array(closes.length).fill(null);
  const losses = new Array(closes.length).fill(null);
  for (let i = 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    gains[i] = Math.max(change, 0);
    losses[i] = -Math.min(change, 0);
  }
  const up = calculateRMA(gains, period);
  const down = calculateRMA(losses, period);
  for (let i = period; i < closes.length; i++) {
    rsi[i] = down[i] === 0 ? 100 : up[i] === 0 ? 0 :
      100 - 100 / (1 + up[i] / down[i]);
  }
  return rsi;
}

function calculateMACD(closes, fast, slow, signal) {
  const emaFast = calculateEMA(closes, fast);
  const emaSlow = calculateEMA(closes, slow);
  const macdLine = emaFast.map((v, i) => v - emaSlow[i]);
  const signalLine = calculateEMAFromArray(macdLine, signal);
  const histogram = macdLine.map((v, i) => v - signalLine[i]);
  return { macdLine, signalLine, histogram };
}

function calculateEMAFromArray(arr, span) {
  const alpha = 2 / (span + 1);
  const ema = [];
  arr.forEach((v, i) => {
    if (i === 0) ema.push(v);
    else ema.push(alpha * v + (1 - alpha) * ema[i - 1]);
  });
  return ema;
}

function calculateBollingerBands(closes, period = 20, multiplier = 2) {
  if (closes.length < period) return null;
  const window = closes.slice(-period);
  const middle = window.reduce((sum, value) => sum + value, 0) / period;
  const variance = window.reduce((sum, value) => sum + Math.pow(value - middle, 2), 0) / period;
  const standardDeviation = Math.sqrt(variance);
  const upper = middle + multiplier * standardDeviation;
  const lower = middle - multiplier * standardDeviation;
  const currentPrice = closes[closes.length - 1];
  const percentB = upper === lower ? 0.5 : (currentPrice - lower) / (upper - lower);
  const bandwidthPercent = middle === 0 ? 0 : ((upper - lower) / middle) * 100;
  return { middle, upper, lower, percentB, bandwidthPercent };
}

function calculateADX(highs, lows, closes, period) {
  const n = closes.length;
  const plusDM = new Array(n).fill(null);
  const minusDM = new Array(n).fill(null);
  const tr = new Array(n).fill(null);
  for (let i = 1; i < n; i++) {
    const upMove = highs[i] - highs[i - 1];
    const downMove = lows[i - 1] - lows[i];
    plusDM[i] = (upMove > downMove && upMove > 0) ? upMove : 0;
    minusDM[i] = (downMove > upMove && downMove > 0) ? downMove : 0;
    const tr1 = highs[i] - lows[i];
    const tr2 = Math.abs(highs[i] - closes[i - 1]);
    const tr3 = Math.abs(lows[i] - closes[i - 1]);
    tr[i] = Math.max(tr1, tr2, tr3);
  }
  const atr = calculateRMA(tr, period);
  const smoothedPlus = calculateRMA(plusDM, period);
  const smoothedMinus = calculateRMA(minusDM, period);
  const plusDI = new Array(n).fill(null);
  const minusDI = new Array(n).fill(null);
  const dx = new Array(n).fill(null);
  let lastPlus = null, lastMinus = null;
  for (let i = period; i < n; i++) {
    const nextPlus = 100 * smoothedPlus[i] / atr[i];
    const nextMinus = 100 * smoothedMinus[i] / atr[i];
    if (Number.isFinite(nextPlus)) lastPlus = nextPlus;
    if (Number.isFinite(nextMinus)) lastMinus = nextMinus;
    plusDI[i] = lastPlus;
    minusDI[i] = lastMinus;
    if (lastPlus === null || lastMinus === null) continue;
    const sum = lastPlus + lastMinus;
    dx[i] = Math.abs(lastPlus - lastMinus) / (sum === 0 ? 1 : sum);
  }
  const adxArr = calculateRMA(dx, period).map(value => (value === null ? null : 100 * value));
  return { adx: adxArr, plusDI, minusDI };
}

function priceValue(value) {
  if (!Number.isFinite(value)) throw new Error('Indicator is not finite');
  return Math.abs(value) >= 10000 ? r4(value) : Number(value.toPrecision(9));
}

function technicalPayload(bars, symbol, timeframe) {
  const tf = timeframe || CONFIG.TIMEFRAME;
  const closes = bars.map(b => b.close);
  const highs = bars.map(b => b.high);
  const lows = bars.map(b => b.low);
  const last = closes.length - 1;
  const e20 = calculateEMA(closes, 20)[last];
  const e50 = calculateEMA(closes, 50)[last];
  const e100 = calculateEMA(closes, 100)[last];
  const rsi14 = calculateRSI(closes, 14);
  const { histogram } = calculateMACD(closes, 12, 26, 9);
  const bands = calculateBollingerBands(closes, 20, 2);
  const { adx, plusDI, minusDI } = calculateADX(highs, lows, closes, 14);
  return {
    source: 'binance', instrument: symbol, timeframe: tf,
    price_last_14: closes.slice(-14).map(priceValue),
    ema_20: priceValue(e20), ema_50: priceValue(e50), ema_100: priceValue(e100),
    price_vs_ema20_percent: r4((closes[last] - e20) / e20 * 100),
    price_vs_ema50_percent: r4((closes[last] - e50) / e50 * 100),
    price_vs_ema100_percent: r4((closes[last] - e100) / e100 * 100),
    rsi_14_last_7: rsi14.slice(-7).map(r4),
    macd_histogram_12_26_9_last_7: histogram.slice(-7).map(priceValue),
    bollinger_middle_20_2: priceValue(bands.middle),
    bollinger_upper_20_2: priceValue(bands.upper),
    bollinger_lower_20_2: priceValue(bands.lower),
    bollinger_percent_b_20_2: r4(bands.percentB),
    bollinger_bandwidth_percent_20_2: r4(bands.bandwidthPercent),
    adx_14: r4(adx[last]), positive_di_14: r4(plusDI[last]),
    negative_di_14: r4(minusDI[last]), di_delta_14: r4(plusDI[last] - minusDI[last]),
  };
}

function buildDecisionRequest(props, indicators) {
  const symbol = indicators.instrument;
  const asset = symbol.endsWith('USDT') ? symbol.slice(0, -4) : CONFIG.BASE_ASSET;
  const tf = indicators.timeframe || CONFIG.TIMEFRAME;
  const state = {
    data_structure: 'Fields ending _last_N are chronological lists: oldest first, newest last.',
    context: `Indicators derived from ${tf} Binance ${symbol} spot candles. Use only the provided values.`,
    field_descriptions: {
      price_last_14: 'Closing prices of the last 14 candles, oldest to newest.',
      ema_20: 'Latest EMA(20), a short-horizon trend baseline.',
      ema_50: 'Latest EMA(50), a mid-horizon trend baseline.',
      ema_100: 'Latest EMA(100), a longer-horizon trend baseline.',
      price_vs_ema20_percent: 'Latest close versus EMA(20) in percent; positive means above the EMA.',
      price_vs_ema50_percent: 'Latest close versus EMA(50) in percent; positive means above the EMA.',
      price_vs_ema100_percent: 'Latest close versus EMA(100) in percent; positive means above the EMA.',
      rsi_14_last_7: 'RSI(14) values from the last seven candles, showing momentum progression.',
      macd_histogram_12_26_9_last_7: 'Last seven MACD histogram values, showing recent momentum change.',
      bollinger_middle_20_2: 'Middle Bollinger Band, the SMA(20) of closing prices.',
      bollinger_upper_20_2: 'Upper Bollinger Band: SMA(20) plus two standard deviations.',
      bollinger_lower_20_2: 'Lower Bollinger Band: SMA(20) minus two standard deviations.',
      bollinger_percent_b_20_2: 'Position within Bollinger Bands: 0 at lower, 0.5 at middle, 1 at upper; outside 0-1 means outside the bands.',
      bollinger_bandwidth_percent_20_2: 'Bollinger Band width as a percent of the middle band, indicating volatility expansion or compression.',
      adx_14: 'ADX(14), trend strength regardless of direction.',
      positive_di_14: 'Positive directional index measuring bullish directional pressure.',
      negative_di_14: 'Negative directional index measuring bearish directional pressure.',
      di_delta_14: 'Positive directional index minus negative directional index.',
    },
    indicators: indicators,
  };
  return {
    url: 'https://openrouter.ai/api/v1/decisions',
    options: {
      method: 'post',
      headers: { Authorization: `Bearer ${props.openRouterKey}` },
      contentType: 'application/json',
      payload: JSON.stringify({
        model: CONFIG.MODEL,
        state: state,
        questions: {
          trade: {
            type: 'choice',
            instructions: `Based only on the supplied technical indicators for ${symbol} spot, should I buy or sell ${asset} now?`,
            criteria: { BUY: `Buy ${asset} now.`, SELL: `Sell ${asset} now.` },
          },
        },
      }),
    },
  };
}

function parseDecisionResult(result) {
  const reportedCost = result && result.usage && result.usage.cost;
  const cost = typeof reportedCost === 'number' && Number.isFinite(reportedCost) &&
    reportedCost >= 0 ? reportedCost : null;
  const model = result && typeof result.model === 'string' && result.model.trim()
    ? result.model : CONFIG.MODEL;
  const answer = result && result.answers && result.answers.trade;
  const probabilities = answer && answer.probabilities;
  const buy = probabilities && probabilities.BUY;
  const sell = probabilities && probabilities.SELL;
  if (!answer || answer.type !== 'choice' || !['BUY', 'SELL'].includes(answer.choice) ||
      typeof buy !== 'number' || typeof sell !== 'number' ||
      !Number.isFinite(buy) || !Number.isFinite(sell) ||
      buy < 0 || buy > 1 || sell < 0 || sell > 1 ||
      Math.abs(buy + sell - 1) > 0.000001 ||
      (buy !== sell && answer.choice !== (buy > sell ? 'BUY' : 'SELL'))) {
    const error = stageError('invalid_model_response', new Error('Invalid BUY/SELL decision response'));
    error.openrouterCostUsd = cost;
    error.modelId = model;
    throw error;
  }
  return {
    choice: buy >= sell ? 'BUY' : 'SELL',
    buy: buy,
    sell: sell,
    model: model,
    cost: cost,
  };
}

function askDecisionModel(props, indicators) {
  const req = buildDecisionRequest(props, indicators);
  return parseDecisionResult(requestJson(req.url, req.options));
}

// =============================================================================
// Exact 24-Decimal Fixed-Point BigInt Utilities
// =============================================================================

function formatSignedDecimal(value) {
  return value < ZERO ? '-' + formatDecimal(-value) : formatDecimal(value);
}

function signedDecimal(value) {
  const text = String(value).trim();
  if (text.startsWith('-')) return -decimal(text.slice(1));
  return decimal(text);
}

function decimal(value) {
  const text = String(value);
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) throw new Error('Invalid decimal value: ' + text);
  const fraction = (match[2] || '').replace(/0+$/, '');
  if (fraction.length > 24) throw new Error('Decimal precision exceeds 24 places');
  return BigInt(match[1]) * SCALE + BigInt((fraction + '0'.repeat(24)).slice(0, 24));
}

function formatDecimal(value) {
  if (value < ZERO) throw new Error('Negative balance or trade amount');
  const whole = value / SCALE;
  const fraction = String(value % SCALE).padStart(24, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : String(whole);
}

function maxBig(a, b) { return a > b ? a : b; }
function stageError(code, error) {
  const result = new Error(error.message);
  result.code = code;
  return result;
}
