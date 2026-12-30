-- Ya aplicada en producción el 04/12/2026; se agrega al repo para que coincida.
begin;
drop policy if exists sgi_documents_select_company_member on storage.objects;
create policy sgi_documents_select_company_member on storage.objects for select to authenticated using (bucket_id = 'sgi-documents' and public.is_company_member(public.safe_storage_company_id(name)));
drop policy if exists hys_folder_uploads_read_authorized on public.hys_folder_uploads;
create policy hys_folder_uploads_read_authorized on public.hys_folder_uploads for select to authenticated using (exists (select 1 from public.hys_folders f where f.id = hys_folder_uploads.folder_id and public.hys_can(f.company_id, f.section, f.unit_id, false)));
commit;
