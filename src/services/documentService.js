import { FunctionsFetchError, FunctionsHttpError, FunctionsRelayError } from '@supabase/supabase-js'
import {
  ALLOWED_DOCUMENT_EXTENSIONS,
  ALLOWED_DOCUMENT_MIME_TYPES,
  DOCUMENT_BUCKET,
  MAX_DOCUMENT_SIZE,
} from '../lib/constants'
import { fetchAllPages } from '../lib/pagination'
import { requireSupabase } from '../lib/supabase'

// Supabase's deployed function URL ends in /smart-handler.
// Its display name is send-review-email, but .invoke() must use the URL slug.
const REVIEW_EMAIL_FUNCTION_SLUG = 'smart-handler'

async function readReviewEmailError(error, data) {
  let payload = data
  let httpStatus = 0
  if (error instanceof FunctionsHttpError && error.context) {
    httpStatus = error.context.status || 0
    if (!payload) {
      try {
        payload = await error.context.clone().json()
      } catch {
        // Platform errors do not always return JSON.
      }
    }
  }

  const message = String(payload?.error || payload?.message || error?.message || '')
  if (message === 'resend_not_configured') return 'El servicio de correo no tiene configurada la API de Resend.'
  if (message === 'review_email_from_not_configured') return 'Falta configurar el remitente de los correos de revisión.'
  if (message === 'server_not_configured') return 'La función de correo no tiene configurada la conexión de Supabase.'
  if (message === 'email_provider_unreachable') return 'El servicio de correo no pudo comunicarse con Resend. Intentá nuevamente más tarde.'
  if (message === 'recipient_required') return 'Seleccioná a quién querés enviarle el correo.'
  if (message === 'recipient_not_available') return 'El destinatario no tiene un correo activo dentro de esta empresa.'
  if (message === 'document_not_found') return 'No se encontró el documento dentro de esta empresa.'
  if (message === 'not_authenticated') return 'Tu sesión venció. Volvé a iniciar sesión.'
  if (message === 'not_authorized') return 'No tenés permisos para enviar este correo.'

  if (error instanceof FunctionsFetchError || /failed to send a request to the edge function/i.test(message)) {
    return 'No se pudo conectar con el servicio de correo. Verificá la conexión con Supabase e informá al administrador si persiste.'
  }
  if (error instanceof FunctionsRelayError) return 'Supabase no pudo comunicarse con la función de correo. Intentá nuevamente más tarde.'
  if (httpStatus === 404) return 'No se encontró la función de correo en Supabase. Avisá al administrador para revisar la configuración.'
  if (httpStatus === 401) return 'No se pudo autenticar el envío. Cerrá sesión y volvé a ingresar.'
  return message || 'No se pudo enviar el correo.'
}

function cleanSearchTerm(value = '') {
  return value.replace(/[,%()]/g, ' ').trim()
}

function sanitizeFilename(name = 'documento') {
  const normalized = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return normalized || 'documento'
}

function isFolderSchemaMissing(error) {
  const code = String(error?.code || '')
  const message = String(error?.message || '')
  return ['42P01', '42703', 'PGRST204', 'PGRST205'].includes(code)
    || /document_folders|folder_id/i.test(message)
}

function documentExtension(name = '') {
  const parts = name.toLowerCase().split('.')
  return parts.length > 1 ? parts.pop() : ''
}

function documentContentType(file) {
  const extension = documentExtension(file?.name)
  const byExtension = {
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    docm: 'application/vnd.ms-word.document.macroEnabled.12',
    dot: 'application/msword',
    dotx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.template',
    dotm: 'application/vnd.ms-word.template.macroEnabled.12',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12',
    xlsb: 'application/vnd.ms-excel.sheet.binary.macroEnabled.12',
    xlt: 'application/vnd.ms-excel',
    xltx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.template',
    xltm: 'application/vnd.ms-excel.template.macroEnabled.12',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    pptm: 'application/vnd.ms-powerpoint.presentation.macroEnabled.12',
    pps: 'application/vnd.ms-powerpoint',
    ppsx: 'application/vnd.openxmlformats-officedocument.presentationml.slideshow',
    odt: 'application/vnd.oasis.opendocument.text',
    ods: 'application/vnd.oasis.opendocument.spreadsheet',
    odp: 'application/vnd.oasis.opendocument.presentation',
    rtf: 'application/rtf',
    txt: 'text/plain',
    csv: 'text/csv',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
  }

  // The extension is authoritative. Android document providers frequently
  // report generic/vendor MIME values that Supabase rejects even for valid files.
  return byExtension[extension] || 'application/octet-stream'
}

