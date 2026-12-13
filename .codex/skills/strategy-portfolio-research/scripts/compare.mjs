import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const net = trades => trades.reduce((sum,t) => sum + t.pnl, 0);
const key = t => JSON.stringify([t.strategy,t.symbol,t.direction,t.signalAt]);
const weekMs = 7 * 86400000;
function aggregate(rows, group) {
  const values = new Map();
  for (const t of rows) {
    const name=group(t);
    values.set(name,(values.get(name)??0)+t.pnl);
  }
  return Object.fromEntries([...values].sort(([a],[b]) => String(a).localeCompare(String(b))));
}
function difference(candidate,control,start) {
  const a=new Map(candidate.map(t=>[key(t),t]));
  const b=new Map(control.map(t=>[key(t),t]));
  const added=candidate.filter(t=>!b.has(key(t)));
  const displaced=control.filter(t=>!a.has(key(t)));
  const common=candidate.filter(t=>b.has(key(t)));
  const commonDelta=net(common)-net(common.map(t=>b.get(key(t))));
  const pnl=net(candidate)-net(control);
  assert(Math.abs(pnl-commonDelta-net(added)+net(displaced))<1e-7);
  const changes=[...candidate,...control.map(t=>({...t,pnl:-t.pnl}))];
  const weeks=aggregate(changes,t=>Math.floor((t.exit-start)/weekMs));
  const symbols=aggregate(changes,t=>t.symbol);
  const byStrategy=aggregate(changes,t=>t.strategy);
  return {pnl,common:common.length,commonDelta,added:added.length,addedPnl:net(added),
    addedDelayed:added.filter(t=>t.delayed).length,addedDelayedPnl:net(added.filter(t=>t.delayed)),
    displaced:displaced.length,displacedPnl:net(displaced),weeks,symbols,byStrategy,
    withoutBestWeek:pnl-Math.max(0,...Object.values(weeks)),
    withoutBestSymbol:pnl-Math.max(0,...Object.values(symbols)),
    withoutBestStrategy:pnl-Math.max(0,...Object.values(byStrategy))};
}

export function compare(runs) {
  const base=runs.D.details;
  const {start,end}=base.window;
  assert(Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&end>start,'invalid window');
  for(const arm of ['A','B','C','D']){
    const {details,stats,trades}=runs[arm];
    assert.equal(details.variant,arm);
    for(const field of ['window','composition','revision','execution','config','children','coverage','originalCliSha256','runnerSha256','marketManifestSha256']){
      assert(base[field]!=null,field);
      assert.deepEqual(details[field],base[field],field);
    }
    assert.equal(stats.filled,trades.length);
    assert.equal(stats.delayedFilled,trades.filter(t=>t.delayed).length);
    if(arm==='A'||arm==='B')assert.equal(stats.delayedFilled,0);
    assert.equal(new Set(trades.map(key)).size,trades.length,'ambiguous entry identity');
    for(const t of trades) assert(Number.isFinite(t.pnl)&&t.exit>=start&&t.exit<end&&
      Number.isSafeInteger(t.signalAt)&&t.strategy&&t.symbol.endsWith('USDT')&&['LONG','SHORT'].includes(t.direction));
  }
  const effects={};
  for(const side of ['ALL','LONG','SHORT']){
    const trades=arm=>runs[arm].trades.filter(t=>side==='ALL'||side===t.direction);
    const pairs={};
    for(const [x,y] of ['BA','CA','DC','DB','DA'])pairs[x+'-'+y]=difference(trades(x),trades(y),start);
    effects[side]={...pairs,interaction:pairs['D-C'].pnl-pairs['B-A'].pnl};
  }
  return effects;
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const files=process.argv.slice(2);
  assert.equal(files.length,4,'Pass A B C D replay JSON paths in order');
  console.log(JSON.stringify(compare(Object.fromEntries(files.map((file,i)=>['ABCD'[i],JSON.parse(readFileSync(file,'utf8'))])))));
}
