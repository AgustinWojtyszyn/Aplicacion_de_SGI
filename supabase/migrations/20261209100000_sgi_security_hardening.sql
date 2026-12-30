-- Hardening without changing authenticated workflows or RLS predicates.
-- The login company lookup intentionally remains accessible before authentication.
begin;
set local lock_timeout = '5s';
revoke execute on function public.create_company_workspace(text,text) from public, anon;
revoke execute on function public.get_sgi_dashboard_metrics(uuid) from public, anon;
revoke execute on function public.guard_single_company_membership() from public, anon, authenticated;
revoke execute on function public.handle_new_user() from public, anon, authenticated;
revoke execute on function public.has_company_role(uuid,public.company_role[],uuid) from public, anon;
revoke execute on function public.hys_log_action() from public, anon, authenticated;
revoke execute on function public.is_company_member(uuid,uuid) from public, anon;
revoke execute on function public.is_platform_admin(uuid) from public, anon;
revoke execute on function public.list_managed_companies() from public, anon;
revoke execute on function public.log_document_activity() from public, anon, authenticated;
revoke execute on function public.protect_last_company_admin() from public, anon, authenticated;
revoke execute on function public.seed_initial_document_version() from public, anon, authenticated;
revoke execute on function public.set_company_active(uuid,boolean) from public, anon;
revoke execute on function public.shares_company(uuid,uuid) from public, anon;
revoke execute on function public.update_company_workspace(uuid,text,text) from public, anon;
revoke execute on function public.validate_document_references() from public, anon, authenticated;

-- Cache row-independent authentication lookups per statement.
alter policy "company_members_delete_admin" on public."company_members" using (((user_id <> (select auth.uid())) AND has_company_role(company_id, ARRAY['admin'::company_role])));
alter policy "document_folders_insert_member" on public."document_folders" with check (((created_by = (select auth.uid())) AND has_company_role(company_id, ARRAY['admin'::company_role])));
alter policy "profiles_select_company_peers" on public."profiles" using (((id = (select auth.uid())) OR shares_company(id)));
alter policy "profiles_update_self" on public."profiles" using ((id = (select auth.uid()))) with check ((id = (select auth.uid())));
alter policy "notifications_select_self" on public."sgi_notifications" using (((user_id = (select auth.uid())) AND is_company_member(company_id)));
alter policy "notifications_update_self" on public."sgi_notifications" using (((user_id = (select auth.uid())) AND is_company_member(company_id))) with check (((user_id = (select auth.uid())) AND is_company_member(company_id)));
alter policy "sgi_notifications_platform_admin_select" on public."sgi_notifications" using (is_platform_admin((select auth.uid())));
alter policy "sgi_notifications_platform_admin_update" on public."sgi_notifications" using (is_platform_admin((select auth.uid()))) with check (is_platform_admin((select auth.uid())));
alter policy "sgi_evaluations_create_authorized" on public."sgi_requirement_evaluations" with check (((evaluated_by = (select auth.uid())) AND has_company_role(company_id, ARRAY['admin'::company_role])));
alter policy "work_entries_insert_company_member" on public."work_entries" with check (((created_by = (select auth.uid())) AND has_company_role(company_id, ARRAY['admin'::company_role])));

-- Cover previously unindexed foreign keys; do not remove existing indexes.
create index if not exists "idx_document_activity_actor_id" on public."document_activity" ("actor_id");
create index if not exists "idx_document_comments_author_id" on public."document_comments" ("author_id");
create index if not exists "idx_document_folders_created_by" on public."document_folders" ("created_by");
create index if not exists "idx_document_folders_parent_id" on public."document_folders" ("parent_id");
create index if not exists "idx_document_folders_requirement_id" on public."document_folders" ("requirement_id");
create index if not exists "idx_document_versions_created_by" on public."document_versions" ("created_by");
create index if not exists "idx_documents_created_by" on public."documents" ("created_by");
create index if not exists "idx_hys_action_history_actor_id" on public."hys_action_history" ("actor_id");
create index if not exists "idx_hys_actions_created_by" on public."hys_actions" ("created_by");
create index if not exists "idx_hys_folder_uploads_created_by" on public."hys_folder_uploads" ("created_by");
create index if not exists "idx_hys_folders_created_by" on public."hys_folders" ("created_by");
create index if not exists "idx_hys_folders_unit_id_company_id" on public."hys_folders" ("unit_id", "company_id");
create index if not exists "idx_hys_grants_granted_by" on public."hys_grants" ("granted_by");
create index if not exists "idx_hys_grants_unit_id_company_id" on public."hys_grants" ("unit_id", "company_id");
create index if not exists "idx_hys_records_action_id" on public."hys_records" ("action_id");
create index if not exists "idx_hys_records_created_by" on public."hys_records" ("created_by");
create index if not exists "idx_hys_records_supersedes_id" on public."hys_records" ("supersedes_id");
create index if not exists "idx_sgi_notifications_company_id" on public."sgi_notifications" ("company_id");
create index if not exists "idx_sgi_notifications_document_id" on public."sgi_notifications" ("document_id");
create index if not exists "idx_sgi_requirement_evaluations_evaluated_by" on public."sgi_requirement_evaluations" ("evaluated_by");
create index if not exists "idx_sgi_requirement_evaluations_requirement_id" on public."sgi_requirement_evaluations" ("requirement_id");
create index if not exists "idx_work_entries_updated_by" on public."work_entries" ("updated_by");
create index if not exists "idx_work_entry_activity_actor_id" on public."work_entry_activity" ("actor_id");


commit;
