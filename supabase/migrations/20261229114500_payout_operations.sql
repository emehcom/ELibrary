begin;

create table public.payout_dispatch_jobs (
  id uuid primary key default gen_random_uuid(),
  withdrawal_id uuid not null unique
    references public.withdrawal_requests(id) on delete restrict,
  state text not null default 'queued'
    check (state in ('queued', 'processing', 'accepted', 'failed')),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  lease_expires_at timestamptz,
  last_error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index payout_dispatch_work_idx
  on public.payout_dispatch_jobs(state, lease_expires_at, created_at);

create or replace function public.get_market_currency_info(
  p_currency text
) returns table (code text, minor_unit smallint, enabled boolean)
language sql
stable
security definer
set search_path = ''
as $$
  select c.code, c.minor_unit, c.enabled
  from public.marketplace_currencies c
  where c.code = p_currency
$$;

create or replace function public.get_book_gateway_record(
  p_user_id uuid,
  p_book_id uuid
) returns table (
  id uuid, title text, author text, description text, category text,
  page_count integer, cover_url text, file_size bigint, file_path text,
  status text, allow_reading boolean, allow_download boolean,
  publishing_type text, price_minor bigint, currency text, created_at timestamptz,
  access_allowed boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  select b.id, b.title, b.author, b.description, b.category, b.page_count,
         b.cover_url, b.file_size, b.file_path, b.status, b.allow_reading,
         b.allow_download, b.publishing_type, b.price_minor, b.currency,
         b.created_at,
         case
           when b.publishing_type = 'free' then b.status = 'published'
           when b.publishing_type = 'paid' then exists (
             select 1
             from public.book_entitlements e
             join public.marketplace_order_items i on i.id = e.order_item_id
             join public.marketplace_orders o on o.id = i.order_id
             where e.buyer_party_id = fp.id and e.book_id = b.id
               and e.state = 'active'
               and o.state in ('paid', 'partially_refunded')
           )
           else false
         end
  from public.books b
  left join public.financial_parties fp on fp.auth_user_id = p_user_id
  where b.id = p_book_id
$$;

create or replace function public.get_paid_book_review_record(
  p_book_id uuid
) returns table (status text, paid_review_state text, file_path text)
language sql
stable
security definer
set search_path = ''
as $$
  select b.status, b.paid_review_state, b.file_path
  from public.books b
  where b.id = p_book_id and b.publishing_type = 'paid'
$$;

create or replace function public.get_account_closure_books(
  p_user_id uuid
) returns table (
  id uuid, file_path text, cover_url text, publishing_type text
)
language sql
stable
security definer
set search_path = ''
as $$
  select b.id, b.file_path, b.cover_url, b.publishing_type
  from public.books b
  where b.uploader_id = p_user_id
$$;

create table public.refund_webhook_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  provider_event_id text not null,
  refund_id uuid references public.refund_records(id) on delete restrict,
  payload_sha256 bytea not null check (octet_length(payload_sha256) = 32),
  processing_state text not null default 'received'
    check (processing_state in ('received', 'processing', 'processed', 'ignored', 'failed')),
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  failure_code text,
  unique (provider, provider_event_id)
);

create index refund_webhook_work_idx
  on public.refund_webhook_events(processing_state, received_at);

create table public.pdf_access_rate_buckets (
  user_id uuid not null references auth.users(id) on delete cascade,
  bucket_start timestamptz not null,
  request_count integer not null check (request_count > 0),
  primary key (user_id, bucket_start)
);

create table public.pdf_access_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete set null,
  book_id uuid not null references public.books(id) on delete restrict,
  action text not null check (action in ('read', 'download')),
  request_method text not null check (request_method in ('GET', 'HEAD')),
  requested_range boolean not null,
  allowed boolean not null,
  response_status integer,
  created_at timestamptz not null default now()
);

create index pdf_access_logs_book_recent_idx
  on public.pdf_access_logs(book_id, created_at desc);
create index pdf_access_logs_user_recent_idx
  on public.pdf_access_logs(user_id, created_at desc);

create table public.order_settlements (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null unique
    references public.marketplace_orders(id) on delete restrict,
  provider text not null,
  provider_settlement_ref text not null,
  currency text not null
    references public.marketplace_currencies(code) on delete restrict,
  gross_minor bigint not null check (gross_minor > 0),
  processor_fee_minor bigint not null check (processor_fee_minor >= 0),
  settled_minor bigint not null check (settled_minor >= 0),
  settled_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (provider, provider_settlement_ref, order_id),
  check (gross_minor = processor_fee_minor + settled_minor)
);

alter table public.order_settlements enable row level security;
revoke all on public.order_settlements from public, anon, authenticated, service_role;
alter table public.pdf_access_rate_buckets enable row level security;
alter table public.pdf_access_logs enable row level security;
revoke all on public.pdf_access_rate_buckets, public.pdf_access_logs
  from public, anon, authenticated, service_role;
alter table public.payout_dispatch_jobs enable row level security;
alter table public.refund_webhook_events enable row level security;
revoke all on public.payout_dispatch_jobs, public.refund_webhook_events
  from public, anon, authenticated, service_role;

