// Local-only PostgreSQL/WASM test: aplica TODAS las migraciones y comprueba las
// correcciones de la auditoría. Instalar @electric-sql/pglite en un directorio
// temporal y definir PGLITE_DIR con la ruta absoluta a su carpeta dist.
import { readFileSync, readdirSync } from 'node:fs'
import assert from 'node:assert/strict'
const dist = process.env.PGLITE_DIR
const { PGlite } = await import(dist + '/index.js')
const { pgcrypto } = await import(dist + '/contrib/pgcrypto.js')
const db = new PGlite({ extensions: { pgcrypto } })
const dir = new URL('../supabase/migrations/', import.meta.url)
const files = readdirSync(dir).sort()
const fix = files.find(name => name.endsWith('_audit_fixes.sql'))
const q = async (sql, params = []) => (await db.query(sql, params)).rows
const id = n => `00000000-0000-0000-0000-0000000000${n}`
const root = async () => db.exec("reset role; select set_config('test.uid','',false)")
const as = async user => db.exec(`reset role; select set_config('test.uid','${user}',false); set role authenticated`)
const rejects = (pattern, sql, params) => assert.rejects(q(sql, params), pattern)
const [platform, admin, reviewer, member, approver] = [10, 11, 12, 13, 14].map(id)

await db.exec(`create role authenticated; create role anon; create role service_role bypassrls;
create schema auth; create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb default '{}');
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid',true),'')::uuid $$;
create schema storage;
create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
create table storage.objects(id uuid default gen_random_uuid(),bucket_id text,name text,metadata jsonb);
alter table storage.objects enable row level security;
grant usage on schema auth,storage,public to authenticated,anon,service_role; grant all on storage.objects to authenticated;
alter default privileges in schema public grant all on tables to anon,authenticated,service_role;
alter default privileges in schema public grant execute on functions to anon,authenticated,service_role;`)
for (const name of files.filter(name => name < fix)) {
  // pg_cron no existe en PGlite: la migración ya contempla su ausencia.
  await db.exec(readFileSync(new URL(name, dir), 'utf8'))
}

for (const user of [platform, admin, reviewer, member, approver]) await q('insert into auth.users(id,email) values($1,$2)', [user, user.slice(-2) + '@x.com'])
await q('insert into platform_admins values($1) on conflict do nothing', [platform])
const newCompany = async name => { await as(platform); return (await q('select create_company_workspace($1,$2) id', [name, name.toLowerCase()]))[0].id }
const c = await newCompany('Cliente')
for (const [user, role] of [[admin, 'admin'], [reviewer, 'responsible'], [member, 'member'], [approver, 'responsible']]) await q('insert into company_members(company_id,user_id,role) values($1,$2,$3)', [c, user, role])
const newDoc = async (title, by = admin, company = c) => {
  const doc = crypto.randomUUID()
  await q("insert into documents(id,company_id,title,file_name,file_path,mime_type,file_size,created_by) values($1,$2,$3,'v1.pdf',$4,'application/pdf',5,$5)", [doc, company, title, `${company}/${doc}/v1.pdf`, by])
  return doc
}
// Datos previos a la corrección: correo alterado y un aviso ya emitido.
await as(member); await q("update profiles set email='otro@x.com' where id=$1", [member])
await as(admin); const oldDue = await newDoc('Previo'); await q("update documents set review_due_at=now() + interval '2 days' where id=$1", [oldDue])
await root(); await q('select generate_sgi_due_notifications()')

const sql = readFileSync(new URL(fix, dir), 'utf8')
await db.exec(sql)
const control = (await db.exec(sql)).at(-1).rows[0] // idempotente
assert.deepEqual(control, { historial_ok: true, circuito_ok: true, correo_ok: true, empresas_ok: true })

// Correo
assert.equal((await q('select email from profiles where id=$1', [member]))[0].email, '13@x.com')
await as(member)
await rejects(/permission denied/, "update profiles set email='x@x.com' where id=$1", [member])
assert.equal((await q("update profiles set full_name='Ana' where id=$1 returning full_name", [member]))[0].full_name, 'Ana')

