CREATE SCHEMA adms_private;
REVOKE ALL ON SCHEMA adms_private FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE adms_private.devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  serial text NOT NULL UNIQUE CHECK (serial ~ '^[A-Za-z0-9_-]{1,64}$'),
  name text NOT NULL,
  model text,
  firmware_version text,
  push_version text,
  customer_ref text NOT NULL CHECK (btrim(customer_ref) <> ''),
  site_ref text NOT NULL CHECK (btrim(site_ref) <> ''),
  timezone text NOT NULL DEFAULT 'Asia/Ho_Chi_Minh' CHECK (timezone = 'Asia/Ho_Chi_Minh'),
  pilot_ip inet UNIQUE CHECK (masklen(pilot_ip) = CASE family(pilot_ip) WHEN 4 THEN 32 ELSE 128 END),
  token_sha256 text UNIQUE CHECK (token_sha256 ~ '^[a-f0-9]{64}$'),
  enabled boolean NOT NULL DEFAULT false,
  revoked_at timestamptz,
  polling_seconds integer NOT NULL DEFAULT 60 CHECK (polling_seconds IN (30, 60, 120)),
  echo_attlog_stamp boolean NOT NULL DEFAULT false,
  committed_stamp bigint CHECK (committed_stamp >= 0),
  last_seen_at timestamptz,
  last_successful_upload_at timestamptz,
  rate_minute timestamptz,
  rate_count integer NOT NULL DEFAULT 0,
  CHECK ((pilot_ip IS NULL) <> (token_sha256 IS NULL))
);

CREATE TABLE adms_private.receipts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  device_id uuid NOT NULL REFERENCES adms_private.devices (id),
  received_at timestamptz NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('committed', 'rejected', 'failed')),
  attempted_count integer NOT NULL,
  accepted_count integer NOT NULL DEFAULT 0,
  duplicate_count integer NOT NULL DEFAULT 0,
  rejected_count integer NOT NULL DEFAULT 0,
  offered_stamp bigint,
  batch_digest bytea,
  retry_of_id bigint REFERENCES adms_private.receipts (id),
  failure_code text
);

CREATE INDEX adms_receipt_retries ON adms_private.receipts (device_id, batch_digest, id)
  WHERE batch_digest IS NOT NULL;

CREATE TABLE adms_private.attendance_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  device_id uuid NOT NULL REFERENCES adms_private.devices (id),
  receipt_id bigint NOT NULL REFERENCES adms_private.receipts (id),
  employee_pin text NOT NULL,
  device_timestamp text NOT NULL,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL,
  punch_status smallint NOT NULL,
  verification_method smallint NOT NULL,
  work_code text,
  raw_row text NOT NULL,
  fingerprint bytea NOT NULL,
  ingestion_status text NOT NULL CHECK (ingestion_status IN ('accepted', 'clock_ahead')),
  UNIQUE (device_id, fingerprint)
);

ALTER TABLE adms_private.devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE adms_private.receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE adms_private.attendance_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA adms_private FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA adms_private FROM PUBLIC, anon, authenticated, service_role;

