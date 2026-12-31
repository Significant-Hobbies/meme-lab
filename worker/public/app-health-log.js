// App Health browser logs. Public, origin-pinned key; nothing here is secret.
// Logs form submits, clicks on [data-log] elements, and client errors to the
// Logs tab at health.sassmaker.com. window.appHealthLog(event, options) is
// available for custom events. Source: app-health/examples/dropin-log-client.
(function () {
  var KEY = 'ahk_pub_d7493f9ad93c88fa8e6920775f312d1e6a155b23735c2593ced3df086a009a2f',
    ENV = 'production',
    URL = 'https://ingest.sassmaker.com/v1/logs';
  // No-op until a browser public key (ahk_pub_...) is provisioned above.
  if (KEY.indexOf('ahk_pub_') !== 0) return;
  function id() {
    return crypto.randomUUID();
  }
  // Same project preference as fleet-engagement.js, even before the SDK loads.
  var ignoreKey = 'h:app-import-61cfd55345d74a13bffe7db94c72ef59deb90cc945dd1b58ed4e588b6b8ee012:ignore';
  function send(event, o) {
    if (window.appHealth?.isIgnored?.()) return;
    try {
      if (window.localStorage?.getItem(ignoreKey) === '1') return;
    } catch {
      // The SDK still honors the in-memory preference when storage is blocked.
    }
    o = o || {};
    var props = {},
      src = o.props || {};
    for (var k in src)
      if (src[k] !== undefined)
        props[k] = typeof src[k] === 'string' ? src[k].slice(0, 500) : src[k];
    var body = JSON.stringify({
      public_key: KEY,
      batch_id: id(),
      schema_version: 'v1',
      environment: ENV,
      logs: [
        {
          log_id: id(),
          timestamp: Date.now(),
          event: event,
          level: o.level || 'info',
          title: o.title,
          description: o.description,
          icon: o.icon,
          props: props,
        },
      ],
    });
    if (document.visibilityState === 'hidden' && navigator.sendBeacon) {
      navigator.sendBeacon(URL, new Blob([body], { type: 'text/plain' }));
      return;
    }
    fetch(URL, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: body,
      keepalive: true,
    }).catch(function () {});
  }
  window.appHealthLog = send;
  document.addEventListener(
    'submit',
    function (e) {
      var f = e.target;
      if (!f || f.tagName !== 'FORM') return;
      send('form.submitted', {
        title: f.id || f.getAttribute('name') || f.getAttribute('action') || 'form',
        props: { page: location.pathname },
      });
    },
    true,
  );
  document.addEventListener(
    'click',
    function (e) {
      var t = e.target && e.target.closest ? e.target.closest('[data-log]') : null;
      var name = t && t.getAttribute('data-log');
      if (name)
        send(name, {
          title: (t.textContent || '').trim().slice(0, 120) || name,
          props: { page: location.pathname },
        });
    },
    true,
  );
  window.addEventListener('error', function (e) {
    send('client.error', {
      level: 'error',
      title: String(e.message || 'error').slice(0, 200),
      props: { page: location.pathname },
    });
  });
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason && e.reason.message ? e.reason.message : String(e.reason);
    send('client.error', {
      level: 'error',
      title: r.slice(0, 200),
      props: { page: location.pathname, kind: 'rejection' },
    });
  });
})();
