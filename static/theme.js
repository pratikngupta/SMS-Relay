// Apply the saved theme before first paint (external file: the CSP forbids inline scripts)
(function () {
  try {
    var theme = localStorage.getItem("smsRelayTheme");
    if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
  } catch (e) { /* storage unavailable: follow the system theme */ }
})();
