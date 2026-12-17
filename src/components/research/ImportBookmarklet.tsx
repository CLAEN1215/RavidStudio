'use client';

/**
 * "Send to RavidStudio" bookmark. 1688 blocks servers, but never the user's own browser:
 * the bookmark runs on the 1688 page the user has open, snapshots the product data, opens
 * /research?import=1 and hands the data over with postMessage (and copies it to the clipboard
 * as a fallback in case the browser separates the two windows).
 */
import { useEffect, useRef, useState } from 'react';
import { Bookmark, ChevronDown, ChevronUp } from 'lucide-react';

export const IMPORT_MESSAGE = 'ravid-1688';
export const IMPORT_ACK = 'ravid-received';

function bookmarkletCode(origin: string): string {
  // Plain ES5, no "%" characters (javascript: URLs are percent-decoded).
  return `(function(){
var A=${JSON.stringify(origin)};
if(!/(^|\\.)1688\\.com$/.test(location.hostname)){alert('Open a 1688 product page first, then click this bookmark.');return;}
function s(o){try{return o?JSON.parse(JSON.stringify(o)):null;}catch(e){return null;}}
var ctx=window.context&&window.context.result?window.context.result:window.context;
var p={url:location.href,data:{init:s(window.__INIT_DATA),context:s(ctx),global:s(window.__GLOBAL_DATA)},text:((document.body&&document.body.innerText)||'').slice(0,20000)};
var h=document.documentElement.outerHTML;if(h.length<1500000){p.html=h;}
var msg={type:'${IMPORT_MESSAGE}',page:p};
try{navigator.clipboard.writeText(JSON.stringify({type:'${IMPORT_MESSAGE}',page:{url:p.url,data:p.data,text:p.text}}));}catch(e){}
var w=window.open(A+'/research?import=1','_blank');
if(!w){alert('The browser blocked the new tab. Allow pop-ups for 1688.com, then click the bookmark again.');return;}
var t=setInterval(function(){try{w.postMessage(msg,A);}catch(e){}},700);
window.addEventListener('message',function(e){if(e.origin===A&&e.data&&e.data.type==='${IMPORT_ACK}'){clearInterval(t);}});
setTimeout(function(){clearInterval(t);},60000);
})();`.replace(/\n/g, '');
}

export function ImportBookmarklet({ defaultOpen = false }: { defaultOpen?: boolean }) {
  const ref = useRef<HTMLAnchorElement>(null);
  const [open, setOpen] = useState(defaultOpen);

  useEffect(() => {
    // React refuses javascript: URLs in JSX, so set it directly on the element.
    if (open && ref.current) ref.current.setAttribute('href', 'javascript:' + encodeURIComponent(bookmarkletCode(window.location.origin)));
  }, [open]);

  return (
    <div className="text-xs">
      <button onClick={() => setOpen(!open)} className="font-semibold text-gray-600 hover:text-gray-900 flex items-center gap-1">
        {open ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />} 1688 import button (when links get blocked)
      </button>
      {open && (
        <div className="mt-2 p-3 rounded-xl border border-emerald-200 bg-emerald-50/60 space-y-2 text-gray-700">
          <p>
            1688 sometimes blocks this website from reading links. Your own browser is never blocked, so this button sends the product page you
            have open straight here, <b>including the real price of every variant</b>.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <a
              ref={ref}
              draggable
              onClick={(e) => {
                e.preventDefault();
                alert('Drag this button onto your bookmarks bar (don’t click it here). Then use it on a 1688 product page.');
              }}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-600 text-white font-bold cursor-grab select-none"
            >
              <Bookmark className="w-3.5 h-3.5" /> Send to RavidStudio
            </a>
            <span className="text-gray-500">← drag this onto your bookmarks bar (Ctrl+Shift+B shows the bar)</span>
          </div>
          <ol className="list-decimal pl-4 space-y-0.5">
            <li>Open the product on 1688 (log in to 1688 if it asks).</li>
            <li>Click <b>Send to RavidStudio</b> in your bookmarks bar.</li>
            <li>A RavidStudio tab opens and ranks the variants automatically.</li>
          </ol>
          <p className="text-gray-500">
            If the new tab just waits, the data was also copied: open “Paste listing text instead”, press Ctrl+V, then click Find best variant.
          </p>
        </div>
      )}
    </div>
  );
}
