const pine = (name, body, overlay = true) => {
  const colors = [
    ...new Set(
      body.match(/color\.(?:orange|green|blue|aqua|purple|red|yellow)\b/g) ?? []
    )
  ];
  for (const color of colors)
    body = body.replaceAll(color, color.replace('.', '_'));
  const inputs = colors
    .map(
      (color) =>
        `${color.replace('.', '_')} = input.color(${color}, "${color.slice(6)} series color")`
    )
    .join('\n');
  return {
    name,
    script: `//@version=6\nindicator("${name}", overlay=${overlay})\n${inputs}\n${body}`
  };
};

export const BUILTIN_INDICATORS = [
  pine(
    'Bull Market Support Band',
    `smaLength = input.int(20, "SMA weeks", minval=1, maxval=500)
emaLength = input.int(21, "EMA weeks", minval=1, maxval=500)
s = request.security(syminfo.tickerid, "W", ta.sma(close, smaLength))
e = request.security(syminfo.tickerid, "W", ta.ema(close, emaLength))
p1 = plot(s, "Weekly SMA", color=color.orange, linewidth=2)
p2 = plot(e, "Weekly EMA", color=color.green, linewidth=2)
fill(p1, p2, color=color.new(color.green, 80))`
  ),
  pine(
    '200-week Moving Average',
    `length = input.int(200, "Weeks", minval=1, maxval=500)
average = request.security(syminfo.tickerid, "W", ta.sma(close, length))
plot(average, "Weekly SMA", color=color.blue, linewidth=2)`
  ),
  pine(
    'Configurable SMA',
    `length = input.int(50, "Length", minval=1, maxval=3000)
plot(ta.sma(close, length), "SMA", color=color.orange, linewidth=2)`
  ),
  pine(
    'Configurable EMA',
    `length = input.int(21, "Length", minval=1, maxval=3000)
plot(ta.ema(close, length), "EMA", color=color.aqua, linewidth=2)`
  ),
  pine(
    'RSI',
    `length = input.int(14, "Length", minval=2, maxval=500)
plot(ta.rsi(close, length), "RSI", color=color.purple)
hline(70, "Overbought", color=color.red)
hline(30, "Oversold", color=color.green)`,
    false
  ),
  pine(
    'MACD',
    `fast = input.int(12, "Fast", minval=1, maxval=500)
slow = input.int(26, "Slow", minval=1, maxval=500)
signalLength = input.int(9, "Signal", minval=1, maxval=500)
[macdLine, signalLine, histogram] = ta.macd(close, fast, slow, signalLength)
plot(macdLine, "MACD", color=color.blue)
plot(signalLine, "Signal", color=color.orange)
plot(histogram, "Histogram", color=histogram >= 0 ? color.green : color.red, style=plot.style_histogram)`,
    false
  ),
  pine(
    'Bollinger Bands',
    `length = input.int(20, "Length", minval=2, maxval=1000)
multiple = input.float(2.0, "Standard deviations", minval=0.1, maxval=10)
middle = ta.sma(close, length)
deviation = multiple * ta.stdev(close, length)
plot(middle, "Basis", color=color.blue)
upper = plot(middle + deviation, "Upper", color=color.orange)
lower = plot(middle - deviation, "Lower", color=color.orange)
fill(upper, lower, color=color.new(color.blue, 90))`
  ),
  pine(
    'Pi Cycle Top',
    `fastLength = input.int(111, "Fast days", minval=1, maxval=1000)
slowLength = input.int(350, "Slow days", minval=1, maxval=1000)
fast = request.security(syminfo.tickerid, "D", ta.sma(close, fastLength))
slow = request.security(syminfo.tickerid, "D", ta.sma(close, slowLength)) * 2
plot(fast, "Daily SMA 111", color=color.orange, linewidth=2)
plot(slow, "2 x Daily SMA 350", color=color.green, linewidth=2)`
  ),
  pine(
    'Logarithmic Regression Bands',
    `length = input.int(365, "Fit window (chart bars)", minval=20, maxval=3000)
origin = input.time(1230940800000, "Time origin (UTC)")
multiple = input.float(1.0, "Band sigma spacing", minval=0.1, maxval=5.0)
x = math.log(math.max(1.0, (time - origin) / 86400000.0 + 1.0))
y = math.log(close)
mx = ta.sma(x, length)
my = ta.sma(y, length)
mxx = ta.sma(x * x, length)
mxy = ta.sma(x * y, length)
myy = ta.sma(y * y, length)
slope = (mxy - mx * my) / math.max(mxx - mx * mx, 0.000000000001)
intercept = my - slope * mx
fit = intercept + slope * x
sigma = math.sqrt(math.max(0.0, myy - intercept * my - slope * mxy)) * multiple
plot(math.exp(fit), "Log-log fit", color=color.yellow, linewidth=2)
p2 = plot(math.exp(fit + 2 * sigma), "+2 sigma", color=color.red)
p1 = plot(math.exp(fit + sigma), "+1 sigma", color=color.orange)
n1 = plot(math.exp(fit - sigma), "-1 sigma", color=color.aqua)
n2 = plot(math.exp(fit - 2 * sigma), "-2 sigma", color=color.green)
fill(p2, p1, color=color.new(color.red, 85))
fill(p1, n1, color=color.new(color.yellow, 92))
fill(n1, n2, color=color.new(color.green, 85))`
  )
];

