-- Tinbase supplies pgmq in SQL. Hosted Postgres can use the extension.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_namespace WHERE nspname = 'pgmq') THEN
    CREATE EXTENSION pgmq;
  END IF;
END $$;

-- Tinbase exposes the emulated queue schema to application roles by default.
REVOKE USAGE ON SCHEMA pgmq FROM PUBLIC, anon, authenticated;
SELECT pgmq.create('primo_render');
SELECT pgmq.create('primo_publish');

CREATE TABLE public.primo_render_workers (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE
);
CREATE TABLE public.primo_render_jobs (
  id uuid PRIMARY KEY,
  site_id uuid REFERENCES public.sites(id) ON DELETE SET NULL,
  requester_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  kind text NOT NULL CHECK (kind IN ('zip', 'publish', 'page', 'block')),
  options jsonb NOT NULL,
  state text NOT NULL DEFAULT 'queued',
  stage text NOT NULL DEFAULT 'queued',
  created_at timestamptz NOT NULL DEFAULT now(),
  deadline timestamptz NOT NULL,
  finished_at timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  attempt uuid,
  message_id bigint,
  worker_id text,
  worker_user_id uuid,
  lease_until timestamptz,
  artifact text,
  deployment jsonb,
  code text,
  message text
);
CREATE UNIQUE INDEX primo_one_queued_publish_per_site ON public.primo_render_jobs (site_id)
  WHERE kind = 'publish' AND state IN ('queued', 'rendering', 'rendered', 'publishing');
CREATE INDEX primo_render_jobs_expiry ON public.primo_render_jobs (deadline) WHERE finished_at IS NULL;
CREATE INDEX primo_render_jobs_finished ON public.primo_render_jobs (finished_at) WHERE finished_at IS NOT NULL;

CREATE TABLE public.primo_deployment_progress (
  id uuid PRIMARY KEY,
  site_id uuid REFERENCES public.sites(id) ON DELETE CASCADE,
  requester_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  state text NOT NULL,
  stage text NOT NULL,
  code text,
  message text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX primo_deployment_progress_site ON public.primo_deployment_progress (site_id, requester_id, updated_at DESC);
ALTER TABLE public.primo_render_workers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.primo_render_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.primo_deployment_progress ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.primo_render_workers, public.primo_render_jobs, public.primo_deployment_progress FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.primo_render_workers TO service_role;
GRANT SELECT, DELETE ON public.primo_render_jobs TO service_role;
GRANT SELECT, DELETE ON public.primo_deployment_progress TO service_role;
GRANT SELECT ON public.primo_deployment_progress TO authenticated;
CREATE POLICY "Read own deployment progress" ON public.primo_deployment_progress FOR SELECT TO authenticated
  USING (requester_id = auth.uid() AND public.can_access_site(site_id));

DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_publication WHERE pubname = 'supabase_realtime') THEN
    CREATE PUBLICATION supabase_realtime FOR TABLE public.primo_deployment_progress;
  ELSIF NOT EXISTS (
    SELECT FROM pg_catalog.pg_publication_tables WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public' AND tablename = 'primo_deployment_progress'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.primo_deployment_progress;
  END IF;
END $$;

CREATE FUNCTION public.primo_record_render_progress() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NEW.kind IN ('zip', 'publish') AND NEW.site_id IS NOT NULL AND NEW.requester_id IS NOT NULL THEN
    INSERT INTO public.primo_deployment_progress (id, site_id, requester_id, kind, state, stage, code, message)
      VALUES (NEW.id, NEW.site_id, NEW.requester_id, NEW.kind, NEW.state, NEW.stage, NEW.code, NEW.message)
      ON CONFLICT (id) DO UPDATE SET state = EXCLUDED.state, stage = EXCLUDED.stage,
        code = EXCLUDED.code, message = EXCLUDED.message, updated_at = clock_timestamp();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER primo_record_render_progress AFTER INSERT OR UPDATE OF state, stage, code, message
  ON public.primo_render_jobs FOR EACH ROW EXECUTE FUNCTION public.primo_record_render_progress();

INSERT INTO storage.buckets (id, name, public) VALUES ('primo-render-jobs', 'primo-render-jobs', false)
  ON CONFLICT (id) DO NOTHING;
CREATE FUNCTION public.primo_worker_object(object_name text, writing boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT FROM public.primo_render_jobs j JOIN public.primo_render_workers w ON w.user_id = j.worker_user_id
    WHERE w.user_id = auth.uid() AND j.state = 'rendering' AND j.lease_until > now()
      AND object_name = CASE WHEN writing THEN j.id::text || '/' || j.attempt::text || '.output'
        ELSE j.id::text || '/input.json' END
  );
$$;
REVOKE ALL ON FUNCTION public.primo_worker_object(text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.primo_worker_object(text, boolean) TO authenticated;
CREATE POLICY "Renderer reads claimed input" ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'primo-render-jobs' AND public.primo_worker_object(name, false));
CREATE POLICY "Renderer writes claimed result" ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'primo-render-jobs' AND public.primo_worker_object(name, true));

