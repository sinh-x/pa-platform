import { LOCAL_NOTICE, SHELL_SCRIPT, THEME_CSS, sideRail } from "./dashboard-theme.js";

export function dailyFactsPage(today: string, activity: boolean) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Daily Facts · PA Platform</title><link rel="stylesheet" href="/daily-facts.css"><script src="/daily-facts.js" defer></script></head><body>
${sideRail({ nav: `<a href="/" data-icon="grid">Overview · All projects</a><a href="/daily-facts" aria-current="page" data-icon="calendar">Daily Facts</a>${activity ? '<a href="/activity" data-icon="pulse">Daily activity</a>' : ''}`, projects: "" })}
<main tabindex="-1" id="content">
<div class="bar crumb"><div class="crumbs"><a href="/">Projects</a><span data-icon="right"></span>Daily Facts</div><span>Vietnam time · UTC+07</span></div>
<div class="bar title"><h1>Daily Facts</h1><div class="cluster">
<button id="previous" aria-label="Previous day" data-icon="left"></button>
<input id="date" type="date" aria-label="ICT date" value="${today}" max="${today}">
<button id="next" aria-label="Next day" data-icon="right" disabled></button>
<button id="today">Today</button><button id="refresh" data-icon="refresh">Refresh</button></div></div>
<noscript>This page requires JavaScript.</noscript>
<div class="bar observation"><div><p role="status" id="status" tabindex="-1">Checking ${today}…</p><p class="small" id="observed"></p></div><button id="retry" hidden>Retry</button></div>
<p id="coverage" class="warning" hidden></p>
<div id="results" hidden>
<div class="views cluster" role="group" aria-label="Report view"><button aria-pressed="true">Daily Review</button><button aria-pressed="false">Needs Attention</button><button aria-pressed="false">Timeline</button></div>
<div id="filters" role="group" aria-label="Filter tickets"><button>Created</button><button>Worked on</button><button>Done</button></div>
<p class="hint small">Select a filter to show matching tickets. Select it again to clear. Deployment totals cover the whole day.</p>
<section class="panel overview" id="totals" aria-label="Deployment totals"></section>
<div id="display"></div>
</div>
<footer class="small">Creation alone does not count as work. An unknown end does not mean a deployment is running.
<p>Only PA saves summaries. Opening today refreshes it every time. Missing past days and early summaries may also be collected.</p>
<p class="narrow-only">${LOCAL_NOTICE}</p></footer>
<dialog id="detail" aria-labelledby="run-title"><h2 id="run-title"></h2><p id="run-time"></p><p id="run-links"></p><button id="close">Close</button></dialog>
</main></div></body></html>`;
}

export const DAILY_SCRIPT = String.raw`(() => {
'use strict';
const el=id=>document.getElementById(id);
${SHELL_SCRIPT}
const node=(tag,text,cls)=>{
 const n=document.createElement(tag);
 if(text!==undefined)n.textContent=text;
 if(cls)n.className=cls;
 return n;
};
const link=(text,href)=>{const a=node('a',text,'id');a.href=href;return a;};
const picker=el('date'),status=el('status'),retry=el('retry'),results=el('results');
const views=[...document.querySelectorAll('.views button')],filters=[...el('filters').children];
const labels=['Created','Worked on','Done'],outcomes=['successful','partial','failed','running','unknown'];
const color=r=>'is-'+(r==='successful'?'success':r);
const stamp=ms=>new Date(ms+7*3600000).toISOString();
const ict=t=>stamp(Date.parse(t)).slice(0,23).replace('T',' ').replace(/\.000$/,'')+' ICT';
let facts,filter=-1,view=0,from,to,rows=[],sequence=0,chosen='',started=false,attempt;
let requestedDate=history.state?.date??null;
let dialogOrigin;
const earlier=r=>r.startedAt!==null&&Date.parse(r.startedAt)<from;
const carry=r=>earlier(r)&&!!(r.endedAt||r.result==='running');
const name=r=>r.result==='running'?(to===from+86400000?'Running at midnight':'Recorded running at '+stamp(to).slice(11,16)+' ICT'):
 r.result[0].toUpperCase()+r.result.slice(1);
const first=r=>r.startedAt?Date.parse(r.startedAt):Number.MAX_SAFE_INTEGER;
const byStart=(a,b)=>first(a)-first(b)||a.id.localeCompare(b.id);
const noRuns=()=>facts.coverage.deployments==='unavailable';
const noTickets=()=>facts.coverage.tickets==='unavailable';
// A deployment can be the only evidence that a ticket was active.
const ticketTotal=value=>noTickets()||noRuns()?'Unavailable':String(value);
const incompleteTickets=()=>facts.coverage.tickets!=='complete'||facts.coverage.deployments!=='complete';
function describe(r){
 return (carry(r)?'Overnight · ':earlier(r)?'Started earlier · ':'')+(r.startedAt?ict(r.startedAt):'Start unknown')+' → '+
   (r.endedAt?ict(r.endedAt):r.result==='running'?name(r):'End unknown')+
   (r.lastKnownAt?' · Last verified '+ict(r.lastKnownAt):'')+(r.result==='running'?'':' · '+name(r));
}
function runLink(r){
 const a=node('button',r.id,'id run-button');
 a.type='button';a.dataset.run=r.id;a.setAttribute('aria-haspopup','dialog');
 a.onclick=event=>{
  event.preventDefault();
  dialogOrigin=a;
  el('run-title').textContent=r.id+' · '+facts.date;
  el('run-time').textContent=describe(r);
  el('run-links').textContent=[...r.links.map(l=>l.ticketId+' ('+l.role+')'),
   ...Object.entries(r.linkGaps||{}).map(([role,gap])=>role+' link '+gap)].join(' · ')||'No linked ticket';
  el('detail').showModal();
 };
 return a;
}
el('close').onclick=()=>el('detail').close();
function details(runs,caption,comment=false){
 if(noRuns())return node('span','Deployment information unavailable','small');
 if(!runs.length&&!caption&&facts.coverage.deployments!=='complete')return node('span','No verified deployment','small');
 if(!runs.length&&!caption)return node('span',comment?'Comment only · No deployment':'No deployment','small');
 const d=node('details'),summary=node('summary',caption);
 if(!caption)for(const type of outcomes){
  const group=runs.filter(r=>r.result===type);
  if(group.length)summary.append(node('span',(group.length>1?group.length+' × ':'')+name(group[0]),'pill '+color(type)));
 }
 d.append(summary);
 for(const r of runs){
  const line=node('p',undefined,'run');
  line.append(runLink(r),' · '+describe(r));d.append(line);
 }
 return d;
}
function identity(t){
 if(t.group)return node('strong',t.group);
 const n=node('div',undefined,'identity');
 n.append(link(t.id,'/#/'+encodeURIComponent(t.project)+'/tickets/'+encodeURIComponent(t.id)),node('span',t.title??'Title unavailable'));
 return n;
}
function badges(t){
 const n=node('div',undefined,'cluster');
 if(t.group)return n;
 if(t.created)n.append(node('span','Created','token'));
 n.append(node('span',t.done?'Done':'Worked on',t.done?'pill is-success':'token'));
 if(t.runs.some(carry))n.append(node('span','Overnight','pill is-running'));
 if(t.runs.some(r=>earlier(r)&&!carry(r)))n.append(node('span','Started earlier','token'));
 return n;
}
function daily(list,out){
 out.append(node('h2','Active tickets · '+ticketTotal(list.length)));
 const panel=node('div',undefined,'panel sheet'),table=node('table'),head=table.createTHead().insertRow();
 for(const label of ['Ticket','Activity','Runs','Deployment outcomes'])head.append(node('th',label));
 const body=table.createTBody();
 for(const t of list){
  const row=body.insertRow();
  row.dataset.ticket=t.id;
  for(const part of [identity(t),badges(t),noRuns()?'Unavailable':String(t.runs.length),details(t.runs,null,t.work==='comment')])row.insertCell().append(part);
 }
 panel.append(table);out.append(panel);
}
function attention(list,out){
 const groups=node('div',undefined,'groups');
 const bucket=t=>t.runs.some(r=>['partial','failed','unknown'].includes(r.result))?0:t.runs.some(r=>r.result==='running')?1:2;
 ['Review outcomes',name({result:'running'}),'Other activity'].forEach((label,i)=>{
  const group=node('section',undefined,'panel'),items=list.filter(t=>bucket(t)===i);
  group.append(node('h2',label+' · '+ticketTotal(items.length)));
  if(noTickets()||noRuns()){groups.append(group);return;}
  for(const t of items){
   const article=node('article');
   article.dataset.ticket=t.id;
   article.append(identity(t),badges(t),details(t.runs,null,t.work==='comment'));group.append(article);
  }
  if(!items.length)group.append(node('p',incompleteTickets()?'No verified matches':'No matching tickets','muted'));
  groups.append(group);
 });
 out.append(groups);
 if(noRuns()&&list.length){
  out.append(node('p','Deployment outcomes are unavailable. These tickets cannot be grouped.'));
  daily(list,out);
 }
}
function timeline(list,out){
 out.append(node('h2','When deployments ran · ICT'),node('p','Times are clipped to this day. A dot marks a single observation. Expand outcomes for exact times.','hint small'));
 const panel=node('section',undefined,'panel'),axis=node('div',undefined,'lane'),scale=node('div',undefined,'bar hours');
 for(let i=0;i<=4;i++)scale.append(node('span',i===4&&to===from+86400000?'24:00':stamp(from+(to-from)*i/4).slice(11,16)));
 axis.append(node('strong','Ticket'),scale);panel.append(axis);
 const earliest=t=>t.runs.length?first(t.runs[0]):Infinity;
 const lanes=list.slice().sort((a,b)=>earliest(a)-earliest(b)||a.id.localeCompare(b.id));
 const detached=facts.deployments.filter(r=>!r.links.length).sort(byStart);
 const gaps=detached.filter(r=>r.linkGaps),unlinked=detached.filter(r=>!r.linkGaps);
 if(gaps.length)lanes.push({group:'Withheld or unknown links',runs:gaps});
 if(unlinked.length)lanes.push({group:'Without a ticket',runs:unlinked});
 for(const t of lanes){
  const lane=node(t.group?'section':'article',undefined,'lane'),title=node('div'),tracks=node('div');
  lane.dataset.ticket=t.group||t.id;
  title.append(identity(t),badges(t));
  for(const r of t.runs){
   const track=node('div',undefined,'track'),bar=runLink(r);
   const pointTime=r.lastKnownAt||r.endedAt||r.startedAt;
   const a=Math.max(from,Date.parse(!r.startedAt||r.lastKnownAt&&!r.endedAt?pointTime:r.startedAt)),b=r.endedAt?Date.parse(r.endedAt):r.result==='running'?to:a;
   const percent=v=>100*Math.min(1,Math.max(0,(v-from)/Math.max(1,to-from)));
   const point=!r.startedAt||b<=a;
   bar.className='segment '+color(r.result)+(point?' point':'');
   bar.style.left=percent(a)+'%';
   if(!point)bar.style.width=(percent(b)-percent(a))+'%';
   bar.title=r.id+' · '+describe(r);bar.setAttribute('aria-label',bar.title);
   track.append(bar);tracks.append(track);
  }
  tracks.append(details(t.runs,null,t.work==='comment'));
  lane.append(title,tracks);panel.append(lane);
 }
 out.append(panel);
}
const matches=(t,i)=>i===1||i<0||(i===0?t.created:t.done);
function render(){
 if(!facts)return;
 views.forEach((v,i)=>v.setAttribute('aria-pressed',String(view===i)));
 filters.forEach((f,i)=>f.setAttribute('aria-pressed',String(filter===i)));
 const list=rows.filter(t=>matches(t,filter)),out=el('display');
 out.replaceChildren();
 [daily,attention,timeline][view](list,out);
 if(!list.length&&view!==1){
  const empty=noTickets()?'Ticket information unavailable.':
   incompleteTickets()?'Ticket information is incomplete. No verified matches.':
   rows.length?'No matching tickets':'No eligible tickets';
  out.append(node('p',empty,'muted'));
 }
}
views.forEach((button,i)=>button.onclick=()=>{view=i;render();});
filters.forEach((button,i)=>button.onclick=()=>{filter=filter===i?-1:i;render();});
// Retain only stable control identities, never text or detached rows from
// an earlier permission check. Use the new links to reopen current details.
function controlKey(n){
 const ticket=n.closest('[data-ticket]')?.dataset.ticket;
 const area=ticket??(n.closest('details')?.dataset.group||'');
 return JSON.stringify([area,n.tagName,n.classList.contains('segment'),n.dataset.run||n.getAttribute('href')]);
}
function preserveControls(sameDay){
 const dialog=el('detail'),open=dialog.open;
 const focus=open?dialogOrigin:document.activeElement;
 const key=focus&&results.contains(focus)?controlKey(focus):null;
 const expanded=new Set(sameDay?[...results.querySelectorAll('details[open] summary')].map(controlKey):[]);
 dialog.close();dialogOrigin=undefined;
 return ()=>{
  if(sameDay){
   if(expanded.size)for(const n of results.querySelectorAll('summary'))if(expanded.has(controlKey(n)))n.parentElement.open=true;
   // View and filter buttons survive a render. Only replace lost focus.
   if(!open&&focus===document.activeElement&&!focus?.disabled)return;
   if(key){
    const next=[...results.querySelectorAll('summary,a,button[data-run]')].find(n=>controlKey(n)===key);
    if(next){next.focus({preventScroll:true});if(open)next.click();return;}
   }
  }
  if(key||open)status.focus({preventScroll:true});
 };
}
function display(data){
 const restore=preserveControls(!!data&&facts?.date===data.date);
 facts=data;
 el('run-title').textContent='';el('run-time').textContent='';el('run-links').textContent='';
 results.hidden=!data;el('coverage').hidden=true;el('observed').textContent='';
 if(!data){rows=[];el('display').replaceChildren();el('totals').replaceChildren();restore();return;}
 from=Date.parse(data.date+'T00:00:00+07:00');to=Math.min(from+86400000,Date.parse(data.observedAt));
 el('observed').textContent='Observed '+ict(data.observedAt);
 const gaps=Object.entries(data.coverage).filter(([,v])=>v!=='complete');
 el('coverage').hidden=!gaps.length;
 el('coverage').textContent='Incomplete coverage · '+gaps.map(([k,v])=>k+' '+v).join(' · ')+'. Counts include only verified rows.'+
  (data.coverage.deployments==='partial'?' Work across midnight may be missing. PA checks only the preceding day for this warning.':'');
 const byTicket=new Map(data.tickets.map(t=>[t.id,{...t,runs:[]}]));
 const runs=data.deployments,unlinked=[],other=[];
 for(const r of runs){
  for(const l of r.links)byTicket.get(l.ticketId)?.runs.push(r);
  if(!r.links.length&&!r.linkGaps)unlinked.push(r);
  if(r.linkGaps)other.push(r);
 }
 rows=[...byTicket.values()];
 for(const t of rows)t.runs.sort(byStart);
 unlinked.sort(byStart);other.sort(byStart);
 filters.forEach((button,i)=>{
  button.disabled=noTickets();
  button.replaceChildren(labels[i],node('strong',ticketTotal(rows.filter(t=>matches(t,i)).length),'num'));
 });
 const totals=el('totals'),head=node('div',undefined,'bar'),strip=node('div',undefined,'strip'),legend=node('div',undefined,'cluster');
 if(noRuns()){
  totals.replaceChildren(node('h2','Deployment totals unavailable'),node('p','Starts, overnight runs, outcomes and unlinked deployments are unavailable.'));
  render();restore();return;
 }
 const overnight=runs.filter(carry).length,missing=runs.filter(r=>!r.startedAt).length;
 const uncertainStart=runs.filter(r=>earlier(r)&&!carry(r)).length;
 head.append(node('h2',runs.length+' active deployments'),node('p',(runs.length-overnight-missing-uncertainStart)+' starts · '+overnight+' carried over · '+unlinked.length+' unlinked'+(missing?' · '+missing+' start unknown':'')+(uncertainStart?' · '+uncertainStart+' started earlier, overlap unknown':''),'muted'));
 for(const type of outcomes){
  const count=runs.filter(r=>r.result===type).length;
  if(count){const part=node('span',undefined,color(type));part.style.flexGrow=String(count);strip.append(part);}
  legend.append(node('span',count+' '+name({result:type}),'pill '+color(type)));
 }
 const without=details(unlinked,'Deployments without a ticket ('+unlinked.length+')');
 without.dataset.group='without';
 totals.replaceChildren(head,strip,legend,without);
 if(other.length){
  const withheld=details(other,'Withheld or unknown links ('+other.length+')');
  withheld.dataset.group='withheld';totals.append(withheld);
 }
 render();restore();
}
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const visible=()=>!document.prerendering&&document.visibilityState==='visible';
const current=id=>id===sequence;
async function request(action,context={},extra={}){
 const headers={'X-PPA-Sessions':'1',...extra};
 if(context.visit)headers['X-PA-Visit']=context.visit;
 const url='/v2/daily-facts/'+action+(context.date?'?date='+context.date:'');
 let response,data;
 try{
  response=await fetch(url,{method:action==='collect'?'POST':'GET',credentials:'omit',cache:'no-store',headers,signal:AbortSignal.timeout(15000)});
  data=await response.json();
 }catch{throw Error('lost');}
 if(!response.ok||context.date&&context.date!==data.date)throw Error(data.error||'unavailable');
 return data;
}
async function readPage(action,ctx,id,headers){
 for(let n=0;;n++){
  try{return await request(action,ctx,headers);}
  catch(e){if(e.message!=='busy'||n>=8||!current(id))throw e;await sleep(200*(n+1));}
  if(!current(id))throw Error('superseded');
 }
}
async function lookup(action,ctx,id){
 for(let n=0;;n++){
  try{return await readAll(action,ctx,id);}
  catch(e){
   // A lost selection or continuation can be read again on the same
   // visit. Start at page one because the server may have used a cursor.
   const mixed=e.message==='mixed';
   if(!current(id)||(!mixed&&!(action==='selection'&&e.message==='lost')))throw e;
   if(mixed)display();
   if(n>=2)throw Error(mixed?'changed':'lost');
   await sleep(200*(n+1));
   if(!current(id))throw Error('superseded');
  }
 }
}
async function readAll(action,ctx,id){
 const data=await readPage(action,ctx,id);
 const all=data.facts;
 if(!all)return data;
 let cursor=all.next;
 while(cursor&&current(id)){
  let part;
  try{part=(await readPage('status',ctx,id,{'X-PA-Page':cursor})).facts;}
  catch(e){if(e.message==='changed')throw Error('mixed');throw e;}
  if(!part||part.observedAt!==all.observedAt)throw Error('mixed');
  for(const row of part.tickets)all.tickets.push(row);
  for(const row of part.deployments)all.deployments.push(row);
  cursor=part.next;
 }
 if(all.tickets.length!==all.totalTickets||all.deployments.length!==all.totalDeployments)throw Error('changed');
 return data;
}
function warning(message,action){
 status.textContent=message+(facts?' Showing the previous observation.':'');
 retry.hidden=false;retry.textContent=action?'Retry':'Refresh';
 retry.onclick=action||refresh;
}
function refresh(){
 // A pending clock reply has not committed its date to history yet.
 // An empty or invalid picker is never permission to gather today.
 const intent=requestedDate===null&&picker.value===picker.max?null:picker.value;
 void visit(intent);
}
function hideRetry(){
 if(document.activeElement===retry)status.focus({preventScroll:true});
 retry.hidden=true;
}
const ownerAdvice=new Map([
 ['unsupported','Ask the installation owner to check the packaged PA launcher and filesystem helper.'],
 ['unsafe','Ask the PA owner to check the storage location and permissions.'],
 ['invalid','Ask the PA owner to check the selected day and saved summary format.'],
 ['unavailable','Ask the PA owner to check the ticket and deployment sources.']
]);
function showResult(snapshot,ctx,id){
 if(['queued','running'].includes(snapshot.state))return false;
 display(snapshot.facts);
 if(snapshot.state==='ready')status.textContent='Daily Facts updated.';
 else if(snapshot.state==='unconfirmed')uncertain(ctx,id);
 else if(snapshot.state==='unresolved')ownershipProblem();
 else if(snapshot.state==='conflict')warning('PA could not save newer work. The day, access or earlier evidence changed. Check the date before refreshing.');
 else if(ownerAdvice.has(snapshot.reason)){
  hideRetry();
  status.textContent='Refresh failed. '+ownerAdvice.get(snapshot.reason)+(facts?' Showing the previous observation.':'');
 }else warning(snapshot.reason==='busy'?'PA is busy. Try again shortly.':'Refresh failed. Open the date again to retry.');
 return true;
}
async function expiredVisit(ctx,id){
 // Expiry says nothing about a previous save or the user's current access.
 // Recheck the dated view without submitting the new selection.
 hideRetry();
 status.textContent='Checking saved Daily Facts for '+ctx.date+'…';
 try{
  const clock=await request('clock');
  if(!current(id))return;
  const data=await lookup('selection',{date:ctx.date,visit:clock.visit},id);
  if(!current(id))return;
  display(data.facts);
  warning('The previous request expired. Its outcome is unconfirmed. Refresh to check the date again.');
 }catch{if(current(id))readProblem();}
}
function statusProblem(error,ctx,id){
 if(error.message==='visit'){void expiredVisit(ctx,id);return true;}
 if(error.message==='changed'){display();warning('The saved day or your access changed. Refresh to check again.');return true;}
 if(error.message==='unavailable'){readProblem();return true;}
 return false;
}
function uncertain(ctx,id){
 warning('Could not confirm the save. Check pa facts status --date '+ctx.date+' --json before retrying.',async()=>{
  if(!current(id))return;
  hideRetry();
  try{
   const snapshot=await lookup('status',ctx,id);
   if(!current(id))return;
   if(showResult(snapshot,ctx,id))return;
  }catch(e){if(!current(id)||statusProblem(e,ctx,id))return;display();}
  uncertain(ctx,id);
 });
 retry.textContent='Check status';
}
async function submit(ctx,id,token){
 if(!current(id))return;
 if(!visible()){attempt=requestedDate;return;}
 hideRetry();
 const gathering=(facts?'Refreshing ':'Gathering Daily Facts for ')+ctx.date+'…';
 status.textContent=gathering;
 let progress;
 try{progress=await request('collect',ctx,token?{'X-PA-Retry':token}:{});}
 catch(e){
  if(!current(id))return;
  if(e.message==='visit')return expiredVisit(ctx,id);
  if(['selection','retry','conflict','midnight'].includes(e.message)){display();warning('The selection expired or changed. Refresh to check the date again.');return;}
  if(e.message==='busy'){warning('PA is busy. Try again shortly.');return;}
  if(e.message==='unresolved'){ownershipProblem();return;}
  // A lost acknowledgement may hide a running job. Only read its status.
 }
 let wait=200,losses=0;
 const deadline=performance.now()+1000*60*92;
 while(current(id)&&performance.now()<deadline){
  if(progress?.state==='queued')status.textContent='Waiting to gather Daily Facts for '+ctx.date+'…';
  else if(progress?.state==='running')status.textContent=gathering;
  await sleep(wait);
  if(!current(id))return;
  wait=Math.min(2500,wait*1.5);
  try{
   progress=await lookup('status',ctx,id);
   if(!current(id))return;
   losses=0;
   if(showResult(progress,ctx,id))return;
  }catch(e){
   if(!current(id))return;
   if(statusProblem(e,ctx,id))return;
   if(++losses>=5)break;
  }
 }
 if(current(id)){display();uncertain(ctx,id);}
}
function ownershipProblem(){
 hideRetry();
 status.textContent='PA cannot confirm the earlier process ended. Ask the PA operator to check it before collecting again.';
}
function readProblem(){
 display();hideRetry();
 status.textContent='PA could not verify the saved day or access. Ask the PA operator to check the summary and its permissions before refreshing.';
}
function updateNext(){
 const next=el('next'),disabled=picker.value>=picker.max;
 if(disabled&&document.activeElement===next)picker.focus({preventScroll:true});
 next.disabled=disabled;
}
async function visit(date){
 const id=++sequence;
 requestedDate=date;
 if(!visible()){attempt=date;return;}
 started=true;attempt=undefined;hideRetry();
 picker.value=date??picker.max;
 updateNext();
 status.textContent=date===null?'Checking today’s ICT date…':'Checking '+picker.value+'…';
 // Today uses the last known maximum until the server confirms the date.
 // Never keep another day's rows actionable under that provisional date.
 if(picker.value!==chosen){display();filter=-1;}
 if(date!==null&&(!date||picker.value!==date)){display();warning('Choose a valid ICT date no later than today.');return;}
 try{
  const clock=await request('clock');
  if(!current(id))return;
  picker.max=clock.today;
  const selected=date??clock.today;
  if(selected!==chosen){display();filter=-1;}
  picker.value=selected;
  if(!selected||picker.value!==selected||selected>clock.today)throw Error('date');
  chosen=selected;
  updateNext();
  history.replaceState({date:date??null},'');
  const ctx={visit:clock.visit,date:selected};
  const data=await lookup('selection',ctx,id);
  if(!current(id))return;
  display(data.facts);
  if(data.state==='ready'){status.textContent='Saved Daily Facts.';return;}
  if(data.retry){warning('The last attempt to finalize this date failed.',()=>submit(ctx,id,data.retry));return;}
  await submit(ctx,id);
 }catch(e){
  if(!current(id))return;
  if(e.message==='unavailable'){readProblem();return;}
  display();
  warning(e.message==='date'?'Choose a valid ICT date no later than today.':'Could not verify the date or read Daily Facts. Try again.');
 }
}
function activate(){
 if(document.prerendering||document.visibilityState!=='visible')return;
 if(!started||attempt!==undefined)void visit(attempt!==undefined?attempt:history.state?.date??null);
}
picker.onchange=()=>visit(picker.value);
function shiftDay(days){
 if(!Number.isFinite(picker.valueAsNumber)){warning('Choose a valid date.');return;}
 void visit(new Date(picker.valueAsNumber+days*86400000).toISOString().slice(0,10));
}
el('previous').onclick=()=>shiftDay(-1);
el('next').onclick=()=>shiftDay(1);
el('today').onclick=()=>visit(null);
el('refresh').onclick=refresh;
addEventListener('pagehide',()=>{sequence++;started=false;});
addEventListener('pageshow',activate);
document.addEventListener('prerenderingchange',activate);
document.addEventListener('visibilitychange',activate);
activate();
})();`;

export const DAILY_CSS = `${THEME_CSS}
.observation{background:var(--tint);border-radius:8px;padding:12px 16px;margin-bottom:12px}
#status{font-weight:600}.views{margin:18px 0 14px}.views button{border:0;background:none;color:var(--mut)}
button[aria-pressed=true]{color:var(--teal);background:var(--tint);box-shadow:inset 0 0 0 2px var(--teal)}
#filters,.groups{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
#filters button{flex-direction:column;align-items:flex-start;padding:14px 18px;border-radius:9px;min-width:0}#filters button:disabled strong{font-size:13px;overflow-wrap:anywhere;white-space:normal}
.hint,footer{margin:9px 0 16px}.overview{padding:16px}.strip{display:flex;gap:2px;border-radius:4px;overflow:hidden;margin:13px 0}
.strip span{background:var(--fill);height:9px}.overview details{margin-top:12px}
.identity{display:grid;gap:4px;overflow-wrap:anywhere}.run{margin-top:8px;font-size:13px;color:var(--mut)}
summary{color:var(--teal);font-weight:550}summary .pill{margin:2px}
.sheet{margin-top:10px}table{width:100%;border-collapse:collapse;text-align:left}th{color:var(--mut);font-size:12px;background:var(--soft)}
td,th,.groups h2,.groups article,.groups p.muted,.lane{padding:13px 16px;border-bottom:1px solid var(--line)}
td{vertical-align:top}td:first-child{width:34%}td:last-child{width:37%}
.groups section{border-top:4px solid var(--green)}.groups section:first-child{border-top-color:var(--red)}.groups section:nth-child(2){border-top-color:var(--blue)}
article .cluster{margin:7px 0}.lane{display:grid;grid-template-columns:minmax(0,32%) minmax(0,1fr);gap:16px;align-items:center}
.track{position:relative;height:12px;margin:8px 6px;background:var(--bg);border-radius:4px}
.run-button{background:none;color:var(--teal);padding:0;border:0;min-height:24px;text-decoration:underline}
.track .segment{display:block;position:absolute;top:0;background:var(--fill);height:100%;min-width:3px;min-height:0;border:0;padding:0;border-radius:4px;font-size:0}
.track .point{width:12px;border-radius:50%;transform:translateX(-50%)}.segment:hover{outline:2px solid var(--ink)}
dialog{max-width:min(90vw,480px);border:1px solid var(--line);padding:22px;border-radius:12px;background:var(--panel);color:var(--ink)}
dialog p{margin:12px 0}dialog::backdrop{background:#102b3c66}
@media(max-width:960px){.groups{grid-template-columns:1fr}.lane{grid-template-columns:1fr;gap:3px}.lane:first-child strong{display:none}}
@media(max-width:650px){#filters{gap:5px}#filters button{padding:10px 6px;font-size:12px}.views{gap:4px}.views button{font-size:12px;padding:6px}
table,tbody,tr,td{display:block}thead{display:none}tr{padding:10px;border-bottom:1px solid var(--line)}td,td:first-child,td:last-child{width:auto;padding:4px;border:0}td:nth-child(3)::before{content:'Runs · '}.title .cluster{gap:5px}.title button{padding:6px}.title input{width:136px}}
`;
