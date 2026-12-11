// [BACKEND · Express] src/Email/parsers/crystalItineraryV1.js
// Reads the text of the "Driver Trip Itinerary" PDF (the Crystal Reports layout every organization uses today).
// Input is the text from `pdftotext -layout`; output is plain data. NO database here, so it can be tested alone.
// If a carrier ever changes the layout, add a second profile next to this one (see parsers/index.js).
//
// Rules:
//  - the document is cut into STOPS (ACQUIRE, HOOK, BORDER CROSSING, DELIVER ...); every DELIVER ends one LEG (ride);
//  - a leg's direction comes from its first and last stop: Canada -> USA = outbound, USA -> Canada = inbound;
//  - times are Eastern clock times (see easternTime.js);
//  - anything missing or odd is reported in `problems` (never guessed), so a person can look at it.
const { easternToIso } = require('../easternTime');

const PROFILE_ID = 'crystal_driver_itinerary_v1';

const CA_CODES = new Set(['AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT']);
const US_CODES = new Set((
  'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'
).split(' '));
const MONTHS = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
const WEEKDAYS = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };

const countryOf = (code) => (CA_CODES.has(code) ? 'CA' : US_CODES.has(code) ? 'US' : null);

const STOP_TYPES = [
  ['BORDER CROSSING', 'border'], ['ACQUIRE', 'acquire'], ['HOOK', 'hook'], ['DROP', 'drop'], ['DELIVER', 'deliver'],
  ['PICK UP', 'pickup'], ['PICKUP', 'pickup'], ['LOAD', 'pickup'], ['RETURN', 'return'], ['EMPTY', 'empty'],
];
const STOP_RE = new RegExp(`^\\s*(${STOP_TYPES.map(([k]) => k).join('|')})\\s*\\(\\s*([^(),]+?)\\s*,\\s*([A-Z]{2})\\s*\\)\\s*(.*)$`);
const stopType = (word) => (STOP_TYPES.find(([k]) => k === word) || [])[1];

const toHour24 = (h, ap) => (Number(h) % 12) + (ap === 'PM' ? 12 : 0);
const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
const firstCol = (line) => line.trim().split(/\s{2,}/)[0].trim();

/** "Sep 07, 2026 06:00 AM" parts -> { year, month, day, hour, minute } (as printed). */
function startParts(text) {
  const m = /Start Date:\s*([A-Za-z]{3})[a-z]*\s+(\d{1,2}),\s*(\d{4})\s+(\d{1,2}):(\d{2})\s*(AM|PM)/i.exec(text);
  if (!m || !MONTHS[m[1].toUpperCase()]) return null;
  return { year: +m[3], month: MONTHS[m[1].toUpperCase()], day: +m[2], hour: toHour24(m[4], m[6].toUpperCase()), minute: +m[5] };
}

/** "APPOINTMENT - TUE, SEP 8 AT 7:00 AM": the year is not printed, so pick the year (from the start date) whose weekday matches. */
function appointmentParts(text, start) {
  const m = /APPOINTMENT\s*-\s*([A-Z]{3})[A-Z]*,\s*([A-Z]{3})[A-Z]*\s+(\d{1,2})\s+AT\s+(\d{1,2}):(\d{2})\s*(AM|PM)/i.exec(text);
  if (!m || !MONTHS[m[2].toUpperCase()]) return null;
  const month = MONTHS[m[2].toUpperCase()];
  const day = +m[3];
  const weekday = WEEKDAYS[m[1].toUpperCase()];
  const years = [start.year, start.year + 1, start.year - 1];
  const year = years.find((y) => {
    const d = new Date(Date.UTC(y, month - 1, day));
    return d.getUTCMonth() === month - 1 && d.getUTCDate() === day && (weekday === undefined || d.getUTCDay() === weekday);
  });
  if (year === undefined) return null;
  return { year, month, day, hour: toHour24(m[4], m[6].toUpperCase()), minute: +m[5] };
}

