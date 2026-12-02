ALTER TABLE public.sites ADD COLUMN updated_at timestamptz;

WITH activity AS (
  SELECT site, max(created_at) AS latest
  FROM (
    SELECT site, created_at FROM public.pages
    UNION ALL SELECT site, created_at FROM public.symbols
    UNION ALL
    SELECT pages.site, sections.created_at
    FROM public.sections JOIN public.pages ON pages.id = sections.page
  ) AS content
  GROUP BY site
)
UPDATE public.sites AS site
SET updated_at = coalesce(
  greatest(site.created_at, (SELECT latest FROM activity WHERE activity.site = site.id)),
  statement_timestamp()
);

ALTER TABLE public.sites
  ALTER COLUMN updated_at SET DEFAULT statement_timestamp(),
  ALTER COLUMN updated_at SET NOT NULL;

CREATE INDEX sites_activity_order ON public.sites (updated_at DESC, id);

CREATE FUNCTION public.touch_site_content()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF (NEW.name, NEW.url, NEW.code, NEW.fields, NEW.content)
      IS DISTINCT FROM (OLD.name, OLD.url, OLD.code, OLD.fields, OLD.content) THEN
    NEW.updated_at := greatest(OLD.updated_at, statement_timestamp());
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER sites_content_activity
BEFORE UPDATE OF name, url, code, fields, content ON public.sites
FOR EACH ROW EXECUTE FUNCTION public.touch_site_content();

CREATE FUNCTION public.touch_parent_site_content()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  previous_site uuid;
  current_site uuid;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'sections' THEN
    IF TG_OP <> 'INSERT' THEN
      SELECT site INTO previous_site FROM public.pages WHERE id = OLD.page;
    END IF;
    IF TG_OP <> 'DELETE' THEN
      SELECT site INTO current_site FROM public.pages WHERE id = NEW.page;
    END IF;
  ELSE
    IF TG_OP <> 'INSERT' THEN
      previous_site := OLD.site;
    END IF;
    IF TG_OP <> 'DELETE' THEN
      current_site := NEW.site;
    END IF;
  END IF;

  UPDATE public.sites
  SET updated_at = greatest(updated_at, statement_timestamp())
  WHERE id IN (previous_site, current_site);
  RETURN NULL;
END;
$$;

CREATE TRIGGER pages_content_activity
AFTER INSERT OR UPDATE OR DELETE ON public.pages
FOR EACH ROW EXECUTE FUNCTION public.touch_parent_site_content();

CREATE TRIGGER symbols_content_activity
AFTER INSERT OR UPDATE OR DELETE ON public.symbols
FOR EACH ROW EXECUTE FUNCTION public.touch_parent_site_content();

CREATE TRIGGER sections_content_activity
AFTER INSERT OR UPDATE OR DELETE ON public.sections
FOR EACH ROW EXECUTE FUNCTION public.touch_parent_site_content();
