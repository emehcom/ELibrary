begin;

create table public.financial_parties (
  id uuid primary key default gen_random_uuid(),
  auth_user_id uuid unique references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  closed_at timestamptz
);

insert into public.financial_parties (auth_user_id)
select id from auth.users
on conflict (auth_user_id) do nothing;

create or replace function public.create_financial_party_for_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.financial_parties (auth_user_id)
  values (new.id)
  on conflict (auth_user_id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_financial_party on auth.users;
create trigger on_auth_user_financial_party
after insert on auth.users
for each row execute function public.create_financial_party_for_user();

alter table public.books
  add column if not exists seller_party_id uuid,
  add column if not exists publishing_type text not null default 'free',
  add column if not exists paid_review_state text not null default 'not_applicable',
  add column if not exists price_minor bigint,
  add column if not exists currency text,
  add column if not exists rights_declaration_version text,
  add column if not exists rights_confirmed_at timestamptz,
  add column if not exists paid_submitted_at timestamptz,
  add column if not exists paid_reviewed_at timestamptz,
  add column if not exists paid_reviewed_by uuid
    references auth.users(id) on delete set null,
  add column if not exists unpublished_at timestamptz,
  add column if not exists unpublish_reason text;

update public.books b
set seller_party_id = p.id
from public.financial_parties p
where p.auth_user_id = b.uploader_id
  and b.seller_party_id is null;

alter table public.books
  alter column seller_party_id set not null;

alter table public.books
  drop constraint if exists books_seller_party_id_fkey,
  add constraint books_seller_party_id_fkey
    foreign key (seller_party_id)
    references public.financial_parties(id) on delete restrict,
  drop constraint if exists books_publishing_type_check,
  add constraint books_publishing_type_check
    check (publishing_type in ('free', 'paid')),
  drop constraint if exists books_paid_review_state_check,
  add constraint books_paid_review_state_check
    check (paid_review_state in (
      'not_applicable', 'draft', 'pending_review', 'approved',
      'rejected', 'unpublished', 'archived'
    )),
  drop constraint if exists books_price_currency_check,
  add constraint books_price_currency_check
    check (
      (
        publishing_type = 'free'
        and paid_review_state = 'not_applicable'
        and price_minor is null
        and currency is null
      )
      or
      (
        publishing_type = 'paid'
        and paid_review_state in (
          'draft', 'pending_review', 'approved', 'rejected',
          'unpublished', 'archived'
        )
        and price_minor is not null
        and price_minor > 0
        and currency is not null
        and currency ~ '^[A-Z]{3}$'
        and rights_declaration_version is not null
        and rights_confirmed_at is not null
      )
    );

alter table public.books
  alter column uploader_id drop not null,
  drop constraint if exists books_uploader_id_fkey,
  add constraint books_uploader_id_fkey
    foreign key (uploader_id) references auth.users(id) on delete set null;

create table public.marketplace_currencies (
  code text primary key check (code ~ '^[A-Z]{3}$'),
  minor_unit smallint not null check (minor_unit between 0 and 4),
  enabled boolean not null default false,
  created_at timestamptz not null default now()
);

alter table public.books
  add constraint books_currency_fkey
    foreign key (currency)
    references public.marketplace_currencies(code) on delete restrict;

create table public.commission_rules (
  id uuid primary key default gen_random_uuid(),
  currency text not null
    references public.marketplace_currencies(code) on delete restrict,
  platform_bps integer not null check (platform_bps between 0 and 10000),
  effective_from timestamptz not null,
  effective_until timestamptz,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  check (effective_until is null or effective_until > effective_from),
  unique (currency, effective_from)
);

create or replace function public.prevent_commission_period_overlap()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(
    hashtextextended('commission:' || new.currency, 0)
  );
  if exists (
    select 1
    from public.commission_rules r
    where r.currency = new.currency
      and r.id is distinct from new.id
      and coalesce(r.effective_until, 'infinity'::timestamptz) > new.effective_from
      and coalesce(new.effective_until, 'infinity'::timestamptz) > r.effective_from
  ) then
    raise exception 'Commission periods may not overlap';
  end if;
  return new;
end;
$$;

create trigger commission_period_no_overlap
before insert or update on public.commission_rules
for each row execute function public.prevent_commission_period_overlap();

create table public.wallets (
  id uuid primary key default gen_random_uuid(),
  party_id uuid not null unique
    references public.financial_parties(id) on delete restrict,
  state text not null default 'active'
    check (state in ('active', 'frozen', 'closed')),
  created_at timestamptz not null default now()
);

insert into public.wallets (party_id)
select id from public.financial_parties
on conflict (party_id) do nothing;

create or replace function public.provision_wallet_for_party()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.wallets (party_id)
  values (new.id)
  on conflict (party_id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_financial_party_wallet_created
  on public.financial_parties;
create trigger on_financial_party_wallet_created
after insert on public.financial_parties
for each row execute function public.provision_wallet_for_party();

create table public.marketplace_orders (
  id uuid primary key default gen_random_uuid(),
  buyer_party_id uuid not null
    references public.financial_parties(id) on delete restrict,
  idempotency_key uuid not null,
  funding_source text not null check (funding_source in ('external', 'wallet')),
  currency text not null
    references public.marketplace_currencies(code) on delete restrict,
  total_minor bigint not null check (total_minor > 0),
  state text not null default 'pending'
    check (state in (
      'pending', 'paid', 'failed', 'cancelled',
      'partially_refunded', 'refunded', 'chargeback'
    )),
  provider text,
  provider_checkout_ref text,
  provider_checkout_url text,
  created_at timestamptz not null default now(),
  paid_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (buyer_party_id, idempotency_key),
  unique (provider, provider_checkout_ref),
  check (
    (
      funding_source = 'external'
      and (
        (provider is null and provider_checkout_ref is null)
        or (provider is not null and provider_checkout_ref is not null)
      )
    )
    or
    (
      funding_source = 'wallet'
      and provider is null
      and provider_checkout_ref is null
      and provider_checkout_url is null
    )
  )
);

create table public.marketplace_order_items (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null unique
    references public.marketplace_orders(id) on delete restrict,
  book_id uuid not null references public.books(id) on delete restrict,
  seller_party_id uuid not null
    references public.financial_parties(id) on delete restrict,
  title_snapshot text not null,
  author_snapshot text not null,
  unit_price_minor bigint not null check (unit_price_minor > 0),
  currency text not null
    references public.marketplace_currencies(code) on delete restrict,
  commission_rule_id uuid not null
    references public.commission_rules(id) on delete restrict,
  platform_bps_snapshot integer not null
    check (platform_bps_snapshot between 0 and 10000),
  platform_fee_minor bigint not null check (platform_fee_minor >= 0),
  author_earning_minor bigint not null check (author_earning_minor >= 0),
  created_at timestamptz not null default now(),
  check (platform_fee_minor + author_earning_minor = unit_price_minor),
  unique (id, currency)
);

create table public.order_wallet_allocations (
  order_item_id uuid not null,
  funding_account_code text not null
    check (funding_account_code in ('deposit_available', 'author_available')),
  amount_minor bigint not null check (amount_minor > 0),
  currency text not null,
  primary key (order_item_id, funding_account_code),
  foreign key (order_item_id, currency)
    references public.marketplace_order_items(id, currency) on delete restrict
);

create table public.wallet_deposits (
  id uuid primary key default gen_random_uuid(),
  party_id uuid not null
    references public.financial_parties(id) on delete restrict,
  idempotency_key uuid not null,
  amount_minor bigint not null check (amount_minor > 0),
  currency text not null
    references public.marketplace_currencies(code) on delete restrict,
  state text not null default 'pending'
    check (state in ('pending', 'captured', 'failed', 'partially_reversed', 'reversed')),
  provider text not null,
  provider_intent_ref text not null,
  provider_checkout_url text,
  created_at timestamptz not null default now(),
  captured_at timestamptz,
  unique (party_id, idempotency_key),
  unique (provider, provider_intent_ref),
  unique (id, currency)
);

create table public.payment_transactions (
  id uuid primary key default gen_random_uuid(),
  order_id uuid references public.marketplace_orders(id) on delete restrict,
  wallet_deposit_id uuid references public.wallet_deposits(id) on delete restrict,
  provider text not null,
  provider_transaction_ref text,
  amount_minor bigint not null check (amount_minor > 0),
  currency text not null
    references public.marketplace_currencies(code) on delete restrict,
  state text not null
    check (state in ('initiated', 'successful', 'failed', 'refunded', 'chargeback')),
  payment_method text,
  provider_state_version bigint,
  provider_event_time timestamptz,
  verified_at timestamptz,
  created_at timestamptz not null default now(),
  unique (provider, provider_transaction_ref),
  check (
    (order_id is not null and wallet_deposit_id is null)
    or (order_id is null and wallet_deposit_id is not null)
  )
);

create unique index payment_one_tx_per_order
  on public.payment_transactions(order_id) where order_id is not null;
create unique index payment_one_tx_per_deposit
  on public.payment_transactions(wallet_deposit_id)
  where wallet_deposit_id is not null;

create table public.payment_webhook_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  provider_event_id text not null,
  event_type text not null,
  payload_sha256 bytea not null check (octet_length(payload_sha256) = 32),
  payment_transaction_id uuid
    references public.payment_transactions(id) on delete restrict,
  received_at timestamptz not null default now(),
  processing_state text not null default 'received'
    check (processing_state in ('received', 'processing', 'processed', 'ignored', 'failed')),
  processed_at timestamptz,
  failure_code text,
  unique (provider, provider_event_id)
);

create table public.book_entitlements (
  id uuid primary key default gen_random_uuid(),
  buyer_party_id uuid not null
    references public.financial_parties(id) on delete restrict,
  book_id uuid not null references public.books(id) on delete restrict,
  order_item_id uuid not null unique
    references public.marketplace_order_items(id) on delete restrict,
  state text not null default 'active' check (state in ('active', 'revoked')),
  granted_at timestamptz not null default now(),
  revoked_at timestamptz,
  revocation_reason text,
  check (
    (state = 'active' and revoked_at is null and revocation_reason is null)
    or
    (state = 'revoked' and revoked_at is not null and revocation_reason is not null)
  )
);

create index book_entitlements_buyer_book_idx
  on public.book_entitlements (buyer_party_id, book_id, state);

create table public.book_entitlement_events (
  id uuid primary key default gen_random_uuid(),
  entitlement_id uuid not null
    references public.book_entitlements(id) on delete restrict,
  event_source_type text not null,
  event_source_id text not null,
  event_kind text not null check (event_kind in ('granted', 'revoked', 'reinstated')),
  reason_code text,
  created_at timestamptz not null default now(),
  unique (event_source_type, event_source_id, event_kind)
);

create table public.refund_records (
  id uuid primary key default gen_random_uuid(),
  order_item_id uuid not null,
  provider text not null,
  provider_refund_ref text,
  idempotency_key text not null unique,
  amount_minor bigint not null check (amount_minor > 0),
  author_reversal_minor bigint not null check (author_reversal_minor >= 0),
  platform_reversal_minor bigint not null check (platform_reversal_minor >= 0),
  currency text not null,
  state text not null
    check (state in ('requested', 'processing', 'succeeded', 'failed')),
  reason_code text not null,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  unique (provider, provider_refund_ref),
  check (author_reversal_minor + platform_reversal_minor = amount_minor),
  foreign key (order_item_id, currency)
    references public.marketplace_order_items(id, currency) on delete restrict
);

create index refund_item_state_idx on public.refund_records(order_item_id, state);

create table public.wallet_deposit_reversals (
  id uuid primary key default gen_random_uuid(),
  deposit_id uuid not null,
  idempotency_key text not null unique,
  provider text not null,
  provider_reversal_ref text,
  amount_minor bigint not null check (amount_minor > 0),
  currency text not null,
  state text not null
    check (state in ('requested', 'processing', 'succeeded', 'failed')),
  reason_code text not null,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  unique (provider, provider_reversal_ref),
  foreign key (deposit_id, currency)
    references public.wallet_deposits(id, currency) on delete restrict
);

create table public.ledger_transactions (
  id uuid primary key default gen_random_uuid(),
  source_type text not null,
  source_id text not null,
  posting_kind text not null,
  idempotency_key text not null unique,
  payload_canonical jsonb not null,
  currency text not null
    references public.marketplace_currencies(code) on delete restrict,
  state text not null default 'draft' check (state in ('draft', 'posted')),
  description text not null,
  created_by text not null,
  created_at timestamptz not null default now(),
  posted_at timestamptz,
  unique (source_type, source_id, posting_kind),
  unique (id, currency),
  check (
    (state = 'draft' and posted_at is null)
    or (state = 'posted' and posted_at is not null)
  )
);

create table public.ledger_accounts (
  id uuid primary key default gen_random_uuid(),
  party_id uuid references public.financial_parties(id) on delete restrict,
  currency text not null
    references public.marketplace_currencies(code) on delete restrict,
  account_code text not null
    check (account_code in (
      'deposit_available', 'author_available', 'author_unsettled',
      'deposit_withdrawal_reserve', 'author_withdrawal_reserve',
      'platform_commission', 'processor_clearing', 'processor_cash',
      'processor_payable', 'processor_fee', 'chargeback_fee',
      'payout_clearing_deposit', 'payout_clearing_author',
      'deposit_recovery_receivable', 'author_recovery_receivable'
    )),
  normal_side text not null check (normal_side in ('debit', 'credit')),
  created_at timestamptz not null default now(),
  check (
    (
      account_code in (
        'deposit_available', 'author_available', 'author_unsettled',
        'deposit_withdrawal_reserve', 'author_withdrawal_reserve',
        'deposit_recovery_receivable', 'author_recovery_receivable'
      ) and party_id is not null
    )
    or
    (
      account_code in (
        'platform_commission', 'processor_clearing', 'processor_cash',
        'processor_payable', 'processor_fee', 'chargeback_fee',
        'payout_clearing_deposit', 'payout_clearing_author'
      ) and party_id is null
    )
  ),
  check (
    (
      account_code in (
        'processor_clearing', 'processor_cash', 'processor_fee',
        'chargeback_fee', 'deposit_recovery_receivable',
        'author_recovery_receivable'
      ) and normal_side = 'debit'
    )
    or
    (
      account_code in (
        'deposit_available', 'author_available', 'author_unsettled',
        'deposit_withdrawal_reserve', 'author_withdrawal_reserve',
        'platform_commission', 'processor_payable',
        'payout_clearing_deposit', 'payout_clearing_author'
      ) and normal_side = 'credit'
    )
  ),
  unique (id, currency)
);

create unique index ledger_party_account_unique
  on public.ledger_accounts(party_id, currency, account_code)
  where party_id is not null;
create unique index ledger_system_account_unique
  on public.ledger_accounts(currency, account_code)
  where party_id is null;

create table public.ledger_entries (
  id bigint generated always as identity primary key,
  transaction_id uuid not null,
  account_id uuid not null,
  currency text not null,
  side text not null check (side in ('debit', 'credit')),
  amount_minor bigint not null check (amount_minor > 0),
  created_at timestamptz not null default now(),
  foreign key (transaction_id, currency)
    references public.ledger_transactions(id, currency) on delete restrict,
  foreign key (account_id, currency)
    references public.ledger_accounts(id, currency) on delete restrict
);

create index ledger_entries_account_recent_idx
  on public.ledger_entries(account_id, created_at desc, id desc);
create index ledger_entries_tx_idx on public.ledger_entries(transaction_id);

create table public.payout_destinations (
  id uuid primary key default gen_random_uuid(),
  wallet_id uuid not null references public.wallets(id) on delete restrict,
  provider text not null,
  provider_destination_ref text not null,
  currency text not null
    references public.marketplace_currencies(code) on delete restrict,
  bank_country text not null check (bank_country ~ '^[A-Z]{2}$'),
  bank_code text not null,
  bank_name text not null,
  encrypted_account_details text not null
    check (char_length(encrypted_account_details) between 32 and 4096),
  masked_label text not null,
  account_name text not null,
  verification_state text not null
    check (verification_state in ('pending', 'verified', 'rejected', 'disabled')),
  is_default boolean not null default false,
  created_at timestamptz not null default now(),
  verified_at timestamptz,
  unique (provider, provider_destination_ref),
  unique (id, wallet_id, currency)
);

create unique index payout_one_default_per_currency
  on public.payout_destinations(wallet_id, currency)
  where is_default and verification_state = 'verified';
create index payout_destinations_wallet_recent_idx
  on public.payout_destinations(wallet_id, created_at desc);

create table public.withdrawal_requests (
  id uuid primary key default gen_random_uuid(),
  wallet_id uuid not null references public.wallets(id) on delete restrict,
  destination_id uuid not null,
  currency text not null
    references public.marketplace_currencies(code) on delete restrict,
  amount_minor bigint not null check (amount_minor > 0),
  state text not null default 'requested'
    check (state in ('requested', 'processing', 'accepted', 'paid', 'failed', 'cancelled')),
  idempotency_key uuid not null,
  provider text,
  provider_transfer_ref text,
  provider_state_version bigint,
  requested_at timestamptz not null default now(),
  accepted_at timestamptz,
  processed_at timestamptz,
  failure_code text,
  unique (wallet_id, idempotency_key),
  unique (provider, provider_transfer_ref),
  unique (id, currency),
  foreign key (destination_id, wallet_id, currency)
    references public.payout_destinations(id, wallet_id, currency) on delete restrict
);

create table public.withdrawal_allocations (
  withdrawal_id uuid not null
    references public.withdrawal_requests(id) on delete restrict,
  source_code text not null
    check (source_code in ('deposit_available', 'author_available')),
  amount_minor bigint not null check (amount_minor > 0),
  currency text not null,
  primary key (withdrawal_id, source_code),
  foreign key (withdrawal_id, currency)
    references public.withdrawal_requests(id, currency) on delete restrict
);

create table public.payout_webhook_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  provider_event_id text not null,
  provider_transfer_ref text not null,
  withdrawal_id uuid references public.withdrawal_requests(id) on delete restrict,
  event_type text not null,
  provider_state_version bigint,
  payload_sha256 bytea not null check (octet_length(payload_sha256) = 32),
  processing_state text not null default 'received'
    check (processing_state in ('received', 'processing', 'processed', 'ignored', 'failed')),
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  failure_code text,
  unique (provider, provider_event_id)
);

