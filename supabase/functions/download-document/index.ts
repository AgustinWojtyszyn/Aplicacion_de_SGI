import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-api-version',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (error: string, status: number) => new Response(JSON.stringify({ error }), {
  status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
})
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (request.method !== 'POST') return json('method_not_allowed', 405)
  const url = Deno.env.get('SUPABASE_URL')
  const anon = Deno.env.get('SUPABASE_ANON_KEY')
  const service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  const authorization = request.headers.get('Authorization')
  if (!url || !anon || !service) return json('server_not_configured', 500)
  if (!authorization?.startsWith('Bearer ')) return json('not_authenticated', 401)
  const options = { auth: { persistSession: false, autoRefreshToken: false } }
  const privileged = createClient(url, service, options)
  const caller = createClient(url, anon, { ...options, global: { headers: { Authorization: authorization } } })
  const { data: auth, error: authError } = await privileged.auth.getUser(authorization.slice(7))
  if (authError || !auth.user) return json('not_authenticated', 401)

  let payload
  try { payload = await request.json() } catch { return json('invalid_request', 400) }
  if (!payload || !uuid(payload.documentId) || (payload.versionId != null && !uuid(payload.versionId))) {
    return json('invalid_request', 400)
  }

  // Resolve metadata using the caller's RLS, never a client-provided Storage path.
  const { data: doc, error: docError } = await caller.from('documents')
    .select('id, company_id, file_path, current_version').eq('id', payload.documentId).maybeSingle()
  if (docError || !doc) return json('document_not_found', 404)

  // The existing read-only agreement remains unchanged for other companies.
  const { data: company, error: companyError } = await privileged.from('companies')
    .select('id, slug, is_active').eq('id', doc.company_id).maybeSingle()
  if (companyError || !company || !company.is_active || company.slug !== 'ingetec') {
    return json('not_authorized', 403)
  }
  const { data: allowed, error: accessError } = await privileged.rpc('is_company_member', {
    p_company_id: doc.company_id, p_user_id: auth.user.id,
  })
  if (accessError || !allowed) return json('not_authorized', 403)

  let filePath = doc.file_path
  let query = caller.from('document_versions').select('file_path').eq('document_id', doc.id)
  query = payload.versionId ? query.eq('id', payload.versionId) : query.eq('version_number', doc.current_version)
  const { data: version, error: versionError } = await query.maybeSingle()
  if (versionError || (!version && (payload.versionId || Number(doc.current_version) > 1))) {
    return json('version_not_found', 404)
  }
  if (version) filePath = version.file_path
  if (typeof filePath !== 'string' || !filePath.startsWith(doc.company_id + '/')) {
    return json('invalid_document_path', 403)
  }
  const { data: file, error: fileError } = await privileged.storage.from('sgi-documents').download(filePath)
  if (fileError || !file) return json('file_unavailable', 404)

  // Force attachment and binary handling for all supported Office/PDF/image files.
  return new Response(file, { headers: {
    ...cors, 'Content-Type': 'application/octet-stream',
    'Content-Disposition': 'attachment', 'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  } })
})
