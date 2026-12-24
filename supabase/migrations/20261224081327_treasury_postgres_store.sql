-- HTTP reviews are advisory only. Keep them separate from executable bound approvals.
create table public.treasury_policies (
  id text primary key check (length(btrim(id)) between 1 and 160),
  version integer not null default 1 check (version > 0),
  policy jsonb not null check (jsonb_typeof(policy) = 'object' and (policy->>'id') is not distinct from id),
  updated_by text not null check (length(btrim(updated_by)) > 0),
  updated_at timestamptz not null default now()
);

create table public.treasury_evaluations (
  id uuid primary key default gen_random_uuid(),
  policy_id text not null references public.treasury_policies(id),
  policy_version integer not null,
  intent_id text not null check (length(btrim(intent_id)) between 1 and 160),
  intent jsonb not null,
  evaluation jsonb not null,
  decision text not null check (decision in ('allow','deny','approval_required')),
  requested_by text not null check (length(btrim(requested_by)) > 0),
  created_at timestamptz not null default now(),
  unique (policy_id, intent_id)
);

create table public.treasury_reviews (
  id uuid primary key default gen_random_uuid(),
  evaluation_id uuid not null unique references public.treasury_evaluations(id),
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  requested_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by text,
  reason text,
  check ((status = 'pending' and decided_at is null and decided_by is null and reason is null)
      or (status <> 'pending' and decided_at is not null and coalesce(btrim(decided_by),'') <> ''))
);
create index treasury_review_order on public.treasury_reviews(requested_at desc, id desc);

create table public.treasury_audit_events (
  id uuid primary key default gen_random_uuid(),
  kind text not null,
  actor text not null check (length(btrim(actor)) > 0),
  policy_id text not null,
  details jsonb not null,
  created_at timestamptz not null default now()
);
create index treasury_audit_history on public.treasury_audit_events(policy_id,created_at desc);

alter table public.treasury_policies enable row level security;
alter table public.treasury_evaluations enable row level security;
alter table public.treasury_reviews enable row level security;
alter table public.treasury_audit_events enable row level security;
revoke all on public.treasury_policies, public.treasury_evaluations, public.treasury_reviews,
  public.treasury_audit_events from public, anon, authenticated, service_role;
grant select on public.treasury_policies, public.treasury_evaluations, public.treasury_reviews,
  public.treasury_audit_events to service_role;

-- All mutations and their audit entries share a transaction. Calls require the server key.
create function public.treasury_put_policy(p_policy jsonb, p_actor text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare p public.treasury_policies;
begin
  insert into public.treasury_policies as current_policy(id,policy,updated_by)
    values (p_policy->>'id',p_policy,p_actor)
  on conflict(id) do update set policy=excluded.policy, updated_by=excluded.updated_by,
    version=current_policy.version+1, updated_at=now()
    where current_policy.policy is distinct from excluded.policy
  returning * into p;
  if found then
    insert into public.treasury_audit_events(kind,actor,policy_id,details)
    values ('policy_upsert',p_actor,p.id,jsonb_build_object('version',p.version,'policy',p.policy));
  else
    select * into strict p from public.treasury_policies where id=p_policy->>'id';
  end if;
  return jsonb_build_object('saved',true,'policyId',p.id,'version',p.version);
end;
$$;

create function public.treasury_get_policy(p_id text)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object('policy',policy,'version',version)
  from public.treasury_policies where id=p_id;
$$;

create function public.treasury_review_json(r public.treasury_reviews, e public.treasury_evaluations)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'id',r.id,'intentId',e.intent_id,'policyId',e.policy_id,'policyVersion',e.policy_version,
    'status',r.status,'requestedAt',r.requested_at,'decidedAt',r.decided_at,
    'decidedBy',r.decided_by,'reason',r.reason));
$$;