CREATE FUNCTION public.primo_enqueue_render(job_id uuid, site uuid, requester uuid, job_kind text, job_options jsonb, timeout_ms integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  INSERT INTO public.primo_render_jobs (id, site_id, requester_id, kind, options, deadline)
    VALUES (job_id, site, requester, job_kind, job_options, now() + timeout_ms * interval '1 millisecond');
  PERFORM pgmq.send('primo_render', jsonb_build_object('id', job_id));
END $$;

CREATE FUNCTION public.primo_claim_render(worker text, lease_seconds integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  item record;
  job public.primo_render_jobs%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT FROM public.primo_render_workers WHERE user_id = auth.uid()) THEN
    RAISE EXCEPTION 'Renderer account required' USING ERRCODE = '42501';
  END IF;
  IF lease_seconds NOT BETWEEN 10 AND 7200 OR length(worker) NOT BETWEEN 1 AND 160 THEN
    RAISE EXCEPTION 'Invalid renderer claim';
  END IF;
  FOR item IN SELECT * FROM pgmq.read('primo_render', lease_seconds, 1) LOOP
    SELECT * INTO job FROM public.primo_render_jobs WHERE id::text = item.message->>'id' FOR UPDATE;
    IF NOT FOUND OR job.state NOT IN ('queued', 'rendering') THEN
      PERFORM pgmq.delete('primo_render', item.msg_id);
    ELSIF job.deadline <= now() OR job.attempts >= 3 THEN
      UPDATE public.primo_render_jobs SET state = 'failed', stage = 'render', finished_at = now(),
        code = 'RENDERER_UNAVAILABLE', message = 'No renderer completed the build in time' WHERE id = job.id;
      PERFORM pgmq.delete('primo_render', item.msg_id);
    ELSE
      UPDATE public.primo_render_jobs SET state = 'rendering', stage = 'compile', attempt = gen_random_uuid(),
        attempts = attempts + 1, message_id = item.msg_id, worker_id = worker, worker_user_id = auth.uid(), lease_until = item.vt
        WHERE id = job.id RETURNING * INTO job;
      RETURN jsonb_build_object('id', job.id, 'kind', job.kind, 'deadline', job.deadline, 'attempt', job.attempt, 'message_id', item.msg_id);
    END IF;
  END LOOP;
  RETURN NULL;
END $$;

CREATE FUNCTION public.primo_finish_render(job_id uuid, token uuid, queue_message bigint, outcome text, failure_code text DEFAULT NULL, failure_message text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  job public.primo_render_jobs%ROWTYPE;
BEGIN
  IF outcome NOT IN ('success', 'failure', 'retry', 'package') THEN RAISE EXCEPTION 'Invalid render outcome'; END IF;
  SELECT * INTO job FROM public.primo_render_jobs WHERE id = job_id AND attempt = token
    AND message_id = queue_message AND worker_user_id = auth.uid() AND state = 'rendering' AND lease_until > now() FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT FROM public.primo_render_workers WHERE user_id = auth.uid()) THEN RETURN false; END IF;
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
    PERFORM pgmq.send('primo_render', jsonb_build_object('id', job_id), job.attempts * 2);
  ELSE
    UPDATE public.primo_render_jobs SET state = 'failed', stage = 'render', finished_at = now(),
      code = CASE WHEN outcome = 'retry' THEN 'RENDERER_UNAVAILABLE' ELSE left(failure_code, 64) END,
      message = left(failure_message, 500) WHERE id = job_id;
  END IF;
  PERFORM pgmq.delete('primo_render', queue_message);
  RETURN true;
END $$;

-- Claiming a publish does not authorize an external write. That transition is recorded separately.
CREATE FUNCTION public.primo_claim_publish() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  item record;
  job public.primo_render_jobs%ROWTYPE;
BEGIN
  FOR item IN SELECT * FROM pgmq.read('primo_publish', 360, 1) LOOP
    SELECT * INTO job FROM public.primo_render_jobs WHERE id::text = item.message->>'id' FOR UPDATE;
    IF NOT FOUND OR job.state NOT IN ('rendered', 'publishing') THEN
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
  RETURN NULL;
END $$;

CREATE FUNCTION public.primo_start_publish(job_id uuid, token uuid) RETURNS text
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
  IF NOT public.acquire_site_publish(job.site_id, job_id) THEN RETURN 'busy'; END IF;
  UPDATE public.primo_render_jobs SET stage = 'upload' WHERE id = job_id;
  RETURN 'ok';
END $$;

CREATE FUNCTION public.primo_finish_publish(job_id uuid, token uuid, queue_message bigint, publish_result jsonb, failure_code text DEFAULT NULL, failure_message text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  job public.primo_render_jobs%ROWTYPE;
BEGIN
  SELECT * INTO job FROM public.primo_render_jobs WHERE id = job_id AND attempt = token
    AND message_id = queue_message AND state = 'publishing' AND lease_until > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF publish_result IS NOT NULL THEN
    IF job.stage <> 'upload' THEN RETURN false; END IF;
    UPDATE public.sites SET active_deployment = publish_result WHERE id = job.site_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Published site was deleted'; END IF;
  END IF;
  UPDATE public.primo_render_jobs SET state = CASE WHEN publish_result IS NULL THEN 'failed' ELSE 'completed' END,
    stage = CASE WHEN publish_result IS NULL THEN stage ELSE 'completed' END, finished_at = now(),
    deployment = publish_result, code = failure_code, message = left(failure_message, 500) WHERE id = job_id;
  DELETE FROM public.site_publish_leases WHERE site_id = job.site_id AND build_id = job_id;
  PERFORM pgmq.delete('primo_publish', queue_message);
  RETURN true;
END $$;

CREATE FUNCTION public.primo_expire_render_jobs() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  UPDATE public.primo_render_jobs SET state = 'failed', finished_at = now(),
    code = CASE WHEN state = 'rendered' THEN 'PUBLISH_EXPIRED' ELSE 'RENDERER_UNAVAILABLE' END,
    message = CASE WHEN state = 'rendered' THEN 'No publisher picked up the build in time'
      ELSE 'No renderer completed the build in time' END
  WHERE deadline <= now() AND state IN ('queued', 'rendering', 'rendered')
    AND (lease_until IS NULL OR lease_until <= now() OR state = 'rendered');
$$;

REVOKE ALL ON FUNCTION public.primo_enqueue_render(uuid, uuid, uuid, text, jsonb, integer),
  public.primo_claim_render(text, integer), public.primo_finish_render(uuid, uuid, bigint, text, text, text),
  public.primo_claim_publish(), public.primo_start_publish(uuid, uuid),
  public.primo_finish_publish(uuid, uuid, bigint, jsonb, text, text), public.primo_expire_render_jobs()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.primo_claim_render(text, integer),
  public.primo_finish_render(uuid, uuid, bigint, text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.primo_enqueue_render(uuid, uuid, uuid, text, jsonb, integer),
  public.primo_claim_publish(), public.primo_start_publish(uuid, uuid),
  public.primo_finish_publish(uuid, uuid, bigint, jsonb, text, text), public.primo_expire_render_jobs()
  TO service_role;
