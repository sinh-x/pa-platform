import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("native hidden terminal transport disables echo before prompting, restores TTY and does not reuse a prior secret", () => {
  const module = new URL("../operator-terminal.ts", import.meta.url).href;
  const worker = `import {operatorTerminal} from ${JSON.stringify(module)}; const t=operatorTerminal(()=>{}); const a=await t.secret('FIRST:'); console.log('COUNT1='+a.length); a.fill(0); const b=await t.secret('SECOND:'); console.log('COUNT2='+b.length); b.fill(0); console.log('RESTORED='+Boolean(process.stdin.isRaw));`;
  const python = `import os,pty,select,time,sys\npid,fd=pty.fork()\nif pid==0: os.execv(sys.argv[1],[sys.argv[1],'--import=tsx','--input-type=module','-e',sys.argv[2]])\nout=b''; sent=0; end=time.time()+15\nwhile time.time()<end:\n ready,_,_=select.select([fd],[],[],0.1)\n if ready:\n  try: chunk=os.read(fd,65536)\n  except OSError: break\n  if not chunk: break\n  out+=chunk\n  if sent==0 and b'FIRST:' in out: os.write(fd,b'synthetic-tty-fixture\\n'); sent=1\n  if sent==1 and b'SECOND:' in out: os.write(fd,b'other-tty-fixture\\n'); sent=2\n if b'RESTORED=' in out: break\nelse:\n os.kill(pid,9); raise RuntimeError('fixture timeout')\nos.waitpid(pid,0)\nos.close(fd)\nsys.stdout.buffer.write(out)\n`;
  const output = execFileSync("python3", ["-c", python, process.execPath, worker], { encoding: "utf8", timeout: 20000 });
  assert.match(output, /COUNT1=21/); assert.match(output, /COUNT2=17/); assert.match(output, /RESTORED=false/);
  assert.ok(!output.includes("synthetic-tty-fixture")); assert.ok(!output.includes("other-tty-fixture"));
});

test("standalone prompt requires the current code and keeps the foreground terminal through confirmation", () => {
  // Prompt only. No pool, ticket, approval record or return is created here.
  const module = new URL("../cli/commands/worktree.ts", import.meta.url).href;
  const worker = `
    import { worktreePrompt } from ${JSON.stringify(module)};
    import { execFileSync } from "node:child_process";
    for (const scenario of ["yes","enter","wrong","cancel","eof","lost"]) {
      if (scenario === "lost") process.stdin.once("data", () => {
        // Give the controlling terminal to a different group before the second check.
        execFileSync("python3", ["-c", "import os,signal;signal.signal(signal.SIGTTOU,signal.SIG_IGN);os.setpgrp();os.tcsetpgrp(0,os.getpgrp())"], {stdio:"inherit"});
      });
      try { console.log(scenario + "=" + await worktreePrompt.confirm("Disposable prompt")); }
      catch { console.log(scenario + "=blocked"); }
    }
    process.exit(0);
  `;
  const driver = String.raw`
import os,pty,re,select,sys,time,signal
pid,fd=pty.fork()
if not pid:
    os.execv(sys.argv[1],[sys.argv[1],"--import=tsx","--input-type=module","-e",sys.argv[2]])
out=b""
deadline=time.monotonic()+25
try:
    sent=0
    while time.monotonic()<deadline:
        if not select.select([fd],[],[],0.2)[0]: continue
        try: data=os.read(fd,65536)
        except OSError: break
        if not data: break
        out+=data
        prompts=re.findall(rb"Type ([0-9a-f]{8}) to confirm .*?keep it: ",out)
        if len(prompts)>sent:
            key=prompts[-1]
            os.write(fd,[key+b"\n",b"\n",b"wrong\n",b"\x03",b"\x04",key+b"\n"][sent])
            sent+=1
    else: os.kill(pid,signal.SIGKILL)
finally:
    os.close(fd)
    os.waitpid(pid,0)
sys.stdout.buffer.write(out)
`;
  const root = mkdtempSync(join(tmpdir(),"pa-worktree-prompt-"));
  try {
    const output = execFileSync("python3", ["-c",driver,process.execPath,worker], {
      encoding:"utf8", timeout:30000, env:{ PATH:process.env.PATH, HOME:root, PA_REGISTRY_DB:join(root,"absent.db") },
    });
    assert.match(output,/yes=true.*enter=false.*wrong=false.*cancel=blocked.*eof=blocked.*lost=blocked/s);
    assert.match(output,/External process visibility may be incomplete/);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
