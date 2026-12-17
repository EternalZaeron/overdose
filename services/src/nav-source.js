// Where the publisher gets the fund's NAV.
//
// A real issuer plugs its fund administrator's NAV in here. For the testnet demo this is
// a money-market-style accrual: the NAV is struck once per business day (Mon-Fri) at
// STRIKE_HOUR_UTC and grows by APY x days / 365 (actual/365) since the previous strike.
// No strike on Saturday or Sunday: over a weekend the target stays at Friday's NAV, so the
// publisher only re-attests it (heartbeat).

const DAY = 86_400;

/** Unix time of the latest business-day strike at or before `t`. */
export function latestStrike(t, strikeHourUtc = 21) {
  let day = Math.floor(t / DAY) * DAY;
  for (let i = 0; i < 8; i++, day -= DAY) {
    const weekday = new Date(day * 1000).getUTCDay(); // 0 Sun .. 6 Sat
    const strike = day + strikeHourUtc * 3600;
    if (weekday >= 1 && weekday <= 5 && strike <= t) return strike;
  }
  throw new Error('unreachable');
}

/**
 * Target NAV at `now` given the last published NAV `{ price, timestamp }` (bigint price,
 * seconds timestamp). Unchanged until a new strike happens after the last publication.
 */
export function accrualTarget({ last, now, apyBps = 450, strikeHourUtc = 21 }) {
  const strike = latestStrike(now, strikeHourUtc);
  const lastTs = Number(last.timestamp);
  if (lastTs >= strike) return last.price;
  const days = Math.round((strike - latestStrike(lastTs, strikeHourUtc)) / DAY);
  if (days <= 0) return last.price;
  const den = 365n * 10_000n;
  return (last.price * (den + BigInt(apyBps) * BigInt(days))) / den;
}
