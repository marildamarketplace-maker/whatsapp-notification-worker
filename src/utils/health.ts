import { writeFileSync, renameSync, readFileSync } from 'node:fs';
export const healthPath = '/tmp/whatsapp-worker-health.json';
export type HealthSnapshot = {pid:number; deadline:number; healthy:boolean};
function writeSnapshot(state:HealthSnapshot):void {
  writeFileSync(`${healthPath}.tmp`, JSON.stringify(state), {mode:0o600});
  renameSync(`${healthPath}.tmp`,healthPath);
}
// Legacy mode retains its single-reporter contract.
export function reportProgress(budgetMs: number, healthy = true): void {
  writeSnapshot({pid:process.pid, deadline:Date.now()+budgetMs+10000, healthy});
}
export function healthySnapshot(value:unknown,now=Date.now()):value is HealthSnapshot {
  if(!value||typeof value!=='object')return false;
  const state=value as Partial<HealthSnapshot>;
  return Number.isInteger(state.pid)&&Number(state.pid)>0&&state.healthy===true&&
    typeof state.deadline==='number'&&Number.isFinite(state.deadline)&&state.deadline>now;
}
/** A heartbeat extends only its own deadline; only an explicit successful cycle clears its failure. */
export function createAggregateProgress(
  requiredLoops:readonly string[],
  write:(state:HealthSnapshot)=>void=writeSnapshot,
  now:()=>number=Date.now,
):(loop:string,budgetMs:number,healthy?:boolean)=>void {
  if(requiredLoops.length===0||new Set(requiredLoops).size!==requiredLoops.length)throw new Error('INVALID_HEALTH_LOOPS');
  const states=new Map(requiredLoops.map(name=>[name,{deadline:0,healthy:true}]));
  return (loop,budgetMs,healthy)=>{
    const previous=states.get(loop);
    if(!previous||!Number.isFinite(budgetMs)||budgetMs<0)throw new Error('INVALID_HEALTH_PROGRESS');
    const timestamp=now();
    states.set(loop,{deadline:timestamp+budgetMs+10000,healthy:healthy??previous.healthy});
    const loops=[...states.values()];
    write({pid:process.pid,deadline:Math.min(...loops.map(state=>state.deadline)),
      healthy:loops.every(state=>state.healthy&&state.deadline>timestamp)});
  };
}
export function checkHealth(): boolean {
  try {
    const state:unknown=JSON.parse(readFileSync(healthPath,'utf8'));
    if(!healthySnapshot(state))return false;
    process.kill(state.pid,0);
    return true;
  } catch {return false;}
}