export function validateDocumentFile(file) {
  if (!file) throw new Error('Seleccioná un archivo para continuar.')
  if (!file.size) throw new Error('El archivo está vacío.')
  if (file.size > MAX_DOCUMENT_SIZE) throw new Error('El archivo supera el límite de 25 MB.')

  const extension = documentExtension(file.name)
  if (!ALLOWED_DOCUMENT_EXTENSIONS.includes(extension)) {
    throw new Error('Formato no admitido. Podés cargar documentos de Office, PDF, OpenDocument, RTF, TXT, CSV e imágenes JPG/PNG/WEBP.')
  }

  // Browsers and mobile file pickers frequently report old Office files with an
  // empty/generic MIME. Extension is therefore authoritative; MIME is used when
  // reliable and normalized before upload.
  const reportedType = String(file.type || '').trim().toLowerCase()
  if (reportedType && reportedType !== 'application/octet-stream'
      && !ALLOWED_DOCUMENT_MIME_TYPES.includes(reportedType)) {
    console.warn('Document MIME differs from the known list; accepting allowed extension.', {
      name: file.name,
      type: reportedType,
    })
  }
}

const documentSelect = `
  id, company_id, module_id, requirement_id, responsible_id, reviewer_id, approver_id, created_by,
  title, description, document_type, norm, status, file_name, file_path, mime_type, file_size,
  approved_at, review_due_at, current_version, submitted_for_review_at, reviewed_at, created_at, updated_at,
  module:modules(id, name, code),
  requirement:sgi_requirements(id, norm, chapter, code, title),
  responsible:profiles!documents_responsible_id_fkey(id, full_name, email),
  reviewer:profiles!documents_reviewer_id_fkey(id, full_name, email),
  approver:profiles!documents_approver_id_fkey(id, full_name, email),
  creator:profiles!documents_created_by_fkey(id, full_name, email)
`

const documentSelectWithFolders = documentSelect.replace('id, company_id,', 'id, company_id, folder_id,')
const versionSelect = ', versions:document_versions(id, version_number, file_name, file_path, mime_type, file_size)'

// documents.file_* describe siempre el archivo original (v1). En los listados
// se reemplaza por el de la versión vigente.
export function withCurrentVersion({ versions, ...document }) {
  const current = (versions ?? []).find((item) => item.version_number === document.current_version) || null
  if (!current) return { ...document, currentVersion: null }
  const { file_name, file_path, mime_type, file_size } = current
  return { ...document, file_name, file_path, mime_type, file_size, currentVersion: current }
}

const WORKFLOW_ERRORS = {
  invalid_reviewer: 'El revisor debe tener rol Administrador o Responsable en esta empresa.',
  invalid_approver: 'El aprobador debe tener rol Administrador o Responsable en esta empresa.',
  document_must_be_draft: 'El documento ya no está en borrador. Actualizá la ficha.',
  document_not_in_review: 'El documento ya no está en revisión. Actualizá la ficha.',
  already_reviewed: 'La revisión ya estaba registrada. Actualizá la ficha.',
  review_required_before_approval: 'Primero hay que registrar la revisión.',
  not_designated_reviewer: 'Solo el revisor asignado o un administrador puede registrar la revisión.',
  not_designated_approver: 'Solo el aprobador asignado o un administrador puede aprobar.',
  rejection_comment_required: 'Escribí qué cambios hacen falta.',
  new_version_requires_draft: 'Solo se puede cargar una versión nueva mientras el documento está en borrador.',
  approved_document_is_locked: 'El documento está aprobado y no admite versiones nuevas.',
  document_metadata_locked_during_review: 'Los datos no se pueden editar durante la revisión ni después de aprobar.',
  document_responsible_must_belong_to_company: 'El responsable no tiene acceso activo a esta empresa.',
  document_workflow_required: 'El estado del documento solo cambia desde el circuito de revisión.',
  document_not_found: 'El documento ya no existe. Actualizá el listado.',
  not_authorized: 'No tenés permisos para esta operación.',
  not_authenticated: 'Tu sesión venció. Volvé a iniciar sesión.',
}

