(function () {
  if (window.__couponOffersInit) return;
  window.__couponOffersInit = true;

  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) {}
    document.body.removeChild(ta);
  }

  document.addEventListener('click', function (event) {
    var btn = event.target.closest && event.target.closest('[data-coupon-copy]');
    if (!btn) return;
    var code = btn.getAttribute('data-coupon-copy');
    var original = btn.textContent;
    var done = function () {
      btn.textContent = btn.getAttribute('data-copied-label') || 'Copied!';
      btn.classList.add('is-copied');
      setTimeout(function () {
        btn.textContent = original;
        btn.classList.remove('is-copied');
      }, 2000);
    };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(code).then(done, function () { fallbackCopy(code); done(); });
    } else {
      fallbackCopy(code);
      done();
    }
  });
})();
