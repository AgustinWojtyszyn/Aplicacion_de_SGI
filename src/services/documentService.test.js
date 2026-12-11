import { describe, expect, it } from 'vitest'
import { MAX_DOCUMENT_SIZE } from '../lib/constants'
import { canDownloadClientDocument, canPreviewClientOfficeDocument, shouldDownloadClientDocument, validateDocumentFile } from './documentService'

describe('validateDocumentFile', () => {
  it('accepts a supported PDF within the size limit', () => {
    expect(() => validateDocumentFile({ name: 'manual.pdf', size: 1024, type: 'application/pdf' })).not.toThrow()
  })

  it('rejects files larger than 25 MB', () => {
    expect(() =>
      validateDocumentFile({ name: 'manual.pdf', size: MAX_DOCUMENT_SIZE + 1, type: 'application/pdf' }),
    ).toThrow(/25 MB/i)
  })

  it('rejects unsupported file formats', () => {
    expect(() => validateDocumentFile({ name: 'archivo.zip', size: 1000, type: 'application/zip' })).toThrow(/Formato no admitido/i)
  })

  it('accepts Word files when Android reports a generic MIME', () => {
    expect(() => validateDocumentFile({
      name: 'procedimiento.docx',
      size: 2048,
      type: 'application/octet-stream',
    })).not.toThrow()
  })

  it('accepts legacy Word files even with an empty MIME', () => {
    expect(() => validateDocumentFile({
      name: 'procedimiento.doc',
      size: 2048,
      type: '',
    })).not.toThrow()
  })

  it('accepts every supported common office family by extension', () => {
    for (const name of ['manual.docx', 'planilla.xlsx', 'presentacion.pptx', 'texto.odt', 'datos.csv']) {
      expect(() => validateDocumentFile({ name, size: 2048, type: '' })).not.toThrow()
    }
  })

  it('rejects empty files before any upload is attempted', () => {
    expect(() => validateDocumentFile({ name: 'manual.docx', size: 0, type: '' })).toThrow(/vacío/i)
  })

  it('requires a file', () => {
    expect(() => validateDocumentFile(null)).toThrow(/Seleccioná un archivo/i)
  })
})

describe('INGETEC client downloads', () => {
  const company = { id: 'company-a', slug: 'ingetec' }
  const document = { id: 'doc-a', company_id: 'company-a' }

  it.each(['member', 'responsible'])('allows a %s to download in the selected company', (role) => {
    expect(canDownloadClientDocument({ role, company, document })).toBe(true)
  })

  it('does not enable the button for another company or another tenant document', () => {
    expect(canDownloadClientDocument({ role: 'member', company: { ...company, slug: 'andes' }, document })).toBe(false)
    expect(canDownloadClientDocument({ role: 'member', company, document: { ...document, company_id: 'company-b' } })).toBe(false)
  })

  it('does not grant download to missing sessions or incomplete documents', () => {
    expect(canDownloadClientDocument({ role: null, company, document })).toBe(false)
    expect(canDownloadClientDocument({ role: 'member', company, document: null })).toBe(false)
  })
})

describe('document opening route', () => {
  const company = { id: 'a', slug: 'ingetec' }
  const document = { id: 'd', company_id: 'a', mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }
  it('downloads authorized Office files instead of asking the PDF preview endpoint', () => {
    expect(shouldDownloadClientDocument({ role: 'member', company, document })).toBe(true)
  })
  it.each(['application/pdf', 'image/png', 'image/jpeg', 'image/webp'])('preserves preview of %s', mime_type => {
    expect(shouldDownloadClientDocument({ role: 'member', company, document: { ...document, mime_type } })).toBe(false)
  })
  it('uses the selected version MIME and keeps other company permissions unchanged', () => {
    expect(shouldDownloadClientDocument({ role: 'responsible', company, document, version: { mime_type: 'application/pdf' } })).toBe(false)
    expect(shouldDownloadClientDocument({ role: 'member', company: { ...company, slug: 'other' }, document })).toBe(false)
    expect(shouldDownloadClientDocument({ role: 'admin', company, document })).toBe(false)
  })
})

 describe('secure client Office preview', () => {
  const company = { id: 'a', slug: 'ingetec' }
  const document = { id: 'd', company_id: 'a', file_name: 'R SGC 10 Permiso de Trabajo.xlsx' }
  it.each(['member', 'responsible'])('allows %s to preview assigned Excel within INGETEC', role => {
    expect(canPreviewClientOfficeDocument({ role, company, document })).toBe(true)
  })
  it('honors the selected version and refuses unsupported files', () => {
    expect(canPreviewClientOfficeDocument({ role: 'member', company, document, version: { file_name: 'old.docx' } })).toBe(true)
    expect(canPreviewClientOfficeDocument({ role: 'member', company, document, version: { file_name: 'old.pptx' } })).toBe(false)
  })
  it('does not extend permissions outside the authenticated company', () => {
    expect(canPreviewClientOfficeDocument({ role: 'member', company: { ...company, slug: 'other' }, document })).toBe(false)
    expect(canPreviewClientOfficeDocument({ role: 'member', company: { ...company, id: 'b' }, document })).toBe(false)
    expect(canPreviewClientOfficeDocument({ role: null, company, document })).toBe(false)
  })
})
