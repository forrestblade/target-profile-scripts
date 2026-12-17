/*
 * user.activitiesSeen
 * Returns: every Target activity ID this visitor has been in, as ",id,id,", newest last,
 *          capped at 200 characters. Audience rule: contains ",123," for "was in 123".
 * Needs:   nothing from the page; reads user.activeActivities (up to 10 per request).
 */
try {
  var seen = '' + (user.get('activitiesSeen') || ',');
  var a = user.activeActivities || [];
  for (var i = 0; i < 10; i++) {
    if (i < a.length && seen.indexOf(',' + a[i] + ',') < 0) {
      seen = seen + a[i] + ',';
    }
  }
  if (seen.length > 200) {
    seen = seen.substring(seen.indexOf(',', seen.length - 200));
  }
  return seen;
} catch (e) {
  return;
}
