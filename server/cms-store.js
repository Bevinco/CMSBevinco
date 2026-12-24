import { isDeepStrictEqual as equal } from "node:util";

// A change to one report should neither resend nor replace every other report.
const listById = (list) => Array.isArray(list)
  && list.every((row) => typeof row?.id === "string")
  && new Set(list.map((row) => row.id)).size === list.length;

export function changesFor(base, candidate) {
  const fields = Object.create(null);
  const lists = Object.create(null);
  for (const [key, value] of Object.entries(candidate)) {
    const old = base[key];
    if (equal(old, value)) continue;
    if (listById(old) && listById(value)) {
      const indexes = new Map(old.map((row, i) => [row.id, i]));
      lists[key] = value.map((row) => {
        const i = indexes.get(row.id);
        return i !== undefined && equal(row, old[i]) ? i : row;
      });
    } else {
      fields[key] = value;
    }
  }
  return { fields, lists };
}

// The snapshot is plain JSON, so its strings can be shared between copies.
// structuredClone duplicated every string (and a serialized buffer) per request.
export function cloneJson(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(cloneJson);
  const out = {};
  for (const key of Object.keys(value)) out[key] = cloneJson(value[key]);
  return out;
}

const viaJson = (value) => {
  const text = JSON.stringify(value);
  return text === undefined ? undefined : JSON.parse(text);
};
function reuse(old, value) {
  if (equal(old, value)) return old;
  const clean = viaJson(value);
  return equal(old, clean) ? old : clean;
}
// Same result as JSON.parse(JSON.stringify(store)), but every row that did not
// change keeps pointing to the base version. A full second copy per save filled
// the 256 MB heap when several people worked at once (outage of 2026-12-24).
// The caller's live objects are never kept: changed rows are always re-parsed.
export function normalizeAgainst(base, store) {
  const out = {};
  for (const [key, value] of Object.entries(store)) {
    const old = base[key];
    if (Array.isArray(old) && Array.isArray(value)) {
      const byId = listById(old) ? new Map(old.map((row) => [row.id, row])) : null;
      const rows = value.map((row, i) => reuse(byId ? byId.get(row?.id) : old[i], row) ?? null);
      out[key] = rows.length === old.length && rows.every((row, i) => row === old[i]) ? old : rows;
      continue;
    }
    const clean = reuse(old, value);
    if (clean !== undefined) out[key] = clean;
  }
  return out;
}

// reason only goes to the server log: which record collided, never its contents.
function conflict(reason = "") {
  return Object.assign(new Error("Otro usuario guardó cambios. Actualiza el CMS antes de continuar."), { status: 409, reason });
}

// While a report is being generated the server itself saves the costs it has
// learned for that client (guardaCostosPronto). Both writes touch the client
// row, so the report was rejected as if somebody else had edited it. These two
// maps are merged key by key; any other field changed on both sides is still a
// conflict.
const LEARNED = ["ultimosCostos", "costosBuscados"];
function mergeLearnedCosts(base, desired, current) {
  if (!base || !desired || !current) return null;
  const rest = (row) => {
    const copy = { ...row };
    for (const field of LEARNED) delete copy[field];
    return copy;
  };
  const a = rest(base), b = rest(desired), c = rest(current);
  let out;
  if (equal(a, c) || equal(b, c)) out = { ...desired };
  else if (equal(a, b)) out = { ...current };
  else return null;
  for (const field of LEARNED) {
    if (!desired[field] && !current[field]) continue;
    const merged = { ...current[field] };
    for (const [key, value] of Object.entries(desired[field] || {})) {
      if (equal(value, base[field]?.[key])) continue;
      // Same rule as guardaCostosPronto: an older period never replaces a newer cost.
      if (field === "ultimosCostos" && (value?.fin || "") < (merged[key]?.fin || "")) continue;
      merged[key] = value;
    }
    out[field] = merged;
  }
  return out;
}

