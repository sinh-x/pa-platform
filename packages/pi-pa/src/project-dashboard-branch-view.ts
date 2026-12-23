import { BRANCH_REVIEW_CSS, BRANCH_REVIEW_SCRIPT } from "./project-dashboard-branch-review.js";

// One committed-comparison renderer for the Worktrees pane and every ticket host.
export const BRANCH_DETAILS_SCRIPT = String.raw`
${BRANCH_REVIEW_SCRIPT}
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
   evidence.append(facts,counts,node('p','Local refs only. Dirty files, staged changes and ticket completion are not part of this comparison.','muted'),
    node('p','Committed diffs and Git labels can contain sensitive data. Do not share or forward this view.','muted'));
   if(data.ahead===0&&data.behind===0)evidence.append(node('p','The observed tips are equal. No committed differences.'));
   host.append(evidence);
   branchReview(host,scope,result,controller,wanted);
   host.append(reload());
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
.branch-tabs [aria-selected=true]{background:var(--tint);border-color:color-mix(in srgb,var(--teal) 42%,var(--line));color:var(--teal)}
.branch-comparison{min-width:0}.branch-comparison>p,[role=tabpanel]>label{display:block;margin:0 0 8px}
.branch-counts{width:fit-content;background:var(--tint);color:var(--teal);padding:2px 8px;border-radius:5px;font-weight:650}
${BRANCH_REVIEW_CSS}
.branch-review-modes [aria-pressed=true]{background:var(--tint);border-color:color-mix(in srgb,var(--teal) 42%,var(--line));color:var(--teal)}
.branch-commit-select,.branch-review-tree input{padding:6px 10px;color:var(--ink);background:var(--panel);border-color:var(--line)}.branch-commit-select:focus-visible{outline:3px solid #308cec;outline-offset:2px}
.branch-insertions{color:var(--on-green)}.branch-deletions{color:var(--on-red)}
.branch-file-link{justify-content:flex-start;min-height:30px;padding:4px 8px;font-size:12px}.branch-file-link[aria-current=true]{background:var(--tint)}.branch-review-tree nav ul{list-style:none}
.branch-diff-card,.branch-hunk,.branch-patch-notice{background:var(--panel)}.branch-diff-card summary{background:var(--soft)}
.branch-hunk{background:color-mix(in srgb,var(--blue) 14%,var(--panel))}.branch-patch-notice{background:color-mix(in srgb,var(--gold) 16%,var(--panel))}
.branch-diff-row.add{background:color-mix(in srgb,var(--green) 14%,var(--panel))}.branch-diff-row.delete{background:color-mix(in srgb,var(--red) 13%,var(--panel))}
`;
