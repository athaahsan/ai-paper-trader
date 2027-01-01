// Paste into a standalone Google Apps Script project using the V8 runtime.
// Keep runPaperTrader() as the FIRST function in this file so Apps Script's Run button
// and new Triggers default to it automatically.
//
// Required Script Properties (set manually):
//   SUPABASE_URL, SUPABASE_SECRET_KEY, OPENROUTER_API_KEY, COINGECKO_DEMO_API_KEY
//
// Managed Script Properties (written automatically by GAS):
//   COINGECKO_TOP100_V3 - hourly cached CoinGecko top-100 list excluding CONFIG.EXCLUDED_CATEGORIES.
//   COINGECKO_RETRY_AT  - HTTP 429 cooldown timestamp for CoinGecko.
//   FLAT_SKIP_UNTIL     - epoch ms of current 5m candle end while flat; lets 1m triggers exit
//                         locally in ~0.8s with 0 API calls on the 4 in-between minutes.
//   HOLDING_STATE       - JSON snapshot of the open position (including peakNetPnlUsdt for
//                         trailing TP) until the current 5m candle end; lets 1m triggers check
//                         Binance bookTicker with 0 Supabase calls on quiet mid-5m minutes. Any
//                         TP/SL trigger ALWAYS re-verifies against live Supabase before writing
//                         a SELL. Both caches auto-expire every 5m (peak survives 5m rollover).
//
// Trigger & execution architecture (set manually in Apps Script -> Triggers: Every 1 minute):
//   - Flat (asset == 0): keeps the Top 20 by 24h USDT volume inside CoinGecko Top 100, sorts
//     them by 24h % gain, and evaluates #1/#2/#3 in parallel via UrlFetchApp.fetchAll() once per
//     5m candle (in-between 4 mins return via FLAT_SKIP_UNTIL). Uses a 2/3 (5m) + 1/3 (15m)
//     weighted ensemble with upper-bound pruning, picks the highest blended BUY score, and buys
//     if >= session.probability_threshold.
//   - Holding (asset > 0): pair is locked (no rotation, no Gemini). Checks net PnL against
//     +TP (or trailing TP once armed when trailing_stop_percent > 0) and -SL every 1m. Quiet
//     mid-5m checks do not write DB rows (peak highs update HOLDING_STATE locally); 5m boundaries
//     always log a HOLD/SELL snapshot. Mid-5m exits write immediately with candle_close_at = prev + 1ms
//     so they stay unique, sort strictly newest, and wait for the next 5m bar to hunt again.
const CONFIG = {
  TIMEFRAME: '5m',
  CONFIRM_TIMEFRAME: '15m',
  PRIMARY_WEIGHT: 2 / 3,
  CONFIRM_WEIGHT: 1 / 3,
  RANK_WINDOW: '1d',
  VOLUME_POOL_SIZE: 20, // Keep Top 20 most-traded coins (24h USDT quoteVolume) before sorting by gain.
  SCAN_TOP_N: 3, // Evaluate #1, #2, #3 gainers in parallel when flat and pick the best BUY setup.
  EXCLUDED_CATEGORIES: ['stablecoins', 'tokenized-commodities'],
  CAP_CACHE_MS: 60 * 60 * 1000,
  MODEL: '~google/gemini-decision-latest', // Change the model here, not in Supabase.
  BINANCE_URL: 'https://data-api.binance.vision',
  CANDLE_COUNT: 1000, // Binance's single-request maximum; helps long EMAs converge.
  CONFIRM_CANDLE_COUNT: 500, // 500 x 15m (~5.2 days) converges 15m EMAs quickly.
  CONFIRM_MIN_BARS: 150, // Minimum 15m bars (~37.5h) required for EMA100 + Wilder ADX/RSI.
};

// Constructor syntax also works with the Apps Script editor's parser.
const SCALE = BigInt('1' + '0'.repeat(24));
const ZERO = BigInt('0');
const FLAT_SKIP_KEY = 'FLAT_SKIP_UNTIL';
const HOLDING_STATE_KEY = 'HOLDING_STATE';

