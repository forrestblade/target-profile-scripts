// Three mistakes Target would punish; `target-ps lint examples/flawed.js` reports them.
var seen = user.get('seen') || '';
for (var i = 0; i < 100; i++) {
  seen = seen + ',' + i;
}
if (/.*sale/.test(landing.url)) {
  seen = seen + windw.location;
}
return seen;
