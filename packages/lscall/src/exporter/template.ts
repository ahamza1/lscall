/** Static HTML/CSS shell. No external resources: no <link>, no remote fonts, no url(http...). */

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/[\u2028\u2029]/g, (c) => "&#x" + c.charCodeAt(0).toString(16) + ";");
}

export const CSS = `
:root{--ly-domain:#2563eb;--ly-data:#059669;--ly-saas:#d97706;--ly-cloud:#0891b2;--ly-telemetry:#e11d48;--ly-messaging:#ca8a04;--ly-other:#71717a;--hover:#eff6ff;--soft:#f4f4f5;--ink2:#3f3f46;--line2:#d4d4d8;--accent-hover:#1d4ed8;--shadow-xs:0 1px 2px rgba(24,24,27,.06);--shadow-md:0 1px 2px rgba(24,24,27,.05),0 6px 16px rgba(24,24,27,.07);--shadow-lg:0 12px 32px rgba(24,24,27,.14);--warnbg:#fff7e6;--warnline:#f3d18a;--warntext:#92400e;
--tint-amber:#fffbeb;--tint-green:#f0fdf4;--tint-red:#fef2f2;--hl-self:#fff1e6;--hl-nbr:#fff8f1;--hl-text:#9a3412;color-scheme:light;--bg:#fafafa;--panel:#fff;--ink:#18181b;--muted:#71717a;--line:#e4e4e7;--accent:#2563eb;--amber:#d97706;
--cardline:#d4d4d8;--edge:#a1a1aa;--exact:#52525b;--add:#16a34a;--rem:#dc2626;--mod:#b7791f;--inferred:#2563eb;--dynamic:#d97706;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;font-size:14px}
*{box-sizing:border-box}
html,body{margin:0;height:100%;background:var(--bg);color:var(--ink)}
#app{display:grid;grid-template-rows:auto 1fr auto;height:100vh}
button,select,input[type=number],input[type=search]{font:inherit;font-size:13px;font-weight:500;line-height:20px;height:32px;padding:0 12px;border:1px solid var(--line);border-radius:8px;background:var(--panel);color:var(--ink);box-shadow:var(--shadow-xs)}
select{padding:0 8px}
button{cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap}
button:hover:not(:disabled){background:var(--soft);border-color:var(--line2)}
button:active:not(:disabled){background:var(--hover)}
button:disabled{opacity:.45;cursor:default;box-shadow:none}
@media (prefers-reduced-motion:no-preference){button,select{transition:background-color .15s,border-color .15s,color .15s,box-shadow .15s}}
button:focus-visible,select:focus-visible,input:focus-visible,[tabindex]:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
input[type=number]{width:60px;padding:0 8px}
.chk{display:inline-flex;gap:3px;align-items:center;font-size:12px;margin-right:4px}
/* top bar: one row; brand, view controls, layers, then search + theme on the right */
header.top{display:grid;grid-template-columns:1fr minmax(200px,440px) 1fr;gap:16px;align-items:center;min-height:52px;padding:8px 16px;background:var(--panel);border-bottom:1px solid var(--line)}
header.top .tb-left,header.top .tb-right{display:flex;align-items:center;gap:16px;min-width:0}
header.top .tb-right{justify-content:flex-end;gap:10px}
header.top button{white-space:nowrap}
.grp{display:flex;gap:2px;align-items:center}
label.lbl,span.lbl{color:var(--muted);font-size:12px;margin-right:4px}
header.top .brand{display:flex;align-items:center;gap:8px;flex:none}
header.top .logo{width:24px;height:23px;flex:none;display:block}
header.top .logo .ln{fill:none;stroke:var(--accent);stroke-width:7.5;stroke-linecap:round;stroke-linejoin:round}
header.top .logo .nd{fill:var(--accent)}
header.top .logo .rt{fill:var(--panel);stroke:var(--ink);stroke-width:6}
header.top h1{font-size:14px;font-weight:600;margin:0;letter-spacing:-.005em;white-space:nowrap;cursor:default}
button.ghost,button.crumb,button.more,.step,.conn .to,.locrow button.copy,#zoombox>button,#zoommenu button,.seg button{border-color:transparent;background:transparent;box-shadow:none}
button.ghost{color:var(--ink2)}
button.ghost:hover:not(:disabled){background:var(--soft);border-color:transparent;color:var(--ink)}
button.icon,.ibtn{display:inline-grid;place-items:center;width:32px;height:32px;padding:0}
button.icon svg{display:block}
.seg{background:var(--soft);border:1px solid var(--line);border-radius:10px;padding:2px;gap:2px}
.seg button{height:26px;color:var(--ink2);padding:0 12px;border-radius:7px}
.seg button:hover:not(:disabled){background:transparent;border-color:transparent;color:var(--ink)}
.seg button[aria-pressed=true]{background:var(--panel);color:var(--ink);font-weight:600;border-color:var(--line);box-shadow:var(--shadow-xs)}
#layer-pills{display:inline-flex;gap:4px;flex-wrap:wrap}
.lpill{display:inline-flex;gap:6px;align-items:center;height:26px;padding:0 10px 0 9px;border-radius:999px;font-size:12px;border:1px solid var(--line);background:var(--panel);color:var(--ink)}
.lpill::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--accent);flex:none}
.lpill[data-layer]::before{background:var(--ly-other)}.lpill[data-layer=domain]::before{background:var(--ly-domain)}.lpill[data-layer=data]::before{background:var(--ly-data)}.lpill[data-layer=saas]::before{background:var(--ly-saas)}.lpill[data-layer=cloud]::before{background:var(--ly-cloud)}.lpill[data-layer=telemetry]::before{background:var(--ly-telemetry)}.lpill[data-layer=messaging]::before{background:var(--ly-messaging)}
.lpill:hover:not(:disabled){background:var(--soft);border-color:var(--line2)}
.lpill .lcount{font-size:11px;color:var(--muted);font-variant-numeric:tabular-nums}
.lpill.mode-dim{color:var(--ink2)}.lpill.mode-dim::before{opacity:.4}
.lpill.mode-hide{background:transparent;border-style:dashed;box-shadow:none;color:var(--muted)}.lpill.mode-hide::before{background:transparent;box-shadow:inset 0 0 0 1.5px var(--muted)}.lpill.mode-hide .lname{text-decoration:line-through}
#searchbox{display:flex;align-items:center;gap:6px;width:100%;max-width:440px;justify-self:center;height:32px;padding:0 6px 0 10px;border:1px solid var(--line);border-radius:8px;background:var(--panel);color:var(--muted);box-shadow:var(--shadow-xs)}
#searchbox:focus-within{border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 22%,transparent)}
#searchbox input{flex:1;min-width:0;height:auto;border:0;border-radius:0;box-shadow:none;background:transparent;padding:0;font-size:13px;font-weight:400;outline:none}
#searchbox input::-webkit-search-cancel-button{cursor:pointer}
#search-count{font-size:11px;color:var(--ink2);font-variant-numeric:tabular-nums;white-space:nowrap}#search-count:empty{display:none}
#searchbox kbd{font:11px ui-monospace,Menlo,Consolas,monospace;color:var(--muted);border:1px solid var(--line);border-bottom-width:2px;border-radius:5px;padding:0 5px;line-height:16px;background:var(--soft)}
#search-count:not(:empty)+kbd,#searchbox:focus-within kbd{display:none}
#btn-theme{flex:none}
/* floating bar over the diagram: breadcrumb left, graph controls right */
#stagebar{position:absolute;top:12px;left:12px;right:12px;z-index:2;display:flex;flex-wrap:wrap;gap:8px;align-items:flex-start;pointer-events:none}
#stagebar>*{pointer-events:auto}#breadcrumb[hidden]{display:none}
#breadcrumb{flex:0 1 auto;min-width:0;display:flex;gap:0;align-items:center;flex-wrap:wrap;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:4px;font-size:13px;box-shadow:var(--shadow-md)}
#viewctl{margin-left:auto;display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:4px 4px 4px 12px;box-shadow:var(--shadow-md)}
#viewctl select{height:28px;padding:0 6px;font-size:13px}
#hops-grp[hidden]{display:none}
#breadcrumb:empty{display:none}
/* zoom: one floating pill; the level list drops up from the readout (callmap style) */
#zoombox{position:absolute;right:12px;bottom:12px;z-index:3;display:flex;align-items:center;gap:2px;padding:4px;background:var(--panel);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow-md)}
#zoombox>button{display:grid;place-items:center;width:32px;height:32px;padding:0;color:var(--ink2)}
#zoombox>button:hover:not(:disabled){background:var(--soft);border-color:transparent;color:var(--ink)}
#btn-zoom-level{width:auto!important;min-width:48px;font-size:12px;font-weight:500;color:var(--ink2)!important;font-variant-numeric:tabular-nums}
#btn-zoom-level:hover,#btn-zoom-level[aria-expanded=true]{background:var(--soft)!important;color:var(--ink)!important}
#zoommenu{position:absolute;bottom:calc(100% + 6px);left:33px;width:56px;max-height:min(320px,60vh);overflow-y:auto;overscroll-behavior:contain;padding:4px;background:var(--panel);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow-lg)}
#zoommenu[hidden]{display:none}
#zoommenu button{display:block;width:100%;height:28px;padding:0;border-radius:6px;text-align:center;font-size:12px;font-variant-numeric:tabular-nums;color:var(--ink2)}
#zoommenu button:hover:not(:disabled),#zoommenu button:focus-visible{background:var(--soft);border-color:transparent;color:var(--ink);outline:none}
#zoommenu button[aria-selected=true]{font-weight:650;color:var(--ink)}
.crumb,.sep{display:inline-flex;align-items:center;justify-content:center;height:28px;line-height:20px;font-size:13px}.crumb{padding:0 8px;border-radius:6px;color:var(--accent)}button.crumb:hover:not(:disabled){background:var(--hover);border-color:transparent}span.crumb,.crumb.current{color:var(--ink);font-weight:600}.sep{color:var(--muted);padding:0 2px}
#main{position:relative;overflow:hidden;display:flex;min-height:0}
#stage{position:relative;flex:1;min-width:0;min-height:0}
#canvas{display:block;width:100%;height:100%;cursor:grab;background-color:var(--bg);touch-action:none;user-select:none}
#canvas.panning{cursor:grabbing}
/* inspector (callmap-style drawer): sticky head, then sections split by hairlines */
#inspector{width:380px;max-width:45vw;display:flex;flex-direction:column;min-height:0;overflow:hidden;background:var(--panel);border-left:1px solid var(--line);font-size:13px}
#inspector[hidden]{display:none}
.ihead{flex:none;padding:16px 16px 14px 20px;border-bottom:1px solid var(--line);background:var(--panel)}
.ihead .irow{display:flex;gap:8px;align-items:flex-start}
.ihead .ititle{flex:1;min-width:0}
.ihead .iacts{display:flex;gap:4px;margin:-4px -4px 0 0;flex:none}
.ibtn{color:var(--ink2)}
.ibtn:hover:not(:disabled){color:var(--ink)}
.ibtn svg{width:16px;height:16px;display:block;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
#toolbar .ibtn,#btn-theme{color:var(--muted)}
#toolbar .ibtn:hover:not(:disabled),#btn-theme:hover{color:var(--ink)}
#toolbar .ibtn svg,#btn-theme svg{stroke-width:1.5}
.eyebrow{display:flex;gap:8px;align-items:center;font-size:12px;font-weight:550;color:var(--muted);margin-bottom:4px}
.eyebrow .kdot{width:10px;height:10px;border-radius:3px;background:var(--exact);flex:none}
.kdot.kind-service{background:#475569}.kdot.kind-client{background:#0e7490}.kdot.kind-route{background:#4f46e5}.kdot.kind-handler{background:#7c3aed}.kdot.kind-queue{background:#b45309}.kdot.kind-datastore{background:#15803d}.kdot.kind-external_api{background:#be123c}
.kdot.kind-table{background:#166534}.kdot.kind-cloud_resource{background:#0369a1}.kdot.kind-telemetry{background:#9f1239}.kdot.kind-graphql_op{background:#a21caf}.kdot.kind-rpc{background:#4338ca}.kdot.kind-edge{background:transparent;box-shadow:inset 0 0 0 2px var(--muted);border-radius:50%}
#inspector h2{font-size:19px;font-weight:650;line-height:1.25;letter-spacing:-.015em;margin:0;overflow-wrap:anywhere}
.pills{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.ipill{display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 9px;border-radius:999px;border:1px solid var(--line);font-size:12px;font-weight:550;color:var(--ink2);background:var(--panel)}
.ipill i{width:7px;height:7px;border-radius:50%;background:currentColor}
.ipill.conf-exact{color:var(--add)}.ipill.conf-inferred{color:var(--inferred)}.ipill.conf-dynamic{color:var(--dynamic)}
.ipill.warn{color:var(--warntext);background:var(--warnbg);border-color:var(--warnline)}
.ipill.diff-added{color:var(--add)}.ipill.diff-removed{color:var(--rem)}.ipill.diff-modified{color:var(--mod)}
.ihead .actions{display:flex;gap:6px;margin-top:12px;flex-wrap:wrap}
.ihead .actions.split{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-top:14px}
.ihead .actions.split>button{width:100%;padding:0 10px 0 12px;justify-content:space-between}
.ihead .actions.split>button:only-child{grid-column:1/-1}
.actions button kbd{font:11px/16px ui-monospace,Menlo,Consolas,monospace;min-width:18px;padding:0 5px;text-align:center;border-radius:5px;border:1px solid var(--line);border-bottom-width:2px;background:var(--soft);color:var(--muted);font-weight:500}
.actions button.primary kbd{background:rgba(255,255,255,.18);border-color:rgba(255,255,255,.35);color:inherit}
:root[data-theme=dark] .actions button.primary kbd{background:rgba(0,0,0,.14);border-color:rgba(0,0,0,.3)}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]) .actions button.primary kbd{background:rgba(0,0,0,.14);border-color:rgba(0,0,0,.3)}}
.ibody{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;padding-bottom:24px}
#inspector section{padding:18px 20px;border-bottom:1px solid var(--line)}
#inspector section:last-child{border-bottom:0}
#inspector h3{display:flex;align-items:baseline;gap:8px;margin:0 0 10px;font-size:11px;font-weight:650;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
#inspector h3 .n{letter-spacing:0;text-transform:none;font-weight:500;font-variant-numeric:tabular-nums}
.lvl{margin:12px 0 6px;font-size:12px;font-weight:600;color:var(--ink2)}.lvl:first-of-type{margin-top:0}
dl.props{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:8px 16px;margin:0}
dl.props dt{color:var(--muted)}
dl.props dd{margin:0;overflow-wrap:anywhere;color:var(--ink)}
dl.props dd.mono{font-size:12px}
.mono,code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px}
.conns{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:minmax(0,1fr);gap:8px}
.conn{min-width:0;border:1px solid var(--line);border-radius:10px;padding:10px 12px;background:var(--panel);box-shadow:var(--shadow-xs)}
.conn:hover{border-color:var(--line2)}
.conn .to{display:flex;justify-content:flex-start;align-items:center;gap:8px;width:100%;height:auto;padding:0;text-align:left;font-size:13.5px;font-weight:600;color:var(--ink)}
.conn .to:hover:not(:disabled){background:none;border-color:transparent}
.conn .to b{font-weight:600;overflow-wrap:anywhere;min-width:0}
.conn .to:hover b{text-decoration:underline;text-underline-offset:3px}
.conn .to .go{margin-left:auto;flex:none;color:var(--muted);display:inline-flex}
.conn .to .go svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.conn .to:hover .go,.conn .to:hover .ar{color:var(--ink)}
.ar{display:inline-flex;flex:none;color:var(--muted)}
.ar svg{width:26px;height:14px;display:block}.ar .ln{fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round}.ar .hd{fill:currentColor}.ar .st{fill:none;stroke:currentColor;stroke-width:1.75}
.ar.via .ln{stroke-dasharray:2.2 2.6}
.conn .via{font-size:12px;color:var(--muted);margin-top:2px;overflow-wrap:anywhere}
.tags{display:flex;flex-wrap:wrap;gap:4px;margin-top:8px}
.tag{font-size:11.5px;padding:1px 7px;border-radius:5px;background:var(--soft);color:var(--ink2)}
.tag.conf-inferred{color:var(--inferred)}.tag.conf-dynamic{color:var(--dynamic)}.tag.warn{background:var(--warnbg);color:var(--warntext)}
.ops{list-style:none;margin:8px 0 0;padding:0;display:grid;gap:3px}
.ops li{display:flex;gap:8px;align-items:baseline;font:12.5px/1.45 ui-monospace,Menlo,Consolas,monospace;overflow-wrap:anywhere;min-width:0}
.ops li .m{flex:none;width:8px;height:8px;border-radius:50%;border:1.5px solid var(--ink2);background:var(--ink2);transform:translateY(1px)}
.hm{font-weight:700;color:var(--ink2)}.hm-get{color:#15803d}.hm-post{color:#2563eb}.hm-put,.hm-patch{color:#b45309}.hm-delete{color:#dc2626}
:root[data-theme=dark] .hm-get{color:#4ade80}:root[data-theme=dark] .hm-post{color:#6ea0ff}:root[data-theme=dark] .hm-put,:root[data-theme=dark] .hm-patch{color:#f59e0b}:root[data-theme=dark] .hm-delete{color:#f87171}
details.ev{margin-top:8px}
details.ev summary{list-style:none;cursor:pointer;display:inline-flex;align-items:center;gap:4px;font-size:12px;font-weight:550;color:var(--ink2)}
details.ev summary::-webkit-details-marker{display:none}
details.ev summary svg{width:12px;height:12px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
@media (prefers-reduced-motion:no-preference){details.ev summary svg{transition:transform .15s}}
details.ev[open] summary svg{transform:rotate(90deg)}
details.ev .files{margin-top:6px}
.locrow{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:0 -6px;padding:3px 6px;border-radius:6px}
.locrow:hover{background:var(--soft)}
.locrow .loc{display:flex;flex:1;min-width:0;white-space:nowrap}
.locrow .loc .dir{color:var(--muted);overflow:hidden;text-overflow:ellipsis;min-width:0;flex:0 1 auto;direction:rtl;text-align:left}.locrow .loc .dir>span{unicode-bidi:isolate}
.locrow .loc .file{flex:none;color:var(--ink)}
.locrow button.copy{font-size:11px;height:22px;padding:0 8px;border-radius:6px;color:var(--accent);opacity:0}
.locrow:hover button.copy,.locrow:focus-within button.copy,.locrow button.copy:focus-visible{opacity:1}
.locrow button.copy:hover:not(:disabled){background:var(--hover);border-color:transparent}
@media (hover:none){.locrow button.copy{opacity:1}}
.locrow input.fallback{width:100%}
.actions{display:flex;gap:6px;flex-wrap:wrap}
.muted{color:var(--muted);margin:2px 0}
.inote{margin:0;color:var(--muted);font-size:12.5px}
.ambig{background:var(--warnbg);border-left:3px solid var(--warnline);border-radius:4px;padding:6px 10px;margin:4px 0;color:var(--ink);font-size:12px;word-break:break-word}
.memb{margin:0;padding:2px 0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ink2)}
button.more{margin-top:8px;height:auto;padding:4px 0;font-size:12.5px;font-weight:500;color:var(--ink2)}button.more:hover:not(:disabled){color:var(--ink);background:none;border-color:transparent;text-decoration:underline;text-underline-offset:3px}
#statusbar{display:flex;gap:16px;align-items:center;padding:5px 16px;font-size:12px;color:var(--muted);background:var(--panel);border-top:1px solid var(--line);min-width:0}
#statusbar #status{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#statusbar .meta{flex:none;max-width:50%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums}
/* svg */
.node{cursor:pointer}.node .card{fill:var(--panel);stroke:var(--exact);stroke-width:1.4}
.node.conf-inferred .card{stroke:var(--inferred)}.node.conf-dynamic .card{stroke:var(--dynamic);stroke-dasharray:2 3;stroke-linecap:round}
.node.root .card{stroke-width:2.4}.node.focal .card{stroke:var(--accent);stroke-width:2}.halo{fill:none;stroke:var(--accent);stroke-opacity:.16;stroke-width:6;pointer-events:none}
.node.selected .card{fill:var(--hover);stroke:var(--accent);stroke-width:2.6}
.node .icon{fill:#64748b}.kind-client .icon{fill:#0e7490}.kind-route .icon{fill:#4f46e5}.kind-handler .icon{fill:#7c3aed}.kind-service .icon{fill:#475569}
.kind-queue .icon{fill:#b45309}.kind-datastore .icon{fill:#15803d}.kind-external_api .icon{fill:#be123c}
.kind-table .icon{fill:#166534}.kind-cloud_resource .icon{fill:#0369a1}.kind-telemetry .icon{fill:#9f1239}.kind-graphql_op .icon{fill:#a21caf}.kind-rpc .icon{fill:#4338ca}
.iconText{fill:#fff;font:700 11.5px system-ui,sans-serif;pointer-events:none}
.ovnode .label,.node .label{font:600 14px system-ui,sans-serif;letter-spacing:-.005em}
.cat{font:600 9.5px system-ui,sans-serif;letter-spacing:.06em;fill:var(--muted);pointer-events:none}
.ldot{fill:var(--ly-other)}.ldot.layer-domain{fill:var(--ly-domain)}.ldot.layer-data{fill:var(--ly-data)}.ldot.layer-saas{fill:var(--ly-saas)}.ldot.layer-cloud{fill:var(--ly-cloud)}.ldot.layer-telemetry{fill:var(--ly-telemetry)}.ldot.layer-messaging{fill:var(--ly-messaging)}
.io .iocnt{font:600 11.5px system-ui,sans-serif;fill:var(--ink2);font-variant-numeric:tabular-nums}
.io .ln{fill:none;stroke:var(--muted);stroke-width:1.7;stroke-linecap:round}.io .hd{fill:var(--muted)}.io .st{fill:none;stroke:var(--muted);stroke-width:1.7}
.io-in .st{fill:var(--muted)}.io-out .st{fill:var(--panel)}
.io.io-zero{opacity:.38}
.conftag{font:600 9.5px system-ui,sans-serif;letter-spacing:.04em;text-transform:uppercase;fill:var(--inferred);pointer-events:none}.conftag.conf-dynamic{fill:var(--dynamic)}
.label{font:600 13px system-ui,sans-serif;fill:var(--ink);pointer-events:none}.sub{font:11px system-ui,sans-serif;fill:var(--muted);pointer-events:none}
.pill{fill:var(--soft);stroke:var(--line)}.pillText{font:10px system-ui,sans-serif;fill:var(--exact);pointer-events:none}
.conf-inferred .pillText{fill:var(--inferred)}.conf-dynamic .pillText{fill:var(--dynamic)}
.badge{cursor:pointer}.badge circle{fill:var(--panel);stroke:var(--accent);stroke-width:1.4}.badge text{font:700 14px system-ui,sans-serif;fill:var(--accent);pointer-events:none}
.badge:hover circle{fill:var(--hover)}
.edge .line{fill:none;stroke:var(--exact);stroke-width:1.6}.edge .hit{fill:none;stroke:transparent;stroke-width:12;cursor:pointer}
.edge.conf-inferred .line{stroke:var(--inferred)}.edge.conf-dynamic .line{stroke:var(--dynamic);stroke-dasharray:1.5 5;stroke-linecap:round;stroke-width:2.2}
.edge.secondary .line{stroke-dasharray:7 5}.edge.secondary.conf-dynamic .line{stroke-dasharray:1.5 5}
/* diff (lscall diff): added green, removed red dashed, modified amber, blast radius emphasized */
#app.has-diff{grid-template-rows:auto auto 1fr auto}
#diff-banner{display:flex;flex-wrap:wrap;gap:4px 16px;align-items:center;padding:5px 14px;background:var(--warnbg);border-bottom:1px solid var(--line);font-size:12px}
#diff-banner .dtitle{font-weight:600}#diff-banner .dgrp{display:inline-flex;gap:6px;align-items:center;flex-wrap:wrap}
#diff-banner .dlbl{color:var(--muted)}#diff-banner code{background:var(--soft);border-radius:4px;padding:0 4px}
.dstat{font-variant-numeric:tabular-nums;font-weight:600}.dstat.diff-added{color:var(--add)}.dstat.diff-removed{color:var(--rem)}.dstat.diff-modified{color:var(--mod)}
#btn-diff-focus[aria-pressed=true]{background:var(--hover);border-color:var(--accent);color:var(--accent)}
.diffv.diff-added{color:var(--add)}.diffv.diff-removed{color:var(--rem)}.diffv.diff-modified{color:var(--mod)}
.edge.diff-added .line{stroke:var(--add);stroke-width:2.6}
.edge.diff-removed .line{stroke:var(--rem);stroke-width:2.4;stroke-dasharray:6 4}
.edge.diff-modified .line{stroke:var(--mod);stroke-width:2.6}
.edge.blast .line{stroke-width:2.2}
.node.diff-added .card{stroke:var(--add);stroke-width:2.6;fill:var(--tint-green)}
.node.diff-removed .card{stroke:var(--rem);stroke-width:2.4;stroke-dasharray:6 4;fill:var(--tint-red)}
.node.diff-modified .card{stroke:var(--mod);stroke-width:2.6;fill:var(--tint-amber)}
.node.blast .card{stroke-width:2.2}
.dbadge{font:700 10px system-ui,sans-serif;fill:var(--muted);pointer-events:none}
.diff-added .dbadge{fill:var(--add)}.diff-removed .dbadge{fill:var(--rem)}.diff-modified .dbadge{fill:var(--mod)}
.diff-dim{opacity:.25}
.edge.selected .line,.edge:hover .line{stroke-width:3;stroke:var(--accent)}
.elabel{font:10px system-ui,sans-serif;fill:var(--muted);pointer-events:none;paint-order:stroke;stroke:var(--bg);stroke-width:3px}
.bucket{cursor:pointer}.bucket rect{fill:var(--panel);stroke:var(--muted);stroke-dasharray:4 3}.bucket text{font:12px system-ui,sans-serif;fill:var(--accent);pointer-events:none}
.bucket:hover rect{fill:var(--hover)}.bucketEdge{fill:none;stroke:var(--muted);stroke-dasharray:3 3}
.dim{opacity:.2}.ldim{opacity:.38}
/* focus transition: leaving elements fade out as inert ghosts */
.ghosts{pointer-events:none}
/* hover: the hovered element and its direct callers/callees light up orange, everything else steps back (callmap-style) */
.hovering .node:not(.hl-self):not(.hl-nbr),.hovering .bucket{opacity:.28}.hovering .edge:not(.hl-edge){opacity:.14}
.node.hl-self .card{stroke:#ea580c;stroke-width:3;fill:var(--hl-self)}.node.hl-nbr .card{stroke:#fb923c;stroke-width:2.4;fill:var(--hl-nbr)}
.edge.hl-edge .line{stroke:#ea580c;stroke-width:3;stroke-dasharray:none}.edge.hl-edge .elabel{fill:var(--hl-text);font-weight:600}
.node.hl-self .card,.node.hl-nbr .card,.edge.hl-edge .line,.node.match .card{transition:none!important}
/* search: matches get an amber ring, the rest recede */
.searching .node:not(.match),.searching .edge{opacity:.22}.node.match .card{stroke:#d97706;stroke-width:3;fill:var(--tint-amber)}.node.match.current .card{stroke:#ea580c;stroke-width:4}
/* mindmap: project in the centre, category pills as trunks, one card per service or target as branches */
.mmcenter-box{fill:var(--ink);stroke:none}.mmcenter-t{font:700 18px system-ui,sans-serif;letter-spacing:-.01em;fill:var(--bg);pointer-events:none}.mmcenter-s{font:11.5px system-ui,sans-serif;fill:var(--bg);opacity:.72;pointer-events:none}
.mmlink{fill:none;stroke:var(--ly-other)}.mmlink.layer-domain{stroke:var(--ly-domain)}.mmlink.layer-data{stroke:var(--ly-data)}.mmlink.layer-saas{stroke:var(--ly-saas)}.mmlink.layer-cloud{stroke:var(--ly-cloud)}.mmlink.layer-telemetry{stroke:var(--ly-telemetry)}.mmlink.layer-messaging{stroke:var(--ly-messaging)}
.mmtrunk{stroke-width:2.5;stroke-linecap:round;opacity:.8}.mmbranch{stroke-width:1.5;opacity:.7}.mmlink.ldim{opacity:.25}
.mmgroup{cursor:pointer}.mmgroup-box{fill:var(--panel);stroke:var(--ly-other);stroke-width:1}.mmgroup.layer-domain .mmgroup-box{stroke:var(--ly-domain)}.mmgroup.layer-data .mmgroup-box{stroke:var(--ly-data)}.mmgroup.layer-saas .mmgroup-box{stroke:var(--ly-saas)}.mmgroup.layer-cloud .mmgroup-box{stroke:var(--ly-cloud)}.mmgroup.layer-telemetry .mmgroup-box{stroke:var(--ly-telemetry)}.mmgroup.layer-messaging .mmgroup-box{stroke:var(--ly-messaging)}
.mmgroup:hover .mmgroup-box,.mmgroup:focus-visible .mmgroup-box{fill:var(--hover)}.mmgroup.collapsed .mmgroup-box{stroke-dasharray:4 3}
.mmgroup-t{font:650 11px system-ui,sans-serif;letter-spacing:.06em;fill:var(--ink2);pointer-events:none}.mmcount{font:600 11px system-ui,sans-serif;fill:var(--muted);pointer-events:none}
.mmleaf .sub{fill:var(--muted)}.mmused{font:10.5px system-ui,sans-serif;fill:var(--muted);pointer-events:none}
#canvas[data-view=mindmap] .ovnode.ldim{opacity:.4}
/* overview + call strip: same card, radius and tokens as the node graph */
.band{font:700 10px system-ui,sans-serif;letter-spacing:.08em;text-transform:uppercase;fill:var(--ink2)}.bandline{stroke:var(--line);stroke-width:1}
.ovnode .card{stroke-width:1;filter:drop-shadow(0 1px 1.5px rgba(16,24,40,.06)) drop-shadow(0 6px 14px rgba(16,24,40,.05))}.ovnode.conf-exact:not(.focal) .card{stroke:var(--cardline)}.ovnode.focal .card{stroke-width:2}.ovnode .lift{transition:none}
.ovedge.conf-exact .line{stroke:var(--edge)}.ovedge .elabel{font-size:10.5px;font-weight:500;fill:var(--ink2);stroke-width:4px}
.chip{cursor:pointer}.chip rect{fill:var(--soft);stroke:var(--line)}.chip text{font:600 11px system-ui,sans-serif;fill:var(--ink2);pointer-events:none}
.chip:hover rect,.chip:focus-visible rect{fill:var(--hover);stroke:var(--accent)}.chip:hover text,.chip:focus-visible text{fill:var(--accent)}
.selfpill rect{fill:var(--panel);stroke:var(--line);stroke-dasharray:3 3}.selfpill text{font:11px system-ui,sans-serif;fill:var(--ink2)}
.warnpill{fill:var(--warnbg);stroke:var(--warnline)}.warntext{font:700 11px system-ui,sans-serif;fill:var(--warntext);pointer-events:none}.warn{cursor:help}.warn:hover .warnpill{stroke:var(--amber)}
#warntip{position:fixed;z-index:20;max-width:380px;padding:10px 12px;background:var(--panel);color:var(--ink);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow-lg);font-size:12px;line-height:1.4;pointer-events:none}
#warntip[hidden]{display:none}#warntip .wt-head{font-weight:650;color:var(--warntext);margin-bottom:6px}
#warntip ul{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:7px}#warntip .wt-call{display:flex;gap:6px;align-items:baseline;font-weight:550;overflow-wrap:anywhere}
#warntip .wt-conf{flex:none;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:var(--inferred)}#warntip .wt-conf.conf-dynamic{color:var(--dynamic)}
#warntip .wt-why{color:var(--muted);margin-top:1px}#warntip .wt-more{margin-top:7px;color:var(--muted)}
.ovnode:focus-visible .card{stroke:var(--accent);stroke-width:3}.ovedge:focus-visible .line{stroke:var(--accent);stroke-width:3}
.hop circle{fill:var(--accent);stroke:var(--panel);stroke-width:2}.hop text{font:700 11px system-ui,sans-serif;fill:#fff;pointer-events:none}
#call-strip{position:absolute;left:12px;bottom:12px;z-index:2;max-width:min(560px,calc(100% - 24px));max-height:38%;overflow:auto;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:8px 10px;box-shadow:var(--shadow-md)}
#call-strip[hidden]{display:none}#call-strip .stitle{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--ink2);font-weight:700}
#call-strip ol{list-style:none;margin:6px 0 0;padding:0;display:flex;flex-direction:column;gap:2px}
.step{display:flex;justify-content:flex-start;gap:8px;align-items:center;width:100%;height:auto;text-align:left;padding:4px 6px;border-radius:6px}
.step:hover:not(:disabled){background:var(--hover);border-color:transparent}.hopn{flex:none;width:20px;height:20px;border-radius:10px;background:var(--accent);color:#fff;font:700 11px system-ui,sans-serif;display:inline-flex;align-items:center;justify-content:center}
.step .sk{color:var(--ink2);font-size:11px;flex:none}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}button.primary:hover:not(:disabled){background:var(--accent-hover);border-color:var(--accent-hover)}button.primary:active:not(:disabled){background:var(--accent-hover)}
.grouphead{font:650 10px system-ui,sans-serif;letter-spacing:.08em;text-transform:uppercase;fill:var(--muted)}.unresolved .card{stroke-dasharray:5 4}
@media (prefers-reduced-motion:no-preference){.ovnode .lift{transition:transform .14s}.ovnode:hover .lift,.ovnode:focus-visible .lift{transform:translateY(-2px)}.chip rect{transition:fill .12s,stroke .12s}}
#arrow path{fill:#8b8b94}
@media (prefers-reduced-motion:no-preference){.node .card,.edge .line{transition:stroke .12s}}

:root[data-theme=dark]{--ly-domain:#6ea0ff;--ly-data:#34d399;--ly-saas:#fbbf24;--ly-cloud:#22d3ee;--ly-telemetry:#fb7185;--ly-messaging:#facc15;--ly-other:#a1a1aa;--cardline:#3a3a40;--edge:#6b6b73;--bg:#121214;--panel:#1a1a1d;--ink:#ececee;--muted:#8e8e96;--line:#2c2c30;--line2:#3f3f45;--accent:#6ea0ff;--accent-hover:#9bbfff;--amber:#f59e0b;
--exact:#9a9aa3;--add:#4ade80;--rem:#f87171;--mod:#e0a63a;--inferred:#6ea0ff;--dynamic:#f59e0b;
--hover:#2a2a2f;--soft:#232326;--ink2:#b8b8be;--warnbg:#2a2214;--warnline:#6b5420;--warntext:#f3c97a;
--shadow-xs:0 1px 2px rgba(0,0,0,.35);--shadow-md:0 1px 2px rgba(0,0,0,.3),0 6px 16px rgba(0,0,0,.35);--shadow-lg:0 12px 32px rgba(0,0,0,.55);
--tint-amber:#2b2412;--tint-green:#13271a;--tint-red:#2d1818;--hl-self:#3a2314;--hl-nbr:#2b1e14;--hl-text:#fdba74;color-scheme:dark;}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){--ly-other:#a1a1aa;--cardline:#3a3a40;--edge:#6b6b73;--bg:#121214;--panel:#1a1a1d;--ink:#ececee;--muted:#8e8e96;--line:#2c2c30;--line2:#3f3f45;--accent:#6ea0ff;--accent-hover:#9bbfff;--amber:#f59e0b;
--exact:#9a9aa3;--add:#4ade80;--rem:#f87171;--mod:#e0a63a;--inferred:#6ea0ff;--dynamic:#f59e0b;
--hover:#2a2a2f;--soft:#232326;--ink2:#b8b8be;--warnbg:#2a2214;--warnline:#6b5420;--warntext:#f3c97a;
--shadow-xs:0 1px 2px rgba(0,0,0,.35);--shadow-md:0 1px 2px rgba(0,0,0,.3),0 6px 16px rgba(0,0,0,.35);--shadow-lg:0 12px 32px rgba(0,0,0,.55);
--tint-amber:#2b2412;--tint-green:#13271a;--tint-red:#2d1818;--hl-self:#3a2314;--hl-nbr:#2b1e14;--hl-text:#fdba74;color-scheme:dark;}}
:root[data-theme=dark] button.primary{color:#121214}@media (prefers-color-scheme:dark){:root:not([data-theme=light]) button.primary{color:#121214}}
`;

