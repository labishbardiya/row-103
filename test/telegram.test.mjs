import assert from 'node:assert/strict';
import test from 'node:test';
import {createLink,readLink,targets} from '../hosted/lib/telegram-link.mjs';
import {openStore} from '../telegram/store.mjs';
import {commands,nextMorning} from '../telegram/chat.mjs';
import {work} from '../telegram/worker.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const key='k'.repeat(32),origin='https://row.example';
const now=Date.parse('2026-12-23T17:35Z'),tomorrow=Date.parse('2026-12-24T02:30Z');
const {repo,path}=targets[0];
const token=createLink('octocat',repo,path,key,now);
const start='/start '+token;
const scan=async (repo,path,account,emit,{chatLogin})=>{
  assert.equal(account,null);
  assert.equal(chatLogin,'octocat');
  emit('Running tests');
  return {path,base:'a'.repeat(40),findings:[{line:220,message:'Timestamp tie'}],original:'SECRET',proposed:'REPAIR',
    challenge:{before:15,after:0,cases:48,ok:true},repairStatus:'verified'};
};
function fixture(t){
  let n=0;
  const dir=mkdtempSync(join(tmpdir(),'row103-chat-'));
  const open=()=>openStore(join(dir,'test.sqlite'),{key,origin});
  let store=open();
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const input=(text,chat=11,at=now,type='private')=>{
    const message={from:{id:chat},chat:{id:chat,type},text};
    const event=typeof text==='string'?{message}:{callback_query:{from:{id:chat},message,data:text.callback_data}};
    store.processUpdate({update_id:++n,...event},at);
    return store.get(chat);
  };
  const messages=[];
  async function drain(at=now){
    while(await store.flush(async (chat,payload)=>messages.push({chat,...payload}),at)) {}
    return messages.at(-1);
  }
  return {input,drain,messages,get store(){return store;},restart(){store.close();store=open();store.recover();}};
}
test('Telegram pairing is bounded, unforgeable by changing login, expires in five minutes and is consumed once', async t=>{
  assert.equal(commands.length,5);
  const longest=createLink('a'.repeat(39),repo,path,key,now);
  assert.equal(longest.length,63);
  assert.equal(readLink('x'+longest.slice(1),key,now),null);
  assert.equal(readLink(longest,key,now+300000),null);
  const f=fixture(t);
  assert.deepEqual(f.input(start,12,now,'group'),{});
  assert.equal(f.input(start).login,'octocat');
  assert.deepEqual(f.input(start,12),{});
  f.restart();
  assert.deepEqual(f.input(start,13),{});
  assert.match((await f.drain()).text,/expired/);
  assert.deepEqual(f.input('disconnect'),{});
});
test('context, stale buttons, duplicate updates, explicit approval and safe reporting',async t=>{
  const f=fixture(t);
  f.input(start);
  f.input("Just switched from offset to cursor pagination because the API was getting slow. Make sure we didn't break anything.");
  const old=(await f.drain()).reply_markup.inline_keyboard[0][0];
  f.input('/scan');
  assert.equal(f.input(old).job,undefined);
  const state=f.input('yeah, especially the session queries');
  assert.equal(state.job.scope,'sessions');
  const task=f.store.tick(now);
  assert.equal(f.store.tick(now),undefined);
  f.store.processUpdate({update_id:1,message:{chat:{id:11,type:'private'},from:{id:11},text:'unlink'}});
  await work(f.store,task,{scan});
  f.store.tick(now);
  const r=await f.drain();
  assert.match(r.text,/15 → 0 across 48/);
  assert.match(r.reply_markup.inline_keyboard[0][0].url,/base=a{40}/);
  f.input('show me the fix');f.input('approve');
  assert.match((await f.drain()).text,/signed-in dashboard/);
  assert.doesNotMatch(JSON.stringify([f.store.get(11),f.messages]),/SECRET|REPAIR/);
});
test('a crash requeues unfinished files, paused state persists and cancellation fences late results',async t=>{
  const f=fixture(t);f.input(start);f.input('/scan');f.input('yes');
  const task=f.store.tick(now);
  f.store.change(task,j=>{j.paths=['a.sql','b.sql'];j.results=[{path:'a.sql'}];});
  f.restart();
  assert.equal(f.input('pause').job.state,'paused');
  assert.equal(f.store.tick(now),undefined);
  f.input('resume');
  const files=[];
  await work(f.store,f.store.tick(now),{scan:async(...args)=>{
    files.push(args[1]);f.input('stop for now');return scan(...args);
  }});
  assert.deepEqual(files,['b.sql']);
  assert.equal(f.store.get(11).job.state,'cancelled');
  assert.equal(f.store.get(11).job.results.length,1);
});
test('morning reminders survive restart, retry transient delivery and keep original date',async t=>{
  const f=fixture(t);f.input(start);
  f.input('Check the changes I pushed today. Let me know in the morning if anything looks off.');
  f.input('yes',11,now+5000);
  assert.equal(nextMorning(now),tomorrow);
  await work(f.store,f.store.tick(now+6000),{scan,discover:async(r,l,at)=>{
    assert.equal(at,now);return {paths:['a.sql'],limited:true};
  }});
  f.restart();
  f.store.tick(tomorrow-1);await f.drain(tomorrow-1);
  const count=f.messages.length;
  f.store.tick(tomorrow);
  await f.store.flush(async()=>{throw Error('offline');},tomorrow);
  f.store.tick(tomorrow+1);await f.drain(tomorrow+1);
  assert.equal(count,f.messages.length);
  assert.match((await f.drain(tomorrow+2500)).text,/Coverage limited/);
  assert.equal(f.messages.length,count+1);
});
test('settings bind a daily scan to its file and disable stale toggles',async t=>{
  const f=fixture(t);f.input(start);f.input('/settings');
  const button=(await f.drain()).reply_markup.inline_keyboard[1][0];
  const daily=f.input(button).daily;
  assert.equal(daily.next,Date.parse('2026-12-23T18:30Z'));
  assert.ok(f.input(button).daily);
  assert.equal(f.store.tick(daily.next-1),undefined);
  assert.equal(f.store.tick(daily.next).job.due,tomorrow);
});

