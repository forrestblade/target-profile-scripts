/*
 * user.regionBucket
 * Returns: northeast | midwest | south | west (US Census regions), intl, or unknown.
 * Needs:   nothing; reads profile.geolocation (lowercase names: 'united states', 'texas').
 */
try {
  var c = String(profile.geolocation.country || '').toLowerCase();
  var s = String(profile.geolocation.state || '').toLowerCase();
  if (!c) {
    return 'unknown';
  }
  if (c !== 'united states') {
    return 'intl';
  }
  var t = '|connecticut:n|maine:n|massachusetts:n|new hampshire:n|rhode island:n|vermont:n|new jersey:n|new york:n|pennsylvania:n' +
    '|illinois:m|indiana:m|michigan:m|ohio:m|wisconsin:m|iowa:m|kansas:m|minnesota:m|missouri:m|nebraska:m|north dakota:m|south dakota:m' +
    '|delaware:s|florida:s|georgia:s|maryland:s|north carolina:s|south carolina:s|virginia:s|district of columbia:s|west virginia:s' +
    '|alabama:s|kentucky:s|mississippi:s|tennessee:s|arkansas:s|louisiana:s|oklahoma:s|texas:s' +
    '|arizona:w|colorado:w|idaho:w|montana:w|nevada:w|new mexico:w|utah:w|wyoming:w|alaska:w|california:w|hawaii:w|oregon:w|washington:w|';
  var i = s ? t.indexOf('|' + s + ':') : -1;
  return i < 0 ? 'unknown' : { n: 'northeast', m: 'midwest', s: 'south', w: 'west' }[t.charAt(i + s.length + 2)];
} catch (e) {
  return 'unknown';
}