// Only replay changes to independent objects. Do not replay an HTTP operation,
// external send, or a conflicting edit to the same record.
export function mergeIndependent(base, local, remote) {
  const out = { ...remote };
  for (const [key, desired] of Object.entries(local)) {
    const old = base[key], current = remote[key];
    if (equal(old, desired) || equal(current, desired)) continue;
    if (equal(old, current)) {
      out[key] = desired;
      continue;
    }
    if (key === "presence") {
      out[key] = { ...current };
      for (const [user, value] of Object.entries(desired)) {
        if (old?.[user] === value) continue;
        if (old?.[user] !== current?.[user] && current?.[user] !== value) throw conflict(key);
        out[key][user] = value;
      }
      continue;
    }
    if (![old, current, desired].every(listById)) throw conflict(key);
    const byId = (list) => new Map(list.map((row) => [row.id, row]));
    const a = byId(old), b = byId(desired), c = byId(current);
    const replacements = new Map();
    for (const id of new Set([...a.keys(), ...b.keys()])) {
      if (equal(a.get(id), b.get(id)) || equal(b.get(id), c.get(id))) continue;
      if (!equal(a.get(id), c.get(id))) {
        const merged = key === "clients" ? mergeLearnedCosts(a.get(id), b.get(id), c.get(id)) : null;
        if (!merged) throw conflict(`${key}/${id}`);
        replacements.set(id, merged);
        continue;
      }
      if (a.has(id)) replacements.set(id, b.get(id));
    }
    const kept = current.flatMap((row) => {
      if (!replacements.has(row.id)) return [row];
      const next = replacements.get(row.id);
      return next ? [next] : [];
    });
    // Existing order belongs to the latest version, prepend new reports.
    const ordered = desired.filter((row) => !a.has(row.id) && !c.has(row.id));
    out[key] = desired.length && !a.has(desired[0].id) ? [...ordered, ...kept] : [...kept, ...ordered];
  }
  return out;
}

// Another server can still get in first, for example during a deploy.
const ATTEMPTS = 6;

export function createCmsStore({ url, headers, status, prepare, request = fetch }) {
  let cache, loading;
  const bases = new WeakMap();

  async function call(path, options = {}) {
    const res = await request(url + "/rest/v1/" + path, {
      headers: headers(), signal: AbortSignal.timeout(65000), ...options,
    });
    if (!res.ok) {
      const info = await res.json().catch(() => ({}));
      throw new Error("Supabase HTTP " + res.status + " " + String(info?.code || "").slice(0, 12));
    }
    return res.json();
  }
  function failed(error) {
    cache = null;
    status.hydrated = false;
    status.lastError = error.status === 409 ? error.message : "No se pudo confirmar el estado del CMS. Actualiza antes de volver a intentar.";
    console.error("[cms_store]", error.message, error.reason ? `(${error.reason})` : "");
    return Object.assign(new Error(status.lastError), { status: error.status === 409 ? 409 : 503, cmsFailure: true });
  }
  function publish(data, version) {
    cache = { data, version };
    status.hydrated = status.restored = true;
    status.lastError = "";
    status.lastOkAt = new Date().toISOString();
    return cache;
  }
  async function load() {
    if (cache) {
      const rev = await call("cms_store?id=eq.1&select=updated_at");
      if (cache && rev?.[0]?.updated_at === cache.version) return cache;
    }
    const rows = await call("cms_store?id=eq.1&select=data,updated_at");
    const row = rows?.[0];
    if (!row?.updated_at || !["reports","periods","clients"].every(k => Array.isArray(row.data?.[k]))) {
      throw new Error("No se pudo cargar el CMS de producción.");
    }
    return publish(row.data, row.updated_at);
  }
  function latest() {
    if (!loading) loading = load().finally(() => { loading = null; });
    return loading;
  }
  async function read() {
    try {
      const snapshot = await latest();
      const copy = cloneJson(snapshot.data);
      bases.set(copy, snapshot);
      prepare(copy);
      return copy;
    } catch (error) {
      throw failed(error);
    }
  }
  // Two saves sent at once made one of them lose its turn in the database, and
  // three lost turns were reported as a conflict even when nobody had touched
  // the same record. Saves of this server now go one after the other.
  let queue = Promise.resolve();
  function write(store) {
    const turn = queue.then(() => save(store));
    queue = turn.then(() => undefined, () => undefined);
    return turn;
  }
  async function save(store) {
    const original = bases.get(store);
    if (!original) throw conflict("sin lectura previa");
    // Strip undefined and JSON-normalize data before publishing any cache.
    const local = normalizeAgainst(original.data, store);
    let snapshot = original;
    try {
      for (let i = 0; i < ATTEMPTS; i++) {
        const candidate = i === 0 ? local : mergeIndependent(original.data, local, snapshot.data);
        const changes = changesFor(snapshot.data, candidate);
        if (!Object.keys(changes.fields).length && !Object.keys(changes.lists).length) return;
        const version = await call("rpc/save_cms_changes_v1", {
          method: "POST", body: JSON.stringify({ expected_at: snapshot.version, changes }),
        });
        if (typeof version === "string" && version) {
          publish(candidate, version);
          // Subsequent writes on this object must keep their own original view.
          bases.set(store, { data: local, version: i === 0 ? version : original.version });
          return;
        }
        if (version !== null) throw new Error("Confirmación de guardado inválida.");
        // load() checks the revision first, so a cache another request already
        // refreshed is reused instead of downloading the whole CMS again.
        snapshot = await load();
      }
      throw conflict(`${ATTEMPTS} intentos sin turno`);
    } catch (error) {
      throw failed(error);
    }
  }
  return { read, write };
}