export function workflowErrorMessage(error) {
  const message = String(error?.message || '')
  return WORKFLOW_ERRORS[message.trim()] || message || 'No se pudo guardar el cambio.'
}

export async function listDocuments({ companyId, filters = {} }) {
  const supabase = requireSupabase()
  const buildQuery = (select) => {
    let query = supabase.from('documents').select(select).eq('company_id', companyId).order('updated_at', { ascending: false }).order('id')
    const search = cleanSearchTerm(filters.search)
    if (search) query = query.or(`title.ilike.%${search}%,description.ilike.%${search}%,file_name.ilike.%${search}%`)
    if (filters.status) query = query.eq('status', filters.status)
    if (filters.moduleId) query = query.eq('module_id', filters.moduleId)
    if (filters.norm) query = query.eq('norm', filters.norm)
    if (filters.documentType) query = query.eq('document_type', filters.documentType)
    if (filters.dateFrom) query = query.gte('created_at', new Date(`${filters.dateFrom}T00:00:00`).toISOString())
    if (filters.dateTo) query = query.lte('created_at', new Date(`${filters.dateTo}T23:59:59.999`).toISOString())
    return query
  }

  let { data, error } = await fetchAllPages(() => buildQuery(documentSelectWithFolders + versionSelect))
  if (error && isFolderSchemaMissing(error)) {
    ;({ data, error } = await fetchAllPages(() => buildQuery(documentSelect + versionSelect)))
  }
  if (error) throw error
  return data.map(withCurrentVersion)
}

export async function listCompanyMembers(companyId) {
  const supabase = requireSupabase()
  const { data, error } = await supabase
    .from('company_members')
    .select('role, joined_at, user:profiles(id, full_name, email)')
    .eq('company_id', companyId)
    .eq('is_active', true)
    .order('joined_at')
  if (error) throw error
  return (data ?? []).filter((member) => member.user)
}

export async function listDocumentFolders(companyId, requirementId = '') {
  const supabase = requireSupabase()
  const { data, error } = await fetchAllPages(() => {
    const query = supabase
      .from('document_folders')
      .select('id, company_id, requirement_id, parent_id, name, created_by, created_at, updated_at')
      .eq('company_id', companyId)
      .order('name')
      .order('id')
    return requirementId ? query.eq('requirement_id', requirementId) : query
  })
  if (error && isFolderSchemaMissing(error)) return []
  if (error) throw error
  return data ?? []
}

export async function createDocumentFolder({ companyId, requirementId, parentId = null, userId, name }) {
  const supabase = requireSupabase()
  const cleaned = name.trim()
  if (!requirementId) throw new Error('Seleccioná un requisito ISO antes de crear una carpeta.')
  if (!cleaned) throw new Error('Escribí un nombre para la carpeta.')

  const { data, error } = await supabase
    .from('document_folders')
    .insert({
      company_id: companyId,
      requirement_id: requirementId,
      parent_id: parentId || null,
      name: cleaned,
      created_by: userId,
    })
    .select('id, company_id, requirement_id, parent_id, name, created_at')
    .single()

  if (error?.code === '23505') throw new Error('Ya existe una carpeta con ese nombre en este nivel.')
  if (error && isFolderSchemaMissing(error)) throw new Error('Falta aplicar la migración de carpetas ISO en Supabase.')
  if (error) throw error
  return data
}

