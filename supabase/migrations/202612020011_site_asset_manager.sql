INSERT INTO storage.buckets (id, name, public) VALUES ('files', 'files', true)
ON CONFLICT (id) DO UPDATE SET public = true;

-- Tinbase can ship with permissive Storage defaults. Restrictive policies
-- apply even when an existing installation still has those defaults.
CREATE POLICY guard_asset_insert ON storage.objects AS RESTRICTIVE FOR INSERT TO anon, authenticated
WITH CHECK (bucket_id NOT IN ('files', 'images'));
CREATE POLICY guard_asset_update ON storage.objects AS RESTRICTIVE FOR UPDATE TO anon, authenticated
USING (bucket_id NOT IN ('files', 'images')) WITH CHECK (bucket_id NOT IN ('files', 'images'));
CREATE POLICY guard_asset_delete ON storage.objects AS RESTRICTIVE FOR DELETE TO anon, authenticated
USING (bucket_id NOT IN ('files', 'images'));

-- Public object URLs remain public. Authenticated Storage listings are scoped.
DROP POLICY "Public access to view images" ON storage.objects;
CREATE POLICY read_site_assets ON storage.objects FOR SELECT TO authenticated
USING (bucket_id IN ('images', 'files'));

CREATE POLICY guard_asset_listing ON storage.objects AS RESTRICTIVE FOR SELECT TO anon, authenticated
USING (CASE
  WHEN bucket_id NOT IN ('images', 'files') THEN true
  WHEN auth.uid() IS NULL THEN false
  WHEN split_part(name, '/', 1) ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
    THEN public.can_access_site(split_part(name, '/', 1)::uuid)
  ELSE bucket_id = 'images' AND name = 'server-logo.svg'
END);

-- Holds only pending work so a restart can finish or undo a Storage operation.
CREATE TABLE public.site_asset_cleanup (
  site_id uuid PRIMARY KEY,
  bucket text NOT NULL CHECK (bucket IN ('images', 'files')),
  paths text[] NOT NULL
);
ALTER TABLE public.site_asset_cleanup ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.site_asset_cleanup TO service_role;

CREATE FUNCTION public.renew_site_asset_operation(site uuid, operation uuid)
RETURNS boolean LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  UPDATE public.site_publish_leases
    SET expires_at = clock_timestamp() + interval '6 minutes'
    WHERE site_id = site AND build_id = operation AND NOT deleting
      AND expires_at > clock_timestamp();
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.renew_site_asset_operation(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.renew_site_asset_operation(uuid, uuid) TO service_role;
