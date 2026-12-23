/** The look and side rail that both dashboard pages share, from the approved
 * PAP-453 mockup. Each page adds only the styles of its own content. */

interface RailParts {
  /** Links of the main navigation. */
  nav: string;
  /** The project list below them. The two pages list projects for different reasons. */
  projects: string;
}

export const LOCAL_NOTICE = "May display sensitive data. Do not proxy, forward, or share.";

export const sideRail = ({ nav, projects }: RailParts): string => `<a class="skip" id="skip" href="#content">Skip to content</a><div class="layout"><aside aria-label="Dashboard navigation">
<div class="brand"><span class="logo" data-icon="pulse"></span>PA Platform<button type="button" id="menu" aria-expanded="false" aria-controls="nav" aria-label="Navigation" data-icon="menu"></button></div>
<div id="nav"><nav aria-label="Dashboard views">${nav}</nav>
${projects}</div>
<div class="foot"><p data-icon="lock">Local only</p><p>${LOCAL_NOTICE}</p></div></aside>`;

/** Icons and the narrow menu. Expects the page's `el` helper. */
export const SHELL_SCRIPT = String.raw`
const PATHS={pulse:'M2 12h5l3-9 4 18 3-9h5',menu:'M3 5h18M3 12h18M3 19h18',grid:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',calendar:'M3 5h18v16H3zM7 3v4M17 3v4M3 10h18M7 14h2m3 0h2m3 0h1M7 17h2m3 0h2',folder:'M3 5h6l2 2h10v12H3zM3 10h18',lock:'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3',left:'m15 6-6 6 6 6',right:'m9 6 6 6-6 6',filter:'M3 7h4m4 0h10M3 17h10m4 0h4M7 5h4v4H7zM13 15h4v4h-4z',clock:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l4 2',alert:'M12 3 2 20h20zM12 9v4m0 3v.5',refresh:'M20 11a8 8 0 1 0-2 6M20 4v7h-7',
 ticket:'M3 5h18v5a2 2 0 0 0 0 4v5H3v-5a2 2 0 0 0 0-4zM15 6v2m0 3v2m0 3v2',commit:'M2 12h5m10 0h5M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0',layers:'M2 7 12 2l10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5',
 success:'m5 12 5 5L20 6',failed:'M6 6l12 12M6 18 18 6',partial:'M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0M12 4v16m3-14v12m2-10v8',running:'M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0M12 8v4l3 1',crashed:'M13 2 5 14h6l-1 8 9-13h-7z',dead:'M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0M7 7l10 10',unknown:'M8 9a4 4 0 1 1 6 3c-1.500 1-2 1.500-2 3m0 4v.5'};
function icon(name,cls){
 const make=type=>document.createElementNS('http://www.w3.org/2000/svg',type),svg=make('svg'),path=make('path');
 svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');if(cls)svg.setAttribute('class',cls);
 path.setAttribute('d',PATHS[name]);svg.append(path);return svg;
}
for(const host of document.querySelectorAll('[data-icon]'))host.prepend(icon(host.dataset.icon));
// The menu button exists only on narrow screens. Wide screens always show the navigation.
function menu(open){el('menu').setAttribute('aria-expanded',String(open));el('nav').classList.toggle('is-shown',open);}
el('menu').onclick=()=>menu(!el('nav').classList.contains('is-shown'));
document.querySelector('aside').addEventListener('keydown',event=>{
 if(event.key==='Escape'&&el('nav').classList.contains('is-shown')){menu(false);el('menu').focus();}
});
`;