create function public.treasury_record_evaluation(
  p_policy_id text, p_version integer, p_intent jsonb, p_evaluation jsonb, p_actor text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  e public.treasury_evaluations;
  r public.treasury_reviews;
  result jsonb;
begin
  -- Keep the policy stable from the optimistic version check through commit.
  perform 1 from public.treasury_policies
    where id=p_policy_id and version=p_version for share;
  if not found or p_evaluation->>'policyId' is distinct from p_policy_id then
    raise exception 'policy changed' using errcode='40001';
  end if;
  insert into public.treasury_evaluations
    (policy_id,policy_version,intent_id,intent,evaluation,decision,requested_by)
  values (p_policy_id,p_version,p_evaluation->>'intentId',p_intent,p_evaluation,
          p_evaluation->>'decision',p_actor)
  on conflict(policy_id,intent_id) do nothing returning * into e;
  if found then
    insert into public.treasury_audit_events(kind,actor,policy_id,details)
    values ('treasury_evaluation',p_actor,p_policy_id,jsonb_build_object('evaluationId',e.id,'decision',e.decision));
    if e.decision='approval_required' then
      insert into public.treasury_reviews(evaluation_id) values (e.id) returning * into r;
      insert into public.treasury_audit_events(kind,actor,policy_id,details)
      values ('approval_requested',p_actor,p_policy_id,public.treasury_review_json(r,e));
    end if;
  else
    select * into strict e from public.treasury_evaluations
      where policy_id=p_policy_id and intent_id=p_evaluation->>'intentId';
    if e.intent is distinct from p_intent or e.requested_by is distinct from p_actor
       or e.policy_version is distinct from p_version then
      raise exception 'intent conflict' using errcode='23505';
    end if;
    if e.decision='approval_required' then
      select * into strict r from public.treasury_reviews where evaluation_id=e.id;
    end if;
  end if;
  result := e.evaluation || jsonb_build_object('policyVersion',e.policy_version);
  if r.id is not null then
    result := result || jsonb_build_object('approval',public.treasury_review_json(r,e));
  end if;
  return result;
end;
$$;

create function public.treasury_list_reviews(p_limit integer, p_offset integer)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_agg(item order by requested_at desc,id desc),'[]'::jsonb)
  from (
    select r.id,r.requested_at,public.treasury_review_json(r,e) as item
    from public.treasury_reviews r join public.treasury_evaluations e on e.id=r.evaluation_id
    order by r.requested_at desc,r.id desc limit least(p_limit,500) offset p_offset
  ) page;
$$;

