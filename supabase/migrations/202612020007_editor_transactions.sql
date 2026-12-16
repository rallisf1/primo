-- Merge only the paths an editor changed. Arrays are edited as a unit.
CREATE FUNCTION public.merge_editor_draft(saved jsonb, original jsonb, draft jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  key text;
  value jsonb;
BEGIN
  IF original IS NOT DISTINCT FROM draft THEN
    RETURN saved;
  END IF;
  IF saved IS NOT DISTINCT FROM original THEN
    RETURN draft;
  END IF;
  IF jsonb_typeof(saved) = 'object' AND (original IS NULL OR jsonb_typeof(original) = 'object')
    AND jsonb_typeof(draft) = 'object' THEN
    FOR key IN SELECT jsonb_object_keys(coalesce(original, '{}'::jsonb) || draft) LOOP
      value := public.merge_editor_draft(saved -> key, original -> key, draft -> key);
      saved := CASE WHEN value IS NULL THEN saved - key ELSE jsonb_set(saved, ARRAY[key], value) END;
    END LOOP;
    RETURN saved;
  END IF;
  RAISE EXCEPTION 'This value was changed by another editor. Reload the latest data and reapply your edit.'
    USING ERRCODE = '40001';
END;
$$;

CREATE FUNCTION public.save_editor_record(target text, record_id uuid, original jsonb, draft jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  saved jsonb;
  updated jsonb;
  key text;
  allowed text[];
  assignments text[];
  locked_site uuid;
BEGIN
  allowed := CASE target
    WHEN 'sites' THEN ARRAY['content', 'fields', 'code']
    WHEN 'pages' THEN ARRAY['content', 'fields', 'code', 'name', 'url', 'parent']
    WHEN 'symbols' THEN ARRAY['content', 'fields', 'code', 'name']
  END;
  IF allowed IS NULL OR jsonb_typeof(original) IS DISTINCT FROM 'object'
    OR jsonb_typeof(draft) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid editor draft';
  END IF;
  -- Activity recording updates the parent site during every child mutation.
  -- Take that lock before touching any child row, consistently across editor RPCs.
  IF target <> 'sites' THEN
    EXECUTE format('SELECT site.id FROM public.sites AS site JOIN public.%I AS row
      ON row.site = site.id WHERE row.id = $1 FOR NO KEY UPDATE OF site', target)
      INTO locked_site USING record_id;
  END IF;
  EXECUTE format('SELECT to_jsonb(row) FROM public.%I AS row WHERE id = $1 FOR UPDATE', target)
    INTO saved USING record_id;
  IF saved IS NULL THEN RAISE EXCEPTION 'This record is no longer available'; END IF;
  updated := saved;
  FOR key IN SELECT jsonb_object_keys(draft) LOOP
    IF NOT (key = ANY(allowed)) OR NOT (original ? key) THEN
      RAISE EXCEPTION 'Invalid editor field';
    END IF;
    updated := jsonb_set(updated, ARRAY[key],
      public.merge_editor_draft(saved -> key, original -> key, draft -> key));
    IF updated -> key IS DISTINCT FROM saved -> key THEN
      assignments := array_append(assignments, format('%1$I = merged.%1$I', key));
    END IF;
  END LOOP;
  IF assignments IS NULL THEN RETURN saved; END IF;
  EXECUTE format(
    'UPDATE public.%1$I AS row SET %2$s FROM jsonb_populate_record(NULL::public.%1$I, $1) AS merged
     WHERE row.id = $2 RETURNING to_jsonb(row)', target, array_to_string(assignments, ', '))
    INTO saved USING updated, record_id;
  IF saved IS NULL THEN RAISE EXCEPTION 'This record is no longer available'; END IF;
  RETURN saved;
END;
$$;

-- Keep the existing RPC for compatibility with editors that use block saves.
DROP FUNCTION public.save_block(uuid, uuid, jsonb, jsonb, jsonb, jsonb);
CREATE FUNCTION public.save_block(
  block_id uuid, expected_symbol_id uuid, expected_symbol jsonb, expected_section jsonb,
  updated_symbol jsonb, updated_section jsonb
)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  section_row public.sections;
  symbol_row jsonb;
  merged_content jsonb;
BEGIN
  symbol_row := public.save_editor_record('symbols', expected_symbol_id, expected_symbol, updated_symbol);
  SELECT * INTO STRICT section_row FROM public.sections
    WHERE id = block_id AND symbol = expected_symbol_id FOR UPDATE;
  merged_content := public.merge_editor_draft(section_row.content, expected_section -> 'content', updated_section -> 'content');
  IF merged_content IS DISTINCT FROM section_row.content THEN
    UPDATE public.sections SET content = merged_content WHERE id = block_id RETURNING * INTO section_row;
    IF NOT FOUND THEN RAISE EXCEPTION 'Could not save block instance fields'; END IF;
  END IF;
  RETURN jsonb_build_object('symbol', symbol_row, 'section', to_jsonb(section_row));
END;
$$;
REVOKE ALL ON FUNCTION public.save_block(uuid, uuid, jsonb, jsonb, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_block(uuid, uuid, jsonb, jsonb, jsonb, jsonb) TO authenticated;

-- The caller supplies the order it saw. Existing section rows keep all their other columns.
CREATE FUNCTION public.edit_page_blocks(page_id uuid, expected_order uuid[], new_order uuid[],
  added jsonb DEFAULT NULL, removed jsonb DEFAULT NULL, imported_symbol jsonb DEFAULT NULL,
  remove_symbol uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  parent public.pages;
  current_order uuid[];
  result jsonb;
  removed_id uuid := (removed ->> 'id')::uuid;
  added_id uuid := (added ->> 'id')::uuid;
BEGIN
  PERFORM site.id FROM public.sites AS site JOIN public.pages AS page ON page.site = site.id
    WHERE page.id = page_id FOR NO KEY UPDATE OF site;
  SELECT * INTO STRICT parent FROM public.pages WHERE id = page_id FOR NO KEY UPDATE;
  SELECT coalesce(array_agg(id ORDER BY "index", id), ARRAY[]::uuid[]) INTO current_order
    FROM public.sections WHERE page = page_id;
  IF current_order IS DISTINCT FROM expected_order THEN
    RAISE EXCEPTION 'The block order changed. Try again with the latest page.' USING ERRCODE = '40001';
  END IF;
  IF EXISTS (
    SELECT FROM unnest(new_order) AS item GROUP BY item HAVING count(*) > 1 OR item IS NULL
  ) OR ARRAY(SELECT item FROM unnest(new_order) AS item ORDER BY item) IS DISTINCT FROM
    ARRAY(SELECT item FROM unnest(array_remove(current_order, removed_id) ||
      CASE WHEN added_id IS NULL THEN ARRAY[]::uuid[] ELSE ARRAY[added_id] END) AS item ORDER BY item) THEN
    RAISE EXCEPTION 'Invalid block order';
  END IF;
  IF imported_symbol IS NOT NULL THEN
    INSERT INTO public.symbols (id, site, name, "index", code, fields, content)
      SELECT r.id, parent.site, r.name,
        (SELECT coalesce(max("index"), -1) + 1 FROM public.symbols WHERE site = parent.site),
        r.code, r.fields, r.content
      FROM jsonb_populate_record(NULL::public.symbols, imported_symbol) r;
  END IF;
  IF removed_id IS NOT NULL THEN
    DELETE FROM public.sections AS row WHERE row.page = page_id AND row.id = removed_id
      AND row.content = removed -> 'content' AND row.symbol = (removed ->> 'symbol')::uuid;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'The block changed before it could be removed.' USING ERRCODE = '40001';
    END IF;
  END IF;
  IF added_id IS NOT NULL THEN
    INSERT INTO public.sections (id, page, symbol, content, created_at)
      SELECT r.id, page_id, r.symbol, r.content, coalesce(r.created_at, now())
      FROM jsonb_populate_record(NULL::public.sections, added) r;
  END IF;
  IF remove_symbol IS NOT NULL THEN
    DELETE FROM public.symbols WHERE id = remove_symbol AND site = parent.site;
  END IF;
  UPDATE public.sections AS row SET "index" = position - 1
    FROM unnest(new_order) WITH ORDINALITY AS layout(id, position)
    WHERE row.page = page_id AND row.id = layout.id AND row."index" <> position - 1;
  SELECT coalesce(jsonb_agg(to_jsonb(row) ORDER BY row."index", row.id), '[]'::jsonb) INTO result
    FROM public.sections AS row WHERE row.page = page_id;
  RETURN result;
END;
$$;

CREATE FUNCTION public.reorder_editor_symbols(site_id uuid, expected_order uuid[], new_order uuid[],
  added jsonb DEFAULT NULL, removed uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  current_order uuid[];
BEGIN
  PERFORM id FROM public.sites WHERE id = site_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'This site is no longer available'; END IF;
  SELECT coalesce(array_agg(id ORDER BY "index", id), ARRAY[]::uuid[]) INTO current_order
    FROM public.symbols WHERE site = site_id;
  IF current_order IS DISTINCT FROM expected_order OR
    ARRAY(SELECT item FROM unnest(array_remove(expected_order, removed) ||
      CASE WHEN added IS NULL THEN ARRAY[]::uuid[] ELSE ARRAY[(added ->> 'id')::uuid] END) AS item ORDER BY item) IS DISTINCT FROM
    ARRAY(SELECT item FROM unnest(new_order) AS item ORDER BY item) THEN
    RAISE EXCEPTION 'The symbol order changed. Try again with the latest symbols.' USING ERRCODE = '40001';
  END IF;
  IF added IS NOT NULL THEN
    INSERT INTO public.symbols (id, site, name, "index", code, fields, content)
      SELECT r.id, site_id, r.name, r."index", r.code, r.fields, r.content
      FROM jsonb_populate_record(NULL::public.symbols, added) r;
  END IF;
  IF removed IS NOT NULL THEN DELETE FROM public.symbols WHERE id = removed AND site = site_id; END IF;
  UPDATE public.symbols AS row SET "index" = position - 1
    FROM unnest(new_order) WITH ORDINALITY AS layout(id, position)
    WHERE row.site = site_id AND row.id = layout.id AND row."index" <> position - 1;
  RETURN (
    SELECT coalesce(jsonb_agg(to_jsonb(row) ORDER BY row."index", row.id), '[]'::jsonb)
    FROM public.symbols AS row WHERE row.site = site_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.save_editor_record(text, uuid, jsonb, jsonb),
  public.edit_page_blocks(uuid, uuid[], uuid[], jsonb, jsonb, jsonb, uuid),
  public.reorder_editor_symbols(uuid, uuid[], uuid[], jsonb, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_editor_record(text, uuid, jsonb, jsonb),
  public.edit_page_blocks(uuid, uuid[], uuid[], jsonb, jsonb, jsonb, uuid),
  public.reorder_editor_symbols(uuid, uuid[], uuid[], jsonb, uuid) TO authenticated;

CREATE FUNCTION public.change_site_language(site_id uuid, language text, operation text,
  expected jsonb DEFAULT NULL, replacement jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  target text;
  predicate text;
  row_data record;
  saved jsonb;
  translated jsonb;
  next_value jsonb;
  before_values jsonb := '{}'::jsonb;
  after_values jsonb := '{}'::jsonb;
  rows jsonb;
  result jsonb := '{}'::jsonb;
BEGIN
  IF language IS NULL OR language = 'en' OR language !~ '^[A-Za-z0-9_-]{1,35}$'
    OR operation IS NULL OR operation NOT IN ('add', 'remove', 'restore') THEN
    RAISE EXCEPTION 'Invalid language change';
  END IF;
  SELECT content INTO saved FROM public.sites WHERE id = site_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'This site is no longer available'; END IF;
  IF (operation = 'add' AND saved ? language) OR (operation = 'remove' AND NOT saved ? language) THEN
    RAISE EXCEPTION 'The site languages changed. Reload the latest data and try again.' USING ERRCODE = '40001';
  END IF;

  FOREACH target IN ARRAY ARRAY['sites', 'pages', 'symbols', 'sections'] LOOP
    predicate := CASE target
      WHEN 'sites' THEN 'row.id = $1'
      WHEN 'sections' THEN 'row.page IN (SELECT id FROM public.pages WHERE site = $1)'
      ELSE 'row.site = $1'
    END;
    rows := '{}'::jsonb;
    FOR row_data IN EXECUTE format('SELECT row.id, row.content FROM public.%I AS row
      WHERE %s ORDER BY row.id FOR UPDATE', target, predicate) USING site_id LOOP
      rows := rows || jsonb_build_object(row_data.id, CASE WHEN row_data.content ? language
        THEN jsonb_build_object('value', row_data.content -> language) ELSE '{}'::jsonb END);
    END LOOP;
    before_values := before_values || jsonb_build_object(target, rows);
  END LOOP;
  IF operation = 'restore' AND before_values IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'The language data changed. Reload the latest data and try again.' USING ERRCODE = '40001';
  END IF;

  FOREACH target IN ARRAY ARRAY['sites', 'pages', 'symbols', 'sections'] LOOP
    rows := '{}'::jsonb;
    FOR row_data IN SELECT key AS id, value FROM jsonb_each(before_values -> target) LOOP
      EXECUTE format('SELECT content FROM public.%I WHERE id = $1', target)
        INTO saved USING row_data.id::uuid;
      next_value := CASE operation
        WHEN 'add' THEN coalesce(row_data.value -> 'value', saved -> 'en', '{}'::jsonb)
        WHEN 'restore' THEN replacement -> target -> row_data.id -> 'value'
      END;
      translated := CASE WHEN next_value IS NULL THEN saved - language
        ELSE jsonb_set(saved, ARRAY[language], next_value) END;
      IF translated IS DISTINCT FROM saved THEN
        EXECUTE format('UPDATE public.%I SET content = $1 WHERE id = $2', target)
          USING translated, row_data.id::uuid;
      END IF;
      rows := rows || jsonb_build_object(row_data.id, CASE WHEN next_value IS NULL THEN '{}'::jsonb
        ELSE jsonb_build_object('value', next_value) END);
    END LOOP;
    after_values := after_values || jsonb_build_object(target, rows);
  END LOOP;
  RETURN jsonb_build_object('before', before_values, 'after', after_values,
    'data', public.site_build_snapshot(site_id));
END;
$$;

REVOKE ALL ON FUNCTION public.change_site_language(uuid, text, text, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.change_site_language(uuid, text, text, jsonb, jsonb) TO authenticated;

-- Preserve existing pages and keep the oldest owner of each sibling URL.
DO $$
DECLARE
  duplicate record;
  new_url text;
BEGIN
  FOR duplicate IN
    SELECT id, site, parent, url FROM (
      SELECT *, row_number() OVER (PARTITION BY site, parent, url ORDER BY created_at NULLS LAST, id) AS position
      FROM public.pages WHERE url IS NOT NULL
    ) AS ranked WHERE position > 1
  LOOP
    new_url := duplicate.url || '-' || duplicate.id;
    WHILE EXISTS (SELECT FROM public.pages WHERE site = duplicate.site
      AND parent IS NOT DISTINCT FROM duplicate.parent AND url = new_url) LOOP
      new_url := new_url || '-page';
    END LOOP;
    UPDATE public.pages SET url = new_url WHERE id = duplicate.id;
  END LOOP;
END;
$$;
CREATE UNIQUE INDEX pages_unique_root_url ON public.pages (site, url) WHERE parent IS NULL;
CREATE UNIQUE INDEX pages_unique_child_url ON public.pages (site, parent, url) WHERE parent IS NOT NULL;

DELETE FROM public.server_members WHERE id IN (
  SELECT id FROM (SELECT id, row_number() OVER (
    PARTITION BY "user" ORDER BY admin DESC NULLS LAST, (role = 'DEV') DESC NULLS LAST, id
  ) AS position FROM public.server_members WHERE "user" IS NOT NULL) AS ranked WHERE position > 1
);
DELETE FROM public.collaborators WHERE id IN (
  SELECT id FROM (SELECT id, row_number() OVER (
    PARTITION BY site, "user" ORDER BY (role = 'DEV') DESC NULLS LAST, id
  ) AS position FROM public.collaborators) AS ranked WHERE position > 1
);
ALTER TABLE public.server_members ADD CONSTRAINT server_members_one_grant UNIQUE ("user");
ALTER TABLE public.collaborators ADD CONSTRAINT collaborators_one_grant UNIQUE (site, "user");

DO $$
DECLARE
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY['sites', 'pages', 'symbols', 'sections'] LOOP
    IF NOT EXISTS (SELECT FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = target) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', target);
    END IF;
  END LOOP;
END;
$$;

CREATE FUNCTION public.can_author_block_code(site_id uuid DEFAULT NULL)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT FROM public.server_members WHERE "user" = auth.uid() AND (admin OR role = 'DEV'))
    OR EXISTS (SELECT FROM public.collaborators WHERE "user" = auth.uid() AND site = site_id AND role = 'DEV');
$$;

CREATE FUNCTION public.check_editor_code()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  target_site uuid;
BEGIN
  IF current_user <> 'authenticated' OR (TG_OP = 'UPDATE' AND NEW.code IS NOT DISTINCT FROM OLD.code) THEN
    RETURN NEW;
  END IF;
  target_site := CASE WHEN TG_TABLE_NAME = 'sites' THEN NEW.id ELSE (to_jsonb(NEW) ->> 'site')::uuid END;
  IF public.can_author_block_code(target_site) THEN RETURN NEW; END IF;
  -- Editors can create an empty page. Authoring or duplicating executable source requires a maintainer.
  IF TG_OP = 'INSERT' AND TG_TABLE_NAME = 'pages' AND (NEW.code IS NULL OR
    NEW.code = '{"js":"","css":"","html":{"head":"","below":""}}'::jsonb) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Only maintainers can author site code' USING ERRCODE = '42501';
END;
$$;
CREATE TRIGGER editor_site_code BEFORE INSERT OR UPDATE OF code ON public.sites
  FOR EACH ROW EXECUTE FUNCTION public.check_editor_code();
CREATE TRIGGER editor_page_code BEFORE INSERT OR UPDATE OF code ON public.pages
  FOR EACH ROW EXECUTE FUNCTION public.check_editor_code();
CREATE TRIGGER editor_symbol_code BEFORE INSERT OR UPDATE OF code ON public.symbols
  FOR EACH ROW EXECUTE FUNCTION public.check_editor_code();

CREATE FUNCTION public.find_primo_invitee(email_address text)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT id FROM auth.users WHERE lower(email) = email_address LIMIT 1;
$$;
REVOKE ALL ON FUNCTION public.find_primo_invitee(text), public.can_author_block_code(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.find_primo_invitee(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.can_author_block_code(uuid) TO authenticated;

CREATE FUNCTION public.restore_editor_pages(page_rows jsonb, section_rows jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  PERFORM site.id FROM public.sites AS site
    WHERE site.id IN (SELECT row.site FROM jsonb_populate_recordset(NULL::public.pages, page_rows) AS row
      UNION SELECT page.site FROM jsonb_populate_recordset(NULL::public.sections, section_rows) AS row
        JOIN public.pages AS page ON row.page = page.id)
    ORDER BY site.id FOR NO KEY UPDATE;
  INSERT INTO public.pages (id, site, parent, url, name, created_at, code, fields, content)
    SELECT id, site, parent, url, name, coalesce(created_at, now()),
      coalesce(code, '{"js":"","css":"","html":{"head":"","below":""}}'),
      coalesce(fields, '[]'), coalesce(content, '{}')
    FROM jsonb_populate_recordset(NULL::public.pages, page_rows);
  INSERT INTO public.sections (id, page, symbol, "index", created_at, content)
    SELECT id, page, symbol, coalesce("index", 1), coalesce(created_at, now()), coalesce(content, '{"en":{}}')
    FROM jsonb_populate_recordset(NULL::public.sections, section_rows);
END;
$$;

CREATE FUNCTION public.remove_editor_pages(page_id uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  target_pages uuid[];
  deleted_pages jsonb;
  deleted_sections jsonb;
BEGIN
  PERFORM site.id FROM public.sites AS site JOIN public.pages AS page ON page.site = site.id
    WHERE page.id = page_id FOR NO KEY UPDATE OF site;
  WITH RECURSIVE tree(id) AS (
    SELECT id FROM public.pages WHERE id = page_id
    UNION
    SELECT page.id FROM public.pages AS page JOIN tree ON page.parent = tree.id
  )
  SELECT array_agg(id) INTO target_pages FROM tree;
  IF target_pages IS NULL THEN RAISE EXCEPTION 'This page is no longer available'; END IF;
  PERFORM id FROM public.pages WHERE id = ANY(target_pages) ORDER BY id FOR UPDATE;
  WITH removed AS (DELETE FROM public.sections WHERE page = ANY(target_pages) RETURNING *)
  SELECT coalesce(jsonb_agg(to_jsonb(removed)), '[]') INTO deleted_sections FROM removed;
  WITH removed AS (DELETE FROM public.pages WHERE id = ANY(target_pages) RETURNING *)
  SELECT coalesce(jsonb_agg(to_jsonb(removed)), '[]') INTO deleted_pages FROM removed;
  RETURN jsonb_build_object('pages', deleted_pages, 'sections', deleted_sections);
END;
$$;

CREATE FUNCTION public.remove_editor_symbol(symbol_id uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  current_symbol public.symbols;
  deleted_sections jsonb;
BEGIN
  PERFORM site.id FROM public.sites AS site JOIN public.symbols AS symbol ON symbol.site = site.id
    WHERE symbol.id = symbol_id FOR NO KEY UPDATE OF site;
  SELECT * INTO STRICT current_symbol FROM public.symbols WHERE id = symbol_id FOR UPDATE;
  WITH removed AS (DELETE FROM public.sections WHERE symbol = symbol_id RETURNING *)
  SELECT coalesce(jsonb_agg(to_jsonb(removed)), '[]') INTO deleted_sections FROM removed;
  DELETE FROM public.symbols WHERE id = symbol_id;
  RETURN jsonb_build_object('symbol', to_jsonb(current_symbol), 'sections', deleted_sections);
END;
$$;

CREATE FUNCTION public.restore_editor_symbol(symbol_row jsonb, section_rows jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  PERFORM id FROM public.sites WHERE id = (symbol_row ->> 'site')::uuid FOR NO KEY UPDATE;
  INSERT INTO public.symbols SELECT * FROM jsonb_populate_record(NULL::public.symbols, symbol_row);
  PERFORM public.restore_editor_pages('[]', section_rows);
  WITH restored AS (
    SELECT id, page FROM jsonb_populate_recordset(NULL::public.sections, section_rows)
  ), layout AS (
    SELECT row.id, row_number() OVER (
      PARTITION BY row.page ORDER BY row."index", (restored.id IS NULL), row.id
    ) - 1 AS position
    FROM public.sections AS row LEFT JOIN restored ON restored.id = row.id
    WHERE row.page IN (SELECT page FROM restored)
  )
  UPDATE public.sections AS row SET "index" = layout.position
  FROM layout WHERE row.id = layout.id AND row."index" <> layout.position;
END;
$$;

CREATE FUNCTION public.import_editor_site(site_data jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  site_row public.sites := jsonb_populate_record(NULL::public.sites, site_data -> 'site');
  pages jsonb;
  sections jsonb := coalesce(site_data -> 'sections', '[]');
BEGIN
  IF NOT public.can_author_block_code(NULL) THEN
    RAISE EXCEPTION 'Only maintainers can import sites' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT FROM jsonb_array_elements(site_data -> 'pages') AS row
    WHERE row ->> 'url' = 'index' AND row ->> 'parent' IS NULL) THEN
    RAISE EXCEPTION 'The imported site must have a home page';
  END IF;
  INSERT INTO public.sites (id, name, url, code, fields, content)
    VALUES (site_row.id, site_row.name, site_row.url,
      coalesce(site_row.code, '{"js":"","css":"","html":{"head":"","below":""}}'),
      coalesce(site_row.fields, '[]'), coalesce(site_row.content, '{}'));
  INSERT INTO public.symbols (id, site, name, "index", created_at, code, fields, content)
    SELECT id, site_row.id, name, coalesce("index", 1), coalesce(created_at, now()),
      coalesce(code, '{"js":"","css":"","html":""}'), coalesce(fields, '[]'), coalesce(content, '{}')
    FROM jsonb_populate_recordset(NULL::public.symbols, coalesce(site_data -> 'symbols', '[]'));
  SELECT jsonb_agg(row || jsonb_build_object('site', site_row.id)
    || CASE WHEN row ->> 'url' = 'index' AND row ->> 'parent' IS NULL
      THEN jsonb_build_object('created_at', now() - interval '1 millisecond') ELSE '{}' END)
    INTO pages FROM jsonb_array_elements(site_data -> 'pages') AS row;
  IF EXISTS (SELECT FROM jsonb_populate_recordset(NULL::public.pages, pages) AS child
    WHERE child.parent IS NOT NULL AND NOT EXISTS (
      SELECT FROM jsonb_populate_recordset(NULL::public.pages, pages) AS parent WHERE parent.id = child.parent
    )) THEN
    RAISE EXCEPTION 'An imported page refers to a parent outside the import';
  END IF;
  IF EXISTS (SELECT FROM jsonb_populate_recordset(NULL::public.sections, sections) AS section
    WHERE NOT EXISTS (SELECT FROM jsonb_populate_recordset(NULL::public.pages, pages) AS page
      WHERE page.id = section.page)) THEN
    RAISE EXCEPTION 'An imported section refers to a page outside the import';
  END IF;
  PERFORM public.restore_editor_pages(pages, sections);
END;
$$;

REVOKE ALL ON FUNCTION public.restore_editor_pages(jsonb, jsonb), public.remove_editor_pages(uuid),
  public.remove_editor_symbol(uuid), public.restore_editor_symbol(jsonb, jsonb),
  public.import_editor_site(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.restore_editor_pages(jsonb, jsonb), public.remove_editor_pages(uuid),
  public.remove_editor_symbol(uuid), public.restore_editor_symbol(jsonb, jsonb),
  public.import_editor_site(jsonb) TO authenticated;