export const THEME_CSS = `:root{color-scheme:light;--ink:#203548;--mut:#50667a;--muted:#50667a;--teal:#096e73;--tint:#e5f4f3;--navy:#15344a;--line:#dce5ed;--bg:#f1f5f8;--panel:#fff;--soft:#f6f9fb;--green:#27a977;--gold:#eca437;--red:#d95155;--blue:#4584df;--grey:#7b8794;--violet:#8057bd;--on-green:#137751;--on-gold:#935500;--on-red:#ba3a3d;--on-blue:#245fb3;--on-grey:#4f5b66;background:var(--bg);color:var(--ink);font:14px/1.45 system-ui,sans-serif}
*{box-sizing:border-box}body,p{margin:0}[hidden]{display:none!important}h1{font-size:28px;line-height:1.2;letter-spacing:-.8px;margin:0}h2{font-size:17px;letter-spacing:-.25px;margin:0}h3,h4,h5{font-size:14px;margin:0}small,.small{font-size:12px;color:var(--mut);font-weight:450}strong,b{font-weight:650}ul{margin:0;padding:0;list-style:none}a{color:var(--teal);text-underline-offset:3px}a,summary,p,h1,h2,h3,h4{overflow-wrap:anywhere}summary,button{cursor:pointer}.muted{color:var(--mut)}
svg{flex:none;vertical-align:middle;width:17px;height:17px;stroke:currentColor;fill:none;stroke-linecap:round;stroke-linejoin:round;stroke-width:1.75}code,time,.id,.hours{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;font-variant-numeric:tabular-nums}code{overflow-wrap:anywhere}.id{font-weight:650;color:var(--teal);font-size:13px}
button,input,select{font:inherit;color:inherit;border:1px solid var(--line);background:var(--panel);border-radius:6px;padding:6px 10px;min-height:34px;min-width:0;max-width:100%}button{display:inline-flex;align-items:center;justify-content:center;gap:6px;font-weight:550}button:hover:enabled,select:hover{border-color:var(--teal);background:var(--soft)}button:disabled{cursor:default;opacity:.48}
button.flat{border:0;padding:3px;min-height:24px;color:var(--teal);background:none}button.flat:hover:enabled{background:none;text-decoration:underline}:is(a,button,input,select,summary,main,h2,[tabindex]):focus-visible{outline:3px solid #308cec;outline-offset:2px}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}.skip{position:absolute;left:8px;top:8px;padding:8px;transform:translateY(-160%);z-index:3;background:var(--panel)}.skip:focus{transform:none}.bar,.cluster,.named{display:flex;align-items:center;gap:9px}.bar{justify-content:space-between;flex-wrap:wrap}.cluster{flex-wrap:wrap}.warning{color:var(--on-gold)}
.layout{display:grid;grid-template-columns:234px minmax(0,1fr);min-height:100vh}aside{position:sticky;top:0;height:100vh;overflow:auto;background:var(--navy);color:#ebf5ff;padding:22px 13px;display:flex;flex-direction:column;gap:5px}aside>*{flex:none}.brand{display:flex;align-items:center;gap:9px;margin:0;padding:0 10px 22px;font-size:19px;letter-spacing:-.5px;color:white}.logo{display:grid;place-items:center;width:30px;height:30px;border-radius:8px;background:#78dbd0}aside .logo svg{color:#15344a;width:22px;height:22px;stroke-width:2.2}
aside a{color:inherit}aside svg{color:#b5cada}#nav>nav{display:grid;gap:1px}#nav>nav a,#projects button{display:flex;align-items:center;justify-content:flex-start;gap:10px;width:100%;min-height:38px;padding:9px 11px;border:0;border-radius:6px;background:none;color:inherit;font-size:13px;font-weight:500;line-height:1.4;text-align:left;text-decoration:none;overflow-wrap:anywhere}
#nav>nav a:hover,#projects button:hover:enabled,#nav>nav [aria-current],#projects [aria-pressed=true]{background:#285968;color:white}#nav>nav [aria-current],#projects [aria-pressed=true]{box-shadow:inset 3px 0 #78dbd0}aside [aria-current] svg{color:#8ae2d5}aside .caps{margin:23px 10px 7px;color:#abc2d4;font-size:11px;font-weight:700;letter-spacing:1.1px;text-transform:uppercase}.foot{margin-top:auto;padding:24px 10px 4px;font-size:12px;color:#c5d9e6}.foot svg{margin-right:9px}.foot p+p{margin-top:3px}#menu{display:none}
main{width:100%;min-width:0;max-width:1510px;margin:0 auto;padding:19px clamp(16px,2.4vw,38px) 32px}.crumb{min-height:22px;margin-bottom:8px;font-size:12px;color:var(--mut)}.crumbs{display:flex;flex-wrap:wrap;align-items:center;gap:0 9px;min-width:0;overflow-wrap:anywhere}.crumbs>*{min-width:0}.crumbs a{color:inherit;text-decoration:none}.crumbs a:hover{text-decoration:underline}.crumbs svg{width:14px}.title{margin-bottom:16px}.title h1{min-width:0}#refresh{border-color:transparent;background:var(--tint);color:var(--teal);font-size:13px}#refresh:hover{border-color:var(--teal)}#refresh svg{width:15px}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:9px;box-shadow:0 1px 2px #17384b05;margin:0 0 15px;padding:0;overflow:hidden}
.stats{display:grid;padding:15px 0}.stat{display:flex;flex-direction:column;gap:4px;min-width:0;padding:0 clamp(12px,1.4vw,24px)}.stat+.stat{border-left:1px solid var(--line)}.stat .label{display:flex;align-items:center;gap:9px;color:var(--mut);font-size:13px;font-weight:550}.stat .label svg{color:var(--teal)}.num{font-size:28px;line-height:1.1;letter-spacing:-.8px;font-variant-numeric:tabular-nums}.num.word{font-size:20px;line-height:1.55}
.is-success{--fill:var(--green);--on:var(--on-green)}.is-running{--fill:var(--blue);--on:var(--on-blue)}.is-partial,.is-possible{--fill:var(--gold);--on:var(--on-gold)}.is-failed{--fill:var(--red);--on:var(--on-red)}.is-crashed{--fill:#8f2d4c;--on:var(--on-red)}.is-dead{--fill:#3f4b57;--on:var(--on-grey)}.is-unknown{--fill:var(--grey);--on:var(--on-grey)}.is-inferred{--fill:var(--violet);--on:var(--violet)}
.pill,.token,.count{display:inline-flex;align-items:center;gap:5px;padding:3px 7px;border-radius:5px;background:var(--bg);color:var(--mut);font-family:system-ui,sans-serif;font-size:12px;font-weight:600;line-height:1.35;white-space:nowrap}.token{font-size:11px}.count{justify-content:center;min-width:25px;border-radius:15px}.pill[class*=is-]{background:color-mix(in srgb,var(--fill,var(--grey)) 12%,var(--panel));color:var(--on,var(--mut))}.pill svg{width:13px;height:13px;stroke-width:2.25}
.narrow-only{display:none}
@media(min-width:1400px){.layout{grid-template-columns:248px minmax(0,1fr)}}
@media(max-width:1180px){.layout{grid-template-columns:200px minmax(0,1fr)}aside{padding-inline:7px}}
@media(max-width:800px){.layout{display:block}aside{position:static;height:auto;padding:9px 14px;gap:1px}.brand{padding:0;font-size:17px}#menu{display:flex;margin-left:auto;padding:6px;border-color:transparent;background:none}#menu:hover{background:#285968}#nav{display:none;padding:10px 0}#nav.is-shown{display:block}.foot{display:none}.narrow-only{display:block}main{padding:15px}.crumb{margin-bottom:4px}h1{font-size:25px}.title{margin-bottom:12px}}
@media(max-width:600px){main{padding:12px}.stats{padding:12px 0}.stat{padding:0 9px}.stat .label{font-size:12px}.stat .label svg{display:none}.num{font-size:24px}.num.word{font-size:17px}}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--ink:#e3eef6;--mut:#b0c4d3;--muted:#b0c4d3;--teal:#7adad3;--tint:#204649;--navy:#102b3c;--line:#354d5d;--bg:#0f202d;--panel:#182e3d;--soft:#1d3545;--on-green:#65deaf;--on-gold:#ffcf78;--on-blue:#93c1ff;--on-red:#ffa1a9;--on-grey:#c3cdd6;--violet:#c0a1fa}.is-crashed{--fill:#c2577d}.is-dead{--fill:#a5b3bf}}
`;