create function public.treasury_decide_review(p_id uuid, p_status text, p_actor text, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  r public.treasury_reviews;
  e public.treasury_evaluations;
  result jsonb;
begin
  if p_status is null or p_status not in ('approved','rejected') then
    raise exception 'invalid decision' using errcode='22023';
  end if;
  update public.treasury_reviews set status=p_status,decided_at=now(),decided_by=p_actor,reason=p_reason
    where id=p_id and status='pending' returning * into r;
  if not found then
    raise exception 'approval missing or already decided' using errcode='55000';
  end if;
  select * into strict e from public.treasury_evaluations where id=r.evaluation_id;
  if p_status='approved' then
    perform 1 from public.treasury_policies where id=e.policy_id and version=e.policy_version for share;
    if not found then
      raise exception 'policy changed' using errcode='40001';
    end if;
  end if;
  result := public.treasury_review_json(r,e);
  insert into public.treasury_audit_events(kind,actor,policy_id,details)
    values ('approval_decision',p_actor,e.policy_id,result);
  return result;
end;
$$;

revoke all on function public.treasury_put_policy(jsonb,text), public.treasury_get_policy(text),
  public.treasury_review_json(public.treasury_reviews,public.treasury_evaluations),
  public.treasury_record_evaluation(text,integer,jsonb,jsonb,text),
  public.treasury_list_reviews(integer,integer), public.treasury_decide_review(uuid,text,text,text)
  from public, anon, authenticated;
grant execute on function public.treasury_put_policy(jsonb,text), public.treasury_get_policy(text),
  public.treasury_review_json(public.treasury_reviews,public.treasury_evaluations),
  public.treasury_record_evaluation(text,integer,jsonb,jsonb,text),
  public.treasury_list_reviews(integer,integer), public.treasury_decide_review(uuid,text,text,text)
  to service_role;

-- At most one transaction binding per reservation, including after consumption.
create unique index treasury_single_binding on public.treasury_bound_approvals(reservation_id);

create function public.treasury_release_reservation(p_id uuid)
returns public.treasury_exposure_reservations language plpgsql security definer set search_path = '' as $$
declare r public.treasury_exposure_reservations;
begin
  perform 1 from public.treasury_exposure_reservations where id=p_id and status='reserved' for update;
  if not found or exists(select 1 from public.treasury_bound_approvals where reservation_id=p_id) then
    raise exception 'reservation unavailable or bound' using errcode='55000';
  end if;
  update public.treasury_exposure_reservations set status='released',updated_at=now()
    where id=p_id returning * into r;
  return r;
end;
$$;
revoke all on function public.treasury_release_reservation(uuid) from public, anon, authenticated;
grant execute on function public.treasury_release_reservation(uuid) to service_role;

-- Expire approved but unused bindings as well as pending ones. Consumption also locks the approval first.
create or replace function public.treasury_expire_pending(p_batch_size integer default 200)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  ids uuid[];
begin
  if p_batch_size is null or p_batch_size not between 1 and 2000 then
    raise exception 'invalid batch size' using errcode='22023';
  end if;
  with expired as (
    select id from public.treasury_bound_approvals
    where status in ('pending','approved') and expires_at <= now()
    order by expires_at,id limit p_batch_size for update skip locked
  ), changed as (
    update public.treasury_bound_approvals a set status='expired'
    from expired where a.id=expired.id returning a.reservation_id
  )
  select array_agg(reservation_id) into ids from changed;
  update public.treasury_exposure_reservations set status='released', updated_at=now()
    where id=any(ids) and status='reserved';
  return coalesce(cardinality(ids),0);
end;
$$;
revoke all on function public.treasury_expire_pending(integer) from public, anon, authenticated;
grant execute on function public.treasury_expire_pending(integer) to service_role;

-- Offline import only. Never convert old file-based decisions to executable approvals.
create table public.treasury_legacy_archives (
  digest text primary key check (digest ~ '^[0-9a-f]{64}$'),
  source_data jsonb not null,
  imported_at timestamptz not null default now()
);
alter table public.treasury_legacy_archives enable row level security;
revoke all on public.treasury_legacy_archives from public, anon, authenticated, service_role;
grant select on public.treasury_legacy_archives to service_role;

create function public.treasury_import_archive(p_digest text, p_archive jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  p jsonb;
  total integer := 0;
begin
  insert into public.treasury_legacy_archives(digest,source_data)
    values (p_digest,p_archive) on conflict do nothing;
  if not found then return jsonb_build_object('alreadyImported',true); end if;
  for p in select value from jsonb_each(p_archive->'store'->'policies') order by key loop
    insert into public.treasury_policies(id,policy,updated_by)
      values (p->>'id',p,'legacy-import') on conflict(id) do nothing;
    if found then
      total := total+1;
      insert into public.treasury_audit_events(kind,actor,policy_id,details)
      values ('policy_import','legacy-import',p->>'id',jsonb_build_object('digest',p_digest,'policy',p,'version',1));
    elsif exists(select 1 from public.treasury_policies where id=p->>'id' and policy is distinct from p) then
      raise exception 'conflicting policy' using errcode='23505';
    end if;
  end loop;
  return jsonb_build_object('alreadyImported',false,'importedPolicies',total);
end;
$$;
revoke all on function public.treasury_import_archive(text,jsonb) from public, anon, authenticated;
grant execute on function public.treasury_import_archive(text,jsonb) to service_role;