export async function moveDocumentToFolder({ documentId, folderId = null }) {
  const supabase = requireSupabase()
  const nextFolderId = folderId || null

  const { data: document, error: documentError } = await supabase
    .from('documents')
    .select('id, company_id, requirement_id, folder_id')
    .eq('id', documentId)
    .single()

  if (documentError && isFolderSchemaMissing(documentError)) {
    throw new Error('Falta aplicar la migración de carpetas ISO en Supabase.')
  }
  if (documentError) throw documentError
  if (!document.requirement_id && nextFolderId) {
    throw new Error('El documento necesita un requisito ISO antes de poder moverlo a una carpeta.')
  }

  if (nextFolderId) {
    const { data: folder, error: folderError } = await supabase
      .from('document_folders')
      .select('id, company_id, requirement_id')
      .eq('id', nextFolderId)
      .single()

    if (folderError && isFolderSchemaMissing(folderError)) {
      throw new Error('Falta aplicar la migración de carpetas ISO en Supabase.')
    }
    if (folderError) throw folderError
    if (folder.company_id !== document.company_id || folder.requirement_id !== document.requirement_id) {
      throw new Error('La carpeta de destino no pertenece al mismo requisito ISO del documento.')
    }
  }

  if ((document.folder_id || null) === nextFolderId) {
    return { id: document.id, folder_id: document.folder_id || null }
  }

  const { data, error } = await supabase
    .from('documents')
    .update({ folder_id: nextFolderId })
    .eq('id', documentId)
    .select('id, folder_id, updated_at')
    .single()

  if (error && isFolderSchemaMissing(error)) {
    throw new Error('Falta aplicar la migración de carpetas ISO en Supabase.')
  }
  if (error) throw error
  return data
}

export async function createDocument({ companyId, userId, values, file }) {
  validateDocumentFile(file)
  const supabase = requireSupabase()

  const requirementId = values.requirementId || null
  const folderId = values.folderId || null

  // Validate the full tenant/classification chain immediately before writing.
  // UI state is not a security or integrity boundary.
  if (values.norm && values.norm !== 'General') {
    if (!requirementId) {
      throw new Error('Seleccioná la carpeta/requisito ISO donde debe guardarse el documento.')
    }
    const { data: requirement, error: requirementError } = await supabase
      .from('sgi_requirements')
      .select('id, company_id, norm, is_active')
      .eq('id', requirementId)
      .eq('company_id', companyId)
      .eq('norm', values.norm)
      .eq('is_active', true)
      .maybeSingle()
    if (requirementError) throw requirementError
    if (!requirement) throw new Error('La carpeta/requisito seleccionada no pertenece a esta empresa o norma.')
  } else if (requirementId || folderId) {
    throw new Error('La documentación general no puede quedar asociada a una carpeta ISO.')
  }

  if (folderId) {
    const { data: folder, error: folderError } = await supabase
      .from('document_folders')
      .select('id')
      .eq('id', folderId)
      .eq('company_id', companyId)
      .eq('requirement_id', requirementId)
      .maybeSingle()
    if (folderError && isFolderSchemaMissing(folderError)) {
      throw new Error('Falta aplicar la migración de carpetas ISO en Supabase.')
    }
    if (folderError) throw folderError
    if (!folder) throw new Error('La subcarpeta seleccionada no pertenece a esta empresa o requisito.')
  }

  const documentId = crypto.randomUUID()
  const filePath = `${companyId}/${documentId}/${Date.now()}-${sanitizeFilename(file.name)}`
  const contentType = documentContentType(file)
  const payload = {
    id: documentId,
    company_id: companyId,
    module_id: values.moduleId || null,
    requirement_id: requirementId,
    title: values.title.trim(),
    description: values.description.trim() || null,
    document_type: values.documentType,
    norm: values.norm || null,
    status: 'draft',
    responsible_id: values.responsibleId || null,
    review_due_at: values.reviewDueAt ? new Date(`${values.reviewDueAt}T23:59:59`).toISOString() : null,
    file_name: file.name,
    file_path: filePath,
    mime_type: contentType,
    file_size: file.size,
    created_by: userId,
  }
  if (folderId) payload.folder_id = folderId

  // Upload first. A document row must never exist unless its binary is already
  // safely stored. The previous DB-first flow also seeded a version/activity
  // row before upload and then relied on a DELETE rollback that could itself be
  // blocked by RLS, leaving ghost documents behind.
  const { error: uploadError } = await supabase.storage
    .from(DOCUMENT_BUCKET)
    .upload(filePath, file, {
      cacheControl: '3600',
      contentType,
      upsert: false,
    })
  if (uploadError) {
    throw new Error(`No se pudo subir el archivo: ${uploadError.message || 'error de almacenamiento'}`)
  }

  const { data: document, error: documentError } = await supabase
    .from('documents')
    .insert(payload)
    .select('id')
    .single()

  if (documentError) {
    const { error: cleanupError } = await supabase.storage.from(DOCUMENT_BUCKET).remove([filePath])
    if (cleanupError) console.error('Document metadata failed and storage cleanup also failed', cleanupError)
    throw new Error(`El archivo se subió, pero no se pudo registrar el documento: ${documentError.message || 'error de base de datos'}`)
  }

  return document
}

