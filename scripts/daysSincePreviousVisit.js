/*
 * user.daysSincePreviousVisit
 * Returns: whole days between the end of the visitor's previous session and the start of
 *          this one, fixed for the whole session. Unset during the first session.
 * Needs:   nothing from the page. Named so it does not clash with the built-in
 *          user.daysSinceLastVisit, whose exact definition Adobe does not document.
 */
try {
  var now = new Date().getTime();
  var last = parseInt(user.getLocal('lastSeen'), 10);
  user.setLocal('lastSeen', now);
  if (!user.isNewSession) {
    return;
  }
  if (isNaN(last) || last <= 0 || last > now) {
    return;
  }
  return Math.floor((now - last) / 86400000);
} catch (e) {
  return;
}
