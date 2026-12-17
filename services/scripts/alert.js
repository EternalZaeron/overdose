// Alert for a failed unit: always logged (journald priority "alert" via the <1> prefix);
// also POSTed to ALERT_WEBHOOK_URL as {"text": ...} when set.
const unit = process.argv[2] ?? 'unknown unit';
const text = `TBILL lending: ${unit} failed on ${process.env.HOSTNAME ?? 'server'} at ${new Date().toISOString()}`;
console.log(`<1>${text}`);
const url = process.env.ALERT_WEBHOOK_URL;
if (url) {
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
    if (!res.ok) console.log(`<3>alert webhook HTTP ${res.status}`);
  } catch (e) {
    console.log(`<3>alert webhook failed: ${e?.message ?? e}`);
  }
}
