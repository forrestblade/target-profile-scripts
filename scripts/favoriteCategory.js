/*
 * user.favoriteCategory
 * Returns: top category by Adobe's affinity scoring (10 first, 5 per view, -1 to the
 *          rest per new one, top 5 kept, halved each new session).
 * Needs:   category pages to pass user.categoryId or category (first of a list).
 */
try {
  var c = ('' + (mbox.param('user.categoryId') || mbox.param('category') || '')).split(',')[0].toLowerCase();
  var n = user.getLocal('n') || '';
  var s = user.getLocal('s') || '';
  n = n ? n.split('|') : [];
  s = s ? s.split('|') : [];
  var k = n.length;
  var f = -1;
  var lo = 0;
  var b = 0;
  var i;
  if (c.indexOf('|') >= 0) {
    c = '';
  }
  for (i = 0; i < 5; i++) {
    if (i < k) {
      s[i] = user.isNewSession ? s[i] / 2 : +s[i];
      if (n[i] === c) {
        f = i;
      }
    }
  }
  if (f >= 0) {
    s[f] += 5;
  } else if (c) {
    for (i = 0; i < 5; i++) {
      if (i < k) {
        s[i] -= 1;
        lo = s[i] < s[lo] ? i : lo;
      }
    }
    if (k === 5) {
      k = lo;
    }
    n[k] = c;
    s[k] = k || n.length > 1 ? 5 : 10;
  }
  for (i = 0; i < 5; i++) {
    b = i < n.length && s[i] > s[b] ? i : b;
  }
  user.setLocal('n', n.join('|'));
  user.setLocal('s', s.join('|'));
  if (n.length) {
    return n[b];
  }
} catch (e) {
  return;
}
