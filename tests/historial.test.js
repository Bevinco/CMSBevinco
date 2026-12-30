import test from "node:test";
import assert from "node:assert/strict";
import { desdePrimeraAuditoria } from "../server/historial.js";

const p = (id, startsAt) => ({ id, startsAt });
const semanas = [p("a", "2026-12-01"), p("b", "2026-12-08"), p("c", "2026-12-18"), p("d", "2026-12-23"), p("e", "2026-12-30")];
const local = { historialDesde: { startsAt: "2026-12-18" } };
const ids = (lista) => lista.map((item) => item.id).join("");

test("sin primera auditoria el historial queda igual", () => {
  assert.equal(desdePrimeraAuditoria(semanas, semanas[2], {}), semanas);
  assert.equal(desdePrimeraAuditoria(semanas, semanas[2], undefined), semanas);
});
test("la primera auditoria sale sola y las siguientes se suman", () => {
  assert.equal(ids(desdePrimeraAuditoria(semanas.slice(0, 3), semanas[2], local)), "c");
  assert.equal(ids(desdePrimeraAuditoria(semanas, semanas[4], local)), "cde");
});
test("los reportes anteriores conservan su propio historial", () => {
  assert.equal(desdePrimeraAuditoria(semanas, semanas[1], local), semanas);
});
test("un periodo sin fecha no se cuela, salvo el del propio reporte", () => {
  const sinFecha = p("x", "");
  assert.equal(ids(desdePrimeraAuditoria([sinFecha, ...semanas], semanas[3], local)), "cde");
  assert.equal(ids(desdePrimeraAuditoria([sinFecha, ...semanas], sinFecha, local)), "xabcde");
});
