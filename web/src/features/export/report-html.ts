import { relationRadarAxes } from '@/features/analysis/cloud-analysis'
import type { PreparedReport, PreparedReportExport } from './report-export-model'

const SAFE_NONCE = /^[A-Za-z0-9_-]{16,128}$/
const SAFE_DATA_IMAGE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char,
  )
}

function paragraphs(value: string | undefined): string {
  if (!value?.trim()) return ''
  return value
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join('')
}

function radarSvg(report: PreparedReport): string {
  const scores = relationRadarAxes.map((axis) => {
    const found = report.radar.find((item) => item.key === axis.key)
    return { ...axis, score: found?.score ?? null, reason: found?.reason ?? '' }
  })
  if (scores.every((item) => item.score == null)) return ''
  const cx = 180
  const cy = 168
  const radius = 104
  const count = scores.length
  const point = (index: number, ratio: number) => {
    const angle = ((-90 + (index * 360) / count) * Math.PI) / 180
    return {
      x: cx + Math.cos(angle) * radius * ratio,
      y: cy + Math.sin(angle) * radius * ratio,
    }
  }
  const rings = [0.25, 0.5, 0.75, 1]
    .map((ratio) => {
      const points = scores
        .map((_, index) => {
          const p = point(index, ratio)
          return `${p.x.toFixed(1)},${p.y.toFixed(1)}`
        })
        .join(' ')
      return `<polygon points="${points}" fill="none" stroke="currentColor" stroke-opacity=".18"/>`
    })
    .join('')
  const axes = scores
    .map((_, index) => {
      const p = point(index, 1)
      return `<line x1="${cx}" y1="${cy}" x2="${p.x.toFixed(1)}" y2="${p.y.toFixed(1)}" stroke="currentColor" stroke-opacity=".18"/>`
    })
    .join('')
  const usable = scores
    .map((item, index) => ({ item, index }))
    .filter((entry) => entry.item.score != null)
  const polygon = usable
    .map((entry) => {
      const p = point(entry.index, Math.max(0, Math.min(100, entry.item.score ?? 0)) / 100)
      return `${p.x.toFixed(1)},${p.y.toFixed(1)}`
    })
    .join(' ')
  const dots = usable
    .map((entry) => {
      const p = point(entry.index, Math.max(0, Math.min(100, entry.item.score ?? 0)) / 100)
      return `<circle class="radar-dot" data-axis="${escapeHtml(entry.item.key)}" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4.5" />`
    })
    .join('')
  const labels = scores
    .map((item, index) => {
      const p = point(index, 1.28)
      const cosine = Math.cos(((-90 + (index * 360) / count) * Math.PI) / 180)
      const anchor = Math.abs(cosine) < 0.2 ? 'middle' : cosine > 0 ? 'start' : 'end'
      const value = item.score == null ? '—' : String(item.score)
      return `<text class="radar-label" data-axis="${escapeHtml(item.key)}" data-reason="${escapeHtml(item.reason)}" x="${p.x.toFixed(1)}" y="${p.y.toFixed(1)}" text-anchor="${anchor}">${escapeHtml(item.shortLabel)} ${escapeHtml(value)}</text>`
    })
    .join('')
  return `<figure class="radar"><svg viewBox="0 0 360 340" role="img" aria-label="六维关系雷达图">${rings}${axes}${
    usable.length >= 3
      ? `<polygon points="${polygon}" fill="rgba(64,103,116,.18)" stroke="#406774" stroke-width="1.6"/>`
      : ''
  }${dots}${labels}</svg><figcaption class="radar-note">点选维度可查看评估说明。</figcaption></figure>`
}

function sectionBlock(id: string, title: string, body: string, open = true): string {
  if (!body.trim()) return ''
  return `<details class="chapter" id="${escapeHtml(id)}"${open ? ' open' : ''}><summary>${escapeHtml(title)}</summary><div class="chapter-body">${body}</div></details>`
}

