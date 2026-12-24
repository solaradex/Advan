-- The HTTP evaluator remains advisory. Only a trusted server can reserve capacity.
-- Legacy rows still count against wallet totals. Never infer their missing policy.
alter table public.treasury_exposure_reservations
  add column policy_id text,
  add column policy_version integer;

revoke insert, update, delete, truncate on public.treasury_exposure_reservations,
  public.treasury_bound_approvals from public, anon, authenticated, service_role;
revoke execute on function public.treasury_reserve_exposure(text,text,text,text,numeric,numeric,numeric)
  from public, anon, authenticated, service_role;

-- Only new reservations have a policy ID. Leave historical rows untouched.
create unique index treasury_active_wallet_intent on public.treasury_exposure_reservations(wallet,intent_id)
  where policy_id is not null and status in ('reserved','committed');

create schema advan_private;
revoke all on schema advan_private from public, anon, authenticated, service_role;
grant usage on schema advan_private to service_role;

create function advan_private.reserve_policy_exposure(
  p_policy_id text, p_policy_version integer, p_wallet text, p_intent_id text,
  p_session_id text, p_idempotency_key text, p_amount_usd numeric
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  cfg jsonb;
  r public.treasury_exposure_reservations;
  day_cap numeric;
  session_cap numeric;
  trade_cap numeric;
  today date;
begin
  -- A fresh snapshot is required after waiting for the wallet lock.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'read committed required' using errcode='25000';
  end if;
  if exists (select 1 from unnest(array[p_wallet,p_policy_id,p_intent_id,p_session_id,p_idempotency_key]) as ids(v)
             where v is null or length(v) not between 1 and 160 or v <> btrim(v))
     or p_amount_usd is null or p_amount_usd <= 0 or p_amount_usd >= 100000000000000
     or trunc(p_amount_usd,6) <> p_amount_usd then
    raise exception 'invalid reservation' using errcode='22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_wallet,0));
  select policy into cfg from public.treasury_policies
    where id=p_policy_id and version=p_policy_version and policy->>'wallet'=p_wallet for share;
  if not found then
    raise exception 'policy changed or mismatched' using errcode='40001';
  end if;
  if jsonb_typeof(cfg->'dailyExposureUsd') is distinct from 'number'
     or jsonb_typeof(cfg->'maxTradeUsd') is distinct from 'number'
     or (cfg ? 'sessionExposureUsd' and jsonb_typeof(cfg->'sessionExposureUsd') <> 'number') then
    raise exception 'invalid policy limits' using errcode='22023';
  end if;
  trade_cap := (cfg->>'maxTradeUsd')::numeric;
  day_cap := (cfg->>'dailyExposureUsd')::numeric;
  session_cap := (cfg->>'sessionExposureUsd')::numeric;
  if p_amount_usd > trade_cap or day_cap <= 0 or session_cap <= 0 then
    raise exception 'policy limit exceeded' using errcode='23514';
  end if;

  today := timezone('utc',clock_timestamp())::date;
  if today <> timezone('utc',now())::date then
    raise exception 'UTC day changed' using errcode='40001';
  end if;
  select * into r from public.treasury_exposure_reservations
    where wallet=p_wallet and idempotency_key=p_idempotency_key for update;
  if found then
    if r.policy_id is distinct from p_policy_id or r.policy_version is distinct from p_policy_version
       or r.session_id <> p_session_id or r.intent_id <> p_intent_id or r.amount_usd <> p_amount_usd
       or r.status <> 'reserved' or r.utc_day <> today then
      raise exception 'reservation conflict' using errcode='23505';
    end if;
    return to_jsonb(r);
  end if;

  -- Reuse the existing wallet/day and session/day sums under the same transaction lock.
  select * into strict r from public.treasury_reserve_exposure(
    p_wallet,p_intent_id,p_session_id,p_idempotency_key,p_amount_usd,day_cap,session_cap);
  update public.treasury_exposure_reservations
    set policy_id=p_policy_id,policy_version=p_policy_version
    where id=r.id returning * into strict r;
  return to_jsonb(r);
end;
$$;

create function public.treasury_reserve_policy_exposure(
  p_policy_id text, p_policy_version integer, p_wallet text, p_intent_id text,
  p_session_id text, p_idempotency_key text, p_amount_usd numeric
) returns jsonb language sql security invoker set search_path = '' as $$
  select advan_private.reserve_policy_exposure($1,$2,$3,$4,$5,$6,$7)
$$;
revoke all on function advan_private.reserve_policy_exposure(text,integer,text,text,text,text,numeric),
  public.treasury_reserve_policy_exposure(text,integer,text,text,text,text,numeric)
  from public, anon, authenticated;
grant execute on function advan_private.reserve_policy_exposure(text,integer,text,text,text,text,numeric),
  public.treasury_reserve_policy_exposure(text,integer,text,text,text,text,numeric)
  to service_role;

-- A changed policy or a new UTC day invalidates the binding. Rejection and
-- expiration must remain possible so the reservation can still be released.
create function advan_private.check_reservation_policy()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  perform 1 from public.treasury_exposure_reservations r
    join public.treasury_policies p on p.id=r.policy_id and p.version=r.policy_version
    where r.id=new.reservation_id and r.wallet=new.wallet and p.id=new.policy_id
      and r.utc_day=timezone('utc',clock_timestamp())::date
    for share of p;
  if not found then
    raise exception 'reservation policy unavailable or stale' using errcode='55000';
  end if;
  return new;
end;
$$;
revoke all on function advan_private.check_reservation_policy() from public, anon, authenticated, service_role;
create trigger treasury_check_reservation_policy
  before insert or update of status on public.treasury_bound_approvals
  for each row when (new.status in ('pending','approved','consumed'))
  execute function advan_private.check_reservation_policy();
