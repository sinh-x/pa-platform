import { LOCAL_NOTICE, SHELL_SCRIPT, THEME_CSS, sideRail } from "./dashboard-theme.js";
import { DAILY_SCRIPT } from "./project-dashboard-facts.js";
import { TICKET_DETAIL_CSS, TICKET_DETAIL_SCRIPT } from "./project-dashboard-ticket-detail.js";
import { BRANCH_DETAILS_CSS, BRANCH_DETAILS_SCRIPT } from "./project-dashboard-branch-view.js";

const page = (activityLink: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>PA Platform — Project dashboard</title><link rel="stylesheet" href="/projects.css"><script src="/projects.js" defer></script></head><body>
${sideRail({
  nav: `<a id="all" href="#/" data-icon="grid">Overview · All projects</a><a id="daily-link" href="#daily" data-icon="calendar">Daily Facts</a>${activityLink}`,
  projects: `<h2 class="caps">Projects with open sessions</h2><div id="sidebar"></div>`,
})}
<main tabindex="-1" id="content"><div class="bar crumb"><div class="crumbs" id="crumbs"></div></div>
<div class="bar title" id="title-bar"><h1 id="page-title"></h1><button id="refresh" type="button" data-icon="refresh"><span id="refresh-text">Refresh observations</span></button></div>
<div class="notice" id="observed" data-icon="clock"><p id="status" role="status" aria-live="polite">Loading observations…</p><p>Worktrees may update Treehouse pool metadata.</p><p class="narrow-only">Local only. ${LOCAL_NOTICE}</p></div>
<noscript>This view requires JavaScript. Use the PPA session inventory command for a text view.</noscript><div id="view"></div><section class="panel" id="daily" tabindex="-1"></section></main></div><dialog id="ticket-modal" aria-labelledby="ticket-title"></dialog></body></html>`;

export const PROJECT_HTML = page("");

/** Used only when the host can serve the Daily activity page. */
export const PROJECT_HTML_WITH_ACTIVITY = page('<a href="/activity" data-icon="pulse">Daily activity</a>');

export const PROJECT_SCRIPT = String.raw`(() => {
'use strict';
const labels={overview:'Overview',sessions:'Sessions',tickets:'Tickets',worktrees:'Worktrees'};
const stages={'idea':'Idea','requirement-review':'Requirement review','pending-approval':'Pending approval','pending-implementation':'Pending implementation','implementing':'Implementing','review-uat':'Review / UAT','done':'Done','rejected':'Rejected','cancelled':'Cancelled'};
const sources={projects:null,sessions:null,tickets:null},lastComplete={projects:null,sessions:null,tickets:null},members=new Map();
let byProject=new Map(), ticketSessions=new Map();
const el=id=>document.getElementById(id),view=el('view'),sidebar=el('sidebar'),main=el('content'),global=el('all'),refresh=el('refresh');
let refreshing=false, everRefreshed=false, pendingPage=false, sessionOffset=0, explicitProjects=null, showAllProjects=true, closedOpen=false;
const pages={active:null,closed:null}, pageErrors={active:'',closed:''};
// Groups that someone opened or closed by hand. Other groups show only the selected project's links.
const openGroups=new Map();
let factsShown=false, fromRail=false, revealed='';
let worktreeAttempt=null, worktreeAgeTimer, worktreeOrigin=null;
const modal=el('ticket-modal');
let stopBranchDetails=()=>{};
let retained=null, restored=null, boardStatus='', navKey='', generation=0, detailSessions=null, readQueue=Promise.resolve();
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
${SHELL_SCRIPT}const link=(title,href)=>{const n=node('a',title);n.href=href;return n;};
const route=(project,which)=>'#/'+project+'/'+which;
const section=(title,cls='panel')=>{const n=node('section',undefined,cls);n.append(node('h2',title));return n;};
const disclosure=(title,...children)=>{const n=node('details');n.append(node('summary',title),...children);return n;};
const badge=text=>node('span',text,'badge');
const pictured=(n,name)=>{n.querySelector('h2').prepend(icon(name));return n;};
function button(title,action){const n=node('button',title);n.type='button';n.onclick=action;return n;}
function setSource(key,next){
 if(!next||!['complete','partial','unavailable'].includes(next.state))next={state:'unavailable'};
 sources[key]=next;
 if(next.state==='complete')lastComplete[key]=next;
}
const displayed=key=>sources[key]?.state==='unavailable' ? lastComplete[key] : sources[key];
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
function instant(at){
 if(typeof at!=='string'||!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(at))return NaN;
 const day=new Date(at.slice(0,10)+'T00:00:00Z');
 return Number.isFinite(+day)&&day.toISOString().slice(0,10)===at.slice(0,10)?Date.parse(at):NaN;
}
const localClock=new Intl.DateTimeFormat(undefined,{year:'numeric',month:'numeric',day:'numeric',hour:'numeric',minute:'2-digit',second:'2-digit',timeZoneName:'shortOffset'});
function stamp(at){const ms=instant(at);return Number.isFinite(ms)?localClock.format(ms):'Time unknown';}
function sourceStatus(key,title){
 const last=displayed(key),current=sources[key],capture=last?.capture?.endedAt;
 if(!current)return title+': not yet read';
 if(current.state==='unavailable')return title+': unavailable'+(capture?' · historical observation from '+stamp(capture):'');
 const age=capture?Math.max(0,Math.floor((Date.now()-instant(capture))/60000)):null;
 return title+': '+current.state+' · '+stamp(capture)+(age!==null&&age>=1?' · stale ('+age+'m old)':'');
}
const historical=key=>sources[key]?.state==='unavailable'&&lastComplete[key];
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
const mark=(n,value)=>{if(value)n.setAttribute('aria-current',value);else n.removeAttribute('aria-current');};
/** One project: a link to its overview, its open sessions, and its views on request. */
function projectGroup(entry,selected,active){
 const card=node('section',undefined,'nav-group'),row=node('div',undefined,'nav-row'),heading=node('h3'),home=link(entry.label,route(entry.key,'overview'));
 const rows=scoped(entry.key).length,count=sessionCount(entry.key),views=tabs(entry,active),toggle=node('button');
 home.prepend(icon('folder'));if(selected)home.setAttribute('aria-current','true');
 const total=node('span',count!==null?String(count):rows+'+','nav-count');total.setAttribute('aria-hidden','true');
 home.setAttribute('aria-label',entry.label+', '+metric(count,'sessions',rows)+' verified-open');
 views.id='views-'+entry.key;toggle.type='button';toggle.append(icon('right'));
 toggle.setAttribute('aria-label',entry.label+' views');toggle.setAttribute('aria-controls',views.id);
 const draw=open=>{toggle.setAttribute('aria-expanded',String(open));views.hidden=!open;};
 draw(openGroups.get(entry.key)??selected);
 toggle.onclick=()=>{openGroups.set(entry.key,views.hidden);draw(views.hidden);};
 heading.append(home);row.append(heading,total,toggle);card.append(row);
 if(!rows)card.append(node('p','Previously observed','sidebar-history'));
 card.append(views);
 for(const [i,control] of [...card.querySelectorAll('a,button')].entries())control.dataset.rail=entry.key+' '+i;
 return card;
}
function renderSidebar(project,active){
 const facts=!project&&(factsShown||location.hash==='#daily'), rail=sidebar.closest('aside'), top=rail.scrollTop;
 const held=sidebar.contains(document.activeElement)?document.activeElement.dataset.rail:null;
 mark(global,!project&&!facts&&!selection().child&&'page');mark(el('daily-link'),facts&&'location');
 const entries=[...members.values()].sort((a,b)=>a.key.localeCompare(b.key)), chosen=entry=>project?.key===entry.key;
 sidebar.replaceChildren(...entries.map(entry=>projectGroup(entry,chosen(entry),chosen(entry)?active:null)));
 if(!members.size)sidebar.append(node('p',!sources.sessions?'Reading sessions…':sessionView()?.countsComplete?'No verified-open projects observed.':'Session membership unavailable.','sidebar-history'));
 rail.scrollTop=top;
 if(held)[...sidebar.querySelectorAll('[data-rail]')].find(n=>n.dataset.rail===held)?.focus({preventScroll:true});
 // In a long list, bring a newly selected project into view once.
 const place=entries.some(chosen)?project.key:'';
 if(place&&place!==revealed){
  const box=sidebar.children[entries.findIndex(chosen)].getBoundingClientRect(), limit=rail.getBoundingClientRect();
  if(box.bottom>limit.bottom)rail.scrollTop+=Math.min(box.bottom-limit.bottom,box.top-limit.top);
 }
 revealed=place;
}
function trail(...steps){
 const parts=[link('Projects','#/')];
 for(const step of steps.filter(Boolean))parts.push(icon('right'),typeof step==='string'?node('span',step):link(...step));
 el('crumbs').replaceChildren(...parts);
}
/** A ticket or branch opened on its own draws its own heading inside the view. */
function standalone(on){main.classList.toggle('standalone-ticket',on);el('title-bar').hidden=el('observed').hidden=on;if(on)el('page-title').textContent='';}
function catalogue(){
 const last=lastComplete.projects?.data||[], current=displayed('projects');
 if(current?.state!=='partial')return current?.data||[];
 return [...new Map([...last,...current.data].map(p=>[p.key,p])).values()].sort((a,b)=>a.key.localeCompare(b.key));
}
function updateMembership(){
 const observation=sources.sessions;
 members.clear();if(!observation?.data)return;
 const rows=new Set(observation.data.rows.map(row=>row.project));
 for(const project of catalogue())if(rows.has(project.key))members.set(project.key,project);
}
function summary(project){
 const registered=catalogue(), all=project?[project]:showAllProjects?registered:registered.filter(p=>members.has(p.key));
 const ticketData=displayed('tickets')?.data, sum=values=>values.reduce((total,n)=>total+n,0);
 const total=(source,values)=>values.some(n=>n===null)||(!project&&(sources.projects?.state!=='complete'||!displayed(source)?.data||!all.length&&(!sessionView()?.countsComplete||displayed(source)?.state!=='complete'&&source==='tickets')))?null:sum(values);
 if(!project){
  const options=node('div',undefined,'row project-filter'), label=node('label'), toggle=node('input');
  toggle.type='checkbox';toggle.id='show-all-projects';toggle.checked=showAllProjects;
  toggle.onchange=()=>{explicitProjects=showAllProjects=toggle.checked;render(false);el('show-all-projects').focus();};
  label.append(toggle,node('span','Show all registered projects'));
  options.append(label,node('span',showAllProjects?'Registered projects':'Projects with verified-open sessions','muted'));view.append(options);
 }
 const metrics=node('section',undefined,'panel stats metrics');metrics.setAttribute('aria-label','Totals');
 for(const [title,picture,source,value,observed] of [['Verified-open sessions','layers','sessions',total('sessions',all.map(p=>sessionCount(p.key))),sum(all.map(p=>scoped(p.key).length))],
  ['Outstanding tickets','ticket','tickets',total('tickets',all.map(p=>ticketCount(p.key))),sum(all.map(p=>observedTickets(p.key)))],
  ['Tickets with verified blockers','alert','tickets',total('tickets',all.map(p=>ticketData?.attention?.[p.key]?.count??null)),sum(all.map(p=>ticketData?.attention?.[p.key]?.observed.length??0))]]){
  const text=(title==='Tickets with verified blockers'&&value===null&&observed?'At least ':'')+metric(value,source,observed);
  const box=node('div',undefined,'stat'), name=node('h2',title,'label');name.prepend(icon(picture));
  box.append(name,node('strong',text,'metric num'+(/^\d+$/.test(text)?'':' word')));metrics.append(box);
 }
 view.append(metrics);
 if(sources.sessions?.data?.countsComplete&&sources.sessions.data.topologyComplete===false)view.append(node('p','Session counts verified. Location coverage incomplete.'));
 if(!sources.sessions?.data?.countsComplete)view.append(node('p','Session verification incomplete. Unknown counts need more evidence. Retry with Refresh observations.'));
 if(!project){
  const grid=node('div',undefined,'project-grid');for(const p of all){
   const panel=pictured(section(p.label),'folder');panel.append(node('p',metric(sessionCount(p.key),'sessions',scoped(p.key).length)+' verified-open · '+metric(ticketCount(p.key),'tickets',observedTickets(p.key))+' outstanding','muted'));
   if(!historical('sessions')&&scoped(p.key).length)panel.querySelector('h2').append(badge('Verified open'));
   const links=node('p',undefined,'card-links');links.append(link('Open '+p.label+' overview',route(p.key,'overview')),link('Browse tickets',route(p.key,'tickets')));
   panel.append(node('p',sourceStatus('tickets',p.label+' tickets'),'small'),links);grid.append(panel);
  }
  if(!all.length)grid.append(node('p',showAllProjects?(sources.projects?.state==='complete'?'No registered projects.':'Project catalogue unavailable.'):(sessionView()?.countsComplete?'No projects with verified-open sessions.':'No active projects could be verified in this observation.')+' Use Show all registered projects to browse tickets.'));
  view.append(grid);
 }
 const row=node('div',undefined,'overview-columns'), attention=pictured(section('Needs attention'),'alert'), facts=pictured(section(project?'Session snapshot':'Session coverage'),'layers');
 const blocked=all.flatMap(p=>(ticketData?.attention?.[p.key]?.observed||[]).map(ticket=>({project:p,ticket})));
 if(!blocked.length)attention.append(node('p',ticketData&&all.length&&all.every(p=>ticketData.attention?.[p.key]?.count===0)?'No verified blockers in the observed tickets.':'Blocker coverage unavailable or incomplete.','muted'));
 for(const {project:p,ticket} of blocked.slice(0,8)){
  const entry=node('div',undefined,'entry'), matched=howMany(p.key,ticket.id);
  entry.append(link(ticket.id+' · '+(ticket.title||'Title unavailable'),route(p.key,'tickets')+'/'+ticket.id),node('p',p.label+' · Blocked by '+ticket.blocker+(historical('tickets')?' (historical)':'')+' · '+(matched?matched+' verified-open':sessionView()?.countsComplete?'No verified-open session observed':'Session evidence incomplete')+(historical('sessions')?' (historical)':''),'muted'));attention.append(entry);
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
 n.append(heading,states,node('p',(row.ticket||'No verified ticket')+' · '+row.deploymentId,'muted'));
 const facts=disclosure('Identifiers & evidence',node('p','Registry: '+(row.registryStatus||'unknown')),node('p','Activity observed: '+stamp(row.activity?.observedAt)));
 const objective=historical('sessions')?null:row.objective;
 if(objective?.state==='available'){
  const more=objective.text.length>objective.preview.length||objective.truncated;
  n.append(node('p','Objective: '+objective.preview+(more?'…':''),'session-objective'));
  facts.append(node('p','Recorded objective: '+objective.text+(objective.truncated?' [display text truncated]':''),'session-objective'));
 }else if(objective)n.append(node('p',objective.reason==='not-recorded'?'No objective recorded.':'Recorded objective unavailable.','muted'));
 n.append(facts);return n;
}
function sessions(project){
 const rows=scoped(project.key), size=100;
 const metadata=sessionView()?.objectives;
 if(historical('sessions'))view.append(node('p','Objective previews are not shown for historical sessions.','muted'));
 else if(metadata?.state==='observed')view.append(node('p','Recorded objectives observed '+stamp(metadata.observedAt)+' · Not evidence of activity','muted'));
 else if(metadata?.state==='unavailable')view.append(node('p','Recorded objectives are unavailable; session observations are still shown.','muted'));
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
${TICKET_DETAIL_SCRIPT}
${BRANCH_DETAILS_SCRIPT}
function ticketCard(row,asOf){
 const n=node('article',undefined,'card ticket-card'), a=link('',route(row.project,'tickets')+'/'+row.id);
 a.dataset.ticket=row.id;
 a.append(node('span',row.id,'ticket-id'),node('span',row.title||'Title unavailable','ticket-card-title'));
 a.onclick=event=>{
  if(event.defaultPrevented||event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
  event.preventDefault();openCard(row,a);
 };
 const meta=node('div',undefined,'row ticket-meta');
 meta.append(badge(row.priority||'Priority unknown'),node('span',row.assignee||'Unassigned or unknown'),node('span','Age: '+ageLabel(row.createdAt,asOf)));
 n.append(a,meta);
 const matched=howMany(row.project,row.id), previous=historical('sessions');
 const sessionNote=matched?matched+' verified-open'+(sessionView()?.countsComplete?'':' (partial)'):sessionView()?.countsComplete?'No verified-open session observed':'Session evidence incomplete';
 n.append(node('p',sessionNote+(previous?' (historical)':''),'muted ticket-signal'));
 const first=row.blockers.find(b=>b.disposition==='outstanding')||row.blockers.find(b=>b.disposition==='unverified');
 if(first)n.append(node('p',blockerLabel(first)+(row.blockers.length>1?' · +'+(row.blockers.length-1):''),'blocker ticket-signal'));
 if(!row.blockersComplete)n.append(node('p','Dependency evidence incomplete.','muted ticket-signal'));
 return n;
}
function board(response,columns,title,asOf){
 const n=node('div',undefined,'board');n.setAttribute('role','region');n.setAttribute('aria-label',title);n.tabIndex=0;
 for(const key of columns){const lane=node('section',undefined,'lane');lane.dataset.stage=key;
  const exact=response.totals?.stages?.[key]??null, observed=response.observedStages?.[key]??0;
  const inStage=response.rows.filter(row=>row.status===key), heading=node('h3',stages[key]);
  heading.append(badge(exact!==null?String(exact):observed?observed+' observed · partial':'Unknown'));
  lane.append(heading);
  const empty=exact===0?'No tickets in this stage.':exact===null&&!observed?'No tickets observed in this stage.':'No cards on this page.';
  lane.append(...(inStage.length?inStage.map(row=>ticketCard(row,asOf)):[node('p',empty,'muted')]));n.append(lane);}
 return n;
}
const lockedBoard=()=>Boolean(boardStatus&&boardStatus!=='lost');
const pageMessage={'':'Active and closed pages are independent.',checking:'Restored board · checking the observation revision.',historical:'Restored historical board · refresh observations to use current pages.',unverified:'Revision unverified · refresh observations to use current pages.',lost:'The previous board position is no longer available. Showing current pages.'};
function updateBoardStatus(){
 const notice=el('board-recovery');if(notice)notice.textContent=pageMessage[boardStatus];
 for(const control of view.querySelectorAll('[data-page-enabled]'))control.disabled=lockedBoard()||control.dataset.pageEnabled==='false';
}
function ticketGroup(host,project,snapshot,group,asOf){
 const page=pages[group], error=pageErrors[group], label=group==='active'?'Active':'Closed';
 const wrapper=node('section',undefined,'ticket-group');host.append(wrapper);
 wrapper.append(node('h2',label+' tickets'));
 if(page?.project!==project||page.revision!==snapshot.revision){
  wrapper.append(node('p',error||(lockedBoard()?'This page was not retained. Refresh observations to see current cards.':'Loading '+group+' tickets…')));
  if(!error&&!refreshing&&!lockedBoard())void readPage(project,snapshot.revision,group,0);return;
 }
 if(error)wrapper.append(node('p',error));
 const {rows,next,pageSize,totals,observedStages}=page.response;
 const count=snapshot[group].reduce((sum,stage)=>sum+(totals?.stages[stage]??observedStages[stage]??0),0);
 const controls=node('div',undefined,'row ticket-paging');controls.setAttribute('role','group');controls.setAttribute('aria-label',label+' ticket pages');
 const position=rows.length?'Page '+(page.offset/pageSize+1)+' · cards '+(page.offset+1)+'–'+(page.offset+rows.length):totals?'No cards':'No cards observed';
 controls.append(node('strong',position+(totals?' of '+count:' · '+count+' observed, total unknown')));
 for(const [direction,enabled,offset] of [['Previous',page.offset>0,Math.max(0,page.offset-pageSize)],['Next',Boolean(next),next?.offset]]){
  const step=button(direction+' '+group+' tickets',()=>{void readPage(project,page.revision,group,offset);});
  step.dataset.pageEnabled=String(enabled);step.disabled=!enabled||lockedBoard();controls.append(step);
 }
 wrapper.append(controls,board(page.response,snapshot[group],label+' PA ticket stages',asOf));
}
function tickets(project){
 const observation=restored?.observation||displayed('tickets'), snapshot=observation?.data;
 const notice=node('p',pageMessage[boardStatus],'board-recovery muted');notice.id='board-recovery';notice.setAttribute('role','status');view.append(notice);
 if(!snapshot){view.append(node('p','Tickets unavailable. Refresh observations to retry.'));return;}
 const asOf=observation.capture?.startedAt;
 view.append(node('p','Stage badges count the full observation, not just this page. Age as of '+stamp(asOf)+' · '+(restored?.wasHistorical||historical('tickets')?'Historical observation · ':'')+observation.state,'muted board-reference'));
 ticketGroup(view,project.key,snapshot,'active',asOf);
 const closed=disclosure('Closed stages · Done, Rejected, Cancelled');closed.open=closedOpen;
 closed.ontoggle=()=>{
  if(!closed.isConnected||closedOpen===closed.open)return;
  closedOpen=closed.open;
  if(closedOpen){const content=node('div');closed.append(content);ticketGroup(content,project.key,snapshot,'closed',asOf);}
  else closed.querySelector('div')?.remove();
 };
 if(closedOpen){const content=node('div');closed.append(content);ticketGroup(content,project.key,snapshot,'closed',asOf);}
 view.append(closed);
}
const worktreeStatuses={'available':'Available','leased':'Leased','in-use':'In use','dirty':'Dirty','damaged':'Damaged','unverified':'Unverified','unknown':'Unknown'};
const slotLooks={'available':'success','leased':'running','in-use':'running','dirty':'partial','damaged':'failed'};
const worktreeFailures={busy:'Another Worktrees observation is still running.',
 'project-unavailable':'The selected repository could not be verified.',
 'provider-unavailable':'The required Treehouse dashboard provider could not be used.',
 'provider-timeout':'The Treehouse observation did not finish in time.',
 'pool-unavailable':'The pool could not be verified for this repository.',
 'pool-changed':'The pool or repository selection changed during the observation.'};
function worktrees(){
 const setup=section('Treehouse setup','panel setup'), pool=section('Managed worktrees');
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
  const end=result.capture?.endedAt, age=Date.now()-instant(end);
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
 const wrap=node('div',undefined,'worktree-table'), table=node('table'), columns=['Pool slot','Branch','Treehouse status','Ticket'], head=node('thead'), headings=node('tr'), body=node('tbody');
 wrap.tabIndex=0;wrap.setAttribute('role','region');wrap.setAttribute('aria-label','Observed Treehouse slots');
 for(const name of columns){const cell=node('th',name);cell.scope='col';headings.append(cell);}
 table.setAttribute('role','table');headings.setAttribute('role','row');for(const part of [head,body])part.setAttribute('role','rowgroup');
 for(const cell of headings.children)cell.setAttribute('role','columnheader');
 head.append(headings);table.append(head,body);wrap.append(table);pool.append(wrap);
 for(const row of data.rows){
  const tr=node('tr'), slot=node('th',row.slot), ticket=node('td');slot.scope='row';
  const branch=node('td');
  const retain=(event,anchor,identity)=>{
   if(event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
   event.preventDefault();
   const id=crypto.randomUUID();
   worktreeOrigin={id,attempt,href:location.hash,project:attempt.project,slot:row.slot,observation:result,...identity,
    x:window.scrollX,y:window.scrollY,tableScroll:wrap.scrollLeft};
   window.history.pushState({ticketOrigin:id},'',anchor.href);
   window.history.scrollRestoration='manual';navigate();
  };
  if(!row.detached&&branchName(row.branch)){
   const anchor=link(row.branch,branchRoute(attempt.project,row.branch));
   anchor.dataset.worktreeBranch=row.branch;anchor.dataset.worktreeSlot=row.slot;
   anchor.onclick=event=>retain(event,anchor,{branch:row.branch});branch.append(anchor);
  }else branch.textContent=row.detached?'Detached':'Unknown';
  const look=slotLooks[row.status]||'unknown', state=node('span',worktreeStatuses[row.status]||'Unknown','pill is-'+look), status=node('td');
  state.prepend(icon(look));status.append(state);tr.append(slot,branch,status,ticket);
  // Narrow screens stack each row. Explicit roles keep it a table for screen readers.
  tr.setAttribute('role','row');for(const [i,cell] of [...tr.children].entries()){cell.dataset.label=columns[i];cell.setAttribute('role',i?'cell':'rowheader');}
  if(row.ticket.state==='no-active-lease'){
   const dash=node('span','—');dash.setAttribute('aria-hidden','true');ticket.append(dash,node('span','No active lease','sr-only'));
  }else if(row.ticket.state==='verified'){
   const anchor=link(row.ticket.id,route(attempt.project,'tickets')+'/'+row.ticket.id);
   anchor.dataset.worktreeTicket=row.ticket.id;anchor.dataset.worktreeSlot=row.slot;
   anchor.onclick=event=>retain(event,anchor,{ticket:row.ticket.id});
   ticket.append(anchor);
  }else ticket.textContent='Unknown';
  body.append(tr);
 }
 pool.append(node('p','A linked ticket ID matched the observed lease. Open it to read ticket details. — means no active lease; Unknown means the association could not be verified.','muted'));
}
function syncWorktrees(force=false){
 const {project,which}=selection();
 if(!everRefreshed||which!=='worktrees'||!project){worktreeAttempt=null;return;}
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
 const parts=location.hash.split('/');
 const routeProject=parts[0]==='#'&&/^[a-z][a-z0-9._-]{0,127}$/.test(parts[1]||'')?parts[1]:null;
 const ticketChild=parts[0]==='#'&&parts[2]==='tickets'&&parts.length>=4;
 const branchChild=parts[0]==='#'&&parts[2]==='worktrees'&&parts[3]==='branch';
 const child=ticketChild||branchChild;
 const key=child||parts.length===3?routeProject:null;
 const project=key?catalogue().find(p=>p.key===key):null;
 const which=(key||child)&&Object.hasOwn(labels,parts[2])?parts[2]:'overview';
 const ticket=ticketChild&&parts.length===4&&/^[A-Z][A-Z0-9]*-\d{1,63}$/.test(parts[3])&&parts[3].length<=64?parts[3]:null;
 let branch=null;
 if(branchChild&&parts.length===5)try{const value=decodeURIComponent(parts[4]);if(branchName(value)&&encodeURIComponent(value)===parts[4])branch=value;}catch{/* invalid selector */}
 return {project,key,which,ticket,child,branchChild,branch};
}
function render(focus){
 const {project,key,which,child}=selection();if(child)return;
 showAllProjects=explicitProjects??(!sources.sessions?.data?.countsComplete||!members.size);
 syncWorktrees();clearTimeout(worktreeAgeTimer);
 el('refresh-text').textContent=which==='worktrees'?'Refresh Worktrees':'Refresh observations';
 refresh.disabled=which==='worktrees'&&project?!worktreeAttempt?.result:refreshing||pendingPage;
 standalone(false);
 renderSidebar(project,which);delete view.dataset.boardEntry;view.replaceChildren();
 el('page-title').textContent=project?(which==='overview'?project.label:project.label+' / '+labels[which]):key&&which==='tickets'?'Project Tickets':showAllProjects?'All projects overview':'Active projects overview';
 trail(...(project?[which==='overview'?project.label:[project.label,route(project.key,'overview')],which==='overview'?'':labels[which]]:[key&&which==='tickets'?'Tickets':'Overview']));
 if(project)view.append(tabs(project,which));
 if(everRefreshed||sources.projects){
  const detail=sourceDetail();if(detail)view.append(detail);
  if(which==='sessions'&&project)sessions(project);
  else if(which==='tickets'){
   if(project)tickets(project);else view.append(node('p','Project unavailable. Select a registered project or refresh observations.'));
  }else if(which==='worktrees'){
   if(project)worktrees();else view.append(node('p','Project unavailable. Select a registered project or refresh observations.'));
  }else summary(project);
 }
 if(focus)main.focus();
 // Results arrive above Daily Facts. Keep a page that was opened at Daily Facts there.
 if(!everRefreshed&&location.hash==='#daily')toFacts();
}
function toFacts(){daily.focus({preventScroll:true});daily.scrollIntoView();}
function json(path,wanted=()=>true){
 // The listener has one data slot. Serialize reads within this document, but
 // don't start a queued detail read after its route has already been replaced.
 const read=readQueue.then(async()=>{
  if(!wanted())throw new Error('Dashboard selection changed');
  const response=await fetch(path,{credentials:'omit',cache:'no-store',headers:{'X-PPA-Sessions':'1'},signal:AbortSignal.timeout(16000)});
  if(!response.ok)throw Object.assign(new Error('Dashboard read unavailable'),{status:response.status});return response.json();
 });
 readQueue=read.catch(()=>{});return read;
}
/** A ticket or branch opened by its own address reads only that subject. Fill the rail afterwards. */
async function loadRail(){
 for(const [kind,path] of [['projects','/v2/projects'],['sessions','/v2/project-sessions']]){
  const wanted=()=>!sources[kind]&&!refreshing&&selection().child;
  if(!wanted())continue;
  try{const next=await json(path,wanted);if(wanted())setSource(kind,next);}catch{if(wanted())setSource(kind,{state:'unavailable'});}
 }
 const {project,which,child}=selection();
 if(!child)return;
 reindexSessions();updateMembership();renderSidebar(project,which);
}
function showDetail(selection,origin){
 const {key,ticket}=selection, gen=generation;
 const host=origin?modal:view;
 if(!origin){delete view.dataset.boardEntry;standalone(true);trail(key&&[key,route(key,'overview')],key&&[labels.tickets,route(key,'tickets')],ticket||'Ticket details');renderSidebar(selection.project,'tickets');}
 const header=node('header',undefined,'ticket-detail-header'), heading=node('div');
 const title=node(origin?'h2':'h1',ticket?'Ticket '+ticket:'Ticket details');title.id='ticket-title';
 heading.append(node('p',key||'Project Tickets','ticket-kicker'),title);header.append(heading);
 const body=node('div',undefined,'ticket-detail-body'), status=node('p','Loading ticket…');status.setAttribute('role','status');
 body.append(status);host.replaceChildren(header,body);
 if(origin){
  const close=button('Close',dismissTicket);header.append(close);
  if(!modal.open)modal.showModal();modal.scrollTop=0;close.focus();
 }else{
  header.append(link('Tickets',key?route(key,'tickets'):'#/'));main.focus();
 }
 const current=()=>gen===generation&&host.contains(body);
 let attempt=0;
 async function read(){
  const run=++attempt, wanted=()=>current()&&run===attempt;
  title.textContent=ticket?'Ticket '+ticket:'Ticket details';status.textContent='Loading ticket…';body.replaceChildren(status);
  if(!ticket||!key){status.textContent='Ticket not found. Use an exact project and ticket link.';return;}
  try{
   const result=await json('/v2/project-ticket?'+new URLSearchParams({project:key,ticket}),wanted);
   if(!wanted())return;
   const data=result.data;
   if(result.state!=='available'||data?.id!==ticket||data?.project!==key||!Object.hasOwn(stages,data.status))throw new Error('Wrong ticket scope');
   title.textContent=data.title.state==='available'?ticket+' · '+data.title.text+(data.title.truncated?'…':''):ticket+' · '+(data.title.state==='withheld'?'Title withheld':'Title unavailable');
   body.replaceChildren();const tabs=ticketTabs(body,data,current);stopBranchDetails=tabs.stop;
   showTicket(tabs.summary,data,origin?.observation.capture?.startedAt||result.observedAt,result.observedAt);
   if(!sources.sessions){
    detailSessions??=json('/v2/project-sessions').then(value=>{if(!sources.sessions){setSource('sessions',value);reindexSessions();updateMembership();}},()=>{
     if(!sources.sessions)setSource('sessions',{state:'unavailable'});
    }).finally(()=>{detailSessions=null;});
    await detailSessions;
    if(wanted())body.querySelector('[data-associated]').textContent=associated(key,ticket);
   }
  }catch(error){
   if(!wanted())return;
   title.textContent='Ticket '+ticket;
   status.textContent=error.status===404?'Ticket not found in this project.':'Ticket unavailable. The observation could not be verified.';
   const retry=button('Retry ticket',()=>{title.tabIndex=-1;title.focus();void read();});body.replaceChildren(status,retry);
  }
 }
 void read().then(()=>{if(!origin&&current())void loadRail();});
}
function showBranch(selected,origin){
 const {key,branch}=selected,gen=generation,host=origin?modal:view;
 if(!origin){delete view.dataset.boardEntry;standalone(true);trail(key&&[key,route(key,'overview')],key&&[labels.worktrees,route(key,'worktrees')],branch||'Branch Details');renderSidebar(selected.project,'worktrees');}
 const header=node('header',undefined,'ticket-detail-header'),heading=node('div');
 const title=node(origin?'h2':'h1','Branch Details');title.id='ticket-title';
 heading.append(node('p',key||'Worktrees','ticket-kicker'),title);header.append(heading);
 const close=origin?button('Close',dismissTicket):link('Worktrees',key?route(key,'worktrees'):'#/');header.append(close);
 const body=node('div',undefined,'ticket-detail-body branch-comparison');host.replaceChildren(header,body);
 if(origin){if(!modal.open)modal.showModal();modal.scrollTop=0;close.focus();}else main.focus();
 if(!origin)void loadRail();
 if(!key||!branch){body.append(node('p','Branch unavailable. Open a named branch from Worktrees.'));return;}
 stopBranchDetails=comparison(body,key,branch,null,()=>gen===generation&&host.contains(body));
}
function openCard(row,anchor){
 const observation=restored?.observation||displayed('tickets');if(!observation?.data)return;
 const id=crypto.randomUUID(), href=route(row.project,'tickets');
 const coordinates={id,activeOffset:pages.active?.offset??null,closedOffset:pages.closed?.offset??null,closedOpen};
 retained={id,href,project:row.project,ticket:row.id,closedOpen,pages:{...pages},errors:{...pageErrors},
  x:window.scrollX,y:window.scrollY,laneScroll:[...view.querySelectorAll('.board')].map(board=>board.scrollLeft),
  wasHistorical:boardStatus==='historical'||restored?.wasHistorical||Boolean(historical('tickets')),
  observation:{state:observation.state,capture:observation.capture,data:{revision:observation.data.revision,active:observation.data.active,closed:observation.data.closed}}};
 view.dataset.boardEntry=id;
 window.history.replaceState({ticketBoard:coordinates},'',href);
 window.history.scrollRestoration='manual';
 window.history.pushState({ticketOrigin:id},'',anchor.href);
 window.history.scrollRestoration='manual';navigate();
}
async function verifyRestored(origin,gen){
 try{
  const query=new URLSearchParams({project:origin.project,revision:origin.observation.data.revision,group:'active'});
  await json('/v2/project-tickets?'+query,()=>gen===generation&&restored===origin);
  if(gen!==generation||restored!==origin)return;
  boardStatus='';
 }catch(error){
  if(gen!==generation||restored!==origin)return;
  boardStatus=error.status===409?'historical':'unverified';
 }
 updateBoardStatus();
 if(!boardStatus&&(!pages.active||closedOpen&&!pages.closed))render(false);
}
function navigate(initial=false){
 const selected=selection(), state=window.history.state;
 const key=JSON.stringify([location.hash,state?.ticketBoard?.id,state?.ticketOrigin]);
 if(navKey===key)return;navKey=key;generation++;factsShown=false;openGroups.delete(selected.key);dismissing=false;stopBranchDetails();stopBranchDetails=()=>{};
 const worktreePopup=selected.child&&worktreeOrigin?.attempt===worktreeAttempt&&worktreeOrigin
  &&state?.ticketOrigin===worktreeOrigin.id&&selected.key===worktreeOrigin.project
  &&(selected.branchChild?selected.branch===worktreeOrigin.branch:selected.ticket===worktreeOrigin.ticket)?worktreeOrigin:null;
 const returnToWorktrees=!selected.child&&worktreeOrigin?.attempt===worktreeAttempt&&worktreeOrigin
  &&location.hash===worktreeOrigin.href?worktreeOrigin:null;
 if(!worktreePopup&&!returnToWorktrees){worktreeAttempt=null;worktreeOrigin=null;}
 clearTimeout(worktreeAgeTimer);
 if(selected.child){
  const origin=worktreePopup||(retained&&state?.ticketOrigin===retained.id&&selected.key===retained.project&&selected.ticket===retained.ticket?retained:null);
  if(!origin&&modal.open){modal.close();modal.replaceChildren();}
  if(selected.branchChild)showBranch(selected,worktreePopup);else showDetail(selected,origin);return;
 }
 if(modal.open)modal.close();modal.replaceChildren();
 sessionOffset=0;restored=null;boardStatus='';closedOpen=false;
 Object.assign(pages,{active:null,closed:null});Object.assign(pageErrors,{active:'',closed:''});
 if(state?.ticketBoard&&selected.which==='tickets'){
  if(retained?.id===state.ticketBoard.id&&retained.href===location.hash){
   restored=retained;closedOpen=restored.closedOpen;Object.assign(pages,restored.pages);Object.assign(pageErrors,restored.errors);
   boardStatus=restored.wasHistorical?'historical':'checking';
  }else boardStatus='lost';
 }
 if(restored&&view.dataset.boardEntry===restored.id)updateBoardStatus();
 else render(!initial&&!restored&&!returnToWorktrees);
 if(returnToWorktrees){
  const anchor=[...view.querySelectorAll('[data-worktree-ticket],[data-worktree-branch]')].find(link=>link.dataset.worktreeSlot===returnToWorktrees.slot
   &&(returnToWorktrees.branch?link.dataset.worktreeBranch===returnToWorktrees.branch:link.dataset.worktreeTicket===returnToWorktrees.ticket))||main;
  anchor.focus({preventScroll:true});
  const table=view.querySelector('.worktree-table');if(table)table.scrollLeft=returnToWorktrees.tableScroll;
  window.scrollTo(returnToWorktrees.x,returnToWorktrees.y);
 }
 if(location.hash==='#daily')toFacts();
 else if(fromRail)window.scrollTo(0,0);
 fromRail=false;
 if(restored){
  view.dataset.boardEntry=restored.id;
  const anchor=[...view.querySelectorAll('[data-ticket]')].find(link=>link.dataset.ticket===restored.ticket)||main;
  if(document.activeElement!==anchor)anchor.focus({preventScroll:true});
  view.querySelectorAll('.board').forEach((board,i)=>{board.scrollLeft=restored.laneScroll[i]||0;});
  window.scrollTo(restored.x,restored.y);
  if(boardStatus==='checking')void verifyRestored(restored,generation);
 }
 if(!everRefreshed)void readAll();
}
let dismissing=false;
function dismissTicket(){
 if(dismissing)return;
 dismissing=true;window.history.back();
}
modal.addEventListener('cancel',event=>{event.preventDefault();dismissTicket();});
modal.addEventListener('keydown',event=>{
 if(event.key!=='Tab')return;
 const focusable=[...modal.querySelectorAll('button:not(:disabled),summary,a[href],select:not(:disabled),[tabindex="0"]')].filter(el=>el.tabIndex>=0&&el.getClientRects().length);
 const first=focusable[0],last=focusable.at(-1);
 if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus();}
 else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus();}
});
async function readPage(project,revision,group,offset){
 if(pendingPage||refreshing||lockedBoard())return;
 pendingPage=true;refresh.disabled=true;
 const gen=generation, current=()=>gen===generation;
 const keepFocus=view.contains(document.activeElement);
 try{
  const query=new URLSearchParams({project,revision,group});if(offset)query.set('offset',String(offset));
  const response=await json('/v2/project-tickets?'+query,current);
  if(!current())return;
  const allowed=(restored?.observation||displayed('tickets'))?.data?.[group]||[];
  if(response.revision!==revision||!Array.isArray(response.rows)||response.rows.some(row=>row.project!==project||!allowed.includes(row.status)))throw new Error('Wrong revision or scope');
  pages[group]={project,revision,offset,response};pageErrors[group]='';
 }catch(error){if(current()){
  pageErrors[group]='Ticket cards unavailable. Refresh observations to retry.';
  if(restored&&error.status===409)boardStatus='historical';
 }}finally{
  pendingPage=false;refresh.disabled=refreshing;
  if(!selection().child&&(!restored||current()))render(false);
  if(keepFocus&&current()&&group==='closed')view.querySelector('details:last-child > summary')?.focus();
  else if(keepFocus&&current())main.focus();
 }
}
async function readAll(){
 if(refreshing||pendingPage)return;
 const gen=generation;
 refreshing=true;refresh.disabled=true;el('status').textContent='Refreshing observations. Displayed results are previous observations.';
 for(const [kind,path] of [['projects','/v2/projects'],['tickets','/v2/project-tickets'],['sessions','/v2/project-sessions']]){
  try{setSource(kind,await json(path));}catch{setSource(kind,{state:'unavailable'});}
  if(kind!=='sessions'&&!selection().child&&!selection().key){
   el('status').textContent=[sourceStatus('projects','Projects'),sourceStatus('tickets','Tickets'),'Refreshing sessions…'].join(' | ');
   render(false);
  }
 }
 if(gen===generation&&restored){
  if(sources.tickets.state==='unavailable')boardStatus='unverified';
  else {restored=null;boardStatus='';}
 }
 reindexSessions();updateMembership();pageErrors.active='';pageErrors.closed='';sessionOffset=0;refreshing=false;everRefreshed=true;refresh.disabled=false;
 el('status').textContent=[sourceStatus('projects','Projects'),sourceStatus('sessions','Sessions'),sourceStatus('tickets','Tickets')].join(' | ');
 if(!selection().child)render(false);
}
window.addEventListener('hashchange',()=>navigate());window.addEventListener('popstate',()=>navigate());
el('skip').onclick=event=>{event.preventDefault();main.focus();};
document.querySelector('aside').addEventListener('click',event=>{
 const target=event.target.closest('a');
 if(!target||event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
 menu(false);
 const {project,which,child}=selection();
 if(target.id==='daily-link'){factsShown=true;if(!child)renderSidebar(project,which);return;}
 if(!target.hash)return;
 fromRail=target.hash!==location.hash;
 if(fromRail)return;
 // The same page again: there is no navigation, so only return to its top.
 factsShown=false;if(!child)renderSidebar(project,which);window.scrollTo(0,0);main.focus();
});
refresh.onclick=()=>{const {which,project}=selection();if(which==='worktrees'&&project){syncWorktrees(true);render(false);}else void readAll();};
${DAILY_SCRIPT}
daily.querySelector('h2').prepend(icon('calendar'));
navigate(true);
})();`;

export const PROJECT_CSS = `${THEME_CSS}
#sidebar{display:grid;gap:1px}.nav-row{display:flex;align-items:center;border-radius:6px}.nav-row:hover,.nav-row:has([aria-current]){background:#285968}.nav-row:has([aria-current]){box-shadow:inset 3px 0 #78dbd0}.nav-row h3{flex:1;min-width:0;font-size:13px;font-weight:500}.nav-row a{display:flex;align-items:center;gap:10px;min-height:36px;padding:8px 4px 8px 9px;border-radius:6px;line-height:1.4;text-decoration:none}.nav-row a svg{width:15px}
#sidebar :focus-visible{outline-offset:-3px}.nav-count{flex:none;padding:0 5px;color:#c5d9e6;font-size:12px;font-variant-numeric:tabular-nums}.nav-row button{flex:none;width:28px;min-height:32px;padding:0;border:0;background:none}.nav-row button:hover:enabled{background:#ffffff1c}.nav-row button svg{width:14px;height:14px}.nav-row [aria-expanded=true] svg{transform:rotate(90deg)}
.nav-group .scope-nav{display:grid;gap:1px;margin:3px 0 7px 16px;padding-left:9px;border-left:1px solid #42647a}.nav-group .scope-nav a{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:0 7px;min-height:30px;padding:5px 8px;border-radius:5px;font-size:12px;text-decoration:none}.nav-group .scope-nav a:hover{background:#285968}.nav-group .scope-nav [aria-current]{font-weight:650;color:#8ae2d5}.nav-group .badge{margin:0;padding:0;background:none;color:#c5d9e6;font-weight:500}.sidebar-history{padding:2px 9px 5px;font-size:12px;color:#abc2d4}.nav-group .sidebar-history{padding-left:34px}
.row{display:flex;gap:9px;align-items:center;flex-wrap:wrap}.spread{justify-content:space-between}.badge{display:inline-block;padding:2px 7px;border-radius:5px;background:var(--tint);color:var(--teal);font-size:12px;font-weight:600;line-height:1.4;letter-spacing:0}
.notice{position:relative;display:flex;flex-wrap:wrap;gap:0 14px;margin:0 0 14px;padding-left:22px;font-size:12px;line-height:1.6;color:var(--mut)}.notice>svg{position:absolute;left:0;top:2px;width:15px}.notice>p{min-width:0}
#view>.scope-nav{display:flex;flex-wrap:wrap;gap:0 4px;margin:0 0 15px;border-bottom:1px solid var(--line)}#view>.scope-nav a{display:flex;align-items:center;gap:7px;min-height:38px;margin-bottom:-1px;padding:7px 11px;border-bottom:2px solid transparent;color:var(--mut);font-size:13px;font-weight:550;text-decoration:none}#view>.scope-nav a:hover{color:var(--teal)}#view>.scope-nav [aria-current]{border-color:var(--teal);color:var(--teal);font-weight:650}#view>.scope-nav .badge{background:var(--panel);color:var(--mut)}#view>.scope-nav [aria-current] .badge{background:var(--tint);color:var(--teal)}
#view>p{margin:0 0 9px;font-size:13px}#view>details{margin-bottom:13px}summary{color:var(--teal);font-size:13px;font-weight:550}details>p,details>ul{margin-top:6px}details>ul{padding-left:18px;list-style:disc}
.panel{padding:0 16px 14px;overflow:visible}.panel>h2{display:flex;align-items:center;flex-wrap:wrap;gap:9px;min-height:46px;margin:0 -16px 12px;padding:9px 16px;border-bottom:1px solid var(--line);font-size:16px}.panel>h2 svg{color:var(--teal)}.panel>*+*:not(h2),.card>*+*{margin-top:7px}.panel>h2+*{margin-top:0!important}
.project-filter{justify-content:space-between;margin-bottom:12px;font-size:13px}.project-filter label{display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-weight:550}.project-filter input{min-height:0;width:16px;height:16px;accent-color:var(--teal)}
.metrics{grid-template-columns:repeat(3,minmax(0,1fr));padding:15px 0}.metrics .stat{margin:0}.metrics h2{letter-spacing:0;line-height:1.4}.metrics .metric{margin-top:auto;overflow-wrap:anywhere}
.project-grid,.session-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,270px),1fr));gap:12px;margin-bottom:15px}.project-grid .panel,.session-grid .card{margin:0}.project-grid .panel{display:flex;flex-direction:column;font-size:13px}.project-grid h2{font-size:14px;letter-spacing:0}.project-grid h2 .badge{margin-left:auto}.project-grid .panel>.card-links{margin-top:auto;padding-top:9px}.card-links{display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px 14px}.card-links a,.overview-columns a{font-weight:600;text-decoration:none}.card-links a:hover,.overview-columns a:hover{text-decoration:underline}
.overview-columns{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:15px;align-items:start;font-size:13px}.overview-columns h2 svg{color:var(--on-gold)}.overview-columns .panel+.panel h2 svg{color:var(--teal)}.entry{border-top:1px solid var(--line);margin-inline:-16px;padding:9px 16px 0}.panel>h2+.entry{border-top:0;padding-top:0}
.card{min-width:0;padding:12px 13px;border:1px solid var(--line);border-radius:7px;background:var(--panel);font-size:13px}.session-grid .card{background:var(--soft)}.session-grid{margin:0}.tab+.tab{border-top:1px solid var(--line);padding-top:12px}.panel>.tab+.tab{margin-top:14px}.tab h3{margin-bottom:9px;font-size:13px;color:var(--mut)}
.blocker{color:var(--on-gold);background:color-mix(in srgb,var(--gold) 13%,var(--panel));padding:4px 7px;border-radius:5px}.session-objective{overflow-wrap:anywhere}
.panel:has(>.worktree-table),.setup{font-size:13px}.setup>p:not(.muted){display:inline-block;margin-right:22px}
.worktree-table{margin:12px -16px 0!important;overflow:auto}.worktree-table table{width:100%;border-collapse:collapse;font-size:13px}.worktree-table :is(th,td){text-align:left;vertical-align:top;padding:11px 16px;border-top:1px solid var(--line);overflow-wrap:anywhere}.worktree-table thead th{padding-block:8px;background:var(--soft);color:var(--mut);font-size:12px;font-weight:600}.worktree-table tbody tr:last-child>*{border-bottom:1px solid var(--line)}.worktree-table tbody tr:hover{background:var(--soft)}
.worktree-table tr>:not(:nth-child(2)){width:1%;white-space:nowrap}.worktree-table tbody :is(th,a){font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-variant-numeric:tabular-nums}.worktree-table a{font-weight:600;text-decoration:none}.worktree-table a:hover{text-decoration:underline}.worktree-table+p{font-size:12px}
.ticket-group{margin:0 0 15px}.ticket-paging{margin:8px 0 10px;font-size:13px}.ticket-paging button{min-height:30px;padding:4px 10px;font-size:12px}.board-recovery,.board-reference{font-size:12px}
.board{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:10px;align-items:start;border-radius:9px}.board[aria-label^=Closed]{grid-template-columns:repeat(3,minmax(0,1fr))}.lane{min-width:0;padding:10px;border:1px solid var(--line);border-radius:9px;background:var(--soft);font-size:13px}.lane h3{display:flex;align-items:start;justify-content:space-between;flex-wrap:wrap;gap:5px;margin-bottom:9px;font-size:13px}.lane h3 .badge{background:var(--bg);color:var(--mut)}
.ticket-card{padding:10px;box-shadow:0 1px 2px #17384b0d}.ticket-card+.ticket-card{margin-top:8px}.ticket-card a{display:block;text-decoration:none}.ticket-card a:hover .ticket-card-title{text-decoration:underline}.ticket-id{display:block;color:var(--teal);font:650 12px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace}.ticket-card-title{display:block;margin-top:4px;color:var(--ink);line-height:1.4;font-weight:550}.ticket-meta,.ticket-signal{font-size:12px;line-height:1.4}.ticket-meta{gap:4px 8px;color:var(--mut)}.ticket-meta .badge{padding:1px 6px;font-size:11px;background:var(--bg);color:var(--mut)}
#daily{margin:18px 0 0;overflow-wrap:anywhere;font-size:13px;scroll-margin-top:12px}#daily>:is(select,button){margin:0 8px 10px 0}#daily details{margin:0 -16px;padding:9px 16px;border-top:1px solid var(--line)}#daily>div>p{margin-bottom:9px;color:var(--mut)}#daily details h3{margin-top:9px;font-size:13px}#daily ul{padding-left:18px;list-style:disc}#daily summary{overflow-wrap:anywhere}
@media(max-width:1300px){.board{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media(max-width:970px){.overview-columns{grid-template-columns:minmax(0,1fr);gap:0}}
@media(max-width:800px){.nav-row a{min-height:40px}.nav-row button{width:40px;min-height:40px}.nav-group .scope-nav a{min-height:36px}}
@media(max-width:730px){.board,.board[aria-label^=Closed]{grid-template-columns:minmax(0,1fr)}}
@media(max-width:600px){.metrics{padding:12px 0}.panel:not(.stats){padding-inline:12px}.panel>h2{margin-inline:-12px;padding-inline:12px}.entry,#daily details{margin-inline:-12px;padding-inline:12px}
.worktree-table{margin-inline:-12px!important}.worktree-table :is(table,tbody){display:block}.worktree-table thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}.worktree-table tbody tr{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px 10px;padding:12px;border-top:1px solid var(--line)}.worktree-table tbody tr>*{width:auto!important;padding:0;border:0!important;white-space:normal!important}.worktree-table tbody tr:last-child{border-bottom:1px solid var(--line)}
.worktree-table tbody :is(th,td)::before{content:attr(data-label) " ";color:var(--mut);font:500 12px/1.4 system-ui,sans-serif}.worktree-table tbody td:nth-child(3)::before{content:none}.worktree-table tbody td:nth-child(2){grid-column:1/-1;grid-row:2}.worktree-table tbody td:nth-child(2)::before{display:block}.worktree-table tbody td:nth-child(4){grid-column:1/-1}}
${TICKET_DETAIL_CSS}\n${BRANCH_DETAILS_CSS}`;