export interface ShellParts {
  title: string;
  metaLine: string;
  /** Hover detail for the status bar meta (digest, schema, tool version). */
  metaDetail?: string;
  dataJson: string; // already escaped for embedding in <script type="application/json">
  scriptJs: string; // inline bundle
  /** Diff mode only: pre-escaped banner HTML (rendered under the toolbar) and the Diff Focus toggle. */
  diffBannerHtml?: string;
}

export function renderShell(p: ShellParts): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(p.title)}</title>
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='128'%20height='128'%20viewBox='0%200%20128%20128'%20role='img'%20aria-labelledby='title%20desc'%3E%3Crect%20width='128'%20height='128'%20rx='28'%20fill='%23121214'/%3E%3Cg%20transform='translate%287%208%29'%3E%3Cg%20fill='none'%20stroke-linecap='round'%20stroke-linejoin='round'%3E%3Cpath%20d='M28%2056%20H48%20Q56%2056%2056%2048%20V38%20Q56%2028%2066%2028%20H80'%20stroke='%236ea0ff'%20stroke-width='7.5'/%3E%3Cpath%20d='M48%2056%20Q56%2056%2056%2064%20V74%20Q56%2084%2066%2084%20H80'%20stroke='%236ea0ff'%20stroke-width='7.5'/%3E%3Ccircle%20cx='28'%20cy='56'%20r='9'%20fill='%23121214'%20stroke='%23ececee'%20stroke-width='6'/%3E%3Crect%20x='77'%20y='19'%20width='18'%20height='18'%20rx='5.5'%20fill='%236ea0ff'/%3E%3Crect%20x='77'%20y='75'%20width='18'%20height='18'%20rx='5.5'%20fill='%236ea0ff'/%3E%3C/g%3E%3C/g%3E%3C/svg%3E">
<style>${CSS}</style>
<script>try{var t=localStorage.getItem('lscall-theme');if(t==='dark'||t==='light')document.documentElement.setAttribute('data-theme',t)}catch(e){}</script>
</head>
<body>
<div id="app"${p.diffBannerHtml !== undefined ? ' class="has-diff"' : ""}>
<header class="top">
<div class="tb-left"><div class="brand"><svg class="logo" viewBox="14 15 84 82" aria-hidden="true"><path class="ln" d="M28 56 H48 Q56 56 56 48 V38 Q56 28 66 28 H80"/><path class="ln" d="M48 56 Q56 56 56 64 V74 Q56 84 66 84 H80"/><circle class="rt" cx="28" cy="56" r="9"/><rect class="nd" x="77" y="19" width="18" height="18" rx="5.5"/><rect class="nd" x="77" y="75" width="18" height="18" rx="5.5"/></svg><h1>lscall</h1></div>
<div id="toolbar" class="grp" role="toolbar" aria-label="History"><button id="btn-undo" class="ibtn" type="button" aria-label="Undo" title="Undo (Backspace or Z)"><svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 2.5 2.5 5.5l3 3"/><path d="M2.5 5.5h7a4 4 0 0 1 0 8h-2"/></svg></button><button id="btn-redo" class="ibtn" type="button" aria-label="Redo" title="Redo (Shift+Backspace or Shift+Z)"><svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m10.5 2.5 3 3-3 3"/><path d="M13.5 5.5h-7a4 4 0 0 0 0 8h2"/></svg></button></div></div>
<div id="searchbox" role="search"><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3.5 3.5"/></svg><input id="inp-search" type="search" placeholder="Search the graph" aria-label="Search the diagram (/)" autocomplete="off"><span id="search-count" aria-live="polite"></span><kbd aria-hidden="true">/</kbd></div>
<div class="tb-right">${p.diffBannerHtml !== undefined ? '<button id="btn-diff-focus" type="button" aria-pressed="false" title="Diff Focus: show only changed elements and their blast radius (D)">Diff Focus</button>' : ""}<div class="grp seg" role="group" aria-label="View"><button id="btn-mode-mindmap" type="button" aria-pressed="true" title="Project in the centre, its apps and dependencies as branches (O cycles views)">Mindmap</button><button id="btn-mode-flow" type="button" aria-pressed="false" title="Who calls whom: services as cards, calls as edges. Pick a service to see its callers and callees (O cycles views)">Flow</button><button id="btn-mode-graph" type="button" aria-pressed="false" title="Node-level endpoints and requests">Endpoints</button></div><button id="btn-theme" class="ibtn" type="button" aria-label="Switch to dark mode" title="Toggle dark / light mode"></button></div>
</header>
${p.diffBannerHtml ?? ""}<div id="main">
<div id="stage">
<div id="stagebar"><nav id="breadcrumb" aria-label="Breadcrumb"></nav>
<div id="viewctl" role="toolbar" aria-label="Graph controls"><div class="grp" id="hops-grp"><label class="lbl" for="sel-radius">Hops</label><select id="sel-radius"><option value="1">1</option><option value="2">2</option><option value="3">3</option></select></div><div class="grp" role="group" aria-label="Layers (click to cycle show, dim, hide)"><span class="lbl">Layers</span><span id="layer-pills"></span></div></div></div>
<svg id="canvas" xmlns="http://www.w3.org/2000/svg" role="application" aria-label="Call graph mind map" tabindex="0">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z"/></marker></defs>
</svg>
<div id="zoombox" role="group" aria-label="Zoom"><button id="btn-zoom-out" type="button" aria-label="Zoom out" title="Zoom out (-)"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 12h12"/></svg></button><button id="btn-zoom-level" type="button" aria-haspopup="listbox" aria-expanded="false" aria-controls="zoommenu" aria-label="Zoom level" title="Choose a zoom level">100%</button><div id="zoommenu" role="listbox" aria-label="Zoom levels" hidden></div><button id="btn-zoom-in" type="button" aria-label="Zoom in" title="Zoom in (+)"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6v12M6 12h12"/></svg></button><button id="btn-fit" type="button" aria-label="Fit to screen" title="Fit to screen (0)"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/></svg></button></div>
<div id="call-strip" role="region" aria-label="Call strip" hidden></div>
</div>
<aside id="inspector" aria-label="Inspector" hidden></aside>
</div>
<footer id="statusbar"><span id="status">Loading&hellip;</span><span class="meta" title="${escapeHtml(p.metaDetail ?? p.metaLine)}">${escapeHtml(p.metaLine)}</span></footer>
</div>
<noscript><p style="padding:12px">lscall needs JavaScript enabled to render the graph.</p></noscript>
<script type="application/json" id="lscall-data">${p.dataJson}</script>
<script>${p.scriptJs}</script>
</body>
</html>
`;
}
