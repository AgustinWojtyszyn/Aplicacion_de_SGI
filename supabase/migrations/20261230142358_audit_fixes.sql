-- EP GESTIÓN · Correcciones de la auditoría del 30/12/2026.
-- Ejecutar COMPLETO en el SQL Editor del proyecto SGI. Se puede repetir.
-- No borra ni modifica documentos, versiones, carpetas, trabajos ni membresías.
-- Después de ejecutarlo, volver a desplegar la Edge Function delete-company.
begin;
set local lock_timeout = '10s';

do $$
begin
  if to_regclass('public.hys_records') is null or to_regclass('public.sgi_notifications') is null
     or to_regclass('public.company_purge_objects') is null
     or to_regprocedure('public.hys_is_member(uuid,uuid)') is null then
    raise exception 'Faltan migraciones anteriores del SGI. Verificá que sea el proyecto correcto.';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- 1. Avisos de vencimiento: fecha en hora argentina y nuevo aviso al reprogramar.
-- ---------------------------------------------------------------------------
alter table public.sgi_notifications add column if not exists due_at timestamptz;

-- Los avisos ya emitidos para la fecha vigente no se vuelven a enviar.
update public.sgi_notifications n
set due_at = d.review_due_at
from public.documents d
where d.id = n.document_id and n.due_at is null
  and n.kind in ('review_overdue', 'review_due_soon')
  and position(to_char(d.review_due_at at time zone 'UTC', 'DD/MM/YYYY') in n.message) > 0;

create or replace function public.generate_sgi_due_notifications()
returns integer language plpgsql security definer set search_path = public, pg_temp
as $$
declare v_inserted integer := 0;
begin
  insert into public.sgi_notifications (company_id, user_id, document_id, kind, title, message, due_at)
  select due.company_id, recipient.user_id, due.id, due.kind,
    case when due.kind = 'review_overdue' then 'Documento vencido' else 'Revisión próxima a vencer' end,
    case when due.kind = 'review_overdue'
      then due.title || ' superó su fecha objetivo de revisión (' || due.due_label || ').'
      else due.title || ' vence el ' || due.due_label || '.' end,
    due.review_due_at
  from (
    select d.*,
      case when d.review_due_at < now() then 'review_overdue' else 'review_due_soon' end as kind,
      to_char(d.review_due_at at time zone 'America/Argentina/Buenos_Aires', 'DD/MM/YYYY') as due_label
    from public.documents d
    join public.companies c on c.id = d.company_id and c.is_active
    where d.status <> 'approved'
      and d.review_due_at is not null
      and d.review_due_at <= now() + interval '7 days'
  ) due
  cross join lateral (
    select candidates.user_id
    from (values (due.responsible_id), (due.reviewer_id), (due.approver_id)) as candidates(user_id)
    where candidates.user_id is not null
      and public.is_company_member(due.company_id, candidates.user_id)
    union
    select cm.user_id from public.company_members cm
    where cm.company_id = due.company_id and cm.is_active and cm.role = 'admin'::public.company_role
    union
    -- Cada administrador global recibe su propio aviso: ya no lee los ajenos.
    select pa.user_id from public.platform_admins pa
  ) recipient
  where not exists (
    select 1 from public.sgi_notifications existing
    where existing.document_id = due.id and existing.user_id = recipient.user_id
      and existing.kind = due.kind and existing.due_at = due.review_due_at
  );
  get diagnostics v_inserted = row_count;
  return v_inserted;
end;
$$;
revoke all on function public.generate_sgi_due_notifications() from public, anon, authenticated;
grant execute on function public.generate_sgi_due_notifications() to service_role;

-- Cada persona ve y marca como leídas solamente sus propias notificaciones.
drop policy if exists sgi_notifications_platform_admin_select on public.sgi_notifications;
drop policy if exists sgi_notifications_platform_admin_update on public.sgi_notifications;

