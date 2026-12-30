// Renders status.json and history.json (written daily by tools/status_check.py). DOM APIs only, no innerHTML.
const fmt = new Intl.DateTimeFormat('en-GB', {day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC'});
const day = new Intl.DateTimeFormat('en-GB', {day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC'});
const when = (s) => (s.length === 10 ? day.format(new Date(s + 'T00:00:00Z')) + ' (daily row)' : fmt.format(new Date(s)) + ' UTC');

function render(status, history) {
  const fresh = status.systems.filter((s) => s.ok).length;
  const summary = document.getElementById('summary');
  summary.dataset.state = status.all_ok ? 'ok' : 'stale';
  document.getElementById('summary-text').textContent =
    `${fresh} of ${status.systems.length} fresh · checked ${fmt.format(new Date(status.checked_at))} UTC`;
  for (const s of status.systems) {
    const el = document.getElementById(s.id);
    if (!el) continue;
    el.dataset.state = s.ok ? 'ok' : 'stale';
    el.querySelector('.pill').textContent = s.ok ? 'Fresh' : 'Stale';
    el.querySelector('.check-text').textContent = s.detail;
    el.querySelector('.last').textContent = s.last_success ? when(s.last_success) : 'none recorded';
    if (s.evidence && s.evidence.startsWith('https://')) el.querySelector('.evidence').href = s.evidence;
    const checks = history.filter((h) => s.id in h).slice(-30);
    const strip = el.querySelector('.strip');
    strip.replaceChildren(...checks.map((h) => {
      const li = document.createElement('li');
      if (!h[s.id]) li.className = 'miss';
      li.title = `${fmt.format(new Date(h.checked_at))} UTC: ${h[s.id] ? 'fresh' : 'stale'}`;
      return li;
    }));
    const ok = checks.filter((h) => h[s.id]).length;
    strip.setAttribute('aria-label', `${ok} of ${checks.length} daily checks fresh`);
    el.querySelector('.count').textContent = `${ok} of ${checks.length} fresh`;
  }
}

Promise.all([fetch('status.json').then((r) => r.json()), fetch('history.json').then((r) => (r.ok ? r.json() : []))])
  .then(([status, history]) => render(status, history))
  .catch(() => {
    document.getElementById('summary').dataset.state = 'stale';
    document.getElementById('summary-text').textContent = 'Could not load the latest check. The raw result is in status.json.';
  });
