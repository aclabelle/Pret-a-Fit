/* Style guides: what signed-in members see (15 Dec 2026).

   The app (index.html) notes "pafMember" = 1 in this browser while someone
   is signed in, and removes it when they sign out.  For them, the guide's
   "Try a free search" button becomes "Go to your search", the free-search
   line under it is hidden, and "Try it free" in the menu becomes "Open the
   app".  Everyone else sees the page exactly as written.

   Each guide loads this file with one line just before </body>:
     <script src="/guides/members.js"></script>
   A new guide needs that line too. */
(function () {
  var member = false;
  try { member = localStorage.getItem('pafMember') === '1'; } catch (e) {}
  if (!member) return;
  var btn = document.querySelector('.cta .btn');
  if (btn) btn.textContent = 'Go to your search';
  var line = document.querySelector('.cta small');
  if (line) line.style.display = 'none';
  var links = document.querySelectorAll('.nav a');
  for (var i = 0; i < links.length; i++) {
    if (links[i].getAttribute('href') === '/' && /try it free/i.test(links[i].textContent)) links[i].textContent = 'Open the app';
  }
})();