-- ---------------------------------------------------------------------------
-- 2. Perfil: el correo proviene de la cuenta y no se edita desde el navegador.
-- ---------------------------------------------------------------------------
revoke update on public.profiles from public, anon, authenticated;
grant update (full_name) on public.profiles to authenticated;
update public.profiles p set email = u.email
from auth.users u where u.id = p.id and p.email is distinct from u.email;

-- ---------------------------------------------------------------------------
-- 3. Eliminar usuarios conservando lo que cargaron.
-- ---------------------------------------------------------------------------
do $$
declare v record;
begin
  for v in select * from (values
    ('document_folders','created_by'), ('sgi_requirement_evaluations','evaluated_by'),
    ('hys_actions','created_by'), ('hys_records','created_by'),
    ('hys_folders','created_by'), ('hys_grants','granted_by')
  ) t(tbl, col) loop
    if to_regclass('public.' || v.tbl) is null then continue; end if;
    execute format('alter table public.%I alter column %I drop not null', v.tbl, v.col);
    execute format('alter table public.%I drop constraint if exists %I', v.tbl, v.tbl || '_' || v.col || '_fkey');
    execute format('alter table public.%I add constraint %I foreign key (%I) references public.profiles(id) on delete set null',
      v.tbl, v.tbl || '_' || v.col || '_fkey', v.col);
  end loop;
end;
$$;

-- SECURITY DEFINER: la comprobación del perfil no debe depender de lo que RLS deja ver.
create or replace function public.prepare_document_status()
returns trigger language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  if new.status = 'approved' and (tg_op = 'INSERT' or old.status is distinct from new.status) then
    new.approved_at = now();
  elsif new.status <> 'approved' then
    new.approved_at = null;
  end if;

  if tg_op = 'UPDATE' then
    if new.company_id is distinct from old.company_id then
      raise exception 'document_company_is_immutable';
    end if;
    if new.created_by is distinct from old.created_by and not (
      new.created_by is null and not exists (select 1 from public.profiles where id = old.created_by)
    ) then
      raise exception 'document_creator_is_immutable';
    end if;
    if new.file_path is distinct from old.file_path then
      raise exception 'document_file_path_is_immutable';
    end if;
  end if;
  return new;
end;
$$;

create or replace function public.prepare_work_entry()
returns trigger language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  if tg_op = 'UPDATE' and (
    (old.created_by is not null and new.created_by is null
      and not exists (select 1 from public.profiles where id = old.created_by))
    or (old.updated_by is not null and new.updated_by is null
      and not exists (select 1 from public.profiles where id = old.updated_by))
  ) then
    return new; -- Se eliminó la cuenta: el trabajo queda igual, sin autor.
  end if;

  new.location := trim(new.location);
  new.description := nullif(trim(coalesce(new.description, '')), '');
  if tg_op = 'INSERT' then
    if auth.uid() is null then raise exception 'not_authenticated'; end if;
    new.created_by := auth.uid();
    new.updated_by := auth.uid();
  else
    if new.company_id is distinct from old.company_id then
      raise exception 'work_entry_company_is_immutable';
    end if;
    if new.created_by is distinct from old.created_by then
      raise exception 'work_entry_creator_is_immutable';
    end if;
    new.updated_by := auth.uid();
    new.updated_at := now();
  end if;
  return new;
end;
$$;