function reportHtml(report: PreparedReport, index: number): string {
  const prefix = `r${index}`
  const toc: Array<{ id: string; label: string }> = []
  const parts: string[] = []
  const add = (id: string, label: string, body: string, open = true) => {
    const html = sectionBlock(`${prefix}-${id}`, label, body, open)
    if (!html) return
    toc.push({ id: `${prefix}-${id}`, label })
    parts.push(html)
  }
  add(
    'overview',
    '关系概览',
    [
      report.headline ? `<p class="lead">${escapeHtml(report.headline)}</p>` : '',
      paragraphs(report.overview),
      paragraphs(report.highlights),
      paragraphs(report.changeSummary),
    ].join(''),
  )
  add('radar', '六维关系雷达', radarSvg(report))
  add(
    'timeline',
    '关系发展时间线',
    report.timeline.length
      ? `<ol class="timeline">${report.timeline
          .map(
            (item) =>
              `<li class="${item.important ? 'important' : ''}"><span>${escapeHtml(item.timeLabel || '时间未标注')}</span><strong>${escapeHtml(item.title)}</strong>${item.summary ? `<p>${escapeHtml(item.summary)}</p>` : ''}</li>`,
          )
          .join('')}</ol>`
      : '',
  )
  add(
    'portraits',
    '人物画像与沟通风格',
    report.portraits
      .map(
        (item) =>
          `<h3>${escapeHtml(item.title)}</h3>${item.lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('')}`,
      )
      .join(''),
  )
  add('narrative', '完整深度分析', paragraphs(report.narrative), true)
  add(
    'analysis',
    '分项分析',
    report.sections
      .map(
        (section) =>
          `<h3>${escapeHtml(section.title)}</h3>${section.claims
            .map(
              (claim) =>
                `<p>${escapeHtml(claim.conclusion)}</p>${claim.note ? `<p class="note">${escapeHtml(claim.note)}</p>` : ''}`,
            )
            .join('')}`,
      )
      .join(''),
    false,
  )
  add(
    'quotes',
    '典型原文引用',
    report.quotes
      .map(
        (quote) =>
          `<blockquote><header>${escapeHtml(quote.sender)}${quote.timeLabel ? ` · ${escapeHtml(quote.timeLabel)}` : ''}</header><p>${escapeHtml(quote.text)}</p></blockquote>`,
      )
      .join(''),
    false,
  )
  add(
    'advice',
    '沟通建议',
    [paragraphs(report.strengths), paragraphs(report.problems), paragraphs(report.advice)].join(''),
  )
  add(
    'compare',
    '历史阶段变化对比',
    report.comparison.length
      ? `<table><thead><tr><th>项目</th><th>此前</th><th>当前</th></tr></thead><tbody>${report.comparison
          .map(
            (item) =>
              `<tr><td>${escapeHtml(item.label)}</td><td>${escapeHtml(item.before || '—')}</td><td>${escapeHtml(item.after || '—')}</td></tr>`,
          )
          .join('')}</tbody></table>`
      : '',
  )
  add(
    'limits',
    '范围与局限',
    report.limitations.map((item) => `<p>${escapeHtml(item)}</p>`).join(''),
    false,
  )
  const meta = [
    report.kindLabel,
    report.createdAt ? `生成于 ${report.createdAt}` : '',
    report.rangeLabel ? `分析范围 ${report.rangeLabel}` : '',
    report.messageCount ? `${report.messageCount} 条消息` : '',
  ]
    .filter(Boolean)
    .join(' · ')
  return `<article class="report" id="${prefix}">
    <header class="report-head"><p class="eyebrow">${escapeHtml(report.kindLabel)}</p><h2>${escapeHtml(report.title)}</h2><p class="meta">${escapeHtml(meta)}</p></header>
    <nav class="toc" aria-label="${escapeHtml(report.title)} 目录">${toc
      .map((item) => `<a href="#${escapeHtml(item.id)}">${escapeHtml(item.label)}</a>`)
      .join('')}</nav>
    ${parts.join('\n')}
  </article>`
}

