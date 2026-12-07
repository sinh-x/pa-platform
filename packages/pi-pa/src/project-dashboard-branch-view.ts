// One committed-comparison renderer for the Worktrees pane and every ticket host.
export const BRANCH_DETAILS_SCRIPT = String.raw`
const branchReason={
 'project-unavailable':'The registered repository could not be verified.',
 'ticket-link-unavailable':'This ticket no longer has a verified link to that branch. Reopen the ticket to read its current links.',
 'branch-missing':'The named local branch ref was not found.',
 'base-missing':'The comparison base was not found in the local refs.',
 'history-incomplete':'Local Git history could not be verified as complete.',
 'no-common-base':'No common ancestor was found in local history.',
 'ambiguous-base':'Local history has more than one best common ancestor.',
 'observation-changed':'The comparison changed. Refresh the comparison before inspecting the diff.',
 'limit':'The Git read exceeded the observation limit.',
 'busy':'Another branch comparison is still running.'
};
const branchName=value=>typeof value==='string'&&value.length<=120&&/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(value)
 && !value.includes('..')&&!value.startsWith('-')&&value!=='HEAD'&&!value.endsWith('.')
 && value.split('/').every(part=>!part.startsWith('.')&&!part.endsWith('.lock'));
const branchRoute=(project,branch)=>route(project,'worktrees')+'/branch/'+encodeURIComponent(branch);
async function branchJson(query,signal){
 for(let n=0;;n++){
  signal.throwIfAborted();
  const response=await fetch('/v2/project-branch?'+query,{credentials:'omit',cache:'no-store',headers:{'X-PPA-Sessions':'1'},signal});
  const body=await response.json();
  // A cancelled Git read can hold its slot briefly while the child closes.
  if(response.status!==503||body.error!=='busy'||n>=4)return body;
  await new Promise(resolve=>setTimeout(resolve,80));
 }
}
function comparison(host,project,branch,ticket,current){
 let active;
 const stop=()=>{active?.abort();active=undefined;};
 const scope=new URLSearchParams({project,branch});if(ticket)scope.set('ticket',ticket);
 function refresh(){
  const focus=host.contains(document.activeElement);
  stop();if(!current())return;
  const controller=new AbortController();active=controller;
  const wanted=()=>current()&&active===controller&&!controller.signal.aborted;
  const status=node('p','Reading local Git comparison for '+branch+'…');status.setAttribute('role','status');status.tabIndex=-1;
  const reload=()=>button('Refresh comparison',refresh);
  host.replaceChildren(status);if(focus)status.focus({preventScroll:true});
  void (async()=>{
   let result;
   try{result=await branchJson(scope,AbortSignal.any([controller.signal,AbortSignal.timeout(16000)]));}catch{/* no new evidence */}
   if(!wanted())return;
   const data=result?.data;
   if(!['complete','partial'].includes(result?.state)||data?.project!==project||data?.branch!==branch){
    status.textContent='Comparison unavailable for '+branch+'. '+(branchReason[result?.reason||result?.error]||'The local Git read could not be verified.');
    host.append(button('Retry comparison',refresh));return;
   }
   status.textContent='Observed '+stamp(result.capture?.endedAt)+' · '+(result.state==='partial'?'Limited coverage':'Complete sample');
   const evidence=section('Committed comparison');
   const facts=node('dl',undefined,'ticket-facts');
   for(const [label,value] of [['Branch',data.branch+' · '+data.head],['Comparison base',data.base+' · '+data.baseId+' ('+(data.baseSource==='local-fallback'?'local fallback':'local origin tracking ref')+')'],['Common ancestor',data.ancestor]]){
    facts.append(node('dt',label),node('dd',value));
   }
   const counts=node('p',data.ahead+' ahead · '+data.behind+' behind','branch-counts');counts.dataset.branchCounts='';
   evidence.append(facts,counts,node('p','Local refs only. Dirty files, staged changes and ticket completion are not part of this comparison.','muted'));
   if(data.ahead===0&&data.behind===0)evidence.append(node('p','The observed tips are equal. No committed differences.'));
   const columns=node('div',undefined,'branch-columns'), commits=section('Branch-only commits'), files=section('Changed files');
   if(data.commitsIncomplete)commits.append(node('p','Some subjects or commits were withheld or exceeded the display limit.','muted'));
   if(!data.ahead)commits.append(node('p','No branch-only commits.','muted'));
   const list=node('ul',undefined,'ticket-list');
   for(const row of data.commits){const item=node('li');item.append(node('code',row.id),node('span',' · '+(row.subject??'Subject unavailable')));list.append(item);}
   if(list.children.length)commits.append(list);
   files.append(node('p','Committed changes since the common ancestor.','muted'));
   if(data.filesIncomplete)files.append(node('p','Some file names were withheld or exceeded the display limit.','muted'));
   if(!data.files.length&&!data.filesIncomplete)files.append(node('p','No changed files since the common ancestor.','muted'));
   let patchQueue=Promise.resolve();
   const labels={A:'Added',D:'Deleted',M:'Modified',T:'Type changed'};
   for(const file of data.files){
    const name=labels[file.change]+' · '+file.path;
    if(!file.preview){files.append(node('p',name+' · Diff preview unavailable for this file type.'));continue;}
    const preview=node('div'), details=disclosure(name,preview);details.dataset.diffFile=file.path;
    let request;
    details.ontoggle=()=>{
     request?.abort();request=undefined;
     if(!details.open||!wanted())return;
     const item=new AbortController();request=item;
     const signal=AbortSignal.any([item.signal,controller.signal]);
     const live=()=>wanted()&&details.open&&request===item&&!signal.aborted;
     const message=node('p','Reading committed diff…','muted');message.setAttribute('role','status');preview.replaceChildren(message);
     const query=new URLSearchParams(scope);query.set('view','patch');query.set('observation',result.observation);query.set('file',String(file.index));
     patchQueue=patchQueue.then(async()=>{
      if(!live())return;
      let response;
      try{response=await branchJson(query,AbortSignal.any([signal,AbortSignal.timeout(16000)]));}catch{/* unavailable */}
      if(!live())return;
      const matched=response?.state==='patch'&&response.observation===result.observation&&response.file===file.index;
      if(matched&&response.patch.state==='available'){
       const text=response.patch.rows.map(row=>(({add:'+',delete:'-',context:' '})[row.kind]||'')+(row.text??(row.kind==='withheld'?'Hunk withheld by screening.':'Hunk exceeded the line limit.'))).join('\n');
       const pre=node('pre',text,'branch-patch');pre.tabIndex=0;pre.setAttribute('aria-label','Committed diff for '+file.path);preview.replaceChildren(pre);return;
      }
      const patchLabel={binary:'Binary file. No text diff.',limited:'Diff exceeds the preview limit.',withheld:'Diff withheld by content screening.',unsupported:'Diff preview is not supported for this change.'};
      message.textContent=matched?(patchLabel[response.patch.state]||'Diff unavailable.'):(branchReason[response?.reason||response?.error]||'Diff unavailable. Close and reopen the file to retry.');
     });
    };
    files.append(details);
   }
   columns.append(commits,files);host.append(evidence,columns,reload());
  })();
 }
 refresh();return stop;
}
function ticketTabs(host,data,current){
 const nav=node('div',undefined,'branch-tabs'), summary=node('div'), branchPanel=node('div');
 nav.setAttribute('role','tablist');nav.setAttribute('aria-label','Ticket details');
 const panels=[summary,branchPanel], names=['Ticket Summary','Branch Details'];
 let enabled=0, selected='', stop=()=>{};
 const candidates=[...new Set(data.branches.items.filter(row=>row.repo===data.project&&row.state==='materialized'&&branchName(row.branch)).map(row=>row.branch))];
 const automatic=candidates.length===1&&data.branches.state==='complete';
 if(automatic)selected=candidates[0];
 const buttons=names.map((label,index)=>{
  const tab=button(label,()=>activate(index));tab.id='ticket-tab-'+index;tab.setAttribute('role','tab');
  const panel=panels[index];panel.id='ticket-tabpanel-'+index;panel.setAttribute('role','tabpanel');panel.tabIndex=0;
  panel.setAttribute('aria-labelledby',tab.id);tab.setAttribute('aria-controls',panel.id);
  tab.onkeydown=event=>{
   if(event.key==='Enter'||event.key===' '){event.preventDefault();activate(index);return;}
   if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
   event.preventDefault();const target=event.key==='Home'?0:event.key==='End'?1:1-index;buttons[target].focus();
  };
  return tab;
 });
 function flags(){buttons.forEach((tab,index)=>{tab.setAttribute('aria-selected',String(index===enabled));tab.tabIndex=index===enabled?0:-1;panels[index].hidden=index!==enabled;});}
 function activate(index){
  if(enabled===index||!current())return;
  stop();enabled=index;flags();buttons[index].focus({preventScroll:true});
  branchPanel.replaceChildren();if(!index)return;
  if(!candidates.length){
   branchPanel.append(node('p',data.branches.state==='complete'||data.branches.state==='not-recorded'?'No materialized branch from this project is linked.':'No eligible linked branch could be verified.'));return;
  }
  const compareHost=node('div');
  if(!automatic){
   const label=node('label','Linked branch '), choice=node('select');choice.setAttribute('aria-label','Linked branch');
   const add=(value,text)=>{const option=node('option',text);option.value=value;choice.append(option);};
   add('','Choose a branch');for(const branch of candidates)add(branch,branch);choice.value=selected;
   choice.onchange=()=>{selected=choice.value;compare();};
   label.append(choice);branchPanel.append(label);
   if(data.branches.state!=='complete')branchPanel.append(node('p','Linked branch coverage is limited.','muted'));
  }
  branchPanel.append(compareHost);
  function compare(){
   stop();compareHost.replaceChildren();if(!selected)return;
   const branch=selected;
   stop=comparison(compareHost,data.project,branch,data.id,()=>current()&&enabled===1&&selected===branch);
  }
  compare();
 }
 nav.append(...buttons);host.append(nav,...panels);flags();
 return {summary,stop:()=>stop()};
}
`;

export const BRANCH_DETAILS_CSS = `
.branch-tabs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px}
.branch-tabs [aria-selected=true]{background:#dff1ef;border-color:var(--teal);font-weight:700}
[role=tabpanel]:focus-visible,.branch-patch:focus-visible{outline:3px solid #168b96;outline-offset:2px}
.branch-comparison,.branch-columns{min-width:0}.branch-comparison>p,[role=tabpanel]>label{display:block;margin:0 0 8px}
[role=tabpanel] select{max-width:100%;font:inherit;color:inherit}
.branch-columns{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:10px;align-items:start}
.branch-counts{width:fit-content;background:#dff1ef;color:#115859;padding:2px 8px;border-radius:6px;font-weight:700}
.branch-patch{white-space:pre;overflow:auto;max-height:24rem;max-width:100%;margin:4px 0;background:#edf3f7;padding:8px;border:1px solid var(--line)}
@media(max-width:730px){.branch-columns{grid-template-columns:minmax(0,1fr)}}
`;
