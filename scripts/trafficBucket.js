/*
 * user.trafficBucket
 * Returns: a random whole number 0-99, chosen once per visitor and then kept. Split
 *          activities with audiences on ranges: 0-49 and 50-99 for two, 0-24 ... for four.
 * Needs:   nothing. Adobe: create it before the activities launch and do not edit it while
 *          they run, or visitors move between groups.
 */
try {
  var b = user.get('trafficBucket');
  if (typeof b === 'number' && b >= 0 && b < 100 && b === Math.floor(b)) {
    return b;
  }
  return Math.floor(Math.random() * 100);
} catch (e) {
  return;
}
