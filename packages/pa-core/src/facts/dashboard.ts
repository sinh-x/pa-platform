import type { Facts } from "./model.js";
import type { Layout } from "./snapshots.js";

/** Keep every daily metric, but not millions of repeated file locations in browser
 * memory. The full inventory stays in the linked JSON. Cross-root matches come first. */
export function dashboardDay({ date, sections }: Facts) {
  const layout = sections.layout.data as Layout | null;
  if (!layout) return { date, sections };
  const roots = layout.roots.map((r) => {
    const alias = (p: string) => (p.startsWith(r.root + "/") ? r.root : p.split("/", 1)[0]);
    const crossRoot = (g: (typeof r.duplicates)[number]) =>
      g.locations.some((p) => alias(p) !== alias(g.locations[0]!));
    const cross = r.duplicates.filter(crossRoot),
      sample = [...cross, ...r.duplicates.filter((g) => !crossRoot(g))].slice(0, 20);
    return {
      ...r,
      duplicateGroups: r.duplicates.length,
      crossRootGroups: cross.length,
      duplicates: sample.map((g) => ({
        digest: g.digest,
        count: g.locations.length,
        locations: g.locations.slice(0, 8),
      })),
    };
  });
  return { date, sections: { ...sections, layout: { ...sections.layout, data: { roots } } } };
}