-- Las referencias se validan al asignarlas. Así, una persona dada de baja no
-- impide aprobar, devolver ni editar los documentos en los que figuraba.
create or replace function public.validate_document_references()
returns trigger language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  if new.module_id is not null
    and (tg_op = 'INSERT' or new.module_id is distinct from old.module_id)
    and not exists (
      select 1 from public.modules m
      where m.id = new.module_id and m.company_id = new.company_id and m.is_active = true
    ) then
    raise exception 'document_module_must_belong_to_company';
  end if;

  if new.responsible_id is not null
    and (tg_op = 'INSERT' or new.responsible_id is distinct from old.responsible_id)
    and not public.is_company_member(new.company_id, new.responsible_id) then
    raise exception 'document_responsible_must_belong_to_company';
  end if;

  if tg_op = 'UPDATE' and old.status <> 'draft' and (
    new.title is distinct from old.title
    or new.description is distinct from old.description
    or new.document_type is distinct from old.document_type
    or new.norm is distinct from old.norm
    or new.module_id is distinct from old.module_id
    or new.requirement_id is distinct from old.requirement_id
    or (new.responsible_id is distinct from old.responsible_id and not (
      new.responsible_id is null and not exists (select 1 from public.profiles where id = old.responsible_id)
    ))
    or new.review_due_at is distinct from old.review_due_at
  ) then
    raise exception 'document_metadata_locked_during_review';
  end if;
  return new;
end;
$$;

-- El historial registra al autor solo si su cuenta todavía existe.
create or replace function public.log_document_activity()
returns trigger language plpgsql security definer set search_path = public, pg_temp
as $$
declare v_actor uuid;
begin
  select id into v_actor from public.profiles where id = coalesce(auth.uid(), new.created_by);
  if tg_op = 'INSERT' then
    insert into public.document_activity (document_id, actor_id, action, to_status, details)
    values (new.id, v_actor, 'created', new.status, jsonb_build_object('title', new.title));
  elsif new.status is distinct from old.status then
    insert into public.document_activity (document_id, actor_id, action, from_status, to_status)
    values (new.id, v_actor, 'status_changed', old.status, new.status);
  elsif new.responsible_id is distinct from old.responsible_id then
    insert into public.document_activity (document_id, actor_id, action, details)
    values (new.id, v_actor, 'responsible_changed',
      jsonb_build_object('from', old.responsible_id, 'to', new.responsible_id));
  elsif new.title is distinct from old.title
    or new.description is distinct from old.description
    or new.document_type is distinct from old.document_type
    or new.norm is distinct from old.norm
    or new.module_id is distinct from old.module_id then
    insert into public.document_activity (document_id, actor_id, action, details)
    values (new.id, v_actor, 'metadata_updated', jsonb_build_object('title', new.title));
  end if;
  return new;
end;
$$;

create or replace function public.validate_document_sgi_links()
returns trigger language plpgsql set search_path = public, pg_temp
as $$
begin
  if new.requirement_id is not null and not exists (
    select 1 from public.sgi_requirements r
    where r.id = new.requirement_id and r.company_id = new.company_id and r.is_active
  ) and (tg_op = 'INSERT' or new.requirement_id is distinct from old.requirement_id) then
    raise exception 'requirement_must_belong_to_company';
  end if;

  if new.folder_id is not null and (tg_op = 'INSERT'
    or new.folder_id is distinct from old.folder_id
    or new.requirement_id is distinct from old.requirement_id) then
    if new.requirement_id is null then raise exception 'folder_requires_requirement'; end if;
    if not exists (
      select 1 from public.document_folders f
      where f.id = new.folder_id and f.company_id = new.company_id
        and f.requirement_id = new.requirement_id
    ) then
      raise exception 'folder_must_belong_to_document_requirement';
    end if;
  end if;

  if new.reviewer_id is not null
    and (tg_op = 'INSERT' or new.reviewer_id is distinct from old.reviewer_id)
    and not public.is_company_member(new.company_id, new.reviewer_id) then
    raise exception 'reviewer_must_belong_to_company';
  end if;
  if new.approver_id is not null
    and (tg_op = 'INSERT' or new.approver_id is distinct from old.approver_id)
    and not public.is_company_member(new.company_id, new.approver_id) then
    raise exception 'approver_must_belong_to_company';
  end if;
  return new;
end;
$$;

