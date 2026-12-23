/** The Daily activity page. It draws an ActivityDayView from pa-core and counts
 * nothing itself: sorting, the list filter and disclosures are the only state it
 * owns. It loads the project dashboard's style first and then sets its own look,
 * which follows the approved PAP-453 mockup. It does not share that page's script. */

export const ACTIVITY_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>PA Platform — Daily activity</title><link rel="stylesheet" href="/projects.css"><link rel="stylesheet" href="/activity.css"><script src="/activity.js" defer></script></head><body>
<a class="skip" id="skip" href="#content">Skip to content</a><div class="layout"><aside aria-label="Dashboard navigation">
<div class="brand"><span class="logo" data-icon="pulse"></span>PA Platform<button type="button" id="menu" aria-expanded="false" aria-controls="nav" aria-label="Navigation" data-icon="menu"></button></div>
<div id="nav"><nav aria-label="Dashboard views"><a href="/" data-icon="grid">Overview · All projects</a><a href="/#daily" data-icon="calendar">Daily Facts</a><a href="/activity" aria-current="page" data-icon="pulse">Daily activity</a></nav>
<div id="projects-box" hidden><h2 class="caps" id="projects-title">Projects on this day</h2><div id="projects" role="group" aria-labelledby="projects-title"></div></div></div>
<div class="foot"><p data-icon="lock">Local only</p><p>May display sensitive data. Do not proxy, forward, or share.</p></div></aside>
<main tabindex="-1" id="content"><div class="bar crumb"><div class="crumbs"><a href="/">Projects</a><span data-icon="right"></span>Daily activity</div><p id="status" role="status" aria-live="polite" class="sr-only"></p></div>
<div class="bar title"><h1>Daily activity</h1><button type="button" id="refresh" data-icon="refresh">Refresh</button></div>
<noscript>This page requires JavaScript.</noscript>
<section aria-label="Day and filters">
<div class="scope"><div class="field"><label for="date">Date</label><div class="dates"><button type="button" id="previous" aria-label="Previous day" data-icon="left"></button><input type="date" id="date"><button type="button" id="next" aria-label="Next day" data-icon="right"></button><button type="button" id="today">Today</button></div></div>
<div class="field zone"><label for="zone">Time zone</label><select id="zone"></select></div>
<div class="field grow" id="primary-filter"></div>
<button type="button" id="more" aria-expanded="false" aria-controls="refine" data-icon="filter"><span id="more-text">Filters</span></button><button type="button" id="clear" class="flat" disabled>Clear filters</button></div>
<div class="refine" role="group" aria-label="More filters for the whole page" id="refine" hidden></div>
<div class="notice" data-icon="clock"><strong id="day"></strong><span id="cutoff"></span><span><span id="zone-note"></span> <button type="button" class="flat" id="automatic" hidden>Reset to automatic</button></span><div id="coverage"></div></div>
</section>
<p id="problem" role="alert" class="panel" hidden></p>
<div id="results" hidden>
<section class="panel" aria-label="Daily totals"><h2 class="sr-only">Totals</h2><div id="totals"></div></section>
<section class="panel" aria-labelledby="attention-title"><div class="bar heading"><div class="named"><span class="warning" data-icon="alert"></span><h2 id="attention-title" tabindex="-1">Needs attention</h2><span class="count" id="attention-count"></span></div><div class="choices" role="group" aria-label="Sort needs attention" id="attention-sort"></div></div><ul id="attention"></ul><div class="strip" id="attention-strip"><button type="button" class="flat" id="attention-more" aria-controls="attention"></button></div></section>
<section aria-labelledby="rows-title"><div class="bar list-title"><div class="named"><h2 id="rows-title">Ticket activity</h2><span class="count" id="row-count"></span></div><div class="cluster"><div class="choices" role="group" aria-label="Show in this list" id="row-filter"></div><div class="choices" role="group" aria-label="Sort tickets" id="row-sort"></div></div></div>
<div class="panel"><p class="basis" id="overlap" hidden></p><p class="basis" id="clock-change" hidden></p><div class="bar legend"><div class="cluster" id="legend"></div><span id="hours"></span></div><div id="rows"></div></div></section>
</div>
<footer><p class="narrow-only">Local only. May display sensitive data. Do not proxy, forward, or share.</p><details><summary>What this page cannot show yet</summary><ul>
<li>Process health. Only the recorded status is shown, and a long run is never proof of a fault.</li>
<li>Which session is the current one, and links to related tickets.</li>
<li>When a session changed ticket, and links between parent, review and resumed sessions.</li>
</ul></details></footer>
</main></div></body></html>`;

export const ACTIVITY_SCRIPT = String.raw`(() => {
'use strict';
const el=id=>document.getElementById(id);
const node=(type,text,cls)=>{const n=document.createElement(type);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;};
const PATHS={pulse:'M2 12h5l3-9 4 18 3-9h5',menu:'M3 5h18M3 12h18M3 19h18',grid:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',calendar:'M3 5h18v16H3zM7 3v4M17 3v4M3 10h18M7 14h2m3 0h2m3 0h1M7 17h2m3 0h2',folder:'M3 5h6l2 2h10v12H3zM3 10h18',lock:'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3',left:'m15 6-6 6 6 6',right:'m9 6 6 6-6 6',filter:'M3 7h4m4 0h10M3 17h10m4 0h4M7 5h4v4H7zM13 15h4v4h-4z',clock:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l4 2',alert:'M12 3 2 20h20zM12 9v4m0 3v.5',refresh:'M20 11a8 8 0 1 0-2 6M20 4v7h-7',
 ticket:'M3 5h18v5a2 2 0 0 0 0 4v5H3v-5a2 2 0 0 0 0-4zM15 6v2m0 3v2m0 3v2',commit:'M2 12h5m10 0h5M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0',layers:'M2 7 12 2l10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5',
 success:'m5 12 5 5L20 6',failed:'M6 6l12 12M6 18 18 6',partial:'M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0M12 4v16m3-14v12m2-10v8',running:'M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0M12 8v4l3 1',crashed:'M13 2 5 14h6l-1 8 9-13h-7z',dead:'M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0M7 7l10 10',unknown:'M8 9a4 4 0 1 1 6 3c-1.500 1-2 1.500-2 3m0 4v.5'};
function icon(name,cls){
 const make=type=>document.createElementNS('http://www.w3.org/2000/svg',type),svg=make('svg'),path=make('path');
 svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');if(cls)svg.setAttribute('class',cls);
 path.setAttribute('d',PATHS[name]);svg.append(path);return svg;
}
for(const host of document.querySelectorAll('[data-icon]'))host.prepend(icon(host.dataset.icon));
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
const FIRST_ATTENTION=3;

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
 const zone=override||detected,reset=el('automatic');
 el('zone-note').textContent=!zone?'This browser did not report a time zone. Choose one to load the day.'
  :!override?'Zone from this browser'
  :saved?'Zone chosen here and saved for this address':'Zone chosen here, but this browser did not save the choice';
 if(!override&&document.activeElement===reset)zoneSelect.focus();
 reset.hidden=!override;
}

// ---- Loading: one request at a time, and only the latest selection is shown ----
const results=el('results'),selects={};
function say(text,loading=false){const status=el('status');status.textContent=text;status.classList.toggle('sr-only',!loading);el('problem').hidden=true;el('problem').textContent='';}
function problem(text){say('');el('problem').textContent=text;el('problem').hidden=false;}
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
 el('coverage').replaceChildren();drawProjects([]);
}
async function load(){
 revision++;zoneNote();controls();
 if(!(override||detected)){
  clearDay();el('date').value=chosenDate;
  problem('Choose a time zone to load the day.');return;
 }
 say('Loading activity…',true);
 if(view)el('status').append(node('span',' The previous selection stays below until it is ready.','sr-only'));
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
   problem(error.name==='TimeoutError'?'Loading took too long. Use Refresh to try again.'
    :PROBLEMS[error.message]||'The activity for this day could not be read. Use Refresh to try again.');
  }
 }while(run!==revision&&(override||detected));
 results.removeAttribute('aria-busy');running=false;
}

