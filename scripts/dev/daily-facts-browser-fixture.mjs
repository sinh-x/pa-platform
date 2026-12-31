// Run with daily-facts-isolated.mjs after building the workspace. The listener
// uses a synthetic saved day and never launches PA or inspects a real store.
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { verifyFixturePaths } from "./daily-facts-isolated.mjs";
verifyFixturePaths({ home: process.env.HOME, usage: process.env.PA_AI_USAGE_HOME });
const [playwright, executablePath, shots] = process.argv.slice(2);
const { chromium } = await import(playwright);
const { startSessionDashboard } = await import("../../packages/pi-pa/dist/session-dashboard-server.js");
const { readVisibleCompactFacts } = await import("../../packages/pa-core/dist/index.js");
const { validateCompactFacts } = await import("../../packages/pa-core/dist/facts/compact-model.js");
const sample = JSON.parse(readFileSync(new URL("./daily-facts-sample.json", import.meta.url)));
let now = Date.parse(sample.observedAt);
// Exercise the packaged reader's worker boundary against an empty private
// root before swapping in the synthetic observation used by the browser.
assert.equal((await readVisibleCompactFacts(sample.date, now)).state, "absent");
const browser = await chromium.launch({ executablePath });
try {
 for (const activity of [false, true]) {
  let calls = 0, failure = false, saved = new Map(), gate, override, unsafe=false, delayNext;
  let collectorRequests,afterSaveRead;
  const dailyFacts = {
   now: () => now,
   read: async date => {
    if(delayNext){
     const hold=delayNext;delayNext=undefined;
     const snapshot=await hold();
     if(snapshot)return snapshot;
    }
    if(afterSaveRead){afterSaveRead();afterSaveRead=undefined;}
    if(unsafe)throw Error("unsafe");
    const entry=saved.get(date);
    if(entry)validateCompactFacts(entry.facts,date,now);
    return entry ?? { state: "absent" };
   },
   collect: async request => {
    calls++;
    if (gate) await gate;
    if(collectorRequests){
     collectorRequests.push(request);
     if(request.expectedVersion!==(saved.get(request.date)?.version??null))return {state:"conflict"};
    }
    if (failure) return typeof failure==="object"?failure:{ state: failure===true?"failed":failure };
    const facts = request.date === sample.date ? override ?? sample :
     { ...sample, date: request.date, observedAt:new Date(now).toISOString(), tickets: [], deployments: [] };
    validateCompactFacts(facts,request.date,now);
    const version = String(calls).padStart(64, "0");
    saved.set(facts.date, { state: "observed", facts, version });
    return { state: "saved", observedAt: facts.observedAt, version };
   },
  };
  const server = await startSessionDashboard({ port: 0, dailyFacts, activity: activity ? async () => { throw Error("unexpected"); } : undefined });
  const origin = "http://127.0.0.1:" + server.address().port;
  try {
   for (const [width,height] of [[1440,900],[390,844],[720,450]]) {
    const page = await browser.newPage({viewport:{width,height},timezoneId:"Pacific/Honolulu"});
    const errors=[];
    page.setDefaultTimeout(12000);
    page.on("pageerror",e=>errors.push(e.message));
    saved.clear();
    const before = calls;
    const ready = () => page.waitForFunction(()=>document.querySelector("#status")?.textContent==="Daily Facts updated.");
    const check = async name => {
     console.log("Checking", name, width, activity);
     assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
     if (shots&&activity) await page.screenshot({path:join(shots,"daily-"+name+"-"+width+".png"),fullPage:true});
    };
    await page.goto(origin+(activity?"/projects#daily":"/#daily"));
    await page.waitForURL(origin+"/daily-facts");
    await ready();
    assert.equal(calls,before+1);
    assert.equal(await page.locator("#date").inputValue(),sample.date);
    assert.equal(await page.locator("aside a[href='/activity']").count(),Number(activity));
    assert.deepEqual(await page.locator("#filters strong").allTextContents(),["2","7","4"]);
    assert.equal(await page.locator("tbody tr").count(),7);
    assert.deepEqual(await page.locator("#totals .pill").allTextContents(),["8 Successful","1 Partial","1 Failed","1 Recorded running at 16:00 ICT","1 Unknown"]);
    const totals = await page.locator("#totals").textContent();
    assert.match(totals,/12 active deployments.*11 starts · 1 carried over · 2 unlinked/);
    await check("review");
    const summary = page.locator("tbody summary").first();
    await summary.focus();await page.keyboard.press("Enter");
    await page.locator("tbody .run button").first().click();
    assert.ok(await page.locator("dialog").isVisible());
    await page.keyboard.press("Escape");
    await page.getByText("Needs Attention",{exact:true}).click();
    assert.deepEqual(await page.locator(".groups h2").allTextContents(),["Review outcomes · 2","Recorded running at 16:00 ICT · 1","Other activity · 4"]);
    await check("attention");
    await page.locator("#filters button").first().click();
    assert.equal(await page.locator(".groups article").count(),2);
    await page.getByText("Timeline",{exact:true}).click();
    assert.equal(await page.locator("article.lane").count(),2);
    await page.locator("#filters button").first().click();
    assert.equal(await page.locator("article.lane").count(),7);
    assert.match(await page.locator("article.lane").first().innerText(),/OPS-09/);
    assert.match(await page.locator(".segment").first().getAttribute("aria-label"),/2026-12-26 22:00/);
    assert.equal(await page.locator("#totals").textContent(),totals);
    assert.equal(await page.locator(".segment.point").count(),1);
    assert.match(await page.locator(".segment.point").getAttribute("aria-label"),/13:00/);
    await check("timeline");
    assert.equal(calls,before+1);
    await page.reload(); await ready();
    assert.equal(calls,before+2);
    await page.click("#today");await ready();
    assert.equal(calls,before+3);
    failure=true;
    await page.click("#refresh");await page.waitForSelector("#retry:visible");
    assert.match(await page.locator("#observed").innerText(),/16:00/);
    failure=false;
    await page.click("#previous");await ready();
    assert.equal(await page.locator("tbody tr").count(),0);
    await page.reload();await page.getByText("Saved Daily Facts.",{exact:true}).waitFor();
    assert.equal(calls,before+5);
    assert.deepEqual(errors,[]);
    await page.close();
   }
   // Hold the response beyond the unused-selection lifetime. A status lookup
   // must follow the claimed request, never turn into another collection.
   const page = await browser.newPage();
   await page.clock.install();
   const morning=Date.parse("2026-12-27T02:00:00Z");
   now=morning;
   saved.clear();
   override={...sample,observedAt:new Date(now).toISOString(),tickets:[],deployments:[]};
   await page.goto(origin+"/daily-facts");
   await page.getByText("Daily Facts updated.",{exact:true}).waitFor();
   assert.match(await page.locator("#observed").innerText(),/09:00/);
   const initial=calls;
   now=morning+6*3600000;
   override={...override,observedAt:new Date(now).toISOString(),tickets:[{...sample.tickets[0],work:"comment",title:"<img src=x> Noon change"}]};
   let resume;
   gate=new Promise(resolve=>resume=resolve);
   await page.click("#refresh");
   await page.getByText("Refreshing "+sample.date+"…",{exact:true}).waitFor();
   // Advance both clocks, requiring real status requests after each step.
   // Waiting for the response also prevents a single early poll from passing.
   const advancePending=async (seconds,state="running",stride=10)=>{
    const started=await page.evaluate(()=>performance.now());
    for(let left=seconds;left>0;left-=stride){
     const step=Math.min(stride,left)*1000;
     now+=step;
     await page.clock.fastForward(step);
     const poll=await page.waitForResponse(r=>r.url().includes("/status?date="),{timeout:8000});
     assert.equal((await poll.json()).state,state);
    }
    assert.ok(await page.evaluate(()=>performance.now())-started>=seconds*1000);
   };
   await advancePending(60);
   assert.match(await page.locator("#observed").innerText(),/09:00/);
   assert.equal(await page.locator("tbody tr").count(),0);
   await advancePending(10);
   assert.match(await page.locator("#observed").innerText(),/09:00/);
   assert.equal(calls,initial+1);
   resume();
   await page.getByText("Daily Facts updated.",{exact:true}).waitFor();
   assert.match(await page.locator("#observed").innerText(),/15:00/);
   assert.match(await page.locator("tbody").innerText(),/<img src=x> Noon change/);
   assert.equal(await page.locator("tbody img").count(),0);
   assert.equal(await page.locator("tbody tr").count(),1);
   assert.equal(calls,initial+1);
   // Delay two selection replies and return to the original date. Neither
   // stale reply may post, even when its calendar date matches again.
   const blocked=[];
   await page.route("**/v2/daily-facts/selection?*",async route=>{
    const response=await route.fetch();
    if(blocked.length<2)await new Promise(resolve=>blocked.push(resolve));
    await route.fulfill({response});
   });
   const waitForHeld=async count=>{
    for(let i=0;blocked.length<count&&i<200;i++)await page.waitForTimeout(50);
    assert.equal(blocked.length,count);
   };
   await page.click("#refresh");await waitForHeld(1);
   await page.click("#previous");await waitForHeld(2);
   await page.click("#today");
   await page.getByText("Daily Facts updated.",{exact:true}).waitFor();
   for(const release of blocked.reverse()){
    const returned=page.waitForResponse(r=>r.url().includes("/selection?date="));
    release();await returned;
   }
   await page.unrouteAll({behavior:"wait"});
   await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
   assert.equal(await page.locator("#date").inputValue(),sample.date);
   assert.equal(calls,initial+2);
   assert.match(await page.locator("tbody").innerText(),/Noon change/);
   // A late failure may retain admitted rows, but access loss must hide them.
   const holdRefresh=async()=>{
    gate=new Promise(resolve=>resume=resolve);
    await page.click("#refresh");
    await page.getByText("Refreshing "+sample.date+"…",{exact:true}).waitFor();
    return resume;
   };
   for(const revoked of [false,true]){
    const before=calls;
    const release=await holdRefresh();
    await advancePending(70,"running",35);
    failure=true;
    unsafe=revoked;
    release();
    if(revoked){
     await page.getByText(/check the summary and its permissions/).waitFor();
     assert.equal(await page.locator("#results").isVisible(),false);
    }else{
     await page.getByText(/Refresh failed/).waitFor();
     assert.match(await page.locator("tbody").innerText(),/Noon change/);
    }
    assert.equal(calls,before+1);
    failure=false;
    unsafe=false;
   }
   // Leave the first job running, read a completed day, and return after
   // its cutoff. Only the second job can settle the new visit.
   const beforeQueue=calls;
   saved.set("2026-12-26",{state:"observed",version:"e".repeat(64),facts:{
    ...override,date:"2026-12-26",tickets:[],deployments:[]
   }});
   const releaseFirst=await holdRefresh();
   await advancePending(70,"running",35);
   await page.click("#previous");
   await page.getByText("Saved Daily Facts.",{exact:true}).waitFor();
   assert.equal(await page.locator("tbody tr").count(),0);
   await page.click("#today");
   await page.getByText(/Waiting to gather/).waitFor();
   await advancePending(70,"queued",35);
   assert.equal(calls,beforeQueue+1);
   gate=new Promise(resolve=>resume=resolve);
   override={...override,observedAt:new Date(now).toISOString(),tickets:[]};
   releaseFirst();
   await page.getByText("Refreshing "+sample.date+"…",{exact:true}).waitFor();
   assert.equal(calls,beforeQueue+2);
   override={...override,tickets:[{...sample.tickets[0],work:"comment",title:"Later observation"}]};
   await advancePending(599,"running",200);
   assert.match(await page.locator("tbody").innerText(),/Noon change/);
   resume();
   await page.getByText("Daily Facts updated.",{exact:true}).waitFor();
   assert.match(await page.locator("tbody").innerText(),/Later observation/);
   assert.equal(calls,beforeQueue+2);
   gate=undefined;
   console.log("Verified browser polls through delayed work, failure, access loss and queued return",activity);
   now=Date.parse(sample.observedAt);
   const refresh=async data=>{
    override={...sample,...data};
    await page.click("#refresh");
    await page.getByText("Daily Facts updated.",{exact:true}).waitFor();
   };
   await page.setViewportSize({width:390,height:844});
   await refresh({coverage:{tickets:"complete",deployments:"unavailable"},tickets:sample.tickets.slice(-1),deployments:[]});
   assert.match(await page.locator("#totals").innerText(),/Deployment totals unavailable/);
   assert.deepEqual(await page.locator("#filters strong").allTextContents(),Array(3).fill("Unavailable"));
   for(const view of ["Daily Review","Needs Attention","Timeline"]){
    await page.getByText(view,{exact:true}).click();
    assert.match(await page.locator("#display").innerText(),/Deployment information unavailable/);
    assert.doesNotMatch(await page.locator("#display").innerText(),/No deployment|Other activity · 0/);
    if(view!=="Timeline")assert.match(await page.locator("#display").innerText(),/Active tickets · Unavailable/);
    assert.equal(await page.locator('[data-ticket="APP-18"]').count(),1);
   }
   const created=page.locator("#filters button").first();
   await created.click();
   assert.match(await page.locator("#display").innerText(),/No verified matches/);
   await created.click();
   assert.equal(await page.locator('[data-ticket="APP-18"]').count(),1);
   for(const deployments of ["unavailable","partial","complete"]){
    await refresh({coverage:{tickets:"complete",deployments},tickets:[],deployments:[]});
    const count=deployments==="unavailable"?"Unavailable":"0";
    assert.deepEqual(await page.locator("#filters strong").allTextContents(),Array(3).fill(count));
    for(const view of ["Daily Review","Needs Attention","Timeline"]){
     await page.getByText(view,{exact:true}).click();
     const text=await page.locator("#display").innerText();
     if(view==="Daily Review")assert.ok(text.includes("Active tickets · "+count));
     if(view==="Needs Attention")assert.ok(text.includes("Review outcomes · "+count));
     else if(deployments==="complete")assert.match(text,/No eligible tickets/);
     else assert.match(text,/Ticket information is incomplete/);
     if(deployments!=="complete")assert.doesNotMatch(text,/No eligible tickets|No matching tickets/);
    }
   }
   console.log("Verified missing, partial and complete deployment coverage across ticket views",activity);
   await refresh({coverage:{tickets:"unavailable",deployments:"complete"},tickets:[],deployments:sample.deployments.filter(r=>!r.links.length)});
   assert.deepEqual(await page.locator("#filters strong").allTextContents(),Array(3).fill("Unavailable"));
   assert.match(await page.locator("#totals").innerText(),/2 active deployments/);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
   const unknown={...sample.deployments[2],startedAt:null,endedAt:"2026-12-27T00:30:00.000Z"};
   await refresh({coverage:{tickets:"complete",deployments:"partial"},
    tickets:[sample.tickets[0],sample.tickets[1],{...sample.tickets[3],work:"change"}],
    deployments:[unknown,{...sample.deployments[0],startedAt:"2026-12-27T01:00:00.000Z"}]});
   assert.match(await page.locator("#coverage").innerText(),/across midnight/);
   assert.deepEqual(await page.locator("article.lane .identity a").allTextContents(),["OPS-09","PA-39","APP-19"]);
   assert.match(await page.locator(".segment.point").getAttribute("aria-label"),/Start unknown.*07:30/);
   failure="conflict";
   await page.click("#refresh");
   await page.getByText(/could not save newer work/).waitFor();
   assert.match(await page.locator("#observed").innerText(),/16:00/);
   failure=false;unsafe=true;
   await page.click("#refresh");
   await page.getByText(/check the summary and its permissions/).waitFor();
   assert.equal(await page.locator("#results").isVisible(),false);
   unsafe=false;
   blocked.length=0;
   await page.route("**/v2/daily-facts/clock",async route=>{
    const response=await route.fetch();
    await new Promise(resolve=>blocked.push(resolve));
    await route.fulfill({response});
   });
   await page.click("#previous");await waitForHeld(1);
   await page.click("#previous");await waitForHeld(2);
   assert.equal(await page.locator("#date").inputValue(),"2026-12-25");
   assert.match(await page.locator("#status").innerText(),/2026-12-25/);
   const posts=[];
   page.on("request",req=>{if(req.method()==="POST")posts.push(new URL(req.url()).search);});
   await page.click("#refresh");await waitForHeld(3);
   for(const release of blocked)release();
   await page.unrouteAll({behavior:"wait"});
   await page.getByText("Daily Facts updated.",{exact:true}).waitFor();
   assert.equal(await page.locator("#date").inputValue(),"2026-12-25");
   assert.deepEqual(posts,["?date=2026-12-25"]);
   await page.route("**/v2/daily-facts/clock",r=>r.abort(),{times:1});
   await page.click("#previous");
   await page.getByText(/Could not verify the date/).waitFor();
   await page.click("#refresh");
   await page.getByText("Daily Facts updated.",{exact:true}).waitFor();
   assert.deepEqual(posts,["?date=2026-12-25","?date=2026-12-24"]);
   await page.fill("#date","");
   await page.click("#refresh");
   await page.getByText(/Choose a valid ICT date/).waitFor();
   assert.equal(posts.length,2);
   // Recover the status of the same visit without authorizing a second POST.
   // First show an uncertain reply, then return each terminal result.
   override=sample;
   for(const [state,expected] of [
    ["ready",/Daily Facts updated/],["failed",/Refresh failed/],["conflict",/could not save/],
    ["unresolved",/earlier process ended/],["changed",/access changed/],["unavailable",/check the summary/],
    ["unconfirmed",/Could not confirm the save/]
   ]){
    const prior=posts.length;
    let reads=0;
    await page.route("**/v2/daily-facts/status?*",async route=>{
     const response=await route.fetch();
     const snapshot=await response.json();
     const outcome=++reads===1?"unconfirmed":state;
     if(["changed","unavailable"].includes(outcome))
      await route.fulfill({status:outcome==="changed"?409:503,json:{error:outcome}});
     else await route.fulfill({response,json:{...snapshot,state:outcome}});
    });
    await page.click("#today");
    await page.getByText("Check status",{exact:true}).click();
    await page.waitForFunction(()=>!document.querySelector("#retry").hidden||
      !document.querySelector("#status").textContent.includes("Could not confirm"));
    await page.locator("#status").filter({hasText:expected}).waitFor();
    assert.equal(reads,2);
    assert.equal(posts.length,prior+1);
    if(["changed","unavailable"].includes(state))assert.equal(await page.locator("#results").isVisible(),false);
    await page.unrouteAll({behavior:"wait"});
   }
   for(const [reason,text] of [["unsupported",/installation owner/],["unsafe",/storage location/],
      ["invalid",/summary format/],["unavailable",/ticket and deployment sources/],["busy",/PA is busy/]]){
    failure={state:"failed",reason};
    await page.click("#today");
    await page.locator("#status").filter({hasText:text}).waitFor();
    assert.equal(await page.locator("#retry").isVisible(),reason==="busy");
   }
   failure=false;
   await page.setViewportSize({width:1440,height:900});
   await page.getByText("Daily Review",{exact:true}).click();
   await refresh(sample);
   const timeline=page.getByText("Timeline",{exact:true});
   const done=page.locator("#filters button").last();
   for(const button of [timeline,done]){
    const before=calls;
    gate=new Promise(resolve=>resume=resolve);
    await page.click("#refresh");
    await page.getByText("Refreshing "+sample.date+"…",{exact:true}).waitFor();
    await button.focus();
    resume();
    await page.getByText("Daily Facts updated.",{exact:true}).waitFor();
    assert.equal(await button.evaluate(n=>n===document.activeElement),true);
    await page.keyboard.press("Space");
    assert.equal(await button.getAttribute("aria-pressed"),"true");
    assert.equal(calls,before+1);
   }
   await done.click();
   gate=new Promise(resolve=>resume=resolve);
   override={...sample,coverage:{tickets:"unavailable",deployments:"complete"},tickets:[],deployments:[]};
   await page.click("#refresh");
   await page.getByText("Refreshing "+sample.date+"…",{exact:true}).waitFor();
   await done.focus();
   resume();
   await page.getByText("Daily Facts updated.",{exact:true}).waitFor();
   assert.ok(await done.isDisabled());
   assert.equal(await page.evaluate(()=>document.activeElement.id),"status");
   await page.getByText("Daily Review",{exact:true}).click();
   await refresh(sample);
   const summary=page.locator("tbody summary").first();
   for(const retain of [true,false]){
    gate=new Promise(resolve=>resume=resolve);
    await page.click("#refresh");
    await page.getByText("Refreshing "+sample.date+"…",{exact:true}).waitFor();
    if(!await page.locator("tbody details").first().evaluate(d=>d.open)){
     await summary.focus();await page.keyboard.press("Enter");
    }
    await page.locator("tbody .run button").first().focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector("dialog[open]");
    override=retain?{...sample,deployments:sample.deployments.map((r,i)=>i?r:{...r,result:"successful",endedAt:"2026-12-27T03:11:00.000Z"})}
      :{...sample,tickets:[],deployments:[]};
    resume();
    await page.waitForFunction(()=>document.querySelector("#status").textContent==="Daily Facts updated.");
    assert.equal(await page.locator("dialog").isVisible(),retain);
    assert.equal(await page.evaluate(()=>document.activeElement.id),retain?"close":"status");
    if(retain){
     assert.match(await page.locator("#run-time").innerText(),/10:11/);
     await page.keyboard.press("Escape");
     assert.ok(await page.locator("tbody details").first().evaluate(d=>d.open));
    }
   }
   gate=undefined;
   override=sample;
   const second=await browser.newPage();
   let reading;
   const started=new Promise(resolve=>reading=resolve);
   delayNext=async()=>{reading();await new Promise(resolve=>setTimeout(resolve,4000));};
   const countBefore=calls;
   await page.click("#today");await started;
   await second.goto(origin+"/daily-facts");
   await page.getByText("Daily Facts updated.",{exact:true}).waitFor();
   await second.getByText("Daily Facts updated.",{exact:true}).waitFor();
   assert.equal(calls,countBefore+2);
   await second.close();
   // Discard the entire partial result when a continuation changes.
   let selections=0;
   await page.route("**/v2/daily-facts/selection?*",async route=>{
    const response=await route.fetch(),snapshot=await response.json();
    if(++selections===1)snapshot.facts.next="11111111-1111-1111-1111-111111111111";
    await route.fulfill({response,json:snapshot});
   });
   await page.click("#refresh");
   await page.getByText("Daily Facts updated.",{exact:true}).waitFor();
   assert.equal(selections,2);
   assert.equal(calls,countBefore+3);
   await page.unrouteAll({behavior:"wait"});
   const [ticket]=sample.tickets;
   const show=async label=>page.getByText(label,{exact:true}).click();
   const prior="2026-12-26";
   const start="2026-12-26T16:30:00.000Z";
   const firstDay={...sample.deployments[0],startedAt:start};
   const nextDay={...firstDay,result:"successful",endedAt:"2026-12-26T17:15:00.000Z"};
   saved.set(prior,{state:"observed",version:"d".repeat(64),facts:{
    ...sample,date:prior,tickets:[ticket],deployments:[firstDay]
   }});
   await page.click("#previous");
   await page.getByText("Saved Daily Facts.",{exact:true}).waitFor();
   await show("Needs Attention");
   assert.match(await page.locator(".groups").innerText(),/Running at midnight · 1/);
   await page.locator(".groups summary").click();
   assert.match(await page.locator(".groups .run").innerText(),/23:30.*Running at midnight/);
   assert.doesNotMatch(await page.locator(".groups .run").innerText(),/00:15|Successful/);
   await show("Timeline");
   const bar=page.locator(".segment").first();
   assert.equal(await bar.getAttribute("href"),null);
   await bar.focus();await page.keyboard.press("Enter");
   assert.match(await page.locator("#run-time").innerText(),/Running at midnight/);
   await page.keyboard.press("Escape");
   assert.equal(await bar.evaluate(n=>n===document.activeElement),true);
   assert.equal(await page.locator("article.lane .identity a").getAttribute("href"),"/#/ops/tickets/OPS-09");
   await done.click();
   await page.click("#refresh");await page.getByText("Saved Daily Facts.",{exact:true}).waitFor();
   await show("Needs Attention");
   assert.equal(await done.getAttribute("aria-pressed"),"true");
   assert.equal(await page.locator(".groups article").count(),0);
   assert.equal(await page.locator(".groups section").count(),3);
   override={...sample,tickets:[ticket],deployments:[nextDay]};
   const beforeToday=calls;
   for(const fail of [true,false]){
    blocked.length=0;
    await page.route("**/v2/daily-facts/clock",async route=>{
     await new Promise(resolve=>blocked.push(resolve));
     await (fail?route.abort():route.continue());
    },{times:1});
    await page.click("#today");await waitForHeld(1);
    assert.equal(await page.locator("#date").inputValue(),sample.date);
    assert.equal(await page.locator("#results").isVisible(),false);
    assert.equal(await page.locator("[data-ticket]").count(),0);
    assert.equal(calls,beforeToday);
    blocked[0]();
    if(fail){
     await page.getByText(/Could not verify the date/).waitFor();
     assert.equal(await page.locator("#results").isVisible(),false);
     await page.click("#previous");
     await page.getByText("Saved Daily Facts.",{exact:true}).waitFor();
     await done.click();
    }
   }
   await page.getByText("Daily Facts updated.",{exact:true}).waitFor();
   assert.equal(calls,beforeToday+1);
   assert.equal(await done.getAttribute("aria-pressed"),"false");
   assert.match(await page.locator(".groups section").last().innerText(),/Other activity · 1/);
   await show("Timeline");
   assert.match(await bar.getAttribute("aria-label"),/Overnight.*23:30.*00:15.*Successful/);
   assert.equal(await bar.evaluate(n=>n.style.left),"0%");
   const earlier={...sample.deployments.at(-1),startedAt:start,links:firstDay.links};
   await refresh({tickets:[ticket],deployments:[earlier]});
   assert.match(await bar.getAttribute("aria-label"),/Started earlier.*End unknown/);
   assert.doesNotMatch(await page.locator("#display").innerText(),/Overnight/);
   assert.match(await page.locator("#totals").innerText(),/0 starts · 0 carried over.*1 started earlier/);
   await show("Needs Attention");
   const review=page.locator(".groups section").first();
   assert.match(await review.innerText(),/OPS-09/);
   for(const extra of [earlier,{...sample.deployments[2],links:firstDay.links}]){
    await refresh({tickets:[ticket],deployments:[extra,firstDay]});
    assert.match(await review.innerText(),/OPS-09/);
    assert.equal(await page.locator(".groups article").count(),1);
   }
   const comment={...ticket,work:"comment"},changed={...sample.tickets[3],work:"change"};
   for(const deployments of ["complete","partial"]){
    await refresh({tickets:[comment,changed],deployments:[],coverage:{tickets:"complete",deployments}});
    for(const label of ["Daily Review","Needs Attention","Timeline"]){
     await show(label);
     const row=page.locator('[data-ticket="OPS-09"]');
     assert.match(await row.innerText(),deployments==="complete"?/Comment only · No deployment/:/No verified deployment/);
     assert.doesNotMatch(await page.locator('[data-ticket="APP-19"]').innerText(),/Comment only|In progress/);
    }
   }
   const withheld={...nextDay,links:[],linkGaps:{launch:"withheld",current:"withheld"}};
   const unknownLink={...unknown,links:[],linkGaps:{launch:"unknown"}};
   await refresh({tickets:[],deployments:[withheld,unknownLink,sample.deployments.at(-1)],
    coverage:{tickets:"unavailable",deployments:"partial"}});
   assert.equal(await page.locator(".segment").count(),3);
   assert.equal(await page.locator('section.lane[data-ticket="Withheld or unknown links"] .segment').count(),2);
   assert.match(await page.locator("#totals").innerText(),/1 unlinked/);
   assert.equal(await page.locator('section.lane[data-ticket="Without a ticket"] .segment').count(),1);
   // Two admitted links share one run. A failed outcome takes precedence
   // over a running outcome on the same ticket.
   const sibling={...ticket,id:"OPS-10"};
   const shared={...sample.deployments[0],links:[
    {ticketId:ticket.id,role:"launch"},{ticketId:sibling.id,role:"current"}
   ]};
   await refresh({tickets:[ticket,sibling],deployments:[shared,{...sample.deployments[2],links:firstDay.links}]});
   for(const label of ["Daily Review","Needs Attention","Timeline"]){
    await show(label);
    assert.match(await page.locator("#totals").innerText(),/2 active deployments/);
    assert.equal(await page.locator('details [data-run="d-000001"]').count(),2);
    assert.equal(await page.locator('[data-ticket="OPS-09"]').count(),1);
    if(label==="Needs Attention")assert.match(await review.innerText(),/OPS-09/);
   }
   await page.close();
   // Hide a default visit between selection and collection. On activation
   // it must still follow the server day across midnight.
   const tab=await browser.newPage();
   override=sample;
   const beforeHide=calls;
   await tab.route("**/v2/daily-facts/selection?*",async route=>{
    const response=await route.fetch();
    await tab.evaluate(()=>Object.defineProperty(document,"visibilityState",{value:"hidden",configurable:true}));
    await route.fulfill({response});
   },{times:1});
   await tab.goto(origin+"/daily-facts");
   await tab.locator("#observed").filter({hasText:"16:00"}).waitFor();
   assert.equal(calls,beforeHide);
   await tab.evaluate(()=>{
    delete document.visibilityState;
    document.dispatchEvent(new Event("visibilitychange"));
   });
   const updated=()=>tab.getByText("Daily Facts updated.",{exact:true}).waitFor();
   await updated();
   assert.equal(calls,beforeHide+1);
   assert.equal(await tab.evaluate(()=>history.state.date),null);
   now+=86400000;
   await tab.click("#refresh");await updated();
   assert.equal(await tab.locator("#date").inputValue(),"2026-12-28");
   failure=true;
   await tab.click("#previous");
   await tab.getByText(/Refresh failed/).waitFor();
   failure=false;
   await tab.click("#refresh");
   await tab.getByText("Retry",{exact:true}).waitFor();
   const beforeExpiry=calls;
   now+=61000;
   await tab.click("#retry");
   await tab.getByText(/previous request expired/).waitFor();
   assert.equal(calls,beforeExpiry);
   assert.equal(await tab.locator("tbody tr").count(),7);
   assert.match(await tab.locator("#observed").innerText(),/16:00/);
   assert.equal(await tab.locator("#retry").innerText(),"Refresh");
   await tab.focus("#next");
   await tab.keyboard.press("Enter");await updated();
   assert.equal(await tab.evaluate(()=>document.activeElement.id),"date");
   assert.equal(await tab.locator("#date").inputValue(),"2026-12-28");
   await tab.close();
   now=Date.parse(sample.observedAt);
   if(activity){
    // Real browser POSTs either side of settlement. The synthetic PA
    // rejects stale versions just as the command does, even at equal times.
    const isCollect=r=>r.url().includes("/v2/daily-facts/collect?");
    const replay=async(page,visit,date)=>{
     const statuses=await page.evaluate(async({visit,date})=>{
      const headers={"X-PPA-Sessions":"1","X-PA-Visit":visit};
      const send=async(action,method)=>fetch("/v2/daily-facts/"+action+"?date="+date,{method,headers,credentials:"omit"});
      const post=await send("collect","POST"),status=await send("status","GET");
      return [post.status,status.status,(await status.json()).state];
     },{visit,date});
     assert.deepEqual(statuses,[409,200,"ready"]);
    };
    for(const leave of [false,true]){
     saved.clear();
     const p=await browser.newPage(),reads=[],posts=[],before=calls;
     let clocks=0;
     p.on("request",r=>{
      if(r.url().endsWith("/v2/daily-facts/clock"))clocks++;
      if(isCollect(r))posts.push(r.headers()["x-pa-visit"]);
     });
     await p.route("**/v2/daily-facts/selection?date="+sample.date,async route=>{
      reads.push(route.request().headers()["x-pa-visit"]);
      if(reads.length>1)return route.continue();
      const bound=await route.fetch();
      assert.equal(bound.status(),200);
      if(leave)await p.evaluate(()=>document.querySelector("#previous").click());
      await route.abort("connectionreset");
     });
     await p.goto(origin+"/daily-facts");
     await p.getByText("Daily Facts updated.",{exact:true}).waitFor();
     assert.ok(reads[0]);
     assert.deepEqual(reads,leave?[reads[0]]:[reads[0],reads[0]]);
     assert.equal(clocks,leave?2:1);
     assert.equal(posts.length,1);
     assert.equal(posts[0]===reads[0],!leave);
     const date=leave?prior:sample.date;
     assert.equal(await p.locator("#date").inputValue(),date);
     await replay(p,posts[0],date);
     if(leave){
      const lookup=p.waitForRequest(r=>r.url().includes("/v2/daily-facts/selection?"));
      await p.reload();
      await p.getByText("Saved Daily Facts.",{exact:true}).waitFor();
      await replay(p,(await lookup).headers()["x-pa-visit"],date);
     }
     assert.equal(calls,before+1);
     await p.close();
    }
    console.log("Verified lost selection, supersession, replay denial and read-only status");
    for(const mode of ["create","refresh","in-flight","foreign","past-queued","past-late"]){
     const past=mode.startsWith("past"),date=past?prior:sample.date;
     const before=calls;
     saved.clear();
     if(mode==="refresh")saved.set(date,{state:"observed",version:"a".repeat(64),facts:sample});
     collectorRequests=[];
     let release,deliver;
     gate=new Promise(resolve=>release=resolve);
     const held=new Promise(resolve=>deliver=resolve);
     const a=await browser.newPage(),b=await browser.newPage();
     for(const p of [a,b])await p.addInitScript(d=>history.replaceState({date:d},""),date);
     const first=a.waitForResponse(isCollect);
     await a.goto(origin+"/daily-facts");
     assert.equal((await (await first).json()).state,"running");
     const reads=[];
     if(mode==="in-flight"){
      b.on("response",r=>{if(r.url().includes("/v2/daily-facts/selection?"))reads.push([r.status(),r.request().headers()["x-pa-visit"]]);});
      // Hold B's stale read until A's receipt has been checked. Selection
      // has to retry with the same visit before it can send the POST.
      delayNext=async()=>{
       await new Promise(resolve=>{
        afterSaveRead=()=>setImmediate(resolve);
        release();
       });
       return {state:"absent"};
      };
     }
     if(mode!=="past-queued")await b.route("**/v2/daily-facts/collect?*",async route=>{
      await held;await route.continue();
     });
     const sent=b.waitForRequest(isCollect),secondReply=b.waitForResponse(isCollect);
     await b.goto(origin+"/daily-facts");const submitted=await sent;
     if(mode==="past-queued")assert.equal((await (await secondReply).json()).state,"queued");
     if(mode==="in-flight"){
      assert.ok(reads[0][1]);
      assert.deepEqual(reads,[[503,reads[0][1]],[200,reads[0][1]]]);
     }else for(const p of [a,b])assert.match(await p.locator("#status").innerText(),new RegExp(date));
     assert.equal(calls,before+1);
     release();
     await a.getByText("Daily Facts updated.",{exact:true}).waitFor();
     const winner=saved.get(date);
     if(mode==="foreign")saved.set(date,{...winner,version:"f".repeat(64)});
     if(!past)override={...sample,tickets:[...sample.tickets,
      {...ticket,id:"APP-970",title:"Later work",work:"comment"}]};
     deliver();
     assert.ok((await secondReply).ok());
     if(mode==="foreign"){
      await b.getByText(/could not save newer work/).waitFor();
      assert.equal(saved.get(date).version,"f".repeat(64));
     }else{
      await b.getByText("Daily Facts updated.",{exact:true}).waitFor();
      if(past)assert.equal(await a.locator("#observed").innerText(),await b.locator("#observed").innerText());
      else await b.getByText("Later work",{exact:true}).waitFor();
     }
     if(past)await replay(b,submitted.headers()["x-pa-visit"],date);
     assert.equal(calls,before+(past?1:2));
     if(!past){
      assert.equal(collectorRequests[1].expectedVersion,winner.version);
      assert.equal(collectorRequests[1].operation,"refresh-today");
     }
     await a.close();await b.close();
     override=sample;gate=undefined;collectorRequests=undefined;
     console.log("Verified overlapping visits",mode);
    }
    // Place the page boundary among the deployments. Use the real
    // response bytes and continuation rather than stitching test data.
    const large=structuredClone(sample);
    for(let n=0;n<1024;n++)large.tickets.push({...ticket,id:"OPS-"+(1000+n),work:"comment",title:"a ".repeat(940)});
    const size=row=>Buffer.byteLength(JSON.stringify(row))+1;
    const room=2*1024*1024-1024-large.tickets.reduce((sum,row)=>sum+size(row),0);
    assert.ok(room>600);
    large.tickets.at(-1).title+="x".repeat(room-600);
    assert.ok(Buffer.byteLength(JSON.stringify(large))>2*1024*1024);
    override=large;saved.clear();
    const before=calls,wide=await browser.newPage(),parts=[];
    wide.on("response",response=>{
     if(response.url().includes("/v2/daily-facts/status?")&&response.status()===200)parts.push(response.body());
    });
    await wide.goto(origin+"/daily-facts");
    await wide.getByText("Daily Facts updated.",{exact:true}).waitFor();
    const bytes=await Promise.all(parts);
    assert.equal(bytes.length,2);
    assert.ok(bytes.every(buf=>buf.length<=2*1024*1024));
    const pages=bytes.map(buf=>JSON.parse(buf.toString()).facts);
    assert.ok(pages[0].next&&pages[0].deployments.length>0&&pages[1].deployments.length>0);
    assert.deepEqual(pages.flatMap(part=>part.deployments),sample.deployments);
    assert.equal(await wide.locator("tbody tr").count(),large.tickets.length);
    assert.deepEqual(await wide.locator("#filters strong").allTextContents(),["2","1031","4"]);
    assert.match(await wide.locator("#totals").innerText(),/12 active deployments/);
    for(const run of [sample.deployments[0],sample.deployments.at(-1)])
     assert.equal(await wide.locator('[data-run="'+run.id+'"]').count(),1);
    assert.equal(calls,before+1);
    console.log("Verified multi-page totals and deployments",bytes.map(buf=>buf.length));
    // No timeout or fresh clock alone can release a surviving group.
    // Once it has actually exited, a distinct visit may collect again.
    override=sample;
    let exited=false;
    failure={state:"unresolved",groupExited:()=>exited};
    await wide.click("#today");
    await wide.getByText(/earlier process ended/).waitFor();
    const stopped=calls;
    failure=false;
    const blocked=wide.waitForResponse(r=>isCollect(r.request()));
    await wide.click("#today");
    assert.equal((await blocked).status(),503);
    await wide.getByText(/earlier process ended/).waitFor();
    assert.equal(calls,stopped);
    exited=true;
    await wide.click("#today");
    await wide.getByText("Daily Facts updated.",{exact:true}).waitFor();
    assert.equal(calls,stopped+1);
    console.log("Verified a fresh visit after confirmed group exit");
    await wide.close();
   }
  } finally { server.close(); }
 }
 console.log("Both hosts passed Daily Facts navigation, review, attention, timeline and refresh checks.");
} finally { await browser.close(); }
