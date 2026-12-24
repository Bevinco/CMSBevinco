import test from "node:test";
import assert from "node:assert/strict";
import { createCmsStore, changesFor, mergeIndependent, normalizeAgainst, cloneJson } from "../server/cms-store.js";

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

// Memory fix of 2026-12-24: unchanged rows are shared instead of copied.
function randomStore(rnd) {
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const value = (depth = 0) => pick([
    () => Math.round(rnd() * 100) / 4, () => "ñandú " + Math.floor(rnd() * 9), () => null, () => rnd() < 0.5, () => -0,
    () => depth > 2 ? 1 : { a: value(depth + 1), b: value(depth + 1) }, () => depth > 2 ? [] : [value(depth + 1), value(depth + 1)],
  ])();
  const rows = (n, prefix) => Array.from({ length: n }, (_, i) => ({ id: prefix + i, v: value(), w: value() }));
  return { store: JSON.parse(JSON.stringify({ reports: rows(8, "r"), clients: rows(4, "c"), periods: rows(3, "p"), presence: { x: "a" }, loose: [value(), value()], migrations: { m: true } })), value, pick };
}
test("the shared copy is identical to a full JSON copy and sends the same changes", () => {
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let round = 0; round < 400; round++) {
    const { store: base, value, pick } = randomStore(rnd);
    const live = cloneJson(base);
    assert.deepStrictEqual(live, base);
    for (let n = 0; n < 4; n++) pick([
      () => { const row = pick(live.reports); if (row) row.v = value(); },
      () => { const row = pick(live.clients); if (row) row.extra = undefined; },
      () => { live.reports.unshift({ id: "new" + n + round, v: value(), when: new Date(0), gone: undefined }); },
      () => { live.reports.splice(Math.floor(rnd() * 8), 1); },
      () => { live.reports.reverse(); },
      () => { live.loose = [undefined, value()]; },
      () => { live.presence.y = "b"; },
      () => { live.fresh = [{ id: 1, u: undefined }]; live.nothing = undefined; },
      () => { delete live.migrations; },
    ])();
    const full = JSON.parse(JSON.stringify(live)), shared = normalizeAgainst(base, live);
    assert.deepStrictEqual(shared, full);
    assert.deepStrictEqual(changesFor(base, shared), changesFor(base, full));
  }
});
test("unchanged rows are shared and live objects never reach the cache", async () => {
  const base = { reports: [{ id: "a", d: { n: 1 } }, { id: "b", d: { n: 2 } }], clients: [], periods: [] };
  const live = cloneJson(base); live.reports[1].d.n = 3;
  const next = normalizeAgainst(base, live);
  assert.equal(next.reports[0], base.reports[0]);
  assert.equal(next.clients, base.clients);
  assert.notEqual(next.reports[1], live.reports[1]);
  assert.notEqual(next.reports[1].d, live.reports[1].d);
  const { a } = pair();
  const p = await a.read(); p.reports[0].n = 50; await a.write(p);
  p.reports[0].n = 99; p.reports[1].n = 99;
  assert.deepEqual((await a.read()).reports.map(x => x.n), [50, 2]);
});
test("a deep-frozen snapshot survives reads, writes and merges", async () => {
  const freeze = (v) => { if (v && typeof v === "object") { Object.values(v).forEach(freeze); Object.freeze(v); } return v; };
  const rows = freeze([{ id: "a", d: { n: 1 } }, { id: "b", d: { n: 2 } }]);
  let version = 1, data = freeze({ reports: rows, clients: [], periods: [] });
  const request = async (path, options) => {
    if (!path.includes("/rpc/")) return { ok: true, json: async () => [{ data, updated_at: String(version) }] };
    const { expected_at, changes } = JSON.parse(options.body);
    if (expected_at !== String(version)) return Response.json(null);
    data = freeze({ ...data, ...changes.fields, ...Object.fromEntries(Object.entries(changes.lists).map(([k, l]) => [k, l.map(i => typeof i === "number" ? data[k][i] : i)])) });
    return Response.json(String(++version));
  };
  const s = createCmsStore({ url: "http://mock", headers: () => ({}), status: {}, prepare: (x) => { x.users ||= []; }, request });
  const p = await s.read(), q = await s.read();
  p.reports[0].d.n = 10; q.reports[1].d.n = 20;
  await s.write(p); await s.write(q);
  assert.deepEqual((await s.read()).reports.map(x => x.d.n), [10, 20]);
});
