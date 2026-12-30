import { describe, expect, it, vi } from 'vitest'
import { localDateInput } from './dates'
import { fetchAllPages } from './pagination'
import { listDocuments, openAccessibleDocument, withCurrentVersion, workflowErrorMessage } from '../services/documentService'
import { listNotifications } from '../services/sgiService'
import { requireSupabase } from './supabase'

vi.mock('./supabase', () => ({ requireSupabase: vi.fn() }))

function fakeQuery(rows, calls = []) {
  const query = {}
  for (const name of ['select', 'eq', 'order', 'or', 'limit', 'range']) {
    query[name] = (...args) => { calls.push([name, ...args]); return query }
  }
  query.then = (resolve) => resolve({ data: rows, error: null })
  return query
}

describe('lista de documentos', () => {
  it('abre la versión vigente desde la lista', async () => {
    const createSignedUrl = vi.fn().mockResolvedValue({ data: { signedUrl: 'about:blank' }, error: null })
    requireSupabase.mockReturnValue({
      from: () => fakeQuery([{
        id: 'd', company_id: 'c', current_version: 2, file_name: 'v1.pdf', file_path: 'c/d/v1.pdf',
        versions: [{ id: 'a', version_number: 1, file_path: 'c/d/v1.pdf' }, { id: 'b', version_number: 2, file_path: 'c/d/v2.pdf', file_name: 'v2.pdf' }],
      }]),
      storage: { from: () => ({ createSignedUrl }) },
    })
    vi.spyOn(window, 'open').mockReturnValue({ location: {}, close() {} })
    const [document] = await listDocuments({ companyId: 'c' })
    await openAccessibleDocument({ role: 'admin', company: { id: 'c' }, document })
    expect(createSignedUrl).toHaveBeenCalledWith('c/d/v2.pdf', 60)
  })
})

describe('listNotifications', () => {
  it('pide solo las notificaciones propias', async () => {
    const calls = []
    requireSupabase.mockReturnValue({ from: () => fakeQuery([], calls) })
    await listNotifications({ companyId: 'c', userId: 'yo' })
    expect(calls).toContainEqual(['eq', 'user_id', 'yo'])
    expect(calls).toContainEqual(['eq', 'company_id', 'c'])
  })
})

describe('localDateInput', () => {
  it('conserva la fecha objetivo al guardar varias veces', () => {
    let day = '2026-12-31'
    for (let i = 0; i < 3; i += 1) day = localDateInput(new Date(`${day}T23:59:59`).toISOString())
    expect(day).toBe('2026-12-31')
  })
  it('acepta valores vacíos o inválidos', () => {
    expect(localDateInput(null)).toBe('')
    expect(localDateInput('nada')).toBe('')
  })
})

describe('fetchAllPages', () => {
  it('trae más de 1.000 filas sin cortes ni repetidos', async () => {
    const source = Array.from({ length: 2300 }, (_, i) => i)
    const build = () => ({ range: async (from, to) => ({ data: source.slice(from, to + 1), error: null }) })
    expect((await fetchAllPages(build)).data).toEqual(source)
  })
  it('devuelve el error sin datos parciales', async () => {
    const range = vi.fn().mockResolvedValue({ data: null, error: { message: 'x' } })
    expect(await fetchAllPages(() => ({ range }))).toEqual({ data: null, error: { message: 'x' } })
  })
})

describe('withCurrentVersion', () => {
  const v1 = { id: 'a', version_number: 1, file_name: 'v1.pdf', file_path: 'c/d/v1.pdf', mime_type: 'application/pdf', file_size: 1 }
  const v2 = { id: 'b', version_number: 2, file_name: 'v2.docx', file_path: 'c/d/v2.docx', mime_type: 'application/msword', file_size: 2 }
  it('usa el archivo de la versión actual, no el original', () => {
    const doc = withCurrentVersion({ id: 'd', current_version: 2, file_name: 'v1.pdf', file_path: 'c/d/v1.pdf', versions: [v1, v2] })
    expect(doc).toMatchObject({ file_name: 'v2.docx', file_path: 'c/d/v2.docx', file_size: 2, currentVersion: { id: 'b' } })
    expect(doc.versions).toBeUndefined()
  })
  it('mantiene los datos del documento si no hay versiones', () => {
    expect(withCurrentVersion({ id: 'd', current_version: 1, file_name: 'v1.pdf', versions: [] }))
      .toMatchObject({ file_name: 'v1.pdf', currentVersion: null })
  })
})

describe('workflowErrorMessage', () => {
  it('traduce los códigos de la base y conserva otros mensajes', () => {
    expect(workflowErrorMessage({ message: 'invalid_reviewer' })).toMatch(/revisor/i)
    expect(workflowErrorMessage({ message: 'Otro error' })).toBe('Otro error')
  })
})
