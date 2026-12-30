// Día calendario local (AAAA-MM-DD) para <input type="date">. No usar
// toISOString(): convierte a UTC y en Argentina corre la fecha un día.
export function localDateInput(value) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return [
    String(date.getFullYear()).padStart(4, '0'),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-')
}
