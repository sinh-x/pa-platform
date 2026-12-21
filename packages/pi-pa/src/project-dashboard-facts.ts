export const DAILY_SCRIPT = String.raw`
const daily=el('daily'), picker=node('select'), report=node('div');
picker.setAttribute('aria-label','Saved ICT date');
report.setAttribute('aria-live','polite');
daily.append(node('h2','Daily Facts · Global'),picker,button('Retry Daily Facts',()=>loadDaily(true)),report);
let choice='', historyIndex, revision=0, running=false, pendingIndex=false;
picker.onchange=()=>{choice=picker.value;loadDaily(false);};
async function saved(path,run){
 const signal=AbortSignal.timeout(15000);
 for(let attempt=0;attempt<2;attempt++){
  const response=await fetch('/v2/daily-facts'+path,{credentials:'omit',cache:'no-store',headers:{'X-PPA-Sessions':'1'},signal});
  if(response.status===503&&!attempt&&run===revision){await new Promise(done=>setTimeout(done,200));continue;}
  const result=await response.json();
  if(!response.ok)throw Error(result.error||'Unavailable');
  return result;
 }
}
function fields(value){
 if(value===null||typeof value!=='object')return node('span',value===null?'Unavailable':String(value));
 const list=node('ul');
 for(const [key,item] of Object.entries(value)){
  const row=node('li');
  if(!Array.isArray(value))row.append(node('strong',({usd:'Estimated USD',bytes:'Allocated bytes',missingLog:'Missing logs'}[key]||key.replace(/([A-Z])/g,' $1'))+' · '));
  row.append(fields(key==='change'&&item>0?'+'+item:item));list.append(row);
 }
 return list;
}
function showDay(day){
 const {today,dates}=historyIndex;
 const yesterday=new Date(Date.parse(today)-86400000).toISOString().slice(0,10);
 report.replaceChildren(node('p',(choice===dates[0]?'Latest':'Historical')+' · '+choice+' ICT'+
   (dates[0]<yesterday?' · Latest record stale':'')+(!dates.includes(yesterday)?' · Yesterday missing ('+yesterday+')':'')),
   node('p','Generated '+stamp(day.generatedAt)+' · Registry observed '+stamp(day.registryObservedAt)+' · Snapshot time unavailable.'));
 const titles={tickets:'Ticket transitions by project',deployments:'Deployments',aiUsage:'AI usage and estimated costs',questions:'Questions',disk:'Disk usage',layout:'Layout drift'};
 for(const s of day.sections){
  const units={tickets:'projects',deployments:'deployments',aiUsage:'model rows',questions:'records',disk:'roots',layout:'roots'};
  const totals=Object.entries(s.summary||{}).map(([key,value])=>' · '+value+' '+(key==='missingLogs'?'missing logs':key)).join('');
  const title=titles[s.name]+' · '+s.status+(s.total!=null?' · '+s.total+' '+units[s.name]:'')+totals+(s.duplicates?' · '+s.duplicates.total+' duplicate groups':'');
  const detail=disclosure(title);
  if(s.reason)detail.append(node('p',s.reason));
  if(s.coverage&&Object.keys(s.coverage).length)detail.append(node('h3','Coverage'),fields(s.coverage));
  if(s.duplicates)detail.append(node('h3','Duplicate groups'),fields(s.duplicates));
  if(s.name==='disk'&&s.data)detail.append(node('p','Allocated bytes by root. Changes compare against the saved comparison date. Parent and child roots overlap.'));
  if(s.data)detail.append(fields(s.data));
  report.append(detail);
 }
}
async function loadDaily(index){
 revision++;pendingIndex||=index;
 report.replaceChildren(node('p','Loading saved facts '+choice+'…'));
 if(running)return;
 running=true;
 let run;
 do{
  run=revision;
  try{
   if(pendingIndex){
    pendingIndex=false;
    const next=await saved('',run);
    if(run!==revision)continue;
    historyIndex=next;
    choice||=next.dates[0]||'';
    const dates=next.dates.includes(choice)||!choice?next.dates:[choice,...next.dates];
    picker.replaceChildren(...dates.map(d=>new Option(d,d)));picker.value=choice;
   }
   if(!choice){report.replaceChildren(node('p','No saved days available. Live observations refresh separately.'));continue;}
   const day=await saved('?date='+choice,run);
   if(run===revision)showDay(day);
  }catch(error){
   if(run===revision)report.replaceChildren(node('p','Daily Facts '+choice+' unavailable. '+(error.name==='TimeoutError'?'Request timed out':error.message)+'. Retry after repair.'));
  }
 }while(run!==revision);
 running=false;
}
el('daily-link').onclick=e=>{e.preventDefault();daily.focus();daily.scrollIntoView();};
void loadDaily(true);
`;