create or replace function public.hys_validate_grant()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.granted_by is null and old.granted_by is not null
    and not exists (select 1 from public.profiles where id = old.granted_by) then
    return new;
  end if;
  if not exists (
    select 1 from public.company_members cm
    where cm.company_id = new.company_id and cm.user_id = new.user_id and cm.is_active
  ) and not public.is_platform_admin(new.user_id) then
    raise exception 'Usuario sin membresía activa en esta empresa';
  end if;
  if new.granted_by is distinct from (select auth.uid()) then
    raise exception 'Concedente inválido';
  end if;
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Eliminar empresas completas, incluidos los archivos de Higiene y Seguridad.
-- ---------------------------------------------------------------------------
create or replace function public.protect_last_company_admin()
returns trigger language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  if old.role = 'admin' and old.is_active
    and (tg_op = 'DELETE' or new.role <> 'admin' or not new.is_active)
    -- Si la empresa ya se está eliminando, no queda nada que administrar.
    and (tg_op = 'UPDATE' or exists (select 1 from public.companies where id = old.company_id))
    and not exists (
      select 1 from public.company_members cm
      where cm.company_id = old.company_id and cm.user_id <> old.user_id
        and cm.role = 'admin' and cm.is_active
    ) then
    raise exception 'last_active_admin_required';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

create or replace function public.audit_work_entry()
returns trigger language plpgsql security definer set search_path = public, pg_temp
as $$
declare v_row public.work_entries%rowtype; v_action text;
begin
  if tg_op = 'DELETE' then
    if not exists (select 1 from public.companies where id = old.company_id) then return old; end if;
    v_row := old; v_action := 'deleted';
  elsif tg_op = 'INSERT' then
    v_row := new; v_action := 'created';
  else
    -- Desvincular una cuenta eliminada no es una edición del trabajo.
    if (new.created_by is null and old.created_by is not null)
      or (new.updated_by is null and old.updated_by is not null) then return new; end if;
    v_row := new; v_action := 'updated';
  end if;
  insert into public.work_entry_activity (company_id, work_entry_id, actor_id, action, entry_snapshot)
  values (v_row.company_id, v_row.id, auth.uid(), v_action, to_jsonb(v_row));
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

create or replace function public.hys_log_action()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'DELETE' and not exists (select 1 from public.companies where id = old.company_id) then
    return old;
  end if;
  insert into public.hys_action_history(action_id, company_id, unit_id, event, actor_id, details)
  values (
    coalesce(new.id,old.id), coalesce(new.company_id,old.company_id), coalesce(new.unit_id,old.unit_id),
    case tg_op when 'INSERT' then 'created' when 'UPDATE' then 'updated' else 'deleted' end,
    (select auth.uid()),
    case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end
  );
  return coalesce(new,old);
end;
$$;

-- Permite quitar juntas todas las versiones de un registro. Sigue impidiendo
-- borrar una versión que tenga una posterior.
alter table public.hys_records drop constraint if exists hys_records_supersedes_id_fkey;
alter table public.hys_records add constraint hys_records_supersedes_id_fkey
  foreign key (supersedes_id) references public.hys_records(id) on delete no action;

alter table public.company_purge_objects
  add column if not exists bucket_id text not null default 'sgi-documents';
alter table public.company_purge_objects drop constraint if exists company_purge_objects_pkey;
alter table public.company_purge_objects add constraint company_purge_objects_pkey
  primary key (job_id, bucket_id, object_path);

