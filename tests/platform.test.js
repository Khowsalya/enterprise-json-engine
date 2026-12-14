import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {hash,byteLength} from '../src/platform/web.js';
import {createBrowserQueryClient,executePlan} from '../src/browser/index.js';
test('portable hash and UTF8 bytes',async()=>{const s='₹ தமிழ்';assert.equal(byteLength(s),Buffer.byteLength(s));assert.equal(await hash(s),createHash('sha256').update(s).digest('hex'));});
test('browser client caches plan, not result',async()=>{let calls=0;const c=createBrowserQueryClient({llm:async()=>{calls++;return '{"op":"sum","path":"data"}';}});assert.equal((await c.ask([1,2],'sum')).value,3);assert.equal((await c.ask([4,5],'sum')).value,9);assert.equal(calls,1);});
test('browser rejects provider credentials',()=>{assert.throws(()=>createBrowserQueryClient({apiKey:'secret'}));assert.throws(()=>createBrowserQueryClient());});
test('browser core enforces UTF8 output budget',()=>assert.throws(()=>executePlan('₹',{op:'get',path:'data'},{maxResultBytes:4}))); 