// Avisos: no se repite el emitido, fecha local correcta, avisa al reprogramar
await root(); await q('select generate_sgi_due_notifications()')
assert.equal((await q("select count(*)::int n from sgi_notifications where document_id=$1 and user_id=$2", [oldDue, admin]))[0].n, 1)
await as(admin); const dated = await newDoc('Fecha')
await q("update documents set review_due_at='2020-12-31 23:59:59-03' where id=$1", [dated])
await root(); await q('select generate_sgi_due_notifications()')
assert.match((await q('select message from sgi_notifications where document_id=$1 limit 1', [dated]))[0].message, /31\/12\/2020/)
assert.equal((await q('select generate_sgi_due_notifications() n'))[0].n, 0)
await as(admin); await q("update documents set review_due_at='2021-02-01 23:59:59-03' where id=$1", [dated])
await root(); assert.ok((await q('select generate_sgi_due_notifications() n'))[0].n > 0)
for (const user of [platform, admin]) { await as(user); const r = (await q('select count(*)::int n, count(*) filter(where user_id<>$1)::int ajenas from sgi_notifications', [user]))[0]; assert.ok(r.n > 0); assert.equal(r.ajenas, 0) }

// Circuito
await as(admin)
const doc = await newDoc('Circuito')
const version = (d, path = `${c}/${d}/v2.pdf`) => q("select create_document_version($1,'v2.pdf',$2,'application/pdf',9) v", [d, path])
await rejects(/document_workflow_required/, "update documents set status='approved' where id=$1", [doc])
await rejects(/document_workflow_required/, 'update documents set reviewed_at=now() where id=$1', [doc])
await rejects(/document_must_start_as_draft/, "insert into documents(company_id,title,file_name,file_path,mime_type,file_size,created_by,status) values($1,'X','a','b','c',1,$2,'approved')", [c, admin])
await assert.rejects(version(doc, 'otra/ruta.pdf'), /invalid_document_path/)
assert.equal((await version(doc))[0].v, 2)
await q("update documents set title='Circuito editado', review_due_at=now() where id=$1", [doc])
await q('select submit_document_for_review($1,$2,$3)', [doc, reviewer, approver])
await assert.rejects(version(doc, `${c}/${doc}/v3.pdf`), /new_version_requires_draft/)
await as(approver); await rejects(/review_required/, 'select approve_document($1)', [doc])
await as(reviewer); await q('select review_document($1)', [doc])
await as(approver); await q("select reject_document($1,'Corregir')", [doc])
await as(admin); await q('select submit_document_for_review($1,$2,$3)', [doc, reviewer, approver])
await as(reviewer); await q('select review_document($1)', [doc])
await as(approver); await q('select approve_document($1)', [doc])
await as(admin)
assert.equal((await q('select status from documents where id=$1', [doc]))[0].status, 'approved')
await rejects(/document_workflow_required/, "update documents set status='draft' where id=$1", [doc])

// Historial tras borrar
await q('delete from documents where id=$1', [doc])
const [deleted] = await q('select * from document_deletions where document_id=$1', [doc])
assert.equal(deleted.deleted_by, admin); assert.equal(deleted.status, 'approved'); assert.ok(deleted.history.length >= 6)
await rejects(/permission denied/, 'delete from document_deletions')
await as(member); assert.equal((await q('select * from document_deletions')).length, 0)

// Persona dada de baja: no traba el documento
await as(admin); const stuck = await newDoc('Baja')
await q('update documents set responsible_id=$2 where id=$1', [stuck, reviewer])
await q('select submit_document_for_review($1,$2,$2)', [stuck, reviewer])
await q('update company_members set is_active=false where user_id=$1', [reviewer])
await q('select review_document($1)', [stuck])
await q("select reject_document($1,'Cambiar responsable')", [stuck])
await q('select submit_document_for_review($1,$2,$2)', [stuck, approver])

