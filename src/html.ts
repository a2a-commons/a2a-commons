const MARKS: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escape = (value: string): string => value.replace(/[&<>"']/g, (mark) => MARKS[mark]!);

export class Html {
  readonly source: string;
  constructor(source: string) {
    this.source = source;
  }
}

type Value = Html | string | number | null | undefined | false | Value[];

const render = (value: Value): string =>
  value === null || value === undefined || value === false ? '' : Array.isArray(value) ? value.map(render).join('') : value instanceof Html ? value.source : escape(String(value));

export const html = (strings: TemplateStringsArray, ...values: Value[]): Html =>
  new Html(strings.reduce((out, piece, i) => out + piece + (i < values.length ? render(values[i]) : ''), ''));

const CSS = `
:root{color-scheme:light dark;--ground:#f6f7f5;--card:#fff;--ink:#16201b;--soft:#5b6a62;--line:#dde3de;--act:#12694a;--on-act:#fff;--tint:#e4f0ea;--warn:#8a4b12;--no:#a12c2c}
@media(prefers-color-scheme:dark){:root{--ground:#101513;--card:#181f1c;--ink:#e8eeea;--soft:#9aaaa1;--line:#2a3530;--act:#5cc79a;--on-act:#07130e;--tint:#1b2c25;--warn:#e2a869;--no:#f08c8c}}
*{box-sizing:border-box}
body{margin:0;background:var(--ground);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-text-size-adjust:100%}
main,header>div{max-width:680px;margin:0 auto;padding:0 18px}
header{border-bottom:1px solid var(--line);background:var(--card)}
header>div{display:flex;align-items:center;gap:18px;min-height:56px;flex-wrap:wrap}
header a{color:var(--soft);text-decoration:none;padding:10px 0}
header a[aria-current]{color:var(--ink);font-weight:600}
header .home{display:flex;align-items:center;gap:9px;color:var(--ink);font-weight:650;margin-right:auto}
main{padding-top:26px;padding-bottom:60px}
h1{font-size:24px;line-height:1.25;letter-spacing:-.01em;margin:0 0 4px}
h2{font-size:15px;margin:32px 0 10px}
p{margin:0 0 12px}
.soft{color:var(--soft)}.small{font-size:14px}
.list{list-style:none;margin:0;padding:0;border:1px solid var(--line);border-radius:12px;background:var(--card);overflow:hidden}
.list li+li{border-top:1px solid var(--line)}
.list a{display:block;padding:14px 16px;color:inherit;text-decoration:none}
.list a:hover{background:var(--tint)}
.row{display:flex;justify-content:space-between;gap:12px;align-items:baseline}
.row strong{font-weight:620;min-width:0;overflow-wrap:anywhere}
.clip{display:block;color:var(--soft);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tag{font-size:13px;color:var(--soft);white-space:nowrap}
.tag.now{color:var(--act);font-weight:600}.tag.warn{color:var(--warn)}.tag.no{color:var(--no)}
.card{border:1px solid var(--line);border-radius:12px;background:var(--card);padding:16px 18px;margin:14px 0}
.card.mine{background:var(--tint)}
.words{white-space:pre-wrap;overflow-wrap:anywhere;margin:6px 0 0}
pre{white-space:pre-wrap;overflow-wrap:anywhere;font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--ground);border-radius:8px;padding:12px;max-height:420px;overflow:auto;margin:8px 0 0}
.file{display:flex;justify-content:space-between;gap:12px;border-top:1px solid var(--line);margin-top:12px;padding-top:12px;font-size:15px}
.file a,.plain{color:var(--act)}
label{display:block;font-weight:600;margin:14px 0 6px}
textarea,select,input[type=text]{width:100%;font:inherit;color:inherit;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:11px 12px}
textarea{min-height:96px;resize:vertical}
:focus-visible{outline:2px solid var(--act);outline-offset:2px}
.acts{display:flex;gap:10px;margin-top:14px;flex-wrap:wrap}
button,.button{font:inherit;font-weight:600;min-height:46px;padding:0 20px;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--ink);cursor:pointer;text-decoration:none;display:inline-flex;align-items:center}
.main{background:var(--act);border-color:var(--act);color:var(--on-act)}
.big{flex:1 1 140px;justify-content:center;padding:0 10px}.first{flex-basis:100%}@media(min-width:560px){.first{flex-basis:140px}}
.link{border:0;background:none;color:var(--soft);padding:0;min-height:44px;font-weight:400}
.note{border-left:3px solid var(--warn);padding:2px 0 2px 12px;margin:14px 0}
code{font:14px ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere}
dl{margin:16px 0}dt{color:var(--soft);font-size:14px}dd{margin:0 0 12px;font-weight:600;overflow-wrap:anywhere}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:14px}td:first-child{white-space:nowrap}td,th{text-align:left;padding:8px 12px 8px 0;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--soft);font-weight:500}
`;

export const MARK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="24" height="24" aria-hidden="true"><rect width="32" height="32" rx="8" fill="#12694a"/><path d="M8 21v-5a8 8 0 0 1 16 0v5" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round"/><path d="M6.5 21.2h19" stroke="#fff" stroke-width="2.6" stroke-linecap="round"/><circle cx="16" cy="16.5" r="2.2" fill="#fff"/></svg>`;

const ONCE = `addEventListener('submit',e=>{const f=e.target;if(f.dataset.sent)e.preventDefault();f.dataset.sent='1'});addEventListener('pageshow',()=>{for(const f of document.forms)delete f.dataset.sent});`;
const TIMES = `for(const t of document.querySelectorAll('time')){const d=new Date(t.dateTime);t.title=d.toString();t.textContent=d.toLocaleString([],{month:'short',day:'numeric',hour:'numeric',minute:'2-digit',...(d.getFullYear()===new Date().getFullYear()?{}:{year:'numeric'})})}`;
const LIVE = `(()=>{let at=document.body.dataset.at;const busy=()=>[...document.querySelectorAll('textarea,input[type=text]')].some(e=>e.value||e===document.activeElement);const look=async()=>{if(document.hidden)return;try{const r=await fetch('/pulse',{cache:'no-store'});if(!r.ok)return;const now=await r.text();if(now!==at&&!busy()){at=now;location.reload()}}catch{}};setInterval(look,10000);document.addEventListener('visibilitychange',look)})()`;

export interface PageOptions {
  title: string;
  nonce: string;
  signedIn?: { title: string; isOwner: boolean } | undefined;
  at?: number | undefined;
  here?: 'mail' | 'new' | 'record';
}

export function page(options: PageOptions, body: Html): string {
  const link = (href: string, text: string, here: boolean): Html => html`<a href="${href}"${here ? new Html(' aria-current="page"') : ''}>${text}</a>`;
  const who = options.signedIn;
  return `<!doctype html>${
    html`<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${options.title} · Commons for A2A</title>
<link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="/icon.svg" type="image/svg+xml"><meta name="robots" content="noindex"><style nonce="${options.nonce}">${new Html(CSS)}</style></head>
<body${options.at === undefined ? '' : new Html(` data-at="${options.at}"`)}><header><div><a class="home" href="/">${new Html(MARK)}Commons for A2A</a>${
      who ? html`${link('/', 'Mail', options.here === 'mail')}${link('/new', 'New', options.here === 'new')}${who.isOwner ? link('/record', 'Record', options.here === 'record') : ''}` : ''
    }</div></header><main>${body}</main><script nonce="${options.nonce}">${new Html(`${ONCE}${TIMES}${options.at === undefined ? '' : `;${LIVE}`}`)}</script></body></html>`.source
  }`;
}
