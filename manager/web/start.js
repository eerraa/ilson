// Runs before everything else on the page. When a script or style does not arrive (the network changed, the server was just
// restarting), the page would stay half built with nothing to press. So it is loaded again, and after three tries it says so.
(() => {
  'use strict';
  const KEY = 'ilson.start', WAIT = [0, 1000, 3000], opened = location.href;
  let settled = false;
  const tried = () => { try { return Number(sessionStorage.getItem(KEY)) || 0; } catch { return WAIT.length; } };
  // False: this tab cannot count its tries, so it must not go round by itself.
  const count = n => { try { sessionStorage.setItem(KEY, n); return true; } catch { return false; } };
  // The address as it was opened: a part of the page may have taken its one-time link out already.
  const again = () => { history.replaceState(history.state, '', opened); location.reload(); };
  addEventListener('error', ({ target: part }) => {
    if (settled || !(part instanceof HTMLScriptElement || part instanceof HTMLLinkElement && part.rel === 'stylesheet')) return;
    settled = true;
    const n = tried();
    if (n < WAIT.length && count(n + 1)) return void setTimeout(again, WAIT[n]);
    count(0);
    if (document.readyState === 'loading') addEventListener('DOMContentLoaded', say); else say();
  }, true);
  addEventListener('load', () => { if (!settled) count(0); settled = true; });
  // The link to the content works from the start, and leaves the address alone while the one-time link is still in it.
  addEventListener('click', event => {
    if (!event.target.closest?.('#skip')) return;
    event.preventDefault();
    document.getElementById('main').focus();
  });

  // In both languages: the words of the page may be what is missing.
  function say() {
    const text = document.createElement('p'), button = document.createElement('button');
    text.className = 'noscript';
    text.setAttribute('role', 'alert');
    button.type = 'button';
    button.textContent = '다시 시도 · Try again';
    button.addEventListener('click', again);
    text.append('화면을 다 불러오지 못했습니다. · This page did not load completely.', document.createElement('br'), document.createElement('br'), button);
    document.body.replaceChildren(text);
  }
})();
