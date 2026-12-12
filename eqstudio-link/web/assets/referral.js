// eqstudio.link — Lightweight Referral Capture (?ref=<name>)
// Captures referral code from any landing/pitch page and persists for 90 days in localStorage.
(function () {
  var STORAGE_KEY = "eqstudio_ref_code";
  var STORAGE_AT_KEY = "eqstudio_ref_at";
  var TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days

  function sanitize(raw) {
    if (!raw) return "";
    return String(raw)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "")
      .slice(0, 32);
  }

  function captureFromUrl() {
    try {
      var params = new URLSearchParams(window.location.search);
      var raw = params.get("ref") || params.get("r");
      var code = sanitize(raw);
      if (code) {
        localStorage.setItem(STORAGE_KEY, code);
        localStorage.setItem(STORAGE_AT_KEY, new Date().toISOString());
      }
    } catch (_) {}
  }

  function getRef() {
    try {
      var code = sanitize(localStorage.getItem(STORAGE_KEY));
      if (!code) return null;
      var savedAt = localStorage.getItem(STORAGE_AT_KEY);
      if (savedAt) {
        var age = Date.now() - new Date(savedAt).getTime();
        if (!isNaN(age) && age > TTL_MS) {
          localStorage.removeItem(STORAGE_KEY);
          localStorage.removeItem(STORAGE_AT_KEY);
          return null;
        }
      }
      return { code: code, at: savedAt || new Date().toISOString() };
    } catch (_) {
      return null;
    }
  }

  function clearRef() {
    try {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(STORAGE_AT_KEY);
    } catch (_) {}
  }

  captureFromUrl();
  window.eqstudioReferral = { get: getRef, clear: clearRef, sanitize: sanitize };
})();