export async function deleteDocument({ documentId, filePath }) {
  const supabase = requireSupabase()
  const { data: versions } = await supabase.from('document_versions').select('file_path').eq('document_id', documentId)
  const { error } = await supabase.from('documents').delete().eq('id', documentId)
  if (error) throw error
  const paths = [...new Set([filePath, ...(versions ?? []).map((item) => item.file_path)].filter(Boolean))]
  if (paths.length) {
    const { error: storageError } = await supabase.storage.from(DOCUMENT_BUCKET).remove(paths)
    if (storageError) console.error('Document deleted but storage cleanup failed', storageError)
  }
}

export async function openDocumentFile(filePath, { documentId, versionId = null, role = 'admin' } = {}) {
  const supabase = requireSupabase()
  const previewWindow = window.open('', '_blank')
  try {
    let url
    if (role === 'admin') {
      const { data, error } = await supabase.storage.from(DOCUMENT_BUCKET).createSignedUrl(filePath, 60)
      if (error) throw error
      url = data.signedUrl
    } else {
      if (!documentId) throw new Error('No se identificó el documento.')
      const { data, error } = await supabase.functions.invoke('preview-document', {
        body: { documentId, versionId },
      })
      if (error) throw new Error('No se pudo abrir la vista previa. Verificá que preview-document esté desplegada.')
      if (!(data instanceof Blob)) throw new Error('El archivo no tiene una vista previa compatible. Consultá al administrador.')
      url = URL.createObjectURL(data)
      if (data.type === 'application/pdf') url += '#toolbar=0&navpanes=0'
    }
    if (previewWindow) {
      previewWindow.opener = null
      previewWindow.location.href = url
    } else window.location.assign(url)
  } catch (error) {
    previewWindow?.close()
    throw error
  }
}

export async function getDocumentDetail(documentId) {
  const supabase = requireSupabase()
  let documentResult = await supabase.from('documents').select(documentSelectWithFolders).eq('id', documentId).single()
  if (documentResult.error && isFolderSchemaMissing(documentResult.error)) {
    documentResult = await supabase.from('documents').select(documentSelect).eq('id', documentId).single()
  }

  const [commentsResult, activityResult, versionsResult] = await Promise.all([
    supabase.from('document_comments').select('id, comment, created_at, author:profiles(id, full_name, email)').eq('document_id', documentId).order('created_at'),
    supabase.from('document_activity').select('id, action, from_status, to_status, details, created_at, actor:profiles(id, full_name, email)').eq('document_id', documentId).order('created_at', { ascending: false }),
    supabase.from('document_versions').select('id, version_number, file_name, file_path, mime_type, file_size, comment, created_at, creator:profiles!document_versions_created_by_fkey(id, full_name, email)').eq('document_id', documentId).order('version_number', { ascending: false }),
  ])
  if (documentResult.error) throw documentResult.error
  if (commentsResult.error) throw commentsResult.error
  if (activityResult.error) throw activityResult.error
  if (versionsResult.error) throw versionsResult.error
  return { document: documentResult.data, comments: commentsResult.data ?? [], activity: activityResult.data ?? [], versions: versionsResult.data ?? [] }
}

