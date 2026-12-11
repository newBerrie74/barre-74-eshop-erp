// Show/hide buttons for password fields: lets people see the password
// they are typing (and check the confirmation matches) before submitting.
// Any button with data-toggle-password="<input id>" toggles that field.
(function () {
  document.querySelectorAll('[data-toggle-password]').forEach(function (btn) {
    var input = document.getElementById(btn.getAttribute('data-toggle-password'));
    if (!input) return;
    btn.addEventListener('click', function () {
      var showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      btn.textContent = showing ? 'Show' : 'Hide';
      input.focus();
    });
  });
})();
