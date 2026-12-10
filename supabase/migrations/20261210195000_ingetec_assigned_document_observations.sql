-- Permit observations on assigned INGETEC documents without expanding administrative roles.
create policy comments_insert_ingetec_assigned on public.document_comments
for insert to authenticated
with check (
  author_id = (select auth.uid())
  and exists (
    select 1
    from public.documents d
    join public.companies c on c.id = d.company_id
    where d.id = document_comments.document_id
      and d.responsible_id = (select auth.uid())
      and c.slug = 'ingetec'
      and c.is_active
      and public.has_company_role(d.company_id, array['member'::public.company_role, 'responsible'::public.company_role])
  )
);
