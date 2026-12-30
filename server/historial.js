// Primera auditoria del historial de un local (pedido del equipo, 24-dic): los
// graficos arrancan en esa auditoria y las siguientes se van sumando. No se
// borra nada: las auditorias anteriores siguen guardadas y, al abrirlas,
// muestran su propio historial como siempre.
export function desdePrimeraAuditoria(periods, periodoDelReporte, client) {
  const desde = client?.historialDesde?.startsAt || "";
  if (!desde || !periodoDelReporte?.startsAt || periodoDelReporte.startsAt < desde) return periods;
  return periods.filter((period) => period.id === periodoDelReporte.id || (period.startsAt || "") >= desde);
}