function runPaperTrader() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  const properties = PropertiesService.getScriptProperties();
  let session = null;
  let candleCloseAt = null;
  let indicators = {};
  let balances = null;
  let answer = null;
  let symbol = null;
  let rotation = null;
  let holding = false;
  let fallbackModelId = CONFIG.MODEL;
  try {
    // Fast-path 1: flat between 5m boundaries (0 API calls).
    if (shouldSkipFlat(properties)) {
      console.log('Flat skip until ' + new Date(Number(properties.getProperty(FLAT_SKIP_KEY))).toISOString());
      return;
    }

    // Fast-path 2: holding between 5m boundaries (0 Supabase calls, 1 Binance bookTicker call).
    // If TP/SL fires here, fall through to live Supabase verification before writing any SELL.
    let prefetchedBook = null;
    const cachedHold = readHoldingState(properties);
    if (cachedHold) {
      const book = freshBookQuote(cachedHold.symbol);
      const cachedPeak = cachedHold.peakNetPnlUsdt !== null && cachedHold.peakNetPnlUsdt !== undefined
        ? signedDecimal(cachedHold.peakNetPnlUsdt) : null;
      const check = positionCheck(
        {
          sell_fee_rate: cachedHold.sellFeeRate,
          take_profit_percent: cachedHold.tp,
          trailing_stop_percent: cachedHold.trail,
          stop_loss_percent: cachedHold.sl,
        },
        { asset: decimal(cachedHold.asset) },
        { notional_usdt: cachedHold.entryUsdt, fill_price: cachedHold.entryPrice },
        book.bid,
        cachedPeak
      );
      if (!check.trigger) {
        if (cachedPeak === null || check.peakNetPnlUsdt > cachedPeak) {
          updateHoldingPeak(properties, cachedHold, formatSignedDecimal(check.peakNetPnlUsdt));
        }
        const trailNote = check.trailingArmed
          ? `, trailing armed peak ${check.peakNetPnlPercent}% / floor ${check.trailingFloorPercent}%` : '';
        console.log(`${book.observedAt} ${cachedHold.symbol} HOLD (${check.netPnlPercent}% net${trailNote}, 1m cached check)`);
        return;
      }
      prefetchedBook = book;
    }

    const props = readSecrets();
    session = currentSession(props);
    if (!session) throw new Error('No paper-trading session exists');
    if (session.timeframe !== CONFIG.TIMEFRAME) {
      throw new Error('GAS timeframe differs from the current Supabase session');
    }
    const latest = latestRun(props, session.id);
    if (latest && latest.model_id) fallbackModelId = latest.model_id;
    balances = latest
      ? { cash: decimal(latest.cash_after), asset: decimal(latest.asset_after) }
      : { cash: decimal(session.initial_cash_usdt), asset: ZERO };
    if (latest && (!latest.symbol || !latest.symbol.endsWith('USDT'))) {
      throw new Error('Invalid active pair in latest run');
    }
    const latestCloseMs = latest ? Date.parse(latest.candle_close_at) : NaN;
    const inCurrentCandle = Number.isFinite(latestCloseMs) && latestCloseMs > Date.now();

    // Holding branch: lock the active pair, skip ranking and Gemini, check deterministic TP/SL every 1m.
    if (balances.asset > ZERO) {
      clearFlatSkipUntil(properties);
      holding = true;
      symbol = latest.symbol;
      const entry = latestBuyRun(props, session.id, symbol);
      if (!entry) throw new Error('No opening BUY run found for held position ' + symbol);
      const entryAt = entry.quote_observed_at || entry.candle_close_at;
      const prevPeak = resolvePeakNetPnl(properties, session.id, symbol, entryAt, latest);

      if (inCurrentCandle) {
        // Mid-5m check: reuse prefetched book quote if it matches the live held pair.
        const book = prefetchedBook && prefetchedBook.symbol === symbol
          ? prefetchedBook : freshBookQuote(symbol);
        const check = positionCheck(session, balances, entry, book.bid, prevPeak);
        if (!check.trigger) {
          saveHoldingState(properties, session, symbol, entryAt, formatDecimal(balances.asset),
            entry.notional_usdt, entry.fill_price, formatSignedDecimal(check.peakNetPnlUsdt), latestCloseMs);
          console.log(`${book.observedAt} ${symbol} HOLD (${check.netPnlPercent}% net, 1m check)`);
          return;
        }
        const mark = freshMarkPrice(symbol);
        const quote = Object.assign({}, book, { mark: mark });
        const interval = candleIntervalMs(CONFIG.TIMEFRAME);
        const exitCloseMs = latestCloseMs + 1;
        const exitCloseAt = new Date(exitCloseMs).toISOString();
        const exitIndicators = {
          snapshot_at: quote.observedAt,
          candle_open_at: new Date(latestCloseMs - interval).toISOString(),
          last_candle_is_closed: false,
        };
        const active = currentSession(props);
        if (!active || active.id !== session.id) return;
        const result = evaluatePosition(
          session, symbol, exitCloseAt, exitIndicators, balances, entry, quote, fallbackModelId, prevPeak
        );
        insertRun(props, result);
        setFlatSkipUntil(properties, exitCloseMs);
        console.log(`${quote.observedAt} ${symbol} ${result.action} (${result.indicators.exit_trigger}, 1m exit)`);
        return;
      }

      // 5m boundary while holding: always record a HOLD or SELL snapshot.
      let bar;
      try {
        bar = latestCandleTime(symbol);
        candleCloseAt = new Date(bar.closeTime + 1).toISOString();
        indicators = {
          snapshot_at: new Date(bar.observedAt).toISOString(),
          candle_open_at: new Date(bar.openTime).toISOString(),
          last_candle_is_closed: bar.closeTime + 1 <= bar.observedAt,
        };
      } catch (error) {
        throw new Error('Could not load the latest Binance candle: ' + error.message);
      }
      if (latest && latestCloseMs >= Date.parse(candleCloseAt)) return;

      let quote;
      try {
        quote = freshQuote(symbol);
      } catch (error) {
        throw stageError('market_data_failed', error);
      }
      const active = currentSession(props);
      if (!active || active.id !== session.id) return;

      const result = evaluatePosition(
        session, symbol, candleCloseAt, indicators, balances, entry, quote, fallbackModelId, prevPeak
      );
      insertRun(props, result);
      if (result.asset_after === '0') {
        setFlatSkipUntil(properties, Date.parse(candleCloseAt));
      } else {
        saveHoldingState(properties, session, symbol, entryAt, result.asset_after,
          entry.notional_usdt, entry.fill_price, result.indicators.peak_net_pnl_usdt, Date.parse(candleCloseAt));
      }
      console.log(`${candleCloseAt} ${symbol} ${result.action}` +
        (result.indicators.exit_trigger ? ` (${result.indicators.exit_trigger})` : ' (holding)'));
      return;
    }

    clearHoldingState(properties);

    // Flat branch: skip CoinGecko and Binance calls while the previously recorded 5m candle is still forming.
    if (inCurrentCandle) {
      setFlatSkipUntil(properties, latestCloseMs);
      console.log('Already recorded this candle. Next interval starts ' + latest.candle_close_at);
      return;
    }

    // Flat branch: rank Top-20 volume leaders by 24h gain and scan #1/#2/#3 in parallel.
    const symbolInfo = new Map();
    const ranked = rankGainers(props.coinGeckoKey, symbolInfo);
    const leaders = ranked.slice(0, CONFIG.SCAN_TOP_N);
    symbol = leaders[0].symbol;
    if (latest && symbol !== latest.symbol) {
      rotation = {
        from_symbol: latest.symbol,
        cash_before: formatDecimal(balances.cash),
        quantity: '0',
        cash_after: formatDecimal(balances.cash),
      };
    }

    const candidates = leaders.map((leader, index) => ({
      rank: index + 1,
      leader: leader,
      symbol: leader.symbol,
      snapshot5m: null,
      modelIndicators5m: null,
      primaryAnswer: null,
      confirmIndicators: null,
      confirmAnswer: null,
      finalAnswer: null,
      mtfChecked: false,
      mtfSkipReason: null,
      error: null,
    }));

    const snaps5m = candleSnapshotsBatch(candidates.map(c => c.symbol), CONFIG.TIMEFRAME);
    let primarySnap = null;
    let firstSnapError = null;
    for (let i = 0; i < candidates.length; i++) {
      if (snaps5m[i].ok) {
        candidates[i].snapshot5m = snaps5m[i].data;
        if (!primarySnap) primarySnap = snaps5m[i].data;
      } else {
        candidates[i].error = snaps5m[i].error;
        if (!firstSnapError) firstSnapError = snaps5m[i].error;
      }
    }
    if (!primarySnap) {
      // A failed candle fetch across all podium coins has no trustworthy candle identity to record.
      throw new Error('Could not load the latest Binance candle: ' + (firstSnapError ? firstSnapError.message : 'unavailable'));
    }

    const refLast = primarySnap.bars[primarySnap.bars.length - 1];
    candleCloseAt = new Date(refLast.closeTime + 1).toISOString();
    indicators = {
      top_gainers: leaders,
      top_gainers_window: CONFIG.RANK_WINDOW,
      top_gainers_volume_pool: CONFIG.VOLUME_POOL_SIZE,
      position_mode: 'flat',
      take_profit_percent: Number(session.take_profit_percent),
      trailing_stop_percent: Number(session.trailing_stop_percent || 0),
      stop_loss_percent: Number(session.stop_loss_percent),
      snapshot_at: new Date(primarySnap.observedAt).toISOString(),
      candle_open_at: new Date(refLast.openTime).toISOString(),
      last_candle_is_closed: refLast.closeTime + 1 <= primarySnap.observedAt,
    };
    if (latest && Date.parse(latest.candle_close_at) >= Date.parse(candleCloseAt)) return;

    // Build 5m technical payloads for every podium coin that has >= 300 bars aligned to this candle.
    let firstIndError = null;
    const ready5m = [];
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (!c.snapshot5m) continue;
      try {
        const lastBar = c.snapshot5m.bars[c.snapshot5m.bars.length - 1];
        if (new Date(lastBar.closeTime + 1).toISOString() !== candleCloseAt) {
          throw new Error('Mismatched 5m candle timestamp for ' + c.symbol);
        }
        if (c.snapshot5m.bars.length < 300) throw new Error('Fewer than 300 candles for ' + c.symbol);
        c.modelIndicators5m = technicalPayload(c.snapshot5m.bars, c.symbol, CONFIG.TIMEFRAME);
        ready5m.push(c);
      } catch (error) {
        c.error = stageError('indicator_failed', error);
        if (!firstIndError) firstIndError = c.error;
      }
    }
    if (!ready5m.length) {
      throw firstIndError || stageError('indicator_failed', new Error('No podium coins had enough 5m candles'));
    }

    // Ask Gemini (5m) for all ready podium coins in parallel.
    const primaryResults = askDecisionModelsBatch(props, ready5m.map(c => c.modelIndicators5m));
    let totalCost = 0;
    let costUnknown = false;
    function addCost(cost) {
      if (cost === null || cost === undefined) costUnknown = true;
      else totalCost += cost;
    }
    let firstModelError = null;
    const scored5m = [];
    for (let i = 0; i < ready5m.length; i++) {
      const c = ready5m[i];
      if (primaryResults[i].ok) {
        c.primaryAnswer = primaryResults[i].data;
        addCost(c.primaryAnswer.cost);
        scored5m.push(c);
      } else {
        const err = primaryResults[i].error;
        if (err && err.openrouterCostUsd !== undefined) addCost(err.openrouterCostUsd);
        c.error = err && err.code === 'invalid_model_response' ? err : stageError('model_failed', err);
        if (!firstModelError) firstModelError = c.error;
      }
    }
    if (!scored5m.length) {
      throw firstModelError || stageError('model_failed', new Error('All 5m model requests failed'));
    }

    // Multi-timeframe confirmation: 2/3 (5m) + 1/3 (15m).
    // Upper-bound pruning: only fetch 15m candles & call Gemini for coins that can mathematically reach threshold.
    const thresholdNum = Number(session.probability_threshold);
    const mtfQueue = [];
    for (let i = 0; i < scored5m.length; i++) {
      const c = scored5m[i];
      if (shouldConfirmHigherTimeframe(c.primaryAnswer.buy, thresholdNum)) {
        mtfQueue.push(c);
      } else {
        c.finalAnswer = c.primaryAnswer;
        c.mtfChecked = false;
        c.mtfSkipReason = 'below_primary_floor';
      }
    }

    let firstMtfError = null;
    if (mtfQueue.length) {
      const snaps15m = candleSnapshotsBatch(mtfQueue.map(c => c.symbol), CONFIG.CONFIRM_TIMEFRAME);
      const ready15m = [];
      for (let i = 0; i < mtfQueue.length; i++) {
        const c = mtfQueue[i];
        try {
          if (!snaps15m[i].ok) throw snaps15m[i].error;
          const confirmSnap = snaps15m[i].data;
          if (confirmSnap.bars.length < CONFIG.CONFIRM_MIN_BARS) {
            throw new Error(`Fewer than ${CONFIG.CONFIRM_MIN_BARS} ${CONFIG.CONFIRM_TIMEFRAME} candles for ${c.symbol}`);
          }
          c.confirmIndicators = technicalPayload(confirmSnap.bars, c.symbol, CONFIG.CONFIRM_TIMEFRAME);
          ready15m.push(c);
        } catch (error) {
          c.error = stageError('indicator_failed', error);
          if (!firstMtfError) firstMtfError = c.error;
        }
      }
      if (ready15m.length) {
        const confirmResults = askDecisionModelsBatch(props, ready15m.map(c => c.confirmIndicators));
        for (let i = 0; i < ready15m.length; i++) {
          const c = ready15m[i];
          if (confirmResults[i].ok) {
            c.confirmAnswer = confirmResults[i].data;
            addCost(c.confirmAnswer.cost);
            c.finalAnswer = blendDecisionAnswers(c.primaryAnswer, c.confirmAnswer);
            c.mtfChecked = true;
          } else {
            const err = confirmResults[i].error;
            if (err && err.openrouterCostUsd !== undefined) addCost(err.openrouterCostUsd);
            c.error = err && err.code === 'invalid_model_response' ? err : stageError('model_failed', err);
            if (!firstMtfError) firstMtfError = c.error;
          }
        }
      }
    }

    // Pick the completed podium coin with the highest BUY score (tie-break by podium rank #1 > #2 > #3).
    const completed = scored5m.filter(c => c.finalAnswer !== null);
    if (!completed.length) {
      throw firstMtfError || stageError('model_failed', new Error('15m confirmation failed for all qualifying coins'));
    }
    completed.sort((a, b) => b.finalAnswer.buy - a.finalAnswer.buy || a.rank - b.rank);
    const selected = completed[0];
    symbol = selected.symbol;
    rotation = latest && symbol !== latest.symbol ? {
      from_symbol: latest.symbol,
      cash_before: formatDecimal(balances.cash),
      quantity: '0',
      cash_after: formatDecimal(balances.cash),
    } : null;

    const selLast = selected.snapshot5m.bars[selected.snapshot5m.bars.length - 1];
    const candBySymbol = new Map(candidates.map(c => [c.symbol, c]));
    indicators = {
      top_gainers: leaders.map(l => {
        const c = candBySymbol.get(l.symbol);
        return {
          symbol: l.symbol,
          change_percent: l.change_percent,
          quote_volume_usdt: l.quote_volume_usdt,
          market_cap_rank: l.market_cap_rank,
          buy_probability: c && c.finalAnswer ? r4(c.finalAnswer.buy) : null,
          buy_probability_5m: c && c.primaryAnswer ? r4(c.primaryAnswer.buy) : null,
          buy_probability_15m: c && c.confirmAnswer ? r4(c.confirmAnswer.buy) : null,
          mtf_checked: Boolean(c && c.mtfChecked),
        };
      }),
      top_gainers_window: CONFIG.RANK_WINDOW,
      top_gainers_volume_pool: CONFIG.VOLUME_POOL_SIZE,
      position_mode: 'flat',
      take_profit_percent: Number(session.take_profit_percent),
      trailing_stop_percent: Number(session.trailing_stop_percent || 0),
      stop_loss_percent: Number(session.stop_loss_percent),
      snapshot_at: new Date(selected.snapshot5m.observedAt).toISOString(),
      candle_open_at: new Date(selLast.openTime).toISOString(),
      last_candle_is_closed: selLast.closeTime + 1 <= selected.snapshot5m.observedAt,
      mtf_timeframe: CONFIG.CONFIRM_TIMEFRAME,
      mtf_weight_primary: r4(CONFIG.PRIMARY_WEIGHT),
      mtf_weight_confirm: r4(CONFIG.CONFIRM_WEIGHT),
      buy_probability_5m: r4(selected.primaryAnswer.buy),
      mtf_checked: selected.mtfChecked,
      buy_probability_15m: selected.mtfChecked ? r4(selected.confirmAnswer.buy) : null,
      mtf_indicators: selected.mtfChecked ? selected.confirmIndicators : null,
    };
    if (!selected.mtfChecked && selected.mtfSkipReason) {
      indicators.mtf_skip_reason = selected.mtfSkipReason;
    }
    // Save dashboard timing metadata without adding it to the model's input.
    Object.assign(indicators, selected.modelIndicators5m);
    answer = Object.assign({}, selected.finalAnswer, {
      cost: costUnknown ? null : totalCost,
    });

    let market;
    try {
      market = freshMarket(symbol, symbolInfo.get(symbol)); // After inference; use new ask/bid for paper fill.
    } catch (error) {
      throw stageError('market_data_failed', error);
    }
    const active = currentSession(props);
    if (!active || active.id !== session.id) return; // Reset during inference.

    const result = buildRun(session, candleCloseAt, indicators, balances, answer, market);
    result.rotation = rotation;
    insertRun(props, result);
    if (result.asset_after === '0') {
      setFlatSkipUntil(properties, Date.parse(candleCloseAt));
    } else {
      const entryAt = result.quote_observed_at || result.candle_close_at;
      saveHoldingState(properties, session, symbol, entryAt, result.asset_after,
        result.notional_usdt, result.fill_price, null, Date.parse(candleCloseAt));
    }
    const mtfNote = indicators.mtf_checked
      ? ` [5m ${(indicators.buy_probability_5m * 100).toFixed(1)}% + ${CONFIG.CONFIRM_TIMEFRAME} ${(indicators.buy_probability_15m * 100).toFixed(1)}% -> ${(answer.buy * 100).toFixed(1)}%]`
      : '';
    const scanNote = indicators.top_gainers.length > 1
      ? ' [scan: ' + indicators.top_gainers.map(g =>
          `${g.symbol.slice(0, -4)} ${g.buy_probability === null ? 'err' : (g.buy_probability * 100).toFixed(1) + '%'}`
        ).join(' | ') + ']'
      : '';
    console.log(`${candleCloseAt} ${symbol} ${result.action}` +
      (result.skip_reason ? ` (${result.skip_reason})` : '') + mtfNote + scanNote);
  } catch (error) {
    if (session && candleCloseAt && balances && error.code &&
        ['indicator_failed', 'model_failed', 'invalid_model_response', 'market_data_failed'].includes(error.code)) {
      const props = readSecrets();
      const active = currentSession(props);
      if (active && active.id === session.id) {
        insertRun(props, {
          session_id: session.id,
          symbol: symbol,
          rotation: rotation,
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
        typeof state.symbol !== 'string' || !state.symbol.endsWith('USDT') ||
        typeof state.entryAt !== 'string' ||
        typeof state.asset !== 'string' || typeof state.entryUsdt !== 'string' ||
        typeof state.entryPrice !== 'string' || typeof state.sellFeeRate !== 'string' ||
        typeof state.tp !== 'string' || typeof state.sl !== 'string' ||
        typeof state.trail !== 'string' ||
        !Number.isFinite(until) || until <= now ||
        until - now > candleIntervalMs(CONFIG.TIMEFRAME) + 5000) {
      return null;
    }
    return state;
  } catch (_) {
    return null;
  }
}

// Preserves mid-5m trailing peaks across the 5m cache rollover for the exact same trade.
function readCachedPeak(properties, sessionId, symbol, entryAt) {
  const raw = properties.getProperty(HOLDING_STATE_KEY);
  if (!raw) return null;
  try {
    const state = JSON.parse(raw);
    if (state && state.sessionId === sessionId && state.symbol === symbol &&
        state.entryAt === entryAt && typeof state.peakNetPnlUsdt === 'string') {
      return signedDecimal(state.peakNetPnlUsdt);
    }
  } catch (_) {
    return null;
  }
  return null;
}

function resolvePeakNetPnl(properties, sessionId, symbol, entryAt, latest) {
  const cachedPeak = readCachedPeak(properties, sessionId, symbol, entryAt);
  let dbPeak = null;
  if (latest && latest.action === 'HOLD' && latest.symbol === symbol &&
      latest.entry_at === entryAt && typeof latest.peak_net_pnl_usdt === 'string') {
    try { dbPeak = signedDecimal(latest.peak_net_pnl_usdt); } catch (_) { dbPeak = null; }
  }
  if (cachedPeak === null) return dbPeak;
  if (dbPeak === null) return cachedPeak;
  return maxBig(cachedPeak, dbPeak);
}

function saveHoldingState(properties, session, symbol, entryAt, assetStr, entryUsdtStr, entryPriceStr, peakNetPnlStr, untilMs) {
  clearFlatSkipUntil(properties);
  if (!Number.isFinite(untilMs) || untilMs <= Date.now()) {
    clearHoldingState(properties);
    return;
  }
  const sellFeeRate = String(session.sell_fee_rate);
  const trail = session.trailing_stop_percent !== undefined && session.trailing_stop_percent !== null
    ? String(session.trailing_stop_percent) : '0';
  properties.setProperty(HOLDING_STATE_KEY, JSON.stringify({
    sessionId: String(session.id),
    symbol: symbol,
    entryAt: String(entryAt),
    asset: String(assetStr),
    entryUsdt: String(entryUsdtStr),
    entryPrice: String(entryPriceStr),
    sellFeeRate: sellFeeRate,
    tp: String(session.take_profit_percent),
    trail: trail,
    sl: String(session.stop_loss_percent),
    peakNetPnlUsdt: peakNetPnlStr === null || peakNetPnlStr === undefined ? null : String(peakNetPnlStr),
    until: untilMs,
  }));
}

function updateHoldingPeak(properties, state, peakNetPnlStr) {
  properties.setProperty(HOLDING_STATE_KEY, JSON.stringify(
    Object.assign({}, state, { peakNetPnlUsdt: String(peakNetPnlStr) })
  ));
}

function clearHoldingState(properties) {
  properties.deleteProperty(HOLDING_STATE_KEY);
}

function readSecrets() {
  const properties = PropertiesService.getScriptProperties();
  const result = {
    supabaseUrl: properties.getProperty('SUPABASE_URL'),
    supabaseKey: properties.getProperty('SUPABASE_SECRET_KEY'),
    openRouterKey: properties.getProperty('OPENROUTER_API_KEY'),
    coinGeckoKey: (properties.getProperty('COINGECKO_DEMO_API_KEY') || '').trim(),
  };
  if (!result.coinGeckoKey) throw new Error('Set COINGECKO_DEMO_API_KEY in Script Properties');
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

function requestJsonBatch(requests) {
  if (!requests.length) return [];
  if (requests.length === 1 || typeof UrlFetchApp === 'undefined' ||
      typeof UrlFetchApp.fetchAll !== 'function') {
    return requests.map(req => {
      try { return { ok: true, data: requestJson(req.url, req.options) }; }
      catch (error) { return { ok: false, error: error }; }
    });
  }
  const responses = UrlFetchApp.fetchAll(requests.map(req =>
    Object.assign({ url: req.url, muteHttpExceptions: true }, req.options || {})
  ));
  return responses.map(response => {
    try { return { ok: true, data: parseJsonResponse(response) }; }
    catch (error) { return { ok: false, error: error }; }
  });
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

function binanceJsonBatch(paths) {
  const results = new Array(paths.length);
  let pending = paths.map((_, idx) => idx);
  for (let attempt = 0; attempt < 3 && pending.length; attempt++) {
    const batch = requestJsonBatch(pending.map(idx => ({ url: CONFIG.BINANCE_URL + paths[idx] })));
    const nextPending = [];
    for (let i = 0; i < pending.length; i++) {
      const idx = pending[i];
      const res = batch[i];
      if (!res.ok && (res.error.status === 418 || res.error.status === 429) && attempt < 2) {
        nextPending.push(idx);
      } else {
        results[idx] = res;
      }
    }
    pending = nextPending;
    if (pending.length) Utilities.sleep(500);
  }
  return results;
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
  const select = 'id,timeframe,initial_cash_usdt::text,' +
    'probability_threshold::text,min_trade_fraction::text,max_trade_fraction::text,' +
    'minimum_trade_usdt::text,buy_fee_rate::text,sell_fee_rate::text,' +
    'take_profit_percent::text,trailing_stop_percent::text,stop_loss_percent::text';
  const rows = supabaseRequest(props, 'ai_paper_trader_sessions',
    `?select=${encodeURIComponent(select)}&order=started_at.desc,id.desc&limit=1`);
  return rows[0] || null;
}

function latestRun(props, sessionId) {
  const select = 'candle_close_at,symbol,action,model_id,cash_after::text,asset_after::text,' +
    'peak_net_pnl_usdt:indicators->>peak_net_pnl_usdt,entry_at:indicators->>entry_at';
  const rows = supabaseRequest(props, 'ai_paper_trader_runs',
    `?select=${encodeURIComponent(select)}&session_id=eq.${sessionId}` +
    '&order=candle_close_at.desc&limit=1');
  return rows[0] || null;
}

function latestBuyRun(props, sessionId, symbol) {
  const rows = supabaseRequest(props, 'ai_paper_trader_runs',
    `?select=notional_usdt::text,fill_price::text,candle_close_at,quote_observed_at` +
    `&session_id=eq.${sessionId}&symbol=eq.${encodeURIComponent(symbol)}&action=eq.BUY` +
    '&order=candle_close_at.desc&limit=1');
  return rows[0] || null;
}

function insertRun(props, row) {
  try {
    return supabaseRequest(props, 'ai_paper_trader_runs', '', 'post', row);
  } catch (error) {
    // An insert can succeed even when GAS loses the HTTP response. Read back
    // this candle before considering a retry; never submit a second trade.
    const rows = supabaseRequest(props, 'ai_paper_trader_runs',
      `?select=id,action&session_id=eq.${row.session_id}` +
      `&candle_close_at=eq.${encodeURIComponent(row.candle_close_at)}&limit=1`);
    if (rows.length) return rows;
    throw error;
  }
}

function topMarketCaps(coinGeckoKey) {
  const properties = PropertiesService.getScriptProperties();
  const cacheKey = 'COINGECKO_TOP100_V3';
  const cooldownKey = 'COINGECKO_RETRY_AT';
  const now = Date.now();
  const saved = properties.getProperty(cacheKey);
  if (saved) {
    try {
      const { fetchedAt, coins } = JSON.parse(saved);
      if (Number.isFinite(fetchedAt) && fetchedAt <= now && now - fetchedAt < CONFIG.CAP_CACHE_MS) {
        return validateFilteredCaps(coins);
      }
    } catch (_) {
      console.warn('Invalid stored CoinGecko list. Fetching a new one.');
    }
  }
  const retryAt = Number(properties.getProperty(cooldownKey));
  if (retryAt > now) {
    throw new Error('CoinGecko rate limit. Retry after ' + new Date(retryAt).toISOString());
  }
  const topUrl = 'https://api.coingecko.com/api/v3/coins/markets' +
    '?vs_currency=usd&order=market_cap_desc&per_page=100&page=1';
  const headers = { 'x-cg-demo-api-key': coinGeckoKey };
  let coins;
  const excludedLists = [];
  try {
    coins = requestJson(topUrl, { headers });
    for (const category of CONFIG.EXCLUDED_CATEGORIES) {
      const url = 'https://api.coingecko.com/api/v3/coins/markets' +
        `?vs_currency=usd&category=${encodeURIComponent(category)}&order=market_cap_desc&per_page=100&page=1`;
      excludedLists.push({ category, list: requestJson(url, { headers }) });
    }
  } catch (error) {
    // Do not spend trigger runtime sleeping or repeatedly retrying a 429.
    if (error.retryAt !== undefined) {
      const until = Number.isFinite(error.retryAt) && error.retryAt > now
        ? error.retryAt : Date.now() + 60000;
      properties.setProperty(cooldownKey, String(until));
      throw new Error('CoinGecko HTTP 429. Retry after ' + new Date(until).toISOString());
    }
    throw new Error('CoinGecko top 100 unavailable: ' + error.message);
  }
  const excludedIds = new Set();
  for (const item of excludedLists) {
    for (const id of validateExcludedIds(item.list, item.category)) excludedIds.add(id);
  }
  const { ranks, compact } = validateMarketCaps(coins, excludedIds);
  // Keep only the two public fields we need, well below the property size limit.
  properties.setProperty(cacheKey, JSON.stringify({ fetchedAt: Date.now(), coins: compact }));
  if (retryAt) properties.deleteProperty(cooldownKey);
  return ranks;
}

function validateExcludedIds(coins, category) {
  if (!Array.isArray(coins) || !coins.length) {
    throw new Error(`Incomplete CoinGecko ${category} list`);
  }
  const ids = new Set();
  for (const coin of coins) {
    if (!coin || typeof coin.id !== 'string' || !coin.id.trim()) {
      throw new Error(`Invalid CoinGecko ${category} list`);
    }
    ids.add(coin.id.trim());
  }
  return ids;
}

function validateMarketCaps(coins, stableIds) {
  // A partial list could cause a wrong selection. Never widen to all Binance pairs.
  if (!Array.isArray(coins) || coins.length !== 100) throw new Error('Incomplete CoinGecko top 100');
  const seenRanks = new Set();
  const compact = [];
  for (const coin of coins) {
    const rank = coin.market_cap_rank;
    if (!Number.isInteger(rank) || rank < 1 || rank > 100 || seenRanks.has(rank) ||
        typeof coin.symbol !== 'string' || !coin.symbol.trim() ||
        typeof coin.id !== 'string' || !coin.id.trim()) {
      throw new Error('Invalid CoinGecko top 100');
    }
    seenRanks.add(rank);
    if (stableIds && stableIds.has(coin.id.trim())) continue;
    compact.push({ symbol: coin.symbol.trim(), market_cap_rank: rank });
  }
  return { ranks: validateFilteredCaps(compact), compact };
}

function validateFilteredCaps(coins) {
  if (!Array.isArray(coins) || coins.length < 3 || coins.length > 100) {
    throw new Error('Invalid cached CoinGecko list');
  }
  const seenRanks = new Set();
  const byAsset = new Map();
  for (const coin of coins) {
    const rank = coin.market_cap_rank;
    if (!Number.isInteger(rank) || rank < 1 || rank > 100 || seenRanks.has(rank) ||
        typeof coin.symbol !== 'string' || !coin.symbol.trim()) {
      throw new Error('Invalid CoinGecko top 100');
    }
    seenRanks.add(rank);
    const asset = coin.symbol.trim().toUpperCase();
    if (byAsset.has(asset)) throw new Error('Ambiguous CoinGecko ticker: ' + asset);
    byAsset.set(asset, rank);
  }
  return byAsset;
}

function rankingWindow(windowSize) {
  const value = typeof windowSize === 'string' ? windowSize.trim() : '';
  const match = /^([1-9]\d*)([mhd])$/.exec(value);
  const amount = match ? Number(match[1]) : 0;
  const valid = match && (
    (match[2] === 'm' && amount <= 59) ||
    (match[2] === 'h' && amount <= 23) ||
    (match[2] === 'd' && amount <= 7)
  );
  if (!valid) throw new Error('Unsupported Binance ranking window: ' + windowSize);
  return value;
}

function rankGainers(coinGeckoKey, symbolMap) {
  const windowSize = rankingWindow(CONFIG.RANK_WINDOW);
  const ranks = topMarketCaps(coinGeckoKey);
  const exchange = binanceJson('/api/v3/exchangeInfo?symbolStatus=TRADING&showPermissionSets=false');
  if (!exchange || !Array.isArray(exchange.symbols)) {
    throw new Error('Binance ranking data unavailable');
  }
  if (symbolMap) {
    for (const s of exchange.symbols) {
      if (s.status === 'TRADING' && s.isSpotTradingAllowed && s.quoteAsset === 'USDT') {
        symbolMap.set(s.symbol, s);
      }
    }
  }
  const pairs = exchange.symbols.filter(s =>
    s.status === 'TRADING' && s.isSpotTradingAllowed && s.quoteAsset === 'USDT' &&
    ranks.has(s.baseAsset));
  // An incomplete ranking must not trigger a sale.
  if (pairs.length < 3) throw new Error('Incomplete Binance spot market list');
  if (pairs.length > 100) throw new Error('Too many Binance spot pairs for rolling ticker');
  const symbols = encodeURIComponent(JSON.stringify(pairs.map(p => p.symbol)));
  const tickers = binanceJson(`/api/v3/ticker?symbols=${symbols}&windowSize=${encodeURIComponent(windowSize)}`);
  if (!Array.isArray(tickers)) throw new Error('Binance ranking data unavailable');
  const tickerBySymbol = new Map(tickers.map(t => [t.symbol, t]));
  const items = pairs.map(pair => {
    const ticker = tickerBySymbol.get(pair.symbol);
    const rawPct = ticker && ticker.priceChangePercent;
    const rawVol = ticker && ticker.quoteVolume;
    if (typeof rawPct !== 'string' || !rawPct.trim() || !Number.isFinite(Number(rawPct))) {
      throw new Error(`Missing ${windowSize} change for ${pair.symbol}`);
    }
    const vol = typeof rawVol === 'string' && rawVol.trim() && Number.isFinite(Number(rawVol)) && Number(rawVol) >= 0
      ? Math.round(Number(rawVol)) : 0;
    return {
      symbol: pair.symbol,
      change_percent: Number(rawPct),
      quote_volume_usdt: vol,
      market_cap_rank: ranks.get(pair.baseAsset),
    };
  });
  // Stage 1 (crowd filter): keep Top N most-traded coins by quoteVolume in the window.
  let pool = items;
  if (CONFIG.VOLUME_POOL_SIZE > 0 && items.length > CONFIG.VOLUME_POOL_SIZE) {
    pool = items.slice().sort((a, b) =>
      b.quote_volume_usdt - a.quote_volume_usdt ||
      a.market_cap_rank - b.market_cap_rank ||
      (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0)
    ).slice(0, CONFIG.VOLUME_POOL_SIZE);
  }
  // Stage 2 (momentum filter): sort the liquid pool by rolling gain descending.
  pool.sort((a, b) =>
    b.change_percent - a.change_percent ||
    b.quote_volume_usdt - a.quote_volume_usdt ||
    (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0)
  );
  return pool;
}

function topGainers(coinGeckoKey, symbolMap) {
  return rankGainers(coinGeckoKey, symbolMap).slice(0, 3);
}

function latestCandleTime(symbol) {
  const interval = candleIntervalMs(CONFIG.TIMEFRAME);
  for (let attempt = 0; attempt < 3; attempt++) {
    const raw = binanceJson(`/api/v3/klines?symbol=${encodeURIComponent(symbol)}` +
      `&interval=${CONFIG.TIMEFRAME}&limit=1`);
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
  throw new Error(`Latest ${CONFIG.TIMEFRAME} candle timestamp is unavailable`);
}

function freshBookQuote(instrument) {
  const pair = encodeURIComponent(instrument);
  const book = binanceJson(`/api/v3/ticker/bookTicker?symbol=${pair}`);
  if (book.symbol !== instrument) {
    throw new Error('Invalid or unavailable spot book quote for ' + instrument);
  }
  const bid = decimal(book.bidPrice), ask = decimal(book.askPrice);
  if (bid <= ZERO || ask < bid) throw new Error('Bad Binance bid/ask price');
  return {
    symbol: instrument,
    baseAsset: instrument.slice(0, -4),
    bid, ask,
    observedAt: new Date().toISOString(),
  };
}

function freshMarkPrice(instrument) {
  const pair = encodeURIComponent(instrument);
  const last = binanceJson(`/api/v3/ticker/price?symbol=${pair}`);
  if (last.symbol !== instrument) {
    throw new Error('Invalid or unavailable spot mark price for ' + instrument);
  }
  const mark = decimal(last.price);
  if (mark <= ZERO) throw new Error('Bad Binance mark price');
  return mark;
}

function freshQuote(instrument) {
  const book = freshBookQuote(instrument);
  return Object.assign({}, book, { mark: freshMarkPrice(instrument) });
}

function positionCheck(session, balances, entry, bid, prevPeakUsdt) {
  const sellFeeRateStr = session.sell_fee_rate;
  const sellFeeRate = decimal(sellFeeRateStr);
  const entryUsdt = decimal(entry.notional_usdt);
  const entryPrice = decimal(entry.fill_price);
  if (entryUsdt <= ZERO) throw new Error('Invalid entry cost for held position');
  const grossProceeds = bid * balances.asset / SCALE;
  if (grossProceeds <= ZERO) throw new Error('Invalid exit value for held position');
  const exitFee = grossProceeds * sellFeeRate / SCALE;
  const netProceeds = grossProceeds - exitFee;
  const netPnlUsdt = netProceeds - entryUsdt;
  const tpRate = decimal(session.take_profit_percent);
  const slRate = decimal(session.stop_loss_percent);
  const trailRateStr = session.trailing_stop_percent !== undefined && session.trailing_stop_percent !== null
    ? session.trailing_stop_percent : '0';
  const trailRate = decimal(trailRateStr);
  const tpTargetUsdt = entryUsdt * tpRate / SCALE;
  const slTargetUsdt = entryUsdt * slRate / SCALE;
  const peakNetPnlUsdt = prevPeakUsdt !== null && prevPeakUsdt !== undefined && prevPeakUsdt > netPnlUsdt
    ? prevPeakUsdt : netPnlUsdt;
  const trailingEnabled = trailRate > ZERO;
  const trailingArmed = trailingEnabled && peakNetPnlUsdt >= tpTargetUsdt;
  let trailingFloorUsdt = null;
  let trigger = null;
  if (!trailingEnabled) {
    if (netPnlUsdt >= tpTargetUsdt) trigger = 'take_profit';
    else if (netPnlUsdt <= -slTargetUsdt) trigger = 'stop_loss';
  } else if (trailingArmed) {
    trailingFloorUsdt = peakNetPnlUsdt - entryUsdt * trailRate / SCALE;
    if (netPnlUsdt <= trailingFloorUsdt) {
      trigger = netPnlUsdt >= ZERO ? 'take_profit' : 'stop_loss';
    }
  } else if (netPnlUsdt <= -slTargetUsdt) {
    trigger = 'stop_loss';
  }
  const pctOfEntry = usdt => r4(Number(usdt * BigInt(1000000) / entryUsdt) / 10000);
  const netPnlPercent = pctOfEntry(netPnlUsdt);
  const peakNetPnlPercent = pctOfEntry(peakNetPnlUsdt);
  const trailingFloorPercent = trailingFloorUsdt === null ? null : pctOfEntry(trailingFloorUsdt);
  return {
    sellFeeRateStr, entryUsdt, entryPrice,
    grossProceeds, exitFee, netProceeds,
    netPnlUsdt, netPnlPercent,
    peakNetPnlUsdt, peakNetPnlPercent,
    trailingArmed, trailingFloorUsdt, trailingFloorPercent,
    trailRateStr, trigger,
  };
}

function evaluatePosition(session, symbol, candleCloseAt, indicators, balances, entry, market, modelId, prevPeakUsdt) {
  const check = positionCheck(session, balances, entry, market.bid, prevPeakUsdt);
  const meta = Object.assign({}, indicators, {
    position_mode: 'holding',
    entry_usdt: formatDecimal(check.entryUsdt),
    entry_price: formatDecimal(check.entryPrice),
    entry_at: entry.quote_observed_at || entry.candle_close_at,
    take_profit_percent: Number(session.take_profit_percent),
    trailing_stop_percent: Number(check.trailRateStr),
    stop_loss_percent: Number(session.stop_loss_percent),
    net_pnl_usdt: formatSignedDecimal(check.netPnlUsdt),
    net_pnl_percent: check.netPnlPercent,
    peak_net_pnl_usdt: formatSignedDecimal(check.peakNetPnlUsdt),
    peak_net_pnl_percent: check.peakNetPnlPercent,
    trailing_armed: check.trailingArmed,
    trailing_floor_percent: check.trailingFloorPercent,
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
    market: {
      bid_price: formatDecimal(market.bid),
      ask_price: formatDecimal(market.ask),
      mark_price: formatDecimal(market.mark),
    },
    mark_price: formatDecimal(market.mark),
    quote_observed_at: market.observedAt,
    cash_before: formatDecimal(balances.cash),
    asset_before: formatDecimal(balances.asset),
    cash_after: formatDecimal(balances.cash),
    asset_after: formatDecimal(balances.asset),
  };

  if (check.trigger) {
    // Paper-only full exit sells the exact held asset so buy-fee dust cannot keep the pair locked.
    row.fill_price = formatDecimal(market.bid);
    row.quantity_asset = formatDecimal(balances.asset);
    row.notional_usdt = formatDecimal(check.grossProceeds);
    row.fee_asset = 'USDT';
    row.fee_rate = check.sellFeeRateStr;
    row.fee_amount = formatDecimal(check.exitFee);
    row.cash_after = formatDecimal(balances.cash + check.grossProceeds - check.exitFee);
    row.asset_after = '0';
  }
  return row;
}

function shouldConfirmHigherTimeframe(primaryBuy, threshold) {
  if (!CONFIG.CONFIRM_TIMEFRAME || CONFIG.CONFIRM_TIMEFRAME === CONFIG.TIMEFRAME) return false;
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
  const intervals = { '5m': 300000, '15m': 900000, '30m': 1800000, '1h': 3600000 };
  if (!intervals[timeframe]) throw new Error('Unsupported timeframe: ' + timeframe);
  return intervals[timeframe];
}

function parseCandleSnapshot(raw, observedAt, timeframe, allowShort) {
  const tf = timeframe || CONFIG.TIMEFRAME;
  const interval = candleIntervalMs(tf);
  const minBars = tf === CONFIG.CONFIRM_TIMEFRAME ? CONFIG.CONFIRM_MIN_BARS : 300;
  if (!Array.isArray(raw)) throw new Error('Binance klines were not an array');
  const expectedOpen = Math.floor(observedAt / interval) * interval;
  // Binance's final kline is the current candle; include its OHLC snapshot.
  const bars = raw.map(k => ({
    openTime: Number(k[0]), closeTime: Number(k[6]),
    high: Number(k[2]), low: Number(k[3]), close: Number(k[4]),
  }));
  // A recent listing can identify the candle for a forced exit, even if
  // it lacks the bars required for indicators and a model decision.
  if ((bars.length >= minBars || (allowShort && bars.length > 0)) &&
      bars[bars.length - 1].openTime === expectedOpen &&
      bars.every(k => Number.isFinite(k.close) && Number.isFinite(k.high) &&
        Number.isFinite(k.low) && Number.isFinite(k.openTime) &&
        k.low > 0 && k.high >= k.low && k.close >= k.low && k.close <= k.high &&
        k.closeTime === k.openTime + interval - 1) &&
      bars.every((k, i) => i === 0 || k.openTime === bars[i - 1].openTime + interval)) {
    return { bars: bars, observedAt: observedAt };
  }
  return null;
}

function candleSnapshot(symbol, timeframe) {
  const tf = timeframe || CONFIG.TIMEFRAME;
  const limit = tf === CONFIG.CONFIRM_TIMEFRAME ? CONFIG.CONFIRM_CANDLE_COUNT : CONFIG.CANDLE_COUNT;
  for (let attempt = 0; attempt < 3; attempt++) {
    const raw = binanceJson(`/api/v3/klines?symbol=${encodeURIComponent(symbol)}` +
      `&interval=${tf}&limit=${limit}`);
    const parsed = parseCandleSnapshot(raw, Date.now(), tf, attempt === 2);
    if (parsed) return parsed;
    if (attempt < 2) Utilities.sleep(1500);
  }
  throw new Error(`Latest ${tf} candle snapshot is unavailable`);
}

function candleSnapshotsBatch(symbols, timeframe) {
  if (!symbols.length) return [];
  const tf = timeframe || CONFIG.TIMEFRAME;
  if (symbols.length === 1 || typeof UrlFetchApp === 'undefined' ||
      typeof UrlFetchApp.fetchAll !== 'function') {
    return symbols.map(sym => {
      try { return { ok: true, data: candleSnapshot(sym, tf) }; }
      catch (error) { return { ok: false, error: error }; }
    });
  }
  const limit = tf === CONFIG.CONFIRM_TIMEFRAME ? CONFIG.CONFIRM_CANDLE_COUNT : CONFIG.CANDLE_COUNT;
  const results = new Array(symbols.length);
  let pending = symbols.map((_, idx) => idx);
  for (let attempt = 0; attempt < 3 && pending.length; attempt++) {
    const paths = pending.map(idx =>
      `/api/v3/klines?symbol=${encodeURIComponent(symbols[idx])}&interval=${tf}&limit=${limit}`
    );
    const batch = binanceJsonBatch(paths);
    const observedAt = Date.now();
    const nextPending = [];
    for (let i = 0; i < pending.length; i++) {
      const idx = pending[i];
      const res = batch[i];
      if (!res.ok) {
        results[idx] = res;
        continue;
      }
      try {
        const parsed = parseCandleSnapshot(res.data, observedAt, tf, attempt === 2);
        if (parsed) {
          results[idx] = { ok: true, data: parsed };
        } else if (attempt < 2) {
          nextPending.push(idx);
        } else {
          results[idx] = { ok: false, error: new Error(`Latest ${tf} candle snapshot is unavailable`) };
        }
      } catch (error) {
        results[idx] = { ok: false, error: error };
      }
    }
    pending = nextPending;
    if (pending.length) Utilities.sleep(1500);
  }
  return results;
}

function r4(value) {
  if (!Number.isFinite(value)) throw new Error('Indicator is not finite');
  return Math.round(value * 10000) / 10000;
}

function calculateEMA(closes, span) {
  const alpha = 2 / (span + 1);
  const ema = [];
  closes.forEach((price, i) => {
    if (i === 0) {
      ema.push(price);
    } else {
      ema.push(alpha * price + (1 - alpha) * ema[i - 1]);
    }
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

// EMA starting from first value (for signal line over MACD)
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
  if (closes.length < period) {
    return null;
  }

  const window = closes.slice(-period);

  const middle =
    window.reduce((sum, value) => sum + value, 0) / period;

  const variance =
    window.reduce(
      (sum, value) => sum + Math.pow(value - middle, 2),
      0
    ) / period;

  const standardDeviation = Math.sqrt(variance);

  const upper = middle + multiplier * standardDeviation;
  const lower = middle - multiplier * standardDeviation;

  const currentPrice = closes[closes.length - 1];

  const percentB =
    upper === lower
      ? 0.5
      : (currentPrice - lower) / (upper - lower);

  const bandwidthPercent =
    middle === 0
      ? 0
      : ((upper - lower) / middle) * 100;

  return {
    middle,
    upper,
    lower,
    percentB,
    bandwidthPercent
  };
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
    // TradingView's DMI uses fixnan for DI and 1 when their sum is zero.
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
  const adxArr = calculateRMA(dx, period).map(value =>
    value === null ? null : 100 * value);
  return { adx: adxArr, plusDI, minusDI };
}

// Preserve at least four decimal places of precision and retain small price
// movements on low-priced pairs. Dimensionless indicators still use r4.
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
  const asset = symbol.slice(0, -4); // All selected pairs are quoted in USDT.
  const tf = indicators.timeframe || CONFIG.TIMEFRAME;
  const state = {
    data_structure: 'Fields ending _last_N are chronological lists: oldest first, newest last.',
    context: `Indicators derived from ${tf} Binance ${symbol} spot candles. ` +
      'Use only the provided values.',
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
  // Store the reported charge, including zero. Missing usage stays unknown.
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
    choice: buy >= sell ? 'BUY' : 'SELL', buy: buy, sell: sell,
    model: model,
    cost: cost,
  };
}

function askDecisionModel(props, indicators) {
  const req = buildDecisionRequest(props, indicators);
  return parseDecisionResult(requestJson(req.url, req.options));
}

function askDecisionModelsBatch(props, indicatorList) {
  if (!indicatorList.length) return [];
  if (indicatorList.length === 1 || typeof UrlFetchApp === 'undefined' ||
      typeof UrlFetchApp.fetchAll !== 'function') {
    return indicatorList.map(ind => {
      try { return { ok: true, data: askDecisionModel(props, ind) }; }
      catch (error) { return { ok: false, error: error }; }
    });
  }
  const batch = requestJsonBatch(indicatorList.map(ind => buildDecisionRequest(props, ind)));
  return batch.map(res => {
    if (!res.ok) return res;
    try { return { ok: true, data: parseDecisionResult(res.data) }; }
    catch (error) { return { ok: false, error: error }; }
  });
}

function freshMarket(instrument, cachedSymbol) {
  const pair = encodeURIComponent(instrument);
  const book = binanceJson(`/api/v3/ticker/bookTicker?symbol=${pair}`);
  const last = binanceJson(`/api/v3/ticker/price?symbol=${pair}`);
  let symbol = cachedSymbol;
  if (!symbol) {
    const exchange = binanceJson(`/api/v3/exchangeInfo?symbol=${pair}`);
    symbol = exchange.symbols && exchange.symbols[0];
  }
  if (!symbol || symbol.symbol !== instrument || symbol.status !== 'TRADING' ||
      !symbol.isSpotTradingAllowed || symbol.quoteAsset !== 'USDT' ||
      book.symbol !== instrument || last.symbol !== instrument) {
    throw new Error('Invalid or unavailable spot market for ' + instrument);
  }
  const filters = symbol.filters || [];
  const lot = filters.find(f => f.filterType === 'LOT_SIZE');
  const marketLot = filters.find(f => f.filterType === 'MARKET_LOT_SIZE');
  if (!lot || !marketLot) throw new Error('Missing Binance quantity filters');
  const bid = decimal(book.bidPrice), ask = decimal(book.askPrice);
  const mark = decimal(last.price);
  if (bid <= ZERO || ask < bid || mark <= ZERO) throw new Error('Bad Binance price');

  const steps = [lot.stepSize, marketLot.stepSize].map(decimal).filter(v => v > ZERO);
  if (!steps.length) throw new Error('Missing Binance quantity step');
  const step = steps.reduce((a, b) => lcm(a, b));
  const minQty = maxBig(decimal(lot.minQty), decimal(marketLot.minQty));
  const maxCandidates = [lot.maxQty, marketLot.maxQty].map(decimal).filter(v => v > ZERO);
  const maxQty = maxCandidates.reduce((a, b) => minBig(a, b));
  const notionals = filters.filter(f => ['NOTIONAL', 'MIN_NOTIONAL'].includes(f.filterType));
  let minNotional = ZERO, maxNotional = null;
  let filterPrice = mark;
  for (const f of notionals) {
    const applyMin = f.filterType === 'MIN_NOTIONAL' ? f.applyToMarket : f.applyMinToMarket;
    const applyMax = f.filterType === 'NOTIONAL' && f.applyMaxToMarket;
    if (!applyMin && !applyMax) continue;
    const minutes = Number(f.avgPriceMins || 0);
    if (minutes > 0) {
      const avg = binanceJson(`/api/v3/avgPrice?symbol=${pair}`);
      if (Number(avg.mins) !== minutes) throw new Error('Binance average-price window differs from filter');
      filterPrice = decimal(avg.price);
    }
    if (applyMin) minNotional = maxBig(minNotional, decimal(f.minNotional));
    if (applyMax && decimal(f.maxNotional) > ZERO) {
      const limit = decimal(f.maxNotional);
      maxNotional = maxNotional === null ? limit : minBig(maxNotional, limit);
    }
  }
  return {
    baseAsset: symbol.baseAsset, bid, ask, mark, filterPrice, step, minQty, maxQty,
    minNotional, maxNotional,
    observedAt: new Date().toISOString(),
  };
}

function buildRun(session, candleCloseAt, indicators, balances, answer, market) {
  const cash = balances.cash, asset = balances.asset;
  const winning = decimal(Math.max(answer.buy, answer.sell).toFixed(12));
  const threshold = decimal(session.probability_threshold);
  const row = {
    session_id: session.id,
    candle_close_at: candleCloseAt,
    symbol: indicators.instrument,
    model_id: answer.model || CONFIG.MODEL,
    openrouter_cost_usd: answer.cost,
    indicators: indicators,
    buy_probability: answer.buy,
    sell_probability: answer.sell,
    selected_signal: answer.choice,
    action: 'HOLD',
    market: {
      bid_price: formatDecimal(market.bid), ask_price: formatDecimal(market.ask),
      mark_price: formatDecimal(market.mark),
      filter_price: formatDecimal(market.filterPrice),
      quantity_step: formatDecimal(market.step),
      min_quantity: formatDecimal(market.minQty),
      max_quantity: formatDecimal(market.maxQty),
      min_notional: formatDecimal(market.minNotional),
      max_notional: market.maxNotional === null ? null : formatDecimal(market.maxNotional),
    },
    mark_price: formatDecimal(market.mark),
    quote_observed_at: market.observedAt,
    cash_before: formatDecimal(cash), asset_before: formatDecimal(asset),
    cash_after: formatDecimal(cash), asset_after: formatDecimal(asset),
  };
  if (winning < threshold) return row;
  const minFraction = decimal(session.min_trade_fraction);
  const maxFraction = decimal(session.max_trade_fraction);
  const fraction = minFraction +
    (winning - threshold) * (maxFraction - minFraction) / (SCALE - threshold);
  row.trade_fraction = formatDecimal(fraction);
  const buy = answer.choice === 'BUY';
  const price = buy ? market.ask : market.bid;
  const target = buy ? (cash * fraction / SCALE) * SCALE / price : asset * fraction / SCALE;
  const quantity = target / market.step * market.step;
  const notional = price * quantity / SCALE;
  const filterNotional = market.filterPrice * quantity / SCALE;
  let reason = null;
  if (buy && cash === ZERO) reason = 'no_cash';
  else if (!buy && asset === ZERO) reason = 'no_asset';
  else if (quantity === ZERO || quantity < market.minQty) reason = 'below_minimum_quantity';
  else if (notional < decimal(session.minimum_trade_usdt)) reason = 'below_minimum_trade';
  else if (filterNotional < market.minNotional) reason = 'below_exchange_minimum_notional';
  else if (quantity > market.maxQty) reason = 'above_exchange_maximum_quantity';
  else if (market.maxNotional !== null && filterNotional > market.maxNotional) {
    reason = 'above_exchange_maximum_notional';
  }
  if (reason) {
    row.action = 'SKIP'; row.skip_reason = reason;
    return row;
  }
  const buyFeeRateStr = session.buy_fee_rate;
  const sellFeeRateStr = session.sell_fee_rate;
  row.action = answer.choice;
  row.fill_price = formatDecimal(price);
  row.quantity_asset = formatDecimal(quantity);
  row.notional_usdt = formatDecimal(notional);
  if (buy) {
    const fee = quantity * decimal(buyFeeRateStr) / SCALE;
    row.fee_rate = buyFeeRateStr;
    row.fee_asset = market.baseAsset; row.fee_amount = formatDecimal(fee);
    row.cash_after = formatDecimal(cash - notional);
    row.asset_after = formatDecimal(asset + quantity - fee);
  } else {
    const fee = notional * decimal(sellFeeRateStr) / SCALE;
    row.fee_rate = sellFeeRateStr;
    row.fee_asset = 'USDT'; row.fee_amount = formatDecimal(fee);
    row.cash_after = formatDecimal(cash + notional - fee);
    row.asset_after = formatDecimal(asset - quantity);
  }
  return row;
}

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
  if (!match) throw new Error('Invalid decimal value');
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

function gcd(a, b) {
  while (b !== ZERO) { const t = a % b; a = b; b = t; }
  return a;
}
function lcm(a, b) { return a / gcd(a, b) * b; }
function minBig(a, b) { return a < b ? a : b; }
function maxBig(a, b) { return a > b ? a : b; }
function stageError(code, error) {
  const result = new Error(error.message);
  result.code = code;
  return result;
}
