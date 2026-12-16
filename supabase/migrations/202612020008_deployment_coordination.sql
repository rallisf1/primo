SELECT pgmq.create('primo_preview');
-- Existing preview jobs stay on the original queue until they finish.
CREATE UNIQUE INDEX primo_one_queued_preview_per_user ON public.primo_render_jobs (requester_id)
  WHERE kind IN ('page', 'block') AND state IN ('queued', 'rendering') AND options ->> 'queue' = 'primo_preview';


CREATE OR REPLACE FUNCTION public.primo_enqueue_render(job_id uuid, site uuid, requester uuid, job_kind text, job_options jsonb, timeout_ms integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  queue text := CASE WHEN job_kind IN ('page', 'block') THEN 'primo_preview' ELSE 'primo_render' END;
BEGIN
  IF queue = 'primo_preview' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(requester::text, 23857));
    UPDATE public.primo_render_jobs SET state = 'failed', finished_at = now(), code = 'PREVIEW_EXPIRED',
      message = 'The preview request timed out'
    WHERE requester_id = requester AND kind IN ('block', 'page') AND state IN ('queued', 'rendering')
      AND deadline <= now();
  END IF;
  INSERT INTO public.primo_render_jobs (id, site_id, requester_id, kind, options, deadline)
    VALUES (job_id, site, requester, job_kind, (job_options - 'queue') || jsonb_build_object('queue', queue), now() + timeout_ms * interval '1 millisecond');
  PERFORM pgmq.send(queue, jsonb_build_object('id', job_id));
END $$;

CREATE OR REPLACE FUNCTION public.primo_claim_render(worker text, lease_seconds integer, include_preview boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  item record;
  queue text;
  job public.primo_render_jobs%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT FROM public.primo_render_workers WHERE user_id = auth.uid()) THEN
    RAISE EXCEPTION 'Renderer account required' USING ERRCODE = '42501';
  END IF;
  IF lease_seconds NOT BETWEEN 10 AND 7200 OR length(worker) NOT BETWEEN 1 AND 160 THEN
    RAISE EXCEPTION 'Invalid renderer claim';
  END IF;
  FOREACH queue IN ARRAY ARRAY['primo_render', 'primo_preview'] LOOP
    IF queue = 'primo_preview' AND NOT include_preview THEN CONTINUE; END IF;
    BEGIN
      FOR item IN SELECT * FROM pgmq.read(queue, lease_seconds, 1) LOOP
        SELECT * INTO job FROM public.primo_render_jobs WHERE id::text = item.message->>'id' FOR UPDATE SKIP LOCKED;
        IF NOT FOUND AND EXISTS (SELECT FROM public.primo_render_jobs WHERE id::text = item.message->>'id') THEN
          RAISE lock_not_available;
        ELSIF NOT FOUND OR job.state NOT IN ('queued', 'rendering') THEN
          PERFORM pgmq.delete(queue, item.msg_id);
        ELSIF job.deadline <= now() OR job.attempts >= 3 THEN
          UPDATE public.primo_render_jobs SET state = 'failed', stage = 'render', finished_at = now(),
            code = 'RENDERER_UNAVAILABLE', message = 'No renderer completed the build in time' WHERE id = job.id;
          PERFORM pgmq.delete(queue, item.msg_id);
        ELSE
          UPDATE public.primo_render_jobs SET state = 'rendering', stage = 'compile', attempt = gen_random_uuid(),
            attempts = attempts + 1, message_id = item.msg_id, worker_id = worker, worker_user_id = auth.uid(), lease_until = item.vt
            WHERE id = job.id RETURNING * INTO job;
          RETURN jsonb_build_object('id', job.id, 'kind', job.kind, 'deadline', job.deadline, 'attempt', job.attempt, 'message_id', item.msg_id);
        END IF;
      END LOOP;
    EXCEPTION WHEN lock_not_available THEN
      -- Roll back the queue reservation while another transaction completes the job.
      NULL;
    END;
  END LOOP;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION public.primo_claim_render(worker text, lease_seconds integer)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT public.primo_claim_render(worker, lease_seconds, true);
