import { useState } from 'react'
import { Coins, Radar } from 'lucide-react'
import { Hint } from './Controls'
import { age, baseAsset, coinIconUrls, dateTime, inputTime, percent, unitPrice } from '../lib/portfolio'

function CoinIcon({ asset }) {
  const urls = coinIconUrls(asset)
  const [index, setIndex] = useState(0)
  const src = urls[index]
  if (!src) return <span className="asset-icon"><Coins size={20} /></span>
  return <span className="asset-icon has-logo">
    <img src={src} alt={`${asset} logo`} referrerPolicy="no-referrer" decoding="async"
      onError={() => setIndex(i => i + 1)} />
  </span>
}

export function Ranking({ run }) {
  const leaders = run?.indicators?.top_gainers_24h
  if (!Array.isArray(leaders) || !leaders.length) return null
  return <section className="ranking" aria-label="Recorded 24-hour gainers">
    <div><strong>Top gainers · 24h{leaders.every(coin => coin.market_cap_rank) && ' · Top 100 by cap'}</strong><small>Run at {dateTime(inputTime(run))} UTC</small></div>
    <ol>{leaders.map(({ symbol, change_percent, market_cap_rank }, index) =>
      <li key={symbol} className={symbol === run.symbol ? 'active-pair' : ''}>
        <span>#{index + 1}</span>
        <Hint text={market_cap_rank && `Market cap rank #${market_cap_rank}`}><strong>{baseAsset(symbol)}</strong></Hint>
        <span className={change_percent >= 0 ? 'positive' : 'negative'}>{percent(change_percent, 3)}</span>
        {symbol === run.symbol && <small>Active</small>}
      </li>
    )}</ol>
  </section>
}

export default function Market({ run, session, quote, fresh, now }) {
  if (!session) return null
  if (!run) return <div className="market-strip">
    <div className="market-identity"><span className="asset-icon"><Radar size={20} /></span>
      <div><strong>Waiting for the first pair</strong>
        <small>The first run selects the largest 24-hour gain among Binance Spot USDT pairs in CoinGecko’s top 100 by market cap.</small>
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
    <Ranking run={run} />
  </div>
}