create or replace function public.purge_company_workspace(p_company_id uuid, p_expected_name text)
returns uuid language plpgsql security definer set search_path = public, pg_temp
as $function$
declare v_company record; v_job_id uuid;
begin
  if auth.uid() is null then raise exception 'not_authenticated'; end if;
  if not public.is_platform_admin(auth.uid()) then raise exception 'not_authorized'; end if;
  if p_company_id is null or p_expected_name is null then raise exception 'invalid_company'; end if;

  select c.id, c.name, c.slug into v_company
  from public.companies c where c.id = p_company_id for update;
  if not found then raise exception 'company_not_found'; end if;
  if v_company.slug = 'ep-consultora' then raise exception 'system_company_cannot_be_deleted'; end if;
  if v_company.name is distinct from p_expected_name then raise exception 'company_name_mismatch'; end if;

  insert into public.company_purge_jobs (company_id, company_name, company_slug, requested_by)
  values (v_company.id, v_company.name, v_company.slug, auth.uid())
  returning id into v_job_id;

  -- Solo lectura de Storage: los archivos se quitan con la API oficial.
  insert into public.company_purge_objects (job_id, bucket_id, object_path)
  select v_job_id, o.bucket_id, o.name from storage.objects o
  where o.bucket_id in ('sgi-documents', 'hys-files')
    and o.name like p_company_id::text || '/%'
  on conflict do nothing;

  -- Los legajos referencian sedes y acciones: se quitan antes que ellas.
  delete from public.hys_records where company_id = p_company_id;
  delete from public.hys_actions where company_id = p_company_id;
  delete from public.companies where id = p_company_id;
  return v_job_id;
end;
$function$;
revoke all on function public.purge_company_workspace(uuid, text) from public, anon, authenticated;
grant execute on function public.purge_company_workspace(uuid, text) to authenticated;

create or replace function public.refresh_company_purge_objects(p_job_id uuid)
returns integer language plpgsql security definer set search_path = public, pg_temp
as $function$
declare v_company_id uuid; v_inserted integer;
begin
  select j.company_id into v_company_id from public.company_purge_jobs j
  where j.id = p_job_id and j.finished_at is null for update;
  if not found then raise exception 'purge_job_not_found'; end if;
  insert into public.company_purge_objects (job_id, bucket_id, object_path)
  select p_job_id, o.bucket_id, o.name from storage.objects o
  where o.bucket_id in ('sgi-documents', 'hys-files')
    and o.name like v_company_id::text || '/%'
  on conflict do nothing;
  get diagnostics v_inserted = row_count;
  return v_inserted;
end;
$function$;
revoke all on function public.refresh_company_purge_objects(uuid) from public, anon, authenticated;
grant execute on function public.refresh_company_purge_objects(uuid) to service_role;

-- ---------------------------------------------------------------------------
-- 5. El circuito revisión → aprobación también es obligatorio en la base.
-- ---------------------------------------------------------------------------
-- SECURITY INVOKER a propósito: las funciones del circuito corren como su dueño
-- y pasan; una escritura directa desde el navegador llega como "authenticated".
create or replace function public.guard_document_workflow()
returns trigger language plpgsql set search_path = public, pg_temp
as $$
begin
  if current_user not in ('authenticated', 'anon') then return new; end if;
  if tg_op = 'INSERT' then
    if new.status <> 'draft' or new.current_version <> 1 or new.reviewer_id is not null
      or new.approver_id is not null or new.reviewed_at is not null
      or new.submitted_for_review_at is not null then
      raise exception 'document_must_start_as_draft';
    end if;
  elsif new.status is distinct from old.status
    or new.reviewer_id is distinct from old.reviewer_id
    or new.approver_id is distinct from old.approver_id
    or new.reviewed_at is distinct from old.reviewed_at
    or new.approved_at is distinct from old.approved_at
    or new.submitted_for_review_at is distinct from old.submitted_for_review_at
    or new.current_version is distinct from old.current_version
    or new.file_name is distinct from old.file_name
    or new.mime_type is distinct from old.mime_type
    or new.file_size is distinct from old.file_size then
    raise exception 'document_workflow_required';
  end if;
  return new;
end;
$$;
drop trigger if exists documents_guard_workflow on public.documents;
create trigger documents_guard_workflow before insert or update on public.documents
for each row execute function public.guard_document_workflow();