test('remote read-only jobs bind the target, login and time; a publishing credential is refused',async t=>{
  const {remoteScan}=await import('../telegram/remote.mjs');
  const {validScanRequest}=await import('../hosted/lib/telegram-link.mjs');
  const fake=t.mock.method(globalThis,'fetch',async(url,options)=>{
    const input=JSON.parse(options.body);
    const sig=options.headers['X-Row103-Signature'];
    assert.ok(validScanRequest(input,sig,key));
    for(const change of [{path:'other.sql'},{repo:'x/z'},{login:'other'}])assert.ok(!validScanRequest({...input,...change},sig,key));
    assert.ok(!validScanRequest(input,sig,key,input.issued+31000));
    return new Response(JSON.stringify({result:{repo,path,base:'b'.repeat(40),canPublish:true}}));
  });
  await assert.rejects(remoteScan(origin,key)(repo,path,null,()=>{},{chatLogin:'octocat'}),/Unexpected chat scan result/);
  assert.equal(fake.mock.callCount(),1);
});

test('a confirmed migration wakes an idle worker immediately and preserves the session follow-up', async t => {
  const f = fixture(t);
  f.input(start);
  assert.equal(f.store.tick(now), undefined);
  f.input("Just switched from offset to cursor pagination because the API was getting slow. Make sure we didn't break anything.");
  f.input('yeah, especially the session queries');
  assert.match((await f.drain()).text, /session queries/);
  const task = f.store.tick(now + 1);
  assert.equal(task.job.path, path);
  assert.equal(task.job.scope, 'sessions');
  await work(f.store, task, {scan});
  f.store.tick(now + 2);
  assert.match((await f.drain()).text, /15 → 0 across 48/);
});

test('a delivery retry preserves order within one chat while another chat stays responsive', async t => {
  const f = fixture(t);
  f.input(start);
  f.input('/settings');
  f.input('/start', 12);
  await f.store.flush(async () => { throw Error('offline'); }, now);
  await f.drain(now + 1);
  assert.deepEqual(f.messages.map(m => m.chat), [12]);
  await f.drain(now + 2100);
  assert.deepEqual(f.messages.map(m => m.chat), [12,11,11]);
  assert.match(f.messages[1].text, /Connected as/);
  assert.match(f.messages[2].text, /Daily scan/);
});
