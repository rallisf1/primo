CREATE TABLE public.bases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site uuid NOT NULL REFERENCES public.sites(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  fields jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(fields) = 'array'),
  parent_base uuid,
  revision integer NOT NULL DEFAULT 1,
  UNIQUE (site, id),
  FOREIGN KEY (site, parent_base) REFERENCES public.bases(site, id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE public.base_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site uuid NOT NULL REFERENCES public.sites(id) ON DELETE CASCADE,
  base uuid NOT NULL,
  parent uuid,
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 200),
  content jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(content) = 'object'),
  published boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (site, id),
  FOREIGN KEY (site, base) REFERENCES public.bases(site, id) ON DELETE CASCADE,
  FOREIGN KEY (site, parent) REFERENCES public.base_records(site, id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE public.base_pages (
  page uuid PRIMARY KEY REFERENCES public.pages(id) ON DELETE CASCADE,
  site uuid NOT NULL REFERENCES public.sites(id) ON DELETE CASCADE,
  base uuid NOT NULL UNIQUE,
  prefix text NOT NULL CHECK (prefix ~ '^[a-z0-9]+(-[a-z0-9]+)*(/[a-z0-9]+(-[a-z0-9]+)*)*$'),
  slug_field text NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  UNIQUE (site, prefix),
  FOREIGN KEY (site, base) REFERENCES public.bases(site,id) ON DELETE CASCADE
);

CREATE INDEX base_records_list ON public.base_records (site, base, name, id);
CREATE INDEX base_records_parent ON public.base_records (site, parent, name, id);
CREATE INDEX base_records_published ON public.base_records (site, base) WHERE published;
CREATE INDEX base_pages_site ON public.base_pages (site);

DO $$
DECLARE target text;
BEGIN
  FOREACH target IN ARRAY ARRAY['bases','base_records','base_pages'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', target);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO authenticated, service_role',target);
    EXECUTE format('CREATE POLICY read_collection ON public.%I FOR SELECT TO authenticated USING (public.can_access_site(site))',target);
    EXECUTE format('CREATE POLICY write_collection ON public.%I FOR ALL TO authenticated USING (%s) WITH CHECK (%s)',
      target,
      CASE WHEN target = 'base_records' THEN 'public.can_access_site(site)' ELSE 'public.can_author_block_code(site)' END,
      CASE WHEN target = 'base_records' THEN 'public.can_access_site(site)' ELSE 'public.can_author_block_code(site)' END);
  END LOOP;
END $$;

CREATE FUNCTION public.guard_base_change()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  target uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.site ELSE NEW.site END;
  parent_base_id uuid;
  field jsonb;
BEGIN
  -- A transaction-level site lock serializes changes to the complete parent graph.
  PERFORM pg_advisory_xact_lock(hashtextextended(target::text, 91573));
  IF current_user = 'authenticated' AND public.editor_site_is_deleting(target) THEN
    RAISE EXCEPTION 'This site is being deleted.' USING ERRCODE = '55006';
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF TG_TABLE_NAME = 'base_records' AND current_user = 'authenticated' THEN
      IF EXISTS (SELECT FROM public.base_records WHERE site = target AND parent = OLD.id) THEN
        RAISE EXCEPTION 'Move or detach child records before deleting this record.' USING ERRCODE = '23503';
      END IF;
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.site <> OLD.site THEN RAISE EXCEPTION 'Cannot change the site of a base item'; END IF;
    NEW.revision := OLD.revision + 1;
  ELSE
    NEW.revision := 1;
  END IF;

  IF TG_TABLE_NAME = 'bases' THEN
    IF EXISTS (SELECT FROM jsonb_array_elements(NEW.fields) f
      WHERE f ->> 'key' IS NULL OR (f ->> 'key') !~ '^[A-Za-z_][A-Za-z_0-9]*$'
        OR f ->> 'key' IN ('id','name','url','parent','ancestors','created_at','__proto__','constructor','prototype')
        OR f ->> 'type' IS NULL OR f ->> 'type' NOT IN
          ('text','markdown','image','number','switch','url','link','select','icon','group','repeater')) OR
      EXISTS (SELECT FROM jsonb_array_elements(NEW.fields) f GROUP BY f ->> 'key' HAVING count(*) > 1) THEN
      RAISE EXCEPTION 'Base fields need unique keys and supported field types.';
    END IF;
    IF EXISTS (SELECT FROM public.base_pages p WHERE p.base = NEW.id AND NOT EXISTS (
      SELECT FROM jsonb_array_elements(NEW.fields) f WHERE f ->> 'key' = p.slug_field AND f ->> 'type' = 'text'
    )) THEN RAISE EXCEPTION 'Keep the Text field used by the Base Page slug.'; END IF;
    IF TG_OP = 'UPDATE' AND NEW.parent_base IS DISTINCT FROM OLD.parent_base AND
      EXISTS (SELECT FROM public.base_records WHERE base = NEW.id AND parent IS NOT NULL) THEN
      RAISE EXCEPTION 'Detach existing parents before changing the parent base.';
    END IF;
  ELSIF TG_TABLE_NAME = 'base_records' THEN
    IF TG_OP = 'UPDATE' AND NEW.base <> OLD.base THEN RAISE EXCEPTION 'Cannot change a record base'; END IF;
    IF NEW.parent IS NOT NULL THEN
      SELECT parent_base INTO parent_base_id FROM public.bases WHERE id = NEW.base AND site = target;
      IF parent_base_id IS NULL OR NOT EXISTS (
        SELECT FROM public.base_records WHERE id = NEW.parent AND site = target AND base = parent_base_id
      ) THEN RAISE EXCEPTION 'Select a parent in the configured base.'; END IF;
      IF EXISTS (
        WITH RECURSIVE ancestors(id, parent) AS (
          SELECT id, parent FROM public.base_records WHERE id = NEW.parent AND site = target
          UNION
          SELECT r.id, r.parent FROM public.base_records r JOIN ancestors a ON r.id = a.parent WHERE r.site = target
        )
        SELECT FROM ancestors WHERE id = NEW.id
      ) THEN RAISE EXCEPTION 'A record cannot be its own ancestor.'; END IF;
    END IF;
  ELSE
    SELECT f INTO field FROM public.bases b, jsonb_array_elements(b.fields) f
      WHERE b.id = NEW.base AND b.site = target AND f ->> 'key' = NEW.slug_field AND f ->> 'type' = 'text';
    IF field IS NULL THEN RAISE EXCEPTION 'Choose a Text field from this base for the slug.'; END IF;
    IF NOT EXISTS (SELECT FROM public.pages WHERE id = NEW.page AND site = target AND url NOT IN ('index','404'))
      THEN RAISE EXCEPTION 'Choose a page from this site other than Home or 404.'; END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER bases_guard BEFORE INSERT OR UPDATE OR DELETE ON public.bases
  FOR EACH ROW EXECUTE FUNCTION public.guard_base_change();
CREATE TRIGGER base_records_guard BEFORE INSERT OR UPDATE OR DELETE ON public.base_records
  FOR EACH ROW EXECUTE FUNCTION public.guard_base_change();
CREATE TRIGGER base_pages_guard BEFORE INSERT OR UPDATE OR DELETE ON public.base_pages
  FOR EACH ROW EXECUTE FUNCTION public.guard_base_change();

CREATE FUNCTION public.site_collection_snapshot(site_id uuid, include_drafts boolean DEFAULT false)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT public.site_build_snapshot(site_id) || jsonb_build_object(
    'bases', coalesce((SELECT jsonb_agg(to_jsonb(b) - 'revision' ORDER BY b.id) FROM public.bases b WHERE b.site = site_id), '[]'::jsonb),
    'base_pages', coalesce((SELECT jsonb_agg(to_jsonb(p) - 'revision' ORDER BY p.page) FROM public.base_pages p WHERE p.site = site_id), '[]'::jsonb),
    'base_records', coalesce((SELECT jsonb_agg(
      to_jsonb(r) - 'revision' ORDER BY r.id)
      FROM public.base_records r WHERE r.site = site_id AND (include_drafts OR r.published)), '[]'::jsonb)
  );
$$;

CREATE FUNCTION public.import_collection_site(site_data jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE target uuid := (site_data -> 'site' ->> 'id')::uuid;
BEGIN
  PERFORM public.import_editor_site(site_data);
  INSERT INTO public.bases (id, site, name, fields, parent_base)
    SELECT id, target, name, fields, parent_base
    FROM jsonb_populate_recordset(NULL::public.bases, coalesce(site_data -> 'bases', '[]'));
  INSERT INTO public.base_records (id, site, base, name, content, published, created_at)
    SELECT id, target, base, name, content, published, coalesce(created_at, now())
    FROM jsonb_populate_recordset(NULL::public.base_records, coalesce(site_data -> 'base_records', '[]'));
  UPDATE public.base_records r SET parent = item.parent
    FROM jsonb_populate_recordset(NULL::public.base_records, coalesce(site_data -> 'base_records', '[]')) item
    WHERE r.site = target AND r.id = item.id AND item.parent IS NOT NULL;
  -- Validate the final graph as well as each row, since import sets several edges together.
  IF EXISTS (
    WITH RECURSIVE tree(id, path, cycle) AS (
      SELECT r.id, ARRAY[r.id], false FROM public.base_records r WHERE r.site = target AND r.parent IS NOT NULL
      UNION ALL
      SELECT r.parent, t.path || r.parent, r.parent = ANY(t.path)
        FROM tree t JOIN public.base_records r ON r.id = t.id
        WHERE NOT t.cycle AND r.parent IS NOT NULL
    )
    SELECT FROM tree WHERE cycle
  ) THEN RAISE EXCEPTION 'The imported parent graph contains a cycle'; END IF;
  INSERT INTO public.base_pages (page, site, base, prefix, slug_field)
    SELECT page, target, base, prefix, slug_field
    FROM jsonb_populate_recordset(NULL::public.base_pages, coalesce(site_data -> 'base_pages', '[]'));
END $$;

REVOKE ALL ON FUNCTION public.site_collection_snapshot(uuid, boolean), public.import_collection_site(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.site_collection_snapshot(uuid, boolean) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.import_collection_site(jsonb) TO authenticated;

-- Site deletion already freezes edits and backs up the same transactional snapshot.
DO $$
BEGIN
  EXECUTE replace(pg_get_functiondef('public.prepare_site_deletion(uuid,uuid,boolean)'::regprocedure),
    'public.site_build_snapshot(site)', 'public.site_collection_snapshot(site, true)');
END $$;

CREATE FUNCTION public.base_scalar_value(content jsonb, fields jsonb, lang text, meta_name text, created_at timestamptz, field_key text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE field_key WHEN 'name' THEN to_jsonb(meta_name)
    WHEN 'created_at' THEN to_jsonb(created_at)
    ELSE (
      SELECT CASE WHEN jsonb_typeof(v.value) = CASE f ->> 'type'
        WHEN 'number' THEN 'number' WHEN 'switch' THEN 'boolean' ELSE 'string' END THEN v.value END
      FROM jsonb_array_elements(fields) f
      CROSS JOIN LATERAL (VALUES (coalesce(nullif(content -> lang -> field_key, 'null'),
        nullif(f -> 'default', 'null'), CASE f ->> 'type'
          WHEN 'switch' THEN 'true'::jsonb WHEN 'number' THEN NULL ELSE '""'::jsonb END))) v(value)
      WHERE f ->> 'key' = field_key LIMIT 1
    ) END;
$$;

CREATE FUNCTION public.preview_base_query(site_id uuid, base_id uuid, lang text, scope text, parent_id uuid,
  sort_key text, ascend boolean, row_limit integer, filter_key text, filter_op text, filter_value jsonb)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT coalesce(jsonb_agg(to_jsonb(matches) - 'sort_value' - 'revision'), '[]'::jsonb)
  FROM (
    SELECT r.*, public.base_scalar_value(r.content, b.fields, lang, r.name, r.created_at, sort_key) AS sort_value
    FROM public.base_records r JOIN public.bases b ON b.id = r.base
    CROSS JOIN LATERAL (VALUES (public.base_scalar_value(r.content, b.fields, lang, r.name, r.created_at, filter_key))) v(value)
    WHERE r.site = site_id AND r.base = base_id AND r.published
      AND (lang = 'en' OR r.content ? lang)
      AND CASE scope WHEN 'roots' THEN r.parent IS NULL WHEN 'children' THEN r.parent = parent_id ELSE true END
      AND (filter_key IS NULL OR (jsonb_typeof(v.value) = jsonb_typeof(filter_value)
        AND jsonb_typeof(v.value) IN ('string', 'number', 'boolean')
        AND CASE filter_op
          WHEN 'ne' THEN v.value <> filter_value
          WHEN 'gt' THEN v.value > filter_value
          WHEN 'lt' THEN v.value < filter_value
          WHEN 'contains' THEN jsonb_typeof(v.value) = 'string'
            AND strpos(lower(v.value #>> '{}'), lower(filter_value #>> '{}')) > 0
          ELSE v.value = filter_value
        END))
    ORDER BY
      CASE WHEN ascend THEN public.base_scalar_value(r.content, b.fields, lang, r.name, r.created_at, sort_key) END ASC NULLS LAST,
      CASE WHEN NOT ascend THEN public.base_scalar_value(r.content, b.fields, lang, r.name, r.created_at, sort_key) END DESC NULLS LAST,
      r.id
    LIMIT greatest(1, least(100, row_limit))
  ) matches;
$$;

CREATE FUNCTION public.preview_base_ancestors(site_id uuid, roots uuid[])
RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH RECURSIVE tree AS (
    SELECT r.* FROM public.base_records r WHERE r.site = site_id AND r.published AND r.id = ANY(roots)
    UNION
    SELECT r.* FROM public.base_records r JOIN tree t ON t.parent = r.id WHERE r.site = site_id AND r.published
  )
  SELECT coalesce(jsonb_agg(to_jsonb(tree) - 'revision'), '[]'::jsonb) FROM tree;
$$;
REVOKE ALL ON FUNCTION public.preview_base_query(uuid,uuid,text,text,uuid,text,boolean,integer,text,text,jsonb),
  public.preview_base_ancestors(uuid,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.preview_base_query(uuid,uuid,text,text,uuid,text,boolean,integer,text,text,jsonb),
  public.preview_base_ancestors(uuid,uuid[]) TO authenticated, service_role;