// ---- Words ----
const longDate=new Intl.DateTimeFormat('en-GB',{timeZone:'UTC',weekday:'short',day:'numeric',month:'short',year:'numeric'});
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
function amount(count){
 const box=node('strong',undefined,'num');
 if(count.state==='partial')box.append(node('small','At least'),' ');
 box.append(count.value===null?count.state==='unknown'?'Unknown':'—':String(count.value));
 if(count.state==='unknown')box.classList.add('word');
 return box;
}
function phrase(count,one){
 return count.state==='known'?plural(count.value,one):count.state==='partial'?'at least '+plural(count.value,one)
  :count.state==='unknown'?'number of '+one+'s unknown':'— '+one+'s not applicable';
}
const why=count=>count.state==='known'?'':[...new Set(count.reasons)].map(reason=>REASONS[reason]||'Some evidence is missing.').join(' ');
const ticketName=id=>id===null||id===undefined?'No ticket':id;
const sessionTicket=(id,withheld)=>id===null&&withheld?'Ticket withheld':ticketName(id);
const role=run=>[run.team?label(run.team):'Team unknown',RUNTIMES[run.runtime]||run.runtime||'runtime unknown',run.mode||'mode unknown'].join(' · ');
const place=run=>run.repo||'repository unknown';
const label=value=>{const words=value.replaceAll('-',' ');return words[0].toUpperCase()+words.slice(1);};
const badge=(text,cls)=>node('span',text,'pill'+(cls?' '+cls:''));
function outcomeBadge(outcome){const item=badge(OUTCOMES[outcome],'is-'+outcome);item.prepend(icon(outcome));return item;}
/** Text with its numbers in bold. */
function counted(text){const box=node('span');for(const part of (text[0].toUpperCase()+text.slice(1)).split(/(\d+)/))if(part)box.append(/^\d/.test(part)?node('b',part):part);return box;}
const elapsed=run=>run.elapsedMs===null?'Duration unknown':duration(run.elapsedMs)+(run.end.state==='open'?' since start':' elapsed');
function endText(run){
 if(run.end.state==='ended')return 'Ended '+when(run.end.at);
 if(run.end.state==='open')return view.until.at===view.scale.end.at?'Open at day end':'Recorded open';
 return 'End time unknown'+(run.end.settled?', PA closed the record at '+when(run.end.settled):'');
}
function timing(run){
 const box=node('span',undefined,'timing');
 if(run.started)box.append(node('span',run.earlier?'Started earlier, ':'Started ','sr-only'));
 box.append(node('time',run.started?when(run.started):'Start time unknown'),node('small',endText(run)));return box;
}
const laterText=run=>'Later evidence: '+(run.later.kind==='exit'?'ended ':'PA closed the record ')+when(run.later.at)+', recorded as '+OUTCOMES[run.later.outcome].toLowerCase()+'. Not counted in this day.';

