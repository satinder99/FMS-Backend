// [BACKEND · Express] src/Email/parsers/index.js
// "Parser profiles": each one knows ONE PDF layout. Today there is one (every organization uses the same layout).
// To support another layout later, add a file next to crystalItineraryV1.js exporting { id, detect(text), parse(text) }
// and list it here. An organization can be pointed at a specific profile by adding a column then; nothing else changes.
const crystalV1 = require('./crystalItineraryV1');

const PROFILES = [crystalV1];

function parseItineraryText(text) {
  const profile = PROFILES.find((p) => p.detect(text));
  if (!profile) {
    return {
      ok: false, data: null, profile: null,
      problems: [{ code: 'NOT_AN_ITINERARY', message: 'This PDF does not look like a Driver Trip Itinerary (the title was not found). Open the PDF to check what was attached.' }],
    };
  }
  return { ...profile.parse(text), profile: profile.id };
}

module.exports = { parseItineraryText, PROFILES };