-- PostgREST executes this gateway with SET LOCAL ROLE service_role. Device
-- authorization comes from its registered binding, including during ingestion.
CREATE FUNCTION public.adms_exchange(
  p_action text,
  p_serial text,
  p_source inet DEFAULT NULL,
  p_token_hash text DEFAULT NULL,
  p_push_version text DEFAULT NULL,
  p_firmware text DEFAULT NULL,
  p_stamp bigint DEFAULT NULL,
  p_rows text[] DEFAULT NULL,
  p_rejected integer DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_device adms_private.devices%ROWTYPE;
  v_now timestamptz;
  v_minute timestamptz;
  v_rate integer;
  v_count integer;
  v_digest bytea;
  v_retry_of bigint;
  v_replayed boolean;
  v_receipt bigint;
  v_accepted integer;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
    RAISE insufficient_privilege USING MESSAGE = 'ADMS server role required';
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('init', 'poll', 'ping', 'command', 'upload') THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;

  SELECT * INTO v_device FROM adms_private.devices
  WHERE serial = p_serial AND enabled AND revoked_at IS NULL
    AND ((pilot_ip = p_source AND p_token_hash IS NULL)
      OR (token_sha256 = p_token_hash AND p_source IS NULL))
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'forbidden');
  END IF;

  v_now := clock_timestamp();
  v_minute := date_trunc('minute', v_now);
  v_rate := CASE WHEN v_device.rate_minute = v_minute THEN v_device.rate_count ELSE 0 END;
  IF v_rate >= 120 THEN
    RETURN jsonb_build_object('result', 'limited', 'retryAfter',
      ceil(extract(epoch FROM v_minute + interval '1 minute' - v_now))::integer);
  END IF;

  UPDATE adms_private.devices SET
    rate_minute = v_minute, rate_count = v_rate + 1,
    last_seen_at = CASE WHEN last_seen_at >= v_now - interval '5 minutes' THEN last_seen_at ELSE v_now END,
    push_version = CASE WHEN p_action = 'init' AND p_push_version ~ '^[0-9]{1,3}(\.[0-9]{1,3}){1,3}$'
      THEN p_push_version ELSE push_version END,
    firmware_version = CASE WHEN p_action = 'poll' AND p_firmware ~ '^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,63}$'
      THEN p_firmware ELSE firmware_version END
  WHERE id = v_device.id;

  IF p_action = 'init' THEN
    RETURN jsonb_build_object('result', 'ok', 'pollingSeconds', v_device.polling_seconds,
      'stamp', CASE WHEN v_device.echo_attlog_stamp THEN nullif(v_device.committed_stamp, 0)::text END);
  END IF;
  IF p_action <> 'upload' THEN
    RETURN jsonb_build_object('result', 'ok');
  END IF;

  v_count := coalesce(cardinality(p_rows), 0);
  IF p_rejected IS NOT NULL OR v_count NOT BETWEEN 1 AND 500 OR p_stamp < 0
    OR octet_length(array_to_string(p_rows, E'\n')) > 65536
    OR EXISTS (
      SELECT FROM unnest(p_rows) AS r(line)
      WHERE r.line IS NULL OR r.line COLLATE "C" !~
        E'^[A-Za-z0-9_-]{1,32}\t[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}\t-?[0-9]{1,4}\t-?[0-9]{1,4}(\t[0-9]{0,16}(\t(-?[0-9]{1,8})?){0,2})?$'
    ) THEN
    v_count := greatest(0, least(500, coalesce(p_rejected, v_count)));
    INSERT INTO adms_private.receipts (device_id, received_at, outcome, attempted_count, rejected_count)
      VALUES (v_device.id, v_now, 'rejected', v_count, v_count);
    RETURN jsonb_build_object('result', 'invalid');
  END IF;

  v_digest := sha256(convert_to(array_to_json(p_rows)::text, 'UTF8'));
  SELECT min(id), bool_or(outcome = 'committed') INTO v_retry_of, v_replayed
    FROM adms_private.receipts WHERE device_id = v_device.id AND batch_digest = v_digest;
  IF v_replayed THEN
    INSERT INTO adms_private.receipts (device_id, received_at, outcome, attempted_count, duplicate_count,
        offered_stamp, batch_digest, retry_of_id)
      VALUES (v_device.id, v_now, 'committed', v_count, v_count, p_stamp, v_digest, v_retry_of);
    RETURN jsonb_build_object('result', 'ok', 'count', v_count);
  END IF;
  INSERT INTO adms_private.receipts (device_id, received_at, outcome, attempted_count, offered_stamp, batch_digest, retry_of_id)
    VALUES (v_device.id, v_now, 'failed', v_count, p_stamp, v_digest, v_retry_of)
    RETURNING id INTO v_receipt;

  -- A known transaction error rolls the events and checkpoint back together.
  -- Its receipt survives so a subsequent successful retry can be correlated.
  BEGIN
    INSERT INTO adms_private.attendance_events (device_id, receipt_id, employee_pin, device_timestamp,
        occurred_at, received_at, punch_status, verification_method, work_code, raw_row, fingerprint, ingestion_status)
    SELECT v_device.id, v_receipt, fields[1], fields[2], punch_time, v_now,
      fields[3]::smallint, fields[4]::smallint, nullif(fields[5], ''), line,
      sha256(convert_to(jsonb_build_array(fields[1], fields[2], fields[3]::smallint, fields[4]::smallint,
        nullif(fields[5], ''), nullif(fields[6], ''), nullif(fields[7], ''))::text, 'UTF8')),
      CASE WHEN punch_time > v_now + interval '5 minutes' THEN 'clock_ahead' ELSE 'accepted' END
    FROM unnest(p_rows) AS r(line)
    CROSS JOIN LATERAL (SELECT string_to_array(line, E'\t') AS fields) AS parsed
    CROSS JOIN LATERAL (SELECT fields[2]::timestamp AT TIME ZONE v_device.timezone AS punch_time) AS converted
    ON CONFLICT (device_id, fingerprint) DO NOTHING;
    GET DIAGNOSTICS v_accepted = ROW_COUNT;

    UPDATE adms_private.receipts SET outcome = 'committed', accepted_count = v_accepted,
      duplicate_count = v_count - v_accepted WHERE id = v_receipt;
    UPDATE adms_private.devices SET last_successful_upload_at = v_now,
      committed_stamp = CASE WHEN v_accepted > 0 THEN greatest(committed_stamp, p_stamp) ELSE committed_stamp END
    WHERE id = v_device.id;
  EXCEPTION WHEN OTHERS THEN
    UPDATE adms_private.receipts SET failure_code = SQLSTATE WHERE id = v_receipt;
    RETURN jsonb_build_object('result', 'unavailable');
  END;

  RETURN jsonb_build_object('result', 'ok', 'count', v_count);
END;
$$;

REVOKE ALL ON FUNCTION public.adms_exchange(text, text, inet, text, text, text, bigint, text[], integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.adms_exchange(text, text, inet, text, text, text, bigint, text[], integer)
  TO service_role;
