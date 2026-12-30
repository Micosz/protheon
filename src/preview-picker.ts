/**
 * Injected into HTML previews served by `GET /api/chats/:id/preview` (never modifying files on disk).
 * Stays idle until `window.parent` sends `{ type: 'protheon-pick', active: true }`.
 */
const PICKER_SCRIPT = `<script>(function(){
if(window.__protheonPicker)return;window.__protheonPicker=1;
var active=false,box=null,current=null;
function ensureBox(){
  if(box)return box;
  box=document.createElement('div');
  box.setAttribute('data-protheon-picker','1');
  box.style.cssText='position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #0b6b55;background:rgba(11,107,85,.12);border-radius:3px;display:none;box-sizing:border-box;';
  (document.documentElement||document.body).appendChild(box);
  return box;
}
function mark(el){
  if(!active||!el||el===box||el.nodeType!==1){if(box)box.style.display='none';current=null;return;}
  current=el;
  var r=el.getBoundingClientRect(),b=ensureBox();
  b.style.left=r.left+'px';b.style.top=r.top+'px';b.style.width=r.width+'px';b.style.height=r.height+'px';b.style.display='block';
}
function selectorFor(el){
  var parts=[],cur=el;
  while(cur&&cur.nodeType===1&&parts.length<8){
    var tag=cur.tagName.toLowerCase();
    if(cur.id){parts.unshift(tag+'#'+cur.id.replace(/[^A-Za-z0-9_-]/g,''));break;}
    var i=1,sib=cur.previousElementSibling;
    while(sib){if(sib.tagName===cur.tagName)i++;sib=sib.previousElementSibling;}
    parts.unshift(tag+':nth-of-type('+i+')');
    if(tag==='body'||tag==='html')break;
    cur=cur.parentElement;
  }
  return parts.join(' > ');
}
function pick(el){
  active=false;if(box)box.style.display='none';
  if(!el||el.nodeType!==1)return;
  var text=(el.innerText||el.textContent||'').replace(/\\s+/g,' ').trim().slice(0,200);
  var html=(el.outerHTML||'').slice(0,1000);
  window.parent.postMessage({type:'protheon-picked',selector:selectorFor(el).slice(0,500),tag:el.tagName.toLowerCase().slice(0,50),text:text,html:html},'*');
}
function stop(e){if(!active)return;e.preventDefault();e.stopImmediatePropagation();}
document.addEventListener('pointermove',function(e){if(active)mark(document.elementFromPoint(e.clientX,e.clientY));},true);
document.addEventListener('focusin',function(e){if(active)mark(e.target);},true);
document.addEventListener('mousedown',stop,true);
document.addEventListener('mouseup',stop,true);
document.addEventListener('pointerdown',stop,true);
document.addEventListener('submit',stop,true);
document.addEventListener('click',function(e){
  if(!active)return;
  e.preventDefault();e.stopImmediatePropagation();
  pick(document.elementFromPoint(e.clientX,e.clientY)||e.target);
},true);
document.addEventListener('keydown',function(e){
  if(!active)return;
  if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();active=false;if(box)box.style.display='none';window.parent.postMessage({type:'protheon-pick-cancel'},'*');}
  else if(e.key==='Enter'){e.preventDefault();e.stopImmediatePropagation();pick(current||document.activeElement);}
},true);
window.addEventListener('message',function(e){
  if(e.source!==window.parent||!e.data||e.data.type!=='protheon-pick')return;
  active=Boolean(e.data.active);
  if(!active&&box)box.style.display='none';
  if(active)window.parent.postMessage({type:'protheon-pick-ready'},'*');
});
})();</script>`;

/**
 * Inserts the dormant picker script immediately after `<!doctype ...>` (if present) or at byte 0.
 * Preserves quirks/standards mode and runs before page scripts so capture-phase listeners win.
 */
export function injectPickerScript(html: string): string {
  const doctype = /^(\uFEFF?\s*<!doctype\b[^>]*>)/i.exec(html);
  if (doctype) {
    const end = doctype[0].length;
    return `${html.slice(0, end)}${PICKER_SCRIPT}${html.slice(end)}`;
  }
  return `${PICKER_SCRIPT}${html}`;
}
