// Shared GitHub-style review workspace. All Git data enters as text or exact
// observation selectors, never as executable HTML, CSS or a browser URL.
export const BRANCH_REVIEW_SCRIPT = String.raw`
function branchReview(host,scope,result,controller,wanted){
 const data=result.data, root=node('div',undefined,'branch-review');
 const modes=node('div',undefined,'row branch-review-modes');modes.setAttribute('role','group');modes.setAttribute('aria-label','Change grouping');
 const allButton=button('All file changes',()=>showMode('all')), commitButton=button('By commit',()=>showMode('commit'));
 modes.append(allButton,commitButton);
 const commitPanel=section('Commits on this branch'), commitLabel=node('label','Commit','branch-commit-label'), commitSelect=node('select',undefined,'branch-commit-select');
 const selectedDetails=node('div',undefined,'branch-commit-details'), moreCommits=node('div');
 const commitNotice=node('p',undefined,'muted');commitNotice.setAttribute('role','status');
 commitLabel.append(commitSelect);
 commitPanel.classList.add('branch-commit-picker');commitPanel.append(commitLabel,selectedDetails,moreCommits,commitNotice);
 const workspace=node('div',undefined,'branch-review-workspace');root.append(modes,commitPanel,workspace);host.append(root);
 let mode='all', selected=null, viewController, queue=Promise.resolve(), nextCommit=data.commitsNext, commitsIncomplete=data.commitsIncomplete;
 let catalog=[...data.commits];
 let filePages={rows:[...data.files],next:data.filesNext,incomplete:data.filesIncomplete};
 let commitListPending=false;
 const labels={A:'Added',D:'Deleted',M:'Modified',T:'Type changed'};
 const patchLabel={binary:'Binary file. No text diff.',limited:'This file exceeds the bounded Git read budget.',invalid:'This diff contains invalid text or format.',withheld:'This diff could not be shown after content screening.',unsupported:'Diff preview is not supported for this change.',metadata:'File metadata changed; there is no line diff.'};
 const message=(result,fallback)=>branchReason[result?.reason||result?.error]||fallback;
 function read(view,{offset=0,file,commit=null,signal=controller.signal}={}){
  const query=new URLSearchParams(scope);query.set('observation',result.observation);query.set('view',view);
  if(offset)query.set('offset',String(offset));if(file!==undefined)query.set('file',String(file));if(commit)query.set('commit',commit);
  const next=queue.then(async()=>{
   if(!wanted()||signal.aborted)return null;
   const bounded=AbortSignal.any([signal,AbortSignal.timeout(16000)]);
   let cancel;
   try{
    const abort=new Promise(resolve=>{cancel=()=>resolve(null);bounded.addEventListener('abort',cancel,{once:true});});
    const value=await Promise.race([branchJson(query,bounded),abort]);
    if(!value||!wanted()||signal.aborted)return null;
    if(value.state==='unavailable'||value.error)return value;
    return value.state===view&&value.observation===result.observation&&value.offset===offset
     &&(value.commit??null)===commit&&(file===undefined||value.file===file)?value:null;
   }catch{return null;}finally{bounded.removeEventListener('abort',cancel);}
  });
  queue=next.then(()=>{},()=>{});return next;
 }
 function flags(){
  allButton.setAttribute('aria-pressed',String(mode==='all'));commitButton.setAttribute('aria-pressed',String(mode==='commit'));
  commitPanel.hidden=mode!=='commit';
 }
 function commitOption(c,pinned=false){
  const option=node('option',c.id+' · '+(c.subject??'Commit subject unavailable')+(pinned?' (outside loaded list)':''));
  option.value=c.oid;return option;
 }
 function showSelectedCommit(c,pinned){
  selectedDetails.replaceChildren();selectedDetails.hidden=!c;if(!c)return;
  const meta=node('span',undefined,'branch-commit-meta');
  meta.append(node('code',c.id),node('span',[c.author??'Author unavailable',c.date ? stamp(c.date):null,
   !pinned&&c.files!==null ? c.files+(c.files===1?' file':' files'):null,pinned?'Outside the loaded list':null].filter(Boolean).join(' · ')));
  const stats=node('span',undefined,'branch-commit-stats');
  if(pinned||c.added===null||c.deleted===null)stats.append(node('small','Line totals unavailable','muted'));
  else{
   const add=node('span','+'+c.added,'branch-insertions'), del=node('span','−'+c.deleted,'branch-deletions');
   add.setAttribute('aria-hidden','true');del.setAttribute('aria-hidden','true');
   stats.append(add,del,node('span',c.added+' lines added, '+c.deleted+' lines deleted','sr-only'));
   if(c.binary)stats.append(node('span',c.binary+' binary','muted'));
  }
  selectedDetails.append(meta,stats);
 }
 function renderCommits(){
  const found=selected&&catalog.find(c=>c.oid===selected.oid), pinned=Boolean(selected&&!found);
  if(found)selected=found;
  commitSelect.replaceChildren(...catalog.map(c=>commitOption(c)));
  if(pinned)commitSelect.append(commitOption(selected,true));
  commitSelect.disabled=commitSelect.options.length===0;
  if(commitSelect.disabled){const blank=node('option','No commits available');blank.value='';commitSelect.append(blank);}
  commitSelect.value=selected?.oid??'';
  showSelectedCommit(selected,pinned);
  moreCommits.replaceChildren();
  commitNotice.textContent=!data.ahead?'No branch-only commits.':[
   nextCommit!==null?catalog.length+' of '+data.ahead+' commits loaded.':'',
   commitsIncomplete?'Some commit metadata could not be shown.':''
  ].filter(Boolean).join(' ');
  if(nextCommit!==null){
   const load=button('Load more commits',async()=>{
    if(commitListPending)return;
    commitListPending=true;load.disabled=true;commitNotice.textContent='Reading more commits…';
    const page=await read('commits',{offset:nextCommit});commitListPending=false;
    if(!wanted())return;
    if(page?.state!=='commits'){load.disabled=false;commitNotice.textContent=message(page,'More commits are unavailable. Retry to continue.');return;}
    const restoreFocus=document.activeElement===load||document.activeElement===document.body;
    catalog.push(...page.commits);nextCommit=page.next;commitsIncomplete||=page.incomplete;renderCommits();
    if(restoreFocus&&mode==='commit')commitSelect.focus({preventScroll:true});
   });
   load.disabled=commitListPending;moreCommits.append(load);
  }
  flags();
 }
 commitSelect.onchange=()=>{
  const commit=catalog.find(c=>c.oid===commitSelect.value);
  if(commit&&commit.oid!==selected?.oid)selectCommit(commit);
 };
 function showMode(next){
  if(next===mode)return;
  if(next==='commit'&&catalog.length){selectCommit(selected??catalog[0]);return;}
  mode=next;flags();showFiles();
 }
 function selectCommit(commit,path){
  mode='commit';selected=catalog.find(c=>c.oid===commit.oid)||commit;renderCommits();showFiles(path);
 }
 function showFiles(target){
  viewController?.abort();const view=new AbortController();viewController=view;
  const signal=AbortSignal.any([view.signal,controller.signal]), live=()=>wanted()&&!signal.aborted;
  const commit=mode==='commit'?selected?.oid??null:null;
  const nav=section('Files changed','panel branch-review-tree'), label=node('label','Filter loaded files');
  const input=node('input');input.type='search';input.placeholder='e.g. docs/';label.append(input);
  const tree=node('nav');tree.setAttribute('aria-label','Changed file tree');const treeStatus=node('p',undefined,'muted');nav.append(label,treeStatus,tree);
  const display=node('div',undefined,'branch-review-files'), heading=section(commit?(selected.subject??'Selected commit'):'All file changes');
  if(commit)heading.append(node('p',selected.id+' · Compared with this commit’s first parent, or the empty tree for a root commit.','muted'));
  else heading.append(node('p','One net diff per file, from the common ancestor to the branch tip.','muted'));
  const status=node('p',undefined,'muted');status.setAttribute('role','status');
  const fileList=node('div'), continuation=node('div');display.append(heading,status,fileList,continuation);workspace.replaceChildren(nav,display);
  const cards=new Map();let page=commit?{rows:[],next:null,incomplete:false}:filePages;
  let loaded=false, loading=false, activeFile=null;
  const open=(path,focus)=>{
   const details=cards.get(path);if(!details)return false;
   activeFile=path;details.open=true;renderTree();
   if(focus){details.scrollIntoView({block:'start'});details.querySelector('summary').focus({preventScroll:true});}return true;
  };
  function renderTree(){
   const query=input.value.trim().toLowerCase(), filtered=page.rows.filter(row=>row.path.toLowerCase().includes(query));
   tree.replaceChildren();treeStatus.textContent=filtered.length+' of '+page.rows.length+' loaded';
   if(query&&!filtered.length)tree.append(node('p','No loaded file matches.','muted'));
   const folders=new Map();
   for(const f of filtered){
    const slash=f.path.lastIndexOf('/'), folder=slash<0?'Repository root':f.path.slice(0,slash), name=f.path.slice(slash+1);
    if(!folders.has(folder)){
     const list=node('ul',undefined,'ticket-list branch-tree-list'), group=disclosure(folder,list);group.open=true;
     folders.set(folder,list);tree.append(group);
    }
    const item=node('li'), link=button(name,()=>open(f.path,true));link.className='branch-file-link';
    link.setAttribute('aria-label',(labels[f.change]||'Changed')+' '+f.path);
    if(f.path===activeFile)link.setAttribute('aria-current','true');item.append(link);folders.get(folder).append(item);
   }
  }
  input.oninput=renderTree;
  function append(rows){
   for(const file of rows){const card=fileCard(file,commit,signal,selectCommit,read);cards.set(file.path,card);fileList.append(card);}
   renderTree();
  }
  function renderContinuation(){
   continuation.replaceChildren();
   if(page.next!==null){
    const more=button('Load more files',()=>void receive(page.next,more));more.disabled=loading;continuation.append(more);
   }
  }
  async function receive(offset,source){
   if(loading||!live())return false;
   loading=true;if(source)source.disabled=true;status.textContent='Reading changed files…';
   const response=await read('files',{offset,commit,signal});loading=false;
   if(!live())return false;
   if(response?.state!=='files'){
    status.textContent=message(response,'Changed files are unavailable.');
    if(source)source.disabled=false;
    else continuation.replaceChildren(button('Retry changed files',()=>void start()));
    return false;
   }
   const now=response.page;
   if(!loaded&&commit)page.rows=[];
   loaded=true;page.rows.push(...now.rows);page.next=now.next;page.incomplete||=now.incomplete;append(now.rows);
   status.textContent=page.incomplete?'Some file names are unsupported or exceeded the read limit.':!page.rows.length&&page.next===null?'No changed files.':'';
   const focus=source&&(document.activeElement===source||document.activeElement===document.body);renderContinuation();
   if(focus)(cards.get(now.rows[0]?.path)?.querySelector('summary')||continuation.querySelector('button'))?.focus();
   return true;
  }
  async function start(){
   if(mode==='commit'&&!commit){status.textContent=data.ahead?'Commit list unavailable.':'No branch-only commits.';return;}
   if(!commit){loaded=true;append(page.rows);renderContinuation();status.textContent=page.incomplete?'Some file names are unsupported or exceeded the read limit.':!page.rows.length&&page.next===null?'No changed files since the common ancestor.':'';return;}
   if(!await receive(0))return;
   if(target){
    while(live()&&!cards.has(target)&&page.next!==null){if(!await receive(page.next))return;}
    if(live()&&!open(target,true))status.textContent='The selected file could not be verified in this commit.';
   }
  }
  void start();
 }
 function fileCard(file,commit,viewSignal,select,read){
  const content=node('div',undefined,'branch-diff-content'), details=disclosure('',content);details.className='branch-diff-card';details.dataset.diffFile=file.path;
  const summary=details.firstElementChild;
  summary.append(node('span',(labels[file.change]||'Changed')+' · '),node('code',file.path));
  let populated=false;
  details.ontoggle=()=>{
   if(!details.open||populated||viewSignal.aborted)return;
   populated=true;
   const signal=viewSignal, live=()=>details.isConnected&&!signal.aborted&&wanted();
   const diff=node('div');content.replaceChildren(diff);
   if(!commit){
    const touches=node('div',undefined,'branch-touches'), title=node('strong','Commits touching this file'), found=node('div',undefined,'row'), status=node('p','Reading file history…','muted');
    status.setAttribute('role','status');touches.append(title,found,status);content.prepend(touches);
    let count=0;
    async function history(offset){
     const page=await read('touches',{file:file.index,offset,signal});if(!live())return;
     if(page?.state!=='touches'){status.replaceChildren(document.createTextNode(message(page,'File history unavailable.')),button('Retry',()=>void history(offset)));return;}
     count+=page.commits.length;
     for(const row of page.commits)found.append(button(row.id+' · '+(row.subject??'Subject unavailable'),()=>select(row,file.path)));
     status.textContent=page.next===null&&!count?'No touching branch commits were verified.':'';
     if(page.next!==null)status.append(button('Load more touching commits',()=>{status.textContent='Reading file history…';void history(page.next);}));
    }
    void history(0);
   }
   const patchStatus=node('p',file.preview?'Reading committed diff…':'Diff preview is not supported for this change.','muted');patchStatus.setAttribute('role','status');
   const rows=node('div',undefined,'branch-patch');rows.tabIndex=0;rows.setAttribute('role','region');rows.setAttribute('aria-label','Committed diff for '+file.path);rows.hidden=true;
   diff.append(rows,patchStatus);
   async function patch(offset){
    const response=await read('patch',{file:file.index,commit,offset,signal});if(!live())return;
    if(response?.state!=='patch'){
     patchStatus.textContent=message(response,'Diff unavailable.');patchStatus.append(button('Retry diff',()=>{patchStatus.textContent='Reading committed diff…';void patch(offset);}));return;
    }
    if(response.patch.state!=='available'){patchStatus.textContent=patchLabel[response.patch.state]||'Diff unavailable.';return;}
    rows.hidden=false;
    for(const row of response.patch.rows)rows.append(diffRow(row));
    patchStatus.textContent='';
    if(response.patch.next!==null){
     patchStatus.append(button('Load more diff',()=>{patchStatus.textContent='Reading more diff…';rows.focus({preventScroll:true});void patch(response.patch.next);}));
    }
   }
   // Keep already displayed rows when a file collapses. The scope controller
   // still cancels every queued/in-flight request when changing modes or commits.
   if(file.preview)void patch(0);
  };
  return details;
 }
 function diffRow(row){
  if(row.kind==='withheld')return node('p','One hunk withheld by content screening.','branch-patch-notice');
  if(row.kind==='invalid'||row.kind==='limited')return node('p',row.kind==='invalid'?'One hunk contains invalid text or format.':'One hunk exceeded the line size limit.','branch-patch-notice');
  if(row.kind==='hunk'||row.kind==='note')return node('p',row.text,row.kind==='hunk'?'branch-hunk':'branch-patch-notice');
  const n=node('div',undefined,'branch-diff-row '+row.kind);
  n.append(node('span',row.old??'','branch-line-number'),node('span',row.new??'','branch-line-number'),
   node('span',({add:'+',delete:'−',context:' '})[row.kind],'branch-line-marker'),node('code',row.text));return n;
 }
 renderCommits();showFiles();
}
`;

