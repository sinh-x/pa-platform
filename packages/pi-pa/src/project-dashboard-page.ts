export const PROJECT_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>PA Platform — Project dashboard</title><link rel="stylesheet" href="/projects.css"><script src="/projects.js" defer></script></head><body>
<a class="skip" id="skip" href="#content">Skip to content</a><div class="layout"><aside aria-label="Dashboard navigation"><strong class="brand">PA Platform</strong><nav aria-label="All projects"><a id="all" href="#/">Overview · All projects</a></nav><h2>Projects with open sessions</h2><div id="sidebar"></div><p><a href="/sessions-legacy">Classic session dashboard</a></p></aside>
<main tabindex="-1" id="content"><header class="toolbar"><button id="refresh" type="button">Refresh observations</button><span>Local to this host · Worktrees may update Treehouse pool metadata</span></header><p id="status" role="status" aria-live="polite">Loading observations…</p><noscript>This view requires JavaScript. Use the PPA session inventory command for a text view.</noscript><div id="view"></div></main></div></body></html>`;

export const PROJECT_SCRIPT = String.raw`(() => {
'use strict';
const labels={overview:'Overview',sessions:'Sessions',tickets:'Tickets',worktrees:'Worktrees'};
const stages={'idea':'Idea','requirement-review':'Requirement review','pending-approval':'Pending approval','pending-implementation':'Pending implementation','implementing':'Implementing','review-uat':'Review / UAT','done':'Done','rejected':'Rejected','cancelled':'Cancelled'};
const sources={projects:null,sessions:null,tickets:null},history={projects:null,sessions:null,tickets:null},members=new Map();
let byProject=new Map(), ticketSessions=new Map();
const el=id=>document.getElementById(id),view=el('view'),sidebar=el('sidebar'),main=el('content'),global=el('all'),refresh=el('refresh');
let refreshing=false, everRefreshed=false, pendingPage=false, sessionOffset=0, showAllProjects=false, closedOpen=false;
const pages={active:null,closed:null}, pageErrors={active:'',closed:''};
let worktreeAttempt=null, worktreeAgeTimer;
const coverageNotes={
 'herdr-coverage-incomplete':'HerdR location coverage is incomplete.',
 'herdr-roster-malformed-or-over-limit':'The HerdR session list could not be fully interpreted.',
 'process-liveness-unverified':'Some process identities could not be verified.',
 'invalid-deployment-metadata':'Some launch records could not be matched.',
 'ticket-record-unavailable':'Some ticket records could not be read or verified.',
 'ticket-read-limit':'The ticket read reached its observation limit.',
 'project-metadata-withheld':'Some project metadata could not be displayed.',
};
const node=(type,text,cls)=>{const n=document.createElement(type);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;};
const link=(title,href)=>{const n=node('a',title);n.href=href;return n;};
const route=(project,which)=>'#/'+project+'/'+which;
const section=(title,cls='panel')=>{const n=node('section',undefined,cls);n.append(node('h2',title));return n;};
const disclosure=(title,...children)=>{const n=node('details');n.append(node('summary',title),...children);return n;};
const badge=text=>node('span',text,'badge');
function button(title,action){const n=node('button',title);n.type='button';n.onclick=action;return n;}
function setSource(key,next){
 if(!next||!['complete','partial','unavailable'].includes(next.state))next={state:'unavailable'};
 sources[key]=next;
 if(next.state==='complete')history[key]=next;
}
const displayed=key=>sources[key]?.state==='unavailable' ? history[key] : sources[key];
const sessionView=()=>displayed('sessions')?.data;
const scoped=project=>byProject.get(project)||[];
const ticketKey=(project,ticket)=>JSON.stringify([project,ticket]);
function reindexSessions(){
 byProject=new Map();ticketSessions=new Map();
 for(const row of sessionView()?.rows||[]){
  if(!byProject.has(row.project))byProject.set(row.project,[]);byProject.get(row.project).push(row);
  if(row.project&&row.ticket){const key=ticketKey(row.project,row.ticket);ticketSessions.set(key,(ticketSessions.get(key)||0)+1);}
 }
}
const howMany=(project,ticket)=>ticketSessions.get(ticketKey(project,ticket))||0;
const sessionCount=project=>sessionView()?.countsComplete?scoped(project).length:null;
const ticketCount=project=>displayed('tickets')?.data?.totals?.[project]?.outstanding??null;
const countText=n=>n===null?'Unknown':String(n);
const stamp=at=>at?new Date(at).toLocaleString(undefined,{timeZone:'UTC',timeZoneName:'short'}):'Time unknown';
function sourceStatus(key,title){
 const last=displayed(key),current=sources[key],capture=last?.capture?.endedAt;
 if(!current)return title+': not yet read';
 if(current.state==='unavailable')return title+': unavailable'+(capture?' · historical observation from '+stamp(capture):'');
 const age=capture?Math.max(0,Math.floor((Date.now()-Date.parse(capture))/60000)):null;
 return title+': '+current.state+' · '+stamp(capture)+(age!==null&&age>=1?' · stale ('+age+'m old)':'');
}
const historical=key=>sources[key]?.state==='unavailable'&&history[key];
const observedTickets=p=>displayed('tickets')?.data?.observedOutstanding?.[p]??0;
function metric(n,key,observed=0){
 const label=n!==null?countText(n):observed>0?observed+' observed (partial)':'Unknown';
 return label+(label!=='Unknown'&&historical(key)?' (historical)':'');
}
function sourceDetail(){
 const box=node('ul');
 for(const [key,label] of [['projects','Projects'],['sessions','Sessions'],['tickets','Tickets']]){
  const status=sources[key];if(!status||status.state==='complete')continue;
  const notes=[...new Set((status.reasons||[]).map(reason=>coverageNotes[reason]).filter(Boolean))];
  box.append(node('li',label+': '+(notes.length?notes.join(' '):status.state==='unavailable'?'No new observation is available.':'Coverage is incomplete.')));
 }
 return box.children.length?disclosure('Why some counts are incomplete',box):null;
}
function tabs(project,active){
 const nav=node('nav',undefined,'scope-nav');nav.setAttribute('aria-label',project.label+' views');
 for(const [key,label] of Object.entries(labels)){
  const a=link(label,route(project.key,key));if(active===key)a.setAttribute('aria-current','page');
  if(key==='sessions'||key==='tickets'){const n=key==='sessions'?sessionCount(project.key):ticketCount(project.key),source=key==='sessions'?'sessions':'tickets';
   const text=metric(n,source,key==='sessions'?scoped(project.key).length:observedTickets(project.key));
   const b=badge(text);b.setAttribute('aria-hidden','true');a.append(b);
   a.setAttribute('aria-label',label+': '+text+(key==='sessions'?' verified-open':' outstanding'));}
  nav.append(a);
 }
 return nav;
}
function renderSidebar(project,active){
 sidebar.replaceChildren();if(project)global.removeAttribute('aria-current');else global.setAttribute('aria-current','page');
 for(const entry of [...members.values()].sort((a,b)=>a.key.localeCompare(b.key))){const card=node('section',undefined,'nav-group');card.append(node('h3',entry.label),tabs(entry,project?.key===entry.key?active:null));
  if(!scoped(entry.key).length)card.append(node('p','Previously observed','sidebar-history'));sidebar.append(card);}
 if(!members.size)sidebar.append(node('p',sessionView()?.countsComplete?'No verified-open projects observed.':'Session membership unavailable.'));
}
function catalogue(){
 const last=history.projects?.data||[], current=displayed('projects');
 if(current?.state!=='partial')return current?.data||[];
 return [...new Map([...last,...current.data].map(p=>[p.key,p])).values()].sort((a,b)=>a.key.localeCompare(b.key));
}
function updateMembership(){
 const observation=sources.sessions;
 if(!observation?.data)return;
 if(observation.state==='complete'&&observation.data.countsComplete&&sources.projects?.state==='complete')members.clear();
 const rows=new Set(observation.data.rows.map(row=>row.project));
 for(const project of catalogue())if(rows.has(project.key))members.set(project.key,project);
}
function summary(project){
 const registered=catalogue(), all=project?[project]:showAllProjects?registered:registered.filter(p=>members.has(p.key));
 const ticketData=displayed('tickets')?.data, sum=values=>values.reduce((total,n)=>total+n,0);
 const total=(source,values)=>values.some(n=>n===null)||(!project&&(sources.projects?.state!=='complete'||!displayed(source)?.data||!all.length&&!showAllProjects&&!sessionView()?.countsComplete))?null:sum(values);
 if(!project){
  const options=node('div',undefined,'row project-filter'), label=node('label'), toggle=node('input');
  toggle.type='checkbox';toggle.id='show-all-projects';toggle.checked=showAllProjects;
  toggle.onchange=()=>{showAllProjects=toggle.checked;render(false);el('show-all-projects').focus();};
  label.append(toggle,node('span','Show all registered projects'));
  options.append(label,node('span',showAllProjects?'Registered projects':'Projects with verified-open sessions','muted'));view.append(options);
 }
 const metrics=node('div',undefined,'metrics');
 for(const [title,source,value,observed] of [['Verified-open sessions','sessions',total('sessions',all.map(p=>sessionCount(p.key))),sum(all.map(p=>scoped(p.key).length))],
  ['Outstanding tickets','tickets',total('tickets',all.map(p=>ticketCount(p.key))),sum(all.map(p=>observedTickets(p.key)))],
  ['Tickets with verified blockers','tickets',total('tickets',all.map(p=>ticketData?.attention?.[p.key]?.count??null)),sum(all.map(p=>ticketData?.attention?.[p.key]?.observed.length??0))]]){
  const panel=section(title);panel.append(node('strong',metric(value,source,observed),'metric'));metrics.append(panel);
 }
 view.append(metrics);
 if(!project){
  const grid=node('div',undefined,'project-grid');for(const p of all){
   const panel=section(p.label);panel.append(node('p',metric(sessionCount(p.key),'sessions',scoped(p.key).length)+' verified-open · '+metric(ticketCount(p.key),'tickets',observedTickets(p.key))+' outstanding','muted'));
   panel.append(link('Open '+p.label+' overview',route(p.key,'overview')));grid.append(panel);
  }
  if(!all.length)grid.append(node('p',showAllProjects?(sources.projects?.state==='complete'?'No registered projects.':'Project catalogue unavailable.'):(sessionView()?.countsComplete?'No projects with verified-open sessions.':'No active projects could be verified in this observation.')+' Use Show all registered projects to browse tickets.'));
  view.append(grid);
 }
 const row=node('div',undefined,'overview-columns'), attention=section('Needs attention'), facts=section(project?'Session snapshot':'Session coverage');
 const blocked=all.flatMap(p=>(ticketData?.attention?.[p.key]?.observed||[]).map(ticket=>({project:p,ticket})));
 if(!blocked.length)attention.append(node('p',ticketData&&all.length&&all.every(p=>ticketData.attention?.[p.key]?.count===0)?'No verified blockers in the observed tickets.':'Blocker coverage unavailable or incomplete.','muted'));
 for(const {project:p,ticket} of blocked.slice(0,8)){
  const entry=node('div',undefined,'entry'), matched=howMany(p.key,ticket.id);
  entry.append(link(ticket.id+' · '+(ticket.title||'Title unavailable'),route(p.key,'tickets')),node('p','Blocked by '+ticket.blocker+(historical('tickets')?' (historical)':'')+' · '+(matched?matched+' verified-open':sessionView()?.countsComplete?'No verified-open session observed':'Session evidence incomplete')+(historical('sessions')?' (historical)':''),'muted'));attention.append(entry);
 }
 if(blocked.length>8||all.some(p=>(ticketData?.attention?.[p.key]?.count??0)>(ticketData?.attention?.[p.key]?.observed.length??0)))attention.append(node('p','More blocked tickets may be visible on the project boards.','muted'));
 if(project){
  for(const session of scoped(project.key).slice(0,3))facts.append(node('p',(session.team||'Session')+' · '+(session.location?.workspaceLabel||'Location unknown')+' · '+elapsed(session.elapsedMinutes),'entry'));
  if(!scoped(project.key).length)facts.append(node('p',sessionView()?.countsComplete?'No verified-open sessions observed.':'Session evidence incomplete.','muted'));
  facts.append(link('Open Sessions',route(project.key,'sessions')));
 }else facts.append(node('p','The sidebar lists projects with verified-open sessions. Use Show all registered projects to browse projects without sessions.','muted'));
 row.append(attention,facts);view.append(row);
}
function elapsed(n){return n===null?'Alive time unknown':n===0?'<1m alive':(n>=60?Math.floor(n/60)+'h ':'')+n%60+'m alive';}
function sessionCard(row){
 const n=node('article',undefined,'card'),heading=node('div',undefined,'row spread');
 heading.append(node('h4',[row.team,row.mode].filter(Boolean).join(' / ')||'Session'),badge(row.activity?row.activity.state[0].toUpperCase()+row.activity.state.slice(1):'Activity unknown'));
 const states=node('p',undefined,'row');states.append(badge('Verified-open'),node('strong',elapsed(row.elapsedMinutes)),badge({mapped:'Mapped',qualified:'Location qualified',unmatched:'Unmatched',unknown:'Location unknown',ambiguous:'Ambiguous'}[row.placement]));
 n.append(heading,states,node('p',(row.ticket||'No verified ticket')+' · '+row.deploymentId,'muted'),disclosure('Identifiers & evidence',node('p','Registry: '+(row.registryStatus||'unknown')),node('p','Activity observed: '+stamp(row.activity?.observedAt))));return n;
}
function sessions(project){
 const rows=scoped(project.key), size=100;
 if(!rows.length){view.append(node('p',sessionView()?.countsComplete?'No verified-open sessions observed.':'No verified-open sessions in the available observations.'));return;}
 const groups=new Map(),unplaced=[];
 for(const row of rows.slice(sessionOffset,sessionOffset+size)){
  const loc=row.location;if(!loc){unplaced.push(row);continue;}
  const scope=JSON.stringify([loc.session,loc.workspaceId]);if(!groups.has(scope))groups.set(scope,{loc,tabs:new Map()});
  const tabs=groups.get(scope).tabs;if(!tabs.has(loc.tabId))tabs.set(loc.tabId,{loc,rows:[]});tabs.get(loc.tabId).rows.push(row);
 }
 const cards=(entries,host)=>{const grid=node('div',undefined,'session-grid');grid.append(...entries.map(sessionCard));host.append(grid);};
 for(const {loc,tabs} of groups.values()){
  const box=section(loc.workspaceLabel||loc.workspaceId);for(const {loc,rows} of tabs.values()){const tab=node('section',undefined,'tab');tab.append(node('h3',(loc.tabLabel||loc.tabId)+' · '+rows.length));cards(rows,tab);box.append(tab);}view.append(box);
 }
 if(unplaced.length){const box=section('HerdR location unknown');cards(unplaced,box);view.append(box);}
 if(rows.length>size){const nav=node('div',undefined,'row');nav.append(node('p','Sessions '+(sessionOffset+1)+'–'+Math.min(sessionOffset+size,rows.length)+' of '+rows.length));
  if(sessionOffset)nav.append(button('Previous sessions',()=>{sessionOffset-=size;render(true);}));
  if(sessionOffset+size<rows.length)nav.append(button('Next sessions',()=>{sessionOffset+=size;render(true);}));view.append(nav);}
}
function ticketCard(row){
 const n=node('article',undefined,'card');n.append(node('h4',row.id),node('p',row.title||'Title unavailable'),node('p','Owner: '+(row.assignee||'unknown'),'muted'),badge(row.priority||'Priority unknown'));
 const matched=howMany(row.project,row.id), previous=historical('sessions');
 n.append(node('p',matched?matched+' verified-open '+(matched===1?'session':'sessions')+(previous?' (historical)':''):sessionView()?.countsComplete?'No verified-open session observed'+(previous?' (historical)':''):'Session evidence incomplete','muted'));
 for(const blocker of row.blockers)n.append(node('p',(blocker.disposition==='outstanding'?'Blocked by ':blocker.disposition==='closed'?'Closed dependency: ':'Unverified dependency: ')+blocker.id,'blocker'));
 if(!row.blockersComplete)n.append(node('p','Dependency evidence incomplete.','muted'));
 n.append(disclosure('Ticket details',node('p','Stage: '+stages[row.status]),link('Project Sessions',route(row.project,'sessions'))));return n;
}
function board(response,columns,title){
 const n=node('div',undefined,'board');n.setAttribute('role','region');n.setAttribute('aria-label',title);n.tabIndex=0;
 for(const key of columns){const lane=node('section',undefined,'lane');lane.dataset.stage=key;
  const exact=response.totals?.stages?.[key]??null, observed=response.observedStages?.[key]??0;
  const inStage=response.rows.filter(row=>row.status===key);
  lane.append(node('h3',stages[key]+' · '+metric(exact,'tickets',observed)));
  const empty=exact===0?'No tickets in this stage.':exact===null&&!observed?'No tickets observed in this stage.':'No cards on this page.';
  lane.append(...(inStage.length?inStage.map(ticketCard):[node('p',empty,'muted')]));n.append(lane);}
 return n;
}
function ticketGroup(host,project,snapshot,group){
 const page=pages[group], error=pageErrors[group];
 if(page?.project!==project||page.revision!==snapshot.revision){
  host.append(node('p',error||'Loading '+group+' tickets…'));
  if(!error&&!refreshing)void readPage(project,snapshot.revision,group,0);return;
 }
 if(error)host.append(node('p',error));
 const {rows,next,pageSize}=page.response;
 host.append(board(page.response,snapshot[group],group==='active'?'Active PA ticket stages':'Closed PA ticket stages'));
 if(page.offset||next){
  const controls=node('div',undefined,'row');controls.append(node('p',(group==='active'?'Active':'Closed')+' ticket cards '+(page.offset+1)+'–'+(page.offset+rows.length)));
  if(page.offset)controls.append(button('Previous '+group+' tickets',()=>{void readPage(project,page.revision,group,Math.max(0,page.offset-pageSize));}));
  if(next)controls.append(button('Next '+group+' tickets',()=>{void readPage(project,page.revision,group,next.offset);}));host.append(controls);
 }
}
function tickets(project){
 const snapshot=displayed('tickets')?.data;if(!snapshot){view.append(node('p','Tickets unavailable. Refresh observations to retry.'));return;}
 ticketGroup(view,project.key,snapshot,'active');
 const closed=disclosure('Closed stages · Done, Rejected, Cancelled');closed.open=closedOpen;
 closed.ontoggle=()=>{
  if(!closed.isConnected||closedOpen===closed.open)return;
  closedOpen=closed.open;
  if(closedOpen){const content=node('div');closed.append(content);ticketGroup(content,project.key,snapshot,'closed');}
  else closed.querySelector('div')?.remove();
 };
 if(closedOpen){const content=node('div');closed.append(content);ticketGroup(content,project.key,snapshot,'closed');}
 view.append(closed);
}
const worktreeStatuses={'available':'Available','leased':'Leased','in-use':'In use','dirty':'Dirty','damaged':'Damaged','unverified':'Unverified','unknown':'Unknown'};
const worktreeFailures={busy:'Another Worktrees observation is still running.',
 'project-unavailable':'The selected repository could not be verified.',
 'provider-unavailable':'The required Treehouse dashboard provider could not be used.',
 'provider-timeout':'The Treehouse observation did not finish in time.',
 'pool-unavailable':'The pool could not be verified for this repository.',
 'pool-changed':'The pool or repository selection changed during the observation.'};
function worktrees(){
 const setup=section('Treehouse setup'), pool=section('Managed worktrees');
 setup.append(node('p','Opening or refreshing this view can update Treehouse pool metadata. It does not acquire or return leases.','muted'));
 view.append(setup,pool);
 const capture=node('p',undefined,'muted');capture.setAttribute('role','status');pool.append(capture);
 const attempt=worktreeAttempt, result=attempt?.result, data=result?.data;
 if(!result){capture.textContent='Observing Treehouse…';return;}
 if(!data){
  capture.textContent='Worktrees unavailable. '+(worktreeFailures[result.reasons?.[0]]||'A new observation is not available.')+' Refresh Worktrees to retry.';
  return;
 }
 setup.append(node('p','Pool: '+(data.presence==='present'?'Observed':'Not observed')),node('p','Effective base branch: '+(data.base||'Unknown')+(data.baseOrigin==='configured'?' (configured)':data.baseOrigin==='repository-default'?' (repository default)':'')),
  node('p','Configured slot limit: '+countText(data.maxTrees)));
 const updateAge=()=>{
  const end=result.capture?.endedAt, age=Date.now()-Date.parse(end);
  capture.textContent='Observed '+stamp(end)+' · '+(result.state==='partial'?'Partial coverage':'Complete sample')+(age>=60000?' · Stale: previous observation; rows and tickets are not current.':'');
  if(Number.isFinite(age)&&age<60000)worktreeAgeTimer=setTimeout(updateAge,Math.max(1,60000-age));
 };
 updateAge();
 if(data.presence==='absent'){pool.append(node('p','No pool observed for this repository.'));return;}
 if(data.sampledCount===null)pool.append(node('p','Some slots could not be confirmed. Complete counts are unavailable.'));
 else {
  const counts=Object.entries(worktreeStatuses).flatMap(([status,label])=>{
   const count=data.rows.filter(row=>row.status===status).length;return count?[label+': '+count]:[];
  });
  pool.append(node('p','Managed slots in this sample: '+data.sampledCount+(data.sampledCount===0?' · The pool is empty.':' · '+counts.join(' · '))));
 }
 if(!data.rows.length)return;
 const wrap=node('div',undefined,'worktree-table'), table=node('table'), head=node('thead'), headings=node('tr'), body=node('tbody');
 wrap.tabIndex=0;wrap.setAttribute('role','region');wrap.setAttribute('aria-label','Observed Treehouse slots');
 for(const name of ['Pool slot','Branch','Treehouse status','Ticket']){const cell=node('th',name);cell.scope='col';headings.append(cell);}
 head.append(headings);table.append(head,body);wrap.append(table);pool.append(wrap);
 for(const row of data.rows){
  const tr=node('tr'), slot=node('th',row.slot), ticket=node('td');slot.scope='row';
  tr.append(slot,node('td',row.detached?'Detached':row.branch||'Unknown'),node('td',worktreeStatuses[row.status]||'Unknown'),ticket);
  if(row.ticket.state==='no-active-lease'){
   const dash=node('span','—');dash.setAttribute('aria-hidden','true');ticket.append(dash,node('span','No active lease','sr-only'));
  }else ticket.textContent=row.ticket.state==='verified'?row.ticket.id:'Unknown';
  body.append(tr);
 }
 pool.append(node('p','Ticket: a verified ID matches the observed lease. — means no active lease; Unknown means the association could not be verified.','muted'));
}
function syncWorktrees(force=false){
 const {project,which}=selection();
 if(!everRefreshed||which!=='worktrees'){worktreeAttempt=null;return;}
 if(!force&&worktreeAttempt?.project===project.key)return;
 const attempt={project:project.key,result:null};worktreeAttempt=attempt;
 void (async()=>{
  try{
   const response=await fetch('/v2/project-worktrees?project='+encodeURIComponent(attempt.project),{method:'POST',credentials:'omit',cache:'no-store',headers:{'X-PPA-Sessions':'1'},signal:AbortSignal.timeout(16000)});
   const body=await response.json();
   attempt.result=['complete','partial','unavailable'].includes(body.state)?body:{state:'unavailable',reasons:[body.error]};
  }catch{attempt.result={state:'unavailable'};}
  const current=selection();
  if(worktreeAttempt===attempt&&current.which==='worktrees'&&current.project?.key===attempt.project)render(false);
 })();
}
function selection(){
 const parts=location.hash.split('/'), project=parts.length===3&&parts[0]==='#'?catalogue().find(p=>p.key===parts[1]):null;
 return {project,which:project&&Object.hasOwn(labels,parts[2])?parts[2]:'overview'};
}
function render(focus){
 const {project,which}=selection();syncWorktrees();clearTimeout(worktreeAgeTimer);
 refresh.textContent=which==='worktrees'?'Refresh Worktrees':'Refresh observations';
 refresh.disabled=which==='worktrees'?!worktreeAttempt?.result:refreshing||pendingPage;
 renderSidebar(project,which);view.replaceChildren();
 view.append(node('h1',project?(which==='overview'?project.label:project.label+' / '+labels[which]):showAllProjects?'All projects overview':'Active projects overview'));
 if(project)view.append(tabs(project,which));
 if(!everRefreshed)return;
 const detail=sourceDetail();if(detail)view.append(detail);
 if(which==='sessions')sessions(project);else if(which==='tickets')tickets(project);else if(which==='worktrees')worktrees();else summary(project);
 if(focus)main.focus();
}
async function json(path){
 const response=await fetch(path,{credentials:'omit',cache:'no-store',headers:{'X-PPA-Sessions':'1'},signal:AbortSignal.timeout(16000)});
 if(!response.ok)throw new Error('Dashboard read unavailable');return response.json();
}
async function readPage(project,revision,group,offset){
 if(pendingPage||refreshing)return;
 pendingPage=true;refresh.disabled=true;
 const keepFocus=view.contains(document.activeElement);
 try{
  const query=new URLSearchParams({project,revision,group});if(offset)query.set('offset',String(offset));
  const response=await json('/v2/project-tickets?'+query);
  const allowed=displayed('tickets')?.data?.[group]||[];
  if(response.revision!==revision||!Array.isArray(response.rows)||response.rows.some(row=>row.project!==project||!allowed.includes(row.status)))throw new Error('Wrong revision or scope');
  pages[group]={project,revision,offset,response};pageErrors[group]='';
 }catch{pageErrors[group]='Ticket cards unavailable. Refresh observations to retry.';}
 finally{
  pendingPage=false;refresh.disabled=false;
  const current=selection().project?.key===project;
  render(false);
  if(keepFocus&&current&&group==='closed')view.querySelector('details:last-child > summary')?.focus();
  else if(keepFocus&&current)main.focus();
 }
}
async function readAll(){
 if(refreshing||pendingPage)return;
 refreshing=true;refresh.disabled=true;el('status').textContent='Refreshing observations. Displayed results are previous observations.';
 for(const [kind,path] of [['projects','/v2/projects'],['sessions','/v2/project-sessions'],['tickets','/v2/project-tickets']]){
  try{setSource(kind,await json(path));}catch{setSource(kind,{state:'unavailable'});}
 }
 reindexSessions();updateMembership();pageErrors.active='';pageErrors.closed='';sessionOffset=0;refreshing=false;everRefreshed=true;refresh.disabled=false;
 el('status').textContent=[sourceStatus('projects','Projects'),sourceStatus('sessions','Sessions'),sourceStatus('tickets','Tickets')].join(' | ');
 render(false);
}
window.addEventListener('hashchange',()=>{sessionOffset=0;pageErrors.active='';pageErrors.closed='';closedOpen=false;worktreeAttempt=null;render(true);});
el('skip').onclick=event=>{event.preventDefault();main.focus();};
refresh.onclick=()=>{if(selection().which==='worktrees'){syncWorktrees(true);render(false);}else void readAll();};
render(false);void readAll();
})();`;

export const PROJECT_CSS = `:root{color-scheme:light;background:#f1f5f8;color:#203548;font:14px/1.5 system-ui,sans-serif;--line:#dce5ed;--muted:#50667a;--teal:#096e73;--navy:#15344a}
*{box-sizing:border-box}body{margin:0}h1,h2,h3,h4,p{margin:0}h1{font-size:clamp(1.6rem,4vw,2.5rem);line-height:1.15;margin-bottom:12px}h2{font-size:1.12rem}h3,h4{font-size:1rem}a{color:var(--teal);text-underline-offset:3px}a,summary,p,h1,h2,h3,h4{overflow-wrap:anywhere}a:focus-visible,summary:focus-visible,button:focus-visible,.board:focus-visible,main:focus-visible{outline:3px solid #168b96;outline-offset:3px}summary,button{cursor:pointer}button{font:inherit;padding:5px 9px;color:var(--navy);background:white;border:1px solid #a4b5c4;border-radius:6px}.muted,#status{color:var(--muted)}.row,.scope-nav,.toolbar{display:flex;gap:9px;align-items:center;flex-wrap:wrap}.spread{justify-content:space-between}
.layout{display:grid;grid-template-columns:248px minmax(0,1fr);min-height:100vh}aside{position:sticky;top:0;height:100vh;overflow:auto;padding:20px 15px;background:var(--navy);color:#e6f0f6}aside a{color:inherit}aside h2{margin-top:18px;color:#bad5e3;font-size:.9rem}.brand{display:block;margin-bottom:14px;color:white;font-size:1.15rem}.nav-group{border-top:1px solid #42647a;margin:9px 0;padding-top:7px}.nav-group .scope-nav{display:grid;gap:2px;margin:4px 0}.nav-group a,#all{padding:4px 7px;border-radius:4px;text-decoration:none}.nav-group a{display:flex;justify-content:space-between;gap:7px}.nav-group a[aria-current=page],#all[aria-current=page]{background:#285968;color:white}.badge{display:inline-block;padding:1px 6px;margin-left:4px;border-radius:6px;background:#dff1ef;color:#115859;font-size:.85rem;font-weight:700}
main{width:100%;min-width:0;max-width:1500px;padding:20px clamp(14px,3vw,38px) 40px;margin:0 auto}.toolbar,#status,.scope-nav{margin-bottom:12px}.panel,.card{background:white;border:1px solid var(--line);border-radius:8px;min-width:0;padding:12px;margin-bottom:9px}.panel>*+*,.card>*+*,details>p{margin-top:5px}.project-grid,.session-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,235px),1fr));gap:9px}.tab{border-top:1px solid var(--line);padding-top:6px;margin-top:8px}.tab h3{margin-bottom:5px}.blocker{color:#704a09;background:#fff2d7;padding:4px}.board{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(185px,1fr);gap:8px;overflow-x:auto;align-items:stretch;padding:3px 3px 12px;scroll-snap-type:x proximity}.lane{background:#e8eef3;border:1px solid var(--line);border-radius:8px;padding:8px;min-width:0;scroll-snap-align:start}.lane h3{margin-bottom:7px}.skip{position:absolute;left:8px;top:8px;background:white;padding:8px;transform:translateY(-160%);z-index:3}.skip:focus{transform:none}
.project-filter{margin-bottom:12px}.project-filter label{display:inline-flex;align-items:center;gap:6px;cursor:pointer}.project-filter input:focus-visible{outline:2px solid #168b96;outline-offset:2px}#view>details{margin-bottom:10px}.metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:9px}.metric{display:block;font-size:1.55rem}.overview-columns{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px}.entry{border-top:1px solid var(--line);padding-top:7px}.sidebar-history{font-size:.85rem;color:#bad5e3}
@media(max-width:780px){.overview-columns{grid-template-columns:1fr}.layout{display:block}aside{position:static;height:auto;padding:12px 16px}aside h2{margin-top:8px}#sidebar{display:flex;flex-wrap:wrap;gap:5px 16px}.nav-group{margin:2px 0}.nav-group .scope-nav{display:flex}.brand{margin:0 0 5px}}
.worktree-table{overflow:auto}.worktree-table:focus-visible{outline:3px solid #168b96;outline-offset:3px}.worktree-table table{width:100%;border-collapse:collapse}.worktree-table th,.worktree-table td{text-align:left;vertical-align:top;padding:.5em;border-bottom:1px solid var(--line);overflow-wrap:anywhere}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
@media(max-width:470px){.metrics{grid-template-columns:1fr;gap:0}.board{grid-auto-columns:minmax(170px,71vw)}}`;
