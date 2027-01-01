import type { ServerResponse } from 'node:http'
import { random } from '../state.ts'

// The browser's side of a sign-in. Madang shows the same page in the same words with its own mark.
// Every text here is fixed and the number and nonce use HTML-safe alphabets: nothing a client sent is shown.
const texts = {
  ko: {
    title: 'PC에서 허용하세요', name: '일손',
    line: '이 PC의 일손 창에 같은 번호가 보이면 거기서 허용하세요.',
    pending: '허용을 기다리는 중…', approved: '허용했습니다. ChatGPT로 돌아갑니다…',
    denied: 'PC에서 거절했습니다. ChatGPT에서 다시 연결하세요.',
    expired: '시간이 지났습니다. PC에서 ‘새 연결’을 다시 누르고 ChatGPT에서 다시 연결하세요.',
    script: '이 페이지를 쓰려면 브라우저에서 JavaScript를 켜세요.',
    closedTitle: '지금은 새 연결을 받지 않습니다', closed: 'PC의 일손 창에서 ‘새 연결’을 누르고 ChatGPT에서 다시 연결하세요.',
    busyTitle: '요청이 너무 많습니다', busy: '잠시 뒤 ChatGPT에서 다시 연결하세요.',
    endedTitle: '이 로그인은 끝났습니다',
  },
  en: {
    title: 'Allow this on your PC', name: 'Ilson',
    line: 'When the Ilson window on your PC shows the same number, allow it there.',
    pending: 'Waiting for you to allow it…', approved: 'Allowed. Going back to ChatGPT…',
    denied: 'It was denied on the PC. Connect again in ChatGPT.',
    expired: 'The time ran out. Press ‘New connection’ on the PC again, then connect again in ChatGPT.',
    script: 'Turn on JavaScript in your browser to use this page.',
    closedTitle: 'Not accepting new connections now', closed: 'Press ‘New connection’ in the Ilson window on the PC, then connect again in ChatGPT.',
    busyTitle: 'Too many requests', busy: 'Wait a moment, then connect again in ChatGPT.',
    endedTitle: 'This sign-in has ended',
  },
}
export type Language = keyof typeof texts
// Korean when the browser's first language is Korean, otherwise English.
export const pageLanguage = (accept: string | undefined): Language => /^\s*ko\b/i.test(accept ?? '') ? 'ko' : 'en'

// The colors and the mark of the manager (manager/web/app.css and index.html).
const style = `
:root{color-scheme:light dark;--bg:#f1f4f8;--surface:#fdfdfe;--sunken:#e6eaf0;--ink:#18202c;--ink-2:#485466;--line:#d5dbe4;--accent:#34588f}
@media (prefers-color-scheme:dark){:root{--bg:#0f141b;--surface:#161d27;--sunken:#0b0f15;--ink:#e5eaf2;--ink-2:#b1bccc;--line:#252e3b;--accent:#93b2e6}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:16px;background:var(--bg);color:var(--ink);line-height:1.6;word-break:keep-all;overflow-wrap:anywhere;
font-family:"Pretendard Variable",Pretendard,-apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo","Noto Sans KR","Segoe UI Variable Text","Segoe UI","Malgun Gothic",system-ui,sans-serif}
main{width:100%;max-width:440px;padding:28px 24px;border:1px solid var(--line);border-radius:14px;background:var(--surface);box-shadow:0 8px 24px -12px rgb(0 0 0/.2)}
.brand{display:flex;align-items:center;gap:8px;font-size:15px;font-weight:700}
.brand svg{color:var(--accent)}
.brand .ink{stroke:var(--surface)}
h1{margin:20px 0 0;font-size:23px;line-height:1.35;letter-spacing:-.03em}
.number{margin:18px 0;padding:14px 8px;border-radius:10px;background:var(--sunken);text-align:center;font-size:44px;font-weight:700;line-height:1.2;letter-spacing:.04em;font-variant-numeric:tabular-nums;white-space:nowrap}
p{margin:12px 0 0;font-size:15px}
#status{color:var(--ink-2)}
.ring{display:inline-block;width:16px;height:16px;margin-right:8px;border:2px solid var(--accent);border-right-color:transparent;border-radius:50%;vertical-align:-3px;animation:turn .8s linear infinite}
@keyframes turn{to{transform:rotate(1turn)}}
@media (prefers-reduced-motion:reduce){.ring{animation:none}}
`

function send(res: ServerResponse, status: number, language: Language, body: string, script = '') {
  const nonce = random(), text = texts[language]
  res.setHeader('Content-Security-Policy', `default-src 'none'; style-src 'nonce-${nonce}'; ` +
    (script && `script-src 'nonce-${nonce}'; connect-src 'self'; `) + "frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' })
  res.end(`<!doctype html><html lang="${language}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${text.name}</title><style nonce="${nonce}">${style}</style></head><body><main>
<div class="brand"><svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><rect x="2" y="2" width="20" height="20" rx="6" fill="currentColor"/><circle class="ink" cx="9" cy="10" r="3" fill="none" stroke-width="2"/><path class="ink" d="M15.5 6.5v7M7 17h10" fill="none" stroke-width="2" stroke-linecap="round"/></svg>${text.name}</div>
${body}</main>${script && `<script nonce="${nonce}">${script}</script>`}</body></html>`)
}

// Waits for the owner and goes on by itself. The attempt's secret travels only in a cookie, so it is in no
// address, history or log.
export function approvalPage(res: ServerResponse, number: string, attempt: string, secure: boolean, language: Language) {
  const page = random().slice(0, 12), text = texts[language]
  const { approved, denied, expired } = text
  res.setHeader('Set-Cookie',
    `ilson_attempt_${page}=${attempt}; Path=/authorize; Max-Age=600; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`)
  send(res, 200, language, `<h1>${text.title}</h1>
<div class="number" id="number">${number}</div>
<p>${text.line}</p>
<p id="status" role="status"><span class="ring" aria-hidden="true"></span>${text.pending}</p>
<noscript><p>${text.script}</p></noscript>`, `
const texts = ${JSON.stringify({ approved, denied, expired })};
async function poll() {
  try {
    const response = await fetch('/authorize/status?page=${page}', {credentials: 'same-origin'});
    const {status} = await response.json();
    if (Object.hasOwn(texts, status)) {
      document.getElementById('status').textContent = texts[status];
      if (status === 'approved') location.replace('/authorize/complete?page=${page}');
      else document.getElementById('number').remove();
      return;
    }
  } catch {}
  setTimeout(poll, 2000);
}
poll();
`)
}

// Instead of a bare text where a person looks: accepting is closed, too many requests, or a sign-in that is over.
export function noticePage(res: ServerResponse, kind: 'closed' | 'busy' | 'denied' | 'expired', language: Language) {
  const text = texts[language]
  const title = kind === 'closed' ? text.closedTitle : kind === 'busy' ? text.busyTitle : text.endedTitle
  send(res, kind === 'closed' ? 403 : kind === 'busy' ? 429 : 400, language, `<h1>${title}</h1><p>${text[kind]}</p>`)
}
