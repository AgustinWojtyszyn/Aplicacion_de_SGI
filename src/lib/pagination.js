const PAGE_SIZE = 1000

// Supabase devuelve como máximo 1.000 filas por consulta y no avisa del corte.
// buildQuery debe incluir un orden estable (terminar en una columna única).
export async function fetchAllPages(buildQuery) {
  const rows = []
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await buildQuery().range(offset, offset + PAGE_SIZE - 1)
    if (error) return { data: null, error }
    rows.push(...(data ?? []))
    if ((data ?? []).length < PAGE_SIZE) return { data: rows, error: null }
  }
}
