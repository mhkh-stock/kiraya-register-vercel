// Update checker: compares APP_VERSION against version.json served
// alongside this script. Shows a banner when a newer version is live.
// No external dependencies; inline styles only.
(function () {
  'use strict';
  const APP_VERSION="1.1.0";
  var CHECK_MS = 30 * 60 * 1000;
  var scriptSrc = (document.currentScript && document.currentScript.src) || (location.origin + '/update.js');
  var dismissedVersion = null;
  var banner = null;
  var chip = null;
  var chipTimer = null;

  function parseVersion(v) {
    return String(v || '').replace(/^v/i, '').split('.').map(function (p) {
      var n = parseInt(p, 10);
      return isNaN(n) ? 0 : n;
    });
  }
  function isNewer(remote, local) {
    var r = parseVersion(remote), l = parseVersion(local);
    for (var i = 0; i < Math.max(r.length, l.length); i++) {
      var a = r[i] || 0, b = l[i] || 0;
      if (a !== b) return a > b;
    }
    return false;
  }

  function showBanner(newVersion) {
    hideBanner();
    banner = document.createElement('div');
    banner.setAttribute('role', 'alert');
    banner.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483646;' +
      'display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:8px 12px;' +
      'padding:calc(10px + env(safe-area-inset-top,0px)) 14px 10px;' +
      'background:#14532d;color:#fff;font:500 14px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;' +
      'box-shadow:0 2px 10px rgba(0,0,0,.25);text-align:center;box-sizing:border-box;';
    var msg = document.createElement('span');
    msg.textContent = 'New version available (v' + newVersion + ')';
    var updateBtn = document.createElement('button');
    updateBtn.type = 'button';
    updateBtn.textContent = 'Update now';
    updateBtn.setAttribute('aria-label', 'Update now to version ' + newVersion);
    updateBtn.style.cssText = 'background:#fff;color:#14532d;border:0;border-radius:999px;' +
      'padding:6px 16px;font:600 14px system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;cursor:pointer;';
    updateBtn.addEventListener('click', function () { applyUpdate(newVersion); });
    var dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.textContent = 'Dismiss';
    dismissBtn.setAttribute('aria-label', 'Dismiss update notice');
    dismissBtn.style.cssText = 'background:transparent;color:#fff;border:1px solid rgba(255,255,255,.7);' +
      'border-radius:999px;padding:6px 14px;font:500 14px system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;cursor:pointer;';
    dismissBtn.addEventListener('click', function () {
      dismissedVersion = newVersion;
      hideBanner();
    });
    banner.appendChild(msg);
    banner.appendChild(updateBtn);
    banner.appendChild(dismissBtn);
    document.body.appendChild(banner);
  }
  function hideBanner() {
    if (banner && banner.parentNode) banner.parentNode.removeChild(banner);
    banner = null;
  }

  function applyUpdate(newVersion) {
    var done = function () {
      var url = new URL(location.href);
      url.searchParams.set('v', newVersion);
      location.replace(url.toString());
    };
    var jobs = [];
    try {
      if ('caches' in window) {
        jobs.push(caches.keys().then(function (keys) {
          return Promise.all(keys.map(function (k) { return caches.delete(k); }));
        }));
      }
    } catch (e) { /* cache clearing is best-effort */ }
    try {
      if ('serviceWorker' in navigator) {
        jobs.push(navigator.serviceWorker.getRegistrations().then(function (regs) {
          return Promise.all(regs.map(function (r) { return r.unregister(); }));
        }));
      }
    } catch (e) { /* service worker cleanup is best-effort */ }
    Promise.all(jobs).then(done, done);
  }

  function setChipText(text, revert) {
    if (!chip) return;
    chip.textContent = text;
    if (chipTimer) clearTimeout(chipTimer);
    if (revert) {
      chipTimer = setTimeout(function () {
        chip.textContent = 'v' + APP_VERSION + ' \u00B7 Check for updates';
      }, 3500);
    }
  }

  function check(manual) {
    var url;
    try {
      url = new URL('version.json', scriptSrc);
    } catch (e) {
      url = new URL('/version.json', location.origin);
    }
    url.searchParams.set('t', String(Date.now()));
    return fetch(url.toString(), { cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) throw new Error('version check failed: ' + res.status);
        return res.json();
      })
      .then(function (data) {
        var remote = data && data.version;
        if (remote && isNewer(remote, APP_VERSION)) {
          if (manual || remote !== dismissedVersion) showBanner(remote);
          if (manual) setChipText('v' + APP_VERSION + ' \u00B7 Update available', true);
        } else if (manual) {
          setChipText('You are on the latest version', true);
        }
      })
      .catch(function () {
        if (manual) setChipText('Could not check for updates', true);
      });
  }

  function schedule() {
    setTimeout(function () {
      check(false);
      schedule();
    }, CHECK_MS);
  }

  function init() {
    chip = document.createElement('button');
    chip.type = 'button';
    chip.textContent = 'v' + APP_VERSION + ' \u00B7 Check for updates';
    chip.setAttribute('aria-label', 'Current version ' + APP_VERSION + '. Check for updates');
    chip.setAttribute('aria-live', 'polite');
    chip.style.cssText = 'position:fixed;right:calc(10px + env(safe-area-inset-right,0px));' +
      'bottom:calc(10px + env(safe-area-inset-bottom,0px));z-index:2147483645;' +
      'background:rgba(17,24,39,.82);color:#fff;border:0;border-radius:999px;' +
      'padding:6px 12px;font:500 12px/1.3 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;' +
      'cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.25);max-width:calc(100vw - 20px);box-sizing:border-box;';
    chip.addEventListener('click', function () {
      setChipText('Checking\u2026', false);
      check(true);
    });
    document.body.appendChild(chip);
    check(false);
    schedule();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
