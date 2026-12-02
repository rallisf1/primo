CREATE FUNCTION public.save_block(
  block_id uuid,
  expected_symbol_id uuid,
  expected_symbol jsonb,
  expected_section jsonb,
  updated_symbol jsonb,
  updated_section jsonb
)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  symbol_row public.symbols;
  section_row public.sections;
BEGIN
  SELECT * INTO STRICT symbol_row
  FROM public.symbols WHERE id = expected_symbol_id FOR UPDATE;

  SELECT * INTO STRICT section_row
  FROM public.sections WHERE id = block_id AND symbol = expected_symbol_id FOR UPDATE;

  IF EXISTS (
        SELECT FROM jsonb_each(expected_symbol) AS field
        WHERE to_jsonb(symbol_row) -> field.key IS DISTINCT FROM field.value
      )
      OR to_jsonb(section_row) -> 'content' IS DISTINCT FROM expected_section -> 'content' THEN
    RAISE EXCEPTION 'This block changed since you opened it. Reload the page and try again.'
      USING ERRCODE = '40001';
  END IF;

  IF updated_symbol IS DISTINCT FROM expected_symbol THEN
    UPDATE public.symbols
    SET content = nullif(updated_symbol -> 'content', 'null'::jsonb),
        code = coalesce(updated_symbol -> 'code', code),
        fields = coalesce(updated_symbol -> 'fields', fields)
    WHERE id = expected_symbol_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Could not save shared block fields'; END IF;
  END IF;

  IF updated_section IS DISTINCT FROM expected_section THEN
    UPDATE public.sections SET content = updated_section -> 'content' WHERE id = block_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Could not save block instance fields'; END IF;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.save_block(uuid, uuid, jsonb, jsonb, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_block(uuid, uuid, jsonb, jsonb, jsonb, jsonb) TO authenticated;