const localLabel = (p) =>
  `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;

function parseHeader(lines) {
  const head = lines.slice(0, lines.findIndex((l) => /ROUTING INSTRUCTIONS/i.test(l)) >>> 0 || 20);
  const headText = head.join('\n');
  const person = (label) => {
    const line = head.find((l) => new RegExp(`^\\s*${label}\\b`, 'i').test(l));
    if (!line) return null;
    const seg = line.trim().slice(label.length).trim().split(/\s{2,}/)[0].trim();
    return seg && !/^(E-?Mail|Name|Dispatched|Issued)/i.test(seg) ? clean(seg) : null;
  };
  const email = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(headText);
  const issued = /Issued On:\s*([A-Za-z]{3})[a-z]*\s+(\d{1,2}),\s*(\d{4})\s+at\s+(\d{1,2}):(\d{2})\s*(AM|PM)/i.exec(headText);
  return {
    leadDriver: person('Lead Driver'),
    teamDriver: person('Team Driver'),
    dispatchedBy: { name: clean((/Dispatched By\s+Name:\s*(.+)$/im.exec(headText) || [])[1]) || null, email: email ? email[0].toLowerCase() : null },
    issuedBy: clean((/Issued By:\s*(.+)$/im.exec(headText) || [])[1]) || null,
    issuedOn: issued && MONTHS[issued[1].toUpperCase()]
      ? localLabel({ year: +issued[3], month: MONTHS[issued[1].toUpperCase()], day: +issued[2], hour: toHour24(issued[4], issued[6].toUpperCase()), minute: +issued[5] })
      : null,
  };
}

/** Cuts the document into stops; each stop keeps its own lines. */
function splitStops(lines) {
  const stops = [];
  let cur = null;
  for (const line of lines) {
    const m = STOP_RE.exec(line);
    if (m) {
      cur = { type: stopType(m[1]), word: m[1], city: clean(m[2]), state: m[3], rest: m[4] || '', lines: [] };
      stops.push(cur);
    } else if (/^\s*SPECIAL INSTRUCTIONS/i.test(line)) {
      cur = null; // the last stop ends here
    } else if (cur) {
      cur.lines.push(line);
    }
  }
  return stops;
}

function parseProbillRows(lines) {
  const rows = [];
  let inTable = false;
  for (const line of lines) {
    if (/^\s*Probill\b/i.test(line)) { inTable = true; continue; }
    if (!inTable) continue;
    if (!line.trim()) { inTable = false; continue; }
    const m = /^\s*([A-Z]{0,3}\d{4,}[A-Z0-9-]*)\s+(\d+)\s+(.+)$/.exec(line);
    if (!m) { inTable = false; continue; }
    const parts = m[3].trim().split(/\s{2,}/).map(clean).filter(Boolean);
    rows.push({
      probill: m[1].toUpperCase(),
      quantity: Number(m[2]),
      cargo: parts[0] || null,
      reference: parts.length > 2 ? parts.slice(1, -1).join(' ') : null,
      freight: parts.length > 1 ? parts[parts.length - 1] : null,
    });
  }
  return rows;
}

function parseStop(raw, start) {
  const text = [raw.rest, ...raw.lines].join('\n');
  const miles = /([\d,.]+)\s+miles from last stop\s*\(\s*([\d,.]+)\s+miles traveled,\s*([\d,.]+)\s+miles remaining\s*\)/i.exec(text);
  const num = (s) => Number(String(s).replace(/,/g, ''));

  // Address block = the left-hand column up to the first blank line or label.
  const addr = [];
  for (const line of raw.lines) {
    if (!line.trim()) { if (addr.length) break; else continue; }
    if (/miles from last stop/i.test(line)) continue;
    if (/^\s*(Probill|P\/U Appt|Consignee|Customs|Border Crossing)/i.test(line)) break;
    const col = firstCol(line);
    if (/^(Truck|Trailer):/i.test(col)) continue;
    addr.push(col);
  }

  const find = (re) => (re.exec(text) || [])[1];
  const appt = appointmentParts(text, start);
  return {
    type: raw.type,
    label: raw.word,
    city: raw.city,
    state: raw.state,
    country: countryOf(raw.state),
    name: addr[0] || null,
    addressLines: addr.slice(1),
    milesFromLast: miles ? num(miles[1]) : null,
    milesTraveled: miles ? num(miles[2]) : null,
    milesRemaining: miles ? num(miles[3]) : null,
    appointmentLocal: appt ? localLabel(appt) : null,
    appointmentIso: appt ? easternToIso(appt) : null,
    truck: find(/\bTruck:\s*([A-Za-z0-9-]+)/i) || null,
    trailer: find(/\bTrailer:\s*([A-Za-z0-9-]+)/i) || null,
    probills: parseProbillRows(raw.lines),
    puApptNumber: clean(find(/P\/U Appt #:\s*(.+?)(?:\s{2,}|$)/im)) || null,
    consignee: clean(find(/Consignee:\s*(.+?)(?:\s{2,}|$)/im)) || null,
    customsBroker: (() => {
      const name = clean(find(/Customs Broker:\s*(.+?)(?:\s{2,}Tel\.|\s*$)/im));
      if (!name) return null;
      return {
        name,
        phone: clean(find(/Tel\. #:\s*(.+?)\s*$/im)) || null,
        fax: clean(find(/Fax No\.:\s*(.+?)\s*$/im)) || null,
        email: (find(/E-Mail:\s*(\S+@\S+)/i) || '').toLowerCase() || null,
        borderCrossing: clean(find(/Border Crossing:\s*(.+?)(?:\s{2,}|$)/im)) || null,
        notes: clean(find(/Customs Notes:\s*(.+?)\s*$/im)) || null,
      };
    })(),
  };
}

function buildLeg(stops, index, start, prevLeg) {
  const first = stops[0];
  const last = stops[stops.length - 1];
  const border = stops.find((s) => s.type === 'border') || null;
  const probills = [...new Set(stops.flatMap((s) => s.probills.map((p) => p.probill)))];
  const rows = stops.flatMap((s) => s.probills);
  const trucks = [...new Set(stops.map((s) => s.truck).filter(Boolean))];
  const trailers = [...new Set(stops.map((s) => s.trailer).filter(Boolean))];
  const originCountry = first.country;
  const destCountry = last.country;
  const direction = originCountry === 'CA' && destCountry === 'US' ? 'outbound' : originCountry === 'US' && destCountry === 'CA' ? 'inbound' : null;

  // Pick-up time: this leg's own appointment, else the previous leg's delivery appointment, else the document's start date.
  let pickup = null;
  if (index === 0) pickup = { local: localLabel(start), iso: easternToIso(start) };
  else if (first.appointmentIso) pickup = { local: first.appointmentLocal, iso: first.appointmentIso };
  else if (prevLeg && prevLeg.deliveryAppointmentIso) pickup = { local: prevLeg.deliveryAppointmentLocal, iso: prevLeg.deliveryAppointmentIso };

  const broker = stops.map((s) => s.customsBroker).find(Boolean) || null;
  return {
    direction,
    origin: `${first.city}, ${first.state}`,
    destination: `${last.city}, ${last.state}`,
    originCountry,
    destinationCountry: destCountry,
    crossBorder: !!border || (!!originCountry && !!destCountry && originCountry !== destCountry),
    borderCrossing: border ? `${border.city}, ${border.state}` : null,
    probill: probills[0] || null,
    probillsFound: probills,
    cargo: rows[0] ? rows[0].cargo : null,
    freight: rows[0] ? rows[0].freight : null,
    puApptNumber: stops.map((s) => s.puApptNumber).find(Boolean) || null,
    consignee: stops.map((s) => s.consignee).find(Boolean) || null,
    customsBroker: broker,
    miles: last.milesTraveled != null ? last.milesTraveled : null,
    truck: trucks[0] || null,
    trailer: trailers[0] || null,
    trucksFound: trucks,
    trailersFound: trailers,
    pickupLocal: pickup ? pickup.local : null,
    pickupIso: pickup ? pickup.iso : null,
    deliveryAppointmentLocal: last.appointmentLocal,
    deliveryAppointmentIso: last.appointmentIso,
    stops: stops.map(({ truck, trailer, ...s }) => s),
  };
}

/** @returns {{ ok: boolean, data: object|null, problems: {code:string,message:string}[] }} */
function parse(text) {
  const problems = [];
  const add = (code, message) => problems.push({ code, message });
  const lines = String(text || '').replace(/\r/g, '').split('\n');

  const tripNumber = (/Driver Trip Itinerary\s+([A-Z]*\d+)/i.exec(text) || [])[1];
  const start = startParts(text);
  const header = parseHeader(lines);
  if (!tripNumber) add('NO_TRIP_NUMBER', 'The trip number (like T004989) was not found in the PDF.');
  if (!start) add('NO_START_DATE', 'The start date and time were not found in the PDF.');
  if (!header.leadDriver) add('NO_DRIVER_NAME', 'The lead driver name was not found in the PDF.');

  const rawStops = splitStops(lines);
  const legs = [];
  if (start) {
    const parsedStops = rawStops.map((s) => parseStop(s, start));
    let current = [];
    for (const stop of parsedStops) {
      current.push(stop);
      if (stop.type === 'deliver') {
        legs.push(buildLeg(current, legs.length, start, legs[legs.length - 1]));
        current = [];
      }
    }
    if (current.length) add('EXTRA_STOPS', `The PDF has stops after the last delivery (${clean(current.map((s) => `${s.label} ${s.city}`).join(', '))}); that layout is not supported.`);
  }
  if (legs.length === 0) add('NO_LEGS', 'No ride (a DELIVER stop) was found in the PDF.');
  if (legs.length > 2) add('TOO_MANY_LEGS', `The PDF has ${legs.length} rides; an order holds at most an outbound and an inbound.`);

  legs.forEach((leg, i) => {
    const n = legs.length > 1 ? ` (ride ${i + 1})` : '';
    if (!leg.direction) {
      add('UNSUPPORTED_ROUTE', `${leg.origin} to ${leg.destination}${n} is not Canada to USA or USA to Canada, so the direction cannot be set.`);
    }
    if (!leg.probill) add('NO_PROBILL', `No probill number was found for ${leg.origin} to ${leg.destination}${n}.`);
    if (leg.probillsFound.length > 1) add('MULTIPLE_PROBILLS', `More than one probill (${leg.probillsFound.join(', ')}) was found for one ride${n}; a ride has exactly one.`);
    if (!leg.pickupIso) add('NO_PICKUP_TIME', `The pick-up time for ride${n || ' 1'} could not be worked out.`);
  });
  if (legs.length === 2 && legs[0].direction && legs[0].direction === legs[1].direction) {
    add('SAME_DIRECTION', 'Both rides in the PDF go the same way; an order has one outbound and one inbound.');
  }

  const allTrucks = [...new Set(legs.flatMap((l) => l.trucksFound))];
  const allTrailers = [...new Set(legs.flatMap((l) => l.trailersFound))];
  if (allTrucks.length === 0) add('NO_TRUCK', 'No truck number was found in the PDF.');
  if (allTrucks.length > 1) add('MULTIPLE_TRUCKS', `The PDF lists more than one truck (${allTrucks.join(', ')}).`);
  if (allTrailers.length === 0) add('NO_TRAILER', 'No trailer number was found in the PDF.');
  if (allTrailers.length > 1) add('MULTIPLE_TRAILERS', `The PDF lists more than one trailer (${allTrailers.join(', ')}).`);

  const specialIdx = lines.findIndex((l) => /^\s*SPECIAL INSTRUCTIONS/i.test(l));
  const special = specialIdx >= 0 ? clean(lines.slice(specialIdx + 1).join(' ')) : '';

  const data = {
    profile: PROFILE_ID,
    tripNumber: tripNumber || null,
    startLocal: start ? localLabel(start) : null,
    startIso: start ? easternToIso(start) : null,
    timeZoneNote: 'All times are Eastern time.',
    ...header,
    totalMiles: (() => { const m = /TOTAL ROUTED MILES:\s*([\d,.]+)/i.exec(text); return m ? Number(m[1].replace(/,/g, '')) : null; })(),
    truck: allTrucks[0] || null,
    trailer: allTrailers[0] || null,
    specialInstructions: special || null,
    legs,
  };
  return { ok: problems.length === 0, data, problems };
}

const detect = (text) => /Driver Trip Itinerary/i.test(text || '');

module.exports = { id: PROFILE_ID, detect, parse, countryOf };