/** All data values are text nodes, never HTML fragments or script source. */
export function renderDashboard(days: ReturnType<typeof dashboardDay>[]) {
  const json = JSON.stringify(days).replace(/</g, "\\u003c");
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>Daily facts</title>
<style>body{font:16px/1.5 system-ui;margin:2rem;color:#192c3d}table{border-collapse:collapse;margin:1em 0}td,th{border-bottom:1px solid #bcc8cc;padding:.45rem;text-align:left;vertical-align:top}summary,button{cursor:pointer}small{display:block}pre{white-space:pre-wrap;overflow-wrap:anywhere}section{margin:2em 0}details{padding:.4em}summary{font-weight:600}#detail{overflow-x:auto}</style>
<h1>Daily facts</h1><p>Asia/Ho_Chi_Minh · Latest 120 saved dates. Select a date for its measurements and coverage. Missing measurements are not zeros.</p>
<table><thead><tr><th>Date<th>Tickets created<th>Deployments<th>AI calls<th>Questions<th>Largest disk increase<th>Undocumented folders</thead><tbody id="days"></tbody></table>
<section><h2 id="selected">Date details</h2><div id="detail"></div></section><section><h2>Information questions across dates</h2><p>Checkpoints remain in the daily detail.</p><div id="topics"></div></section>
<script type="application/json" id="facts">${json}</script><script>
const days=JSON.parse(document.querySelector('#facts').textContent),topics=new Map(),detail=document.getElementById('detail');
function el(parent,tag,text){const node=document.createElement(tag);parent.append(node);if(text!==undefined)node.textContent=text;return node;}
function table(parent,headers,rows){const t=el(parent,'table'),tr=el(el(t,'thead'),'tr');for(const h of headers)el(tr,'th',h);const body=el(t,'tbody');for(const row of rows){const r=el(body,'tr');for(const value of row)el(r,'td',value??'Not measured');}}
function pairs(map){return Object.entries(map).map(([k,v])=>k+': '+v).join('; ')||'—';}
function details(f){document.getElementById('selected').textContent=f.date+' · date details';detail.replaceChildren();el(detail,'a','Complete dated JSON (all records and locations)').href=f.date+'.json';
for(const [name,s] of Object.entries(f.sections)){const p=el(detail,'details');el(p,'summary',name+' — '+s.status.replace('-',' '));if(s.reason)el(p,'p',s.reason);const d=s.data;if(!d)continue;
if(name==='tickets')table(p,['Project','Created','Closed','Reopened','Inactive '+d.staleDays+' days','Of those active','Transitions'],Object.entries(d.projects).map(([k,v])=>[k,v.created,v.closed,v.reopened,v.stale,v.staleActive,pairs(v.transitions)]));
if(name==='deployments'){el(p,'p','Missing logs: '+d.missingLog+' · Missing reports: '+d.missingReport+' · With / without ticket: '+d.ticketAssociated+' / '+d.withoutTicket+' · API session folders: '+(d.sessionFolders??'Unknown'));el(p,'p','Duration in ms: '+pairs(d.durationMs));table(p,['Team','Mode','Runtime','Repository','Status','Count'],d.groups.map(v=>[v.team,v.mode,v.runtime,v.repo,v.status,v.count]));}
if(name==='aiUsage'){el(p,'p','Estimates use prices dated '+d.priceTableDate+'. No saved calls is not proof of no usage.');if(d.rows.some(v=>v.runtime==='agy'))el(p,'p','Antigravity metadata reports total tokens only.');table(p,['Runtime','Model','Calls','Priced','Input','Output','Cache create','Cache read','Total tokens','Estimated USD'],d.rows.map(v=>[v.runtime,v.model,v.calls,v.pricedCalls,...(v.runtime==='agy'?['—','—','—','—']:[v.input,v.output,v.cacheCreate,v.cacheRead]),String(v.total)+(v.totalIncomplete?' (incomplete)':''),v.usd===null?'Unpriced':v.usd.toFixed(4)+(v.pricedCalls<v.calls?' (partial)':'')]));}
if(name==='disk'){el(p,'p','Allocated bytes compared with '+(d.comparisonDate??'no previous snapshot')+'. Parent areas and workspace rows overlap.');table(p,['Root','Bytes','Change','Files','Folders','Coverage'],d.roots.map(v=>[v.root,v.bytes,v.change,v.files,v.folders,v.partial?'Partial':'Complete']));}
if(name==='questions')table(p,['Deployment','Repository','Class','Topic','Header','Question'],d.records.map(v=>[v.deployment,v.repo,v.classification,v.topic??'—',v.header,v.text]));
if(name==='layout'){for(const r of d.roots){el(p,'h3',r.root);el(p,'p',r.documented?'Absent: '+(r.absent.join(', ')||'None'):'Layout not documented');if(r.undocumented.length)table(p,['Undocumented folder','First seen'],r.undocumented.map(u=>[u.folder,u.firstSeen]));el(p,'p',r.duplicateGroups+' duplicate groups ('+r.crossRootGroups+' involving related roots). Showing up to 20 groups and 8 locations per group; see the complete JSON for all locations.');if(r.duplicates.length)table(p,['Digest','Location count','Locations'],r.duplicates.map(g=>[g.digest,g.count,g.locations.join(' · ')]));}}
const coverage=el(p,'details');el(coverage,'summary','Source coverage');el(coverage,'pre',JSON.stringify(s.coverage,null,2));}}
for(const f of days){const tr=el(document.querySelector('#days'),'tr');el(el(tr,'td'),'button',f.date).onclick=()=>details(f);const s=f.sections;
for(const [name,metric] of [['tickets',d=>Object.values(d.projects).reduce((n,p)=>n+p.created,0)],['deployments',d=>d.count],['aiUsage',d=>d.rows.length?d.rows.reduce((n,r)=>n+r.calls,0):'No saved calls'],['questions',d=>d.records.length],['disk',d=>d.largestGrowers.length?d.largestGrowers[0].root+' +'+d.largestGrowers[0].change+' B':'No measured increase'],['layout',d=>d.roots.reduce((n,r)=>n+r.undocumented.length,0)]]){const part=s[name],cell=el(tr,'td');if(part.data)cell.textContent=metric(part.data);el(cell,'small',part.status.replace('-',' '));}
for(const q of s.questions.data?.records??[]){if(q.classification==='checkpoint')continue;if(!topics.has(q.topic))topics.set(q.topic,[]);topics.get(q.topic).push([f.date,q]);}}
for(const [topic,items] of [...topics].sort((a,b)=>b[1].length-a[1].length)){const d=el(document.querySelector('#topics'),'details');el(d,'summary',topic+' ('+items.length+')');const list=el(d,'ul');for(const [date,q] of items)el(list,'li',date+' · '+q.deployment+' · '+q.header+' — '+q.text);}
if(days.length)details(days[0]);else detail.textContent='No daily facts have been saved.';</script></html>`;
}
