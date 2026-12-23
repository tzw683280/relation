// Only the viewer has a CSP nonce. Messages are escaped JSON text inside
// templates, never interpolated into executable code or assigned to innerHTML.
function escapeHtmlAttr(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char,
  )
}

const SAFE_NONCE = /^[A-Za-z0-9_-]{16,128}$/
const SAFE_DATA_IMAGE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i

export function htmlStart(title: string, nonce: string, avatar: string) {
  if (!SAFE_NONCE.test(nonce)) throw new Error('无效的导出安全令牌')
  const safeTitle = escapeHtmlAttr(title)
  const safeAvatar = SAFE_DATA_IMAGE.test(avatar) ? avatar : ''
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';img-src data:;script-src 'nonce-${nonce}'"><title>${safeTitle}</title>
<style>body{background:#faf8f4;color:#383530;font:15px/1.6 system-ui;margin:auto;max-width:52rem;padding:1rem}nav{position:sticky;top:0;background:#faf8f4;padding:1em 0;display:flex;gap:.5em;flex-wrap:wrap;align-items:center}button,input{font:inherit;background:white;border:1px solid #d9d3c9;border-radius:10px;padding:.4em .75em}input{min-width:6rem;flex:1}article{display:flex;align-items:flex-start;gap:.6rem;margin:.9em 0}article div{max-width:78%;overflow-wrap:anywhere}p,blockquote{white-space:pre-wrap;margin:4px 0;border-radius:14px;background:white;padding:.65rem 1rem}blockquote{color:#645e56;border-left:3px solid #b5ada3}header,small,h4{color:#776f66;font-size:13px}h4{text-align:center}.self{justify-content:end}.self header{text-align:right}.self p{background:#deeae2}img{max-width:100%;border-radius:10px}#avatar{width:38px;height:38px;object-fit:cover;border-radius:50%}</style>
<body><h2>${safeTitle}</h2><nav><input placeholder="搜索聊天记录" id="query"><button id="prev">上一页</button><span id="number"></span><button id="next">下一页</button></nav><main></main>${safeAvatar ? '<img hidden id="avatar" src="' + safeAvatar + '">' : ''}
<script nonce="${nonce}">document.addEventListener('DOMContentLoaded',()=>{
const find=s=>document.querySelector(s),main=find('main'),query=find('#query'),chunks=Array.from(document.querySelectorAll('template')),safeImg=/^data:image\\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i
let page=0,filter='',matches=[],timer
function rows(i){return JSON.parse(chunks[i].content.textContent)}
function search(){
 filter=query.value.trim().toLowerCase();page=0;matches=[]
 chunks.forEach((t,i)=>rows(i).forEach((r,j)=>{if(!filter||[r.sender,r.content,r.quote,r.time].join(' ').toLowerCase().includes(filter))matches.push([i,j])}))
 draw()
}
function el(parent,type,text){const n=document.createElement(type);n.textContent=text;parent.append(n);return n}
function draw(){
 main.replaceChildren();let day='',index=-1,batch
 find('#number').textContent=(page+1)+' / '+Math.max(1,Math.ceil(matches.length/100))+' · '+matches.length+' 条'
 find('#prev').disabled=!page;find('#next').disabled=(page+1)*100>=matches.length
 for(const [i,j] of matches.slice(page*100,(page+1)*100)){
  if(i!==index){batch=rows(i);index=i}
  const r=batch[j],d=r.time?new Date(r.time):null
  if(d&&day!==d.toLocaleDateString()){day=d.toLocaleDateString();el(main,'h4',day)}
  const item=el(main,'article','')
  if(r.self)item.className='self'
  else if(find('#avatar')){const avatar=find('#avatar').cloneNode();avatar.hidden=false;avatar.removeAttribute('id');avatar.style.cssText='width:36px;height:36px;border-radius:50%';item.append(avatar)}
  const box=el(item,'div','')
  el(box,'header',r.sender+(d?' · '+d.toLocaleTimeString():'')+' · '+r.type)
  if(r.quote)el(box,'blockquote',r.quote)
  el(box,'p',r.content)
  for(const url of r.images){if(typeof url==='string'&&safeImg.test(url)){const img=el(box,'img','');img.loading='lazy';img.src=url}}
  if(r.references)el(box,'small',r.references)
 }
}
query.oninput=()=>{clearTimeout(timer);timer=setTimeout(search,200)}
find('#prev').onclick=()=>{page--;draw();scrollTo(0,0)}
find('#next').onclick=()=>{page++;draw();scrollTo(0,0)}
search()
})</script>`
}
