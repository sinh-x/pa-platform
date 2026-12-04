// Run only in a disposable isolated Linux namespace. This fixture drives the
// built local listener and a real HerdR server; it does not launch a provider.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getDb, closeDb, getDeploymentDir } from '../../packages/pa-core/dist/index.js';
import { recordPiProcessIdentity } from '../../packages/pi-pa/dist/process-identity.js';
import { startSessionDashboard } from '../../packages/pi-pa/dist/session-dashboard-server.js';
import { readProjectDashboardSessions } from '../../packages/pi-pa/dist/project-dashboard-sessions.js';

const [chrome, mockup, evidence] = process.argv.slice(2);
assert.ok(evidence === undefined || evidence === '/fixture/evidence/p3-browser-pairs.json');
assert.ok(chrome?.startsWith('/nix/store/') && mockup === '/fixture/mockup.html', 'Use the isolated machine fixture inputs');
assert.equal(process.env.HOME, '/tmp/fixture-home');
assert.equal(process.env.PA_PLATFORM_CONFIG, '/tmp/fixture-config');
assert.equal(process.env.PA_AI_USAGE_HOME, '/tmp/fixture-usage');
assert.equal(process.env.PA_REGISTRY_DB, '/tmp/fixture-usage/registry.db');
assert.equal(process.env.XDG_RUNTIME_DIR, '/tmp/fixture-runtime');
assert.equal(process.env.PA_DEPLOYMENT_ID, undefined);
// Prevent accidental use in the operator's current PID namespace or configured HerdR session.
assert.equal(process.ppid <= 5 && readFileSync('/proc/1/comm','utf8').trim() === 'bwrap', true, 'Start this runner directly as the disposable sandbox command');
for (const dir of ['/tmp/fixture-home','/tmp/fixture-runtime']) mkdirSync(dir,{mode:0o700});
assert.equal(JSON.parse(execFileSync('herdr', ['session', 'list', '--json'], { encoding: 'utf8' })).sessions.some(session=>session.running), false);
const children = [];
const sleepProcess = join(mkdtempSync('/tmp/dashboard-process-'), 'fake-agent.cjs');
writeFileSync(sleepProcess, 'console.log("PA_WIDGET_FIXTURE_READY");setInterval(()=>{},1000);', { flag: 'wx' });
const commands = (...args) => execFileSync('herdr', ['--session', 'pap386-fixture', ...args], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] });
const observe = (...args) => JSON.parse(commands(...args)).result;
async function waitFor(probe) {
  for (let i = 0; i < 60; i++) { try { const result = await probe(); if (result) return result; } catch { /* source is starting */ } await delay(100); }
  throw new Error('Fixture did not settle');
}
function paneProcess(pane, state) {
  commands('pane', 'run', pane, process.execPath, sleepProcess);
  commands('pane', 'wait-output', pane, '--match', 'PA_WIDGET_FIXTURE_READY', '--timeout', '3500');
  commands('pane', 'report-agent', '--source', 'pap386-fixture', '--agent', 'ppa-pi', '--state', state, pane);
  const row = observe('pane', 'process-info', '--pane', pane).process_info;
  const children = row.foreground_processes.filter(p => p.pid !== row.shell_pid);
  assert.equal(children.length, 1);
  return children[0].pid;
}
const scope = { 'widget-lab': '/tmp/widget', 'docs-lab': '/tmp/docs', 'archive-lab': '/tmp/archive' };
function putDemoTickets() {
  const stages = ['idea','requirement-review','pending-approval','pending-implementation','implementing','review-uat','done'];
  const names = ['Confirm fixture data policy','Inventory fixture fields','Review project switcher','Add capture age labels','Illustrate project navigation','Verify board navigation','Document legacy session cards'];
  const file = (id, fields) => writeFileSync(join('/tmp/fixture-usage/tickets',`${id}.json`), JSON.stringify({ id, ...fields }), { flag: 'wx' });
  ['24','09','21','13','17','16','02'].forEach((id,i) => file(`DEMO-${id}`,{project:'widget-lab',status:stages[i],title:names[i],assignee:[0,1,5,6].includes(i)?'Mira':'Ravi',priority:i===0||i===4?'high':i===6?'low':'medium',blockedBy:i===0?['DEMO-09']:[]}));
  for(let n=100;n<134;n++)file('CLOSED-'+n,{project:'widget-lab',status:'done',title:'Historical fixture ticket',assignee:'Mira',priority:'low'});
  file('DOC-11',{project:'docs-lab',status:'review-uat',title:'Review integration notes',assignee:'Ravi',priority:'medium'});
  file('ARC-04',{project:'archive-lab',status:'idea',title:'Describe historical captures',assignee:'Mira',priority:'low'});
}
async function connect(url) {
  const ws = new WebSocket(url), pending = new Map(); let id = 0;
  await new Promise((resolve, reject) => { ws.addEventListener('open',resolve,{once:true}); ws.addEventListener('error',reject,{once:true}); });
  ws.addEventListener('message', event => { const msg = JSON.parse(event.data), handler = pending.get(msg.id); if (handler) { pending.delete(msg.id); if(msg.error) handler.reject(new Error(msg.error.message)); else handler.resolve(msg.result); } });
  return { close:()=>ws.close(), request: (method,params={}) => new Promise((resolve,reject)=>{pending.set(++id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));}) };
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const addr = server => `http://127.0.0.1:${server.address().port}`;
let browser, candidate, baseline;
try {
  for (const dir of [...Object.values(scope), '/tmp/fixture-config', '/tmp/fixture-usage/tickets']) mkdirSync(dir,{recursive:true});
  writeFileSync('/tmp/fixture-config/config.yaml', JSON.stringify({repos:Object.fromEntries(Object.entries(scope).map(([key,path])=>[key,{path}]))}),{flag:'wx'});
  putDemoTickets();
  children.push(spawn('herdr',['--session','pap386-fixture','server'],{stdio:'ignore'}));
  await waitFor(()=>JSON.parse(execFileSync('herdr',['session','list','--json'],{encoding:'utf8'})).sessions.some(s=>s.name==='pap386-fixture'&&s.running));
  const engineering=observe('workspace','create','--label','Engineering','--cwd',scope['widget-lab'],'--no-focus');
  commands('tab','rename',engineering.tab.tab_id,'Design');
  const analyst=paneProcess(engineering.root_pane.pane_id,'working');
  const reviewerPane=observe('pane','split','--pane',engineering.root_pane.pane_id,'--direction','right').pane;
  const reviewer=paneProcess(reviewerPane.pane_id,'idle');
  const build=observe('tab','create','--workspace',engineering.workspace.workspace_id,'--label','Build','--cwd',scope['widget-lab']);
  const builder=paneProcess(build.root_pane.pane_id,'blocked');
  const detached=spawn(process.execPath,[sleepProcess],{detached:true,stdio:'ignore'}); children.push(detached);
  const docs=observe('workspace','create','--label','Documentation','--cwd',scope['docs-lab'],'--no-focus');
  commands('tab','rename',docs.tab.tab_id,'Review');
  const docReviewer=paneProcess(docs.root_pane.pane_id,'idle');
  const db=getDb();
  const insert=db.prepare('INSERT INTO deployments (deployment_id,team,mode,runtime,binary,pid,repo_root,ticket_id,status) VALUES (?,?,?,\'pi\',\'ppa\',?,?,?,\'running\')');
  [[analyst,'widget-lab','analyst','analyze','DEMO-17'],[reviewer,'widget-lab','reviewer','review','DEMO-16'],[builder,'widget-lab','builder','implement',null],
   [detached.pid,'widget-lab','analyst','analyze',null],[docReviewer,'docs-lab','reviewer','review','DOC-11']].forEach(([pid,key,team,mode,ticket],i)=>{
    const id=`d-00000${i+1}`, dir=getDeploymentDir(id);mkdirSync(dir,{recursive:true});
    assert.equal(recordPiProcessIdentity(id,dir,pid),true);insert.run(id,team,mode,pid,scope[key],ticket);
  });
  closeDb();
  let sessionMode='default';
  candidate=await startSessionDashboard({port:0,projectReaders:{sessions:async()=>{
    const capture=await readProjectDashboardSessions();
    if(sessionMode==='unavailable')return {state:'unavailable',capture:capture.capture,reasons:['fixture-offline']};
    if(sessionMode==='partial'&&capture.state!=='unavailable')return {state:'partial',capture:capture.capture,reasons:['fixture-truncated'],data:{...capture.data,countsComplete:false,rows:capture.data.rows.filter(row=>row.project!=='widget-lab')}};
    if(sessionMode==='without-widget'&&capture.state==='complete')return {...capture,data:{...capture.data,rows:capture.data.rows.filter(row=>row.project!=='widget-lab')}};
    return capture;
  }}});
  const mockBytes=readFileSync(resolve(mockup));
  assert.equal(digest(mockBytes),'58d208d0f0c957734429d8f901bea2efa7257b6a7ba0f9decb7ffad0f8254555');
  baseline=createServer((_req,res)=>{res.setHeader('content-type','text/html; charset=utf-8');res.end(mockBytes);});
  await new Promise(resolve=>baseline.listen(0,'127.0.0.1',resolve));
  const profile=mkdtempSync('/tmp/dashboard-browser-');
  children.push(spawn(chrome,['--headless','--disable-gpu','--force-color-profile=srgb','--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{stdio:'ignore'}));
  const debug=await waitFor(()=>readFileSync(join(profile,'DevToolsActivePort'),'utf8').split('\n')[0]);
  const targets=await (await fetch(`http://127.0.0.1:${debug}/json/list`)).json();
  browser=await connect(targets.find(t=>t.type==='page').webSocketDebuggerUrl);
  const evaluate=async expression=>(await browser.request('Runtime.evaluate',{expression,returnByValue:true})).result.value;
  const observed=[], captures=[];
  for(const width of [1440,390]) {
    await browser.request('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
    await browser.request('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'light'}]});
    for(const [name,host,path] of [['mockup',baseline,'/'],['candidate',candidate,'/']]) {
      for(const view of ['overview','sessions','tickets']) {
        const fragment = name==='mockup'?(view==='overview'?'all/overview':`widget-lab/${view}`):(view==='overview'?'/':`/widget-lab/${view}`);
        const url=addr(host)+path+'#'+fragment;
        await browser.request('Page.navigate',{url});
        if(name==='candidate'&&view==='overview'){
          await waitFor(()=>evaluate(`location.href===${JSON.stringify(url)} && !!document.querySelector('#show-all-projects')`));
          assert.equal(await evaluate(`document.querySelector('h1').textContent==='Active projects overview' && !document.querySelector('#show-all-projects').checked && !document.querySelector('main').innerText.includes('archive-lab')`),true);
          await evaluate(`document.querySelector('#show-all-projects').click()`);
          await waitFor(()=>evaluate(`document.querySelector('h1').textContent==='All projects overview' && document.querySelector('main').innerText.includes('archive-lab')`));
        }
        const state=await waitFor(async()=>evaluate(`location.href===${JSON.stringify(url)} && (${view==='tickets'?"document.querySelectorAll('[data-stage]').length>=6":view==='sessions'?"document.body.innerText.includes('Design') && document.body.innerText.includes('DEMO-16')":"document.body.innerText.includes('archive-lab') || document.body.innerText.includes('Archive Lab')"}) && ({width:innerWidth,client:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth,heading:document.querySelector('h1').textContent,sidebar:document.querySelector('aside').innerText,lanes:[...document.querySelectorAll('[data-stage]')].map(x=>x.dataset.stage),text:document.querySelector('main').innerText,closed:document.querySelectorAll('details[open]').length})`));
        assert.equal(state.width,width);
        assert.equal(state.scroll,state.client,`${name} ${view}: page overflow`);
        assert.doesNotMatch(state.sidebar,/archive.lab/i);
        if(view==='overview')assert.match(state.text,/4 verified-open.*6 (open tickets|outstanding)/);
        if(view==='sessions'){assert.match(state.text,/Engineering/);assert.match(state.text,/Activity unknown/);assert.match(state.text,/Verified-open/);}
        if(view==='tickets') {
          assert.deepEqual(state.lanes.slice(0,6),['idea','requirement-review','pending-approval','pending-implementation','implementing','review-uat']);
          if(name==='mockup')assert.deepEqual(state.lanes.slice(6),['done','rejected','cancelled']);
          else assert.equal(state.lanes.length,6);
          assert.match(state.text,/Blocked by DEMO-09/);assert.equal(state.closed,0);
          assert.equal(await evaluate(`(() => {const board=document.querySelector('[aria-label="Active PA ticket stages"]');board.focus();const columns=new Set([...board.children].map(lane=>lane.offsetLeft));return document.activeElement===board && (innerWidth>500 ? columns.size>1 : columns.size===1);})()`),true);
          await evaluate(`document.activeElement.blur()`);
        }
        const data=(await browser.request('Page.captureScreenshot',{format:'png'})).data;
        const item={width,name,view,heading:state.heading,screenshotSha256:digest(Buffer.from(data,'base64')),browserDocumentWidth:state.scroll};
        observed.push(item);
        if(evidence)captures.push({...item,pngBase64:data});
      }
    }
  }
  const candidateRoot=addr(candidate)+'/';
  const go=async fragment=>{await browser.request('Page.navigate',{url:candidateRoot+'#'+fragment});await waitFor(()=>evaluate(`location.hash===${JSON.stringify('#'+fragment)}`));};
  const refresh=async ()=>{await evaluate(`document.querySelector('#refresh').click()`);await waitFor(()=>evaluate(`!document.querySelector('#refresh').disabled && !document.querySelector('#status').textContent.startsWith('Refreshing')`));};
  const body=()=>evaluate(`document.body.innerText`);
  await go('/archive-lab/overview');
  await waitFor(()=>evaluate(`document.querySelector('h1').textContent==='archive-lab'`));
  assert.match(await body(),/No verified-open sessions observed/);
  await go('/widget-lab/tickets');
  await waitFor(()=>evaluate(`document.querySelectorAll('[data-stage]').length===6`));
  const historyBefore=await browser.request('Page.getNavigationHistory');
  await browser.request('Page.navigateToHistoryEntry',{entryId:historyBefore.entries[historyBefore.currentIndex-1].id});
  await waitFor(()=>evaluate(`document.querySelector('h1').textContent==='archive-lab'`));
  await browser.request('Page.navigateToHistoryEntry',{entryId:historyBefore.entries[historyBefore.currentIndex].id});
  await waitFor(()=>evaluate(`document.querySelector('h1').textContent==='widget-lab / Tickets'`));
  await browser.request('Page.bringToFront');
  const closed=await evaluate(`(() => {const s=[...document.querySelectorAll('summary')].find(x=>x.textContent.startsWith('Closed stages'));s.focus();return document.activeElement===s && !s.parentElement.open;})()`);
  assert.equal(closed,true);
  await browser.request('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',windowsVirtualKeyCode:32,text:' ',unmodifiedText:' '});
  await browser.request('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});
  await waitFor(()=>evaluate(`(() => {const board=document.querySelector('[aria-label="Closed PA ticket stages"]');return board?.closest('details').open && board.textContent.includes('Historical fixture ticket');})()`));
  assert.match(await body(),/Blocked by DEMO-09/);
  await evaluate(`Array.from(document.querySelectorAll('button')).find(x=>x.textContent==='Next closed tickets').click()`);
  await waitFor(()=>evaluate(`document.body.innerText.includes('Document legacy session cards')`));
  assert.match(await body(),/Blocked by DEMO-09/);
  sessionMode='unavailable';
  const idea='/tmp/fixture-usage/tickets/DEMO-24.json', ideaRecord=JSON.parse(readFileSync(idea,'utf8'));
  writeFileSync(idea,JSON.stringify({...ideaRecord,title:'Fresh ticket despite failed sessions'}));
  await refresh();
  await waitFor(()=>evaluate(`document.body.innerText.includes('Fresh ticket despite failed sessions')`));
  assert.match(await body(),/Sessions: unavailable · historical observation/);
  assert.match(await body(),/Tickets: complete/);
  assert.match(await body(),/No verified-open session observed \(historical\)/);
  sessionMode='partial';await refresh();
  assert.match(await body(),/Sessions: partial/);
  assert.match(await evaluate(`document.querySelector('aside').innerText`),/widget-lab[\s\S]*Previously observed/);
  sessionMode='without-widget';await refresh();
  assert.match(await body(),/Sessions: complete/);
  assert.doesNotMatch(await evaluate(`document.querySelector('aside').innerText`),/widget-lab/);
  assert.match(await body(),/widget-lab \/ Tickets/);
  await waitFor(()=>evaluate(`document.body.innerText.includes('Fresh ticket despite failed sessions')`));
  sessionMode='unavailable';await browser.request('Page.reload');
  await waitFor(()=>evaluate(`document.querySelector('#status').textContent.includes('Sessions: unavailable')`));
  assert.doesNotMatch(await evaluate(`document.querySelector('#status').textContent`),/historical/);
  const recovery=['active projects are the default and the all-projects toggle exposes the archive project','archive project reachable and browser back/forward restores exact scope','keyboard opens closed stages','session failure kept history while ticket remained fresh','partial observation kept sidebar membership','complete recovery removed inactive membership without leaving current project','first unavailable session capture was not an empty or historical capture'];
  const manifest={mockupSha256:digest(mockBytes),observed,recovery,limitations:['Fixture agent reports are synthetic over real HerdR protocol.','Elapsed differs from offline mockup; processes are fresh.','Automated layout observations are not independent visual review or human UAT.']};
  if(evidence){
    const bytes=JSON.stringify({...manifest,captures});
    assert.ok(Buffer.byteLength(bytes)<4*1024*1024);
    writeFileSync(evidence,bytes,{flag:'wx',mode:0o600});
    assert.equal(digest(readFileSync(evidence)),digest(bytes));
  }
  console.log(JSON.stringify(manifest));
} finally {
  browser?.close();
  candidate?.close();baseline?.close();
  for(const child of children)child.kill();
}
