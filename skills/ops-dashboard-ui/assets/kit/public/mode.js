(function () {
  var mode = null;
  try {
    mode = localStorage.getItem('app.colorMode');
  } catch (error) {
    mode = null;
  }
  if (mode === 'light') document.documentElement.classList.add('light');
})();