$$;
REVOKE ALL ON FUNCTION public.primo_claim_render(text, integer, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.primo_claim_render(text, integer, boolean) TO authenticated;

CREATE OR REPLACE FUNCTION public.primo_finish_render(job_id uuid, token uuid, queue_message bigint, outcome text, failure_code text DEFAULT NULL, failure_message text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  job public.primo_render_jobs%ROWTYPE;
  queue text;
BEGIN
  IF outcome NOT IN ('success', 'failure', 'retry', 'package') THEN RAISE EXCEPTION 'Invalid render outcome'; END IF;
  SELECT * INTO job FROM public.primo_render_jobs WHERE id = job_id AND attempt = token
    AND message_id = queue_message AND worker_user_id = auth.uid() AND state = 'rendering' AND lease_until > now() FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT FROM public.primo_render_workers WHERE user_id = auth.uid()) THEN RETURN false; END IF;
  queue := coalesce(job.options ->> 'queue', 'primo_render');
  IF outcome = 'package' THEN
    UPDATE public.primo_render_jobs SET stage = 'package' WHERE id = job_id;
    RETURN true;
  END IF;
  IF outcome = 'success' THEN
    UPDATE public.primo_render_jobs SET state = CASE WHEN kind = 'publish' THEN 'rendered' ELSE 'completed' END,
      stage = CASE WHEN kind = 'publish' THEN 'awaiting-publisher' ELSE 'completed' END,
      artifact = job_id::text || '/' || token::text || '.output',
      deadline = CASE WHEN kind = 'publish' THEN now() + (deadline - created_at) ELSE deadline END,
      finished_at = CASE WHEN kind = 'publish' THEN NULL ELSE now() END WHERE id = job_id;
    IF job.kind = 'publish' THEN PERFORM pgmq.send('primo_publish', jsonb_build_object('id', job_id)); END IF;
  ELSIF outcome = 'retry' AND job.attempts < 3 AND job.deadline > now() THEN
    UPDATE public.primo_render_jobs SET state = 'queued', stage = 'queued', attempt = NULL,
      worker_user_id = NULL, lease_until = NULL WHERE id = job_id;
    PERFORM pgmq.send(queue, jsonb_build_object('id', job_id), job.attempts * 2);
  ELSE
    UPDATE public.primo_render_jobs SET state = 'failed', stage = 'render', finished_at = now(),
      code = CASE WHEN outcome = 'retry' THEN 'RENDERER_UNAVAILABLE' ELSE left(failure_code, 64) END,
      message = left(failure_message, 500) WHERE id = job_id;
  END IF;
  PERFORM pgmq.delete(queue, queue_message);
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION public.primo_claim_publish() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  item record;
  job public.primo_render_jobs%ROWTYPE;
BEGIN
  BEGIN
    FOR item IN SELECT * FROM pgmq.read('primo_publish', 360, 1) LOOP
      SELECT * INTO job FROM public.primo_render_jobs WHERE id::text = item.message->>'id' FOR UPDATE SKIP LOCKED;
      IF NOT FOUND AND EXISTS (SELECT FROM public.primo_render_jobs WHERE id::text = item.message->>'id') THEN
        RAISE lock_not_available;
      ELSIF NOT FOUND OR job.state NOT IN ('rendered', 'publishing') THEN
        PERFORM pgmq.delete('primo_publish', item.msg_id);
      ELSIF job.state = 'publishing' AND job.stage = 'upload' THEN
        UPDATE public.primo_render_jobs SET state = 'failed', finished_at = now(), code = 'PUBLISH_OUTCOME_UNKNOWN',
          message = 'Publishing was interrupted. Check the repository before publishing again.' WHERE id = job.id;
        PERFORM pgmq.delete('primo_publish', item.msg_id);
      ELSIF job.deadline <= now() THEN
        UPDATE public.primo_render_jobs SET state = 'failed', finished_at = now(), code = 'PUBLISH_EXPIRED',
          message = 'The publishing job expired before upload' WHERE id = job.id;
        PERFORM pgmq.delete('primo_publish', item.msg_id);
      ELSE
        UPDATE public.primo_render_jobs SET state = 'publishing', stage = 'prepare-upload',
          attempt = gen_random_uuid(), message_id = item.msg_id, lease_until = item.vt WHERE id = job.id RETURNING * INTO job;
        RETURN to_jsonb(job) || jsonb_build_object('message_id', item.msg_id);
      END IF;
    END LOOP;
  EXCEPTION WHEN lock_not_available THEN
    -- Roll back the queue reservation while another transaction completes the job.
    NULL;
  END;
  RETURN NULL;
END $$;

ALTER TABLE public.site_publish_leases ADD COLUMN destination text;
ALTER TABLE public.site_publish_leases ADD COLUMN deleting boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX site_publish_destination_lease ON public.site_publish_leases(destination) WHERE destination IS NOT NULL;

CREATE FUNCTION public.deployment_destination(deployment jsonb)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT lower(coalesce(deployment ->> 'provider',
    CASE WHEN deployment -> 'repo' ? 'html_url' THEN 'github' ELSE 'gitlab' END)
    || ':' || (deployment -> 'repo' ->> 'full_name'));
$$;

CREATE FUNCTION public.acquire_repository_operation(site uuid, build uuid, target_destination text)
RETURNS boolean LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  acquired boolean;
BEGIN
  target_destination := lower(target_destination);
  IF target_destination IS NOT NULL THEN
    DELETE FROM public.site_publish_leases WHERE destination = target_destination AND expires_at <= clock_timestamp();
    IF EXISTS (SELECT FROM public.sites
      WHERE id <> site AND public.deployment_destination(active_deployment) = target_destination) THEN
      RETURN false;
    END IF;
  END IF;
  -- Check ownership again after the unique destination write. A prior upload may have just committed.
  INSERT INTO public.site_publish_leases AS lease (site_id, build_id, expires_at, destination)
    VALUES (site, build, clock_timestamp() + interval '6 minutes', target_destination)
    ON CONFLICT (site_id) DO UPDATE SET build_id = EXCLUDED.build_id, expires_at = EXCLUDED.expires_at,
      destination = EXCLUDED.destination, deleting = false
    WHERE lease.expires_at <= clock_timestamp()
    RETURNING true INTO acquired;
  IF acquired AND target_destination IS NOT NULL AND EXISTS (SELECT FROM public.sites
      WHERE id <> site AND public.deployment_destination(active_deployment) = target_destination) THEN
    RAISE unique_violation;
  END IF;
  RETURN coalesce(acquired, false);
EXCEPTION WHEN unique_violation THEN
  RETURN false;
END;
$$;

CREATE OR REPLACE FUNCTION public.acquire_site_publish(site uuid, build uuid)
RETURNS boolean LANGUAGE sql SET search_path = '' AS $$
  SELECT public.acquire_repository_operation(site, build, NULL);
$$;

REVOKE ALL ON FUNCTION public.acquire_repository_operation(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.acquire_repository_operation(uuid, uuid, text) TO service_role;

CREATE FUNCTION public.primo_start_publish(job_id uuid, token uuid, target_destination text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  job public.primo_render_jobs%ROWTYPE;
  active jsonb;
BEGIN
  SELECT * INTO job FROM public.primo_render_jobs WHERE id = job_id AND attempt = token
    AND state = 'publishing' AND stage = 'prepare-upload' AND lease_until > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN 'stale'; END IF;
  SELECT active_deployment INTO active FROM public.sites WHERE id = job.site_id;
  IF NOT FOUND OR NOT (
    EXISTS (SELECT FROM public.server_members WHERE "user" = job.requester_id)
    OR EXISTS (SELECT FROM public.collaborators WHERE "user" = job.requester_id AND site = job.site_id)
  ) THEN RETURN 'forbidden'; END IF;
  IF ((job.options->>'create_new')::boolean OR active->'repo'->>'full_name' IS DISTINCT FROM job.options->>'repo_name'
    OR coalesce(active->>'provider', CASE WHEN active->'repo' ? 'html_url' THEN 'github' ELSE 'gitlab' END)
      IS DISTINCT FROM job.options->>'provider')
    AND NOT EXISTS (SELECT FROM public.server_members WHERE "user" = job.requester_id AND admin)
  THEN RETURN 'forbidden'; END IF;
  IF NOT public.acquire_repository_operation(job.site_id, job_id, target_destination) THEN RETURN 'busy'; END IF;
  UPDATE public.primo_render_jobs SET stage = 'upload' WHERE id = job_id;
  RETURN 'ok';
END $$;
CREATE OR REPLACE FUNCTION public.primo_start_publish(job_id uuid, token uuid)
RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT public.primo_start_publish(job_id, token, (
    SELECT (options ->> 'provider') || ':' || (options ->> 'repo_name')
    FROM public.primo_render_jobs WHERE id = job_id
  ));
$$;
REVOKE ALL ON FUNCTION public.primo_start_publish(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.primo_start_publish(uuid, uuid, text) TO service_role;

CREATE TABLE public.site_file_cleanup (
  site_id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.site_file_cleanup ENABLE ROW LEVEL SECURITY;
GRANT SELECT, DELETE ON public.site_file_cleanup TO service_role;

CREATE FUNCTION public.editor_site_is_deleting(site uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT FROM public.site_publish_leases
    WHERE site_id = site AND deleting AND expires_at > clock_timestamp())
    OR EXISTS (SELECT FROM public.site_file_cleanup WHERE site_id = site);
$$;

CREATE FUNCTION public.guard_site_deletion()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  row_data jsonb;
  target uuid;
BEGIN
  IF current_user = 'authenticated' THEN
    FOR row_data IN SELECT value FROM jsonb_array_elements(
      CASE TG_OP WHEN 'INSERT' THEN jsonb_build_array(NEW)
        WHEN 'DELETE' THEN jsonb_build_array(OLD) ELSE jsonb_build_array(OLD, NEW) END
    ) LOOP
      IF TG_TABLE_NAME = 'sections' THEN
        SELECT site INTO target FROM public.pages WHERE id = (row_data ->> 'page')::uuid;
      ELSE
        target := (row_data ->> CASE WHEN TG_TABLE_NAME = 'sites' THEN 'id' ELSE 'site' END)::uuid;
      END IF;
      IF public.editor_site_is_deleting(target) THEN
        RAISE EXCEPTION 'This site is being deleted.' USING ERRCODE = '55006';
      END IF;
    END LOOP;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

DO $$
DECLARE
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY['sites', 'pages', 'symbols', 'sections'] LOOP
    EXECUTE format('CREATE TRIGGER guard_site_deletion BEFORE INSERT OR UPDATE OR DELETE ON public.%I
      FOR EACH ROW EXECUTE FUNCTION public.guard_site_deletion()', target);
  END LOOP;
END;
$$;

CREATE FUNCTION public.prepare_site_deletion(site uuid, operation_id uuid, remove_repository boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  deployment jsonb;
BEGIN
  -- Freeze existing writes and capture a snapshot before starting any external operation.
  LOCK TABLE public.sites, public.pages, public.symbols, public.sections IN SHARE ROW EXCLUSIVE MODE NOWAIT;
  SELECT active_deployment INTO deployment FROM public.sites WHERE id = site;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'missing'); END IF;
  IF NOT public.acquire_repository_operation(site, operation_id,
      CASE WHEN remove_repository THEN public.deployment_destination(deployment) END) THEN
    RETURN jsonb_build_object('status', 'busy');
  END IF;
  UPDATE public.site_publish_leases SET deleting = true WHERE site_id = site AND build_id = operation_id;
  RETURN jsonb_build_object('status', 'ok', 'snapshot', public.site_build_snapshot(site), 'deployment', deployment);
EXCEPTION WHEN lock_not_available THEN
  RETURN jsonb_build_object('status', 'busy');
END;
$$;

CREATE FUNCTION public.finish_site_deletion(site uuid, operation_id uuid, remove_files boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM 1 FROM public.site_publish_leases WHERE site_id = site AND build_id = operation_id
    AND deleting AND expires_at > clock_timestamp() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'The site deletion lease expired'; END IF;
  DELETE FROM public.sections WHERE page IN (SELECT id FROM public.pages WHERE pages.site = finish_site_deletion.site);
  DELETE FROM public.pages WHERE pages.site = finish_site_deletion.site;
  DELETE FROM public.symbols WHERE symbols.site = finish_site_deletion.site;
  DELETE FROM public.invitations WHERE invitations.site = finish_site_deletion.site;
  DELETE FROM public.collaborators WHERE collaborators.site = finish_site_deletion.site;
  DELETE FROM public.sites WHERE id = site;
  IF remove_files THEN INSERT INTO public.site_file_cleanup VALUES (site) ON CONFLICT DO NOTHING; END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_site_records(uuid) FROM authenticated;
REVOKE ALL ON FUNCTION public.prepare_site_deletion(uuid, uuid, boolean),
  public.finish_site_deletion(uuid, uuid, boolean), public.editor_site_is_deleting(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.prepare_site_deletion(uuid, uuid, boolean),
  public.finish_site_deletion(uuid, uuid, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.editor_site_is_deleting(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.can_write_site_object(object_name text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT CASE
    WHEN split_part(object_name, '/', 1) = 'backups' THEN public.is_server_admin()
    WHEN split_part(object_name, '/', 1) ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      THEN public.can_access_site(split_part(object_name, '/', 1)::uuid)
        AND NOT public.editor_site_is_deleting(split_part(object_name, '/', 1)::uuid)
    ELSE false
  END;
$$;

CREATE FUNCTION public.save_repository_result(site uuid, build uuid, deployment jsonb)
RETURNS boolean LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  -- Take the table lock before the lease lock, in the same order as site deletion.
  LOCK TABLE public.sites IN ROW EXCLUSIVE MODE;
  PERFORM 1 FROM public.site_publish_leases WHERE site_id = site AND build_id = build
    AND NOT deleting AND expires_at > clock_timestamp() FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.sites SET active_deployment = deployment WHERE id = site;
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.save_repository_result(uuid, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_repository_result(uuid, uuid, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.primo_finish_publish(job_id uuid, token uuid, queue_message bigint, publish_result jsonb, failure_code text DEFAULT NULL, failure_message text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  job public.primo_render_jobs%ROWTYPE;
  recorded boolean := true;
BEGIN
  SELECT * INTO job FROM public.primo_render_jobs WHERE id = job_id AND attempt = token
    AND message_id = queue_message AND state = 'publishing' AND lease_until > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF publish_result IS NOT NULL THEN
    IF job.stage <> 'upload' THEN RETURN false; END IF;
    IF NOT public.save_repository_result(job.site_id, job_id, publish_result) THEN
      recorded := false;
      publish_result := NULL;
      failure_code := 'PUBLISH_OUTCOME_UNKNOWN';
      failure_message := 'Publishing finished after its lease expired. Check the repository before publishing again.';
    END IF;
  END IF;
  UPDATE public.primo_render_jobs SET state = CASE WHEN publish_result IS NULL THEN 'failed' ELSE 'completed' END,
    stage = CASE WHEN publish_result IS NULL THEN stage ELSE 'completed' END, finished_at = now(),
    deployment = publish_result, code = failure_code, message = left(failure_message, 500) WHERE id = job_id;
  DELETE FROM public.site_publish_leases WHERE site_id = job.site_id AND build_id = job_id;
  PERFORM pgmq.delete('primo_publish', queue_message);
  RETURN recorded;
END $$;