// ---- Drawing ----
function show(next){
 view=next;
 records={sessions:new Map(next.sessions.map(run=>[run.id,run])),commits:new Map(next.commits.map(item=>[item.key,item])),events:new Map(next.events.map(item=>[item.key,item]))};
 el('date').value=next.date;results.hidden=false;
 drawDay();drawProjects(next.choices.project);drawFilters();drawTotals();drawAttention();drawRows();
 const {tickets,sessions,commits}=next.totals;
 say('Showing '+[phrase(tickets,'ticket'),phrase(sessions.count,'session'),phrase(commits.count,'commit')].join(', ')+'. '+plural(next.attention.length,'session')+' need'+(next.attention.length===1?'s':'')+' attention.');
}
function drawDay(){
 const {scale}=view,whole=view.until.at===scale.end.at,offsets=offsetOf(scale.start)+(scale.offsetChanges?', then '+offsetOf(scale.end):'');
 el('day').textContent=calendar(longDate,view.date)+' · '+view.timezone+' · '+offsets;el('hours').textContent='Local hours · '+offsets;
 el('cutoff').textContent=whole?'Ages at day end · Evidence up to '+when(view.cutoff):'Evidence up to '+when(view.cutoff);
 const gaps=view.coverage.filter(source=>source.state!=='complete').length,box=node('details',undefined,gaps?'warning':''),items=node('ul');
 box.append(node('summary',gaps?'Coverage: '+gaps+' of '+view.coverage.length+' sources incomplete':'Coverage: all '+view.coverage.length+' sources complete'));
 const read=new Intl.DateTimeFormat('en-GB',{timeZone:view.timezone,day:'numeric',month:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
 for(const source of view.coverage)items.append(node('li',SOURCES[source.source]+': '+source.state+'. '+source.reasons.map(reason=>REASONS[reason]||'Some evidence is missing.').join(' ')+' Read '+read.format(new Date(source.readAt))+'.'));
 const {undated,endUnknown}=view.omitted;
 if(undated)items.append(node('li',plural(undated,'record')+' without a time could not be placed in any day.'));
 if(endUnknown)items.append(node('li',plural(endUnknown,'earlier session')+' closed by PA on this day without a real end time. Not counted.'));
 box.open=el('coverage').firstChild?.open===true;box.append(items);el('coverage').replaceChildren(box);
}
/** Shortcuts for the projects that this day contains. */
function drawProjects(names){
 const host=el('projects'),held=document.activeElement?.dataset?.project;
 el('projects-box').hidden=!names.length;
 host.replaceChildren(...names.map(name=>{
  const button=node('button',name);button.type='button';button.dataset.project=name;button.prepend(icon('folder'));
  button.onclick=()=>{selects.project.value=selects.project.value===name?'':name;menu(false);void load();};
  if(name===held)queueMicrotask(()=>button.focus({preventScroll:true}));
  return button;
 }));
 controls();
}
/** State of the controls that depends on the current choices, not on the loaded day. */
function controls(){
 const extra=FILTERS.slice(1).filter(([key])=>selects[key].value).length,today=todayHere();
 el('more-text').textContent='Filters'+(extra?' ('+extra+')':'');el('more').classList.toggle('is-active',extra>0);
 el('clear').disabled=!extra&&!selects.project.value;
 el('next').disabled=(el('date').value||today)>=today;
 for(const button of el('projects').children)button.setAttribute('aria-pressed',String(button.dataset.project===selects.project.value));
}
function drawFilters(){
 for(const [key,,all] of FILTERS){
  const select=selects[key],value=select.value,options=key==='outcome'?Object.keys(OUTCOMES):view.choices[key];
  const name=option=>key==='ticket'&&option==='none'?'No ticket':key==='outcome'?OUTCOMES[option]:key==='runtime'?RUNTIMES[option]||option:option;
  // Keep a choice that this day does not contain, so that it stays visible and removable.
  select.replaceChildren(new Option(all,''),...[...new Set([...options,...(value?[value]:[])])].map(option=>new Option(name(option),option)));
  select.value=value;
 }
 controls();
}
function drawTotals(){
 const {tickets,commits,sessions,inSeveralRows}=view.totals,strip=node('div',undefined,'stats');
 const stat=(name,picture,count,...notes)=>{
  const box=node('div',undefined,'stat'),title=node('span',name,'label'),text=notes.filter(Boolean).join(' · ');
  box.dataset.total=name.toLowerCase();title.prepend(icon(picture));box.append(title,amount(count));
  if(text)box.append(node('span',text,'small'));
  if(why(count))box.append(node('span',why(count),'small warning'));
  strip.append(box);
 };
 const loose=view.rows.find(row=>row.ticketId===null)?.sessions.count,repos=new Set(view.commits.map(commit=>commit.repo)).size;
 stat('Tickets','ticket',tickets,loose?.value?(loose.state==='partial'?'at least ':'')+plural(loose.value,'unticketed run'):'');
 stat('Commits','commit',commits.count,...(commits.count.value===null?[]:[commits.inferred+' inferred',repos?plural(repos,'repo'):'']));
 stat('Sessions','layers',sessions.count,...(sessions.count.value===null?[]:[sessions.earlier+' earlier',sessions.possible+' possible']));
 const box=node('div',undefined,'stat outcomes'),head=node('div',undefined,'bar'),shares=node('div',undefined,'spectrum'),key=node('div',undefined,'key');
 box.dataset.total='outcomes';shares.setAttribute('aria-hidden','true');
 head.append(node('span','Session outcomes','label'),node('span','Through '+(view.until.at===view.scale.end.at?'day end':clock(view.until))+(sessions.count.state==='partial'?', some evidence missing':''),'small'));
 for(const outcome of Object.keys(OUTCOMES)){
  const number=sessions.outcomes[outcome];if(!number)continue;
  const share=node('i',undefined,'is-'+outcome),item=node('span',undefined,'is-'+outcome);
  share.style.flexGrow=number;shares.append(share);item.append(node('i',undefined,'dot'),node('b',String(number)),' '+OUTCOMES[outcome]);key.append(item);
 }
 if(!key.children.length)key.append(node('span',sessions.count.state==='known'?'No sessions':'Unknown'));
 box.append(head,shares,key);strip.append(box);el('totals').replaceChildren(strip);
 el('overlap').hidden=!inSeveralRows;
 el('overlap').textContent=inSeveralRows?plural(inSeveralRows,'record')+' appear'+(inSeveralRows===1?'s':'')+' under more than one ticket. The totals count each once, so ticket rows can add up to more.':'';
}
function outcomeCounts(outcomes){
 const box=node('span',undefined,'mini');
 for(const key of Object.keys(OUTCOMES))if(outcomes[key]){const item=node('span',undefined,'is-'+key);item.title=OUTCOMES[key];item.append(icon(key),String(outcomes[key]),node('span',' '+OUTCOMES[key].toLowerCase(),'sr-only'));box.append(item);}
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
  const item=node('li',undefined,'issue'),links=node('span',undefined,'links'),result=node('span',undefined,'result'),words=node('span',undefined,'words');item.dataset.session=run.id;
  for(const ticket of run.tickets.length?run.tickets:[null]){
   if(!view.rows.some(row=>row.ticketId===ticket))continue;
   const open=node('button',ticketName(ticket),'flat id');open.type='button';open.setAttribute('aria-label','Open '+ticketName(ticket)+' in the ticket list');
   open.onclick=event=>{event.stopPropagation();reveal(ticket);};links.append(open);
  }
  result.append(outcomeBadge(run.outcome),node('code',run.id));
  words.append(node('span',ATTENTION[reason](run)+(reason==='long-running'||run.elapsedMs===null?'':' '+elapsed(run)[0].toUpperCase()+elapsed(run).slice(1)+'.')),node('small',role(run)+' · '+place(run)));
  item.append(links,result,timing(run),words,icon('right','chevron'));
  item.onclick=()=>{if(getSelection().isCollapsed)links.querySelector('button')?.click();};
  return item;
 }));
 const {state}=view.totals.sessions.count;
 el('attention-count').textContent=state==='unknown'?'Unknown':(state==='partial'?'At least ':'')+items.length;
 if(!items.length)host.append(node('li',state==='known'?'No session needs attention in this selection.':'No session in the available evidence needs attention.','empty'));
 el('attention-strip').hidden=items.length<=FIRST_ATTENTION;more.setAttribute('aria-expanded',String(showAll));
 more.textContent=showAll?'Show first '+FIRST_ATTENTION+' ↑':'Show all '+items.length+' sessions ↓';
}
function drawRows(){
 const host=el('rows'),held=document.activeElement?.closest?.('[data-row]')?.dataset.row;
 const rows=view.rows.filter(row=>list.only==='all'||row.attention),ids=(a,b)=>natural(a.ticketId||'',b.ticketId||'');
 const orders={project:(a,b)=>!a.project-!b.project||natural(a.project||'',b.project||'')||ids(a,b),first:(a,b)=>Date.parse(a.first.at)-Date.parse(b.first.at)||ids(a,b),id:ids};
 rows.sort((a,b)=>(a.ticketId===null)-(b.ticketId===null)||orders[list.rows](a,b));
 const grouped=list.rows==='project';let group;
 el('row-count').textContent=plural(rows.length,'row');host.replaceChildren();
 for(const row of rows){
  const name=row.ticketId===null?'No project recorded':row.project||'Project unknown';
  if(grouped&&name!==group){const title=node('h3',group=name,'group');title.prepend(icon('folder'));host.append(title);}
  host.append(drawRow(row,grouped?'h4':'h3'));
 }
 if(!rows.length)host.append(node('p',view.rows.length?'No ticket in this selection needs attention.':view.totals.tickets.state==='known'?'No activity was recorded for this selection.':'No activity was found, but some sources are incomplete.','empty'));
 if(held!==undefined)[...host.querySelectorAll('[data-row]')].find(item=>item.dataset.row===held)?.querySelector('button')?.focus();
 const change=el('clock-change'),{scale}=view;change.hidden=!scale.offsetChanges;
 if(scale.offsetChanges){
  const twice=scale.ticks.filter((tick,index)=>scale.ticks.findIndex(other=>other.time===tick.time)<index).map(tick=>tick.time);
  change.textContent='The clocks change on this day, so it has '+scale.hours+' hours. '+(twice.length?twice.join(', ')+' occurs twice. ':'')+'Times show their UTC offset.';
 }
}
function drawRow(row,heading){
 const hidden=row.ticketId===null&&row.sessions.ids.some(id=>{const {launch,current}=records.sessions.get(id).ticketWithheld;return launch||current;});
 const box=node('article',undefined,'work'),head=node('div',undefined,'work-head'),key=row.ticketId||'none',details=node('div',undefined,'inside'),toggle=node('button',undefined,'toggle'),title=node(heading),subject=node('div',undefined,'subject');
 box.dataset.row=key;details.id='detail-'+key;
 toggle.type='button';toggle.setAttribute('aria-controls',details.id);
 toggle.append(node('span',ticketName(row.ticketId),'id'),' ');
 if(row.ticketId!==null)toggle.append(node('span',row.status?label(row.status):'Status unknown','token'),' ');
 toggle.append(node('span',row.ticketId===null?hidden?'Work with no recorded ticket, or with one that is withheld':'Work with no recorded ticket':prose(row.title),'ticket-title'));
 title.append(toggle);
 const facts=node('p',undefined,'small');
 if(row.sessions.earlier)facts.append(node('b','↤ '+row.sessions.earlier+' earlier','carry'),' · ');
 if(row.ticketId!==null)facts.append(row.statusObserved?'Status at '+when(row.statusObserved):'Status date unknown',' · ');
 facts.append(node('span','First activity '+when(row.first)));
 subject.append(title,facts);
 const counts=node('div',undefined,'counts'),line=(text,note)=>{const item=counted(text);if(note)item.append(node('span',' · '+note,'small'));counts.append(item);};counts.dataset.counts='';
 line(phrase(row.sessions.count,'session'),row.sessions.possible?row.sessions.possible+' possible':'');
 const outcomes=outcomeCounts(row.sessions.outcomes);if(outcomes)counts.append(outcomes);
 line(phrase(row.commits.count,'commit'),row.commits.inferred?row.commits.inferred+' inferred':'');
 if(row.events.length)counts.append(node('span',plural(row.events.length,'ticket or delivery record'),'records-count'));
 const fill=()=>{const open=openRows.has(key);toggle.setAttribute('aria-expanded',String(open));box.classList.toggle('is-open',open);details.hidden=!open;details.replaceChildren(...(open?drawDetails(row):[]));};
 // The whole row reacts to a pointer. The button inside it is the keyboard control.
 head.onclick=event=>{if(!event.target.closest('button')&&!getSelection().isCollapsed)return;if(!openRows.delete(key))openRows.add(key);fill();};
 fill();
 head.append(icon('right','chevron'),subject,row.sessions.ids.length||row.commits.keys.length?drawTimeline(row):drawEvents(row),counts);
 box.append(head,details);
 return box;
}
function drawEvents(row){
 const items=row.events.map(key=>records.events.get(key)),first=items.slice(0,3),box=node('div',undefined,'brief');
 box.append(node('b',plural(items.length,'record')+' without a session or commit'),node('span',first.map(event=>clock(event.occurred)+' '+(event.action||label(event.kind))).join(' · ')+(items.length>3?' · and '+(items.length-3)+' more':''),'small'));
 return box;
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
   lanes[lane]=to;item.style.top=5+lane*step+'px';rail.append(item);
  }
  rail.style.height=Math.max(16,lanes.length*step+7)+'px';return rail;
 };
 const bars=row.sessions.ids.map(id=>{
  const run=records.sessions.get(id),{from,to}=run.span,item=place(node('i',undefined,'bar-mark is-'+run.outcome+(run.end.state==='open'?' open':run.end.state==='unknown'?' endless':'')+(run.earlier?' carried':'')),from,to);
  item.dataset.id=id;item.title=id+' · '+OUTCOMES[run.outcome]+' · '+(run.started?when(run.started):'start unknown')+' · '+endText(run);return {item,from,to};
 });
 const pins=row.commits.keys.map(key=>{
  const commit=records.commits.get(key),item=place(node('i',undefined,'pin'+(commit.association==='inferred'?' hollow':'')),commit.fraction);
  item.dataset.id=key;item.title=commit.sha.slice(0,10)+' · '+clock(commit.committed);return {item,from:commit.fraction,to:commit.fraction};
 });
 const sessions=node('span','Sessions');if(row.sessions.earlier)sessions.prepend(node('b','↤ ','carry'));
 box.append(node('span'),hours,sessions,track(bars,.018,8),node('span','Commits'),track(pins,.045,10));
 return box;
}
function drawDetails(row){
 const runs=row.sessions.ids.map(id=>records.sessions.get(id)),parts=[],heading=list.rows==='project'?'h5':'h4';
 const block=(title,groups,empty,note)=>{
  const box=node('section',undefined,'sub');box.append(node(heading,title));
  for(const [name,items] of groups)if(items.length){const listing=node('ul',undefined,'records');listing.append(...items);if(name)box.append(node('p',name+' · '+items.length,'group'));box.append(listing);}
  if(!groups.some(([,items])=>items.length))box.append(node('p',empty,'empty'));else if(note)box.append(node('p',note,'empty'));
  parts.push(box);
 };
 if(row.ticketId!==null)parts.push(node('p',prose(row.title),'full-title'),node('p',(row.project||'Project unknown')+(row.statusObserved?' · Status observed '+when(row.statusObserved):''),'small'));
 const sessions=row.sessions.count,commits=row.commits.count,number=count=>(count.state==='partial'?'At least ':'')+(count.value===null?count.state==='unknown'?'Unknown':'—':count.value);
 block('Sessions · '+number(sessions),[['Started earlier',runs.filter(run=>run.earlier).map(run=>drawSession(run,row))],['Started '+calendar(shortDate,view.date),runs.filter(run=>!run.earlier).map(run=>drawSession(run,row))]],sessions.state==='known'?'No sessions on this day.':why(sessions));
 block('Commits · '+number(commits)+(row.commits.inferred?' · '+row.commits.inferred+' inferred':''),[['',row.commits.keys.map(key=>drawCommit(records.commits.get(key)))]],commits.state==='known'?'No commits on this day.':(commits.state==='inapplicable'?'Not applicable with this filter. ':'')+why(commits),commits.state==='partial'?why(commits):'');
 if(row.events.length)block('Ticket and delivery records · '+row.events.length,[['',row.events.map(key=>drawEvent(records.events.get(key)))]]);
 return parts;
}
function record(key,summary,facts){
 const item=node('li'),box=node('details'),head=node('summary'),more=node('dl');
 item.dataset.record=key;item.className='is-'+key.split(':')[0]+'-record';head.append(...summary,icon('right','chevron'));
 for(const [name,value] of facts)more.append(node('dt',name),node('dd',value));
 box.open=openRecords.has(key);box.ontoggle=()=>{if(box.open)openRecords.add(key);else openRecords.delete(key);};
 box.append(head,more);item.append(box);return item;
}
function drawSession(run,row){
 const result=node('span',undefined,'result'),words=node('span',undefined,'words'),more=node('small',elapsed(run)+' · '+place(run));
 result.append(outcomeBadge(run.outcome),node('code',run.id));words.append(node('span',role(run)),more);
 if(run.possible)more.append(' ',badge('Possible activity','is-possible'));
 if(run.later)words.append(node('small',laterText(run)));
 const others=run.tickets.filter(id=>id!==row.ticketId);
 return record('session:'+run.id,[result,timing(run),words],[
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
 const words=node('span',undefined,'words');words.append(node('span',prose(commit.subject)),node('small',commit.repo));
 const [name,known]=LINKS[commit.association],meaning=commit.doubt?DOUBTS[commit.doubt]||known:known;
 return record('commit:'+commit.key,[node('time',clock(commit.committed)),node('code',commit.sha.slice(0,7),'id'),words,badge(name,'is-'+commit.association)],
  [['Commit',commit.sha],['Repository',commit.repo],['Ticket',(commit.tickets.join(', ')||'No ticket')+'. '+meaning]]);
}
function drawEvent(event){
 const words=node('span',undefined,'words');words.append(node('b',event.action?label(event.action):label(event.kind)));if(event.detail.state==='available')words.append(node('small',prose(event.detail)));
 return record('event:'+event.key,[node('time',clock(event.occurred)),words],[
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
choices('row-sort','rows',[['project','Project'],['id','Ticket ID'],['first','First activity']],drawRows);
el('attention-more').onclick=()=>{showAll=!showAll;drawAttention();if(!showAll)el('attention-title').scrollIntoView({block:'nearest'});};
for(const [key,name,all] of FILTERS){
 const wrap=key==='project'?el('primary-filter'):node('div',undefined,'field'),text=node('label',name),select=node('select');
 select.id='filter-'+key;text.htmlFor=select.id;select.append(new Option(all,''));select.onchange=()=>void load();
 selects[key]=select;wrap.append(text,select);if(key!=='project')el('refine').append(wrap);
}
el('clear').onclick=()=>{for(const select of Object.values(selects))select.value='';void load();};
function disclose(button,panel,open){el(button).setAttribute('aria-expanded',String(open));el(panel).hidden=!open;}
el('more').onclick=()=>disclose('more','refine',el('refine').hidden);
// The menu button exists only on narrow screens. Wide screens always show the navigation.
function menu(open){el('menu').setAttribute('aria-expanded',String(open));el('nav').classList.toggle('is-shown',open);}
el('menu').onclick=()=>menu(!el('nav').classList.contains('is-shown'));
// The field shows the asked date at once, so that the next step starts from there.
function pick(date){chosenDate=date;el('date').value=date;void load();}
const todayHere=()=>new Intl.DateTimeFormat('en-CA',{timeZone:override||detected||undefined}).format(new Date());
el('date').onchange=event=>{if(event.target.value)pick(event.target.value);};
const step=days=>{pick(new Date(Date.parse((el('date').value||todayHere())+'T00:00:00Z')+days*86400000).toISOString().slice(0,10));};
el('previous').onclick=()=>step(-1);el('next').onclick=()=>step(1);el('today').onclick=()=>pick('');
zoneSelect.onchange=()=>changeZone(zoneSelect.value);el('automatic').onclick=()=>changeZone('');
el('refresh').onclick=()=>void load();
el('skip').onclick=event=>{event.preventDefault();el('content').focus();};
for(const [cls,text] of [['bar-mark is-success','Session'],['bar-mark is-running open','Open at cutoff'],['bar-mark is-unknown endless','End time unknown'],['','Earlier start'],['pin','Commit'],['pin hollow','Inferred commit']]){const item=node('span');item.append(cls?node('i',undefined,cls):node('b','↤','carry'),text);el('legend').append(item);}
setupZones();void load();
})();`;

export const ACTIVITY_CSS = `:root{color-scheme:light;--ink:#203548;--mut:#50667a;--muted:#50667a;--teal:#096e73;--tint:#e5f4f3;--navy:#15344a;--line:#dce5ed;--bg:#f1f5f8;--panel:#fff;--soft:#f6f9fb;--green:#27a977;--gold:#eca437;--red:#d95155;--blue:#4584df;--grey:#7b8794;--violet:#8057bd;--on-green:#137751;--on-gold:#935500;--on-red:#ba3a3d;--on-blue:#245fb3;--on-grey:#4f5b66;background:var(--bg);color:var(--ink);font:14px/1.45 system-ui,sans-serif}
[hidden]{display:none!important}h1{font-size:28px;line-height:1.2;letter-spacing:-.8px;margin:0}h2{font-size:17px;letter-spacing:-.25px}h3,h4,h5{font-size:14px;margin:0}small,.small{font-size:12px;color:var(--mut);font-weight:450}strong,b{font-weight:650}ul{margin:0;padding:0;list-style:none}
svg{flex:none;vertical-align:middle;width:17px;height:17px;stroke:currentColor;fill:none;stroke-linecap:round;stroke-linejoin:round;stroke-width:1.75}code,time,.id,.hours{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;font-variant-numeric:tabular-nums}code{overflow-wrap:anywhere}.id{font-weight:650;color:var(--teal);font-size:13px}
button,input,select{font:inherit;color:inherit;border:1px solid var(--line);background:var(--panel);border-radius:6px;padding:6px 10px;min-height:34px;min-width:0;max-width:100%}button{display:inline-flex;align-items:center;justify-content:center;gap:6px;font-weight:550}button:hover:enabled,select:hover{border-color:var(--teal);background:var(--soft)}button:disabled{cursor:default;opacity:.48}
button.flat{border:0;padding:3px;min-height:24px;color:var(--teal);background:none}button.flat:hover:enabled{background:none;text-decoration:underline}:is(a,button,input,select,summary,main,h2):focus-visible{outline:3px solid #308cec;outline-offset:2px}
.skip{background:var(--panel)}.bar,.cluster,.named{display:flex;align-items:center;gap:9px}.bar{justify-content:space-between;flex-wrap:wrap}.cluster{flex-wrap:wrap}.warning{color:var(--on-gold)}.carry{color:var(--teal)}
.layout{grid-template-columns:234px minmax(0,1fr)}aside{background:var(--navy);color:#ebf5ff;padding:22px 13px;display:flex;flex-direction:column;gap:5px}.brand{display:flex;align-items:center;gap:9px;margin:0;padding:0 10px 22px;font-size:19px;letter-spacing:-.5px}.logo{display:grid;place-items:center;width:30px;height:30px;border-radius:8px;background:#78dbd0}aside .logo svg{color:#15344a;width:22px;height:22px;stroke-width:2.2}
aside svg{color:#b5cada}aside nav{display:grid;gap:1px}aside nav a,#projects button{display:flex;align-items:center;justify-content:flex-start;gap:10px;width:100%;min-height:38px;padding:9px 11px;border:0;border-radius:6px;background:none;color:inherit;font-size:13px;font-weight:500;line-height:1.4;text-align:left;text-decoration:none;overflow-wrap:anywhere}#projects button{padding:8px 9px;min-height:36px}#projects svg{width:15px}
aside nav a:hover,#projects button:hover:enabled,aside [aria-current=page],#projects [aria-pressed=true]{background:#285968;color:white}aside [aria-current=page],#projects [aria-pressed=true]{box-shadow:inset 3px 0 #78dbd0}aside [aria-current=page] svg{color:#8ae2d5}aside .caps{margin:23px 10px 7px;color:#abc2d4;font-size:11px;font-weight:700;letter-spacing:1.1px;text-transform:uppercase}.foot{margin-top:auto;padding:24px 10px 4px;font-size:12px;color:#c5d9e6}.foot svg{margin-right:9px}.foot p+p{margin-top:3px}#menu{display:none}
main{max-width:1510px;padding:19px clamp(16px,2.4vw,38px) 32px}.crumb{min-height:22px;margin-bottom:8px;font-size:12px;color:var(--mut)}.crumbs{display:flex;align-items:center;gap:9px}.crumbs a{color:inherit;text-decoration:none}.crumbs a:hover{text-decoration:underline}.crumbs svg{width:14px}#status:not(.sr-only){margin:0;padding:3px 7px;border-radius:5px;background:var(--tint);color:var(--teal);font-weight:600;line-height:1.35}.title{margin-bottom:16px}#refresh{border-color:transparent;background:var(--tint);color:var(--teal);font-size:13px}#refresh:hover{border-color:var(--teal)}#refresh svg{width:15px}
.scope{display:flex;flex-wrap:wrap;align-items:flex-end;gap:10px;margin-bottom:11px}.field{display:grid;gap:4px;min-width:0}.field label{color:var(--mut);font-size:12px;font-weight:550}.scope :is(button,input,select),.refine select{min-height:37px;font-size:13px;font-weight:500;width:100%}.scope button{width:auto;font-weight:550}.dates{display:flex;gap:4px}.dates input{width:132px}.dates button{padding:6px}.dates #today{padding:6px 10px}.zone{width:240px}.grow{flex:1;min-width:150px;max-width:320px}#clear{min-height:37px}
#more[aria-expanded=true],#more.is-active,.choices [aria-pressed=true]{background:var(--tint);border-color:color-mix(in srgb,var(--teal) 42%,var(--line));color:var(--teal)}.refine{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px;margin:13px 0}
.notice{position:relative;display:flex;flex-wrap:wrap;gap:0 7px;margin:0 0 13px;padding-left:22px;font-size:12px;line-height:1.6;color:var(--mut)}.notice>svg{position:absolute;left:0;top:2px;width:15px}.notice>*{min-width:0;overflow-wrap:anywhere}.notice>:is(strong,span):not(:empty)::after{content:"·";margin-left:7px}.notice>#day:empty~span::after{content:none}.notice button.flat{padding:0 2px;min-height:0;font-size:12px}#coverage{display:flex}#coverage:has([open]){flex-basis:100%}#coverage .warning summary{color:var(--on-gold);font-weight:600}#coverage ul{padding:2px 0 4px 18px;list-style:disc;color:var(--mut)}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:9px;box-shadow:0 1px 2px #17384b05;margin:0 0 15px;padding:0;overflow:hidden}.panel>*+*{margin-top:0}#problem{padding:14px 16px;border-left:3px solid var(--gold)}#results{transition:opacity .15s}#results[aria-busy]{opacity:.55}
.stats{display:grid;grid-template-columns:.92fr 1.07fr 1.15fr 2.85fr;padding:15px 0}.stat{display:flex;flex-direction:column;gap:4px;min-width:0;padding:0 clamp(12px,1.4vw,24px)}.stat.outcomes{justify-content:center}.stat+.stat{border-left:1px solid var(--line)}.stat .label{display:flex;align-items:center;gap:9px;color:var(--mut);font-size:13px;font-weight:550}.stat .label svg{color:var(--teal)}.num{font-size:28px;line-height:1.1;letter-spacing:-.8px;font-variant-numeric:tabular-nums}.num.word{font-size:20px;line-height:1.55}.num small{letter-spacing:0}.stat .warning{color:var(--on-gold)}
.spectrum{display:flex;gap:2px;height:9px;margin:6px 0;border-radius:4px;overflow:hidden;background:var(--bg)}.spectrum i{flex:1 1 0;min-width:3px;background:var(--fill)}.key{display:flex;flex-wrap:wrap;gap:5px 14px;font-size:12px}.key span{display:inline-flex;align-items:center;gap:5px;white-space:nowrap}.dot{width:8px;height:8px;border-radius:50%;background:var(--fill)}
.is-success{--fill:var(--green);--on:var(--on-green)}.is-running{--fill:var(--blue);--on:var(--on-blue)}.is-partial,.is-possible{--fill:var(--gold);--on:var(--on-gold)}.is-failed{--fill:var(--red);--on:var(--on-red)}.is-crashed{--fill:#8f2d4c;--on:var(--on-red)}.is-dead{--fill:#3f4b57;--on:var(--on-grey)}.is-unknown{--fill:var(--grey);--on:var(--on-grey)}.is-inferred{--fill:var(--violet);--on:var(--violet)}
.pill,.token,.count{display:inline-flex;align-items:center;gap:5px;padding:3px 7px;border-radius:5px;background:var(--bg);color:var(--mut);font-family:system-ui,sans-serif;font-size:12px;font-weight:600;line-height:1.35;white-space:nowrap}.token{font-size:11px}.count{justify-content:center;min-width:25px;border-radius:15px}.pill[class*=is-]{background:color-mix(in srgb,var(--fill,var(--grey)) 12%,var(--panel));color:var(--on,var(--mut))}.pill svg{width:13px;height:13px;stroke-width:2.25}
.heading{padding:10px 16px;min-height:50px}.choices{display:flex}.choices button{margin-left:-1px;padding:5px 9px;min-height:30px;border-radius:0;color:var(--mut);font-size:12px}.choices button:first-child{margin:0;border-radius:6px 0 0 6px}.choices button:last-child{border-radius:0 6px 6px 0}.choices [aria-pressed=true]{position:relative;z-index:1}.choices button:focus-visible{position:relative;z-index:2}
.issue{display:grid;grid-template-columns:86px 169px 112px minmax(0,1fr) 18px;gap:10px;align-items:center;padding:8px 16px;border-top:1px solid var(--line);font-size:13px;overflow-wrap:anywhere;cursor:pointer}.issue:hover{background:var(--soft)}.links{display:flex;flex-wrap:wrap}.links button.flat{padding:0;font-size:13px;font-weight:650;text-align:left}.result{display:flex;flex-wrap:wrap;align-items:center;gap:4px 9px}:is(.timing,.words) small{display:block;margin-top:2px}.empty{padding:16px;border-top:1px solid var(--line);color:var(--mut);font-size:13px}.strip{border-top:1px solid var(--line);text-align:center}.strip button.flat{min-height:36px;padding:7px;font-size:12px}.chevron{width:17px;height:17px}
.list-title{margin:17px 0 10px}.basis{padding:8px 15px;border-bottom:1px solid var(--line);background:var(--soft);font-size:12px;color:var(--mut)}.legend{padding:8px 15px;border-bottom:1px solid var(--line);font-size:12px;color:var(--mut)}.legend .cluster>span{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}.legend .bar-mark{width:20px;height:7px}.legend .pin{margin-inline:3px}.legend .cluster{gap:4px 12px}
.group{display:flex;align-items:center;gap:9px;padding:8px 16px;border-top:1px solid var(--line);background:var(--soft);color:var(--mut);font-size:12px;font-weight:600}.group:first-child{border-top:0}.group svg{width:15px}
.work{scroll-margin-top:4px}.work-head{display:grid;grid-template-columns:15px minmax(210px,1.18fr) minmax(290px,1.7fr) minmax(150px,.77fr);gap:15px;align-items:center;padding:13px 16px;border-top:1px solid var(--line);font-size:13px;cursor:pointer}.work:first-child .work-head{border-top:0}.work-head:hover{background:var(--soft)}.is-open>.work-head{background:color-mix(in srgb,var(--tint) 40%,var(--panel));box-shadow:inset 3px 0 var(--teal)}.is-open>.work-head>.chevron,details[open]>summary>.chevron{transform:rotate(90deg)}
.subject{display:grid;gap:5px;min-width:0}.subject .small{line-height:1.45}.subject .small span{white-space:nowrap}.toggle,.toggle:hover:enabled{display:block;width:100%;min-height:0;padding:0;border:0;background:none;font-size:13px;font-weight:400;text-align:left}.toggle .token{margin-left:5px}.ticket-title{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;margin-top:5px;line-height:1.45;overflow-wrap:anywhere}
.counts{display:grid;gap:5px;min-width:0}.mini{display:flex;flex-wrap:wrap;gap:5px 8px}.mini>span{display:inline-flex;align-items:center;gap:3px;color:var(--on);font-size:12px;font-weight:600;font-variant-numeric:tabular-nums}.mini svg{width:13px;height:13px}.records-count{color:var(--teal);font-size:12px;font-weight:550}
.timeline{display:grid;grid-template-columns:71px minmax(0,1fr);gap:2px 10px;align-items:center;padding-right:9px;color:var(--mut);font-size:12px;white-space:nowrap}.hours{position:relative;height:16px;font-size:11px}.hours span{position:absolute;transform:translateX(-50%)}
.rail{position:relative;min-height:16px;background:var(--bg);border-right:1px solid var(--line);border-radius:2px}.rail i{position:absolute}.grid{top:0;bottom:0;border-left:1px solid var(--line)}.after{top:0;bottom:0;background:color-mix(in srgb,var(--panel) 60%,transparent);border-left:1px dashed var(--mut)}
.bar-mark{height:5px;min-width:3px;border-radius:1.5px;background:var(--fill)}.bar-mark.open{border:1px dashed var(--fill);background:color-mix(in srgb,var(--blue) 12%,transparent)}.bar-mark.endless{min-width:10px;background:linear-gradient(to right,var(--fill),transparent)}.bar-mark.carried{border-left:3px solid var(--ink);border-radius:0 2px 2px 0}.bar-mark.carried::before{content:"";position:absolute;left:-3px;top:-2px;width:2px;height:9px;background:var(--ink)}
.pin{width:7px;height:7px;transform:rotate(45deg);border-radius:1px;background:var(--violet)}.rail .pin{margin-left:-3.5px}.pin.hollow{border:1.5px solid var(--violet);background:var(--panel)}
.brief{display:grid;gap:4px;padding-left:12px;border-left:3px solid var(--teal)}.inside{padding:14px 18px 20px 42px;border-top:1px solid var(--line);background:var(--soft)}.full-title{font-weight:650;overflow-wrap:anywhere}.full-title+.small{margin-top:4px}.sub{margin-top:13px;border:1px solid var(--line);border-radius:7px;background:var(--panel);overflow:hidden}.sub>:is(h4,h5){padding:10px 13px}.sub .group{background:var(--bg);border-top:1px solid var(--line)}
.records summary{display:grid;gap:10px;align-items:center;padding:8px 16px;border-top:1px solid var(--line);list-style:none;font-size:13px;overflow-wrap:anywhere}.records summary::-webkit-details-marker{display:none}.records summary:hover{background:var(--soft)}.records summary:focus-visible{outline-offset:-3px}.is-session-record summary{grid-template-columns:183px 158px minmax(0,1fr) 16px}.is-commit-record summary{grid-template-columns:minmax(60px,max-content) 85px minmax(0,1fr) auto 16px}.is-event-record summary{grid-template-columns:minmax(60px,max-content) minmax(0,1fr) 16px}
.records dl{display:grid;grid-template-columns:minmax(110px,190px) minmax(0,1fr);gap:7px 12px;margin:0;padding:10px 16px 14px;border-top:1px dashed var(--line);background:var(--soft);font-size:13px}.records dt{color:var(--mut)}.records dd{margin:0;overflow-wrap:anywhere}
footer{font-size:12px;color:var(--mut)}footer summary{color:var(--teal);font-weight:550}footer ul{padding:6px 0 0 18px;list-style:disc}.narrow-only{display:none}
@media(min-width:1400px){.layout{grid-template-columns:248px minmax(0,1fr)}.issue{grid-template-columns:97px 186px 120px minmax(0,1fr) 18px}.work-head{gap:21px}}
@media(max-width:1180px){.layout{grid-template-columns:200px minmax(0,1fr)}aside{padding-inline:7px}.stats{grid-template-columns:1fr 1.1fr 1.2fr 2.25fr}.work-head{gap:10px;grid-template-columns:15px minmax(180px,1fr) minmax(244px,1.36fr) 142px;padding-inline:12px}.grow{max-width:none}.issue{grid-template-columns:82px 156px 90px minmax(0,1fr) 15px}.key{gap:5px 9px}.ticket-title{-webkit-line-clamp:3}.is-session-record summary{grid-template-columns:170px 140px minmax(0,1fr) 14px}.refine{grid-template-columns:repeat(3,minmax(0,1fr))}.inside{padding-left:17px}}
@media(max-width:970px){.stats{grid-template-columns:1fr 1fr 1fr}.stat.outcomes{grid-column:1/-1;border-left:0;padding-top:14px}.zone{flex:1;min-width:190px}.issue{grid-template-columns:85px minmax(0,1fr) auto 15px;gap:5px}.issue .words{grid-column:1/4}.issue .chevron{grid-column:4;grid-row:1/3}.work-head{grid-template-columns:16px minmax(0,1fr) minmax(160px,.6fr)}.work-head>:is(.timeline,.brief){grid-column:2/-1;grid-row:2}.counts{grid-column:3;grid-row:1}
.is-session-record summary{grid-template-columns:auto minmax(0,1fr) 17px}.is-session-record .timing{justify-self:end;text-align:right}.is-session-record .words{grid-column:1/3;grid-row:2}.is-session-record .chevron{grid-column:3;grid-row:1/3}}
@media(max-width:800px){.layout{display:block}aside{position:static;height:auto;padding:9px 14px;gap:1px}.brand{padding:0;font-size:17px}#menu{display:flex;margin-left:auto;padding:6px;border-color:transparent;background:none}#menu:hover{background:#285968}#nav{display:none;padding:10px 0}#nav.is-shown{display:block}.foot{display:none}.narrow-only{display:block;margin-bottom:6px}main{padding:15px}.crumb{margin-bottom:4px}h1{font-size:25px}.title{margin-bottom:12px}.heading{padding:11px 13px}.refine{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:600px){main{padding:12px}.scope{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px}.scope .field{grid-column:1/-1;width:auto;max-width:none;min-width:0}.dates input{flex:1;width:auto}.dates button{min-width:36px}.refine .field:first-child{grid-column:1/-1}
.stats{grid-template-columns:1fr 1fr 1.18fr;padding:12px 0}.stat{padding:0 9px}.stat .label{font-size:12px}.stat .label svg{display:none}.stat>.small{font-size:11px;line-height:1.35}.num{font-size:24px}.num.word{font-size:17px}.stat.outcomes{padding-top:8px}.key{gap:5px 11px}
.issue{grid-template-columns:minmax(0,auto) minmax(0,1fr) 16px;gap:6px 9px;padding:12px}.issue .result{justify-content:flex-end}.issue .chevron{grid-column:3;grid-row:1/4}.issue :is(.timing,.words){grid-column:1/3}.timing small{display:inline;margin-left:6px}.choices button{padding:6px 8px;min-height:34px}.heading{gap:7px}.heading h2{font-size:16px}.basis,.legend{padding:8px 11px}.group{padding:9px 11px}
.work-head{grid-template-columns:13px minmax(0,1fr);gap:10px;padding:12px 11px}.ticket-title{display:block}.work-head>:is(.timeline,.brief){grid-column:1/-1;grid-row:3}.counts{grid-column:2;grid-row:2;display:flex;flex-wrap:wrap;align-items:center;gap:5px 9px}.mini{order:3}.records-count{order:4}.inside{padding:12px 9px}
.records summary{gap:6px;padding:11px}.is-session-record summary{grid-template-columns:minmax(0,1fr) 13px}.is-session-record :is(.timing,.words){grid-column:1;grid-row:auto;justify-self:start;text-align:left}.is-session-record .chevron{grid-column:2;grid-row:1/4}.is-commit-record summary{grid-template-columns:auto minmax(0,1fr) auto 13px}.is-commit-record .words{grid-column:1/4;grid-row:2}.is-commit-record .chevron{grid-column:4;grid-row:1/3}.records dl{grid-template-columns:minmax(0,1fr);gap:2px;padding:10px 11px}.records dd{margin-bottom:7px}}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--ink:#e3eef6;--mut:#b0c4d3;--muted:#b0c4d3;--teal:#7adad3;--tint:#204649;--navy:#102b3c;--line:#354d5d;--bg:#0f202d;--panel:#182e3d;--soft:#1d3545;--on-green:#65deaf;--on-gold:#ffcf78;--on-blue:#93c1ff;--on-red:#ffa1a9;--on-grey:#c3cdd6;--violet:#c0a1fa}.is-crashed{--fill:#c2577d}.is-dead{--fill:#a5b3bf}}
@media(prefers-reduced-motion:reduce){#results{transition:none}}`;
