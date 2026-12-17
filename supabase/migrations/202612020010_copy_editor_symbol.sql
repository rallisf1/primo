CREATE FUNCTION public.copy_editor_symbol(source_id uuid, target_site uuid, new_id uuid, expected jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  source public.symbols;
  destination public.sites;
  copied public.symbols;
  translations jsonb;
  language text;
BEGIN
  SELECT * INTO source FROM public.symbols WHERE id = source_id AND public.can_access_site(site);
  IF NOT FOUND OR source.site = target_site OR NOT public.can_access_site(target_site) THEN
    RAISE EXCEPTION 'This block is no longer available to copy' USING ERRCODE = '42501';
  END IF;
  IF jsonb_build_object('name', source.name, 'code', source.code, 'fields', source.fields, 'content', source.content)
    IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'The source block changed. Reopen it before copying.' USING ERRCODE = '40001';
  END IF;

  -- Only stored code is copied. The client cannot submit executable source through this function.
  LOCK TABLE public.sites IN ROW EXCLUSIVE MODE;
  SELECT * INTO destination FROM public.sites WHERE id = target_site FOR NO KEY UPDATE;
  IF NOT FOUND OR public.editor_site_is_deleting(target_site) THEN
    RAISE EXCEPTION 'The destination site is no longer available' USING ERRCODE = '55006';
  END IF;
  translations := coalesce(nullif(source.content, 'null'::jsonb), '{}'::jsonb);
  FOR language IN SELECT jsonb_object_keys(nullif(destination.content, 'null'::jsonb)) LOOP
    IF NOT translations ? language THEN
      translations := jsonb_set(translations, ARRAY[language], coalesce(source.content -> 'en', '{}'::jsonb));
    END IF;
  END LOOP;
  INSERT INTO public.symbols (id, site, name, code, fields, content, "index")
    SELECT new_id, target_site, source.name, source.code, source.fields, translations, coalesce(max("index"), -1) + 1
    FROM public.symbols WHERE site = target_site
    RETURNING * INTO copied;
  RETURN to_jsonb(copied);
END;
$$;

CREATE FUNCTION public.undo_editor_symbol_copy(target_site uuid, copied_id uuid, expected jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  PERFORM id FROM public.sites WHERE id = target_site FOR NO KEY UPDATE;
  DELETE FROM public.symbols AS symbol WHERE symbol.id = copied_id AND symbol.site = target_site
    AND jsonb_build_object('name', symbol.name, 'code', symbol.code, 'fields', symbol.fields, 'content', symbol.content)
      = expected;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The copied block changed and could not be removed.' USING ERRCODE = '40001';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.copy_editor_symbol(uuid, uuid, uuid, jsonb),
  public.undo_editor_symbol_copy(uuid, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.copy_editor_symbol(uuid, uuid, uuid, jsonb),
  public.undo_editor_symbol_copy(uuid, uuid, jsonb) TO authenticated;