export function renderReportHtml(
  prepared: PreparedReportExport,
  nonce = crypto.randomUUID().replaceAll('-', ''),
): string {
  if (!SAFE_NONCE.test(nonce)) throw new Error('无效的导出安全令牌')
  const avatar =
    prepared.contact.avatarDataUrl && SAFE_DATA_IMAGE.test(prepared.contact.avatarDataUrl)
      ? prepared.contact.avatarDataUrl
      : ''
  const identity = [
    prepared.contact.remark ? `备注 ${prepared.contact.remark}` : '',
    prepared.contact.platformLabel,
    prepared.contact.isGroup ? '群聊' : '单聊',
    prepared.generatedAt ? `导出 ${prepared.generatedAt}` : '',
  ]
    .filter(Boolean)
    .join(' · ')
  const reports = prepared.reports.map((report, index) => reportHtml(report, index + 1)).join('\n')
  const reportNav =
    prepared.reports.length > 1
      ? `<nav class="toc report-index" aria-label="报告目录">${prepared.reports
          .map(
            (report, index) =>
              `<a href="#r${index + 1}">${escapeHtml(report.kindLabel)} · ${escapeHtml(report.title)}</a>`,
          )
          .join('')}</nav>`
      : ''
  return `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'nonce-${nonce}'">
<title>${escapeHtml(prepared.fileTitle)}</title>
<style>
:root{color-scheme:light;--bg:#f5f5f2;--paper:#fffdf9;--ink:#252c30;--muted:#505c62;--line:#dee3e1;--accent:#406774;--glass:rgba(255,253,249,.72)}
html[data-theme="dark"]{color-scheme:dark;--bg:#1b2226;--paper:#232b30;--ink:#eef2f3;--muted:#b7c2c6;--line:#3a474d;--accent:#9ec0c8;--glass:rgba(35,43,48,.72)}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(1200px 600px at 10% -10%,rgba(64,103,116,.12),transparent),var(--bg);color:var(--ink);font:16px/1.7 "PingFang SC","Microsoft YaHei UI","Noto Sans SC",sans-serif}
.wrap{max-width:880px;margin:0 auto;padding:28px 18px 64px}
.hero,.chapter,.toolbar{background:var(--glass);border:1px solid var(--line);border-radius:22px;backdrop-filter:blur(18px);box-shadow:0 18px 40px -28px rgba(29,48,53,.35)}
.hero{display:flex;gap:18px;align-items:center;padding:22px 24px;margin-bottom:18px}
.hero img{width:72px;height:72px;border-radius:50%;object-fit:cover;border:1px solid var(--line)}
.hero h1{margin:0 0 6px;font-size:28px;letter-spacing:.02em}
.eyebrow,.meta,.note,figcaption{color:var(--muted);font-size:13px}
.toolbar{display:flex;flex-wrap:wrap;gap:8px;padding:10px;margin-bottom:18px;position:sticky;top:10px;z-index:2}
button{font:inherit;border:1px solid var(--line);background:var(--paper);color:var(--ink);border-radius:999px;padding:.4em .9em;cursor:pointer}
.toc{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 16px}
.toc a{color:var(--accent);text-decoration:none;border-bottom:1px solid transparent}
.toc a:hover{border-bottom-color:currentColor}
.report{margin:28px 0}
.report-head{margin-bottom:12px}
.chapter{margin:12px 0;padding:0 18px 8px}
.chapter summary{cursor:pointer;font-weight:650;padding:14px 0}
.chapter-body p,.chapter-body li{margin:.45em 0}
.lead{font-size:18px}
blockquote{margin:12px 0;padding:10px 14px;border-left:3px solid var(--accent);background:var(--paper);border-radius:0 14px 14px 0}
blockquote header{color:var(--muted);font-size:13px}
.timeline{list-style:none;padding:0}
.timeline li{padding:10px 0 10px 16px;border-left:2px solid var(--line)}
.timeline li.important{border-left-color:var(--accent)}
.timeline span{display:block;color:var(--muted);font-size:12px}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{border-bottom:1px solid var(--line);text-align:left;padding:8px 6px;vertical-align:top}
.radar{margin:8px 0 0;color:var(--ink)}
.radar svg{width:min(100%,420px);height:auto;display:block;margin:0 auto}
.radar-dot{fill:var(--accent);cursor:pointer}
.radar-label{fill:currentColor;font-size:12px;cursor:pointer}
@media (max-width:720px){.hero{flex-direction:column;align-items:flex-start}.wrap{padding:16px 12px 48px}h1{font-size:24px}}
@media print{body{background:#fff}.toolbar{display:none}.hero,.chapter{box-shadow:none;backdrop-filter:none}}
</style>
</head>
<body>
<div class="wrap">
  <div class="toolbar">
    <button type="button" id="theme">切换深浅主题</button>
    <button type="button" id="expand">展开全部章节</button>
    <button type="button" id="collapse">折叠全部章节</button>
  </div>
  <header class="hero">
    ${avatar ? `<img alt="" src="${avatar}">` : ''}
    <div>
      <p class="eyebrow">RELATION · 关系报告</p>
      <h1>${escapeHtml(prepared.contact.name)}</h1>
      <p class="meta">${escapeHtml(identity)}</p>
    </div>
  </header>
  ${reportNav}
  ${reports}
</div>
<script nonce="${nonce}">
document.addEventListener('DOMContentLoaded',function(){
  var root=document.documentElement;
  var stored=null;
  try{stored=localStorage.getItem('relation-report-theme')}catch(e){}
  if(stored==='dark'||stored==='light') root.setAttribute('data-theme',stored);
  else if(window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches) root.setAttribute('data-theme','dark');
  document.getElementById('theme').onclick=function(){
    var next=root.getAttribute('data-theme')==='dark'?'light':'dark';
    root.setAttribute('data-theme',next);
    try{localStorage.setItem('relation-report-theme',next)}catch(e){}
  };
  document.getElementById('expand').onclick=function(){document.querySelectorAll('details.chapter').forEach(function(n){n.open=true})};
  document.getElementById('collapse').onclick=function(){document.querySelectorAll('details.chapter').forEach(function(n){n.open=false})};
  document.querySelectorAll('.radar-label,.radar-dot').forEach(function(node){
    node.addEventListener('click',function(){
      var figure=node.closest('figure');
      var note=figure&&figure.querySelector('.radar-note');
      var label=node.classList.contains('radar-label')?node:figure.querySelector('.radar-label[data-axis="'+node.getAttribute('data-axis')+'"]');
      if(note&&label) note.textContent=(label.textContent||'')+(label.getAttribute('data-reason')?' · '+label.getAttribute('data-reason'):'');
    });
  });
});
</script>
</body>
</html>`
}