create index orders_buyer_recent_idx
  on public.marketplace_orders(buyer_party_id, created_at desc);
create index order_items_seller_recent_idx
  on public.marketplace_order_items(seller_party_id, created_at desc);
create index payment_webhook_work_idx
  on public.payment_webhook_events(processing_state, received_at);
create index wallet_deposits_party_recent_idx
  on public.wallet_deposits(party_id, created_at desc);
create index withdrawal_wallet_recent_idx
  on public.withdrawal_requests(wallet_id, requested_at desc);
create index withdrawal_state_recent_idx
  on public.withdrawal_requests(state, requested_at);
create index payout_webhook_work_idx
  on public.payout_webhook_events(processing_state, received_at);

update storage.buckets
set public = false
where id = 'book-pdfs';

alter table public.financial_parties enable row level security;
alter table public.marketplace_currencies enable row level security;
alter table public.commission_rules enable row level security;
alter table public.wallets enable row level security;
alter table public.marketplace_orders enable row level security;
alter table public.marketplace_order_items enable row level security;
alter table public.order_wallet_allocations enable row level security;
alter table public.wallet_deposits enable row level security;
alter table public.wallet_deposit_reversals enable row level security;
alter table public.payment_transactions enable row level security;
alter table public.payment_webhook_events enable row level security;
alter table public.book_entitlements enable row level security;
alter table public.book_entitlement_events enable row level security;
alter table public.refund_records enable row level security;
alter table public.ledger_transactions enable row level security;
alter table public.ledger_accounts enable row level security;
alter table public.ledger_entries enable row level security;
alter table public.payout_destinations enable row level security;
alter table public.withdrawal_requests enable row level security;
alter table public.withdrawal_allocations enable row level security;
alter table public.payout_webhook_events enable row level security;