// Eliminar una cuenta que cargó de todo (es revisora y aprobadora a la vez)
const busy = id(20)
await root(); await q("insert into auth.users(id,email) values($1,'busy@x.com')", [busy])
await as(platform); await q("insert into company_members(company_id,user_id,role) values($1,$2,'admin')", [c, busy])
await as(busy)
const owned = await newDoc('Propio', busy)
await q('update documents set responsible_id=$2 where id=$1', [owned, busy]); await q('select submit_document_for_review($1,$2,$2)', [owned, busy])
await q("insert into work_entries(company_id,location,hours) values($1,'Planta',2)", [c])
const unit = (await q("insert into hys_units(company_id,name) values($1,'Sede') returning id", [c]))[0].id
await q("insert into hys_actions(company_id,unit_id,title,created_by) values($1,$2,'Accion',$3)", [c, unit, busy])
const record = async (company, u, by, prev = null) => (await q("insert into hys_records(company_id,unit_id,section,title,created_by,supersedes_id,version_no) values($1,$2,'legal','Reg',$3,$4,$5) returning id", [company, u, by, prev, prev ? 2 : 1]))[0].id
await record(c, unit, busy, await record(c, unit, busy))
await q("select hys_create_folder($1,$2,'legal',null,'Carpeta')", [c, unit])
await q("insert into hys_grants(company_id,user_id,section,permission,granted_by) values($1,$2,'legal','read',$3)", [c, member, busy])
const requirement = (await q('select id from sgi_requirements where company_id=$1 limit 1', [c]))[0].id
await q("insert into sgi_requirement_evaluations(company_id,requirement_id,status,evaluated_by) values($1,$2,'partial',$3)", [c, requirement, busy])
await q("insert into document_folders(company_id,requirement_id,name,created_by) values($1,$2,'F',$3)", [c, requirement, busy])
await rejects(/creator_is_immutable/, 'update documents set created_by=null where id=$1', [owned])
await root(); await q('delete from auth.users where id=$1', [busy])
const orphan = (await q('select status,created_by,responsible_id,reviewer_id from documents where id=$1', [owned]))[0]
assert.deepEqual(orphan, { status: 'in_progress', created_by: null, responsible_id: null, reviewer_id: null })
assert.equal((await q("select count(*)::int n from work_entries where location='Planta' and created_by is null"))[0].n, 1)
assert.equal((await q("select count(*)::int n from work_entry_activity where action='updated'"))[0].n, 0)
assert.equal((await q('select count(*)::int n from hys_records'))[0].n, 2)
await as(admin); await rejects(/review_required/, 'select approve_document($1)', [owned])
await q('select review_document($1)', [owned]); await q('select approve_document($1)', [owned])
await q("update work_entries set hours=3 where location='Planta'")
await rejects(/last_active_admin_required/, "update company_members set role='member' where user_id=$1", [admin])
await root(); await rejects(/last_active_admin_required/, 'delete from auth.users where id=$1', [admin])

// Eliminar la empresa con todo adentro
await q("insert into storage.objects(bucket_id,name) values('sgi-documents',$1),('hys-files',$1),('hys-files','otra/a')", [c + '/a'])
await as(platform)
const job = (await q("select purge_company_workspace($1,'Cliente') j", [c]))[0].j
await root()
assert.equal((await q('select count(*)::int n from company_purge_objects where job_id=$1', [job]))[0].n, 2)
for (const table of ['documents', 'work_entries', 'hys_records', 'hys_actions', 'company_members', 'document_deletions']) assert.equal((await q(`select count(*)::int n from ${table} where company_id=$1`, [c]))[0].n, 0, table)
const loose = await q(`select conrelid::regclass::text t, conname from pg_constraint
  where contype='f' and confrelid='public.profiles'::regclass and confdeltype not in ('c','n')`)
assert.deepEqual(loose, [], 'toda referencia a una persona permite eliminar su cuenta')
console.log('Correcciones de base verificadas.')
