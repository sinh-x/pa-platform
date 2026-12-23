/** The Daily activity page. It draws an ActivityDayView from pa-core and counts
 * nothing itself: sorting, the list filter and disclosures are the only state it
 * owns. It shares the project dashboard's shell style, but not its script. */

export const ACTIVITY_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>PA Platform — Daily activity</title><link rel="stylesheet" href="/projects.css"><link rel="stylesheet" href="/activity.css"><script src="/activity.js" defer></script></head><body>
<a class="skip" id="skip" href="#content">Skip to content</a><div class="layout"><aside aria-label="Dashboard navigation"><strong class="brand">PA Platform</strong><nav aria-label="Dashboard views"><a href="/">Overview · All projects</a><a href="/#daily">Daily Facts</a><a href="/activity" aria-current="page">Daily activity</a></nav></aside>
<main tabindex="-1" id="content"><h1>Daily activity</h1>
<p class="muted">Local only · May display sensitive data. Do not proxy, forward, or share.</p>
<noscript>This page requires JavaScript.</noscript>
<section aria-label="Day and filters">
<div class="picker"><div class="field"><label for="date">Date</label><div class="together"><button type="button" id="previous">Previous day</button><input type="date" id="date"><button type="button" id="next">Next day</button><button type="button" id="today">Today</button></div></div>
<div class="field"><label for="zone">Time zone</label><div class="together"><select id="zone"></select><button type="button" id="automatic">Reset to automatic</button></div></div>
<button type="button" id="refresh">Refresh</button></div>
<p class="muted" id="zone-note"></p>
<h2 id="day"></h2><p id="cutoff"></p><div id="coverage"></div>
<div class="filters" role="group" aria-label="Filters for the whole page" id="filters"></div>
</section>
<p id="status" role="status" aria-live="polite"></p>
<div id="results" hidden>
<section aria-labelledby="totals-title"><h2 id="totals-title">Totals</h2><div id="totals"></div></section>
<section class="panel" aria-labelledby="attention-title"><div class="heading"><h2 id="attention-title">Needs attention</h2><div class="choices" role="group" aria-label="Sort needs attention" id="attention-sort"></div></div><ul id="attention"></ul><button type="button" id="attention-more" aria-controls="attention" hidden></button></section>
<section class="panel" aria-labelledby="rows-title"><div class="heading"><h2 id="rows-title">Tickets</h2><div class="choices" role="group" aria-label="Show in this list" id="row-filter"></div><div class="choices" role="group" aria-label="Sort tickets" id="row-sort"></div></div>
<p class="legend" id="legend"></p><p id="clock-change" hidden></p><div id="rows"></div></section>
</div>
<section aria-labelledby="limits-title"><h2 id="limits-title">What this page cannot show yet</h2><ul class="muted">
<li>Process health. Only the recorded status is shown, and a long run is never proof of a fault.</li>
<li>Which session is the current one, and links to related tickets.</li>
<li>When a session changed ticket, and links between parent, review and resumed sessions.</li>
</ul></section>
</main></div></body></html>`;

export const ACTIVITY_SCRIPT = String.raw`(() => {
'use strict';
const el=id=>document.getElementById(id);
const node=(type,text,cls)=>{const n=document.createElement(type);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;};
const OUTCOMES={success:'Success',running:'Running',partial:'Partial',failed:'Failed',crashed:'Crashed',dead:'Dead',unknown:'Unknown outcome'};
const RUNTIMES={pi:'Pi',claudecode:'Claude Code',codex:'Codex'};
const SOURCES={registry:'Session registry',ticket:'Tickets',task:'Tasks','activity-log':'Session progress','file-time':'File changes',git:'Git commits and tags on local branches and worktrees',delivery:'Approvals, pull requests and releases'};
const REASONS={
 'budget-time':'Reading took too long.','budget-bytes':'There was too much data to read.','budget-records':'There were too many records to read.',
 'registry-missing':'No session registry was found.','registry-unsafe':'The registry file is a link, so it was not read.','registry-unreadable':'The registry could not be read.',
 'registry-over-limit':'The registry is too large to read.','registry-unstable':'The registry changed during the read.','registry-index-missing':'The registry is missing its index file.','registry-busy':'The registry was busy.',
 'repositories-unavailable':'The list of repositories could not be read.','repository-withheld':'Some repositories are not shown.',
 'event-time-missing':'Some records have no time.','end-time-unknown':'Some end times are unknown.','run-project-unknown':'Some sessions ran in a folder that is gone, so their project is unknown.',
 'source-missing':'Some expected records were not found.','source-unsafe':'Some files are links or are not ordinary files, so they were not read.','source-unreadable':'Some records could not be read.',
 'source-over-limit':'Some records are too large to read.','source-changed':'Some records changed during the read.','records-malformed':'Some records are damaged and were left out.',
 'file-history-unknown':'No file change was found, but later writes may have hidden one.','hosted-facts-unavailable':'PA keeps no record of pull requests, merges, releases or deployments.',
 'screening-unavailable':'The privacy check could not start, so nothing was read.',
 'history-incomplete':'Some Git history is missing or damaged.','linked-commit-missing':'A commit linked to a ticket was not found in the local repository.',
 'source-not-read':'This source was not read.','ticket-record-missing':'Some tickets have no readable record, so their project is unknown.',
 'run-attribution-unavailable':'The session that made each commit is not recorded.','run-attribution-partial':'Some commits do not record which session made them.',
};
const PROBLEMS={
 timezone:'That time zone was not accepted. Choose another one.',
 date:'That date is in the future, or does not exist in this time zone. Choose another date.',
 filters:'A filter was not accepted. Clear the filters and try again.',
 busy:'Another activity view is still loading. Use Refresh in a moment.',
 'response-limit':'This day is too large to show at once. Choose a project or a ticket.',
};
const ATTENTION={
 failed:()=>'Recorded as failed.',crashed:()=>'Recorded as crashed.',partial:()=>'Ended with a partial result.',
 dead:()=>'Recorded as dead. How it ended is unknown.',unknown:()=>'How or when it ended is not known.',
 'possible-activity':()=>'Only file changes suggest activity on this day. Progress and health are unknown.',
 'long-running':run=>'Recorded as running for '+duration(run.elapsedMs)+'. This is an age reminder, not a fault. Health is unknown.',
};
const FILTERS=[['project','Project','All projects'],['repo','Repository','All repositories'],['ticket','Ticket','All tickets'],['team','Team','All teams'],['runtime','Runtime','All runtimes'],['outcome','Outcome','All outcomes']];
const FIRST_ATTENTION=5;

// ---- State ----
let view=null,records=null,revision=0,running=false,chosenDate='',showAll=false;
const list={attention:'severity',rows:'project',only:'all'};
const openRows=new Set(),openRecords=new Set();

// ---- Time zone: a saved choice wins over the browser's own zone ----
const STORE='ppa.activity.timeZone';
function validZone(zone){
 if(typeof zone!=='string'||!/^[A-Za-z]/.test(zone))return false;
 try{new Intl.DateTimeFormat('en',{timeZone:zone});return true;}catch{return false;}
}
// Browsers still report the old name for the Vietnam zone.
const modern=zone=>zone==='Asia/Saigon'?'Asia/Ho_Chi_Minh':zone;
let detected='';
try{const zone=modern(Intl.DateTimeFormat().resolvedOptions().timeZone);if(validZone(zone))detected=zone;}catch{}
let override='',saved=true;
try{const zone=localStorage.getItem(STORE);if(validZone(zone))override=zone;}catch{saved=false;}
const zoneSelect=el('zone');
function setupZones(){
 let known=[];try{known=Intl.supportedValuesOf('timeZone');}catch{}
 const zones=[...new Set(['UTC',detected,override,...known.map(modern)].filter(Boolean))].sort();
 zoneSelect.replaceChildren(new Option('Automatic · '+(detected||'not detected'),''),...zones.map(zone=>new Option(zone,zone)));
 zoneSelect.value=override;
}
function changeZone(zone){
 override=zone;zoneSelect.value=zone;
 try{if(zone)localStorage.setItem(STORE,zone);else localStorage.removeItem(STORE);saved=true;}catch{saved=false;}
 void load();
}
function zoneNote(){
 const zone=override||detected;
 el('zone-note').textContent=!zone?'This browser did not report a time zone. Choose one to load the day.'
  :!override?'Times use '+zone+', detected from this browser.'
  :'Times use '+zone+', chosen here. '+(saved?'The choice is saved for this dashboard address.':'This browser did not save the choice, so it lasts only while this page is open.');
}

// ---- Loading: one request at a time, and only the latest selection is shown ----
const results=el('results'),status=el('status'),selects={};
function query(){
 const params=new URLSearchParams({timezone:override||detected});
 if(chosenDate)params.set('date',chosenDate);
 for(const [key] of FILTERS)if(selects[key].value)params.set(key,selects[key].value);
 return params;
}
async function request(params,run){
 const signal=AbortSignal.timeout(15000);
 for(let attempt=0;;attempt++){
  const response=await fetch('/v2/activity?'+params,{credentials:'omit',cache:'no-store',headers:{'X-PPA-Sessions':'1'},signal});
  const body=await response.json();
  if(response.ok)return body;
  if(body.error!=='busy'||attempt||run!==revision)throw Error(body.error);
  await new Promise(done=>setTimeout(done,200));
  if(run!==revision)return;
 }
}
function clearDay(){
 view=null;records=null;results.hidden=true;
 for(const id of ['day','cutoff'])el(id).textContent='';
 el('coverage').replaceChildren();
}
async function load(){
 revision++;zoneNote();
 if(!(override||detected)){
  clearDay();el('date').value=chosenDate;
  status.textContent='Choose a time zone to load the day.';return;
 }
 status.textContent='Loading activity…'+(view?' The previous selection stays below until it is ready.':'');
 results.setAttribute('aria-busy','true');
 if(running)return;
 running=true;
 let run;
 do{
  run=revision;
  try{
   const next=await request(query(),run);
   if(run===revision)show(next);
  }catch(error){
   if(run!==revision)continue;
   clearDay();
   status.textContent=error.name==='TimeoutError'?'Loading took too long. Use Refresh to try again.'
    :PROBLEMS[error.message]||'The activity for this day could not be read. Use Refresh to try again.';
  }
 }while(run!==revision&&(override||detected));
 results.removeAttribute('aria-busy');running=false;
}

// ---- Words ----
const longDate=new Intl.DateTimeFormat('en-GB',{timeZone:'UTC',weekday:'long',day:'numeric',month:'long',year:'numeric'});
const shortDate=new Intl.DateTimeFormat('en-GB',{timeZone:'UTC',day:'numeric',month:'short'});
const calendar=(format,date)=>format.format(new Date(date+'T00:00:00Z'));
const natural=(a,b)=>a.localeCompare(b,'en',{numeric:true});
const offsetOf=at=>'UTC'+at.offset;
/** Clock time. Shows the offset on days where a clock time can repeat. */
const clock=at=>at.time.slice(0,5)+(view.scale.offsetChanges||at.offset!==view.scale.start.offset?' '+offsetOf(at):'');
const when=at=>(at.date===view.date?'':calendar(shortDate,at.date)+' ')+clock(at);
function duration(ms){
 if(ms===null)return 'Duration unknown';
 const minutes=Math.floor(ms/60000);
 return minutes<1?'under 1 min':(minutes>=60?Math.floor(minutes/60)+' h ':'')+minutes%60+' min';
}
const prose=field=>field.state==='available'?field.value+(field.truncated?' [shortened]':''):field.state==='withheld'?'Withheld':'Not recorded';
const plural=(n,one)=>n+' '+one+(n===1?'':'s');
function amount(count){return count.state==='known'?String(count.value):count.state==='partial'?'At least '+count.value:count.state==='unknown'?'Unknown':'—';}
function phrase(count,one){
 return count.state==='known'?plural(count.value,one):count.state==='partial'?'at least '+plural(count.value,one)
  :count.state==='unknown'?'number of '+one+'s unknown':'— '+one+'s not applicable';
}
const why=count=>count.state==='known'?'':[...new Set(count.reasons)].map(reason=>REASONS[reason]||'Some evidence is missing.').join(' ');
const ticketName=id=>id===null||id===undefined?'No ticket':id;
const sessionTicket=(id,withheld)=>id===null&&withheld?'Ticket withheld':ticketName(id);
const who=run=>[run.team||'Team unknown',run.mode||'mode unknown',RUNTIMES[run.runtime]||run.runtime||'runtime unknown',run.repo||'repository unknown'].join(' · ');
const label=value=>{const words=value.replaceAll('-',' ');return words[0].toUpperCase()+words.slice(1);};
const badge=(text,cls)=>node('span',text,'mark'+(cls?' '+cls:''));
const outcomeBadge=outcome=>badge(OUTCOMES[outcome],'is-'+outcome);
function startText(run){return !run.started?'Start time unknown':run.earlier?'↤ Started earlier, '+when(run.started):'Started '+clock(run.started);}
function endText(run){
 if(run.end.state==='ended')return 'ended '+when(run.end.at);
 if(run.end.state==='open')return 'recorded open at '+(view.until.at===view.scale.end.at?'the end of the day':when(view.until));
 return 'end time unknown'+(run.end.settled?', PA closed the record at '+when(run.end.settled):'');
}
const timing=run=>startText(run)+' · '+endText(run)+(run.elapsedMs===null?'':' · '+duration(run.elapsedMs)+(run.end.state==='open'?' so far':''));
const laterText=run=>'Later evidence: '+(run.later.kind==='exit'?'ended ':'PA closed the record ')+when(run.later.at)+', recorded as '+OUTCOMES[run.later.outcome].toLowerCase()+'. Not counted in this day.';

// ---- Drawing ----
function show(next){
 view=next;
 records={sessions:new Map(next.sessions.map(run=>[run.id,run])),commits:new Map(next.commits.map(item=>[item.key,item])),events:new Map(next.events.map(item=>[item.key,item]))};
 el('date').value=next.date;results.hidden=false;
 drawDay();drawFilters();drawTotals();drawAttention();drawRows();
 const {tickets,sessions,commits}=next.totals;
 status.textContent='Showing '+[phrase(tickets,'ticket'),phrase(sessions.count,'session'),phrase(commits.count,'commit')].join(', ')+'. '+plural(next.attention.length,'session')+' need'+(next.attention.length===1?'s':'')+' attention.';
}
function drawDay(){
 const {scale}=view,elapsed=view.until.at===scale.end.at,active=Object.keys(view.filters).length;
 el('day').textContent=calendar(longDate,view.date)+' · '+view.timezone+' ('+offsetOf(scale.start)+(scale.offsetChanges?', then '+offsetOf(scale.end):'')+')';
 el('cutoff').textContent=(elapsed?'Whole day. Ages are measured at the end of the day. Evidence read up to ':'Evidence up to ')+when(view.cutoff)+'.'+(active?' '+plural(active,'filter')+' on.':'');
 const gaps=view.coverage.filter(source=>source.state!=='complete').length,box=node('details'),items=node('ul');
 box.append(node('summary',gaps?'Coverage: '+gaps+' of '+view.coverage.length+' sources incomplete':'Coverage: all '+view.coverage.length+' sources complete'));
 const read=new Intl.DateTimeFormat('en-GB',{timeZone:view.timezone,day:'numeric',month:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
 for(const source of view.coverage)items.append(node('li',SOURCES[source.source]+': '+source.state+'. '+source.reasons.map(reason=>REASONS[reason]||'Some evidence is missing.').join(' ')+' Read '+read.format(new Date(source.readAt))+'.'));
 const {undated,endUnknown}=view.omitted;
 if(undated)items.append(node('li',plural(undated,'record')+' without a time could not be placed in any day.'));
 if(endUnknown)items.append(node('li',plural(endUnknown,'earlier session')+' closed by PA on this day without a real end time. Not counted.'));
 box.open=el('coverage').firstChild?.open===true;box.append(items);el('coverage').replaceChildren(box);
}
function drawFilters(){
 for(const [key,,all] of FILTERS){
  const select=selects[key],value=select.value,options=key==='outcome'?Object.keys(OUTCOMES):view.choices[key];
  const name=option=>key==='ticket'&&option==='none'?'No ticket':key==='outcome'?OUTCOMES[option]:key==='runtime'?RUNTIMES[option]||option:option;
  // Keep a choice that this day does not contain, so that it stays visible and removable.
  select.replaceChildren(new Option(all,''),...[...new Set([...options,...(value?[value]:[])])].map(option=>new Option(name(option),option)));
  select.value=value;
 }
 el('clear').disabled=!Object.keys(view.filters).length;
}
function drawTotals(){
 const {tickets,commits,sessions,inSeveralRows}=view.totals,tiles=node('div',undefined,'tiles');
 const tile=(name,count,...notes)=>{const box=node('div',undefined,'tile');box.dataset.total=name.toLowerCase();box.append(node('span',name,'muted'),node('strong',amount(count)));for(const note of [...notes,why(count)])if(note)box.append(node('span',note,'muted'));tiles.append(box);};
 const unticketed=view.rows.find(row=>row.ticketId===null);
 tile('Tickets',tickets,unticketed?'Work without a ticket is listed separately':'');
 tile('Commits',commits.count,commits.count.value===null?'':commits.inferred+' inferred');
 tile('Sessions',sessions.count,sessions.count.value===null?'':sessions.earlier+' started earlier · '+sessions.possible+' only possible');
 const outcomes=node('div',undefined,'tile outcomes');outcomes.dataset.total='outcomes';outcomes.append(node('span','Session outcomes','muted'),outcomeList(sessions.outcomes)||node('span',sessions.count.state==='known'?'No sessions':'Unknown'));tiles.append(outcomes);
 el('totals').replaceChildren(tiles);
 if(inSeveralRows)el('totals').append(node('p',plural(inSeveralRows,'record')+' appear'+(inSeveralRows===1?'s':'')+' under more than one ticket. The totals count each once, so ticket rows can add up to more.','muted'));
}
function outcomeList(outcomes){
 const box=node('span',undefined,'together');
 for(const key of Object.keys(OUTCOMES))if(outcomes[key])box.append(badge(outcomes[key]+' '+OUTCOMES[key].toLowerCase(),'is-'+key));
 return box.children.length?box:null;
}
const startOf=run=>run.started?Date.parse(run.started.at):Infinity;
function drawAttention(){
 const items=view.attention.map(item=>({...item,run:records.sessions.get(item.sessionId)}));
 const ties=(a,b)=>startOf(a.run)-startOf(b.run)||natural(a.run.id,b.run.id);
 const ticketOrder=(a,b)=>!a.run.tickets.length-!b.run.tickets.length||natural(a.run.tickets[0]||'',b.run.tickets[0]||'');
 items.sort(list.attention==='severity'?(a,b)=>a.severity-b.severity||ties(a,b):list.attention==='start'?ties:(a,b)=>ticketOrder(a,b)||ties(a,b));
 const host=el('attention'),more=el('attention-more'),shown=showAll?items:items.slice(0,FIRST_ATTENTION);
 host.replaceChildren(...shown.map(({run,reason})=>{
  const item=node('li'),head=node('div',undefined,'together');item.dataset.session=run.id;
  head.append(outcomeBadge(run.outcome),node('code',run.id));
  for(const ticket of run.tickets.length?run.tickets:[null]){
   if(!view.rows.some(row=>row.ticketId===ticket))continue;
   const open=node('button',ticketName(ticket));open.type='button';open.setAttribute('aria-label','Open '+ticketName(ticket)+' in the ticket list');open.onclick=()=>reveal(ticket);head.append(open);
  }
  item.append(head,node('p',ATTENTION[reason](run)),node('p',timing(run)+' · '+who(run),'muted'));
  return item;
 }));
 if(!items.length)host.append(node('li',view.totals.sessions.count.state==='known'?'No session needs attention in this selection.':'No session in the available evidence needs attention.'));
 more.hidden=items.length<=FIRST_ATTENTION;more.setAttribute('aria-expanded',String(showAll));
 more.textContent=showAll?'Show only the first '+FIRST_ATTENTION:'Show all '+items.length+' sessions';
}
function drawRows(){
 const host=el('rows'),held=document.activeElement?.closest?.('[data-row]')?.dataset.row;
 const rows=view.rows.filter(row=>list.only==='all'||row.attention),ids=(a,b)=>natural(a.ticketId||'',b.ticketId||'');
 const orders={project:(a,b)=>!a.project-!b.project||natural(a.project||'',b.project||'')||ids(a,b),first:(a,b)=>Date.parse(a.first.at)-Date.parse(b.first.at)||ids(a,b),id:ids};
 rows.sort((a,b)=>(a.ticketId===null)-(b.ticketId===null)||orders[list.rows](a,b));
 const grouped=list.rows==='project';let group;
 host.replaceChildren();
 for(const row of rows){
  const name=row.ticketId===null?'No ticket':row.project||'Project unknown';
  if(grouped&&name!==group)host.append(node('h3',group=name,'group'));
  host.append(drawRow(row,grouped?'h4':'h3'));
 }
 if(!rows.length)host.append(node('p',view.rows.length?'No ticket in this selection needs attention.':view.totals.tickets.state==='known'?'No activity was recorded for this selection.':'No activity was found, but some sources are incomplete.'));
 if(held!==undefined)[...host.querySelectorAll('[data-row]')].find(item=>item.dataset.row===held)?.querySelector('button')?.focus();
 const change=el('clock-change'),{scale}=view;change.hidden=!scale.offsetChanges;
 if(scale.offsetChanges){
  const twice=scale.ticks.filter((tick,index)=>scale.ticks.findIndex(other=>other.time===tick.time)<index).map(tick=>tick.time);
  change.textContent='The clocks change on this day, so it has '+scale.hours+' hours. '+(twice.length?twice.join(', ')+' occurs twice. ':'')+'Times show their UTC offset.';
 }
}
function drawRow(row,heading){
 const hidden=row.ticketId===null&&row.sessions.ids.some(id=>{const {launch,current}=records.sessions.get(id).ticketWithheld;return launch||current;});
 const box=node('article',undefined,'work'),key=row.ticketId||'none',details=node('div',undefined,'inside'),toggle=node('button'),title=node(heading);
 box.dataset.row=key;details.id='detail-'+key;
 toggle.type='button';toggle.setAttribute('aria-controls',details.id);
 toggle.append(node('span','','caret'),node('strong',ticketName(row.ticketId)),node('span',row.ticketId===null?hidden?'Work with no recorded ticket, or with one that is withheld':'Work with no recorded ticket':prose(row.title)));
 title.append(toggle);
 const facts=node('p',undefined,'together');
 if(row.ticketId!==null)facts.append(row.status?badge(label(row.status)):badge('Status unknown'),node('span',row.statusObserved?'as of '+when(row.statusObserved):'','muted'));
 if(row.sessions.earlier)facts.append(badge('↤ '+row.sessions.earlier+' started earlier','is-earlier'));
 facts.append(node('span','First activity '+when(row.first),'muted'));
 const counts=node('p',undefined,'together');counts.dataset.counts='';
 counts.append(node('span',phrase(row.sessions.count,'session')+(row.sessions.possible?', '+row.sessions.possible+' only possible':'')));
 const outcomes=outcomeList(row.sessions.outcomes);if(outcomes)counts.append(outcomes);
 counts.append(node('span',phrase(row.commits.count,'commit')+(row.commits.inferred?', '+row.commits.inferred+' inferred':'')));
 if(row.events.length)counts.append(node('span',plural(row.events.length,'ticket or delivery record')));
 const fill=()=>{const open=openRows.has(key);toggle.setAttribute('aria-expanded',String(open));details.hidden=!open;details.replaceChildren(...(open?drawDetails(row,heading==='h3'?'h4':'h5'):[]));};
 toggle.onclick=()=>{if(!openRows.delete(key))openRows.add(key);fill();};
 fill();
 box.append(title,facts,counts,row.sessions.ids.length||row.commits.keys.length?drawTimeline(row):drawEvents(row),details);
 return box;
}
function drawEvents(row){
 const items=row.events.map(key=>records.events.get(key)),first=items.slice(0,3);
 return node('p',first.map(event=>clock(event.occurred)+' '+(event.action||label(event.kind))).join(' · ')+(items.length>3?' · and '+(items.length-3)+' more':''),'brief');
}
/** Two labelled tracks on the view's own scale. The same facts are in the text. */
function drawTimeline(row){
 const box=node('div',undefined,'timeline'),place=(item,from,to)=>{item.style.left=from*100+'%';item.dataset.from=from;if(to!==undefined){item.style.width=(to-from)*100+'%';item.dataset.to=to;}return item;};
 box.setAttribute('aria-hidden','true');
 const major=view.scale.ticks.filter(tick=>tick.major),hours=node('div',undefined,'hours');
 for(const tick of major){
  const repeated=major.filter(other=>other.time===tick.time).length>1;
  const item=place(node('span',tick.time.slice(0,2)+(repeated?tick.offset:'')),tick.fraction);item.dataset.tick=tick.time;hours.append(item);
 }
 const track=(marks,gap,step)=>{
  const rail=node('div',undefined,'rail'),lanes=[];
  for(const tick of major)rail.append(place(node('i',undefined,'grid'),tick.fraction));
  if(view.scale.untilFraction<1)rail.append(place(node('i',undefined,'after'),view.scale.untilFraction,1));
  for(const {item,from,to} of marks){
   let lane=lanes.findIndex(end=>end+gap<from);if(lane<0)lane=lanes.length;
   lanes[lane]=to;item.style.top=4+lane*step+'px';rail.append(item);
  }
  rail.style.height=Math.max(1,lanes.length)*step+8+'px';return rail;
 };
 const bars=row.sessions.ids.map(id=>{
  const run=records.sessions.get(id),{from,to}=run.span,item=place(node('i',undefined,'bar is-'+run.outcome+(run.end.state==='open'?' open':run.end.state==='unknown'?' endless':'')+(run.earlier?' carried':'')),from,to);
  item.dataset.id=id;return {item,from,to};
 });
 const pins=row.commits.keys.map(key=>{
  const commit=records.commits.get(key),item=place(node('i',undefined,'pin'+(commit.association==='inferred'?' hollow':'')),commit.fraction);
  item.dataset.id=key;return {item,from:commit.fraction,to:commit.fraction};
 });
 box.append(node('span','Hour'),hours,node('span','Sessions'),track(bars,.015,9),node('span','Commits'),track(pins,.045,11));
 return box;
}
function drawDetails(row,heading){
 const runs=row.sessions.ids.map(id=>records.sessions.get(id)),parts=[];
 const block=(title,items,empty)=>{
  const box=node('section'),listing=node('ul',undefined,'records');box.append(node(heading,title));
  listing.append(...items);if(items.length)box.append(listing);else box.append(node('p',empty,'muted'));parts.push(box);
 };
 if(row.ticketId!==null)parts.push(node('p',(row.project||'Project unknown')+' · '+prose(row.title),'muted'));
 const earlier=runs.filter(run=>run.earlier),rest=runs.filter(run=>!run.earlier);
 if(earlier.length)block('Sessions started before '+calendar(shortDate,view.date)+' · '+earlier.length,earlier.map(run=>drawSession(run,row)));
 if(rest.length||!earlier.length)block('Sessions'+(earlier.length?' started on '+calendar(shortDate,view.date):'')+' · '+(rest.length||amount(row.sessions.count)),rest.map(run=>drawSession(run,row)),row.sessions.count.state==='known'?'No sessions on this day.':why(row.sessions.count));
 const commits=row.commits.count;
 block('Commits · '+amount(commits)+(row.commits.inferred?' · '+row.commits.inferred+' inferred':''),row.commits.keys.map(key=>drawCommit(records.commits.get(key))),commits.state==='known'?'No commits on this day.':(commits.state==='inapplicable'?'Not applicable with this filter. ':'')+why(commits));
 if(commits.state==='partial')parts.push(node('p',why(commits),'muted'));
 if(row.events.length)block('Ticket and delivery records · '+row.events.length,row.events.map(key=>drawEvent(records.events.get(key))));
 return parts;
}
function record(key,summary,facts){
 const item=node('li'),box=node('details'),head=node('summary'),more=node('dl');
 item.dataset.record=key;head.append(...summary);
 for(const [name,value] of facts)more.append(node('dt',name),node('dd',value));
 box.open=openRecords.has(key);box.ontoggle=()=>{if(box.open)openRecords.add(key);else openRecords.delete(key);};
 box.append(head,more);item.append(box);return item;
}
function drawSession(run,row){
 const summary=[outcomeBadge(run.outcome),node('code',run.id),node('span',timing(run))];
 if(run.possible)summary.push(badge('Only possible activity','is-possible'));
 if(run.later)summary.push(node('span',laterText(run),'later'));
 const others=run.tickets.filter(id=>id!==row.ticketId);
 return record('session:'+run.id,summary,[
  ['Work',who(run)],
  ['Tickets','At launch: '+sessionTicket(run.launchTicket,run.ticketWithheld.launch)+'. Now: '+sessionTicket(run.currentTicket,run.ticketWithheld.current)+'.'+(others.length?' This session also appears under '+others.join(', ')+'. When it changed ticket is not available.':'')],
  ['Last progress on this day',run.lastActivity?when(run.lastActivity.at)+(run.lastActivity.evidence==='possible'?' · file change only':' · reported by the session'):'None recorded'],
  ['Last request on this day',run.lastRequest?when(run.lastRequest)+' · a message to the session, not progress':'None recorded'],
  ['Objective',prose(run.objective)],
  ['Health','Unknown'],
 ]);
}
const LINKS={linked:['Linked','The ticket records this commit.'],inferred:['Inferred','The ticket was inferred from its recorded branch link. No one linked this commit itself.'],unassigned:['No ticket link','No ticket is known for this commit.']};
const DOUBTS={
 conflict:'More than one ticket claims it.','shared-branch':'It is also on a branch that is not linked to the ticket, so it may come from other work.',
 imported:'A linked branch contains it, but it was not made on that branch. It came from before the branch started, or through a merge, a rebase or a fast-forward.','before-link':'It was made before the ticket was linked to an existing branch.',
 'link-incomplete':'A ticket is linked to its branch, but the link does not prove when or where the work started.','evidence-incomplete':'Some tickets or Git history could not be checked, so no ticket was inferred.',
 'link-not-exact':'A ticket links a shortened commit ID, which is not enough to be sure.','message-only':'Its message names a ticket, but no link or branch confirms it.',
};
function drawCommit(commit){
 const [name,known]=LINKS[commit.association],meaning=commit.doubt?DOUBTS[commit.doubt]||known:known;
 return record('commit:'+commit.key,[node('time',clock(commit.committed)),node('code',commit.sha.slice(0,10)),node('span',prose(commit.subject)),badge(name,'is-'+commit.association)],
  [['Commit',commit.sha],['Repository',commit.repo],['Ticket',(commit.tickets.join(', ')||'No ticket')+'. '+meaning]]);
}
function drawEvent(event){
 return record('event:'+event.key,[node('time',clock(event.occurred)),node('strong',event.action?label(event.action):label(event.kind)),node('span',event.detail.state==='available'?prose(event.detail):'')],[
  ['Happened',when(event.occurred)+' '+(view.scale.offsetChanges?'':offsetOf(event.occurred))],
  ['First recorded by PA',event.observed?when(event.observed):'Unknown'],
  ['This view reads evidence up to',when(view.cutoff)],
  ['Source',SOURCES[event.source]+(event.confidence==='inferred'?' · inferred':'')],
  ['By',prose(event.actor)],
  ['Details',prose(event.detail)],
 ]);
}
function reveal(ticket){
 const key=ticket||'none';openRows.add(key);
 if(list.only!=='all'&&!view.rows.find(row=>row.ticketId===ticket)?.attention)choose('only','all');
 drawRows();
 const row=[...el('rows').querySelectorAll('[data-row]')].find(item=>item.dataset.row===key);
 row.querySelector('button').focus({preventScroll:true});row.scrollIntoView({block:'start'});
}

// ---- Controls ----
const groups={};
function choose(name,value){list[name]=value;for(const [key,button] of groups[name])button.setAttribute('aria-pressed',String(key===value));}
function choices(host,name,options,draw){
 groups[name]=options.map(([key,text])=>{const button=node('button',text);button.type='button';button.onclick=()=>{choose(name,key);if(view)draw();};el(host).append(button);return [key,button];});
 choose(name,list[name]);
}
choices('attention-sort','attention',[['severity','Severity'],['start','Start time'],['ticket','Ticket ID']],drawAttention);
choices('row-filter','only',[['all','All'],['attention','Needs attention']],drawRows);
choices('row-sort','rows',[['project','Project'],['first','First activity'],['id','Ticket ID']],drawRows);
el('attention-more').onclick=()=>{showAll=!showAll;drawAttention();};
for(const [key,name,all] of FILTERS){
 const wrap=node('div',undefined,'field'),text=node('label',name),select=node('select');
 select.id='filter-'+key;text.htmlFor=select.id;select.append(new Option(all,''));select.onchange=()=>void load();
 selects[key]=select;wrap.append(text,select);el('filters').append(wrap);
}
const clear=node('button','Clear filters');clear.type='button';clear.id='clear';clear.disabled=true;
clear.onclick=()=>{for(const select of Object.values(selects))select.value='';void load();};el('filters').append(clear);
// The field shows the asked date at once, so that the next step starts from there.
function pick(date){chosenDate=date;el('date').value=date;void load();}
const todayHere=()=>new Intl.DateTimeFormat('en-CA',{timeZone:override||detected||undefined}).format(new Date());
el('date').onchange=event=>{if(event.target.value)pick(event.target.value);};
const step=days=>{pick(new Date(Date.parse((el('date').value||todayHere())+'T00:00:00Z')+days*86400000).toISOString().slice(0,10));};
el('previous').onclick=()=>step(-1);el('next').onclick=()=>step(1);el('today').onclick=()=>pick('');
zoneSelect.onchange=()=>changeZone(zoneSelect.value);el('automatic').onclick=()=>changeZone('');
el('refresh').onclick=()=>void load();
el('skip').onclick=event=>{event.preventDefault();el('content').focus();};
const legend=el('legend');
for(const [cls,text] of [['bar is-success','Session'],['bar is-running open','Open'],['bar is-unknown endless','End time unknown'],['bar is-success carried','Started earlier'],['pin','Commit'],['pin hollow','Inferred commit']]){const item=node('span');item.append(node('i',undefined,cls),node('span',text));legend.append(item);}
setupZones();void load();
})();`;

export const ACTIVITY_CSS = `h2{margin:14px 0 6px}section>h2:first-child,.heading h2{margin:0}[hidden]{display:none!important}
aside nav a{display:block;padding:6px 8px;border-radius:4px;text-decoration:none}aside nav a[aria-current=page]{background:#285968;color:white;font-weight:650;box-shadow:inset 3px 0 #78dbd0}
.picker,.filters,.together,.heading,.choices,.legend{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center}.picker,.filters{align-items:end;margin:10px 0}.field{display:grid;gap:3px;min-width:0}.field label{font-size:.85rem;color:var(--muted)}.field .together{gap:6px}
input,select{font:inherit;color:inherit;padding:5px 7px;border:1px solid #a4b5c4;border-radius:6px;background:white;max-width:100%;min-width:0}#zone{width:245px}.filters .field{flex:1 1 135px}.filters select{width:100%}button:disabled{opacity:.5;cursor:default}
:is(input,select,button,summary,main,a):focus-visible{outline:3px solid #168b96;outline-offset:2px}
#results[aria-busy]{opacity:.55}#coverage{margin:4px 0}#coverage ul{padding-left:20px;margin:4px 0}
.tiles{display:grid;grid-template-columns:repeat(3,minmax(0,1fr)) minmax(0,1.6fr);gap:9px;margin:6px 0 10px}.tile{display:flex;flex-direction:column;gap:2px;background:white;border:1px solid var(--line);border-radius:8px;padding:10px 12px;min-width:0;overflow-wrap:anywhere}.tile strong{font-size:1.55rem;line-height:1.2}.tile .muted{font-size:.88rem}
.heading{justify-content:space-between}.heading h2{margin-right:auto}.choices{gap:0}.choices button{border-radius:0;margin-left:-1px}.choices button:first-child{border-radius:6px 0 0 6px}.choices button:last-child{border-radius:0 6px 6px 0}.choices [aria-pressed=true]{background:#dff1ef;color:#0b5357;font-weight:650;text-decoration:underline;text-underline-offset:3px}
.mark{display:inline-block;padding:0 7px;border-radius:6px;border:1px solid #cdd8e1;background:#eef3f7;font-size:.86rem;font-weight:600;color:#34495c}
.is-success{--on:#137751;--fill:#27a977}.is-running{--on:#245fb3;--fill:#4584df}.is-partial,.is-possible{--on:#8a4f00;--fill:#dc942a}.is-failed,.is-crashed{--on:#b02f33;--fill:#d95155}.is-dead,.is-unknown{--on:#4f5b66;--fill:#7b8794}.is-inferred{--on:#6b42a8}.is-earlier{--on:#0b5357}
.mark[class*=is-]{color:var(--on,#34495c);border-color:currentColor;background:white}
code{font-size:.92em;overflow-wrap:anywhere}#attention,.records{list-style:none;margin:8px 0 0;padding:0}#attention li{padding:8px 0;border-top:1px solid var(--line)}#attention p{margin-top:2px;overflow-wrap:anywhere}#attention button{padding:1px 8px}
.legend{margin:8px 0;font-size:.86rem;color:var(--muted)}.legend>span{display:inline-flex;align-items:center;gap:6px}.legend .bar{position:static;width:22px}.legend .pin{position:static;margin:0 3px}
.group{background:#eef3f7;padding:5px 8px;margin-top:8px;font-size:.92rem}.work{padding:10px 0;border-top:1px solid var(--line);scroll-margin-top:8px}.work>*+*{margin-top:5px}
.work>:is(h3,h4) button{display:flex;gap:8px;align-items:baseline;width:100%;text-align:left;border:0;padding:4px 2px;background:none;font-weight:400}.work>:is(h3,h4) button:hover{background:#f3f7fa}.work>:is(h3,h4) button strong{color:var(--teal);white-space:nowrap}.work>:is(h3,h4) button span{overflow-wrap:anywhere;min-width:0}.caret::before{content:"▸"}[aria-expanded=true]>.caret::before{content:"▾"}
.timeline{display:grid;grid-template-columns:62px minmax(0,1fr);gap:3px 8px;align-items:center;padding-right:10px;font-size:.8rem;color:var(--muted)}.hours{position:relative;height:16px}.hours span{position:absolute;transform:translateX(-50%);font-variant-numeric:tabular-nums}
.rail{position:relative;background:#f1f5f8;border:solid var(--line);border-width:0 1px}.rail i{position:absolute}.grid{top:0;bottom:0;border-left:1px solid #d3dee7}.after{top:0;bottom:0;background:repeating-linear-gradient(135deg,#dde6ed 0 3px,transparent 3px 8px);border-left:1px dashed #6c8092}
.bar{height:6px;min-width:3px;border-radius:2px;background:var(--fill)}.bar.open{background:white;border:1px dashed var(--on)}.bar.endless{background:linear-gradient(to right,var(--fill),transparent);min-width:10px}.bar.carried{border-left:4px solid #15344a;border-radius:0 2px 2px 0}
.pin{width:8px;height:8px;margin-left:-4px;transform:rotate(45deg);background:#8057bd}.pin.hollow{background:white;border:2px solid #8057bd}
.brief{padding:5px 9px;border-left:3px solid var(--teal);background:#f3f7fa}.inside{padding:8px 0 4px 14px;border-left:3px solid var(--line)}.inside :is(h4,h5){margin:10px 0 0;font-size:.95rem}
.records li{border-top:1px solid var(--line)}.records summary{padding:6px 4px;overflow-wrap:anywhere}.records summary>*{margin-right:8px}.records time{font-weight:650;font-variant-numeric:tabular-nums}.later{display:block;color:var(--muted);padding-left:16px}.records dl{display:grid;grid-template-columns:minmax(90px,170px) minmax(0,1fr);gap:4px 12px;margin:2px 0 10px 16px}.records dt{color:var(--muted)}.records dd{margin:0;overflow-wrap:anywhere}
@media(max-width:900px){.tiles{grid-template-columns:repeat(3,minmax(0,1fr))}.tile.outcomes{grid-column:1/-1}}
@media(max-width:780px){aside nav{display:flex;flex-wrap:wrap;gap:4px}}
@media(max-width:520px){.tiles{gap:6px}.tile{padding:7px}.tile strong{font-size:1.2rem}.filters .field{flex-basis:calc(50% - 10px)}#zone{width:100%}.heading h2{width:100%}.timeline{grid-template-columns:54px minmax(0,1fr);gap:3px 6px}.inside{padding-left:7px}.records dl{grid-template-columns:minmax(0,1fr);margin-left:8px}.records dt{margin-top:4px}}
@media(prefers-reduced-motion:no-preference){#results{transition:opacity .15s}}`;
