// [BACKEND · Express] src/Email/easternTime.js
// Every clock time printed on an itinerary (start date, delivery appointment ...) is EASTERN time. This turns such a
// wall-clock time into a real moment (UTC) so it is stored correctly and shown right in every time zone.
//
// ITINERARY_TIMEZONE (default America/Toronto) = Eastern with daylight saving handled automatically:
//   Sep 8, 7:00 AM  -> 7:00 AM EDT (UTC-4)        Jan 8, 7:00 AM -> 7:00 AM EST (UTC-5)
// If you really want a FIXED UTC-5 all year (no daylight saving), set ITINERARY_TIMEZONE=Etc/GMT+5.

const DEFAULT_ZONE = 'America/Toronto';
const zone = () => process.env.ITINERARY_TIMEZONE || DEFAULT_ZONE;

/** Offset (ms) of `timeZone` from UTC at the instant `utcMs` (negative west of Greenwich). */
function offsetMs(utcMs, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** { year, month (1-12), day, hour (0-23), minute } as printed in Eastern time -> ISO string in UTC. */
function easternToIso({ year, month, day, hour = 0, minute = 0 }, timeZone = zone()) {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  let guess = wall - offsetMs(wall, timeZone);
  guess = wall - offsetMs(guess, timeZone); // second pass settles the hours around a daylight-saving change
  return new Date(guess).toISOString();
}

/** Display helper for messages: "Tue, Sep 8, 7:00 AM" in Eastern. */
function formatEastern(iso, timeZone = zone()) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(new Date(iso));
}

module.exports = { easternToIso, formatEastern, offsetMs, zone };