export async function listCompanyChangeHistory(companyId, { limit = 250 } = {}) {
  if (!companyId) return []
  const supabase = requireSupabase()
  const [{ data, error }, deleted] = await Promise.all([supabase
    .from('document_activity')
    .select('id, document_id, action, from_status, to_status, details, created_at, actor:profiles(id, full_name, email), document:documents!inner(id, title, company_id, document_type, status)')
    .eq('document.company_id', companyId)
    .order('created_at', { ascending: false })
    .limit(limit), listDeletedDocuments(companyId, limit)])
  if (error) throw error
  return [...(data ?? []), ...deleted]
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .slice(0, limit)
}

// Constancia de documentos eliminados. La app sigue funcionando si todavía no
// se aplicó la migración que crea la tabla.
async function listDeletedDocuments(companyId, limit) {
  const { data, error } = await requireSupabase()
    .from('document_deletions')
    .select('id, document_id, title, document_type, status, current_version, deleted_at, actor:profiles(id, full_name, email)')
    .eq('company_id', companyId)
    .order('deleted_at', { ascending: false })
    .limit(limit)
  if (error && ['42P01', 'PGRST205', 'PGRST200'].includes(String(error.code || ''))) return []
  if (error) throw error
  return (data ?? []).map((item) => ({
    id: `deleted-${item.id}`, document_id: item.document_id, action: 'deleted',
    from_status: item.status, to_status: null, created_at: item.deleted_at, actor: item.actor,
    details: { version: item.current_version },
    document: { id: item.document_id, title: item.title, document_type: item.document_type },
  }))
}

export async function updateDocumentMetadata(documentId, values) {
  const supabase = requireSupabase()
  const { data, error } = await supabase.from('documents').update({
    title: values.title.trim(), description: values.description.trim() || null,
    document_type: values.documentType, norm: values.norm || null,
    module_id: values.moduleId || null, requirement_id: values.requirementId || null,
    folder_id: values.folderId || null,
    responsible_id: values.responsibleId || null,
    review_due_at: values.reviewDueAt ? new Date(`${values.reviewDueAt}T23:59:59`).toISOString() : null,
  }).eq('id', documentId).select('id, updated_at').single()
  if (error) throw new Error(workflowErrorMessage(error))
  return data
}

export async function addDocumentComment({ documentId, authorId, comment }) {
  const supabase = requireSupabase()
  const cleaned = comment.trim()
  if (!cleaned) throw new Error('Escribí una observación antes de guardar.')
  const { data, error } = await supabase.from('document_comments').insert({ document_id: documentId, author_id: authorId, comment: cleaned }).select('id').single()
  if (error) throw error
  return data
}

export async function createDocumentVersion({ companyId, documentId, file, comment }) {
  validateDocumentFile(file)
  const supabase = requireSupabase()
  const filePath = `${companyId}/${documentId}/versions/${Date.now()}-${sanitizeFilename(file.name)}`
  const { error: uploadError } = await supabase.storage.from(DOCUMENT_BUCKET).upload(filePath, file, { contentType: documentContentType(file), upsert: false })
  if (uploadError) throw uploadError
  const { data, error } = await supabase.rpc('create_document_version', {
    p_document_id: documentId, p_file_name: file.name, p_file_path: filePath,
    p_mime_type: documentContentType(file), p_file_size: file.size, p_comment: comment?.trim() || null,
  })
  if (error) {
    await supabase.storage.from(DOCUMENT_BUCKET).remove([filePath])
    throw new Error(workflowErrorMessage(error))
  }
  return data
}

async function workflowRpc(name, args) {
  const supabase = requireSupabase()
  const { error } = await supabase.rpc(name, args)
  if (error) throw new Error(workflowErrorMessage(error))
}

export async function sendReviewEmail({ companyId, documentId, recipientUserId, note }) {
  const supabase = requireSupabase()
  const { data, error } = await supabase.functions.invoke(REVIEW_EMAIL_FUNCTION_SLUG, {
    body: {
      action: 'send',
      companyId,
      documentId,
      recipientUserId,
      note: note?.trim() || null,
    },
  })
  if (error) throw new Error(await readReviewEmailError(error, data))
  return data
}

