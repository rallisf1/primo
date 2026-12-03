CREATE FUNCTION public.site_build_snapshot(site_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'site', to_jsonb(site) - ARRAY['active_deployment', 'created_at', 'updated_at'],
    'pages', coalesce((
      SELECT jsonb_agg(to_jsonb(page) - 'created_at' ORDER BY page.created_at, page.id)
      FROM public.pages AS page WHERE page.site = site.id
    ), '[]'::jsonb),
    'sections', coalesce((
      SELECT jsonb_agg(to_jsonb(section) - 'created_at' ORDER BY section.page, section.index, section.id)
      FROM public.sections AS section JOIN public.pages AS page ON page.id = section.page
      WHERE page.site = site.id
    ), '[]'::jsonb),
    'symbols', coalesce((
      SELECT jsonb_agg(to_jsonb(symbol) - 'created_at' ORDER BY symbol.index, symbol.id)
      FROM public.symbols AS symbol WHERE symbol.site = site.id
    ), '[]'::jsonb)
  )
  FROM public.sites AS site WHERE site.id = site_id;
$$;

REVOKE ALL ON FUNCTION public.site_build_snapshot(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.site_build_snapshot(uuid) TO authenticated, service_role;