revoke all on public.financial_parties, public.marketplace_currencies,
  public.commission_rules, public.wallets, public.marketplace_orders,
  public.marketplace_order_items, public.order_wallet_allocations,
  public.wallet_deposits, public.wallet_deposit_reversals,
  public.payment_transactions, public.payment_webhook_events,
  public.book_entitlements, public.book_entitlement_events,
  public.refund_records, public.ledger_transactions, public.ledger_accounts,
  public.ledger_entries, public.payout_destinations,
  public.withdrawal_requests, public.withdrawal_allocations,
  public.payout_webhook_events
  from public, anon, authenticated, service_role;

drop policy if exists "books_read_published_or_owner" on public.books;
drop policy if exists "books_insert_as_self" on public.books;
drop policy if exists "books_update_owner_or_admin" on public.books;
drop policy if exists "books_delete_owner_or_admin" on public.books;
drop policy if exists books_marketplace_catalog_read on public.books;
drop policy if exists books_marketplace_owner_read on public.books;

create policy books_marketplace_catalog_read on public.books
for select to anon, authenticated
using (
  status = 'published'
  and (
    publishing_type = 'free'
    or (publishing_type = 'paid' and paid_review_state = 'approved')
  )
);

create policy books_marketplace_owner_read on public.books
for select to authenticated
using (
  public.is_active_user()
  and (
    uploader_id = (select auth.uid())
    or public.is_admin()
  )
);

