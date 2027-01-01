import { useState } from 'react'
import { Coins, Lock, Radar } from 'lucide-react'
import { Hint } from './Controls'
import { age, amount, baseAsset, coinIconUrls, compactVolume, dateTime, inputTime, isHoldingRun, number, percent, positionInfo, rankingVolumePool, rankingWindow, relativeLead, switchLeadThreshold, topGainersList, unitPrice } from '../lib/portfolio'

export function CoinIcon({ asset, className = 'asset-icon', size = 20, bare = false }) {
  const urls = coinIconUrls(asset)
  const [index, setIndex] = useState(0)
  const src = urls[index]
  if (!src) return bare ? <Coins size={size} /> : <span className={className}><Coins size={size} /></span>
  return <span className={`${className} has-logo`}>
    <img src={src} alt={`${asset} logo`} referrerPolicy="no-referrer" decoding="async"
      onError={() => setIndex(i => i + 1)} />
  </span>
}

export function Ranking({ run, session }) {
  const leaders = topGainersList(run)
  if (!leaders) {
    if (!isHoldingRun(run)) return null
    const info = positionInfo(run, session)
    const tp = info.takeProfitPercent === null ? '2' : amount(info.takeProfitPercent * 100, 2).replace(/\.?0+$/, '')
    const sl = info.stopLossPercent === null ? '2' : amount(info.stopLossPercent * 100, 2).replace(/\.?0+$/, '')
    const asset = baseAsset(run.symbol)
    const exited = run.action === 'SELL'
    return <section className="ranking ranking-locked" aria-label="Position lock status">
      <div className="locked-label"><Lock size={14} /><div>
        <strong>{exited ? `Position closed · ${info.exitTrigger === 'take_profit' ? 'Take profit' : 'Stop loss'}` : 'Position locked · Rotation paused'}</strong>
        <small>{exited
          ? `Sold 100% of ${asset} · next run scans the top 3 gainers`
          : `Holding ${asset} until +${tp}% TP or −${sl}% SL (net PnL)`}</small>
      </div></div>
      {info.entryPrice !== null && <div className="locked-meta">
        <span>Entry <strong>{unitPrice(info.entryPrice)}</strong></span>
        {info.netPnlPercent !== null && <span>Net PnL <strong className={info.netPnlPercent >= 0 ? 'positive' : 'negative'}>{percent(info.netPnlPercent)}</strong></span>}
      </div>}
    </section>
  }
  const windowLabel = rankingWindow(run) || '24h'
  const volumePool = rankingVolumePool(run)
  const threshold = switchLeadThreshold(run)
  const lead = relativeLead(run)
  const thresholdLabel = threshold === null ? null : `${Number((threshold * 100).toFixed(2))}%`
  const entries = leaders.map((coin, index) => ({ ...coin, rank: index + 1 }))
  const activeRank = number(run?.indicators?.active_pair_rank)
  const activeChange = number(run?.indicators?.active_pair_change_percent)
  if (run?.symbol && !entries.some(coin => coin.symbol === run.symbol) && activeRank > 0 && activeChange !== null) {
    entries.push({
      rank: activeRank,
      symbol: run.symbol,
      change_percent: activeChange,
      market_cap_rank: number(run?.indicators?.active_pair_market_cap_rank),
    })
  }
  let leadNote = ''
  if (thresholdLabel) {
    if (run.symbol !== leaders[0].symbol && lead !== null) {
      leadNote = ` · #1 lead ${percent(lead * 100, 2)} / ${thresholdLabel}`
    } else if (run.rotation) {
      leadNote = lead !== null
        ? ` · Switched at ${percent(lead * 100, 2)} lead`
        : ' · Switched (left top 100)'
    }
  }
  return <section className="ranking" aria-label={`Recorded ${windowLabel} gainers`}>
    <div><strong>Top gainers · {windowLabel}{volumePool && <> · <Hint text={`Filtered to the top ${volumePool} most-traded coins by ${windowLabel} USDT volume before sorting by gain`}><span>Top {volumePool} vol</span></Hint></>}{leaders.every(coin => coin.market_cap_rank) && <> · <Hint text="CoinGecko top 100, excluding stablecoins and tokenized commodities"><span>Top 100 by cap</span></Hint></>}</strong><small>Run at {dateTime(inputTime(run))} UTC{leadNote}</small></div>
    <ol>{entries.map(({ symbol, change_percent, quote_volume_usdt, buy_probability, buy_probability_5m, buy_probability_15m, mtf_checked, market_cap_rank, rank }) => {
      const volText = compactVolume(quote_volume_usdt)
      const buyPct = number(buy_probability)
      const b5 = number(buy_probability_5m)
      const b15 = number(buy_probability_15m)
      const buyHint = buyPct === null ? null : mtf_checked && b5 !== null && b15 !== null
        ? `5m ${(b5 * 100).toFixed(1)}% · 15m ${(b15 * 100).toFixed(1)}% → ${(buyPct * 100).toFixed(1)}%`
        : `5m ${(buyPct * 100).toFixed(1)}% (15m skipped)`
      return <li key={symbol} className={symbol === run.symbol ? 'active-pair' : ''}>
        <span>#{rank}</span>
        <Hint text={market_cap_rank && `Market cap rank #${market_cap_rank}`}><strong>{baseAsset(symbol)}</strong></Hint>
        <span className={change_percent >= 0 ? 'positive' : 'negative'}>{percent(change_percent, 2)}</span>
        {volText && <span className="ranking-vol" title={`${windowLabel} USDT volume`}>{volText}</span>}
        {buyPct !== null && <Hint text={buyHint}><span className="ranking-buy">Buy {(buyPct * 100).toFixed(1)}%</span></Hint>}
        {symbol === run.symbol && <small>Active</small>}
      </li>
    })}</ol>
  </section>
}

export default function Market({ run, session, quote, fresh, now }) {
  if (!session) return null
  if (!run) return <div className="market-strip">
    <div className="market-identity"><span className="asset-icon"><Radar size={20} /></span>
      <div><strong>Waiting for the first pair</strong>
        <small>The first run filters CoinGecko’s top 100 to the top 20 most-traded Binance Spot USDT pairs by 24h volume and scans the top 3 gainers.</small>
      </div>
    </div>
  </div>
  const asset = baseAsset(run.symbol)
  return <div className="market-block">
    <div className="market-strip">
      <div className="market-identity"><CoinIcon key={asset} asset={asset} />
        <div><strong>{asset} / USDT</strong><small>Binance spot</small></div>
      </div>
      <div className="market-price">
        <strong>{unitPrice(quote?.price)}</strong>
        {quote?.change != null && <span className={quote.change >= 0 ? 'positive' : 'negative'}>{percent(quote.change)} <small>24h</small></span>}
      </div>
      {quote?.high != null && <div className="market-range">
        <span>24h high<strong>{unitPrice(quote.high)}</strong></span>
        <span>24h low<strong>{unitPrice(quote.low)}</strong></span>
      </div>}
      <div className="feed-status"><span className={`tiny-dot ${fresh ? '' : 'muted-dot'}`} />
        <div>{fresh ? 'Live market' : quote ? 'Last known price' : 'Market unavailable'}
          <small>{quote ? `Updated ${age(quote.receivedAt, now).toLowerCase()}` : 'Waiting for a quote'}</small>
        </div>
      </div>
    </div>
    <Ranking run={run} session={session} />
  </div>
}
