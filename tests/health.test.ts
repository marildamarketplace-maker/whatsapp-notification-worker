import {describe,it,expect} from 'vitest';
import {createAggregateProgress,healthySnapshot,type HealthSnapshot} from '../src/utils/health.js';
function fixture(){
  let time=100000,last:HealthSnapshot|undefined;
  const report=createAggregateProgress(['messages','commands'],state=>{last=state;},()=>time);
  return{report,advance:(ms:number)=>{time+=ms;},state:()=>last!,healthy:()=>healthySnapshot(last,time)};
}
describe('module aggregate health',()=>{
 it('requires a heartbeat from every mandatory loop',()=>{
  const f=fixture();f.report('messages',1000);expect(f.healthy()).toBe(false);
  f.report('commands',1000);expect(f.healthy()).toBe(true);
 });
 it('a healthy command loop cannot mask failed message processing',()=>{
  const f=fixture();f.report('messages',1000,false);f.report('commands',180000,true);
  expect(f.healthy()).toBe(false);f.report('commands',180000);expect(f.healthy()).toBe(false);
  // Starting the failed loop again is not evidence of recovery.
  f.report('messages',180000);expect(f.healthy()).toBe(false);
  f.report('messages',1000,true);expect(f.healthy()).toBe(true);
 });
 it('a healthy message loop cannot mask a failed command loop',()=>{
  const f=fixture();f.report('commands',1000,false);f.report('messages',180000,true);
  expect(f.healthy()).toBe(false);f.report('commands',1000,true);expect(f.healthy()).toBe(true);
 });
 it('one expired heartbeat remains expired while the other loop progresses',()=>{
  const f=fixture();f.report('messages',1000,true);f.report('commands',180000,true);
  const deadline=f.state().deadline;f.advance(11000);expect(f.healthy()).toBe(false);
  f.report('commands',180000,true);expect(f.state().deadline).toBe(deadline);expect(f.healthy()).toBe(false);
  f.report('messages',1000,true);expect(f.healthy()).toBe(true);
 });
 it('the persisted minimum deadline expires even without further writes',()=>{
  const f=fixture();f.report('messages',1000);f.report('commands',2000);
  expect(healthySnapshot(f.state(),f.state().deadline-1)).toBe(true);
  expect(healthySnapshot(f.state(),f.state().deadline)).toBe(false);
 });
 it('rejects unknown loops and invalid snapshots without changing the legacy shape',()=>{
  const f=fixture();expect(()=>f.report('maintenance',1000)).toThrow('INVALID_HEALTH_PROGRESS');
  expect(healthySnapshot({pid:process.pid,deadline:Date.now()+1000,healthy:true})).toBe(true);
  expect(healthySnapshot({pid:process.pid,deadline:Infinity,healthy:true})).toBe(false);
  expect(healthySnapshot({pid:process.pid,deadline:Date.now()+1000,healthy:'true'})).toBe(false);
 });
});
