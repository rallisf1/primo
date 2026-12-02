CREATE FUNCTION public.is_server_admin()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT FROM public.server_members WHERE "user" = auth.uid() AND admin
  );
$$;

CREATE FUNCTION public.is_server_member()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT EXISTS (SELECT FROM public.server_members WHERE "user" = auth.uid());
$$;

CREATE FUNCTION public.can_access_site(site_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT site_id IS NOT NULL AND (
    public.is_server_member() OR EXISTS (
      SELECT FROM public.collaborators WHERE site = site_id AND "user" = auth.uid()
    )
  );
$$;

CREATE FUNCTION public.can_access_page(page_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT FROM public.pages WHERE id = page_id AND public.can_access_site(site)
  );
$$;

CREATE FUNCTION public.can_write_site_object(object_name text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT CASE
    WHEN split_part(object_name, '/', 1) = 'backups' THEN public.is_server_admin()
    WHEN split_part(object_name, '/', 1) ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      THEN public.can_access_site(split_part(object_name, '/', 1)::uuid)
    ELSE false
  END;
$$;

CREATE FUNCTION public.remove_access_grant(grant_id bigint, site_id uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  removing_admin boolean;
BEGIN
  IF site_id IS NULL THEN
    LOCK TABLE public.server_members IN SHARE ROW EXCLUSIVE MODE;
  END IF;
  IF NOT public.is_server_admin() THEN
    RAISE EXCEPTION 'Only server administrators can remove access' USING ERRCODE = '42501';
  END IF;

  IF site_id IS NOT NULL THEN
    DELETE FROM public.collaborators WHERE id = grant_id AND site = site_id;
  ELSE
    SELECT admin INTO removing_admin FROM public.server_members WHERE id = grant_id;
    IF removing_admin AND (SELECT count(*) FROM public.server_members WHERE admin) <= 1 THEN
      RAISE EXCEPTION 'The last server administrator cannot be removed';
    END IF;
    DELETE FROM public.server_members WHERE id = grant_id;
  END IF;
END;
$$;

CREATE FUNCTION public.delete_site_records(site_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  IF NOT public.is_server_admin() THEN
    RAISE EXCEPTION 'Only server administrators can delete a site' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.sections WHERE page IN (SELECT id FROM public.pages WHERE site = site_id);
  DELETE FROM public.pages WHERE site = site_id;
  DELETE FROM public.symbols WHERE site = site_id;
  DELETE FROM public.invitations WHERE site = site_id;
  DELETE FROM public.collaborators WHERE site = site_id;
  DELETE FROM public.sites WHERE id = site_id;
END;
$$;

DO $$
DECLARE
  scoped_table text;
  secured_function text;
BEGIN
  FOREACH scoped_table IN ARRAY ARRAY[
    'sites', 'pages', 'symbols', 'sections', 'server_members', 'collaborators',
    'users', 'invitations', 'config'
  ] LOOP
    EXECUTE format('DROP POLICY "Enable ALL for authenticated users" ON public.%I', scoped_table);
  END LOOP;

  FOREACH secured_function IN ARRAY ARRAY[
    'is_server_admin()', 'is_server_member()', 'can_access_site(uuid)', 'can_access_page(uuid)',
    'can_write_site_object(text)', 'remove_access_grant(bigint,uuid)', 'delete_site_records(uuid)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', secured_function);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO authenticated', secured_function);
  END LOOP;
END;
$$;

CREATE POLICY read_members ON public.server_members FOR SELECT TO authenticated
USING ("user" = auth.uid() OR public.is_server_admin());
CREATE POLICY read_collaborators ON public.collaborators FOR SELECT TO authenticated
USING ("user" = auth.uid() OR public.is_server_admin());
CREATE POLICY read_users ON public.users FOR SELECT TO authenticated
USING (id = auth.uid() OR public.is_server_admin());
CREATE POLICY read_invitations ON public.invitations FOR SELECT TO authenticated
USING (public.is_server_admin());
CREATE POLICY manage_config ON public.config FOR ALL TO authenticated
USING (public.is_server_admin()) WITH CHECK (public.is_server_admin());

CREATE POLICY read_sites ON public.sites FOR SELECT TO authenticated
USING (public.can_access_site(id));
CREATE POLICY create_sites ON public.sites FOR INSERT TO authenticated
WITH CHECK (public.is_server_member());
CREATE POLICY edit_sites ON public.sites FOR UPDATE TO authenticated
USING (public.can_access_site(id)) WITH CHECK (public.can_access_site(id));

CREATE POLICY access_pages ON public.pages FOR ALL TO authenticated
USING (public.can_access_site(site)) WITH CHECK (public.can_access_site(site));
CREATE POLICY access_symbols ON public.symbols FOR ALL TO authenticated
USING (public.can_access_site(site)) WITH CHECK (public.can_access_site(site));
CREATE POLICY access_sections ON public.sections FOR ALL TO authenticated
USING (public.can_access_page(page)) WITH CHECK (
  public.can_access_page(page) AND EXISTS (
    SELECT FROM public.symbols AS block
    JOIN public.pages AS parent ON parent.site = block.site
    WHERE block.id = sections.symbol AND parent.id = sections.page
  )
);

DROP POLICY "Give Authenticated users access to upload new sites" ON storage.objects;
DROP POLICY "Give Authenticated users access to update sites" ON storage.objects;
DROP POLICY "Give Authenticated users access to delete sites" ON storage.objects;
DROP POLICY "Give Authenticated users access to upload new images" ON storage.objects;
DROP POLICY "Give Authenticated users access to update images" ON storage.objects;
DROP POLICY "Give Authenticated users access to delete images" ON storage.objects;

CREATE POLICY insert_site_objects ON storage.objects FOR INSERT TO authenticated
WITH CHECK (bucket_id IN ('sites', 'images') AND public.can_write_site_object(name));
CREATE POLICY update_site_objects ON storage.objects FOR UPDATE TO authenticated
USING (bucket_id IN ('sites', 'images') AND public.can_write_site_object(name))
WITH CHECK (bucket_id IN ('sites', 'images') AND public.can_write_site_object(name));
CREATE POLICY delete_site_objects ON storage.objects FOR DELETE TO authenticated
USING (bucket_id IN ('sites', 'images') AND public.can_write_site_object(name));