export const STARTER_SCRIPT = `//@version=6
indicator("My moving average", overlay=true)
length = input.int(20, "Length", minval=1, maxval=3000)
plot(ta.sma(close, length), "SMA", color=color.orange, linewidth=2)
`;

BUILTIN_INDICATORS.push(
  pine(
    'US net liquidity (FRED initial releases)',
    `// Native FRED units: WALCL/WDTGAL millions USD; RRP billions USD.
fed = request.security("FRED:WALCL", "W", close)
tga = request.security("FRED:WDTGAL", "W", close)
rrp = request.security("FRED:RRPONTSYD", "W", close)
plot((fed * 1e6 - tga * 1e6 - rrp * 1e9) / 1e12, "USD trillions", color=color.orange, linewidth=2)`,
    false
  ),
  pine(
    'Bitcoin market capitalization (Coin Metrics)',
    `cap = request.security("COINMETRICS:btc:CapMrktCurUSD", "D", close)
plot(cap / 1e12, "BTC market cap, USD trillions", color=color.orange, linewidth=2)`,
    false
  ),
  pine(
    'Eight-bank balance sheets (monthly research)',
    `// BIS native balances are billions in the stated local currency.
// Latest revised observations, NOT point-in-time backtest data.
// Enable latest-revised macro research explicitly. No missing bank is treated as zero.
us = request.security("BIS:US", "M", close)
eu = request.security("BIS:XM", "M", close)
jp = request.security("BIS:JP", "M", close)
cn = request.security("BIS:CN", "M", close)
gb = request.security("BIS:GB", "M", close)
ca = request.security("BIS:CA", "M", close)
au = request.security("BIS:AU", "M", close)
nz = request.security("BIS:NZ", "M", close)
eur = request.security("ECB:EURUSD", "M", close)
jpy = request.security("ECB:JPYUSD", "M", close)
cny = request.security("ECB:CNYUSD", "M", close)
gbp = request.security("ECB:GBPUSD", "M", close)
cad = request.security("ECB:CADUSD", "M", close)
aud = request.security("ECB:AUDUSD", "M", close)
nzd = request.security("ECB:NZDUSD", "M", close)
gross = (us + eu*eur + jp*jpy + cn*cny + gb*gbp + ca*cad + au*aud + nz*nzd) / 1000
plot(gross, "Gross balance sheets, USD trillions", color=color.orange, linewidth=2)`,
    false
  )
);
