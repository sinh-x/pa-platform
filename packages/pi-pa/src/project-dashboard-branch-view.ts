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
 'raw-diff-locked':'Raw diff review is locked. Lock this tab, then unlock it with the current listener key.',
 'busy':'Another branch comparison is still running.'
};
const branchName=value=>typeof value==='string'&&value.length<=120&&/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(value)
 && !value.includes('..')&&!value.startsWith('-')&&value!=='HEAD'&&!value.endsWith('.')
 && value.split('/').every(part=>!part.startsWith('.')&&!part.endsWith('.lock'));
const branchRoute=(project,branch)=>route(project,'worktrees')+'/branch/'+encodeURIComponent(branch);
async function branchJson(query,signal,rawKey=null){
 const headers={'X-PPA-Sessions':'1'};if(rawKey)headers['X-PPA-Raw-Diff-Key']=rawKey;
 for(let n=0;;n++){
  signal.throwIfAborted();
  const response=await fetch('/v2/project-branch?'+query,{credentials:'omit',cache:'no-store',redirect:'error',headers,signal});
  const body=await response.json();
  // A cancelled Git read can hold its slot briefly while the child closes.
  if(response.status!==503||body.error!=='busy'||n>=4)return body;
  await new Promise(resolve=>setTimeout(resolve,80));
 }
}
// Memory for this page only. Never place the key in a URL, browser storage,
// rendered text, app logs or a request outside the raw patch/unlock routes.
let dashboardRawDiffKey=null;
function rawDiffAccess(host,signal,wanted,refresh){
 if(!document.body.hasAttribute('data-raw-diff-review'))return;
 const access=section('Raw diff review');access.dataset.rawDiffAccess='';
 if(dashboardRawDiffKey){
  access.append(node('p','Unlocked in this tab. Committed patches can contain secrets. They are not screened.','branch-raw-notice'),
   button('Lock raw diffs',()=>{dashboardRawDiffKey=null;refresh();}));
 }else{
  access.append(node('p','Diffs stay screened until you unlock this tab. The key is cleared when you reload or close the page.','muted'));
  const form=node('form',undefined,'row'), label=node('label','Review key '), key=node('input');
  key.type='password';key.autocomplete='off';key.required=true;key.maxLength=64;key.spellcheck=false;label.append(key);
  const unlock=node('button','Unlock raw diffs');unlock.type='submit';
  const status=node('p',undefined,'muted');status.setAttribute('role','status');
  form.onsubmit=async event=>{
   event.preventDefault();if(unlock.disabled||!wanted())return;
   const candidate=key.value;key.value='';
   if(!/^[a-f0-9]{64}$/.test(candidate)){status.textContent='Enter the 64-character lowercase hex key from the local start.';key.focus();return;}
   unlock.disabled=true;status.textContent='Checking the review key…';
   try{
    const response=await fetch('/v2/project-branch-raw',{credentials:'omit',cache:'no-store',redirect:'error',
     headers:{'X-PPA-Sessions':'1','X-PPA-Raw-Diff-Key':candidate},signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])});
    if(response.ok&&(await response.json()).state==='authorized'&&wanted()){
     dashboardRawDiffKey=candidate;refresh();return;
    }
   }catch{/* no authorized result */}
   if(wanted()){unlock.disabled=false;status.textContent='Raw diffs are still locked. Check the key and retry.';key.focus();}
  };
  form.append(label,unlock);access.append(form,status);
 }
 host.append(access);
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
   host.append(evidence);
   rawDiffAccess(host,controller.signal,wanted,refresh);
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
.branch-tabs [aria-selected=true]{background:#dff1ef;border-color:var(--teal);font-weight:700}
[role=tabpanel]:focus-visible,.branch-patch:focus-visible{outline:3px solid #168b96;outline-offset:2px}
.branch-comparison{min-width:0}.branch-comparison>p,[role=tabpanel]>label{display:block;margin:0 0 8px}
[role=tabpanel] select{max-width:100%;font:inherit;color:inherit}
.branch-counts{width:fit-content;background:#dff1ef;color:#115859;padding:2px 8px;border-radius:6px;font-weight:700}
[data-raw-diff-access] input{font:inherit;max-width:100%;border:1px solid var(--line);border-radius:5px;padding:4px 6px}.branch-raw-notice{color:#70420b;background:#fff0d4;padding:4px 8px}
${BRANCH_REVIEW_CSS}
`;