alter table public.books enable row level security;
revoke all on public.books from public, anon, authenticated, service_role;
grant select (
  id, title, author, description, category, page_count, cover_url, file_size,
  allow_reading, allow_download, status, publishing_type, paid_review_state,
  price_minor, currency, created_at, updated_at
) on public.books to anon, authenticated;

drop policy if exists "pdf_upload_own_folder" on storage.objects;
drop policy if exists "pdf_update_own_folder" on storage.objects;
drop policy if exists "pdf_delete_own_folder" on storage.objects;
drop policy if exists "Authenticated users can read PDF objects" on storage.objects;
drop policy if exists "Users can upload PDFs to their own folder" on storage.objects;
drop policy if exists "Users can update PDFs in their own folder" on storage.objects;
drop policy if exists "Users can delete PDFs in their own folder" on storage.objects;

create policy free_and_staging_pdf_upload_own_folder on storage.objects
for insert to authenticated
with check (
  bucket_id = 'book-pdfs'
  and public.is_active_user()
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

create policy free_and_staging_pdf_update_own_folder on storage.objects
for update to authenticated
using (
  bucket_id = 'book-pdfs'
  and public.is_active_user()
  and (storage.foldername(name))[1] = (select auth.uid())::text
)
with check (
  bucket_id = 'book-pdfs'
  and public.is_active_user()
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

create policy free_and_staging_pdf_delete_own_folder on storage.objects
for delete to authenticated
using (
  bucket_id = 'book-pdfs'
  and public.is_active_user()
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

commit;