export async function checkReviewEmailStatus({ companyId, documentId, emailId }) {
  const supabase = requireSupabase()
  const { data, error } = await supabase.functions.invoke(REVIEW_EMAIL_FUNCTION_SLUG, {
    body: { action: 'status', companyId, documentId, emailId },
  })
  if (error) throw new Error(await readReviewEmailError(error, data))
  return data
}

export function submitDocumentForReview({ documentId, reviewerId, approverId, reviewDueAt, comment }) {
  return workflowRpc('submit_document_for_review', {
    p_document_id: documentId, p_reviewer_id: reviewerId, p_approver_id: approverId,
    p_review_due_at: reviewDueAt ? new Date(`${reviewDueAt}T23:59:59`).toISOString() : null,
    p_comment: comment?.trim() || null,
  })
}

export function reviewDocument(documentId, comment) {
  return workflowRpc('review_document', { p_document_id: documentId, p_comment: comment?.trim() || null })
}

export function rejectDocument(documentId, comment) {
  return workflowRpc('reject_document', { p_document_id: documentId, p_comment: comment?.trim() || '' })
}

export function approveDocument(documentId, comment) {
  return workflowRpc('approve_document', { p_document_id: documentId, p_comment: comment?.trim() || null })
}

export function canDownloadClientDocument({ role, company, document }) {
  return Boolean(['member', 'responsible'].includes(role) && company?.slug === 'ingetec'
    && company.id && document?.company_id === company.id && document?.id)
}

// Office preview uses the same authenticated download endpoint, without exposing Storage URLs.
export function canPreviewClientOfficeDocument({ role, company, document, version }) {
  return canDownloadClientDocument({ role, company, document })
    && /\.(?:docx?|xlsx?|xlsm|xlsb|csv)$/i.test(version?.file_name || document?.file_name || '')
}

// Office files cannot be rendered by the restricted preview endpoint.
export function shouldDownloadClientDocument({ role, company, document, version }) {
  return canDownloadClientDocument({ role, company, document })
    && !['application/pdf', 'image/png', 'image/jpeg', 'image/webp'].includes(version?.mime_type || document.mime_type)
}

export async function openAccessibleDocument({ role, company, document, version = document.currentVersion }) {
  if (shouldDownloadClientDocument({ role, company, document, version })) {
    return downloadClientDocument({ documentId: document.id, versionId: version?.id, fileName: version?.file_name || document.file_name })
  }
  return openDocumentFile(version?.file_path || document.file_path, { documentId: document.id, versionId: version?.id, role })
}

export async function fetchClientDocumentBlob({ documentId, versionId = null }) {
  if (!documentId) throw new Error('No se identificó el documento.')
  const supabase = requireSupabase()
  const { data, error } = await supabase.functions.invoke('download-document', { body: { documentId, versionId } })
  if (error) {
    const status = error.context?.status
    let reason
    try { reason = (await error.context?.clone().json())?.error } catch { /* non-JSON gateway response */ }
    if (status === 401) throw new Error('Tu sesión venció. Volvé a iniciar sesión.')
    if (status === 403) throw new Error('No tenés permiso para descargar este documento.')
    if (reason === 'file_unavailable' || reason === 'version_not_found' || reason === 'document_not_found') {
      throw new Error('El archivo o la versión solicitada no está disponible.')
    }
    throw new Error('No se pudo descargar el archivo. Intentá nuevamente o avisá al administrador.')
  }
  if (!(data instanceof Blob) || !data.size) throw new Error('El archivo descargado no es válido.')
  return data
}

export async function downloadClientDocument({ documentId, versionId = null, fileName }) {
  const data = await fetchClientDocumentBlob({ documentId, versionId })
  const href = URL.createObjectURL(data)
  const link = window.document.createElement('a')
  link.href = href
  link.download = String(fileName || 'documento').replace(/[\\/\u0000-\u001f\u007f]/g, '_')
  window.document.body.appendChild(link)
  try { link.click() } finally {
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(href), 60000)
  }
}