export const BRANCH_REVIEW_CSS = `
.branch-review{min-width:0;margin:8px 0}.branch-review-modes{margin-bottom:8px}
.branch-review-modes [aria-pressed=true]{background:#dff1ef;border-color:var(--teal);font-weight:700}
.branch-commit-label{display:grid;grid-template-columns:auto minmax(0,1fr);gap:8px;align-items:center;max-width:56rem;font-weight:650}
.branch-commit-select{width:100%;max-width:100%;min-width:0;padding:5px 8px;font:inherit;font-weight:400;color:var(--navy);background:white;border:1px solid #a4b5c4;border-radius:6px}
.branch-commit-select:focus-visible{outline:3px solid #168b96;outline-offset:3px}
.branch-commit-details:not([hidden]),.branch-commit-meta,.branch-commit-stats{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 8px}
.branch-commit-meta,.branch-commit-stats{color:var(--muted);font-size:.85em}
.branch-commit-stats{font-weight:700;white-space:nowrap}.branch-insertions{color:#176138}.branch-deletions{color:#9c302a}
.branch-review-workspace{display:grid;grid-template-columns:minmax(145px,220px) minmax(0,1fr);gap:10px;align-items:start}
.branch-review-tree label{display:grid;gap:4px}.branch-review-tree input{min-width:0;width:100%;font:inherit;border:1px solid #a4b5c4;border-radius:5px;padding:4px 6px}
.branch-review-tree nav{max-height:44rem;overflow:auto}.branch-review-tree nav>details{padding-top:4px}.branch-review-files{min-width:0}
.branch-tree-list{padding-left:8px}.branch-tree-list li+li{border:0;margin:0;padding:0}.branch-file-link{border:0;text-align:left;color:var(--teal);width:100%;overflow-wrap:anywhere}
.branch-file-link[aria-current=true]{background:#e6f3f5;font-weight:700}
.branch-diff-card{border:1px solid var(--line);border-radius:6px;margin:0 0 8px;min-width:0;background:white;scroll-margin-top:6rem}
.branch-diff-card summary{padding:6px 8px;background:#edf3f7;overflow-wrap:anywhere}
.branch-diff-content>div>p,.branch-touches{padding:5px 8px}.branch-diff-content>div>p:empty{padding:0}.branch-touches{border-bottom:1px solid var(--line);font-size:.87rem}.branch-touches button{color:var(--teal);text-align:left;overflow-wrap:anywhere}
.branch-patch{overflow:auto;max-height:32rem;max-width:100%;font:.87rem/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;white-space:pre}
.branch-hunk,.branch-patch-notice{padding:4px 8px;background:#e4f1ff;min-width:max-content}.branch-patch-notice{background:#fff3d4;white-space:normal;min-width:0}
.branch-diff-row{display:grid;grid-template-columns:5ch 5ch 2.5ch minmax(0,1fr);min-width:max-content}
.branch-diff-row.add{background:#e3f7e9}.branch-diff-row.delete{background:#ffece8}.branch-line-number,.branch-line-marker{padding-inline:3px;text-align:right;color:var(--muted);user-select:none}
.branch-line-number{border-right:1px solid #a5b5c477}.branch-line-marker{text-align:center}.branch-diff-row code{padding-right:1ch}
@media(max-width:730px){.branch-review-workspace{grid-template-columns:minmax(0,1fr)}.branch-review-tree nav{max-height:24rem}}
`;
