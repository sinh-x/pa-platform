// Static browser fragment, composed into the local dashboard script. Ticket
// facts only enter the DOM through textContent, never through markup or URLs.
export const TICKET_DETAIL_SCRIPT = String.raw`
function ageLabel(created,asOf){
 const elapsed=instant(asOf)-instant(created);
 if(!Number.isFinite(elapsed)||elapsed<0)return 'Unknown';
 const days=Math.floor(elapsed/86400000);return days+(days===1?' day':' days');
}
function associated(project,ticket){
 const observed=displayed('sessions'), matched=howMany(project,ticket), previous=historical('sessions');
 if(!observed?.data)return 'Unknown · no session observation available';
 const complete=observed.data.countsComplete&&observed.state==='complete';
 const count=matched?matched+' verified-open '+(matched===1?'session':'sessions'):complete?'No verified-open session observed':'Unknown · no verified-open session in the available evidence';
 return count+(complete?'':' (partial)')+(previous?' (historical)':'')+' · '+stamp(observed.capture?.endedAt);
}
function prose(field,empty='Not recorded'){
 if(field?.state!=='available')return node('p',field?.state==='withheld'?'Withheld by screening':field?.state==='not-recorded'?empty:'Unavailable','muted');
 const full=node('p',field.text+(field.truncated?' … (display limit)':''),'ticket-prose');
 if(field.text.length<=360)return full;
 const preview=node('p',field.text.slice(0,360).replace(/[\uD800-\uDBFF]$/u,'')+'…','ticket-prose');
 const expansion=disclosure('Show more text',full);
 expansion.ontoggle=()=>{preview.hidden=expansion.open;expansion.firstElementChild.textContent=expansion.open?'Show less text':'Show more text';};
 const box=node('div');box.append(preview,expansion);return box;
}
function addCollection(host,evidence,none,renderItem){
 if(evidence.state==='partial')host.append(node('p','Limited coverage · some entries could not be displayed.','muted'));
 if(!evidence.items.length){
  if(evidence.state!=='partial')host.append(node('p',evidence.state==='complete'?none:evidence.state==='not-recorded'?'Not recorded':'Unavailable','muted'));
  return;
 }
 const list=node('ul',undefined,'ticket-list');
 for(const item of evidence.items){const entry=node('li');renderItem(entry,item);list.append(entry);}
 host.append(list);
}
function blockerLabel(blocker){
 return (blocker.disposition==='outstanding'?'Blocked by ':blocker.disposition==='closed'?'Closed dependency: ':'Unverified dependency: ')+blocker.id;
}
function showTicket(host,ticket,asOf,observedAt){
 const grid=node('div',undefined,'ticket-detail-grid');
 const details=section('Details','panel ticket-details'), facts=node('dl',undefined,'ticket-facts');
 function fact(label,value){facts.append(node('dt',label),node('dd',value||'Not recorded or unavailable'));}
 fact('Assignee',ticket.assignee);fact('Priority',ticket.priority);fact('Type',ticket.type);fact('Estimate',ticket.estimate);
 fact('From',ticket.from);fact('To',ticket.to);
 fact('Created',ticket.createdAt?stamp(ticket.createdAt):'Unknown');fact('Age since creation',ageLabel(ticket.createdAt,asOf));
 fact('Updated',ticket.updatedAt?stamp(ticket.updatedAt):null);fact('Resolved',ticket.resolvedAt?stamp(ticket.resolvedAt):null);
 details.append(facts,node('p','Age as of '+stamp(asOf),'muted'),node('h3','Tags'));
 addCollection(details,ticket.tags,'No tags recorded.',(n,t)=>n.append(prose(t)));
 const stage=section('Native stage','panel ticket-stage');stage.append(badge(stages[ticket.status]));
 const narrative=section('Summary','panel ticket-story');narrative.append(prose(ticket.summary),node('h2','Description'),prose(ticket.description));
 const links=section('Blockers and subtickets','panel ticket-links');
 if(!ticket.blockers.length)links.append(node('p',ticket.blockersComplete?'No blockers recorded.':'Blocker evidence incomplete.','muted'));
 else{
  const blockers=node('ul',undefined,'ticket-list');
  for(const blocker of ticket.blockers)blockers.append(node('li',blockerLabel(blocker)));
  links.append(blockers);
  if(!ticket.blockersComplete)links.append(node('p','Blocker list is incomplete.','muted'));
 }
 links.append(node('h3','Subtickets'));
 addCollection(links,ticket.subtickets,'No subtickets recorded.',(n,t)=>{
  n.append(node('strong',t.id+' · '+(t.status||'Stage unknown')),prose(t.title),prose(t.summary),
   node('p',[t.assignee||'Assignee unknown',t.priority||'Priority unknown',t.estimate||'Estimate unknown'].join(' · '),'muted'),
   node('p','Created: '+stamp(t.createdAt)+' · Updated: '+stamp(t.updatedAt),'muted'));
 });
 const docs=section('Attachments','panel ticket-attachments');
 addCollection(docs,ticket.attachments,'No attachments recorded.',(n,t)=>n.append(prose(t.title,'Attachment name not recorded'),
  node('p',(t.type||'Type unknown')+' · '+(t.addedBy||'Author unknown')+' · '+stamp(t.addedAt),'muted')));
 const comments=section('Comments','panel ticket-comments');
 addCollection(comments,ticket.comments,'No comments recorded.',(n,t)=>n.append(node('p',(t.author||'Author unknown')+' · '+stamp(t.timestamp)+(t.editedAt?' · Edited '+stamp(t.editedAt):''),'muted'),prose(t.content)));
 const dev=section('Development','panel ticket-development');
 dev.append(node('h3','Linked branches'));
 addCollection(dev,ticket.branches,'No branches recorded.',(n,t)=>n.append(node('strong',t.branch||'Branch name unavailable'),node('p',[t.repo||'Repository unknown',t.state||'State unknown',t.head||'Head unknown'].join(' · '),'muted')));
 dev.append(node('h3','Linked commits'));
 addCollection(dev,ticket.commits,'No commits recorded.',(n,t)=>n.append(node('strong',t.sha||'Commit unknown'),prose(t.message),node('p',[t.repo||'Repository unknown',t.author||'Author unknown',stamp(t.timestamp)].join(' · '),'muted')));
 const sessions=section('Associated session evidence','panel ticket-sessions');
 const count=node('p',associated(ticket.project,ticket.id));count.dataset.associated='';sessions.append(count);
 grid.append(stage,narrative,details,links,docs,comments,dev,sessions);
 host.append(node('p','Ticket read '+stamp(observedAt)+' · Read-only','muted ticket-observed'),grid);
}
`;

