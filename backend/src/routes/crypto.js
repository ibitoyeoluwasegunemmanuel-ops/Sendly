const express = require('express');
const router  = express.Router();
const axios   = require('axios');
const { authenticate } = require('../middleware/auth');

// GET /api/crypto/prices — live from CoinGecko
router.get('/prices', async (req, res) => {
  try {
    const ids = 'bitcoin,ethereum,tether,binancecoin,solana';
    const { data } = await axios.get(
      `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd,ngn&include_24hr_change=true`,
      { timeout: 8000 }
    );
    const fxRate = 1540; // fallback USD/NGN
    const prices = Object.entries(data).map(([id, v]) => ({
      id,
      symbol: { bitcoin:'BTC', ethereum:'ETH', tether:'USDT', binancecoin:'BNB', solana:'SOL' }[id],
      priceUsd: v.usd || 0,
      priceNgn: v.ngn || (v.usd * fxRate),
      change24h: v.usd_24h_change || 0,
    }));
    res.json({ success: true, data: { prices, timestamp: new Date().toISOString() } });
  } catch (err) {
    // Fallback static prices
    res.json({ success: true, data: { prices: [
      { id:'bitcoin',     symbol:'BTC',  priceNgn:130200000, change24h:-2.4 },
      { id:'ethereum',    symbol:'ETH',  priceNgn:5400000,   change24h:1.8  },
      { id:'tether',      symbol:'USDT', priceNgn:1540,      change24h:0.1  },
      { id:'binancecoin', symbol:'BNB',  priceNgn:580000,    change24h:3.2  },
      { id:'solana',      symbol:'SOL',  priceNgn:230000,    change24h:5.1  },
    ], source: 'fallback' } });
  }
});

// POST /api/crypto/buy — placeholder
router.post('/buy', authenticate, async (req, res) => {
  res.json({ success: false, error: 'Crypto trading integration pending. Coming soon!', code: 'COMING_SOON' });
});

// POST /api/crypto/sell — placeholder
router.post('/sell', authenticate, async (req, res) => {
  res.json({ success: false, error: 'Crypto trading integration pending. Coming soon!', code: 'COMING_SOON' });
});

module.exports = router;
