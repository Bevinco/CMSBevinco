import test from "node:test";
import assert from "node:assert/strict";
import { createCmsStore, changesFor, mergeIndependent } from "../server/cms-store.js";

function pair() {
  let data = { reports: [{ id: "a", n: 1 }, { id: "b", n: 2 }], clients: [], periods: [], presence: {} };
  let version = 1, fault = false;
  const requests = [];
  async function request(path, options) {
    if (fault) return Response.json({code:"57014"}, {status:500});
    if (path.includes("/rpc/")) {
      const {expected_at, changes} = JSON.parse(options.body);
      if (expected_at !== String(version)) return Response.json(null);
      requests.push(changes);
      for (const [k, list] of Object.entries(changes.lists)) {
        data[k] = list.map(i => typeof i === "number" ? data[k][i] : i);
      }
      Object.assign(data,changes.fields);
      return Response.json(String(++version));
    }
    return Response.json([{ data, updated_at: String(version) }]);
  }
  const make = () => createCmsStore({url:"http://mock", headers:()=>({}), status:{}, prepare:()=>{}, request});
  return { a:make(), b:make(), requests, fail:v=>{fault=v;} };
}

test("changes preserve ordering and only send changed records", () => {
  const [a,b,c] = ["a","b","c"].map(id=>({id}));
  const patch = changesFor({ reports:[a,b,c], users:[] }, {reports:[c,a,{...b,n:4}]});
  assert.deepEqual(patch.lists.reports,[2,0,{id:"b",n:4}]);
  assert.equal(Object.keys(patch.fields).length,0);
});
test("two servers merge disjoint changes without losing either", async () => {
  const {a,b}=pair();
  const p=await a.read(), q=await b.read();
  p.reports[0].n=100; q.reports[1].n=200;
  await a.write(p); await b.write(q);
  assert.deepEqual((await a.read()).reports.map(x=>x.n),[100,200]);
  q.reports[1].n=300; await b.write(q);
  assert.deepEqual((await a.read()).reports.map(x=>x.n),[100,300]);
});
test("same-record conflict never overwrites the first writer", async () => {
  const {a,b}=pair();
  const p=await a.read(), q=await b.read();
  p.reports[0].n=4; q.reports[0].n=5;
  await a.write(p);
  await assert.rejects(b.write(q),{status:409});
  assert.equal((await b.read()).reports[0].n,4);
});
test("save failure never publishes dirty data or switches to sample data", async () => {
  const {a,fail}=pair();
  const p=await a.read(); p.reports.length=0;
  fail(true);
  await assert.rejects(a.write(p),{status:503});
  await assert.rejects(a.read(),{status:503});
  fail(false);
  assert.equal((await a.read()).reports.length,2);
});
test("independent deletes, additions and other keys survive concurrent edits", () => {
  const [a,b,c,d] = ["a","b","c","d"].map(id=>({id}));
  const output=mergeIndependent({reports:[a,b]},{reports:[b,c]},{reports:[d,a,b],users:[a]});
  assert.deepEqual(output,{reports:[d,b,c],users:[a]});
});
test("no-op changes do not touch the database",async()=>{
  const {a,requests}=pair();
  await a.write(await a.read());
  assert.equal(requests.length,0);
});