create or replace function public.create_document_version(
  p_document_id uuid, p_file_name text, p_file_path text,
  p_mime_type text, p_file_size bigint, p_comment text default null
)
returns integer language plpgsql security definer set search_path = public, pg_temp
as $$
declare v_document public.documents%rowtype; v_version integer;
begin
  if auth.uid() is null then raise exception 'not_authenticated'; end if;
  select * into v_document from public.documents where id = p_document_id for update;
  if not found then raise exception 'document_not_found'; end if;
  if not public.has_company_role(v_document.company_id, array['admin'::public.company_role])
  then raise exception 'not_authorized'; end if;
  if v_document.status <> 'draft' then raise exception 'new_version_requires_draft'; end if;
  if not starts_with(coalesce(p_file_path, ''), v_document.company_id::text || '/' || p_document_id::text || '/')
  then raise exception 'invalid_document_path'; end if;
  v_version := v_document.current_version + 1;
  insert into public.document_versions
    (document_id, version_number, file_name, file_path, mime_type, file_size, comment, created_by)
  values (p_document_id, v_version, trim(p_file_name), p_file_path,
    p_mime_type, p_file_size, nullif(trim(coalesce(p_comment, '')), ''), auth.uid());
  update public.documents set current_version = v_version where id = p_document_id;
  insert into public.document_activity (document_id, actor_id, action, details)
  values (p_document_id, auth.uid(), 'version_created',
    jsonb_build_object('version', v_version, 'file_name', p_file_name));
  return v_version;
end;
$$;

create or replace function public.approve_document(p_document_id uuid, p_comment text default null)
returns void language plpgsql security definer set search_path = public, pg_temp
as $$
declare v_document public.documents%rowtype; v_target uuid;
begin
  if auth.uid() is null then raise exception 'not_authenticated'; end if;
  select * into v_document from public.documents where id = p_document_id for update;
  if not found then raise exception 'document_not_found'; end if;
  if not public.has_company_role(v_document.company_id,
       array['admin'::public.company_role, 'responsible'::public.company_role])
     or (not public.has_company_role(v_document.company_id,
       array['admin'::public.company_role]) and v_document.approver_id is distinct from auth.uid())
  then raise exception 'not_designated_approver'; end if;
  if v_document.status <> 'in_progress' then raise exception 'document_not_in_review'; end if;
  -- También si el revisor designado fue eliminado: otro administrador registra la revisión.
  if v_document.reviewed_at is null then raise exception 'review_required_before_approval'; end if;
  update public.documents set status = 'approved' where id = p_document_id;
  insert into public.document_activity (document_id, actor_id, action, from_status, to_status, details)
  values (p_document_id, auth.uid(), 'approved', 'in_progress', 'approved',
    jsonb_build_object('comment', nullif(trim(coalesce(p_comment, '')), '')));
  v_target := coalesce(v_document.responsible_id, v_document.created_by);
  if v_target is not null then
    insert into public.sgi_notifications (company_id, user_id, document_id, kind, title, message)
    values (v_document.company_id, v_target, p_document_id,
      'approved', 'Documento aprobado', v_document.title || ' fue aprobado y quedó vigente.');
  end if;
end;
$$;

