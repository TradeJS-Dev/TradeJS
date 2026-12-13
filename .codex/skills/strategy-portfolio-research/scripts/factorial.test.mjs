import {test} from 'node:test';
import assert from 'node:assert/strict';
import {factorialSelection} from './factorial.mjs';
import {compare} from './compare.mjs';

test('changes only priority and delayed eligibility, with no extra offers',()=>{
  const batch={candidates:['x','y','z','q'].map((strategy,i)=>({id:i,strategy,gate:{approved:i!==3}}))};
  const native={ranked:[1,0],pending:[{candidateId:3}]};
  for(const arm of 'ABCD'){
    const result=factorialSelection(arm,['x','y','z','q'],batch,native);
    assert.deepEqual(result.ranked,'AC'.includes(arm)?[0,1]:[1,0]);
    assert.deepEqual(result.pending,'AB'.includes(arm)?[]:native.pending);
  }
  assert.deepEqual(native.ranked,[1,0]);
  assert.throws(()=>factorialSelection('B',[],batch,native));
});
test('attributes displacement and checks scope',()=>{
  const runs={};
  for(const variant of 'ABCD'){
    const delayed='CD'.includes(variant);
    const details={variant,window:{start:0,end:20},composition:'c',revision:'r',execution:{},config:{},children:[],coverage:{},originalCliSha256:'c',runnerSha256:'r',marketManifestSha256:{}};
    const trades=[{strategy:'s',direction:'LONG',symbol:delayed?'AUSDT':'BUSDT',signalAt:1,exit:10,pnl:delayed?5:3,delayed}];
    runs[variant]={details,trades,stats:{filled:1,delayedFilled:Number(delayed)}};
  }
  const result=compare(runs);
  assert.equal(result.ALL['D-B'].pnl,2);
  assert.equal(result.ALL['D-B'].displacedPnl,3);
  assert.equal(result.ALL.interaction,0);
  assert.equal(result.SHORT['D-A'].pnl,0);
  runs.C.details.window.end++;
  assert.throws(()=>compare(runs));
});
