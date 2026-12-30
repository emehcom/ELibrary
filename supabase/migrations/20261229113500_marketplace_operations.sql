begin;

create or replace function public.assert_market_currency_enabled(p_currency text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_enabled boolean;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  select c.enabled into v_enabled
  from public.marketplace_currencies c
  where c.code = p_currency
  for share;
  if not found or v_enabled is distinct from true then
    raise exception 'Currency is unavailable';
  end if;
end;
$$;

create or replace function public.ensure_ledger_account_set(
  p_party_id uuid,
  p_currency text
) returns table (account_code text, account_id uuid)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  if p_currency is null or not exists (
    select 1 from public.marketplace_currencies c where c.code = p_currency
  ) then
    raise exception 'Currency is unavailable';
  end if;
  if not exists (select 1 from public.wallets w where w.party_id = p_party_id) then
    raise exception 'Financial wallet does not exist';
  end if;

  insert into public.ledger_accounts (party_id, currency, account_code, normal_side)
  values
    (p_party_id, p_currency, 'deposit_available', 'credit'),
    (p_party_id, p_currency, 'author_available', 'credit'),
    (p_party_id, p_currency, 'author_unsettled', 'credit'),
    (p_party_id, p_currency, 'deposit_withdrawal_reserve', 'credit'),
    (p_party_id, p_currency, 'author_withdrawal_reserve', 'credit'),
    (p_party_id, p_currency, 'deposit_recovery_receivable', 'debit'),
    (p_party_id, p_currency, 'author_recovery_receivable', 'debit')
  on conflict (party_id, currency, account_code)
    where party_id is not null do nothing;

  insert into public.ledger_accounts (party_id, currency, account_code, normal_side)
  values
    (null, p_currency, 'platform_commission', 'credit'),
    (null, p_currency, 'processor_clearing', 'debit'),
    (null, p_currency, 'processor_cash', 'debit'),
    (null, p_currency, 'processor_payable', 'credit'),
    (null, p_currency, 'processor_fee', 'debit'),
    (null, p_currency, 'chargeback_fee', 'debit'),
    (null, p_currency, 'payout_clearing_deposit', 'credit'),
    (null, p_currency, 'payout_clearing_author', 'credit')
  on conflict (currency, account_code)
    where party_id is null do nothing;

  return query
  select a.account_code, a.id
  from public.ledger_accounts a
  where a.currency = p_currency
    and (a.party_id = p_party_id or a.party_id is null)
  order by a.account_code;
end;
$$;

create or replace function public.guard_ledger_transaction_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.state <> 'draft'
     or new.state <> 'posted'
     or new.id <> old.id
     or new.source_type <> old.source_type
     or new.source_id <> old.source_id
     or new.posting_kind <> old.posting_kind
     or new.idempotency_key <> old.idempotency_key
     or new.payload_canonical <> old.payload_canonical
     or new.currency <> old.currency
     or new.description <> old.description
     or new.created_by <> old.created_by
     or new.created_at <> old.created_at
     or new.posted_at is null then
    raise exception 'Only a draft-to-posted transition is allowed';
  end if;
  return new;
end;
$$;

create trigger ledger_tx_update_guard
before update on public.ledger_transactions
for each row execute function public.guard_ledger_transaction_update();

create or replace function public.reject_ledger_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  raise exception 'Ledger rows are immutable; post a compensating transaction';
end;
$$;

create trigger ledger_tx_no_delete
before delete on public.ledger_transactions
for each row execute function public.reject_ledger_mutation();

create or replace function public.guard_ledger_entry_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state text;
begin
  select t.state into v_state
  from public.ledger_transactions t
  where t.id = new.transaction_id
  for update;
  if v_state is distinct from 'draft' then
    raise exception 'Entries may only be added to a draft transaction';
  end if;
  return new;
end;
$$;

create trigger ledger_entry_insert_guard
before insert on public.ledger_entries
for each row execute function public.guard_ledger_entry_insert();

create trigger ledger_entries_no_update_delete
before update or delete on public.ledger_entries
for each row execute function public.reject_ledger_mutation();

create or replace function public.assert_posted_ledger_balanced()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state text;
  v_currency text;
  v_posted_at timestamptz;
  v_count bigint;
  v_debits numeric;
  v_credits numeric;
begin
  select t.state, t.currency, t.posted_at
  into v_state, v_currency, v_posted_at
  from public.ledger_transactions t
  where t.id = new.id;

  select count(*),
         coalesce(sum(e.amount_minor) filter (where e.side = 'debit'), 0),
         coalesce(sum(e.amount_minor) filter (where e.side = 'credit'), 0)
  into v_count, v_debits, v_credits
  from public.ledger_entries e
  where e.transaction_id = new.id and e.currency = v_currency;

  if v_state is distinct from 'posted'
     or v_posted_at is null
     or v_count < 2
     or v_debits = 0
     or v_credits = 0
     or v_debits <> v_credits then
    raise exception 'Posted transaction must have at least two balanced entries';
  end if;
  return null;
end;
$$;

create constraint trigger ledger_balanced_at_commit
after insert or update on public.ledger_transactions
deferrable initially deferred
for each row execute function public.assert_posted_ledger_balanced();

create or replace function public.post_ledger_transaction(
  p_source_type text,
  p_source_id text,
  p_posting_kind text,
  p_idempotency_key text,
  p_currency text,
  p_description text,
  p_entries jsonb
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_existing public.ledger_transactions%rowtype;
  v_count integer;
  v_debits numeric;
  v_credits numeric;
  v_account record;
  v_current_balance numeric;
  v_delta numeric;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  if p_source_type is null or p_source_type = ''
     or p_source_id is null or p_source_id = ''
     or p_posting_kind is null or p_posting_kind = ''
     or p_idempotency_key is null or p_idempotency_key = ''
     or p_currency is null or p_currency !~ '^[A-Z]{3}$'
     or p_description is null or p_description = ''
     or p_entries is null
     or jsonb_typeof(p_entries) is distinct from 'array'
     or jsonb_array_length(p_entries) < 2 then
    raise exception 'Invalid ledger posting request';
  end if;

  perform pg_advisory_xact_lock(
    hashtextextended(
      p_source_type || ':' || p_source_id || ':' || p_posting_kind, 0
    )
  );

  select * into v_existing
  from public.ledger_transactions
  where idempotency_key = p_idempotency_key;
  if found then
    if v_existing.source_type <> p_source_type
       or v_existing.source_id <> p_source_id
       or v_existing.posting_kind <> p_posting_kind
       or v_existing.currency <> p_currency
       or v_existing.payload_canonical <> p_entries
       or v_existing.state <> 'posted' then
      raise exception 'Idempotency key reused with different posting';
    end if;
    return v_existing.id;
  end if;

  select * into v_existing
  from public.ledger_transactions
  where source_type = p_source_type
    and source_id = p_source_id
    and posting_kind = p_posting_kind;
  if found then
    if v_existing.idempotency_key <> p_idempotency_key
       or v_existing.payload_canonical <> p_entries
       or v_existing.state <> 'posted' then
      raise exception 'Source already has a different financial posting';
    end if;
    return v_existing.id;
  end if;

  select count(*),
         coalesce(sum(x.amount_minor) filter (where x.side = 'debit'), 0),
         coalesce(sum(x.amount_minor) filter (where x.side = 'credit'), 0)
  into v_count, v_debits, v_credits
  from jsonb_to_recordset(p_entries)
    as x(account_id uuid, side text, amount_minor bigint);

  if v_count < 2 or v_debits = 0 or v_credits = 0 or v_debits <> v_credits
     or exists (
       select 1
       from jsonb_to_recordset(p_entries)
         as x(account_id uuid, side text, amount_minor bigint)
       where x.account_id is null
          or x.side is null
          or x.side not in ('debit', 'credit')
          or x.amount_minor is null
          or x.amount_minor <= 0
     ) then
    raise exception 'Entries must be valid and balance in one currency';
  end if;

  for v_account in
    select a.id, a.normal_side
    from public.ledger_accounts a
    join (
      select distinct x.account_id
      from jsonb_to_recordset(p_entries)
        as x(account_id uuid, side text, amount_minor bigint)
    ) requested on requested.account_id = a.id
    order by a.id
    for update of a
  loop
    select coalesce(sum(
      case when e.side = a.normal_side
        then e.amount_minor else -e.amount_minor end
    ), 0)
    into v_current_balance
    from public.ledger_entries e
    join public.ledger_transactions t on t.id = e.transaction_id
    join public.ledger_accounts a on a.id = e.account_id
    where e.account_id = v_account.id and t.state = 'posted';

    select coalesce(sum(
      case when x.side = v_account.normal_side
        then x.amount_minor else -x.amount_minor end
    ), 0)
    into v_delta
    from jsonb_to_recordset(p_entries)
      as x(account_id uuid, side text, amount_minor bigint)
    where x.account_id = v_account.id;

    if v_current_balance + v_delta < 0 then
      raise exception 'Posting would create a negative account balance';
    end if;
  end loop;

  insert into public.ledger_transactions (
    source_type, source_id, posting_kind, idempotency_key,
    payload_canonical, currency, state, description, created_by
  ) values (
    p_source_type, p_source_id, p_posting_kind, p_idempotency_key,
    p_entries, p_currency, 'draft', p_description, auth.role()
  ) returning id into v_id;

  insert into public.ledger_entries (
    transaction_id, account_id, currency, side, amount_minor
  )
  select v_id, x.account_id, p_currency, x.side, x.amount_minor
  from jsonb_to_recordset(p_entries)
    as x(account_id uuid, side text, amount_minor bigint);

  update public.ledger_transactions
  set state = 'posted', posted_at = now()
  where id = v_id;
  return v_id;
end;
$$;

create or replace function public.validate_order_item_snapshot()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_book public.books%rowtype;
  v_order_created_at timestamptz;
  v_rule_currency text;
  v_rule_bps integer;
  v_rule_from timestamptz;
  v_rule_until timestamptz;
  v_fee bigint;
begin
  select b.* into v_book
  from public.books b where b.id = new.book_id for share;
  if not found then raise exception 'Book does not exist'; end if;

  select o.created_at into v_order_created_at
  from public.marketplace_orders o where o.id = new.order_id;
  if not found then raise exception 'Order does not exist'; end if;

  select r.currency, r.platform_bps, r.effective_from, r.effective_until
  into v_rule_currency, v_rule_bps, v_rule_from, v_rule_until
  from public.commission_rules r
  where r.id = new.commission_rule_id for share;
  if not found then raise exception 'Commission rule does not exist'; end if;

  if v_book.status <> 'published'
     or v_book.publishing_type <> 'paid'
     or v_book.paid_review_state <> 'approved'
     or new.seller_party_id <> v_book.seller_party_id
     or new.title_snapshot <> v_book.title
     or new.author_snapshot <> v_book.author
     or new.unit_price_minor <> v_book.price_minor
     or new.currency <> v_book.currency
     or new.currency <> v_rule_currency
     or new.platform_bps_snapshot <> v_rule_bps
     or v_rule_from > v_order_created_at
     or (v_rule_until is not null and v_order_created_at >= v_rule_until) then
    raise exception 'Order item does not match the approved book/rule';
  end if;

  v_fee := floor(
    (new.unit_price_minor::numeric * new.platform_bps_snapshot + 5000) / 10000
  )::bigint;
  if new.platform_fee_minor <> v_fee
     or new.author_earning_minor <> new.unit_price_minor - v_fee then
    raise exception 'Commission split does not match half-up rounding';
  end if;
  return new;
end;
$$;

create trigger order_item_snapshot_guard
before insert on public.marketplace_order_items
for each row execute function public.validate_order_item_snapshot();

create or replace function public.reject_order_item_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  raise exception 'Purchase item snapshots are immutable';
end;
$$;

create trigger order_item_no_update_delete
before update or delete on public.marketplace_order_items
for each row execute function public.reject_order_item_mutation();

create or replace function public.assert_order_has_matching_item()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  select count(*) into v_count
  from public.marketplace_order_items i
  where i.order_id = new.id
    and i.unit_price_minor = new.total_minor
    and i.currency = new.currency;
  if v_count <> 1 then
    raise exception 'Order must have one item matching total and currency';
  end if;
  return null;
end;
$$;

create constraint trigger order_item_matches_at_commit
after insert on public.marketplace_orders
deferrable initially deferred
for each row execute function public.assert_order_has_matching_item();

create or replace function public.assert_wallet_allocation_total()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_item_id uuid;
  v_funding_source text;
  v_price bigint;
  v_allocated numeric;
begin
  if tg_table_name = 'marketplace_order_items' then
    v_item_id := new.id;
  elsif tg_op = 'DELETE' then
    v_item_id := old.order_item_id;
  else
    v_item_id := new.order_item_id;
  end if;

  select o.funding_source, i.unit_price_minor
  into v_funding_source, v_price
  from public.marketplace_order_items i
  join public.marketplace_orders o on o.id = i.order_id
  where i.id = v_item_id;
  if not found then raise exception 'Order item missing'; end if;

  select coalesce(sum(a.amount_minor), 0) into v_allocated
  from public.order_wallet_allocations a
  where a.order_item_id = v_item_id;
  if (v_funding_source = 'wallet' and v_allocated <> v_price)
     or (v_funding_source = 'external' and v_allocated <> 0) then
    raise exception 'Wallet allocations must exactly match wallet order';
  end if;
  return null;
end;
$$;

create constraint trigger order_item_funding_matches
after insert or update on public.marketplace_order_items
deferrable initially deferred
for each row execute function public.assert_wallet_allocation_total();

create constraint trigger wallet_allocations_match_item
after insert or update or delete on public.order_wallet_allocations
deferrable initially deferred
for each row execute function public.assert_wallet_allocation_total();

create or replace function public.assert_withdrawal_allocations()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_withdrawal_id uuid;
  v_amount bigint;
  v_allocated numeric;
begin
  if tg_table_name = 'withdrawal_requests' then
    if tg_op = 'DELETE' then v_withdrawal_id := old.id;
    else v_withdrawal_id := new.id; end if;
  else
    if tg_op = 'DELETE' then v_withdrawal_id := old.withdrawal_id;
    else v_withdrawal_id := new.withdrawal_id; end if;
  end if;

  select r.amount_minor into v_amount
  from public.withdrawal_requests r where r.id = v_withdrawal_id;
  if not found then raise exception 'Withdrawal is missing'; end if;
  select coalesce(sum(a.amount_minor), 0) into v_allocated
  from public.withdrawal_allocations a
  where a.withdrawal_id = v_withdrawal_id;
  if v_allocated <> v_amount then
    raise exception 'Withdrawal allocations must equal requested amount';
  end if;
  return null;
end;
$$;

create constraint trigger withdrawal_allocations_match_request
after insert or update on public.withdrawal_requests
deferrable initially deferred
for each row execute function public.assert_withdrawal_allocations();

create constraint trigger withdrawal_allocations_match_allocations
after insert or update or delete on public.withdrawal_allocations
deferrable initially deferred
for each row execute function public.assert_withdrawal_allocations();

create or replace function public.guard_refund_total()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_price bigint;
  v_reserved numeric;
begin
  if tg_op = 'UPDATE' and (
    new.order_item_id <> old.order_item_id
    or new.provider <> old.provider
    or new.idempotency_key <> old.idempotency_key
    or new.amount_minor <> old.amount_minor
    or new.author_reversal_minor <> old.author_reversal_minor
    or new.platform_reversal_minor <> old.platform_reversal_minor
    or new.currency <> old.currency
  ) then
    raise exception 'Refund amount and source are immutable';
  end if;
  select i.unit_price_minor into v_price
  from public.marketplace_order_items i
  where i.id = new.order_item_id for update;
  if not found then raise exception 'Refund item is missing'; end if;
  select coalesce(sum(r.amount_minor), 0) into v_reserved
  from public.refund_records r
  where r.order_item_id = new.order_item_id
    and r.state <> 'failed'
    and r.id is distinct from new.id;
  if new.state <> 'failed' then v_reserved := v_reserved + new.amount_minor; end if;
  if v_reserved > v_price then raise exception 'Refunds exceed item amount'; end if;
  return new;
end;
$$;

create trigger refund_amount_guard
before insert or update on public.refund_records
for each row execute function public.guard_refund_total();

create or replace function public.guard_deposit_reversal_total()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_deposit_amount bigint;
  v_reserved numeric;
begin
  if tg_op = 'UPDATE' and (
    new.deposit_id <> old.deposit_id
    or new.idempotency_key <> old.idempotency_key
    or new.amount_minor <> old.amount_minor
    or new.currency <> old.currency
  ) then
    raise exception 'Deposit reversal amount and source are immutable';
  end if;
  select d.amount_minor into v_deposit_amount
  from public.wallet_deposits d where d.id = new.deposit_id for update;
  if not found then raise exception 'Deposit is missing'; end if;
  select coalesce(sum(r.amount_minor), 0) into v_reserved
  from public.wallet_deposit_reversals r
  where r.deposit_id = new.deposit_id
    and r.state <> 'failed'
    and r.id is distinct from new.id;
  if new.state <> 'failed' then v_reserved := v_reserved + new.amount_minor; end if;
  if v_reserved > v_deposit_amount then
    raise exception 'Deposit reversals exceed captured amount';
  end if;
  return new;
end;
$$;

create trigger deposit_reversal_amount_guard
before insert or update on public.wallet_deposit_reversals
for each row execute function public.guard_deposit_reversal_total();

create or replace function public.validate_entitlement_purchase()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_buyer uuid;
  v_book uuid;
  v_order_state text;
  v_publishing_type text;
begin
  select o.buyer_party_id, i.book_id, o.state, b.publishing_type
  into v_buyer, v_book, v_order_state, v_publishing_type
  from public.marketplace_order_items i
  join public.marketplace_orders o on o.id = i.order_id
  join public.books b on b.id = i.book_id
  where i.id = new.order_item_id;
  if not found
     or new.buyer_party_id <> v_buyer
     or new.book_id <> v_book
     or v_order_state not in ('paid', 'partially_refunded')
     or v_publishing_type <> 'paid' then
    raise exception 'Entitlement does not match a paid purchase';
  end if;
  return new;
end;
$$;

create trigger entitlement_purchase_guard
before insert on public.book_entitlements
for each row execute function public.validate_entitlement_purchase();

create or replace function public.reject_entitlement_event_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  raise exception 'Entitlement events are immutable';
end;
$$;

create trigger entitlement_events_no_update_delete
before update or delete on public.book_entitlement_events
for each row execute function public.reject_entitlement_event_mutation();

create or replace function public.submit_free_book(
  p_user_id uuid,
  p_title text,
  p_author text,
  p_description text,
  p_category text,
  p_page_count integer,
  p_cover_url text,
  p_file_path text,
  p_file_size bigint,
  p_allow_reading boolean,
  p_allow_download boolean
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_party_id uuid;
  v_book_id uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.profiles p
    where p.id = p_user_id and p.status = 'active'
  ) then raise exception 'Active user required'; end if;
  if p_file_path is null
     or left(p_file_path, length(p_user_id::text || '/'))
        <> (p_user_id::text || '/')
     or position('..' in p_file_path) > 0 then
    raise exception 'Invalid free-book object path';
  end if;
  select p.id into v_party_id from public.financial_parties p
  where p.auth_user_id = p_user_id;
  if not found then raise exception 'Financial party is missing'; end if;

  insert into public.books (
    uploader_id, seller_party_id, title, author, description, category,
    page_count, cover_url, file_path, file_size, allow_reading, allow_download,
    status, publishing_type, paid_review_state, price_minor, currency
  ) values (
    p_user_id, v_party_id, p_title, p_author, p_description, p_category,
    p_page_count, p_cover_url, p_file_path, p_file_size, p_allow_reading,
    p_allow_download, 'published', 'free', 'not_applicable', null, null
  ) returning id into v_book_id;
  return v_book_id;
end;
$$;

create or replace function public.submit_paid_book(
  p_user_id uuid,
  p_title text,
  p_author text,
  p_description text,
  p_category text,
  p_page_count integer,
  p_cover_url text,
  p_staging_file_path text,
  p_file_size bigint,
  p_allow_reading boolean,
  p_allow_download boolean,
  p_price_minor bigint,
  p_currency text,
  p_rights_declaration_version text
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_party_id uuid;
  v_book_id uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.profiles p
    where p.id = p_user_id and p.status = 'active'
  ) then raise exception 'Active user required'; end if;
  if p_price_minor is null or p_price_minor <= 0
     or p_currency is null or p_currency !~ '^[A-Z]{3}$'
     or p_rights_declaration_version is null
     or btrim(p_rights_declaration_version) = ''
     or p_staging_file_path is null
     or left(
       p_staging_file_path,
       length(p_user_id::text || '/paid-staging/')
     ) <> (p_user_id::text || '/paid-staging/')
     or position('..' in p_staging_file_path) > 0 then
    raise exception 'Invalid paid publishing submission';
  end if;
  perform public.assert_market_currency_enabled(p_currency);
  select p.id into v_party_id from public.financial_parties p
  where p.auth_user_id = p_user_id;
  if not found then raise exception 'Financial party is missing'; end if;

  insert into public.books (
    uploader_id, seller_party_id, title, author, description, category,
    page_count, cover_url, file_path, file_size, allow_reading, allow_download,
    status, publishing_type, paid_review_state, price_minor, currency,
    rights_declaration_version, rights_confirmed_at, paid_submitted_at
  ) values (
    p_user_id, v_party_id, p_title, p_author, p_description, p_category,
    p_page_count, p_cover_url, p_staging_file_path, p_file_size,
    p_allow_reading, p_allow_download, 'pending', 'paid', 'pending_review',
    p_price_minor, p_currency, p_rights_declaration_version, now(), now()
  ) returning id into v_book_id;
  return v_book_id;
end;
$$;

create or replace function public.get_paid_review_file(
  p_admin_id uuid,
  p_book_id uuid
) returns table (file_path text, title text)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role'
     or not exists (
       select 1 from public.user_roles r
       join public.profiles p on p.id = r.user_id
       where r.user_id = p_admin_id and r.role = 'admin' and p.status = 'active'
     ) then
    raise exception 'Active administrator required' using errcode = '42501';
  end if;
  return query
  select b.file_path, b.title
  from public.books b
  where b.id = p_book_id
    and b.publishing_type = 'paid'
    and b.paid_review_state = 'pending_review'
    and b.status = 'pending';
end;
$$;

create or replace function public.review_paid_book(
  p_admin_id uuid,
  p_book_id uuid,
  p_decision text,
  p_reason text,
  p_final_file_path text
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role'
     or not exists (
       select 1 from public.user_roles r
       join public.profiles p on p.id = r.user_id
       where r.user_id = p_admin_id and r.role = 'admin' and p.status = 'active'
     ) then
    raise exception 'Active administrator required' using errcode = '42501';
  end if;
  if p_decision is null or p_decision not in ('approve', 'reject') then
    raise exception 'Invalid review decision';
  end if;
  if p_decision = 'reject'
     and (p_reason is null or btrim(p_reason) = '') then
    raise exception 'Rejection reason is required';
  end if;
  if p_decision = 'approve'
     and (
       p_final_file_path is null
       or left(p_final_file_path, length('paid/' || p_book_id::text || '/'))
          <> ('paid/' || p_book_id::text || '/')
       or position('..' in p_final_file_path) > 0
     ) then
    raise exception 'Approved listing needs a controlled private PDF path';
  end if;
  if p_decision = 'reject' and p_final_file_path is not null then
    raise exception 'Rejected listing cannot receive a final file path';
  end if;

  update public.books b
  set paid_review_state = case when p_decision = 'approve' then 'approved' else 'rejected' end,
      status = case when p_decision = 'approve' then 'published' else 'removed' end,
      file_path = case when p_decision = 'approve' then p_final_file_path else b.file_path end,
      paid_reviewed_at = now(),
      paid_reviewed_by = p_admin_id,
      unpublish_reason = case when p_decision = 'reject' then p_reason else null end
  where b.id = p_book_id
    and b.publishing_type = 'paid'
    and b.paid_review_state = 'pending_review'
    and b.status = 'pending';
  if not found then raise exception 'Listing is not awaiting review'; end if;
end;
$$;

create or replace function public.unpublish_book(
  p_actor_id uuid,
  p_book_id uuid,
  p_reason text
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_party_id uuid;
  v_is_admin boolean;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  if p_reason is null or btrim(p_reason) = '' then
    raise exception 'Unpublish reason is required';
  end if;
  select fp.id into v_party_id
  from public.financial_parties fp
  join public.profiles p on p.id = fp.auth_user_id and p.status = 'active'
  where fp.auth_user_id = p_actor_id;
  if not found then raise exception 'Active user required'; end if;
  select exists (
    select 1 from public.user_roles r
    join public.profiles p on p.id = r.user_id and p.status = 'active'
    where r.user_id = p_actor_id and r.role = 'admin'
  ) into v_is_admin;

  update public.books b
  set status = 'removed',
      paid_review_state = case
        when b.publishing_type = 'paid' then 'unpublished'
        else b.paid_review_state end,
      unpublished_at = now(),
      unpublish_reason = p_reason
  where b.id = p_book_id
    and b.status = 'published'
    and (b.seller_party_id = v_party_id or v_is_admin);
  if not found then raise exception 'Listing is unavailable or not owned'; end if;
end;
$$;

create or replace function public.prepare_external_order(
  p_buyer_user_id uuid,
  p_book_id uuid,
  p_idempotency_key uuid
) returns table (
  order_id uuid,
  total_minor bigint,
  currency text,
  item_id uuid,
  checkout_ref text,
  checkout_url text,
  order_state text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_party_id uuid;
  v_book public.books%rowtype;
  v_rule public.commission_rules%rowtype;
  v_order_id uuid;
  v_item_id uuid;
  v_fee bigint;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  if p_idempotency_key is null or p_book_id is null or p_buyer_user_id is null then
    raise exception 'Invalid checkout request';
  end if;
  select p.id into v_party_id
  from public.financial_parties p
  join public.profiles u on u.id = p.auth_user_id and u.status = 'active'
  where p.auth_user_id = p_buyer_user_id;
  if not found then raise exception 'Active buyer required'; end if;

  perform pg_advisory_xact_lock(
    hashtextextended(v_party_id::text || ':' || p_idempotency_key::text, 0)
  );
  select o.id, i.id into v_order_id, v_item_id
  from public.marketplace_orders o
  join public.marketplace_order_items i on i.order_id = o.id
  where o.buyer_party_id = v_party_id and o.idempotency_key = p_idempotency_key;
  if found then
    if not exists (
      select 1 from public.marketplace_order_items i
      where i.id = v_item_id and i.book_id = p_book_id
    ) then raise exception 'Idempotency key already belongs to another book'; end if;
    return query
    select o.id, o.total_minor, o.currency, i.id,
           o.provider_checkout_ref, o.provider_checkout_url, o.state
    from public.marketplace_orders o
    join public.marketplace_order_items i on i.order_id = o.id
    where o.id = v_order_id;
    return;
  end if;

  select b.* into v_book
  from public.books b
  where b.id = p_book_id
    and b.status = 'published'
    and b.publishing_type = 'paid'
    and b.paid_review_state = 'approved'
  for update;
  if not found then raise exception 'Paid listing is not available'; end if;
  if v_book.seller_party_id = v_party_id then
    raise exception 'A seller cannot purchase their own book';
  end if;
  if exists (
    select 1 from public.book_entitlements e
    where e.buyer_party_id = v_party_id
      and e.book_id = v_book.id and e.state = 'active'
  ) then raise exception 'Book is already owned'; end if;
  perform public.assert_market_currency_enabled(v_book.currency);

  select r.* into v_rule
  from public.commission_rules r
  where r.currency = v_book.currency
    and r.effective_from <= now()
    and (r.effective_until is null or r.effective_until > now())
  order by r.effective_from desc
  limit 1
  for share;
  if not found then raise exception 'Commission is not configured for this currency'; end if;

  v_fee := floor((v_book.price_minor::numeric * v_rule.platform_bps + 5000) / 10000)::bigint;
  insert into public.marketplace_orders (
    buyer_party_id, idempotency_key, funding_source, currency, total_minor, state
  ) values (
    v_party_id, p_idempotency_key, 'external', v_book.currency,
    v_book.price_minor, 'pending'
  ) returning id into v_order_id;

  insert into public.marketplace_order_items (
    order_id, book_id, seller_party_id, title_snapshot, author_snapshot,
    unit_price_minor, currency, commission_rule_id, platform_bps_snapshot,
    platform_fee_minor, author_earning_minor
  ) values (
    v_order_id, v_book.id, v_book.seller_party_id, v_book.title, v_book.author,
    v_book.price_minor, v_book.currency, v_rule.id, v_rule.platform_bps,
    v_fee, v_book.price_minor - v_fee
  ) returning id into v_item_id;

  return query
  select v_order_id, v_book.price_minor, v_book.currency, v_item_id,
         'ord_' || v_order_id::text, null::text, 'pending'::text;
end;
$$;

create or replace function public.attach_flutterwave_checkout(
  p_order_id uuid,
  p_checkout_url text
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  if p_checkout_url is null or p_checkout_url !~ '^https://checkout\.flutterwave\.com/' then
    raise exception 'Invalid checkout URL';
  end if;
  update public.marketplace_orders
  set provider = 'flutterwave',
      provider_checkout_ref = 'ord_' || id::text,
      provider_checkout_url = p_checkout_url,
      updated_at = now()
  where id = p_order_id
    and funding_source = 'external'
    and state = 'pending'
    and provider_checkout_url is null;
  if not found and not exists (
    select 1 from public.marketplace_orders o
    where o.id = p_order_id and o.provider = 'flutterwave'
      and o.provider_checkout_url = p_checkout_url
  ) then
    raise exception 'Order cannot accept this checkout session';
  end if;
end;
$$;

create or replace function public.prepare_wallet_deposit(
  p_user_id uuid,
  p_amount_minor bigint,
  p_currency text,
  p_idempotency_key uuid
) returns table (
  deposit_id uuid, provider_ref text, amount_minor bigint,
  currency text, checkout_url text, deposit_state text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_party_id uuid;
  v_id uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  if p_amount_minor is null or p_amount_minor <= 0 then
    raise exception 'Deposit amount must be positive';
  end if;
  perform public.assert_market_currency_enabled(p_currency);
  select p.id into v_party_id
  from public.financial_parties p
  join public.profiles u on u.id = p.auth_user_id and u.status = 'active'
  where p.auth_user_id = p_user_id;
  if not found then raise exception 'Active wallet owner required'; end if;
  insert into public.wallet_deposits (
    party_id, idempotency_key, amount_minor, currency, provider, provider_intent_ref
  ) values (
    v_party_id, p_idempotency_key, p_amount_minor, p_currency,
    'flutterwave', 'dep_' || public.gen_random_uuid()::text
  )
  on conflict (party_id, idempotency_key) do nothing
  returning id into v_id;
  if v_id is null then
    select d.id into v_id
    from public.wallet_deposits d
    where d.party_id = v_party_id and d.idempotency_key = p_idempotency_key
      and d.amount_minor = p_amount_minor and d.currency = p_currency;
    if not found then raise exception 'Idempotency key reused with different deposit'; end if;
  end if;
  return query
  select d.id, d.provider_intent_ref, d.amount_minor, d.currency,
         d.provider_checkout_url, d.state
  from public.wallet_deposits d where d.id = v_id;
end;
$$;

create or replace function public.attach_flutterwave_deposit_checkout(
  p_deposit_id uuid,
  p_checkout_url text
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  if p_checkout_url is null or p_checkout_url !~ '^https://checkout\.flutterwave\.com/' then
    raise exception 'Invalid checkout URL';
  end if;
  update public.wallet_deposits d
  set provider_checkout_url = p_checkout_url
  where d.id = p_deposit_id and d.state = 'pending'
    and d.provider_checkout_url is null;
  if not found and not exists (
    select 1 from public.wallet_deposits d
    where d.id = p_deposit_id and d.provider_checkout_url = p_checkout_url
  ) then raise exception 'Deposit cannot accept checkout URL'; end if;
end;
$$;

create or replace function public.finalize_flutterwave_payment(
  p_provider_event_id text,
  p_event_type text,
  p_payload_sha256 bytea,
  p_provider_transaction_id text,
  p_provider_status text,
  p_provider_reference text,
  p_amount_minor bigint,
  p_currency text,
  p_payment_method text
) returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_id uuid;
  v_event_state text;
  v_order public.marketplace_orders%rowtype;
  v_deposit public.wallet_deposits%rowtype;
  v_item public.marketplace_order_items%rowtype;
  v_payment_id uuid;
  v_party uuid;
  v_accounts record;
  v_platform_account uuid;
  v_processor_account uuid;
  v_deposit_account uuid;
  v_seller_unsettled uuid;
  v_existing_provider_ref text;
  v_existing_payload_hash bytea;
  v_payment_amount bigint;
  v_is_deposit boolean := false;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  if p_provider_event_id is null or p_provider_event_id = ''
     or p_event_type is null or p_event_type = ''
     or p_payload_sha256 is null or octet_length(p_payload_sha256) <> 32
     or p_provider_transaction_id is null or p_provider_transaction_id = ''
     or p_provider_reference is null
     or p_amount_minor is null or p_amount_minor <= 0
     or p_currency is null or p_currency !~ '^[A-Z]{3}$'
     or p_provider_status is null
     or p_provider_status not in ('successful', 'failed', 'pending') then
    raise exception 'Invalid verified payment data';
  end if;

  insert into public.payment_webhook_events (
    provider, provider_event_id, event_type, payload_sha256, processing_state
  ) values (
    'flutterwave', p_provider_event_id, p_event_type, p_payload_sha256, 'processing'
  )
  on conflict (provider, provider_event_id) do nothing
  returning id into v_event_id;

  if v_event_id is null then
    select e.id, e.processing_state, e.payload_sha256
      into v_event_id, v_event_state, v_existing_payload_hash
    from public.payment_webhook_events e
    where e.provider = 'flutterwave'
      and e.provider_event_id = p_provider_event_id
    for update;
    if v_existing_payload_hash <> p_payload_sha256 then
      update public.payment_webhook_events
      set processing_state = 'failed', processed_at = now(),
          failure_code = 'event_payload_conflict'
      where id = v_event_id;
      return 'mismatch';
    end if;
    if v_event_state = 'processed' then return 'duplicate'; end if;
    update public.payment_webhook_events
    set processing_state = 'processing', failure_code = null
    where id = v_event_id;
  end if;

  select o.* into v_order
  from public.marketplace_orders o
  where o.provider_checkout_ref = p_provider_reference
     or ('ord_' || o.id::text) = p_provider_reference
  for update;

  if found then
    if v_order.funding_source <> 'external'
       or v_order.currency <> p_currency
       or v_order.total_minor <> p_amount_minor then
      update public.payment_webhook_events
      set processing_state = 'failed', processed_at = now(),
          failure_code = 'payment_mismatch'
      where id = v_event_id;
      return 'mismatch';
    end if;
    if p_provider_status = 'pending' then
      update public.payment_webhook_events
      set processing_state = 'ignored', processed_at = now(),
          failure_code = 'provider_payment_pending'
      where id = v_event_id;
      return 'pending';
    end if;
    if p_provider_status <> 'successful' then
      insert into public.payment_transactions (
        order_id, provider, provider_transaction_ref, amount_minor, currency,
        state, payment_method, provider_event_time
      ) values (
        v_order.id, 'flutterwave', p_provider_transaction_id,
        p_amount_minor, p_currency, 'failed', p_payment_method, now()
      )
      on conflict (provider, provider_transaction_ref) do nothing;
      update public.marketplace_orders
      set state = 'failed', updated_at = now()
      where id = v_order.id and state = 'pending';
      update public.payment_webhook_events
      set processing_state = 'processed', processed_at = now()
      where id = v_event_id;
      return 'failed';
    end if;
    if v_order.state = 'paid' then
      update public.payment_webhook_events
      set processing_state = 'processed', processed_at = now()
      where id = v_event_id;
      return 'duplicate';
    end if;
    if v_order.state not in ('pending', 'failed') then
      update public.payment_webhook_events
      set processing_state = 'ignored', processed_at = now(),
          failure_code = 'order_not_pending'
      where id = v_event_id;
      return 'ignored';
    end if;

    select p.id, p.provider_transaction_ref into v_payment_id, v_existing_provider_ref
    from public.payment_transactions p
    where p.order_id = v_order.id
    for update;
    if found then
      if v_existing_provider_ref <> p_provider_transaction_id then
        update public.payment_webhook_events
        set processing_state = 'failed', processed_at = now(),
            failure_code = 'different_transaction_for_order'
        where id = v_event_id;
        return 'mismatch';
      end if;
      update public.payment_transactions p
      set state = 'successful', provider_state_version = coalesce(p.provider_state_version, 0) + 1,
          payment_method = p_payment_method, verified_at = now()
      where p.id = v_payment_id;
    else
      insert into public.payment_transactions (
        order_id, provider, provider_transaction_ref, amount_minor, currency,
        state, payment_method, provider_state_version, verified_at
      ) values (
        v_order.id, 'flutterwave', p_provider_transaction_id,
        p_amount_minor, p_currency, 'successful', p_payment_method, 1, now()
      ) returning id into v_payment_id;
    end if;
    update public.marketplace_orders
    set state = 'paid', paid_at = now(), updated_at = now()
    where id = v_order.id;

    select i.* into v_item
    from public.marketplace_order_items i
    where i.order_id = v_order.id;
    insert into public.book_entitlements (buyer_party_id, book_id, order_item_id)
    values (v_order.buyer_party_id, v_item.book_id, v_item.id)
    on conflict (order_item_id) do nothing;
    select e.id into v_event_id
    from public.book_entitlements e where e.order_item_id = v_item.id;
    insert into public.book_entitlement_events (
      entitlement_id, event_source_type, event_source_id, event_kind
    ) values (v_event_id, 'payment', p_provider_transaction_id, 'granted')
    on conflict (event_source_type, event_source_id, event_kind) do nothing;

    perform public.ensure_ledger_account_set(v_item.seller_party_id, v_item.currency);
    select a.id into v_seller_unsettled
    from public.ledger_accounts a
    where a.party_id = v_item.seller_party_id
      and a.currency = v_item.currency and a.account_code = 'author_unsettled';
    select a.id into v_platform_account
    from public.ledger_accounts a
    where a.party_id is null and a.currency = v_item.currency
      and a.account_code = 'platform_commission';
    select a.id into v_processor_account
    from public.ledger_accounts a
    where a.party_id is null and a.currency = v_item.currency
      and a.account_code = 'processor_clearing';
    perform public.post_ledger_transaction(
      'marketplace_order_item', v_item.id::text, 'sale',
      'sale:' || v_item.id::text, v_item.currency, 'Paid book sale',
      jsonb_build_array(
        jsonb_build_object('account_id', v_processor_account, 'side', 'debit',
          'amount_minor', v_item.unit_price_minor),
        jsonb_build_object('account_id', v_seller_unsettled, 'side', 'credit',
          'amount_minor', v_item.author_earning_minor),
        jsonb_build_object('account_id', v_platform_account, 'side', 'credit',
          'amount_minor', v_item.platform_fee_minor)
      )
    );
    update public.payment_webhook_events
    set payment_transaction_id = v_payment_id,
        processing_state = 'processed', processed_at = now()
    where id = (
      select e.id from public.payment_webhook_events e
      where e.provider = 'flutterwave'
        and e.provider_event_id = p_provider_event_id
    );
    return 'paid';
  end if;

  select d.* into v_deposit
  from public.wallet_deposits d
  where d.provider_intent_ref = p_provider_reference
  for update;
  if not found then
    update public.payment_webhook_events
    set processing_state = 'failed', processed_at = now(),
        failure_code = 'unknown_payment_reference'
    where id = v_event_id;
    return 'unknown';
  end if;
  if v_deposit.currency <> p_currency or v_deposit.amount_minor <> p_amount_minor then
    update public.payment_webhook_events
    set processing_state = 'failed', processed_at = now(),
        failure_code = 'deposit_mismatch'
    where id = v_event_id;
    return 'mismatch';
  end if;
  if p_provider_status = 'pending' then
    update public.payment_webhook_events
    set processing_state = 'ignored', processed_at = now(),
        failure_code = 'provider_payment_pending'
    where id = v_event_id;
    return 'pending';
  end if;
  if p_provider_status <> 'successful' then
    insert into public.payment_transactions (
      wallet_deposit_id, provider, provider_transaction_ref, amount_minor,
      currency, state, payment_method, provider_state_version, verified_at
    ) values (
      v_deposit.id, 'flutterwave', p_provider_transaction_id,
      p_amount_minor, p_currency, 'failed', p_payment_method, 1, now()
    ) on conflict (provider, provider_transaction_ref) do nothing;
    update public.wallet_deposits set state = 'failed'
    where id = v_deposit.id and state = 'pending';
    update public.payment_webhook_events
    set processing_state = 'processed', processed_at = now()
    where id = v_event_id;
    return 'failed';
  end if;
  if v_deposit.state = 'captured' then
    update public.payment_webhook_events
    set processing_state = 'processed', processed_at = now()
    where id = v_event_id;
    return 'duplicate';
  end if;
  if v_deposit.state not in ('pending', 'failed') then
    update public.payment_webhook_events
    set processing_state = 'ignored', processed_at = now(),
        failure_code = 'deposit_not_pending'
    where id = v_event_id;
    return 'ignored';
  end if;

  select p.id, p.provider_transaction_ref into v_payment_id, v_existing_provider_ref
  from public.payment_transactions p
  where p.wallet_deposit_id = v_deposit.id
  for update;
  if found then
    if v_existing_provider_ref <> p_provider_transaction_id then
      update public.payment_webhook_events
      set processing_state = 'failed', processed_at = now(),
          failure_code = 'different_transaction_for_deposit'
      where id = v_event_id;
      return 'mismatch';
    end if;
    update public.payment_transactions p
    set state = 'successful', provider_state_version = coalesce(p.provider_state_version, 0) + 1,
        payment_method = p_payment_method, verified_at = now()
    where p.id = v_payment_id;
  else
    insert into public.payment_transactions (
      wallet_deposit_id, provider, provider_transaction_ref, amount_minor,
      currency, state, payment_method, provider_state_version, verified_at
    ) values (
      v_deposit.id, 'flutterwave', p_provider_transaction_id,
      p_amount_minor, p_currency, 'successful', p_payment_method, 1, now()
    ) returning id into v_payment_id;
  end if;
  update public.wallet_deposits
  set state = 'captured', captured_at = now()
  where id = v_deposit.id;
  perform public.ensure_ledger_account_set(v_deposit.party_id, v_deposit.currency);
  select a.id into v_deposit_account
  from public.ledger_accounts a
  where a.party_id = v_deposit.party_id and a.currency = v_deposit.currency
    and a.account_code = 'deposit_available';
  select a.id into v_processor_account
  from public.ledger_accounts a
  where a.party_id is null and a.currency = v_deposit.currency
    and a.account_code = 'processor_clearing';
  perform public.post_ledger_transaction(
    'wallet_deposit', v_deposit.id::text, 'deposit',
    'deposit:' || v_deposit.id::text, v_deposit.currency, 'Wallet deposit',
    jsonb_build_array(
      jsonb_build_object('account_id', v_processor_account, 'side', 'debit',
        'amount_minor', v_deposit.amount_minor),
      jsonb_build_object('account_id', v_deposit_account, 'side', 'credit',
        'amount_minor', v_deposit.amount_minor)
    )
  );
  update public.payment_webhook_events
  set payment_transaction_id = v_payment_id,
      processing_state = 'processed', processed_at = now()
  where id = v_event_id;
  return 'deposited';
end;
$$;

create or replace function public.prepare_wallet_order(
  p_buyer_user_id uuid,
  p_book_id uuid,
  p_idempotency_key uuid
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_party uuid;
  v_book public.books%rowtype;
  v_rule public.commission_rules%rowtype;
  v_order uuid;
  v_item uuid;
  v_fee bigint;
  v_deposit_available bigint;
  v_author_available bigint;
  v_from_deposit bigint;
  v_from_author bigint;
  v_buyer_deposit_account uuid;
  v_buyer_author_account uuid;
  v_seller_unsettled uuid;
  v_platform_account uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Trusted backend required' using errcode = '42501';
  end if;
  if p_idempotency_key is null or p_book_id is null or p_buyer_user_id is null then
    raise exception 'Invalid wallet purchase request';
  end if;
  select p.id into v_party
  from public.financial_parties p
  join public.profiles u on u.id = p.auth_user_id and u.status = 'active'
  where p.auth_user_id = p_buyer_user_id;
  if not found then raise exception 'Active buyer required'; end if;

  perform pg_advisory_xact_lock(
    hashtextextended(v_party::text || ':' || p_idempotency_key::text, 0)
  );
  select o.id, i.id into v_order, v_item
  from public.marketplace_orders o
  join public.marketplace_order_items i on i.order_id = o.id
  where o.buyer_party_id = v_party and o.idempotency_key = p_idempotency_key;
  if found then
    if not exists (
      select 1 from public.marketplace_order_items i
      where i.id = v_item and i.book_id = p_book_id
    ) then raise exception 'Idempotency key belongs to another book'; end if;
    return v_order;
  end if;

  select b.* into v_book from public.books b
  where b.id = p_book_id and b.status = 'published'
    and b.publishing_type = 'paid' and b.paid_review_state = 'approved'
  for update;
  if not found then raise exception 'Paid listing is unavailable'; end if;
  if v_book.seller_party_id = v_party then
    raise exception 'A seller cannot purchase their own book';
  end if;
  if exists (
    select 1 from public.book_entitlements e
    where e.buyer_party_id = v_party
      and e.book_id = v_book.id and e.state = 'active'
  ) then raise exception 'Book is already owned'; end if;
  perform public.assert_market_currency_enabled(v_book.currency);
  select r.* into v_rule from public.commission_rules r
  where r.currency = v_book.currency
    and r.effective_from <= now()
    and (r.effective_until is null or r.effective_until > now())
  order by r.effective_from desc limit 1 for share;
  if not found then raise exception 'Commission is not configured'; end if;
  v_fee := floor((v_book.price_minor::numeric * v_rule.platform_bps + 5000) / 10000)::bigint;

  perform public.ensure_ledger_account_set(v_party, v_book.currency);
  perform public.ensure_ledger_account_set(v_book.seller_party_id, v_book.currency);
  select a.id into v_buyer_deposit_account
  from public.ledger_accounts a
  where a.party_id = v_party and a.currency = v_book.currency
    and a.account_code = 'deposit_available' for update;
  select a.id into v_buyer_author_account
  from public.ledger_accounts a
  where a.party_id = v_party and a.currency = v_book.currency
    and a.account_code = 'author_available' for update;

  select coalesce(sum(case when e.side = a.normal_side then e.amount_minor else -e.amount_minor end),0)
  into v_deposit_available
  from public.ledger_accounts a
  left join public.ledger_entries e on e.account_id = a.id
  left join public.ledger_transactions t on t.id = e.transaction_id and t.state = 'posted'
  where a.id = v_buyer_deposit_account and (t.id is null or t.state = 'posted');
  select coalesce(sum(case when e.side = a.normal_side then e.amount_minor else -e.amount_minor end),0)
  into v_author_available
  from public.ledger_accounts a
  left join public.ledger_entries e on e.account_id = a.id
  left join public.ledger_transactions t on t.id = e.transaction_id and t.state = 'posted'
  where a.id = v_buyer_author_account and (t.id is null or t.state = 'posted');

  if v_deposit_available + v_author_available < v_book.price_minor then
    raise exception 'Insufficient wallet funds';
  end if;
  v_from_deposit := least(v_deposit_available, v_book.price_minor);
  v_from_author := v_book.price_minor - v_from_deposit;

  insert into public.marketplace_orders (
    buyer_party_id, idempotency_key, funding_source, currency,
    total_minor, state, paid_at
  ) values (
    v_party, p_idempotency_key, 'wallet', v_book.currency,
    v_book.price_minor, 'paid', now()
  ) returning id into v_order;
  insert into public.marketplace_order_items (
    order_id, book_id, seller_party_id, title_snapshot, author_snapshot,
    unit_price_minor, currency, commission_rule_id, platform_bps_snapshot,
    platform_fee_minor, author_earning_minor
  ) values (
    v_order, v_book.id, v_book.seller_party_id, v_book.title, v_book.author,
    v_book.price_minor, v_book.currency, v_rule.id, v_rule.platform_bps,
    v_fee, v_book.price_minor - v_fee
  ) returning id into v_item;
  if v_from_deposit > 0 then
    insert into public.order_wallet_allocations
      (order_item_id, funding_account_code, amount_minor, currency)
    values (v_item, 'deposit_available', v_from_deposit, v_book.currency);
  end if;
  if v_from_author > 0 then
    insert into public.order_wallet_allocations
      (order_item_id, funding_account_code, amount_minor, currency)
    values (v_item, 'author_available', v_from_author, v_book.currency);
  end if;

  select a.id into v_seller_unsettled
  from public.ledger_accounts a
  where a.party_id = v_book.seller_party_id and a.currency = v_book.currency
    and a.account_code = 'author_unsettled';
  select a.id into v_platform_account
  from public.ledger_accounts a
  where a.party_id is null and a.currency = v_book.currency
    and a.account_code = 'platform_commission';
  perform public.post_ledger_transaction(
    'marketplace_order_item', v_item::text, 'wallet_sale',
    'wallet-sale:' || v_item::text, v_book.currency, 'Wallet-funded book purchase',
    (
      case when v_from_deposit > 0 then jsonb_build_array(
        jsonb_build_object('account_id', v_buyer_deposit_account,
          'side', 'debit', 'amount_minor', v_from_deposit)
      ) else '[]'::jsonb end
      ||
      case when v_from_author > 0 then jsonb_build_array(
        jsonb_build_object('account_id', v_buyer_author_account,
          'side', 'debit', 'amount_minor', v_from_author)
      ) else '[]'::jsonb end
      ||
      jsonb_build_array(
        jsonb_build_object('account_id', v_seller_unsettled,
          'side', 'credit', 'amount_minor', v_book.price_minor - v_fee),
        jsonb_build_object('account_id', v_platform_account,
          'side', 'credit', 'amount_minor', v_fee)
      )
    )
  );
  insert into public.book_entitlements (buyer_party_id, book_id, order_item_id)
  values (v_party, v_book.id, v_item);
  insert into public.book_entitlement_events (
    entitlement_id, event_source_type, event_source_id, event_kind
  ) select e.id, 'wallet_order', v_item::text, 'granted'
    from public.book_entitlements e where e.order_item_id = v_item
  on conflict (event_source_type, event_source_id, event_kind) do nothing;
  return v_order;
end;
$$;

create or replace function public.get_my_current_party_id()
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select p.id
  from public.financial_parties p
  join public.profiles u on u.id = p.auth_user_id and u.status = 'active'
  where p.auth_user_id = (select auth.uid())
$$;

create or replace function public.get_enabled_marketplace_currencies()
returns table (code text, minor_unit smallint)
language sql
stable
security definer
set search_path = ''
as $$
  select c.code, c.minor_unit
  from public.marketplace_currencies c
  where c.enabled
  order by c.code
$$;

create or replace function public.get_my_wallet_summary()
returns table (currency text, available_minor bigint)
language sql
stable
security definer
set search_path = ''
as $$
  select a.currency,
    sum(case when e.side = a.normal_side then e.amount_minor else -e.amount_minor end)::bigint
  from public.financial_parties p
  join public.profiles u on u.id = p.auth_user_id and u.status = 'active'
  join public.wallets w on w.party_id = p.id
  join public.ledger_accounts a on a.party_id = p.id
  join public.ledger_entries e on e.account_id = a.id
  join public.ledger_transactions t on t.id = e.transaction_id and t.state = 'posted'
  where p.auth_user_id = (select auth.uid())
    and a.account_code in ('deposit_available', 'author_available')
  group by a.currency
  order by a.currency
$$;

create or replace function public.get_my_purchase_history()
returns table (
  purchased_at timestamptz, book_id uuid, title text, author text,
  cover_url text, currency text, amount_minor bigint, order_state text,
  payment_state text, entitlement_state text, payment_method text
)
language sql
stable
security definer
set search_path = ''
as $$
  select o.paid_at, i.book_id, i.title_snapshot, i.author_snapshot,
         b.cover_url, i.currency, i.unit_price_minor, o.state,
         p.state, e.state, p.payment_method
  from public.financial_parties fp
  join public.profiles u on u.id = fp.auth_user_id and u.status = 'active'
  join public.marketplace_orders o on o.buyer_party_id = fp.id
  join public.marketplace_order_items i on i.order_id = o.id
  join public.books b on b.id = i.book_id
  left join public.payment_transactions p on p.order_id = o.id
  left join public.book_entitlements e on e.order_item_id = i.id
  where fp.auth_user_id = (select auth.uid())
    and o.state in ('paid', 'partially_refunded', 'refunded', 'chargeback')
  order by o.paid_at desc nulls last
$$;

create or replace function public.get_my_books_sold()
returns table (
  book_id uuid, title text, cover_url text, currency text,
  paid_order_count bigint, gross_sales_minor bigint, author_earnings_minor bigint
)
language sql
stable
security definer
set search_path = ''
as $$
  with refund_totals as (
    select r.order_item_id,
      sum(r.amount_minor) filter (where r.state = 'succeeded') as refunded_minor,
      sum(r.author_reversal_minor) filter (where r.state = 'succeeded') as author_refund_minor
    from public.refund_records r
    group by r.order_item_id
  )
  select i.book_id, i.title_snapshot, b.cover_url, i.currency,
    count(*) filter (
      where o.state in ('paid', 'partially_refunded')
        and coalesce(rt.refunded_minor, 0) < i.unit_price_minor
    ),
    sum(i.unit_price_minor) filter (
      where o.state in ('paid', 'partially_refunded', 'refunded', 'chargeback')
    )::bigint,
    sum(case when o.state = 'chargeback' then 0
      else greatest(i.author_earning_minor - coalesce(rt.author_refund_minor, 0), 0)
    end)::bigint
  from public.financial_parties fp
  join public.profiles u on u.id = fp.auth_user_id and u.status = 'active'
  join public.marketplace_order_items i on i.seller_party_id = fp.id
  join public.marketplace_orders o on o.id = i.order_id
  join public.books b on b.id = i.book_id
  left join refund_totals rt on rt.order_item_id = i.id
  where fp.auth_user_id = (select auth.uid())
    and o.state in ('paid', 'partially_refunded', 'refunded', 'chargeback')
  group by i.book_id, i.title_snapshot, b.cover_url, i.currency
  order by i.title_snapshot
$$;

create or replace function public.get_my_wallet_transactions()
returns table (
  posted_at timestamptz, currency text, category text, amount_delta_minor bigint
)
language sql
stable
security definer
set search_path = ''
as $$
  select t.posted_at, a.currency, t.posting_kind,
    sum(case when e.side = a.normal_side then e.amount_minor else -e.amount_minor end)::bigint
  from public.financial_parties fp
  join public.profiles u on u.id = fp.auth_user_id and u.status = 'active'
  join public.ledger_accounts a on a.party_id = fp.id
  join public.ledger_entries e on e.account_id = a.id
  join public.ledger_transactions t on t.id = e.transaction_id and t.state = 'posted'
  where fp.auth_user_id = (select auth.uid())
    and a.account_code in (
      'deposit_available', 'author_available', 'author_unsettled',
      'deposit_withdrawal_reserve', 'author_withdrawal_reserve'
    )
  group by t.id, t.posted_at, a.currency, t.posting_kind
  order by t.posted_at desc
$$;

create or replace function public.get_my_withdrawal_history()
returns table (
  id uuid, currency text, amount_minor bigint, state text,
  requested_at timestamptz, processed_at timestamptz,
  masked_label text, provider_reference text, failure_code text
)
language sql
stable
security definer
set search_path = ''
as $$
  select r.id, r.currency, r.amount_minor, r.state, r.requested_at,
         r.processed_at, d.masked_label, r.provider_transfer_ref, r.failure_code
  from public.financial_parties fp
  join public.profiles u on u.id = fp.auth_user_id and u.status = 'active'
  join public.wallets w on w.party_id = fp.id
  join public.withdrawal_requests r on r.wallet_id = w.id
  join public.payout_destinations d on d.id = r.destination_id
  where fp.auth_user_id = (select auth.uid())
  order by r.requested_at desc
$$;

create or replace function public.get_my_payout_destinations()
returns table (
  id uuid, currency text, bank_country text, masked_label text,
  account_name text, verification_state text, is_default boolean, created_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select d.id, d.currency, d.bank_country, d.masked_label, d.account_name,
         d.verification_state, d.is_default, d.created_at
  from public.financial_parties fp
  join public.profiles u on u.id = fp.auth_user_id and u.status = 'active'
  join public.wallets w on w.party_id = fp.id
  join public.payout_destinations d on d.wallet_id = w.id
  where fp.auth_user_id = (select auth.uid())
  order by d.created_at desc
$$;

create or replace function public.get_my_books()
returns table (
  id uuid, title text, author text, description text, category text,
  page_count integer, cover_url text, file_size bigint, status text,
  publishing_type text, paid_review_state text, price_minor bigint,
  currency text, created_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select b.id, b.title, b.author, b.description, b.category, b.page_count,
         b.cover_url, b.file_size, b.status, b.publishing_type,
         b.paid_review_state, b.price_minor, b.currency, b.created_at
  from public.books b
  where b.uploader_id = (select auth.uid())
  order by b.created_at desc
$$;

revoke all on function public.assert_market_currency_enabled(text)
  from public, anon, authenticated;
revoke all on function public.ensure_ledger_account_set(uuid, text)
  from public, anon, authenticated;
revoke all on function public.post_ledger_transaction(text, text, text, text, text, text, jsonb)
  from public, anon, authenticated;
revoke all on function public.submit_free_book(uuid, text, text, text, text, integer, text, text, bigint, boolean, boolean)
  from public, anon, authenticated;
revoke all on function public.submit_paid_book(uuid, text, text, text, text, integer, text, text, bigint, boolean, boolean, bigint, text, text)
  from public, anon, authenticated;
revoke all on function public.get_paid_review_file(uuid, uuid)
  from public, anon, authenticated;
revoke all on function public.review_paid_book(uuid, uuid, text, text, text)
  from public, anon, authenticated;
revoke all on function public.unpublish_book(uuid, uuid, text)
  from public, anon, authenticated;
revoke all on function public.prepare_external_order(uuid, uuid, uuid)
  from public, anon, authenticated;
revoke all on function public.attach_flutterwave_checkout(uuid, text)
  from public, anon, authenticated;
revoke all on function public.prepare_wallet_deposit(uuid, bigint, text, uuid)
  from public, anon, authenticated;
revoke all on function public.attach_flutterwave_deposit_checkout(uuid, text)
  from public, anon, authenticated;
revoke all on function public.finalize_flutterwave_payment(text, text, bytea, text, text, text, bigint, text, text)
  from public, anon, authenticated;
revoke all on function public.prepare_wallet_order(uuid, uuid, uuid)
  from public, anon, authenticated;

grant execute on function public.assert_market_currency_enabled(text),
  public.ensure_ledger_account_set(uuid, text),
  public.post_ledger_transaction(text, text, text, text, text, text, jsonb),
  public.submit_free_book(uuid, text, text, text, text, integer, text, text, bigint, boolean, boolean),
  public.submit_paid_book(uuid, text, text, text, text, integer, text, text, bigint, boolean, boolean, bigint, text, text),
  public.get_paid_review_file(uuid, uuid),
  public.review_paid_book(uuid, uuid, text, text, text),
  public.unpublish_book(uuid, uuid, text),
  public.prepare_external_order(uuid, uuid, uuid),
  public.attach_flutterwave_checkout(uuid, text),
  public.prepare_wallet_deposit(uuid, bigint, text, uuid),
  public.attach_flutterwave_deposit_checkout(uuid, text),
  public.finalize_flutterwave_payment(text, text, bytea, text, text, text, bigint, text, text),
  public.prepare_wallet_order(uuid, uuid, uuid)
  to service_role;

revoke all on function public.get_enabled_marketplace_currencies() from public;
revoke all on function public.get_my_current_party_id() from public, anon;
revoke all on function public.get_my_wallet_summary() from public, anon;
revoke all on function public.get_my_purchase_history() from public, anon;
revoke all on function public.get_my_books_sold() from public, anon;
revoke all on function public.get_my_wallet_transactions() from public, anon;
revoke all on function public.get_my_withdrawal_history() from public, anon;
revoke all on function public.get_my_payout_destinations() from public, anon;
revoke all on function public.get_my_books() from public, anon;

grant execute on function public.get_enabled_marketplace_currencies()
  to anon, authenticated, service_role;
grant execute on function public.get_my_current_party_id(),
  public.get_my_wallet_summary(), public.get_my_purchase_history(),
  public.get_my_books_sold(), public.get_my_wallet_transactions(),
  public.get_my_withdrawal_history(), public.get_my_payout_destinations(),
  public.get_my_books()
  to authenticated;

commit;
