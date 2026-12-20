// Shrink product photos in the browser before they are uploaded.
// Phone photos are often 3-6MB each, and several of them at once used to
// stall the upload until the connection dropped. This script downsizes
// each photo to at most 1600px on its longest side and re-encodes it as a
// JPEG (~300-500KB), so even 8 photos upload in a second or two.
// It never blocks the form: if anything fails for a file, that file is
// sent as-is and the server still checks it.
(function () {
  var MAX_SIDE = 1600;
  var QUALITY = 0.82;

  function shrink(file) {
    return new Promise(function (resolve) {
      // PNGs keep their format (transparency); everything else becomes JPEG.
      if (file.type === 'image/png') return resolve(file);
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        var w = img.naturalWidth;
        var h = img.naturalHeight;
        if (w <= MAX_SIDE && h <= MAX_SIDE && file.type === 'image/jpeg') {
          return resolve(file); // already small enough
        }
        var scale = Math.min(1, MAX_SIDE / Math.max(w, h));
        var canvas = document.createElement('canvas');
        canvas.width = Math.round(w * scale);
        canvas.height = Math.round(h * scale);
        var ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(function (blob) {
          if (!blob) return resolve(file);
          var name = file.name.replace(/\.[^.]+$/, '') + '.jpg';
          resolve(new File([blob], name, { type: 'image/jpeg' }));
        }, 'image/jpeg', QUALITY);
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        resolve(file); // could not decode (e.g. HEIC in some browsers): send as-is
      };
      img.src = url;
    });
  }

  function replaceFiles(input, files) {
    try {
      var dt = new DataTransfer();
      files.forEach(function (f) { dt.items.add(f); });
      input.files = dt.files;
    } catch (e) {
      // Old browser without DataTransfer support: leave the original files.
    }
  }

  document.querySelectorAll('form[enctype="multipart/form-data"]').forEach(function (form) {
    form.addEventListener('submit', function (ev) {
      var inputs = Array.from(form.querySelectorAll('input[type="file"]'))
        .filter(function (input) { return input.files && input.files.length; });
      if (!inputs.length) return; // nothing to shrink
      ev.preventDefault();
      var btn = form.querySelector('button[type="submit"]');
      var originalText = btn ? btn.textContent : '';
      if (btn) { btn.disabled = true; btn.textContent = 'Preparing photos…'; }
      var jobs = inputs.map(function (input) {
        return Promise.all(Array.from(input.files).map(shrink))
          .then(function (files) { replaceFiles(input, files); });
      });
      Promise.all(jobs).then(function () {
        form.submit();
      }).catch(function () {
        form.submit(); // never trap the admin on this page
      });
      // Keep submit disabled after form.submit() so Enter/clicks during
      // navigation cannot create a duplicate product.
    });
  });
})();