create or replace function public.reject_document(p_document_id uuid, p_comment text)
returns void language plpgsql security definer set search_path = public, pg_temp
as $$
declare v_document public.documents%rowtype; v_target uuid;
begin
  if auth.uid() is null then raise exception 'not_authenticated'; end if;
  if nullif(trim(coalesce(p_comment, '')), '') is null
  then raise exception 'rejection_comment_required'; end if;
  select * into v_document from public.documents where id = p_document_id for update;
  if not found then raise exception 'document_not_found'; end if;
  if not public.has_company_role(v_document.company_id,
       array['admin'::public.company_role, 'responsible'::public.company_role])
     or (not public.has_company_role(v_document.company_id, array['admin'::public.company_role])
       and v_document.reviewer_id is distinct from auth.uid()
       and v_document.approver_id is distinct from auth.uid())
  then raise exception 'not_authorized'; end if;
  if v_document.status <> 'in_progress' then raise exception 'document_not_in_review'; end if;
  update public.documents
  set status = 'draft', reviewed_at = null, submitted_for_review_at = null
  where id = p_document_id;
  insert into public.document_activity (document_id, actor_id, action, from_status, to_status, details)
  values (p_document_id, auth.uid(), 'rejected', 'in_progress', 'draft',
    jsonb_build_object('comment', trim(p_comment)));
  v_target := coalesce(v_document.responsible_id, v_document.created_by);
  if v_target is not null then
    insert into public.sgi_notifications (company_id, user_id, document_id, kind, title, message)
    values (v_document.company_id, v_target, p_document_id,
      'changes_requested', 'Documento con observaciones',
      v_document.title || ' volvió a borrador con cambios solicitados.');
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- 6. Constancia permanente de los documentos eliminados.
-- ---------------------------------------------------------------------------
create table if not exists public.document_deletions (
  id bigint generated always as identity primary key,
  company_id uuid not null references public.companies(id) on delete cascade,
  document_id uuid not null,
  title text not null,
  document_type text,
  status public.document_status not null,
  current_version integer not null,
  deleted_by uuid references public.profiles(id) on delete set null,
  deleted_at timestamptz not null default now(),
  history jsonb not null default '[]'::jsonb
);
create index if not exists document_deletions_company_idx
  on public.document_deletions(company_id, deleted_at desc);
create index if not exists document_deletions_deleted_by_idx on public.document_deletions(deleted_by);
alter table public.document_deletions enable row level security;
revoke all on public.document_deletions from public, anon, authenticated;
grant select on public.document_deletions to authenticated;
drop policy if exists document_deletions_select_admin on public.document_deletions;
create policy document_deletions_select_admin on public.document_deletions for select to authenticated
using (public.has_company_role(company_id, array['admin'::public.company_role]));

create or replace function public.log_document_deletion()
returns trigger language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  if exists (select 1 from public.companies where id = old.company_id) then
    insert into public.document_deletions
      (company_id, document_id, title, document_type, status, current_version, deleted_by, history)
    values (old.company_id, old.id, old.title, old.document_type, old.status, old.current_version, auth.uid(),
      coalesce((select jsonb_agg(to_jsonb(a) - 'document_id' order by a.created_at, a.id)
        from public.document_activity a where a.document_id = old.id), '[]'::jsonb));
  end if;
  return old;
end;
$$;
drop trigger if exists documents_log_deletion on public.documents;
create trigger documents_log_deletion before delete on public.documents
for each row execute function public.log_document_deletion();

-- ---------------------------------------------------------------------------
-- 7. Las funciones internas no se llaman desde el navegador.
-- ---------------------------------------------------------------------------
revoke execute on function public.prepare_document_status() from public, anon, authenticated;
revoke execute on function public.prepare_work_entry() from public, anon, authenticated;
revoke execute on function public.log_document_deletion() from public, anon, authenticated;
revoke execute on function public.hys_validate_grant() from public, anon, authenticated;
do $$
begin
  if to_regprocedure('public.bootstrap_ep_consultora_admin()') is not null then
    revoke execute on function public.bootstrap_ep_consultora_admin() from public, anon;
  end if;
end;
$$;

notify pgrst, 'reload schema';
commit;

-- Control final: las cuatro columnas deben decir "true".
select
  to_regclass('public.document_deletions') is not null as historial_ok,
  exists (select 1 from pg_trigger where tgname = 'documents_guard_workflow') as circuito_ok,
  not has_column_privilege('authenticated', 'public.profiles', 'email', 'update') as correo_ok,
  exists (select 1 from information_schema.columns where table_schema = 'public'
    and table_name = 'company_purge_objects' and column_name = 'bucket_id') as empresas_ok;