export const TICKET_DETAIL_CSS = `
body:has(#ticket-modal[open]){overflow:hidden}
#ticket-modal{width:min(1060px,calc(100% - 28px));max-height:calc(100% - 28px);border:1px solid var(--line);border-radius:12px;padding:0;color:inherit;background:var(--bg);overscroll-behavior:contain}
#ticket-modal::backdrop{background:#172b4d94}
.ticket-detail-header{display:flex;gap:14px;justify-content:space-between;align-items:start;padding:14px 18px;background:var(--panel);border-bottom:1px solid var(--line)}
#ticket-modal .ticket-detail-header{position:sticky;top:0;z-index:1}
.ticket-detail-header>div{min-width:0}.ticket-detail-header button,.ticket-detail-header>a{flex:none}.standalone-ticket .ticket-detail-header{border:1px solid var(--line);border-radius:9px}.standalone-ticket .ticket-detail-body{padding-inline:0}
.ticket-detail-header h1,.ticket-detail-header h2{font-size:clamp(19px,2.4vw,24px);line-height:1.25;letter-spacing:-.4px;margin:4px 0 0}
.ticket-kicker{color:var(--teal);font-size:12px;font-weight:650}
.ticket-detail-body{font-size:13px;padding:14px 18px;min-width:0;overflow-wrap:anywhere}
.ticket-observed{margin-bottom:10px}
.ticket-detail-grid{display:grid;grid-template-columns:minmax(0, 1.8fr) minmax(0, 1fr);gap:10px 14px;align-items:start}
.ticket-detail-grid .panel{margin-bottom:0}
.ticket-story,.ticket-links,.ticket-attachments,.ticket-comments{grid-column:1}
.ticket-stage,.ticket-details,.ticket-development,.ticket-sessions{grid-column:2}
.ticket-story{grid-row:1 / span 2}.ticket-stage{grid-row:1}.ticket-details{grid-row:2 / span 2}.ticket-links{grid-row:3}.ticket-attachments,.ticket-development{grid-row:4}.ticket-comments,.ticket-sessions{grid-row:5}
.ticket-story h2:not(:first-child){min-height:0;border:0;padding-bottom:0;margin-bottom:6px;font-size:14px}.ticket-story h2:not(:first-child),.ticket-development h3,.ticket-details h3,.ticket-links h3{margin-top:12px}
.ticket-stage{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;padding-block:10px;background:var(--tint)}.ticket-stage>h2{min-height:0;margin:0;padding:0;border:0}
.ticket-stage .badge{margin:0;background:var(--panel)}.ticket-facts{display:grid;grid-template-columns:minmax(0,auto) minmax(0,1fr);gap:6px 10px;margin:8px 0}.ticket-facts dd{margin:0}.ticket-facts dt{color:var(--muted);font-weight:600}
.ticket-list{padding:0;list-style:none;margin:6px 0 0}.ticket-list li+li{border-top:1px solid var(--line);margin-top:6px;padding-top:6px}
.ticket-prose{white-space:pre-wrap}.ticket-detail-body summary{color:var(--teal)}
@media(max-width:730px){.ticket-detail-grid{display:flex;flex-direction:column;align-items:stretch}.ticket-detail-header,.ticket-detail-body{padding:10px 12px}#ticket-modal{width:calc(100% - 16px);max-height:calc(100% - 16px)}}
`;
