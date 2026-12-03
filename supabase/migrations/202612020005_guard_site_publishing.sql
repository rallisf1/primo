CREATE FUNCTION public.protect_deployment_record()
RETURNS trigger LANGUAGE plpgsql SET search_path = ''
AS $$
BEGIN
  IF current_user = 'authenticated' AND (
    (TG_OP = 'INSERT' AND NEW.active_deployment IS NOT NULL)
    OR (TG_OP = 'UPDATE' AND NEW.active_deployment IS DISTINCT FROM OLD.active_deployment)
  ) THEN
    RAISE EXCEPTION 'Deployment records can only be updated by the publishing service'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER protect_site_deployment
BEFORE INSERT OR UPDATE OF active_deployment ON public.sites
FOR EACH ROW EXECUTE FUNCTION public.protect_deployment_record();

CREATE TABLE public.site_publish_leases (
  site_id uuid PRIMARY KEY REFERENCES public.sites(id) ON DELETE CASCADE,
  build_id uuid NOT NULL,
  expires_at timestamptz NOT NULL
);
ALTER TABLE public.site_publish_leases ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.site_publish_leases TO service_role;

CREATE FUNCTION public.acquire_site_publish(site uuid, build uuid)
RETURNS boolean LANGUAGE sql SET search_path = ''
AS $$
  WITH lease AS (
    INSERT INTO public.site_publish_leases (site_id, build_id, expires_at)
    VALUES (site, build, statement_timestamp() + interval '6 minutes')
    ON CONFLICT (site_id) DO UPDATE
    SET build_id = EXCLUDED.build_id, expires_at = EXCLUDED.expires_at
    WHERE site_publish_leases.expires_at < statement_timestamp()
    RETURNING 1
  )
  SELECT EXISTS (SELECT FROM lease);
$$;
REVOKE ALL ON FUNCTION public.acquire_site_publish(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.acquire_site_publish(uuid, uuid) TO service_role;