create or replace function public.add_payout_destination(
  p_user_id uuid,
  p_provider text,
  p_provider_destination_ref text,
  p_currency text,
  p_bank_country text,
  p_bank_code text,
  p_bank_name text,
  p_encrypted_account_details text,
  p_masked_label text,
  p_account_name text
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_wallet_id uuid;
  v_destination_id uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  if p_provider is null or p_provider <> 'flutterwave'
     or p_provider_destination_ref is null or p_provider_destination_ref = ''
     or p_bank_country is null or p_bank_country !~ '^[A-Z]{2}$'
     or p_bank_code is null or btrim(p_bank_code) = '' or char_length(p_bank_code) > 32
     or p_bank_name is null or btrim(p_bank_name) = '' or char_length(p_bank_name) > 120
     or p_encrypted_account_details is null
     or char_length(p_encrypted_account_details) not between 32 and 4096
     or p_masked_label is null or btrim(p_masked_label) = ''
     or p_account_name is null or btrim(p_account_name) = '' then
    raise exception 'Invalid payout destination';
  end if;
  perform public.assert_market_currency_enabled(p_currency);
  select w.id into v_wallet_id
  from public.financial_parties fp
  join public.profiles p on p.id = fp.auth_user_id and p.status = 'active'
  join public.wallets w on w.party_id = fp.id and w.state = 'active'
  where fp.auth_user_id = p_user_id;
  if not found then raise exception 'Active wallet owner required'; end if;

  insert into public.payout_destinations (
    wallet_id, provider, provider_destination_ref, currency, bank_country,
    bank_code, bank_name, encrypted_account_details, masked_label,
    account_name, verification_state
  ) values (
    v_wallet_id, p_provider, p_provider_destination_ref, p_currency,
    p_bank_country, p_bank_code, p_bank_name, p_encrypted_account_details,
    p_masked_label, p_account_name, 'pending'
  ) returning id into v_destination_id;
  return v_destination_id;
end;
$$;

create or replace function public.set_payout_destination_verified(
  p_destination_id uuid,
  p_provider_destination_ref text,
  p_verified boolean
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  if p_verified is null then raise exception 'Verification result is required'; end if;
  update public.payout_destinations d
  set verification_state = case when p_verified then 'verified' else 'rejected' end,
      verified_at = case when p_verified then now() else null end
  where d.id = p_destination_id
    and d.provider_destination_ref = p_provider_destination_ref
    and d.verification_state = 'pending';
  if not found then
    if not exists (
      select 1 from public.payout_destinations d
      where d.id = p_destination_id
        and d.provider_destination_ref = p_provider_destination_ref
        and d.verification_state = case when p_verified then 'verified' else 'rejected' end
    ) then raise exception 'Payout destination cannot change verification state'; end if;
  end if;
end;
$$;

create or replace function public.disable_payout_destination(
  p_user_id uuid,
  p_destination_id uuid
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  update public.payout_destinations d
  set verification_state = 'disabled', is_default = false
  from public.wallets w, public.financial_parties fp
  where d.id = p_destination_id and d.wallet_id = w.id
    and w.party_id = fp.id and fp.auth_user_id = p_user_id
    and d.verification_state in ('pending', 'verified', 'rejected')
    and not exists (
      select 1 from public.withdrawal_requests r
      where r.destination_id = d.id
        and r.state in ('requested', 'processing', 'accepted')
    );
  if not found then raise exception 'Destination is in use or unavailable'; end if;
end;
$$;

create or replace function public.request_withdrawal(
  p_user_id uuid,
  p_destination_id uuid,
  p_amount_minor bigint,
  p_idempotency_key uuid
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_party_id uuid;
  v_wallet_id uuid;
  v_currency text;
  v_destination_wallet uuid;
  v_deposit_account uuid;
  v_author_account uuid;
  v_deposit_reserve uuid;
  v_author_reserve uuid;
  v_deposit_balance numeric;
  v_author_balance numeric;
  v_from_deposit bigint;
  v_from_author bigint;
  v_withdrawal_id uuid;
  v_existing_amount bigint;
  v_existing_destination uuid;
  v_entries jsonb;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  if p_amount_minor is null or p_amount_minor <= 0 or p_idempotency_key is null then
    raise exception 'Invalid withdrawal request';
  end if;

  select fp.id, w.id into v_party_id, v_wallet_id
  from public.financial_parties fp
  join public.profiles p on p.id = fp.auth_user_id and p.status = 'active'
  join public.wallets w on w.party_id = fp.id and w.state = 'active'
  where fp.auth_user_id = p_user_id;
  if not found then raise exception 'Active wallet owner required'; end if;
  perform pg_advisory_xact_lock(
    hashtextextended(v_wallet_id::text || ':' || p_idempotency_key::text, 0)
  );
  select r.id, r.amount_minor, r.destination_id into
    v_withdrawal_id, v_existing_amount, v_existing_destination
  from public.withdrawal_requests r
  where r.wallet_id = v_wallet_id and r.idempotency_key = p_idempotency_key;
  if found then
    if v_existing_amount <> p_amount_minor
       or v_existing_destination <> p_destination_id then
      raise exception 'Idempotency key reused with different withdrawal';
    end if;
    return v_withdrawal_id;
  end if;

  select d.currency, d.wallet_id into v_currency, v_destination_wallet
  from public.payout_destinations d
  where d.id = p_destination_id
    and d.verification_state = 'verified';
  if not found or v_destination_wallet <> v_wallet_id then
    raise exception 'Verified payout destination required';
  end if;
  perform public.assert_market_currency_enabled(v_currency);
  perform public.ensure_ledger_account_set(v_party_id, v_currency);

  select a.id into v_deposit_account
  from public.ledger_accounts a
  where a.party_id = v_party_id and a.currency = v_currency
    and a.account_code = 'deposit_available'
  for update;
  select a.id into v_author_account
  from public.ledger_accounts a
  where a.party_id = v_party_id and a.currency = v_currency
    and a.account_code = 'author_available'
  for update;
  select a.id into v_deposit_reserve
  from public.ledger_accounts a
  where a.party_id = v_party_id and a.currency = v_currency
    and a.account_code = 'deposit_withdrawal_reserve';
  select a.id into v_author_reserve
  from public.ledger_accounts a
  where a.party_id = v_party_id and a.currency = v_currency
    and a.account_code = 'author_withdrawal_reserve';

  select coalesce(sum(case when e.side = a.normal_side then e.amount_minor else -e.amount_minor end), 0)
    into v_deposit_balance
  from public.ledger_entries e
  join public.ledger_transactions t on t.id = e.transaction_id and t.state = 'posted'
  join public.ledger_accounts a on a.id = e.account_id
  where a.id = v_deposit_account;
  select coalesce(sum(case when e.side = a.normal_side then e.amount_minor else -e.amount_minor end), 0)
    into v_author_balance
  from public.ledger_entries e
  join public.ledger_transactions t on t.id = e.transaction_id and t.state = 'posted'
  join public.ledger_accounts a on a.id = e.account_id
  where a.id = v_author_account;
  if v_deposit_balance + v_author_balance < p_amount_minor then
    raise exception 'Insufficient available funds';
  end if;
  v_from_deposit := least(v_deposit_balance, p_amount_minor)::bigint;
  v_from_author := p_amount_minor - v_from_deposit;

  insert into public.withdrawal_requests (
    wallet_id, destination_id, currency, amount_minor, idempotency_key
  ) values (
    v_wallet_id, p_destination_id, v_currency, p_amount_minor, p_idempotency_key
  ) returning id into v_withdrawal_id;
  if v_from_deposit > 0 then
    insert into public.withdrawal_allocations
      (withdrawal_id, source_code, amount_minor, currency)
    values (v_withdrawal_id, 'deposit_available', v_from_deposit, v_currency);
  end if;
  if v_from_author > 0 then
    insert into public.withdrawal_allocations
      (withdrawal_id, source_code, amount_minor, currency)
    values (v_withdrawal_id, 'author_available', v_from_author, v_currency);
  end if;
  insert into public.payout_dispatch_jobs (withdrawal_id) values (v_withdrawal_id);

  v_entries := (
    case when v_from_deposit > 0 then jsonb_build_array(
      jsonb_build_object('account_id', v_deposit_account, 'side', 'debit',
        'amount_minor', v_from_deposit),
      jsonb_build_object('account_id', v_deposit_reserve, 'side', 'credit',
        'amount_minor', v_from_deposit)
    ) else '[]'::jsonb end
    ||
    case when v_from_author > 0 then jsonb_build_array(
      jsonb_build_object('account_id', v_author_account, 'side', 'debit',
        'amount_minor', v_from_author),
      jsonb_build_object('account_id', v_author_reserve, 'side', 'credit',
        'amount_minor', v_from_author)
    ) else '[]'::jsonb end
  );
  perform public.post_ledger_transaction(
    'withdrawal', v_withdrawal_id::text, 'reserve',
    'withdrawal-reserve:' || v_withdrawal_id::text, v_currency,
    'Reserve wallet funds for payout', v_entries
  );
  return v_withdrawal_id;
end;
$$;

create or replace function public.cancel_withdrawal(
  p_user_id uuid,
  p_withdrawal_id uuid
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_party_id uuid;
  v_wallet_id uuid;
  v_currency text;
  v_amount bigint;
  v_state text;
  v_from_deposit bigint;
  v_from_author bigint;
  v_deposit_account uuid;
  v_author_account uuid;
  v_deposit_reserve uuid;
  v_author_reserve uuid;
  v_entries jsonb;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  select fp.id, w.id into v_party_id, v_wallet_id
  from public.financial_parties fp
  join public.profiles p on p.id = fp.auth_user_id and p.status = 'active'
  join public.wallets w on w.party_id = fp.id
  where fp.auth_user_id = p_user_id;
  if not found then raise exception 'Active wallet owner required'; end if;

  perform 1 from public.payout_dispatch_jobs j
  where j.withdrawal_id = p_withdrawal_id and j.state = 'queued'
  for update;
  if not found then raise exception 'Withdrawal dispatch has already started'; end if;
  select r.currency, r.amount_minor, r.state into v_currency, v_amount, v_state
  from public.withdrawal_requests r
  where r.id = p_withdrawal_id and r.wallet_id = v_wallet_id
  for update;
  if not found or v_state <> 'requested' then
    raise exception 'Only a queued withdrawal may be cancelled';
  end if;
  select coalesce(sum(a.amount_minor) filter (where a.source_code = 'deposit_available'), 0),
         coalesce(sum(a.amount_minor) filter (where a.source_code = 'author_available'), 0)
  into v_from_deposit, v_from_author
  from public.withdrawal_allocations a
  where a.withdrawal_id = p_withdrawal_id;
  perform public.ensure_ledger_account_set(v_party_id, v_currency);
  select a.id into v_deposit_account from public.ledger_accounts a
  where a.party_id = v_party_id and a.currency = v_currency and a.account_code = 'deposit_available';
  select a.id into v_author_account from public.ledger_accounts a
  where a.party_id = v_party_id and a.currency = v_currency and a.account_code = 'author_available';
  select a.id into v_deposit_reserve from public.ledger_accounts a
  where a.party_id = v_party_id and a.currency = v_currency and a.account_code = 'deposit_withdrawal_reserve';
  select a.id into v_author_reserve from public.ledger_accounts a
  where a.party_id = v_party_id and a.currency = v_currency and a.account_code = 'author_withdrawal_reserve';
  v_entries := (
    case when v_from_deposit > 0 then jsonb_build_array(
      jsonb_build_object('account_id', v_deposit_reserve, 'side', 'debit', 'amount_minor', v_from_deposit),
      jsonb_build_object('account_id', v_deposit_account, 'side', 'credit', 'amount_minor', v_from_deposit)
    ) else '[]'::jsonb end
    ||
    case when v_from_author > 0 then jsonb_build_array(
      jsonb_build_object('account_id', v_author_reserve, 'side', 'debit', 'amount_minor', v_from_author),
      jsonb_build_object('account_id', v_author_account, 'side', 'credit', 'amount_minor', v_from_author)
    ) else '[]'::jsonb end
  );
  perform public.post_ledger_transaction(
    'withdrawal', p_withdrawal_id::text, 'cancel',
    'withdrawal-cancel:' || p_withdrawal_id::text, v_currency,
    'Release cancelled payout reserve', v_entries
  );
  update public.withdrawal_requests set state = 'cancelled'
  where id = p_withdrawal_id and state = 'requested';
  update public.payout_dispatch_jobs set state = 'failed',
    updated_at = now(), last_error_code = 'cancelled'
  where withdrawal_id = p_withdrawal_id and state = 'queued';
end;
$$;

create or replace function public.claim_payout_dispatch(
  p_lease_seconds integer
) returns table (
  withdrawal_id uuid, provider text, provider_destination_ref text,
  bank_code text, bank_name text, bank_country text,
  encrypted_account_details text, currency text, amount_minor bigint,
  idempotency_key uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job_id uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  if p_lease_seconds is null or p_lease_seconds not between 30 and 900 then
    raise exception 'Invalid payout dispatch lease';
  end if;
  select j.id into v_job_id
  from public.payout_dispatch_jobs j
  where j.state in ('queued', 'processing')
    and (j.lease_expires_at is null or j.lease_expires_at < now())
  order by j.created_at
  limit 1
  for update skip locked
  ;
  if not found then return; end if;

  update public.payout_dispatch_jobs j
  set state = 'processing', attempt_count = attempt_count + 1,
      lease_expires_at = now() + make_interval(secs => p_lease_seconds),
      updated_at = now()
  where j.id = v_job_id;
  update public.withdrawal_requests r
  set state = 'processing'
  from public.payout_dispatch_jobs j
  where j.id = v_job_id and r.id = j.withdrawal_id and r.state = 'requested';

  return query
  select r.id, d.provider, d.provider_destination_ref, d.bank_code,
         d.bank_name, d.bank_country, d.encrypted_account_details,
         r.currency, r.amount_minor, r.idempotency_key
  from public.payout_dispatch_jobs j
  join public.withdrawal_requests r on r.id = j.withdrawal_id
  join public.payout_destinations d on d.id = r.destination_id
  where j.id = v_job_id;
end;
$$;

create or replace function public.fail_unaccepted_payout(
  p_withdrawal_id uuid,
  p_failure_code text
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_withdrawal public.withdrawal_requests%rowtype;
  v_party_id uuid;
  v_deposit_amount bigint;
  v_author_amount bigint;
  v_deposit_reserve uuid;
  v_author_reserve uuid;
  v_deposit_available uuid;
  v_author_available uuid;
  v_entries jsonb;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  if p_failure_code is null or p_failure_code !~ '^[a-z0-9_]{1,64}$' then
    raise exception 'Invalid payout failure code';
  end if;
  perform 1 from public.payout_dispatch_jobs j
  where j.withdrawal_id = p_withdrawal_id and j.state = 'processing'
  for update;
  if not found then raise exception 'Payout dispatch is not processing'; end if;

  select r.* into v_withdrawal from public.withdrawal_requests r
  where r.id = p_withdrawal_id and r.provider_transfer_ref is null
    and r.state = 'processing'
  for update;
  if not found then raise exception 'Payout was accepted or is unavailable'; end if;
  select w.party_id into v_party_id
  from public.wallets w where w.id = v_withdrawal.wallet_id;
  select coalesce(sum(a.amount_minor) filter (where a.source_code = 'deposit_available'), 0),
         coalesce(sum(a.amount_minor) filter (where a.source_code = 'author_available'), 0)
  into v_deposit_amount, v_author_amount
  from public.withdrawal_allocations a
  where a.withdrawal_id = v_withdrawal.id;
  perform public.ensure_ledger_account_set(v_party_id, v_withdrawal.currency);

  select a.id into v_deposit_reserve from public.ledger_accounts a
  where a.party_id = v_party_id and a.currency = v_withdrawal.currency
    and a.account_code = 'deposit_withdrawal_reserve';
  select a.id into v_author_reserve from public.ledger_accounts a
  where a.party_id = v_party_id and a.currency = v_withdrawal.currency
    and a.account_code = 'author_withdrawal_reserve';
  select a.id into v_deposit_available from public.ledger_accounts a
  where a.party_id = v_party_id and a.currency = v_withdrawal.currency
    and a.account_code = 'deposit_available';
  select a.id into v_author_available from public.ledger_accounts a
  where a.party_id = v_party_id and a.currency = v_withdrawal.currency
    and a.account_code = 'author_available';
  v_entries := (
    case when v_deposit_amount > 0 then jsonb_build_array(
      jsonb_build_object('account_id', v_deposit_reserve, 'side', 'debit',
        'amount_minor', v_deposit_amount),
      jsonb_build_object('account_id', v_deposit_available, 'side', 'credit',
        'amount_minor', v_deposit_amount)
    ) else '[]'::jsonb end
    ||
    case when v_author_amount > 0 then jsonb_build_array(
      jsonb_build_object('account_id', v_author_reserve, 'side', 'debit',
        'amount_minor', v_author_amount),
      jsonb_build_object('account_id', v_author_available, 'side', 'credit',
        'amount_minor', v_author_amount)
    ) else '[]'::jsonb end
  );
  perform public.post_ledger_transaction(
    'withdrawal', v_withdrawal.id::text, 'dispatch_failure',
    'withdrawal-dispatch-failure:' || v_withdrawal.id::text,
    v_withdrawal.currency, 'Release reserve after provider rejected payout',
    v_entries
  );
  update public.withdrawal_requests
  set state = 'failed', processed_at = now(), failure_code = p_failure_code
  where id = v_withdrawal.id;
  update public.payout_dispatch_jobs
  set state = 'failed', lease_expires_at = null, updated_at = now(),
      last_error_code = p_failure_code
  where withdrawal_id = v_withdrawal.id;
end;
$$;

create or replace function public.attach_payout_provider_transfer(
  p_withdrawal_id uuid,
  p_provider text,
  p_provider_transfer_ref text,
  p_provider_state text,
  p_provider_state_version bigint
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  if p_provider <> 'flutterwave' or p_provider_transfer_ref is null
     or p_provider_transfer_ref = ''
     or p_provider_state is null
     or p_provider_state not in ('accepted', 'processing', 'paid', 'failed')
     or p_provider_state_version is null or p_provider_state_version < 0 then
    raise exception 'Invalid provider transfer state';
  end if;
  update public.withdrawal_requests r
  set provider = p_provider,
      provider_transfer_ref = p_provider_transfer_ref
  where r.id = p_withdrawal_id and r.state = 'processing'
    and r.provider_transfer_ref is null;
  if not found then
    if not exists (
      select 1 from public.withdrawal_requests r
      where r.id = p_withdrawal_id and r.provider = p_provider
        and r.provider_transfer_ref = p_provider_transfer_ref
    ) then raise exception 'Withdrawal cannot accept this provider transfer'; end if;
  end if;
  update public.payout_dispatch_jobs j
  set state = 'accepted', lease_expires_at = null, updated_at = now()
  where j.withdrawal_id = p_withdrawal_id and j.state = 'processing';
end;
$$;

create or replace function public.finalize_flutterwave_payout(
  p_provider_event_id text,
  p_event_type text,
  p_provider_transfer_ref text,
  p_provider_reference text,
  p_provider_state text,
  p_provider_state_version bigint,
  p_amount_minor bigint,
  p_currency text,
  p_payload_sha256 bytea
) returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_id uuid;
  v_existing_hash bytea;
  v_withdrawal public.withdrawal_requests%rowtype;
  v_party_id uuid;
  v_deposit_amount bigint;
  v_author_amount bigint;
  v_deposit_reserve uuid;
  v_author_reserve uuid;
  v_deposit_available uuid;
  v_author_available uuid;
  v_deposit_clearing uuid;
  v_author_clearing uuid;
  v_processor_cash uuid;
  v_entries jsonb;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  if p_provider_event_id is null or p_provider_event_id = ''
     or p_event_type is null or p_event_type = ''
     or p_provider_transfer_ref is null or p_provider_transfer_ref = ''
     or p_provider_reference is null or p_provider_reference = ''
     or p_provider_state is null
     or p_provider_state not in ('accepted', 'processing', 'paid', 'failed')
     or p_provider_state_version is null or p_provider_state_version < 0
     or p_amount_minor is null or p_amount_minor <= 0
     or p_currency is null or p_currency !~ '^[A-Z]{3}$'
     or p_payload_sha256 is null or octet_length(p_payload_sha256) <> 32 then
    raise exception 'Invalid verified payout event';
  end if;

  insert into public.payout_webhook_events (
    provider, provider_event_id, provider_transfer_ref, event_type,
    provider_state_version, payload_sha256, processing_state
  ) values (
    'flutterwave', p_provider_event_id, p_provider_transfer_ref, p_event_type,
    p_provider_state_version, p_payload_sha256, 'processing'
  )
  on conflict (provider, provider_event_id) do nothing
  returning id into v_event_id;
  if v_event_id is null then
    select e.id, e.payload_sha256 into v_event_id, v_existing_hash
    from public.payout_webhook_events e
    where e.provider = 'flutterwave' and e.provider_event_id = p_provider_event_id
    for update;
    if v_existing_hash <> p_payload_sha256 then
      update public.payout_webhook_events
      set processing_state = 'failed', processed_at = now(),
          failure_code = 'event_payload_conflict'
      where id = v_event_id;
      return 'mismatch';
    end if;
    if exists (
      select 1 from public.payout_webhook_events e
      where e.id = v_event_id and e.processing_state = 'processed'
    ) then return 'duplicate'; end if;
    update public.payout_webhook_events
    set processing_state = 'processing', failure_code = null
    where id = v_event_id;
  end if;

  select r.* into v_withdrawal
  from public.withdrawal_requests r
  where r.provider = 'flutterwave'
    and r.provider_transfer_ref = p_provider_transfer_ref
  for update;
  if not found then
    update public.payout_webhook_events
    set processing_state = 'failed', processed_at = now(),
        failure_code = 'unknown_transfer'
    where id = v_event_id;
    return 'unknown';
  end if;
  update public.payout_webhook_events
  set withdrawal_id = v_withdrawal.id
  where id = v_event_id;

  if v_withdrawal.amount_minor <> p_amount_minor
     or v_withdrawal.currency <> p_currency
     or p_provider_reference <> ('ELW-' || v_withdrawal.id::text) then
    update public.payout_webhook_events
    set processing_state = 'failed', processed_at = now(),
        failure_code = 'transfer_mismatch'
    where id = v_event_id;
    return 'mismatch';
  end if;
  if v_withdrawal.provider_state_version is not null
     and p_provider_state_version <= v_withdrawal.provider_state_version then
    update public.payout_webhook_events
    set processing_state = 'ignored', processed_at = now(),
        failure_code = 'stale_provider_version'
    where id = v_event_id;
    return 'stale';
  end if;

  select w.party_id into v_party_id
  from public.wallets w where w.id = v_withdrawal.wallet_id;
  select coalesce(sum(a.amount_minor) filter (where a.source_code = 'deposit_available'), 0),
         coalesce(sum(a.amount_minor) filter (where a.source_code = 'author_available'), 0)
  into v_deposit_amount, v_author_amount
  from public.withdrawal_allocations a
  where a.withdrawal_id = v_withdrawal.id;
  perform public.ensure_ledger_account_set(v_party_id, v_withdrawal.currency);

  select a.id into v_deposit_available from public.ledger_accounts a
  where a.party_id = v_party_id and a.currency = v_withdrawal.currency
    and a.account_code = 'deposit_available';
  select a.id into v_author_available from public.ledger_accounts a
  where a.party_id = v_party_id and a.currency = v_withdrawal.currency
    and a.account_code = 'author_available';
  select a.id into v_deposit_reserve from public.ledger_accounts a
  where a.party_id = v_party_id and a.currency = v_withdrawal.currency
    and a.account_code = 'deposit_withdrawal_reserve';
  select a.id into v_author_reserve from public.ledger_accounts a
  where a.party_id = v_party_id and a.currency = v_withdrawal.currency
    and a.account_code = 'author_withdrawal_reserve';
  select a.id into v_deposit_clearing from public.ledger_accounts a
  where a.party_id is null and a.currency = v_withdrawal.currency
    and a.account_code = 'payout_clearing_deposit';
  select a.id into v_author_clearing from public.ledger_accounts a
  where a.party_id is null and a.currency = v_withdrawal.currency
    and a.account_code = 'payout_clearing_author';
  select a.id into v_processor_cash from public.ledger_accounts a
  where a.party_id is null and a.currency = v_withdrawal.currency
    and a.account_code = 'processor_cash';

  if p_provider_state in ('accepted', 'processing') then
    if v_withdrawal.state in ('requested', 'processing') then
      v_entries := (
        case when v_deposit_amount > 0 then jsonb_build_array(
          jsonb_build_object('account_id', v_deposit_reserve, 'side', 'debit',
            'amount_minor', v_deposit_amount),
          jsonb_build_object('account_id', v_deposit_clearing, 'side', 'credit',
            'amount_minor', v_deposit_amount)
        ) else '[]'::jsonb end
        ||
        case when v_author_amount > 0 then jsonb_build_array(
          jsonb_build_object('account_id', v_author_reserve, 'side', 'debit',
            'amount_minor', v_author_amount),
          jsonb_build_object('account_id', v_author_clearing, 'side', 'credit',
            'amount_minor', v_author_amount)
        ) else '[]'::jsonb end
      );
      perform public.post_ledger_transaction(
        'withdrawal', v_withdrawal.id::text, 'provider_accept',
        'withdrawal-accept:' || v_withdrawal.id::text, v_withdrawal.currency,
        'Transfer wallet reserve to payout clearing', v_entries
      );
    elsif v_withdrawal.state not in ('accepted') then
      update public.payout_webhook_events
      set processing_state = 'ignored', processed_at = now(),
          failure_code = 'terminal_withdrawal_state'
      where id = v_event_id;
      return 'ignored';
    end if;
    update public.withdrawal_requests
    set state = 'accepted', accepted_at = coalesce(accepted_at, now()),
        provider_state_version = p_provider_state_version
    where id = v_withdrawal.id;
    update public.payout_dispatch_jobs set state = 'accepted',
      lease_expires_at = null, updated_at = now()
    where withdrawal_id = v_withdrawal.id;
  elsif p_provider_state = 'paid' then
    if v_withdrawal.state in ('requested', 'processing') then
      v_entries := (
        case when v_deposit_amount > 0 then jsonb_build_array(
          jsonb_build_object('account_id', v_deposit_reserve, 'side', 'debit',
            'amount_minor', v_deposit_amount),
          jsonb_build_object('account_id', v_deposit_clearing, 'side', 'credit',
            'amount_minor', v_deposit_amount)
        ) else '[]'::jsonb end
        ||
        case when v_author_amount > 0 then jsonb_build_array(
          jsonb_build_object('account_id', v_author_reserve, 'side', 'debit',
            'amount_minor', v_author_amount),
          jsonb_build_object('account_id', v_author_clearing, 'side', 'credit',
            'amount_minor', v_author_amount)
        ) else '[]'::jsonb end
      );
      perform public.post_ledger_transaction(
        'withdrawal', v_withdrawal.id::text, 'provider_accept',
        'withdrawal-accept:' || v_withdrawal.id::text, v_withdrawal.currency,
        'Transfer wallet reserve to payout clearing', v_entries
      );
    elsif v_withdrawal.state <> 'accepted' then
      update public.payout_webhook_events
      set processing_state = 'ignored', processed_at = now(),
          failure_code = 'terminal_withdrawal_state'
      where id = v_event_id;
      return 'ignored';
    end if;
    v_entries := (
      case when v_deposit_amount > 0 then jsonb_build_array(
        jsonb_build_object('account_id', v_deposit_clearing, 'side', 'debit',
          'amount_minor', v_deposit_amount)
      ) else '[]'::jsonb end
      ||
      case when v_author_amount > 0 then jsonb_build_array(
        jsonb_build_object('account_id', v_author_clearing, 'side', 'debit',
          'amount_minor', v_author_amount)
      ) else '[]'::jsonb end
      ||
      jsonb_build_array(jsonb_build_object('account_id', v_processor_cash,
        'side', 'credit', 'amount_minor', v_withdrawal.amount_minor))
    );
    perform public.post_ledger_transaction(
      'withdrawal', v_withdrawal.id::text, 'paid',
      'withdrawal-paid:' || v_withdrawal.id::text, v_withdrawal.currency,
      'Confirm provider payout', v_entries
    );
    update public.withdrawal_requests
    set state = 'paid', processed_at = now(),
        provider_state_version = p_provider_state_version,
        accepted_at = coalesce(accepted_at, now())
    where id = v_withdrawal.id;
    update public.payout_dispatch_jobs set state = 'accepted',
      lease_expires_at = null, updated_at = now()
    where withdrawal_id = v_withdrawal.id;
  else
    if v_withdrawal.state in ('requested', 'processing') then
      v_entries := (
        case when v_deposit_amount > 0 then jsonb_build_array(
          jsonb_build_object('account_id', v_deposit_reserve, 'side', 'debit',
            'amount_minor', v_deposit_amount),
          jsonb_build_object('account_id', v_deposit_available, 'side', 'credit',
            'amount_minor', v_deposit_amount)
        ) else '[]'::jsonb end
        ||
        case when v_author_amount > 0 then jsonb_build_array(
          jsonb_build_object('account_id', v_author_reserve, 'side', 'debit',
            'amount_minor', v_author_amount),
          jsonb_build_object('account_id', v_author_available, 'side', 'credit',
            'amount_minor', v_author_amount)
        ) else '[]'::jsonb end
      );
    elsif v_withdrawal.state = 'accepted' then
      v_entries := (
        case when v_deposit_amount > 0 then jsonb_build_array(
          jsonb_build_object('account_id', v_deposit_clearing, 'side', 'debit',
            'amount_minor', v_deposit_amount),
          jsonb_build_object('account_id', v_deposit_reserve, 'side', 'credit',
            'amount_minor', v_deposit_amount)
        ) else '[]'::jsonb end
        ||
        case when v_author_amount > 0 then jsonb_build_array(
          jsonb_build_object('account_id', v_author_clearing, 'side', 'debit',
            'amount_minor', v_author_amount),
          jsonb_build_object('account_id', v_author_reserve, 'side', 'credit',
            'amount_minor', v_author_amount)
        ) else '[]'::jsonb end
      );
      perform public.post_ledger_transaction(
        'withdrawal', v_withdrawal.id::text, 'failed_after_accept',
        'withdrawal-failed-after-accept:' || v_withdrawal.id::text,
        v_withdrawal.currency, 'Reverse failed provider payout acceptance', v_entries
      );
      v_entries := (
        case when v_deposit_amount > 0 then jsonb_build_array(
          jsonb_build_object('account_id', v_deposit_reserve, 'side', 'debit',
            'amount_minor', v_deposit_amount),
          jsonb_build_object('account_id', v_deposit_available, 'side', 'credit',
            'amount_minor', v_deposit_amount)
        ) else '[]'::jsonb end
        ||
        case when v_author_amount > 0 then jsonb_build_array(
          jsonb_build_object('account_id', v_author_reserve, 'side', 'debit',
            'amount_minor', v_author_amount),
          jsonb_build_object('account_id', v_author_available, 'side', 'credit',
            'amount_minor', v_author_amount)
        ) else '[]'::jsonb end
      );
    else
      update public.payout_webhook_events
      set processing_state = 'ignored', processed_at = now(),
          failure_code = 'terminal_withdrawal_state'
      where id = v_event_id;
      return 'ignored';
    end if;
    perform public.post_ledger_transaction(
      'withdrawal', v_withdrawal.id::text, 'failure_release',
      'withdrawal-failure-release:' || v_withdrawal.id::text,
      v_withdrawal.currency, 'Release funds after failed provider payout', v_entries
    );
    update public.withdrawal_requests
    set state = 'failed', processed_at = now(),
        provider_state_version = p_provider_state_version,
        failure_code = 'provider_transfer_failed'
    where id = v_withdrawal.id;
    update public.payout_dispatch_jobs set state = 'failed',
      lease_expires_at = null, updated_at = now(),
      last_error_code = 'provider_transfer_failed'
    where withdrawal_id = v_withdrawal.id;
  end if;

  update public.payout_webhook_events
  set processing_state = 'processed', processed_at = now()
  where id = v_event_id;
  return p_provider_state;
end;
$$;

create or replace function public.post_order_settlement(
  p_actor_id uuid,
  p_order_id uuid,
  p_provider_settlement_ref text,
  p_processor_fee_minor bigint,
  p_settled_at timestamptz
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.marketplace_orders%rowtype;
  v_item public.marketplace_order_items%rowtype;
  v_settlement_id uuid;
  v_existing public.order_settlements%rowtype;
  v_net bigint;
  v_cash_account uuid;
  v_fee_account uuid;
  v_clearing_account uuid;
  v_author_unsettled uuid;
  v_author_available uuid;
  v_entries jsonb;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     or not exists (
       select 1 from public.user_roles r
       join public.profiles p on p.id = r.user_id and p.status = 'active'
       where r.user_id = p_actor_id and r.role = 'admin'
     ) then
    raise exception 'Active administrator required' using errcode = '42501';
  end if;
  if p_provider_settlement_ref is null or p_provider_settlement_ref = ''
     or p_processor_fee_minor is null or p_processor_fee_minor < 0
     or p_settled_at is null then
    raise exception 'Invalid settlement details';
  end if;

  select o.* into v_order from public.marketplace_orders o
  where o.id = p_order_id for update;
  if not found or v_order.state <> 'paid' or v_order.funding_source <> 'external'
     or v_order.provider <> 'flutterwave' then
    raise exception 'Only paid external orders can be settled';
  end if;
  select i.* into v_item from public.marketplace_order_items i
  where i.order_id = v_order.id;
  if not found then raise exception 'Order item is missing'; end if;
  if exists (
    select 1 from public.refund_records r
    where r.order_item_id = v_item.id and r.state <> 'failed'
  ) then raise exception 'Refunded orders require settlement reconciliation'; end if;
  if exists (
    select 1 from public.order_settlements s where s.order_id = v_order.id
  ) then
    select s.* into v_existing from public.order_settlements s
    where s.order_id = v_order.id;
    if v_existing.provider_settlement_ref = p_provider_settlement_ref
       and v_existing.processor_fee_minor = p_processor_fee_minor then
      return v_existing.id;
    end if;
    raise exception 'Order has a conflicting settlement record';
  end if;
  if p_processor_fee_minor >= v_order.total_minor then
    raise exception 'Processor fee must be less than captured amount';
  end if;
  v_net := v_order.total_minor - p_processor_fee_minor;

  perform public.ensure_ledger_account_set(v_item.seller_party_id, v_order.currency);
  select a.id into v_cash_account from public.ledger_accounts a
  where a.party_id is null and a.currency = v_order.currency
    and a.account_code = 'processor_cash';
  select a.id into v_fee_account from public.ledger_accounts a
  where a.party_id is null and a.currency = v_order.currency
    and a.account_code = 'processor_fee';
  select a.id into v_clearing_account from public.ledger_accounts a
  where a.party_id is null and a.currency = v_order.currency
    and a.account_code = 'processor_clearing';
  select a.id into v_author_unsettled from public.ledger_accounts a
  where a.party_id = v_item.seller_party_id and a.currency = v_order.currency
    and a.account_code = 'author_unsettled';
  select a.id into v_author_available from public.ledger_accounts a
  where a.party_id = v_item.seller_party_id and a.currency = v_order.currency
    and a.account_code = 'author_available';

  insert into public.order_settlements (
    order_id, provider, provider_settlement_ref, currency, gross_minor,
    processor_fee_minor, settled_minor, settled_at
  ) values (
    v_order.id, 'flutterwave', p_provider_settlement_ref, v_order.currency,
    v_order.total_minor, p_processor_fee_minor, v_net, p_settled_at
  ) returning id into v_settlement_id;

  v_entries := jsonb_build_array(
    jsonb_build_object('account_id', v_cash_account, 'side', 'debit',
      'amount_minor', v_net),
    jsonb_build_object('account_id', v_clearing_account, 'side', 'credit',
      'amount_minor', v_order.total_minor),
    jsonb_build_object('account_id', v_author_unsettled, 'side', 'debit',
      'amount_minor', v_item.author_earning_minor),
    jsonb_build_object('account_id', v_author_available, 'side', 'credit',
      'amount_minor', v_item.author_earning_minor)
  );
  if p_processor_fee_minor > 0 then
    v_entries := v_entries || jsonb_build_array(jsonb_build_object(
      'account_id', v_fee_account, 'side', 'debit',
      'amount_minor', p_processor_fee_minor
    ));
  end if;
  perform public.post_ledger_transaction(
    'order_settlement', v_order.id::text, 'settle',
    'order-settle:' || v_order.id::text, v_order.currency,
    'Clear provider settlement and release author earnings', v_entries
  );
  return v_settlement_id;
end;
$$;

create or replace function public.close_marketplace_account(
  p_user_id uuid
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  update public.profiles p
  set status = 'deactivated'
  where p.id = p_user_id and p.status in ('active', 'deactivated');
  if not found then raise exception 'Account profile is unavailable'; end if;

  update public.books b
  set status = 'removed',
      paid_review_state = case
        when b.publishing_type = 'paid' then 'unpublished'
        else b.paid_review_state
      end,
      unpublished_at = coalesce(b.unpublished_at, now()),
      unpublish_reason = coalesce(b.unpublish_reason, 'account_closed')
  where b.uploader_id = p_user_id and b.status <> 'removed';
end;
$$;

create or replace function public.record_pdf_access_attempt(
  p_user_id uuid,
  p_book_id uuid,
  p_action text,
  p_request_method text,
  p_requested_range boolean
) returns table (access_log_id uuid, allowed boolean)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_bucket timestamptz := date_trunc('minute', clock_timestamp());
  v_count integer;
  v_log_id uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  if p_user_id is null or p_book_id is null
     or p_action is null or p_action not in ('read', 'download')
     or p_request_method is null or p_request_method not in ('GET', 'HEAD')
     or p_requested_range is null then
    raise exception 'Invalid PDF access event';
  end if;

  insert into public.pdf_access_rate_buckets (user_id, bucket_start, request_count)
  values (p_user_id, v_bucket, 1)
  on conflict (user_id, bucket_start) do update
  set request_count = public.pdf_access_rate_buckets.request_count + 1
  where public.pdf_access_rate_buckets.request_count < 300
  returning request_count into v_count;

  insert into public.pdf_access_logs (
    user_id, book_id, action, request_method, requested_range, allowed
  ) values (
    p_user_id, p_book_id, p_action, p_request_method, p_requested_range,
    v_count is not null
  ) returning id into v_log_id;
  return query select v_log_id, v_count is not null;
end;
$$;

create or replace function public.record_pdf_access_result(
  p_access_log_id uuid,
  p_response_status integer
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  if p_access_log_id is null or p_response_status is null
     or p_response_status < 100 or p_response_status > 599 then
    raise exception 'Invalid PDF response log';
  end if;
  update public.pdf_access_logs l
  set response_status = p_response_status
  where l.id = p_access_log_id and l.response_status is null;
  if not found then raise exception 'PDF access log is missing or already completed'; end if;
end;
$$;

revoke all on function public.add_payout_destination(uuid, text, text, text, text, text, text, text, text, text)
  from public, anon, authenticated;
revoke all on function public.set_payout_destination_verified(uuid, text, boolean)
  from public, anon, authenticated;
revoke all on function public.disable_payout_destination(uuid, uuid)
  from public, anon, authenticated;
revoke all on function public.request_withdrawal(uuid, uuid, bigint, uuid)
  from public, anon, authenticated;
revoke all on function public.cancel_withdrawal(uuid, uuid)
  from public, anon, authenticated;
revoke all on function public.fail_unaccepted_payout(uuid, text)
  from public, anon, authenticated;
revoke all on function public.claim_payout_dispatch(integer)
  from public, anon, authenticated;
revoke all on function public.attach_payout_provider_transfer(uuid, text, text, text, bigint)
  from public, anon, authenticated;
revoke all on function public.finalize_flutterwave_payout(text, text, text, text, text, bigint, bigint, text, bytea)
  from public, anon, authenticated;
revoke all on function public.post_order_settlement(uuid, uuid, text, bigint, timestamptz)
  from public, anon, authenticated;
revoke all on function public.close_marketplace_account(uuid)
  from public, anon, authenticated;
revoke all on function public.record_pdf_access_attempt(uuid, uuid, text, text, boolean)
  from public, anon, authenticated;
revoke all on function public.record_pdf_access_result(uuid, integer)
  from public, anon, authenticated;
revoke all on function public.get_market_currency_info(text)
  from public, anon, authenticated;
revoke all on function public.get_book_gateway_record(uuid, uuid)
  from public, anon, authenticated;
revoke all on function public.get_paid_book_review_record(uuid)
  from public, anon, authenticated;
revoke all on function public.get_account_closure_books(uuid)
  from public, anon, authenticated;

grant execute on function public.add_payout_destination(uuid, text, text, text, text, text, text, text, text, text),
  public.set_payout_destination_verified(uuid, text, boolean),
  public.disable_payout_destination(uuid, uuid),
  public.request_withdrawal(uuid, uuid, bigint, uuid),
  public.cancel_withdrawal(uuid, uuid),
  public.fail_unaccepted_payout(uuid, text),
  public.claim_payout_dispatch(integer),
  public.attach_payout_provider_transfer(uuid, text, text, text, bigint),
  public.finalize_flutterwave_payout(text, text, text, text, text, bigint, bigint, text, bytea),
  public.post_order_settlement(uuid, uuid, text, bigint, timestamptz),
  public.close_marketplace_account(uuid),
  public.record_pdf_access_attempt(uuid, uuid, text, text, boolean),
  public.record_pdf_access_result(uuid, integer),
  public.get_market_currency_info(text),
  public.get_book_gateway_record(uuid, uuid),
  public.get_paid_book_review_record(uuid),
  public.get_account_closure_books(uuid)
  to service_role;

commit;
